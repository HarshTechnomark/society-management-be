import type { Transaction } from 'sequelize';
import { Building, LocationNode, SosAlert, Unit, User } from '../../models';
import { now } from '../../lib/clock';
import { logger } from '../../lib/logger';
import { enqueueAfterCommit } from '../../lib/queue';
import { audit } from '../../utils/audit';
import { AppError, ForbiddenError, NotFoundError, UnprocessableError } from '../../utils/errors';
import { systemCtx, type Ctx } from '../../types/context';
import { usersWithPermission } from '../access-control/access-control.public';
import { emergency, notify } from '../communication/communication.public';
import { emergencyProfiles } from '../residents/residents.public';
import {
  AUDIT,
  ENTITY,
  ERR,
  GATE_QUEUE,
  JOBS,
  NOTIFY,
  PERM,
  RT,
  roomAdmin,
  roomGate,
  roomUnit,
  SOS_CATEGORY_LABEL,
  SOS_STATUS_LABEL,
  type SosOutcome,
  type SosStatus,
} from './gate.constants';
import { sosDto } from './gate.dto';
import { onDutyUserIds } from './gate.guards.core';
import { createIncident } from './gate.incidents.core';
import { istDateTimeText, sosEscalation, sosUnitFor } from './gate.rules';
import {
  eventMeta,
  activeUnit,
  assertLocationNode,
  emitAfterCommit,
  gateSettings,
  lockRow,
  notifyAfterCommit,
  societyIdOf,
  touchReports,
} from './gate.shared';
import { assertSosAcknowledge, sosMachine } from './gate.state';
import type { SosRaiseInput, SosRaiseOpts, SosRaiseResult } from './gate.types';

/**
 * SOS core (8.8; BR-17-38 to 45). Always on: no entitlement is ever checked here. Notifications go through module 16 `notify()` after commit with the
 * SAFETY templates; FIRE (and an admin `startBroadcast`) hands off to module 16 `emergency.startFromSos` after commit.
 */
export const lockSos = (societyId: number, id: number, t: Transaction): Promise<SosAlert> =>
  lockRow(SosAlert, societyId, id, t, ERR.sosNotFound);

async function placeOf(s: SosAlert, t?: Transaction): Promise<string> {
  if (s.unitId)
    return (await Unit.findByPk(s.unitId, { attributes: ['label'], transaction: t }))?.label ?? 'a flat';
  return s.locationNodeId
    ? ((await LocationNode.findByPk(s.locationNodeId, { attributes: ['name'], transaction: t }))?.name ??
        'the society')
    : 'the society';
}
const nameOf = async (userId: number | null, t?: Transaction) =>
  userId ? ((await User.findByPk(userId, { attributes: ['name'], transaction: t }))?.name ?? 'User') : null;

/**
 * The 8.8.3 item of one alert (`GET /gate/sos/active` shape) WITHOUT the raiser's mobile: the gate and admin rooms receive it on every SOS change
 * (9.3, part 17.4); `/gate/sos/active` adds `raisedByMobile`.
 */
export async function sosItem(s: SosAlert, t?: Transaction) {
  const unit = s.unitId
    ? await Unit.findByPk(s.unitId, { attributes: ['label', 'buildingId', 'floor'], transaction: t })
    : null;
  const building = unit
    ? await Building.findByPk(unit.buildingId, { attributes: ['name'], transaction: t })
    : null;
  const node = s.locationNodeId
    ? await LocationNode.findByPk(s.locationNodeId, { attributes: ['name'], transaction: t })
    : null;
  return {
    id: s.id,
    sosId: s.id,
    status: s.status,
    category: s.category,
    unitId: s.unitId,
    unitLabel: unit?.label ?? null,
    buildingName: building?.name ?? null,
    floor: unit?.floor ?? null,
    locationName: node?.name ?? null,
    raisedByName: await nameOf(s.raisedByUserId, t),
    note: s.note,
    escalationLevel: s.escalationLevel,
    acknowledgedByName: await nameOf(s.acknowledgedByUserId, t),
    responderStatus: s.responderStatus,
    createdAt: s.createdAt,
  };
}

/** Realtime of one SOS change on the gate, admin and unit rooms (9.3; no mobiles). The unit room gets the short 9.3 payload. */
async function emitSos(t: Transaction, s: SosAlert, event: string): Promise<void> {
  const item = await sosItem(s, t);
  const payload = {
    sosId: s.id,
    status: s.status,
    category: s.category,
    escalationLevel: s.escalationLevel,
    acknowledgedByName: item.acknowledgedByName,
    responderStatus: s.responderStatus,
  };
  emitAfterCommit(t, roomGate(s.societyId), event, item);
  emitAfterCommit(t, roomAdmin(s.societyId), event, item);
  if (s.unitId) emitAfterCommit(t, roomUnit(s.unitId), event, payload);
  touchReports(t, s.societyId);
}

/** BR-17-41 recipients: guards on duty and holders of `security.incidents.view`. */
export async function sosRecipients(societyId: number): Promise<{ guards: number[]; committee: number[] }> {
  const [guards, committee] = await Promise.all([
    onDutyUserIds(societyId),
    usersWithPermission(societyId, PERM.incidentsView),
  ]);
  return { guards, committee: committee.filter(u => !guards.includes(u)) };
}

/**
 * 8.8.1 raise (resident `via: RESIDENT_APP`, gate `GATE`, admin `ADMIN`). BR-17-39 place rules, BR-17-40 one open SOS per unit (`duplicate: true`
 * with the open alert), BR-17-41 notifications after commit (emergency contacts by SMS for a resident SOS), escalation job, FIRE / `startBroadcast`
 * handoff. `notified` is filled by the after-commit hooks (Sequelize awaits them before the transaction resolves).
 */
export async function raiseSos(
  ctx: Ctx,
  opts: SosRaiseOpts,
  input: SosRaiseInput,
  t: Transaction,
): Promise<SosRaiseResult> {
  const societyId = societyIdOf(ctx);
  let unitId: number | null = null;
  let locationNodeId: number | null = input.locationNodeId ?? null;
  if (opts.via === 'RESIDENT_APP') {
    unitId = sosUnitFor(ctx.unitIds ?? [], input.unitId);
    locationNodeId = null;
  } else if (input.unitId) unitId = input.unitId;
  if (unitId) await activeUnit(societyId, unitId, t);
  if (locationNodeId) await assertLocationNode(societyId, locationNodeId, t);
  if (opts.via === 'GATE' && !unitId && !locationNodeId) locationNodeId = opts.site?.gateNodeId ?? null;
  if (!unitId && !locationNodeId)
    throw new UnprocessableError(ERR.businessRuleFailed, 'Say which flat or place needs help', [
      { field: 'unitId', message: 'A flat or a place is required' },
    ]);
  if (
    opts.via === 'ADMIN' &&
    input.startBroadcast &&
    !(ctx.permissions ?? new Set()).has(PERM.emergencyCreate)
  )
    throw new ForbiddenError(ERR.permissionDenied, 'You cannot start an emergency broadcast');
  if (input.clientEventId) {
    const replay = await SosAlert.findOne({
      where: { societyId, clientEventId: input.clientEventId },
      transaction: t,
    });
    if (replay) return { ...(await raiseResult(replay, t)), duplicate: true };
  }
  if (unitId) {
    const open = await SosAlert.findOne({
      where: { societyId, unitId, status: ['RAISED', 'ACKNOWLEDGED'] },
      transaction: t,
      lock: t.LOCK.UPDATE,
    });
    if (open) return { ...(await raiseResult(open, t)), duplicate: true };
  }
  let s: SosAlert;
  try {
    s = await SosAlert.create(
      {
        societyId,
        raisedByUserId: ctx.user!.id,
        raisedVia: opts.via,
        unitId,
        locationNodeId,
        category: input.category,
        note: input.note ?? null,
        latitude: input.latitude !== null && input.latitude !== undefined ? String(input.latitude) : null,
        longitude: input.longitude !== null && input.longitude !== undefined ? String(input.longitude) : null,
        lastEscalatedAt: null,
        acknowledgedByUserId: null,
        acknowledgedAt: null,
        responderStatus: null,
        responderUpdatedAt: null,
        resolvedByUserId: null,
        resolvedAt: null,
        resolutionNote: null,
        incidentId: null,
        clientEventId: input.clientEventId ?? null,
        createdBy: ctx.user!.id,
        updatedBy: ctx.user!.id,
      },
      { transaction: t },
    );
  } catch (err) {
    if ((err as Error).name !== 'SequelizeUniqueConstraintError' || !unitId) throw err;
    const open = await SosAlert.findOne({
      where: { societyId, unitId, status: ['RAISED', 'ACKNOWLEDGED'] },
      transaction: t,
    });
    if (!open) throw err;
    return { ...(await raiseResult(open, t)), duplicate: true };
  }
  await audit(
    ctx,
    {
      action: AUDIT.sosRaised,
      entityType: ENTITY.sos,
      entityId: s.id,
      after: {
        category: s.category,
        raisedVia: s.raisedVia,
        unitId,
        locationNodeId,
        noteLength: s.note?.length ?? 0,
      },
      societyId,
    },
    t,
  );
  await emitSos(t, s, RT.sosRaised);
  const place = await placeOf(s, t);
  const { guards, committee } = await sosRecipients(societyId);
  const result: SosRaiseResult = {
    ...(await raiseResult(s, t)),
    notified: { guardsOnDuty: guards.length, committee: committee.length, emergencyContacts: 0 },
    duplicate: false,
  };
  const data = {
    sosId: s.id,
    category: SOS_CATEGORY_LABEL[s.category],
    place,
    raisedByName: ctx.user?.name ?? null,
    note: s.note,
  };
  notifyAfterCommit(t, NOTIFY.sosRaised, [...guards, ...committee], data, { societyId, urgent: true });
  if (opts.via === 'RESIDENT_APP')
    t.afterCommit(async () => {
      try {
        const prof = await emergencyProfiles.forSos(systemCtx('gate-sos'), s.id, { societyId });
        const mobiles = [
          ...new Set(prof.people.flatMap(p => p.contacts.map(c => c.mobile).filter((m): m is string => !!m))),
        ];
        result.notified.emergencyContacts = mobiles.length;
        if (mobiles.length)
          await notify(
            NOTIFY.sosRaised,
            mobiles.map(mobile => ({ mobile })),
            data,
            { societyId, channels: ['SMS'], urgent: true },
          );
      } catch (err) {
        logger.error({ err, sosId: s.id }, 'SOS emergency contacts not notified');
      }
    });
  const secs = (await gateSettings(societyId)).sosEscalationSeconds;
  enqueueAfterCommit(
    t,
    GATE_QUEUE,
    JOBS.sosEscalate,
    { societyId, sosId: s.id, level: 0 },
    { jobId: `sos:${s.id}:0`, delayMs: secs * 1000 },
  );
  if (s.category === 'FIRE' || (opts.via === 'ADMIN' && input.startBroadcast))
    t.afterCommit(async () => {
      try {
        await emergency.startFromSos(ctx, {
          sosAlertId: s.id,
          type: s.category === 'FIRE' ? 'FIRE' : 'OTHER',
          message: `SOS ${SOS_CATEGORY_LABEL[s.category]} at ${place}`.slice(0, 500),
        });
      } catch (err) {
        logger.error({ err, sosId: s.id }, 'emergency.startFromSos failed');
      }
    });
  return result;
}

async function raiseResult(s: SosAlert, t?: Transaction): Promise<SosRaiseResult> {
  const label = s.unitId
    ? ((await Unit.findByPk(s.unitId, { attributes: ['label'], transaction: t }))?.label ?? null)
    : null;
  return {
    id: s.id,
    status: s.status,
    category: s.category,
    unitLabel: label,
    createdAt: s.createdAt,
    notified: { guardsOnDuty: 0, committee: 0, emergencyContacts: 0 },
    duplicate: false,
  };
}

/** 8.8.2 acknowledge (BR-17-43): RAISED → ACKNOWLEDGED, first wins (`409 SOS_ALREADY_ACKNOWLEDGED` with the responder's name). Stops escalation. */
export async function acknowledgeSos(
  ctx: Ctx,
  sosId: number,
  t: Transaction,
  meta: { clientEventId?: string | null } = {},
): Promise<SosAlert> {
  const societyId = societyIdOf(ctx);
  const s = await lockSos(societyId, sosId, t);
  try {
    s.status = assertSosAcknowledge(s.status);
  } catch (err) {
    if ((err as AppError).code === ERR.sosAlreadyAcknowledged)
      throw new AppError(409, ERR.sosAlreadyAcknowledged, (err as Error).message, [
        {
          field: 'status',
          message: 'ACKNOWLEDGED',
          acknowledgedByName: await nameOf(s.acknowledgedByUserId, t),
        },
      ]);
    throw err;
  }
  s.acknowledgedByUserId = ctx.user!.id;
  s.acknowledgedAt = now();
  s.version += 1;
  s.updatedBy = ctx.user!.id;
  await s.save({ transaction: t });
  await audit(
    ctx,
    {
      action: AUDIT.sosAcknowledged,
      entityType: ENTITY.sos,
      entityId: s.id,
      before: { status: 'RAISED' },
      after: { status: 'ACKNOWLEDGED', ...eventMeta(t, meta.clientEventId) },
      societyId,
    },
    t,
  );
  await emitSos(t, s, RT.sosUpdated);
  const place = await placeOf(s, t);
  notifyAfterCommit(
    t,
    NOTIFY.sosAcknowledged,
    [s.raisedByUserId, ...(s.unitId ? [{ unitId: s.unitId }] : [])],
    {
      sosId: s.id,
      category: SOS_CATEGORY_LABEL[s.category],
      place,
      acknowledgedByName: ctx.user?.name ?? 'A guard',
    },
    { societyId, urgent: true },
  );
  return s;
}

/** 8.8.2 responder status (BR-17-43): ON_THE_WAY then REACHED, only by the acknowledging user or an admin with `security.incidents.edit`. */
export async function setResponderStatus(
  ctx: Ctx,
  sosId: number,
  responderStatus: 'ON_THE_WAY' | 'REACHED',
  t: Transaction,
): Promise<SosAlert> {
  const societyId = societyIdOf(ctx);
  const s = await lockSos(societyId, sosId, t);
  sosMachine.assert(s.status, 'RESPONDER_UPDATE');
  if (s.acknowledgedByUserId !== ctx.user?.id && !(ctx.permissions ?? new Set()).has(PERM.incidentsEdit))
    throw new ForbiddenError(ERR.permissionDenied, 'Only the responder can update the status');
  if (s.responderStatus === 'REACHED' && responderStatus === 'ON_THE_WAY')
    throw new AppError(409, ERR.invalidState, 'The responder already reached');
  s.responderStatus = responderStatus;
  s.responderUpdatedAt = now();
  s.version += 1;
  await s.save({ transaction: t });
  await audit(
    ctx,
    {
      action: AUDIT.sosStatusUpdated,
      entityType: ENTITY.sos,
      entityId: s.id,
      after: { responderStatus },
      societyId,
    },
    t,
  );
  await emitSos(t, s, RT.sosUpdated);
  return s;
}

/**
 * 8.8.2 resolve (BR-17-44): RAISED or ACKNOWLEDGED → RESOLVED / FALSE_ALARM with a note 3–1000; after acknowledgement only a responder (the
 * acknowledging user) or a holder of `security.incidents.edit` may close it; `createIncident` creates a linked incident (`source = SOS`).
 */
export async function resolveSos(
  ctx: Ctx,
  sosId: number,
  input: { outcome: SosOutcome; note: string; createIncident?: boolean; clientEventId?: string | null },
  t: Transaction,
): Promise<SosAlert> {
  const societyId = societyIdOf(ctx);
  const s = await lockSos(societyId, sosId, t);
  const from = s.status;
  s.status = sosMachine.assert(from, input.outcome === 'RESOLVED' ? 'RESOLVE' : 'FALSE_ALARM');
  if (
    from === 'ACKNOWLEDGED' &&
    s.acknowledgedByUserId !== ctx.user?.id &&
    !(ctx.permissions ?? new Set()).has(PERM.incidentsEdit) &&
    !(ctx.permissions ?? new Set()).has(PERM.gateSos)
  )
    throw new ForbiddenError(ERR.permissionDenied, 'Only a responder can close this SOS');
  if (!input.note || input.note.trim().length < 3)
    throw new UnprocessableError(ERR.businessRuleFailed, 'Add a note', [
      { field: 'note', message: '3 to 1000 characters' },
    ]);
  s.resolvedByUserId = ctx.user!.id;
  s.resolvedAt = now();
  s.resolutionNote = input.note.slice(0, 1000);
  if (input.createIncident) {
    const place = await placeOf(s, t);
    const { incident } = await createIncident(
      ctx,
      {
        title: `SOS ${SOS_CATEGORY_LABEL[s.category]} at ${place}`.slice(0, 150),
        category:
          s.category === 'FIRE'
            ? 'FIRE'
            : s.category === 'MEDICAL' || s.category === 'ELDER'
              ? 'MEDICAL'
              : s.category === 'SECURITY'
                ? 'SUSPICIOUS_ACTIVITY'
                : 'OTHER',
        severity: 'HIGH',
        description: `SOS raised ${istDateTimeText(s.createdAt)}. ${input.note}`
          .padEnd(10, '.')
          .slice(0, 4000),
        occurredAt: s.createdAt,
        locationNodeId: s.locationNodeId,
        locationText: s.locationNodeId ? null : place,
        involvedUnitIds: s.unitId ? [s.unitId] : [],
      },
      { source: 'SOS', sosAlertId: s.id },
      t,
    );
    s.incidentId = incident.id;
  }
  s.version += 1;
  s.updatedBy = ctx.user!.id;
  await s.save({ transaction: t });
  await audit(
    ctx,
    {
      action: AUDIT.sosResolved,
      entityType: ENTITY.sos,
      entityId: s.id,
      before: { status: from },
      after: { status: s.status, incidentId: s.incidentId, ...eventMeta(t, input.clientEventId) },
      societyId,
    },
    t,
  );
  await emitSos(t, s, RT.sosUpdated);
  notifyAfterCommit(
    t,
    NOTIFY.sosResolved,
    [s.raisedByUserId, { permission: PERM.incidentsView }],
    {
      sosId: s.id,
      category: SOS_CATEGORY_LABEL[s.category],
      place: await placeOf(s, t),
      outcome: SOS_STATUS_LABEL[s.status as SosStatus],
      note: s.resolutionNote,
    },
    { societyId },
  );
  return s;
}

/** 8.8.2 cancel by the raiser while RAISED (403 for anyone else). */
export async function cancelSos(
  ctx: Ctx,
  sosId: number,
  reason: string | null,
  t: Transaction,
): Promise<SosAlert> {
  const societyId = societyIdOf(ctx);
  const s = await lockSos(societyId, sosId, t);
  if (s.unitId && !(ctx.unitIds ?? []).includes(s.unitId) && s.raisedByUserId !== ctx.user?.id)
    throw new NotFoundError(ERR.sosNotFound, 'SOS not found');
  if (s.raisedByUserId !== ctx.user?.id)
    throw new ForbiddenError(ERR.permissionDenied, 'Only the person who raised it can cancel');
  s.status = sosMachine.assert(s.status, 'CANCEL');
  s.resolvedAt = now();
  s.resolvedByUserId = ctx.user!.id;
  s.resolutionNote = reason;
  s.version += 1;
  await s.save({ transaction: t });
  await audit(
    ctx,
    {
      action: AUDIT.sosCancelled,
      entityType: ENTITY.sos,
      entityId: s.id,
      before: { status: 'RAISED' },
      after: { status: 'CANCELLED' },
      reason,
      societyId,
    },
    t,
  );
  await emitSos(t, s, RT.sosUpdated);
  return s;
}

/**
 * Job `gate:sos-escalate` body (BR-17-42): while RAISED and below level 5, increments the level, notifies `gate.sos_escalated` to the security supervisor
 * role, the committee and the guards on duty, re-emits `sos.raised` and schedules the next run. Returns whether it escalated.
 */
export async function escalateSos(ctx: Ctx, sosId: number, t: Transaction): Promise<boolean> {
  const societyId = societyIdOf(ctx);
  const s = await SosAlert.findOne({ where: { id: sosId, societyId }, transaction: t, lock: t.LOCK.UPDATE });
  if (!s) return false;
  const e = sosEscalation(s);
  if (!e.escalate) return false;
  s.escalationLevel = e.nextLevel;
  s.lastEscalatedAt = now();
  s.version += 1;
  await s.save({ transaction: t });
  await audit(
    ctx,
    {
      action: AUDIT.sosEscalated,
      entityType: ENTITY.sos,
      entityId: s.id,
      after: { escalationLevel: s.escalationLevel },
      societyId,
    },
    t,
  );
  await emitSos(t, s, RT.sosRaised);
  const { guards, committee } = await sosRecipients(societyId);
  notifyAfterCommit(
    t,
    NOTIFY.sosEscalated,
    [{ roleKey: 'security_supervisor' }, ...committee, ...guards],
    {
      sosId: s.id,
      category: SOS_CATEGORY_LABEL[s.category],
      place: await placeOf(s, t),
      escalationLevel: s.escalationLevel,
    },
    { societyId, urgent: true, dedupeKey: `sos:${s.id}:${s.escalationLevel}` },
  );
  if (e.scheduleNext) {
    const secs = (await gateSettings(societyId)).sosEscalationSeconds;
    enqueueAfterCommit(
      t,
      GATE_QUEUE,
      JOBS.sosEscalate,
      { societyId, sosId: s.id, level: s.escalationLevel },
      { jobId: `sos:${s.id}:${s.escalationLevel}`, delayMs: secs * 1000 },
    );
  }
  return true;
}

/** 8.15 `sos.getActive` (BR-17-45): ACTIVE for RAISED / ACKNOWLEDGED, RESOLVED for any other status, null for unknown or another society. Never caches. */
export async function getActive(
  societyId: number,
  sosId: number,
): Promise<{ id: number; unitId: number; status: 'ACTIVE' | 'RESOLVED' } | null> {
  const s = await SosAlert.findOne({
    where: { id: sosId, societyId },
    attributes: ['id', 'unitId', 'status'],
  });
  if (!s) return null;
  return {
    id: s.id,
    unitId: s.unitId as number,
    status: s.status === 'RAISED' || s.status === 'ACKNOWLEDGED' ? 'ACTIVE' : 'RESOLVED',
  };
}
/** 8.15 `sos.getActiveForUnit`: the open SOS of a unit, if any. */
export async function getActiveForUnit(
  societyId: number,
  unitId: number,
): Promise<{ id: number; unitId: number; status: 'ACTIVE' } | null> {
  const s = await SosAlert.findOne({
    where: { societyId, unitId, status: ['RAISED', 'ACKNOWLEDGED'] },
    attributes: ['id', 'unitId'],
  });
  return s ? { id: s.id, unitId, status: 'ACTIVE' } : null;
}
export { sosDto };
