import { Op, type Transaction, type WhereOptions } from 'sequelize';
import { DomesticHelp, DomesticHelpUnit, SocietyStaff, StaffAttendance, StaffShift } from '../../models';
import { now } from '../../lib/clock';
import { enqueue } from '../../lib/queue';
import { AppError, UnprocessableError } from '../../utils/errors';
import type { Ctx } from '../../types/context';
import {
  AUDIT,
  ENTITY,
  ERR,
  JOBS,
  LIMITS,
  RT,
  STAFF_QUEUE,
  jobIdExport,
  roomGate,
  type PersonType,
} from './staff.constants';
import { visitDtos } from './staff.dto';
import { assertSummaryMonth } from './staff.attendance.reports';
import type { CorrectVisitInput, ManualVisitInput, VisitListQuery } from './staff.attendance.validation';
import { assertVisitTimes, lateMinutesFor, matchShift, visitsOverlap } from './staff.rules';
import {
  assertGateNode,
  attendanceNotFound,
  auditStaff,
  emitAfterCommit,
  helpNotFound,
  locationLabels,
  lockAttendance,
  lockHelp,
  lockStaff,
  snapshot,
  societyIdOf,
  staffNotFound,
  staffSettings,
  staffTx,
  todayOf,
  touchReports,
  tzOf,
  unitLabels,
  userIdOf,
} from './staff.shared';
import { visitMachine, visitStateOf } from './staff.state';
import { daysBetween, localDateOf } from './staff.time';
import type { InsideDto, InsideRowDto, VisitDto } from './staff.types';

/**
 * Part 20.3 attendance register (8.17, BR-20-40): visits list, inside now, manual visits, corrections, voids and the export request. Manual
 * visits do not use `lifecycle.recordVisit` (20.4's gate core): they are closed `MANUAL` rows. Lock order: the person row, then shifts, then
 * attendance rows. After any change the shift's lateness is re-derived (BR-20-30: `lateMinutes` only on the first non-void visit of a shift).
 */

const lateGrace = async (societyId: number): Promise<number> =>
  (await staffSettings(societyId)).lateGraceMinutes;

// ------------------------------------------------------------------ GET /staff/attendance
export async function listVisits(
  ctx: Ctx,
  q: VisitListQuery,
): Promise<{
  items: VisitDto[];
  pagination: { page: number; limit: number; total: number; totalPages: number };
}> {
  const sid = societyIdOf(ctx);
  if (q.fromDate > q.toDate || daysBetween(q.fromDate, q.toDate) + 1 > LIMITS.attendanceRangeDays)
    throw new UnprocessableError(ERR.visitRangeInvalid, `Choose at most ${LIMITS.attendanceRangeDays} days`, [
      { field: 'toDate', message: 'Range too long' },
    ]);
  const where: WhereOptions = {
    societyId: sid,
    recordType: 'VISIT',
    workDate: { [Op.between]: [q.fromDate, q.toDate] },
    ...(q.personType ? { personType: q.personType } : {}),
    ...(q.staffId ? { staffId: q.staffId } : {}),
    ...(q.domesticHelpId ? { domesticHelpId: q.domesticHelpId } : {}),
    ...(q.method ? { inMethod: q.method } : {}),
    ...(q.missingExit !== undefined ? { missingExit: q.missingExit } : {}),
    ...(q.includeVoid ? {} : { voidedAt: null }),
  };
  const { rows, count } = await StaffAttendance.findAndCountAll({
    where,
    order: [
      ['inAt', q.sortOrder === 'asc' ? 'ASC' : 'DESC'],
      ['id', q.sortOrder === 'asc' ? 'ASC' : 'DESC'],
    ],
    limit: q.limit,
    offset: (q.page - 1) * q.limit,
  });
  return {
    items: await visitDtos(sid, rows, await lateGrace(sid)),
    pagination: { page: q.page, limit: q.limit, total: count, totalPages: Math.ceil(count / q.limit) },
  };
}

// ------------------------------------------------------------------ GET /staff/attendance/inside
export async function insideNow(ctx: Ctx): Promise<InsideDto> {
  const sid = societyIdOf(ctx);
  const open = await StaffAttendance.findAll({
    where: { societyId: sid, recordType: 'VISIT', outAt: null, voidedAt: null },
    attributes: ['id', 'personType', 'staffId', 'domesticHelpId', 'inAt', 'inLocationNodeId'],
    order: [['inAt', 'DESC']],
    limit: LIMITS.insideMax,
  });
  const staffIds = open.filter(v => v.staffId).map(v => v.staffId!);
  const helpIds = open.filter(v => v.domesticHelpId).map(v => v.domesticHelpId!);
  const [staff, helpRows, links, gates] = await Promise.all([
    staffIds.length
      ? SocietyStaff.findAll({
          where: { societyId: sid, id: { [Op.in]: staffIds } },
          attributes: ['id', 'name', 'category', 'photoFileId'],
          paranoid: false,
        })
      : [],
    helpIds.length
      ? DomesticHelp.findAll({
          where: { societyId: sid, id: { [Op.in]: helpIds } },
          attributes: ['id', 'name', 'helpType', 'photoFileId'],
          paranoid: false,
        })
      : [],
    helpIds.length
      ? DomesticHelpUnit.findAll({
          where: { societyId: sid, domesticHelpId: { [Op.in]: helpIds }, status: 'ACTIVE' },
          attributes: ['domesticHelpId', 'unitId'],
        })
      : [],
    locationLabels(
      sid,
      open.map(v => v.inLocationNodeId),
    ),
  ]);
  const labels = await unitLabels(
    sid,
    links.map(l => l.unitId),
  );
  const sById = new Map(staff.map(s => [s.id, s]));
  const hById = new Map(helpRows.map(h => [h.id, h]));
  const unitsOf = new Map<number, string[]>();
  for (const l of links)
    unitsOf.set(l.domesticHelpId, [...(unitsOf.get(l.domesticHelpId) ?? []), labels.get(l.unitId) ?? '']);
  const out: InsideDto = { staff: [], help: [] };
  for (const v of open) {
    const gate = v.inLocationNodeId ? (gates.get(v.inLocationNodeId) ?? null) : null;
    if (v.personType === 'STAFF') {
      const s = sById.get(v.staffId!);
      out.staff.push(
        row(v, 'STAFF', v.staffId!, s?.name ?? '', s?.category ?? '', s?.photoFileId ?? null, gate, []),
      );
    } else {
      const h = hById.get(v.domesticHelpId!);
      out.help.push(
        row(
          v,
          'HELP',
          v.domesticHelpId!,
          h?.name ?? '',
          h?.helpType ?? '',
          h?.photoFileId ?? null,
          gate,
          (unitsOf.get(v.domesticHelpId!) ?? []).sort(),
        ),
      );
    }
  }
  return out;
}
function row(
  v: StaffAttendance,
  personType: PersonType,
  personId: number,
  name: string,
  label: string,
  photoFileId: number | null,
  gate: string | null,
  units: string[],
): InsideRowDto {
  return {
    visitId: v.id,
    personType,
    personId,
    name,
    label,
    photoFileId,
    inAt: v.inAt!.toISOString(),
    gate,
    units,
  };
}

// ------------------------------------------------------------------ shared write helpers
async function lockPerson(societyId: number, personType: PersonType, personId: number, t: Transaction) {
  return personType === 'STAFF' ? lockStaff(societyId, personId, t) : lockHelp(societyId, personId, t);
}

/** BR-20-40: no overlap with another non-void visit of the person (`409 VISIT_OVERLAP`). */
async function assertNoOverlap(
  societyId: number,
  personType: PersonType,
  personId: number,
  span: { id?: number; inAt: Date; outAt: Date | null },
  t: Transaction,
): Promise<void> {
  const at = now();
  const end = span.outAt ?? at;
  const others = await StaffAttendance.findAll({
    where: {
      societyId,
      recordType: 'VISIT',
      [personType === 'STAFF' ? 'staffId' : 'domesticHelpId']: personId,
      voidedAt: null,
      ...(span.id ? { id: { [Op.ne]: span.id } } : {}),
      inAt: { [Op.lt]: end },
      [Op.or]: [{ outAt: null }, { outAt: { [Op.gt]: span.inAt } }],
    },
    attributes: ['id', 'inAt', 'outAt'],
    transaction: t,
  });
  const clash = others.filter(o => visitsOverlap({ inAt: o.inAt!, outAt: o.outAt ?? null }, span, at));
  if (clash.length)
    throw new AppError(409, ERR.visitOverlap, 'This visit overlaps another visit of the same person', [
      { field: 'inAt', message: 'Overlaps another visit', visitIds: clash.map(c => c.id) },
    ]);
}

/** BR-20-30: the PUBLISHED shift a staff visit starting at `inAt` matches, or null. */
async function shiftFor(
  societyId: number,
  staffId: number,
  inAt: Date,
  t: Transaction,
): Promise<StaffShift | null> {
  const shifts = await StaffShift.findAll({
    where: {
      societyId,
      staffId,
      status: 'PUBLISHED',
      startAt: { [Op.lte]: new Date(inAt.getTime() + LIMITS.shiftMatchEarlyMinutes * 60_000) },
      endAt: { [Op.gt]: inAt },
    },
    attributes: ['id', 'startAt', 'endAt'],
    transaction: t,
  });
  return matchShift(shifts, inAt);
}

/** BR-20-30: `lateMinutes` on the first non-void visit of the shift only (re-derived after any change). */
export async function relateShift(societyId: number, shiftId: number | null, t: Transaction): Promise<void> {
  if (!shiftId) return;
  const shift = await StaffShift.findOne({
    where: { id: shiftId, societyId },
    attributes: ['id', 'startAt'],
    transaction: t,
  });
  if (!shift) return;
  const visits = await StaffAttendance.findAll({
    where: { societyId, recordType: 'VISIT', staffShiftId: shiftId, voidedAt: null },
    attributes: ['id', 'inAt', 'lateMinutes'],
    order: [
      ['inAt', 'ASC'],
      ['id', 'ASC'],
    ],
    transaction: t,
  });
  for (const [i, v] of visits.entries()) {
    const late = lateMinutesFor(shift.startAt, v.inAt!, i === 0);
    if ((v.lateMinutes ?? null) !== late)
      await StaffAttendance.update({ lateMinutes: late }, { where: { id: v.id }, transaction: t });
  }
}

const visitLabel = (v: StaffAttendance): string => `${v.personType} visit ${v.workDate}`;

/** The VISIT row, its person locked first (BR-20-38 order), then the row with its version. */
async function lockVisitWithPerson(
  societyId: number,
  id: number,
  version: number,
  t: Transaction,
): Promise<StaffAttendance> {
  const pre = await StaffAttendance.findOne({
    where: { id, societyId, recordType: 'VISIT' },
    attributes: ['id', 'personType', 'staffId', 'domesticHelpId'],
    transaction: t,
  });
  if (!pre) throw attendanceNotFound();
  if (pre.personType === 'STAFF')
    await SocietyStaff.findOne({
      where: { id: pre.staffId!, societyId },
      transaction: t,
      lock: t.LOCK.UPDATE,
      paranoid: false,
    });
  else
    await DomesticHelp.findOne({
      where: { id: pre.domesticHelpId!, societyId },
      transaction: t,
      lock: t.LOCK.UPDATE,
      paranoid: false,
    });
  return lockAttendance(societyId, id, t, { version });
}

// ------------------------------------------------------------------ POST /staff/attendance/visits
export async function createManualVisit(
  ctx: Ctx,
  input: ManualVisitInput,
  t: Transaction,
): Promise<VisitDto> {
  const sid = societyIdOf(ctx);
  const at = now();
  try {
    await lockPerson(sid, input.personType, input.personId, t);
  } catch (e) {
    if (e instanceof AppError && e.status === 404)
      throw input.personType === 'STAFF' ? staffNotFound() : helpNotFound();
    throw e;
  }
  assertVisitTimes(input.inAt, input.outAt, at);
  if (input.inLocationNodeId) await assertGateNode(sid, input.inLocationNodeId);
  await assertNoOverlap(sid, input.personType, input.personId, { inAt: input.inAt, outAt: input.outAt }, t);
  const shift = input.personType === 'STAFF' ? await shiftFor(sid, input.personId, input.inAt, t) : null;
  const userId = userIdOf(ctx);
  const visit = await StaffAttendance.create(
    {
      societyId: sid,
      recordType: 'VISIT',
      personType: input.personType,
      staffId: input.personType === 'STAFF' ? input.personId : null,
      domesticHelpId: input.personType === 'HELP' ? input.personId : null,
      workDate: localDateOf(input.inAt, tzOf(ctx)),
      inAt: input.inAt,
      outAt: input.outAt,
      inMethod: 'MANUAL',
      outMethod: 'MANUAL',
      inRecordedBy: userId,
      outRecordedBy: userId,
      inLocationNodeId: input.inLocationNodeId ?? null,
      staffShiftId: shift?.id ?? null,
      correctionReason: input.reason,
      createdBy: userId,
      updatedBy: userId,
    },
    { transaction: t },
  );
  await relateShift(sid, shift?.id ?? null, t);
  await visit.reload({ transaction: t });
  await auditStaff(ctx, t, {
    action: AUDIT.manualCreated,
    entityType: ENTITY.attendance,
    entityId: visit.id,
    entityLabel: visitLabel(visit),
    after: snapshot(visit),
    reason: input.reason,
  });
  touchReports(t, sid);
  return (await visitDtos(sid, [visit], await lateGrace(sid), t))[0]!;
}

// ------------------------------------------------------------------ PATCH /staff/attendance/visits/:id
export async function correctVisit(
  ctx: Ctx,
  id: number,
  input: CorrectVisitInput,
  t: Transaction,
): Promise<VisitDto> {
  const sid = societyIdOf(ctx);
  const at = now();
  const visit = await lockVisitWithPerson(sid, id, input.version, t);
  visitMachine.assert(
    visitStateOf({ outAt: visit.outAt ?? null, voidedAt: visit.voidedAt ?? null }),
    'CORRECT',
  );
  const before = snapshot(visit);
  const wasOpen = !visit.outAt;
  const inAt = input.inAt ?? visit.inAt!;
  const outAt = input.outAt ?? visit.outAt ?? null;
  assertVisitTimes(inAt, outAt, at);
  const personId = Number(visit.personType === 'STAFF' ? visit.staffId : visit.domesticHelpId);
  await assertNoOverlap(sid, visit.personType, personId, { id: visit.id, inAt, outAt }, t);
  const oldShiftId = visit.staffShiftId ?? null;
  const shift = visit.personType === 'STAFF' ? await shiftFor(sid, personId, inAt, t) : null;
  const userId = userIdOf(ctx);
  visit.set({
    inAt,
    outAt,
    workDate: localDateOf(inAt, tzOf(ctx)),
    staffShiftId: shift?.id ?? null,
    lateMinutes: shift ? visit.lateMinutes : null,
    correctionReason: input.reason,
    version: visit.version + 1,
    updatedBy: userId,
  });
  if (input.outAt) visit.set({ outMethod: 'MANUAL', outRecordedBy: userId, missingExit: false });
  await visit.save({ transaction: t });
  await relateShift(sid, oldShiftId, t);
  if (shift && shift.id !== oldShiftId) await relateShift(sid, shift.id, t);
  else if (shift) await relateShift(sid, shift.id, t);
  await visit.reload({ transaction: t });
  await auditStaff(ctx, t, {
    action: AUDIT.visitCorrected,
    entityType: ENTITY.attendance,
    entityId: visit.id,
    entityLabel: visitLabel(visit),
    before,
    after: snapshot(visit),
    reason: input.reason,
  });
  if (wasOpen && visit.outAt)
    emitAfterCommit(t, roomGate(sid), RT.insideChanged, {
      personType: visit.personType,
      personId,
      direction: 'OUT',
      at: visit.outAt.toISOString(),
    });
  touchReports(t, sid);
  return (await visitDtos(sid, [visit], await lateGrace(sid), t))[0]!;
}

// ------------------------------------------------------------------ POST /staff/attendance/visits/:id/void
export async function voidVisit(
  ctx: Ctx,
  id: number,
  input: { reason: string; version: number },
  t: Transaction,
): Promise<VisitDto> {
  const sid = societyIdOf(ctx);
  const visit = await lockVisitWithPerson(sid, id, input.version, t);
  visitMachine.assert(visitStateOf({ outAt: visit.outAt ?? null, voidedAt: visit.voidedAt ?? null }), 'VOID');
  const before = snapshot(visit);
  const wasOpen = !visit.outAt;
  const userId = userIdOf(ctx);
  await visit.update(
    {
      voidedAt: now(),
      voidedBy: userId,
      voidReason: input.reason,
      lateMinutes: null,
      version: visit.version + 1,
      updatedBy: userId,
    },
    { transaction: t },
  );
  await relateShift(sid, visit.staffShiftId ?? null, t);
  await auditStaff(ctx, t, {
    action: AUDIT.visitVoided,
    entityType: ENTITY.attendance,
    entityId: visit.id,
    entityLabel: visitLabel(visit),
    before,
    after: snapshot(visit),
    reason: input.reason,
  });
  if (wasOpen)
    emitAfterCommit(t, roomGate(sid), RT.insideChanged, {
      personType: visit.personType,
      personId: Number(visit.personType === 'STAFF' ? visit.staffId : visit.domesticHelpId),
      direction: 'OUT',
      at: now().toISOString(),
    });
  touchReports(t, sid);
  return (await visitDtos(sid, [visit], await lateGrace(sid), t))[0]!;
}

// ------------------------------------------------------------------ POST /staff/attendance/exports
export interface ExportJobData extends Record<string, unknown> {
  societyId: number;
  userId: number;
  month: string;
  format: 'CSV' | 'XLSX';
  includeVisits: boolean;
  requestId: string;
}
export async function requestExport(
  ctx: Ctx,
  input: { month: string; format: 'CSV' | 'XLSX'; includeVisits: boolean },
): Promise<{ jobId: string }> {
  const sid = societyIdOf(ctx);
  assertSummaryMonth(input.month, todayOf(ctx));
  const jobId = jobIdExport(sid, ctx.requestId);
  await staffTx(t =>
    auditStaff(ctx, t, {
      action: AUDIT.attendanceExported,
      entityType: ENTITY.society,
      entityId: sid,
      after: { ...input, jobId },
    }),
  );
  const data: ExportJobData = {
    societyId: sid,
    userId: userIdOf(ctx)!,
    month: input.month,
    format: input.format,
    includeVisits: input.includeVisits,
    requestId: ctx.requestId,
  };
  await enqueue(STAFF_QUEUE, JOBS.exportAttendance, data, { jobId });
  return { jobId };
}
