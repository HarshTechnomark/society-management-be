import { Op, QueryTypes, type Transaction, type WhereOptions } from 'sequelize';
import {
  AuditLog,
  LocationNode,
  ParkingSlot,
  ParkingViolation,
  SlotAllotment,
  Vehicle,
  sequelize,
} from '../../models';
import { addMinutes, now } from '../../lib/clock';
import type { Ctx } from '../../types/context';
import { AppError, NotFoundError, UnprocessableError } from '../../utils/errors';
import { pageMeta, type PageMeta } from '../../utils/pagination';
import { assertMakerChecker, assertUnitAccess } from '../access-control/access-control.policies';
import { lockedSuspended } from '../societies/societies.guard';
import { entitlements } from '../subscriptions/subscriptions.public';
import {
  AUDIT,
  ENT,
  ENTITY,
  ERR,
  FILE_PURPOSE,
  FINE_RULE_KEY,
  LIMITS,
  NOTIFY,
  NUMBER_SERIES,
  OPEN_VIOLATION_STATUSES,
  PERM,
  REGISTERED_STATUSES,
  RT,
  roomAdmin,
  roomGate,
  roomUnit,
  type ViolationSource,
  type ViolationStatus,
  type ViolationType,
} from './parking.constants';
import { violationTextVars } from './parking.notify.templates';
import { notifyNoNulls } from './parking.guest.service';
import { violationAdminDtos, violationCreateDto, violationOffenderDtos } from './parking.dto';
import { parkingPorts } from './parking.ports';
import {
  assertFineAmount,
  assertPhotos,
  assertPlace,
  fineable,
  mergeable,
  mergedPhotos,
  normaliseForLookup,
  repeatWarningDue,
  stripPlate,
  yearYYOf,
} from './parking.rules';
import {
  auditParking,
  emitAfterCommit,
  flatResidentUserIds,
  lockViolation,
  membersWith,
  nextParkingNo,
  onDutyGuards,
  parkingSettings,
  reasonRequired,
  slotCodes,
  slotNotFound,
  locationNotFound,
  snapshot,
  societyIdOf,
  todayOf,
  touchReports,
  tzOf,
  unitChangedAfterCommit,
  unitLabels,
  locationLabels,
  userIdOf,
  checkVersion,
  violationNotFound,
} from './parking.shared';
import { statusAfterMatch, violationMachine } from './parking.state';
import { addDaysYmd, startOfLocalDay } from './parking.time';
import type {
  OffenderRowDto,
  ViolationAdminDto,
  ViolationCreateDto,
  ViolationGateDto,
  ViolationOffenderDto,
} from './parking.types';

/**
 * Part 19.3 violations (BR-19-40 … 51, 8.14, 8.15, 8.22, 8.26): record (admin, gate, resident, system) with merge and plate matching, identify,
 * acknowledge, resolve, dismiss, fine through module 23, the admin and resident reads, repeat offenders and the module 17 unknown-vehicle hook.
 * Reporter identity (BR-19-44) appears only in `violationAdminDtos` and audit rows: never in offender notifications, `unit:` payloads or
 * `againstMyUnits`. Side effects are registered on `t` after every write (they run after commit).
 */

const isFeatureOn = (societyId: number, key: string): Promise<boolean> =>
  entitlements.isFeatureOn(societyId, key as never);
const invalidState = (message: string): AppError => new AppError(409, ERR.invalidState, message);
/** 8.14: a SYSTEM violation from the gate has no slot; it is placed "at the gate". */
export const GATE_PLACE_TEXT = 'Reported at the gate';

export interface ViolationInput {
  violationType: ViolationType;
  regNo?: string | null;
  slotId?: number | null;
  locationNodeId?: number | null;
  locationText?: string | null;
  photoFileIds: number[];
  note?: string | null;
  /** Gate and system only. */
  visitorEntryId?: number | null;
  /** Resident reporter flat (in `ctx.unitIds`). */
  unitId?: number;
}
export interface RecordResult {
  row: ParkingViolation;
  merged: boolean;
  dto: ViolationCreateDto;
}

// ------------------------------------------------------------------ matching (BR-19-41)
interface Match {
  vehicleId: number | null;
  offenderUnitId: number | null;
  guestAllotmentId: number | null;
}
/** A registered vehicle (PENDING_VERIFICATION, ACTIVE, BLOCKED), else an ACTIVE guest allotment with that plate, else null. */
async function matchOffender(societyId: number, regNo: string, t: Transaction): Promise<Match | null> {
  const v = await Vehicle.findOne({
    where: { societyId, regNo, status: { [Op.in]: [...REGISTERED_STATUSES] } },
    attributes: ['id', 'unitId'],
    transaction: t,
  });
  if (v) return { vehicleId: v.id, offenderUnitId: v.unitId, guestAllotmentId: null };
  const g = await SlotAllotment.findOne({
    where: { societyId, tenure: 'GUEST', status: 'ACTIVE', guestRegNo: regNo },
    attributes: ['id', 'unitId'],
    order: [['id', 'DESC']],
    transaction: t,
  });
  if (g) return { vehicleId: null, offenderUnitId: g.unitId, guestAllotmentId: g.id };
  return null;
}

// ------------------------------------------------------------------ side effects (section 10, 9.3)
async function placeOf(societyId: number, v: ParkingViolation, t?: Transaction) {
  const slotCode = v.slotId ? ((await slotCodes(societyId, [v.slotId], t)).get(v.slotId) ?? null) : null;
  const loc = v.locationNodeId
    ? ((await locationLabels(societyId, [v.locationNodeId])).get(v.locationNodeId) ?? null)
    : null;
  return { slotCode, place: slotCode ?? loc ?? v.locationText ?? '' };
}
/** Template data (no reporter field, BR-19-44). */
async function notifyData(societyId: number, v: ParkingViolation, t?: Transaction) {
  const { slotCode, place } = await placeOf(societyId, v, t);
  return {
    violationId: v.id,
    violationNo: v.violationNo,
    violationType: v.violationType,
    regNo: v.regNoDisplay ?? v.regNo,
    slotCode,
    place,
    status: v.status,
    ...violationTextVars(v.status, v.regNoDisplay ?? v.regNo),
  };
}
/** The offender flat is told (owner notice or, for a resident BLOCKING report, the high-priority blocking alert) plus the `unit:` event. */
async function tellOffender(t: Transaction, societyId: number, v: ParkingViolation, blocking: boolean) {
  const data = await notifyData(societyId, v, t);
  const flat = v.offenderUnitId ? await flatResidentUserIds(societyId, v.offenderUnitId) : [];
  if (blocking)
    notifyNoNulls(
      t,
      NOTIFY.blockingAlert,
      [...new Set([...flat, ...(await onDutyGuards(societyId))])],
      data,
      { societyId, urgent: true, sourceType: ENTITY.violation, sourceId: v.id },
    );
  else if (v.offenderUnitId)
    notifyNoNulls(t, NOTIFY.violationOwner, flat, data, {
      societyId,
      urgent: true,
      sourceType: ENTITY.violation,
      sourceId: v.id,
    });
  if (v.offenderUnitId)
    emitAfterCommit(t, roomUnit(v.offenderUnitId), RT.violationReported, {
      id: v.id,
      violationNo: v.violationNo,
      regNo: v.regNo,
      slotCode: data.slotCode,
      violationType: v.violationType,
    });
}
/** `parking.violation_update` to the reporter (never to the person acting). */
export async function tellReporter(t: Transaction, ctx: Ctx, v: ParkingViolation) {
  if (!v.reportedByUserId || v.reportedByUserId === userIdOf(ctx)) return;
  notifyNoNulls(t, NOTIFY.violationUpdate, [v.reportedByUserId], await notifyData(societyIdOf(ctx), v, t), {
    societyId: societyIdOf(ctx),
    sourceType: ENTITY.violation,
    sourceId: v.id,
  });
}
function updated(t: Transaction, societyId: number, v: ParkingViolation) {
  emitAfterCommit(t, roomAdmin(societyId), RT.violationUpdated, {
    id: v.id,
    violationNo: v.violationNo,
    status: v.status,
  });
  unitChangedAfterCommit(t, v.offenderUnitId);
  touchReports(t, societyId);
}

// ------------------------------------------------------------------ record (BR-19-40 … 43, BR-19-48, BR-19-51, BR-19-63)
/**
 * Records a violation inside `t` (8.14, 8.22). `trustedEntry`: module 17 already checked the visitor entry in its own transaction.
 * A report with the same plate and place as a non-final violation of the last 30 minutes merges into it (`merged: true`, no second notice).
 */
export async function recordViolation(
  ctx: Ctx,
  input: ViolationInput,
  source: ViolationSource,
  t: Transaction,
  o: { trustedEntry?: boolean } = {},
): Promise<RecordResult> {
  const societyId = societyIdOf(ctx);
  const at = now();
  if (source === 'RESIDENT') {
    assertUnitAccess(ctx, input.unitId!, ERR.unitNotFound);
    // BR-19-63: the route is open while SUSPENDED only for the blocking alert
    if (ctx.society?.status === 'SUSPENDED' && input.violationType !== 'BLOCKING') throw lockedSuspended();
    if (input.violationType === 'BLOCKING') await entitlements.assertFeature(ctx, ENT.blockMyCar as never);
  }
  const photoFileIds = input.photoFileIds ?? [];
  assertPhotos(photoFileIds);
  const locationText = input.locationText?.trim() || null;
  assertPlace({ slotId: input.slotId, locationNodeId: input.locationNodeId, locationText });
  const regNoDisplay = input.regNo?.trim() || null;
  const regNo = regNoDisplay ? normaliseForLookup(regNoDisplay, yearYYOf(todayOf(ctx))) : null;
  if (input.slotId) {
    const s = await ParkingSlot.findOne({
      where: { id: input.slotId, societyId, status: { [Op.in]: ['ACTIVE', 'OUT_OF_SERVICE'] } },
      attributes: ['id'],
      transaction: t,
    });
    if (!s) throw slotNotFound();
  }
  if (input.locationNodeId) {
    const n = await LocationNode.findOne({
      where: { id: input.locationNodeId, societyId, status: 'ACTIVE' },
      attributes: ['id'],
      transaction: t,
    });
    if (!n) throw locationNotFound();
  }
  if (input.visitorEntryId && !o.trustedEntry) {
    const e = await parkingPorts().gate.visitorEntry(societyId, input.visitorEntryId);
    if (!e) throw new NotFoundError(ERR.visitorEntryNotFound, 'Visitor entry not found');
  }
  const match = regNo ? await matchOffender(societyId, regNo, t) : null;
  if (
    source === 'RESIDENT' &&
    match?.vehicleId &&
    match.offenderUnitId &&
    (ctx.unitIds ?? []).includes(match.offenderUnitId)
  )
    throw new UnprocessableError(ERR.violationSelfReport, 'This vehicle is registered to your own flat', [
      { field: 'regNo', message: 'You cannot report a vehicle of your own flat' },
    ]);

  // BR-19-42 merge (row lock on the matched violation)
  if (regNo && (input.slotId || input.locationNodeId)) {
    const cand = await ParkingViolation.findOne({
      where: {
        societyId,
        regNo,
        status: { [Op.in]: [...OPEN_VIOLATION_STATUSES] },
        createdAt: { [Op.gte]: addMinutes(at, -LIMITS.mergeWindowMinutes) },
        ...(input.slotId ? { slotId: input.slotId } : { locationNodeId: input.locationNodeId }),
      },
      order: [['id', 'DESC']],
      transaction: t,
      lock: t.LOCK.UPDATE,
    });
    if (cand && mergeable(cand, { regNo, slotId: input.slotId, locationNodeId: input.locationNodeId }, at)) {
      const existing = cand.photoFileIds ?? [];
      const photos = mergedPhotos(existing, photoFileIds);
      const added = photos.filter(id => !existing.includes(id));
      if (added.length)
        await parkingPorts().files.link(ctx, added, 'parking_violation', cand.id, FILE_PURPOSE.record, t);
      const before = snapshot(cand);
      await cand.update(
        {
          duplicateCount: cand.duplicateCount + 1,
          photoFileIds: photos,
          version: cand.version + 1,
          updatedBy: userIdOf(ctx),
        },
        { transaction: t },
      );
      await auditParking(ctx, t, {
        action: AUDIT.violationMerged,
        entityType: ENTITY.violation,
        entityId: cand.id,
        entityLabel: cand.violationNo,
        before,
        after: {
          ...snapshot(cand),
          mergedReport: { source, reportedByUserId: userIdOf(ctx), reporterUnitId: input.unitId ?? null },
        },
      });
      emitAfterCommit(t, roomAdmin(societyId), RT.violationUpdated, {
        id: cand.id,
        violationNo: cand.violationNo,
        status: cand.status,
      });
      touchReports(t, societyId);
      const label = cand.offenderUnitId
        ? ((await unitLabels(societyId, [cand.offenderUnitId], t)).get(cand.offenderUnitId) ?? null)
        : null;
      return { row: cand, merged: true, dto: violationCreateDto(cand, label, true) };
    }
  }

  const violationNo = await nextParkingNo(societyId, NUMBER_SERIES.violation, t);
  const offenderUnitId = match?.offenderUnitId ?? null;
  const status = statusAfterMatch(!!offenderUnitId);
  const row = await ParkingViolation.create(
    {
      societyId,
      violationNo,
      violationType: input.violationType,
      source,
      reportedByUserId: source === 'SYSTEM' ? null : userIdOf(ctx),
      reporterUnitId: source === 'RESIDENT' ? input.unitId! : null,
      slotId: input.slotId ?? null,
      locationNodeId: input.locationNodeId ?? null,
      locationText,
      regNo,
      regNoDisplay,
      vehicleId: match?.vehicleId ?? null,
      offenderUnitId,
      guestAllotmentId: match?.guestAllotmentId ?? null,
      visitorEntryId: input.visitorEntryId ?? null,
      photoFileIds,
      note: input.note?.trim() || null,
      status,
      ownerNotifiedAt: offenderUnitId ? at : null,
      createdBy: userIdOf(ctx),
      updatedBy: userIdOf(ctx),
    },
    { transaction: t },
  );
  await parkingPorts().files.link(ctx, photoFileIds, 'parking_violation', row.id, FILE_PURPOSE.record, t);
  await auditParking(ctx, t, {
    action: AUDIT.violationReported,
    entityType: ENTITY.violation,
    entityId: row.id,
    entityLabel: row.violationNo,
    after: snapshot(row),
  });

  // after commit: offender flat (no reporter data), guards when nobody is matched, gate and admin rooms
  const blocking = source === 'RESIDENT' && row.violationType === 'BLOCKING';
  await tellOffender(t, societyId, row, blocking);
  const data = await notifyData(societyId, row, t);
  if (!offenderUnitId && !blocking)
    notifyNoNulls(t, NOTIFY.violationUnidentified, await onDutyGuards(societyId), data, {
      societyId,
      sourceType: ENTITY.violation,
      sourceId: row.id,
    });
  emitAfterCommit(t, roomGate(societyId), RT.violationCreated, {
    id: row.id,
    violationNo: row.violationNo,
    violationType: row.violationType,
    slotCode: data.slotCode,
    status: row.status,
  });
  emitAfterCommit(t, roomAdmin(societyId), RT.violationCreated, {
    id: row.id,
    violationNo: row.violationNo,
    status: row.status,
  });
  unitChangedAfterCommit(t, offenderUnitId);
  touchReports(t, societyId);
  const label = offenderUnitId
    ? ((await unitLabels(societyId, [offenderUnitId], t)).get(offenderUnitId) ?? null)
    : null;
  return { row, merged: false, dto: violationCreateDto(row, label, false) };
}

// ------------------------------------------------------------------ identify (BR-19-47)
export async function identifyViolation(
  ctx: Ctx,
  id: number,
  input: { version: number; regNo: string },
  t: Transaction,
): Promise<ViolationAdminDto> {
  const societyId = societyIdOf(ctx);
  const row = await lockViolation(societyId, id, t, input.version);
  if (!['OPEN', 'ESCALATED'].includes(row.status) || row.offenderUnitId)
    throw invalidState('Only an open violation without an offender can be identified');
  const regNoDisplay = input.regNo.trim();
  const regNo = normaliseForLookup(regNoDisplay, yearYYOf(todayOf(ctx)));
  const match = await matchOffender(societyId, regNo, t);
  const before = snapshot(row);
  const patch: Record<string, unknown> = {
    regNo,
    regNoDisplay,
    vehicleId: match?.vehicleId ?? null,
    guestAllotmentId: match?.guestAllotmentId ?? null,
    version: row.version + 1,
    updatedBy: userIdOf(ctx),
  };
  const found = !!match?.offenderUnitId;
  if (found)
    Object.assign(patch, {
      status: violationMachine.assert(row.status, 'IDENTIFY') as ViolationStatus,
      offenderUnitId: match!.offenderUnitId,
      ownerNotifiedAt: now(),
    });
  await row.update(patch, { transaction: t });
  await auditParking(ctx, t, {
    action: AUDIT.violationIdentified,
    entityType: ENTITY.violation,
    entityId: row.id,
    entityLabel: row.violationNo,
    before,
    after: snapshot(row),
  });
  if (found) {
    await tellOffender(t, societyId, row, false);
    await tellReporter(t, ctx, row);
  }
  updated(t, societyId, row);
  return (await violationAdminDtos(societyId, [row], t))[0]!;
}

// ------------------------------------------------------------------ resolve, dismiss, acknowledge (BR-19-45, BR-19-49)
/** BR-19-49 (Premium): the confirmed count of the offender flat crossed the threshold and no warning went out in this window. */
async function repeatWarning(ctx: Ctx, row: ParkingViolation, t: Transaction): Promise<void> {
  const societyId = societyIdOf(ctx);
  if (!row.offenderUnitId || !row.isConfirmed) return;
  if (!(await isFeatureOn(societyId, ENT.repeatOffenders))) return;
  const s = await parkingSettings(societyId);
  const at = now();
  const since = new Date(at.getTime() - s.repeatOffenderWindowDays * 86_400_000);
  const base = { societyId, offenderUnitId: row.offenderUnitId };
  const confirmed = await ParkingViolation.count({
    where: { ...base, status: 'RESOLVED', isConfirmed: true, createdAt: { [Op.gte]: since } },
    transaction: t,
  });
  const warned = await ParkingViolation.count({
    where: { ...base, warningSentAt: { [Op.gte]: since } },
    transaction: t,
  });
  if (!repeatWarningDue(confirmed, s.repeatOffenderWarnCount, warned > 0)) return;
  await row.update({ warningSentAt: at }, { transaction: t });
  await auditParking(ctx, t, {
    action: AUDIT.violationWarningSent,
    entityType: ENTITY.violation,
    entityId: row.id,
    entityLabel: row.violationNo,
    after: {
      offenderUnitId: row.offenderUnitId,
      confirmedCount: confirmed,
      windowDays: s.repeatOffenderWindowDays,
    },
  });
  const label = (await unitLabels(societyId, [row.offenderUnitId], t)).get(row.offenderUnitId) ?? '';
  notifyNoNulls(
    t,
    NOTIFY.repeatOffenderWarning,
    await flatResidentUserIds(societyId, row.offenderUnitId, { relations: ['OWNER', 'CO_OWNER', 'TENANT'] }),
    { unitLabel: label, confirmedCount: confirmed, windowDays: s.repeatOffenderWindowDays },
    { societyId, sourceType: ENTITY.violation, sourceId: row.id },
  );
}

async function resolveLocked(
  ctx: Ctx,
  row: ParkingViolation,
  input: { isConfirmed: boolean; resolutionNote?: string | null },
  t: Transaction,
): Promise<ParkingViolation> {
  const societyId = societyIdOf(ctx);
  const to = violationMachine.assert(row.status, 'RESOLVE') as ViolationStatus;
  const before = snapshot(row);
  await row.update(
    {
      status: to,
      isConfirmed: input.isConfirmed,
      resolvedAt: now(),
      resolvedBy: userIdOf(ctx),
      resolutionNote: input.resolutionNote?.trim() || null,
      version: row.version + 1,
      updatedBy: userIdOf(ctx),
    },
    { transaction: t },
  );
  await auditParking(ctx, t, {
    action: AUDIT.violationResolved,
    entityType: ENTITY.violation,
    entityId: row.id,
    entityLabel: row.violationNo,
    before,
    after: snapshot(row),
  });
  await repeatWarning(ctx, row, t);
  await tellReporter(t, ctx, row);
  updated(t, societyId, row);
  return row;
}

/** Admin (`isConfirmed` default true) and gate (always true) resolve. */
export async function resolveViolation(
  ctx: Ctx,
  id: number,
  input: { version: number; isConfirmed?: boolean; resolutionNote?: string | null },
  t: Transaction,
): Promise<ViolationAdminDto> {
  const societyId = societyIdOf(ctx);
  const row = await lockViolation(societyId, id, t, input.version);
  await resolveLocked(
    ctx,
    row,
    { isConfirmed: input.isConfirmed ?? true, resolutionNote: input.resolutionNote },
    t,
  );
  return (await violationAdminDtos(societyId, [row], t))[0]!;
}

/** Reporter confirms resolved (8.22): `isConfirmed` always true; another person's report → 404. */
export async function resolveMyReport(
  ctx: Ctx,
  id: number,
  input: { version: number; resolutionNote?: string | null },
  t: Transaction,
) {
  const societyId = societyIdOf(ctx);
  const row = await lockViolation(societyId, id, t);
  if (!userIdOf(ctx) || row.reportedByUserId !== userIdOf(ctx)) throw violationNotFound();
  checkVersion(row, input.version);
  await resolveLocked(ctx, row, { isConfirmed: true, resolutionNote: input.resolutionNote }, t);
  return withoutReporter((await violationAdminDtos(societyId, [row], t))[0]!);
}

export async function dismissViolation(
  ctx: Ctx,
  id: number,
  input: { version: number; reason?: string | null },
  t: Transaction,
): Promise<ViolationAdminDto> {
  const societyId = societyIdOf(ctx);
  const reason = input.reason?.trim() ?? '';
  if (reason.length < LIMITS.reasonMin) throw reasonRequired();
  const row = await lockViolation(societyId, id, t, input.version);
  const to = violationMachine.assert(row.status, 'DISMISS') as ViolationStatus;
  const before = snapshot(row);
  await row.update(
    {
      status: to,
      isConfirmed: false,
      resolvedAt: now(),
      resolvedBy: userIdOf(ctx),
      resolutionNote: reason,
      version: row.version + 1,
      updatedBy: userIdOf(ctx),
    },
    { transaction: t },
  );
  await auditParking(ctx, t, {
    action: AUDIT.violationDismissed,
    entityType: ENTITY.violation,
    entityId: row.id,
    entityLabel: row.violationNo,
    before,
    after: snapshot(row),
    reason,
  });
  await tellReporter(t, ctx, row);
  updated(t, societyId, row);
  return (await violationAdminDtos(societyId, [row], t))[0]!;
}

/** Offender flat "Moving now" (8.22): the caller's flat must be the offender (else 404); OWNER_NOTIFIED or ESCALATED → ACKNOWLEDGED. */
export async function acknowledgeViolation(
  ctx: Ctx,
  id: number,
  version: number,
  t: Transaction,
): Promise<ViolationOffenderDto> {
  const societyId = societyIdOf(ctx);
  const row = await lockViolation(societyId, id, t);
  if (!row.offenderUnitId || !(ctx.unitIds ?? []).includes(row.offenderUnitId)) throw violationNotFound();
  checkVersion(row, version);
  const to = violationMachine.assert(row.status, 'ACKNOWLEDGE') as ViolationStatus;
  const before = snapshot(row);
  await row.update(
    { status: to, acknowledgedAt: now(), version: row.version + 1, updatedBy: userIdOf(ctx) },
    { transaction: t },
  );
  await auditParking(ctx, t, {
    action: AUDIT.violationAcknowledged,
    entityType: ENTITY.violation,
    entityId: row.id,
    entityLabel: row.violationNo,
    before,
    after: snapshot(row),
  });
  await tellReporter(t, ctx, row);
  updated(t, societyId, row);
  return (await violationOffenderDtos(societyId, [row]))[0]!;
}

// ------------------------------------------------------------------ fine (BR-19-50, 8.15)
export async function fineViolation(
  ctx: Ctx,
  id: number,
  input: { version: number; finePaise?: number; description: string },
  t: Transaction,
) {
  const societyId = societyIdOf(ctx);
  const row = await lockViolation(societyId, id, t, input.version);
  if (
    !fineable({
      status: row.status,
      isConfirmed: row.isConfirmed === null ? null : Boolean(row.isConfirmed),
      offenderUnitId: row.offenderUnitId,
      ruleViolationId: row.ruleViolationId,
    })
  )
    throw new UnprocessableError(
      ERR.violationNotFineable,
      'Only a resolved, confirmed violation of a known flat that is not fined yet can be fined',
    );
  violationMachine.assert(row.status, 'FINE');
  const finePaise = input.finePaise ?? (await parkingSettings(societyId)).defaultFinePaise;
  assertFineAmount(finePaise);
  if (row.reportedByUserId) assertMakerChecker(ctx, row.reportedByUserId);
  const rv = await parkingPorts().ruleViolations.create(
    ctx,
    {
      unitId: row.offenderUnitId!,
      ruleKey: FINE_RULE_KEY,
      description: input.description.trim(),
      finePaise,
      refType: 'parking_violation',
      refId: row.id,
    },
    t,
  );
  const before = snapshot(row);
  const at = now();
  await row.update(
    {
      finePaise,
      ruleViolationId: rv.id,
      fineLeviedAt: at,
      fineLeviedBy: userIdOf(ctx),
      version: row.version + 1,
      updatedBy: userIdOf(ctx),
    },
    { transaction: t },
  );
  await auditParking(ctx, t, {
    action: AUDIT.violationFined,
    entityType: ENTITY.violation,
    entityId: row.id,
    entityLabel: row.violationNo,
    before,
    after: { ...snapshot(row), finePaise, ruleViolationId: rv.id },
  });
  updated(t, societyId, row);
  return {
    id: row.id,
    violationNo: row.violationNo,
    finePaise,
    ruleViolationId: rv.id,
    fineLeviedAt: at.toISOString(),
    version: row.version,
  };
}

// ------------------------------------------------------------------ module 17 hook (BR-19-51)
export async function unknownVehicle(
  ctx: Ctx,
  input: { regNo: string; visitorEntryId: number | null; photoFileIds: number[] },
  t: Transaction,
): Promise<{ violationId: number | null }> {
  const societyId = societyIdOf(ctx);
  if (!(await isFeatureOn(societyId, ENT.unknownVehicle))) return { violationId: null };
  if (input.photoFileIds.length) {
    const r = await recordViolation(
      ctx,
      {
        violationType: 'UNREGISTERED_VEHICLE',
        regNo: input.regNo,
        locationText: GATE_PLACE_TEXT,
        photoFileIds: input.photoFileIds,
        visitorEntryId: input.visitorEntryId,
      },
      'SYSTEM',
      t,
      { trustedEntry: true },
    );
    return { violationId: r.row.id };
  }
  notifyNoNulls(
    t,
    NOTIFY.unknownVehicle,
    await membersWith(societyId, PERM.violationsEdit),
    { regNo: input.regNo, visitorEntryId: input.visitorEntryId },
    { societyId },
  );
  return { violationId: null };
}

// ------------------------------------------------------------------ reads (8.14, 8.15, 8.22)
export interface ViolationListQuery {
  status?: ViolationStatus[];
  violationType?: ViolationType;
  source?: ViolationSource;
  offenderUnitId?: number;
  slotId?: number;
  from?: string;
  to?: string;
  regNo?: string;
  fined?: boolean;
  sortBy: 'createdAt' | 'status';
  sortOrder: 'asc' | 'desc';
  page: number;
  limit: number;
}
export async function listViolations(
  ctx: Ctx,
  q: ViolationListQuery,
): Promise<{ items: ViolationAdminDto[]; pagination: PageMeta }> {
  const societyId = societyIdOf(ctx);
  const tz = tzOf(ctx);
  const where: Record<string | symbol, unknown> = {
    societyId,
    status: { [Op.in]: q.status?.length ? q.status : [...OPEN_VIOLATION_STATUSES] },
    ...(q.violationType ? { violationType: q.violationType } : {}),
    ...(q.source ? { source: q.source } : {}),
    ...(q.offenderUnitId ? { offenderUnitId: q.offenderUnitId } : {}),
    ...(q.slotId ? { slotId: q.slotId } : {}),
    ...(q.regNo ? { regNo: { [Op.like]: `%${stripPlate(q.regNo)}%` } } : {}),
    ...(q.fined === undefined ? {} : { ruleViolationId: q.fined ? { [Op.ne]: null } : null }),
  };
  if (q.from || q.to)
    where.createdAt = {
      ...(q.from ? { [Op.gte]: startOfLocalDay(q.from, tz) } : {}),
      ...(q.to ? { [Op.lt]: startOfLocalDay(addDaysYmd(q.to, 1), tz) } : {}),
    };
  const { rows, count } = await ParkingViolation.findAndCountAll({
    where: where as WhereOptions,
    order: [
      [q.sortBy, q.sortOrder.toUpperCase()],
      ['id', q.sortOrder.toUpperCase()],
    ],
    limit: q.limit,
    offset: (q.page - 1) * q.limit,
  });
  return { items: await violationAdminDtos(societyId, rows), pagination: pageMeta(q.page, q.limit, count) };
}

/**
 * Deviation (README, no 8.x route): `GET /gate/parking/violations`, the society's open violations for the guard screen (any device's reports),
 * oldest escalations first is the client's choice through `sortOrder`. Minimal fields: never the reporter (BR-19-44), photos, notes or fines.
 */
export async function listGateViolations(
  ctx: Ctx,
  q: { violationType?: ViolationType; sortOrder: 'asc' | 'desc'; page: number; limit: number },
): Promise<{ items: ViolationGateDto[]; pagination: PageMeta }> {
  const societyId = societyIdOf(ctx);
  const { rows, count } = await ParkingViolation.findAndCountAll({
    where: {
      societyId,
      status: { [Op.in]: [...OPEN_VIOLATION_STATUSES] },
      ...(q.violationType ? { violationType: q.violationType } : {}),
    },
    order: [
      ['createdAt', q.sortOrder.toUpperCase()],
      ['id', q.sortOrder.toUpperCase()],
    ],
    limit: q.limit,
    offset: (q.page - 1) * q.limit,
  });
  const codes = await slotCodes(
    societyId,
    rows.map(r => r.slotId),
  );
  const labels = await unitLabels(
    societyId,
    rows.map(r => r.offenderUnitId),
  );
  const locs = await locationLabels(
    societyId,
    rows.map(r => r.locationNodeId),
  );
  const items = rows.map(r => ({
    id: r.id,
    violationNo: r.violationNo,
    violationType: r.violationType,
    status: r.status,
    regNo: r.regNo,
    regNoDisplay: r.regNoDisplay,
    slotCode: r.slotId ? (codes.get(r.slotId) ?? null) : null,
    location: r.locationNodeId ? (locs.get(r.locationNodeId) ?? null) : null,
    locationText: r.locationText,
    offenderUnitLabel: r.offenderUnitId ? (labels.get(r.offenderUnitId) ?? null) : null,
    createdAt: r.createdAt.toISOString(),
    escalatedAt: r.escalatedAt ? r.escalatedAt.toISOString() : null,
    version: r.version,
  }));
  return { items, pagination: pageMeta(q.page, q.limit, count) };
}

const TIMELINE_LABEL: Record<string, string> = {
  [AUDIT.violationReported]: 'Reported',
  [AUDIT.violationMerged]: 'Reported again',
  [AUDIT.violationIdentified]: 'Vehicle identified',
  [AUDIT.violationAcknowledged]: 'Owner is moving the vehicle',
  [AUDIT.violationEscalated]: 'Escalated',
  [AUDIT.violationResolved]: 'Resolved',
  [AUDIT.violationDismissed]: 'Dismissed',
  [AUDIT.violationFined]: 'Fined',
  [AUDIT.violationWarningSent]: 'Repeat offender warning sent',
};
async function photoUrls(fileIds: number[]) {
  const out: { fileId: number; url: string }[] = [];
  for (const fileId of fileIds) {
    const u = await parkingPorts().files.downloadUrl(fileId, LIMITS.photoUrlMinutes);
    if (u) out.push({ fileId, url: u.url });
  }
  return out;
}

/** Admin detail: the list item plus photos (5-minute URLs), notes, timestamps and the audit timeline. */
export async function violationDetail(ctx: Ctx, id: number) {
  const societyId = societyIdOf(ctx);
  const row = await ParkingViolation.findOne({ where: { id, societyId } });
  if (!row) throw violationNotFound();
  const log = await AuditLog.findAll({
    where: { societyId, entityType: ENTITY.violation, entityId: String(row.id) },
    order: [['id', 'ASC']],
    attributes: ['action', 'actorName', 'createdAt'],
  });
  const iso = (d: Date | null | undefined) => (d ? d.toISOString() : null);
  return {
    ...(await violationAdminDtos(societyId, [row]))[0]!,
    note: row.note,
    visitorEntryId: row.visitorEntryId,
    ownerNotifiedAt: iso(row.ownerNotifiedAt),
    acknowledgedAt: iso(row.acknowledgedAt),
    resolvedAt: iso(row.resolvedAt),
    resolutionNote: row.resolutionNote,
    warningSentAt: iso(row.warningSentAt),
    photos: await photoUrls(row.photoFileIds ?? []),
    timeline: log.map(l => ({
      at: iso(l.createdAt ?? null),
      label: TIMELINE_LABEL[l.action] ?? l.action,
      byName: l.actorName,
    })),
  };
}

/** 8.15 repeat offenders: confirmed violations per flat in the window, at least `minCount`, by count. */
export async function offenders(
  ctx: Ctx,
  q: { windowDays?: number; minCount?: number; page: number; limit: number },
): Promise<{ items: OffenderRowDto[]; pagination: PageMeta }> {
  const societyId = societyIdOf(ctx);
  const s = await parkingSettings(societyId);
  const windowDays = q.windowDays ?? s.repeatOffenderWindowDays;
  const minCount = q.minCount ?? s.repeatOffenderWarnCount;
  const since = new Date(now().getTime() - windowDays * 86_400_000);
  const rows = await sequelize.query<{
    unitId: number;
    confirmedCount: number;
    lastViolationAt: Date;
    finedCount: number;
    warningSentAt: Date | null;
  }>(
    `SELECT offenderUnitId AS unitId, COUNT(*) AS confirmedCount, MAX(createdAt) AS lastViolationAt,
            SUM(ruleViolationId IS NOT NULL) AS finedCount, MAX(warningSentAt) AS warningSentAt
       FROM parking_violations
      WHERE societyId = :societyId AND offenderUnitId IS NOT NULL AND status = 'RESOLVED' AND isConfirmed = 1
        AND createdAt >= :since
      GROUP BY offenderUnitId HAVING COUNT(*) >= :minCount
      ORDER BY confirmedCount DESC, lastViolationAt DESC, unitId ASC`,
    { replacements: { societyId, since, minCount }, type: QueryTypes.SELECT },
  );
  const labels = await unitLabels(
    societyId,
    rows.map(r => Number(r.unitId)),
  );
  const all = rows.map(r => ({
    unitId: Number(r.unitId),
    unitLabel: labels.get(Number(r.unitId)) ?? '',
    confirmedCount: Number(r.confirmedCount),
    lastViolationAt: new Date(r.lastViolationAt).toISOString(),
    finedCount: Number(r.finedCount),
    warningSentAt: r.warningSentAt ? new Date(r.warningSentAt).toISOString() : null,
  }));
  return {
    items: all.slice((q.page - 1) * q.limit, q.page * q.limit),
    pagination: pageMeta(q.page, q.limit, all.length),
  };
}

/** The resident's own reports: the admin item without `reporter` (it is the caller). */
export function withoutReporter(d: ViolationAdminDto): Omit<ViolationAdminDto, 'reporter'> {
  const { reporter: _r, ...rest } = d;
  return rest;
}
const ME_ROWS = 50;
/** 8.22 GET: `{ reportedByMe, againstMyUnits }`; the offender side never carries a reporter field (BR-19-44) and shows one photo. */
export async function myViolations(ctx: Ctx) {
  const societyId = societyIdOf(ctx);
  const me = userIdOf(ctx);
  const unitIds = ctx.unitIds ?? [];
  const mine = me
    ? await ParkingViolation.findAll({
        where: { societyId, reportedByUserId: me },
        order: [['id', 'DESC']],
        limit: ME_ROWS,
      })
    : [];
  const against = unitIds.length
    ? await ParkingViolation.findAll({
        where: { societyId, offenderUnitId: { [Op.in]: unitIds } },
        order: [['id', 'DESC']],
        limit: ME_ROWS,
      })
    : [];
  return {
    reportedByMe: (await violationAdminDtos(societyId, mine)).map(withoutReporter),
    againstMyUnits: await violationOffenderDtos(societyId, against, async r => {
      const first = (r.photoFileIds ?? [])[0];
      if (!first) return null;
      return (await parkingPorts().files.downloadUrl(first, LIMITS.photoUrlMinutes))?.url ?? null;
    }),
  };
}
