import { randomUUID } from 'node:crypto';
import { Op, type Transaction } from 'sequelize';
import { LocationNode, Unit, Visitor, VisitorEntry, sequelize } from '../../models';
import { addSeconds, now } from '../../lib/clock';
import { enqueueAfterCommit } from '../../lib/queue';
import { audit } from '../../utils/audit';
import { AppError, UnprocessableError } from '../../utils/errors';
import type { Ctx } from '../../types/context';
import { residents } from '../residents/residents.public';
import {
  AUDIT,
  ENTITY,
  ERR,
  FILE_PURPOSE,
  GATE_QUEUE,
  JOBS,
  LIMITS,
  NOTIFY,
  RT,
  roomGate,
  roomUnit,
} from './gate.constants';
import { maskMobile, mobileHash, normaliseMobile, normaliseVehicle } from './gate.crypto';
import { entryDto, entryDtos } from './gate.dto';
import { matchBlacklist, recordHit, visitorBlacklistedError } from './gate.blacklist.core';
import { gatePorts } from './gate.ports';
import {
  admitPlan,
  assertCheckInWindow,
  assertResendAllowed,
  deviceTime,
  mobileRequiredFor,
  photoRequiredFor,
  residentDecisionCheck,
} from './gate.rules';
import {
  eventMeta,
  activeUnit,
  defaultGateNode,
  deferFail,
  emitAfterCommit,
  gateSettings,
  lockRow,
  notifyAfterCommit,
  replayOf,
  softHook,
  societyIdOf,
  touchReports,
  type Deferred,
} from './gate.shared';
import { entryMachine, exitDecision } from './gate.state';
import type { EntryDto, GateSite, OfflineMeta, WalkInInput, WalkInResult } from './gate.types';

/**
 * Visitor and entry core (8.5, 8.10.2, 8.11.3; BR-17-14 to 27). Every function takes the caller's transaction, locks the entry `FOR UPDATE`, writes its
 * audit row, and queues notifications, realtime, jobs and the reports touch after commit. Parts never write `visitor_entries.status` themselves.
 */
const asDate = (v: string | Date | null | undefined): Date | null => (v ? new Date(v) : null);
const userId = (ctx: Ctx) => ctx.user?.id ?? null;
const userName = (ctx: Ctx) => ctx.user?.name ?? 'Guard';

export async function lockEntry(
  societyId: number,
  entryId: number,
  t: Transaction,
  version?: number,
): Promise<VisitorEntry> {
  return lockRow(VisitorEntry, societyId, entryId, t, ERR.entryNotFound, version);
}

/** Upserts the profile by `mobileHash` (BR-17-14): updates name, company and `lastVisitAt`. Without a mobile a new profile is created. */
export async function upsertVisitor(
  societyId: number,
  input: { name: string; mobile: string | null; company?: string | null },
  actorUserId: number | null,
  t: Transaction,
): Promise<Visitor> {
  const at = now();
  const name = input.name.trim().slice(0, 120);
  if (input.mobile) {
    const hash = mobileHash(societyId, input.mobile);
    const found = await Visitor.findOne({
      where: { societyId, mobileHash: hash },
      transaction: t,
      lock: t.LOCK.UPDATE,
    });
    if (found) {
      found.name = name;
      if (input.company !== undefined) found.company = input.company;
      found.lastVisitAt = at;
      found.updatedBy = actorUserId;
      found.version += 1;
      await found.save({ transaction: t });
      return found;
    }
    // a concurrent first visit of the same mobile: the unique key decides, the loser re-reads
    try {
      return await Visitor.create(
        {
          societyId,
          mobile: input.mobile,
          mobileHash: hash,
          name,
          company: input.company ?? null,
          firstVisitAt: null,
          lastVisitAt: at,
          anonymisedAt: null,
          createdBy: actorUserId,
          updatedBy: actorUserId,
        },
        { transaction: t },
      );
    } catch (err) {
      if ((err as Error).name !== 'SequelizeUniqueConstraintError') throw err;
      return (await Visitor.findOne({
        where: { societyId, mobileHash: hash },
        transaction: t,
        lock: t.LOCK.UPDATE,
      }))!;
    }
  }
  return Visitor.create(
    {
      societyId,
      mobile: null,
      mobileHash: null,
      name,
      company: input.company ?? null,
      firstVisitAt: null,
      lastVisitAt: at,
      anonymisedAt: null,
      createdBy: actorUserId,
      updatedBy: actorUserId,
    },
    { transaction: t },
  );
}

/** `visitCount`, `firstVisitAt` when an entry reaches INSIDE. */
async function countVisit(visitorId: number, at: Date, t: Transaction): Promise<void> {
  await Visitor.update(
    {
      visitCount: sequelize.literal('visitCount + 1') as never,
      firstVisitAt: sequelize.literal(
        `IFNULL(firstVisitAt, '${at.toISOString().slice(0, 23).replace('T', ' ')}')`,
      ) as never,
    },
    { where: { id: visitorId }, transaction: t },
  );
}

async function gateName(nodeId: number | null, t?: Transaction): Promise<string | null> {
  if (!nodeId) return null;
  return (await LocationNode.findByPk(nodeId, { attributes: ['name'], transaction: t }))?.name ?? null;
}

/** After-commit fan-out of one entry change (9.3, section 10). */
function emitEntry(
  t: Transaction,
  e: VisitorEntry,
  extra: { visitorName: string; mobile: string | null; unitLabel: string | null; event?: string },
): void {
  emitAfterCommit(t, roomGate(e.societyId), RT.gateVisitorUpdated, {
    entryId: e.id,
    status: e.status,
    unitLabel: extra.unitLabel,
    visitorName: extra.visitorName,
    mobileMasked: maskMobile(extra.mobile),
    decidedByName: e.decidedByName,
  });
  if (e.unitId)
    emitAfterCommit(t, roomUnit(e.unitId), extra.event ?? RT.visitorUpdated, {
      entryId: e.id,
      status: e.status,
      decidedByName: e.decidedByName,
    });
  touchReports(t, e.societyId);
}

/** BR-17-18: the approval request of a WAITING entry (notify, realtime, delayed time-out job). */
async function requestApproval(
  ctx: Ctx,
  e: VisitorEntry,
  visitor: Visitor,
  unitLabel: string,
  t: Transaction,
): Promise<number> {
  const societyId = e.societyId;
  const s = await gateSettings(societyId);
  const approvers = await residents.visitorApproverUserIds(societyId, e.unitId!);
  const at = now();
  e.approvalRequestedAt = at;
  e.approvalExpiresAt = addSeconds(at, s.approvalTimeoutSeconds);
  e.approvalRequestCount += 1;
  e.approverCount = Math.min(approvers.length, 255);
  const gName = await gateName(e.entryGateNodeId, t);
  notifyAfterCommit(
    t,
    NOTIFY.approvalRequest,
    approvers,
    {
      entryId: e.id,
      visitorName: visitor.name,
      visitorType: e.visitorType,
      unitLabel,
      gateName: gName,
      purpose: e.purpose,
      guestCount: e.guestCount,
      mobileMasked: maskMobile(visitor.mobile),
      expiresAt: e.approvalExpiresAt.toISOString(),
    },
    { societyId, dedupeKey: `visitor:${e.id}:${e.approvalRequestCount}` },
  );
  emitAfterCommit(t, roomUnit(e.unitId!), RT.approvalRequested, {
    entryId: e.id,
    visitorName: visitor.name,
    visitorType: e.visitorType,
    purpose: e.purpose,
    guestCount: e.guestCount,
    gateName: gName,
    expiresAt: e.approvalExpiresAt,
    hasPhoto: !!e.photoFileId,
  });
  enqueueAfterCommit(
    t,
    GATE_QUEUE,
    JOBS.approvalTimeout,
    { societyId, entryId: e.id, requestCount: e.approvalRequestCount },
    {
      jobId: `appr:${e.id}:${e.approvalRequestCount}`,
      delayMs: s.approvalTimeoutSeconds * 1000,
    },
  );
  void ctx;
  return approvers.length;
}

/** `gate.visitor_entered` to the residents of the unit and `visitor.entered` (INSIDE by phone, discretion or pass). */
function announceEntered(
  t: Transaction,
  e: VisitorEntry,
  visitorName: string,
  unitLabel: string | null,
  notifyHost: boolean,
): void {
  if (!e.unitId) return;
  emitAfterCommit(t, roomUnit(e.unitId), RT.visitorEntered, {
    entryId: e.id,
    visitorName,
    source: e.source,
    checkedInAt: e.checkedInAt,
  });
  if (notifyHost)
    notifyAfterCommit(
      t,
      NOTIFY.visitorEntered,
      [{ unitId: e.unitId }],
      { entryId: e.id, visitorName, visitorType: e.visitorType, unitLabel },
      { societyId: e.societyId },
    );
}

/** Module 19 guest parking when an entry reaches INSIDE with a vehicle and the body asked for it (errors never fail the gate). */
export async function guestParkingIn(
  ctx: Ctx,
  e: VisitorEntry,
  visitorName: string,
  guestParking: { slotId?: number; hours?: number } | null | undefined,
  t: Transaction,
): Promise<void> {
  if (!guestParking || !e.vehicleNumber) return;
  await softHook('guestParking.checkIn', () =>
    gatePorts().parking.guestCheckIn(
      ctx,
      {
        visitorEntryId: e.id,
        hostUnitId: e.unitId,
        regNo: e.vehicleNumber!,
        guestName: visitorName,
        slotId: guestParking.slotId,
        hours: guestParking.hours,
      },
      t,
    ),
  );
}

/**
 * 8.5.2 walk-in (BR-17-14 to 18, BR-17-24, BR-17-16 blacklist, BR-17-57 replay). One entry per unit with a shared `groupKey`; only the first entry
 * carries `clientEventId` (the key is unique per table) and the photo link. A BLOCK match returns `deferFail(VISITOR_BLACKLISTED)` so the hit persists.
 */
export async function createWalkIn(
  ctx: Ctx,
  site: GateSite,
  input: WalkInInput & { guestParking?: { slotId?: number; hours?: number } | null },
  t: Transaction,
): Promise<WalkInResult | Deferred> {
  const societyId = societyIdOf(ctx);
  const at = now();
  const dtm = deviceTime(asDate(input.deviceRecordedAt), at);
  const offline = dtm.offlineCaptured;
  const destination = input.destination ?? 'UNIT';
  const mobile = input.mobile ? normaliseMobile(input.mobile) : null;
  if (input.mobile && !mobile)
    throw new UnprocessableError(ERR.mobileRequired, 'Enter a valid 10-digit mobile', [
      { field: 'mobile', message: 'Invalid mobile' },
    ]);
  if (!mobile && mobileRequiredFor(input.visitorType))
    throw new UnprocessableError(ERR.mobileRequired, 'A mobile number is required for this visitor type', [
      { field: 'mobile', message: 'Required' },
    ]);
  const vehicle = input.vehicleNumber ? normaliseVehicle(input.vehicleNumber) : null;
  if (input.vehicleNumber && !vehicle)
    throw new UnprocessableError(ERR.businessRuleFailed, 'Invalid vehicle number', [
      { field: 'vehicleNumber', message: 'Invalid' },
    ]);

  // BR-17-57 replay before any other effect
  const replay = await replayOf(
    VisitorEntry,
    societyId,
    input.clientEventId,
    {
      visitorType: input.visitorType,
      guestCount: input.guestCount ?? 1,
      vehicleNumber: vehicle,
      destination,
    },
    t,
  );
  if (replay) {
    const rows = replay.groupKey
      ? await VisitorEntry.findAll({
          where: { societyId, groupKey: replay.groupKey },
          order: [['id', 'ASC']],
          transaction: t,
        })
      : [replay];
    const counts: Record<string, number> = {};
    for (const r of rows) if (r.unitId) counts[String(r.unitId)] = r.approverCount;
    return {
      entries: await entryDtos(societyId, rows, { viewer: 'GATE' }, t),
      approverCounts: counts,
      callFlat: rows.some(r => r.status === 'WAITING' && r.approverCount === 0),
      duplicate: true,
    };
  }

  const unitIds = [...new Set(input.unitIds ?? [])];
  if (destination === 'UNIT' && (unitIds.length < 1 || unitIds.length > LIMITS.walkInUnitsMax))
    throw new UnprocessableError(ERR.businessRuleFailed, 'Pick 1 to 10 flats', [
      { field: 'unitIds', message: '1 to 10 flats' },
    ]);
  if (destination === 'SOCIETY_OFFICE' && unitIds.length)
    throw new UnprocessableError(ERR.businessRuleFailed, 'A society office visit has no flat', [
      { field: 'unitIds', message: 'Leave empty' },
    ]);
  const s = await gateSettings(societyId);
  const plan = admitPlan({
    admitMode: input.admitMode,
    destination,
    approvalMode: s.approvalMode,
    decidedByName: input.decidedByName,
    offline,
  });
  // BR-17-24: offline entries need no photo; an event relayed by the module 27 sync batch is always offline captured (gate-console D19)
  if (
    photoRequiredFor(input.visitorType, s.capturePhoto, offline || ctx.viaSyncBatch === true) &&
    !input.photoFileId
  )
    throw new UnprocessableError(ERR.photoRequired, 'Take a photo of the visitor', [
      { field: 'photoFileId', message: 'Required' },
    ]);
  const units = [];
  for (const id of unitIds) units.push(await activeUnit(societyId, id, t));
  const entryGate = site.gateNodeId ?? (await defaultGateNode(societyId, t));
  if (!entryGate) throw new UnprocessableError(ERR.gateInvalid, 'The society has no active gate');

  // BR-17-16 blacklist
  const match = await matchBlacklist(societyId, { mobile, vehicleNumber: vehicle, name: input.name });
  if (match.action === 'BLOCK') {
    await recordHit(ctx, site, match.entryId!, t);
    return deferFail(visitorBlacklistedError(match.reason));
  }
  if (match.action === 'WATCH') await recordHit(ctx, site, match.entryId!, t);

  const visitor = await upsertVisitor(
    societyId,
    { name: input.name, mobile, company: input.company },
    userId(ctx),
    t,
  );
  const groupKey = units.length > 1 ? randomUUID() : null;
  const inside = plan.status === 'INSIDE';
  const targets = destination === 'UNIT' ? units : [null];
  const rows: VisitorEntry[] = [];
  const counts: Record<string, number> = {};
  for (const [i, u] of targets.entries()) {
    const e = await VisitorEntry.create(
      {
        societyId,
        visitorId: visitor.id,
        destination,
        unitId: u?.id ?? null,
        groupKey,
        visitorType: input.visitorType,
        purpose: input.purpose ?? null,
        guestCount: input.guestCount ?? 1,
        vehicleNumber: vehicle,
        photoFileId: input.photoFileId ?? null,
        status: plan.status,
        passId: null,
        decisionSource: plan.decisionSource,
        decidedByUserId: inside ? userId(ctx) : null,
        decidedByName: inside
          ? plan.decisionSource === 'PHONE_CALL'
            ? input.decidedByName!.trim()
            : userName(ctx)
          : null,
        decidedAt: inside ? dtm.at : null,
        decisionNote: input.decisionNote ?? null,
        approvalRequestedAt: null,
        approvalExpiresAt: null,
        entryGateNodeId: entryGate,
        exitGateNodeId: null,
        guardDeviceId: site.deviceId,
        checkedInAt: inside ? dtm.at : null,
        checkedInBy: inside ? userId(ctx) : null,
        checkedOutAt: null,
        checkedOutBy: null,
        expectedMinutes: input.expectedMinutes ?? null,
        isOvernight: input.isOvernight ?? false,
        overstayAlertedAt: null,
        blacklistEntryId: match.action === 'WATCH' ? match.entryId : null,
        clientEventId: i === 0 ? (input.clientEventId ?? null) : null,
        deviceRecordedAt: asDate(input.deviceRecordedAt),
        offlineCaptured: offline,
        syncConflict: dtm.clockSkew ? 'CLOCK_SKEW' : null,
        createdBy: userId(ctx),
        updatedBy: userId(ctx),
      },
      { transaction: t },
    );
    if (i === 0 && input.photoFileId)
      await gatePorts().files.link(
        ctx,
        [input.photoFileId],
        'visitor_entry',
        e.id,
        FILE_PURPOSE.visitorPhoto,
        t,
      );
    if (plan.status === 'WAITING') {
      counts[String(u!.id)] = await requestApproval(ctx, e, visitor, u!.label, t);
      await e.save({ transaction: t });
    } else if (u) counts[String(u.id)] = 0;
    if (inside) {
      await countVisit(visitor.id, dtm.at, t);
      announceEntered(t, e, visitor.name, u?.label ?? null, true);
      await guestParkingIn(ctx, e, visitor.name, input.guestParking, t);
    }
    await audit(
      ctx,
      {
        action: AUDIT.entryCreated,
        entityType: ENTITY.visitorEntry,
        entityId: e.id,
        entityLabel: visitor.name,
        after: {
          status: e.status,
          visitorType: e.visitorType,
          unitId: e.unitId,
          mobile: maskMobile(mobile),
          admitMode: input.admitMode,
          decidedByName: e.decidedByName,
          clientEventId: e.clientEventId,
          offlineCaptured: offline,
        },
        societyId,
      },
      t,
    );
    emitEntry(t, e, { visitorName: visitor.name, mobile, unitLabel: u?.label ?? null });
    rows.push(e);
  }
  return {
    entries: await entryDtos(societyId, rows, { viewer: 'GATE' }, t),
    approverCounts: counts,
    callFlat: plan.status === 'WAITING' && Object.values(counts).some(c => c === 0),
    duplicate: false,
  };
}

async function visitorOf(e: VisitorEntry, t: Transaction): Promise<Visitor> {
  return (await Visitor.findByPk(e.visitorId, { transaction: t }))!;
}
async function unitLabelOf(e: VisitorEntry, t: Transaction): Promise<string | null> {
  if (!e.unitId) return null;
  return (await Unit.findByPk(e.unitId, { attributes: ['label'], transaction: t }))?.label ?? null;
}
async function saveAndAudit(
  ctx: Ctx,
  e: VisitorEntry,
  action: string,
  before: Record<string, unknown>,
  after: Record<string, unknown>,
  t: Transaction,
  reason?: string | null,
): Promise<void> {
  e.version += 1;
  e.updatedBy = userId(ctx);
  await e.save({ transaction: t });
  await audit(
    ctx,
    {
      action,
      entityType: ENTITY.visitorEntry,
      entityId: e.id,
      before,
      after,
      reason: reason ?? null,
      societyId: e.societyId,
    },
    t,
  );
}

/**
 * 8.10.2 (and module 16 WhatsApp replies): BR-17-19 decision by a resident. `ctx.unitIds` must contain the unit (else 404). A late decision sets
 * TIMED_OUT and returns `deferFail(409 APPROVAL_TIMED_OUT)`. First decision wins (row lock).
 */
export async function decideByResident(
  ctx: Ctx,
  entryId: number,
  input: {
    decision: 'APPROVE' | 'DENY';
    reason?: string | null;
    source?: 'APP' | 'WHATSAPP';
    unitIds?: number[];
  },
  t: Transaction,
): Promise<EntryDto | Deferred> {
  const societyId = societyIdOf(ctx);
  const e = await lockEntry(societyId, entryId, t);
  const allowed = input.unitIds ?? ctx.unitIds ?? [];
  if (!e.unitId || !allowed.includes(e.unitId))
    throw new AppError(404, ERR.entryNotFound, 'Visitor entry not found');
  const at = now();
  const check = residentDecisionCheck(e, at);
  const visitor = await visitorOf(e, t);
  const label = await unitLabelOf(e, t);
  if (check === 'timeout') {
    e.status = entryMachine.assert(e.status, 'TIME_OUT');
    await saveAndAudit(ctx, e, AUDIT.entryTimedOut, { status: 'WAITING' }, { status: 'TIMED_OUT' }, t);
    emitEntry(t, e, { visitorName: visitor.name, mobile: visitor.mobile, unitLabel: label });
    return deferFail(new AppError(409, ERR.approvalTimedOut, 'The approval window has closed'));
  }
  const before = { status: e.status };
  e.status = entryMachine.assert(e.status, input.decision === 'APPROVE' ? 'APPROVE' : 'RESIDENT_DENY');
  e.decisionSource = input.source ?? 'APP';
  e.decidedByUserId = userId(ctx);
  e.decidedByName = ctx.user?.name ?? 'Resident';
  e.decidedAt = at;
  if (input.reason) e.decisionNote = input.reason.slice(0, 300);
  await saveAndAudit(
    ctx,
    e,
    AUDIT.entryDecided,
    before,
    { status: e.status, decisionSource: e.decisionSource, decidedByName: e.decidedByName },
    t,
  );
  emitEntry(t, e, {
    visitorName: visitor.name,
    mobile: visitor.mobile,
    unitLabel: label,
    event: RT.visitorDecided,
  });
  const others = (await residents.visitorApproverUserIds(societyId, e.unitId)).filter(u => u !== userId(ctx));
  notifyAfterCommit(
    t,
    NOTIFY.visitorDecided,
    others,
    { entryId: e.id, visitorName: visitor.name, unitLabel: label, decidedByName: e.decidedByName },
    { societyId },
  );
  return entryDto(societyId, e, { viewer: 'RESIDENT' }, t);
}

/** 8.5.4 `record-decision` (BR-17-21): PHONE_APPROVED → INSIDE (`decidedByName`), DENY → DENIED (`decisionNote` 3–200). */
export async function recordGuardDecision(
  ctx: Ctx,
  site: GateSite,
  entryId: number,
  input: OfflineMeta & {
    decision: 'PHONE_APPROVED' | 'DENY';
    decidedByName?: string | null;
    decisionNote?: string | null;
    guestParking?: { slotId?: number; hours?: number } | null;
  },
  t: Transaction,
): Promise<EntryDto> {
  const societyId = societyIdOf(ctx);
  const e = await lockEntry(societyId, entryId, t);
  const dtm = deviceTime(asDate(input.deviceRecordedAt), now());
  const before = { status: e.status };
  const visitor = await visitorOf(e, t);
  const label = await unitLabelOf(e, t);
  if (input.decision === 'PHONE_APPROVED') {
    if (!input.decidedByName || input.decidedByName.trim().length < 2)
      throw new UnprocessableError(ERR.businessRuleFailed, 'Name the resident who approved', [
        { field: 'decidedByName', message: 'Required' },
      ]);
    e.status = entryMachine.assert(e.status, 'PHONE_APPROVE');
    e.decisionSource = 'PHONE_CALL';
    e.decidedByName = input.decidedByName.trim().slice(0, 120);
    e.checkedInAt = dtm.at;
    e.checkedInBy = userId(ctx);
    await countVisit(e.visitorId, dtm.at, t);
  } else {
    if (!input.decisionNote || input.decisionNote.trim().length < 3)
      throw new UnprocessableError(ERR.businessRuleFailed, 'Give a reason for denying', [
        { field: 'decisionNote', message: '3 to 200 characters' },
      ]);
    e.status = entryMachine.assert(e.status, 'GUARD_DENY');
    e.decisionSource = e.decisionSource ?? null;
    e.decidedByName = userName(ctx);
  }
  e.decidedByUserId = userId(ctx);
  e.decidedAt = dtm.at;
  if (dtm.clockSkew && !e.syncConflict) e.syncConflict = 'CLOCK_SKEW';
  if (input.decisionNote) e.decisionNote = input.decisionNote.slice(0, 300);
  await saveAndAudit(
    ctx,
    e,
    AUDIT.entryDecided,
    before,
    {
      status: e.status,
      decision: input.decision,
      decidedByName: e.decidedByName,
      ...eventMeta(t, input.clientEventId),
      deviceId: site.deviceId,
    },
    t,
  );
  emitEntry(t, e, { visitorName: visitor.name, mobile: visitor.mobile, unitLabel: label });
  if (e.status === 'INSIDE') {
    announceEntered(t, e, visitor.name, label, true);
    await guestParkingIn(ctx, e, visitor.name, input.guestParking, t);
  }
  return entryDto(societyId, e, { viewer: 'GATE' }, t);
}

/** 8.5.4 `resend` (BR-17-20): TIMED_OUT → WAITING with a new window, at most 3 requests. */
export async function resendApproval(
  ctx: Ctx,
  site: GateSite,
  entryId: number,
  input: OfflineMeta,
  t: Transaction,
): Promise<EntryDto> {
  const societyId = societyIdOf(ctx);
  const e = await lockEntry(societyId, entryId, t);
  const to = entryMachine.assert(e.status, 'RESEND');
  assertResendAllowed(e.approvalRequestCount);
  const visitor = await visitorOf(e, t);
  const label = (await unitLabelOf(e, t)) ?? '';
  e.status = to;
  await requestApproval(ctx, e, visitor, label, t);
  await saveAndAudit(
    ctx,
    e,
    AUDIT.entryResent,
    { status: 'TIMED_OUT' },
    {
      status: 'WAITING',
      approvalRequestCount: e.approvalRequestCount,
      clientEventId: input.clientEventId ?? null,
      deviceId: site.deviceId,
    },
    t,
  );
  emitEntry(t, e, { visitorName: visitor.name, mobile: visitor.mobile, unitLabel: label });
  return entryDto(societyId, e, { viewer: 'GATE' }, t);
}

/** 8.5.4 `cancel` (visitor left): WAITING / TIMED_OUT / APPROVED → CANCELLED; approvers of a WAITING entry get `gate.visitor_cancelled`. */
export async function cancelEntry(
  ctx: Ctx,
  site: GateSite,
  entryId: number,
  input: OfflineMeta & { reason: string },
  t: Transaction,
): Promise<EntryDto> {
  const societyId = societyIdOf(ctx);
  const e = await lockEntry(societyId, entryId, t);
  const from = e.status;
  e.status = entryMachine.assert(from, 'CANCEL');
  e.decisionNote = input.reason.slice(0, 300);
  const visitor = await visitorOf(e, t);
  const label = await unitLabelOf(e, t);
  await saveAndAudit(
    ctx,
    e,
    AUDIT.entryCancelled,
    { status: from },
    { status: e.status, ...eventMeta(t, input.clientEventId), deviceId: site.deviceId },
    t,
    input.reason,
  );
  emitEntry(t, e, { visitorName: visitor.name, mobile: visitor.mobile, unitLabel: label });
  if (from === 'WAITING' && e.unitId)
    notifyAfterCommit(
      t,
      NOTIFY.visitorCancelled,
      await residents.visitorApproverUserIds(societyId, e.unitId),
      { entryId: e.id, visitorName: visitor.name, unitLabel: label },
      { societyId },
    );
  return entryDto(societyId, e, { viewer: 'GATE' }, t);
}

/** 8.5.4 `check-in` (BR-17-22): APPROVED → INSIDE within 60 minutes of the approval. */
export async function checkInEntry(
  ctx: Ctx,
  site: GateSite,
  entryId: number,
  input: OfflineMeta & {
    guestCount?: number;
    vehicleNumber?: string | null;
    guestParking?: { slotId?: number; hours?: number } | null;
  },
  t: Transaction,
): Promise<EntryDto> {
  const societyId = societyIdOf(ctx);
  const e = await lockEntry(societyId, entryId, t);
  const to = entryMachine.assert(e.status, 'CHECK_IN');
  const dtm = deviceTime(asDate(input.deviceRecordedAt), now());
  assertCheckInWindow(e.decidedAt, dtm.at);
  if (input.guestCount) e.guestCount = input.guestCount;
  if (input.vehicleNumber) {
    const v = normaliseVehicle(input.vehicleNumber);
    if (!v)
      throw new UnprocessableError(ERR.businessRuleFailed, 'Invalid vehicle number', [
        { field: 'vehicleNumber', message: 'Invalid' },
      ]);
    e.vehicleNumber = v;
  }
  e.status = to;
  e.checkedInAt = dtm.at;
  e.checkedInBy = userId(ctx);
  if (dtm.clockSkew && !e.syncConflict) e.syncConflict = 'CLOCK_SKEW';
  await countVisit(e.visitorId, dtm.at, t);
  const visitor = await visitorOf(e, t);
  const label = await unitLabelOf(e, t);
  await saveAndAudit(
    ctx,
    e,
    AUDIT.entryCheckedIn,
    { status: 'APPROVED' },
    { status: 'INSIDE', ...eventMeta(t, input.clientEventId), deviceId: site.deviceId },
    t,
  );
  emitEntry(t, e, { visitorName: visitor.name, mobile: visitor.mobile, unitLabel: label });
  announceEntered(t, e, visitor.name, label, false);
  await guestParkingIn(ctx, e, visitor.name, input.guestParking, t);
  return entryDto(societyId, e, { viewer: 'GATE' }, t);
}

/**
 * 8.5.4 `exit` and 8.11.3 admin exit (BR-17-23): INSIDE → EXITED at any gate; on EXITED / AUTO_EXITED it is idempotent (an earlier time replaces the
 * stored one and flags `EXIT_DUPLICATE`). Admin exits pass `{ admin: true, reason, version }`. Module 19 `guestParking.checkOut` runs on every exit.
 */
export async function exitEntry(
  ctx: Ctx,
  site: GateSite,
  entryId: number,
  input: OfflineMeta & { reason?: string | null; version?: number; admin?: boolean },
  t: Transaction,
): Promise<EntryDto> {
  const societyId = societyIdOf(ctx);
  const e = await lockEntry(societyId, entryId, t, input.version);
  const dtm = deviceTime(asDate(input.deviceRecordedAt), now());
  const d = exitDecision(e.status, e.checkedOutAt, dtm.at);
  const viewer = input.admin ? 'ADMIN' : 'GATE';
  if (d.kind === 'keep') return entryDto(societyId, e, { viewer }, t);
  const visitor = await visitorOf(e, t);
  const label = await unitLabelOf(e, t);
  if (d.kind === 'replace') {
    const before = { checkedOutAt: e.checkedOutAt };
    e.checkedOutAt = e.checkedInAt && d.checkedOutAt < e.checkedInAt ? e.checkedInAt : d.checkedOutAt;
    e.syncConflict = 'EXIT_DUPLICATE';
    await saveAndAudit(
      ctx,
      e,
      AUDIT.entryExited,
      before,
      { checkedOutAt: e.checkedOutAt, syncConflict: 'EXIT_DUPLICATE' },
      t,
    );
    emitEntry(t, e, { visitorName: visitor.name, mobile: visitor.mobile, unitLabel: label });
    return entryDto(societyId, e, { viewer }, t);
  }
  e.status = entryMachine.assert(e.status, 'EXIT');
  e.checkedOutAt = e.checkedInAt && dtm.at < e.checkedInAt ? e.checkedInAt : dtm.at;
  e.checkedOutBy = userId(ctx);
  e.exitGateNodeId = site.gateNodeId ?? e.entryGateNodeId;
  if (dtm.clockSkew && !e.syncConflict) e.syncConflict = 'CLOCK_SKEW';
  await saveAndAudit(
    ctx,
    e,
    AUDIT.entryExited,
    { status: 'INSIDE' },
    {
      status: 'EXITED',
      admin: !!input.admin,
      ...eventMeta(t, input.clientEventId),
      deviceId: site.deviceId,
    },
    t,
    input.reason ?? null,
  );
  await softHook('guestParking.checkOut', () => gatePorts().parking.guestCheckOut(ctx, e.id, t));
  emitEntry(t, e, { visitorName: visitor.name, mobile: visitor.mobile, unitLabel: label });
  return entryDto(societyId, e, { viewer }, t);
}

/** 8.5.4 `photo` (BR-17-24): a late photo for an entry created within 24 hours without one. */
export async function attachEntryPhoto(
  ctx: Ctx,
  entryId: number,
  input: OfflineMeta & { photoFileId: number },
  t: Transaction,
): Promise<EntryDto> {
  const societyId = societyIdOf(ctx);
  const e = await lockEntry(societyId, entryId, t);
  if (e.photoFileId || now().getTime() - e.createdAt.getTime() > LIMITS.lateLinkHours * 3_600_000)
    throw new AppError(409, ERR.invalidState, 'A photo can be added once, within 24 hours');
  await gatePorts().files.link(ctx, [input.photoFileId], 'visitor_entry', e.id, FILE_PURPOSE.visitorPhoto, t);
  e.photoFileId = input.photoFileId;
  await saveAndAudit(ctx, e, AUDIT.entryPhotoAdded, {}, { photoFileId: input.photoFileId }, t);
  return entryDto(societyId, e, { viewer: 'GATE' }, t);
}

/**
 * Job `gate:approval-timeout` body (9.1): WAITING and expired → TIMED_OUT, realtime, in-app `gate.visitor_missed` to the approvers. Idempotent (exits
 * unless WAITING and expired). Returns whether it changed the entry.
 */
export async function timeOutEntry(ctx: Ctx, entryId: number, t: Transaction): Promise<boolean> {
  const societyId = societyIdOf(ctx);
  const e = await VisitorEntry.findOne({
    where: { id: entryId, societyId },
    transaction: t,
    lock: t.LOCK.UPDATE,
  });
  if (!e || e.status !== 'WAITING' || !e.approvalExpiresAt || e.approvalExpiresAt.getTime() > now().getTime())
    return false;
  e.status = entryMachine.assert(e.status, 'TIME_OUT');
  const visitor = await visitorOf(e, t);
  const label = await unitLabelOf(e, t);
  await saveAndAudit(ctx, e, AUDIT.entryTimedOut, { status: 'WAITING' }, { status: 'TIMED_OUT' }, t);
  emitEntry(t, e, { visitorName: visitor.name, mobile: visitor.mobile, unitLabel: label });
  if (e.unitId)
    notifyAfterCommit(
      t,
      NOTIFY.visitorMissed,
      await residents.visitorApproverUserIds(societyId, e.unitId),
      { entryId: e.id, visitorName: visitor.name, unitLabel: label },
      { societyId },
    );
  return true;
}

/** Ids of the WAITING entries whose window has passed (for a sweep when a delayed job was lost). */
export async function expiredWaitingIds(limit = 500): Promise<{ id: number; societyId: number }[]> {
  const rows = await VisitorEntry.findAll({
    where: { status: 'WAITING', approvalExpiresAt: { [Op.lte]: now() } },
    attributes: ['id', 'societyId'],
    limit,
  });
  return rows.map(r => ({ id: r.id, societyId: r.societyId }));
}
