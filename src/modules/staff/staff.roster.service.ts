import { Op, type Transaction, type WhereOptions } from 'sequelize';
import { SocietyStaff, StaffAttendance, StaffShift } from '../../models';
import { now } from '../../lib/clock';
import { AppError, UnprocessableError, type FieldError } from '../../utils/errors';
import type { Ctx } from '../../types/context';
import { holidays } from '../society-setup/society-setup.public';
import { AUDIT, ENTITY, ERR, NOTIFY, type ShiftStatus } from './staff.constants';
import { shiftDtos } from './staff.dto';
import {
  assertRosterRange,
  assertShiftDate,
  assertShiftDuration,
  existingKey,
  generatePlan,
  overlappingShifts,
  shiftOverlapError,
} from './staff.rules';
import type { RosterListQuery, ShiftPatchInput, ShiftRowInput } from './staff.roster.validation';
import {
  assertPostNode,
  auditStaff,
  lockShift,
  notifyAfterCommit,
  shiftNotFound,
  snapshot,
  societyIdOf,
  staffLoginUserId,
  staffNotFound,
  staffSettings,
  todayOf,
  toRecipients,
  touchReports,
  tzOf,
  userIdOf,
} from './staff.shared';
import { invalidState, shiftMachine } from './staff.state';
import { datesBetween, hhmm, shiftInstants } from './staff.time';
import type { ShiftDto } from './staff.types';

/**
 * Part 20.3 roster (8.16, BR-20-38, 39, 46, 47). Lock order: the staff rows (ascending ids) first, then shifts. Every write bumps `version`,
 * audits in the transaction and calls `touchReports` after commit; a PUBLISHED shift edited or cancelled tells the staff member's login
 * (`staff.shift_changed`).
 */

export const staffNotActive = (field = 'staffId'): UnprocessableError =>
  new UnprocessableError(ERR.staffNotActive, 'This staff member is not active', [
    { field, message: 'Not active' },
  ]);
export const staffOnLeave = (field = 'dutyDate'): AppError =>
  new AppError(409, ERR.staffOnLeave, 'The staff member is on approved leave that day', [
    { field, message: 'On approved leave' },
  ]);

/** Full-day APPROVED leave dates of the staff between `from` and `to` (BR-20-38, BR-20-46; a half day leaves shifts alone, BR-20-42). */
export async function leaveDatesOf(
  societyId: number,
  staffIds: readonly number[],
  from: string,
  to: string,
  t?: Transaction,
): Promise<Map<number, Set<string>>> {
  const out = new Map<number, Set<string>>();
  if (!staffIds.length) return out;
  const rows = await StaffAttendance.findAll({
    where: {
      societyId,
      recordType: 'LEAVE',
      personType: 'STAFF',
      leaveStatus: 'APPROVED',
      isHalfDay: false,
      staffId: { [Op.in]: [...new Set(staffIds)] },
      leaveFrom: { [Op.lte]: to },
      leaveTo: { [Op.gte]: from },
    },
    attributes: ['staffId', 'leaveFrom', 'leaveTo'],
    transaction: t,
  });
  for (const r of rows) {
    const set = out.get(r.staffId!) ?? new Set<string>();
    const a = r.leaveFrom! > from ? r.leaveFrom! : from;
    const b = r.leaveTo! < to ? r.leaveTo! : to;
    for (const d of datesBetween(a, b)) set.add(d);
    out.set(r.staffId!, set);
  }
  return out;
}

/** Non-CANCELLED shifts of the staff overlapping `[from, to)` (BR-20-38 overlap candidates). */
async function liveShiftsIn(
  societyId: number,
  staffIds: readonly number[],
  from: Date,
  to: Date,
  t: Transaction,
): Promise<StaffShift[]> {
  if (!staffIds.length) return [];
  return StaffShift.findAll({
    where: {
      societyId,
      staffId: { [Op.in]: [...new Set(staffIds)] },
      status: { [Op.ne]: 'CANCELLED' },
      startAt: { [Op.lt]: to },
      endAt: { [Op.gt]: from },
    },
    attributes: ['id', 'staffId', 'startAt', 'endAt', 'status'],
    transaction: t,
  });
}

/** Locks staff rows in ascending id order (BR-20-38 lock order); unknown or deleted ids are absent from the map. */
export async function lockStaffRows(
  societyId: number,
  ids: readonly number[],
  t: Transaction,
): Promise<Map<number, SocietyStaff>> {
  const sorted = [...new Set(ids)].sort((a, b) => a - b);
  const rows = sorted.length
    ? await SocietyStaff.findAll({
        where: { societyId, id: { [Op.in]: sorted } },
        order: [['id', 'ASC']],
        transaction: t,
        lock: t.LOCK.UPDATE,
      })
    : [];
  return new Map(rows.map(r => [r.id, r]));
}

const lateGraceOf = async (societyId: number): Promise<number> =>
  (await staffSettings(societyId)).lateGraceMinutes;

// ------------------------------------------------------------------ GET /staff/shifts
export async function listShifts(ctx: Ctx, q: RosterListQuery): Promise<{ items: ShiftDto[] }> {
  const sid = societyIdOf(ctx);
  assertRosterRange(q.fromDate, q.toDate);
  const where: WhereOptions = {
    societyId: sid,
    dutyDate: { [Op.between]: [q.fromDate, q.toDate] },
    status: q.status ? { [Op.in]: q.status } : { [Op.ne]: 'CANCELLED' },
    ...(q.staffId ? { staffId: q.staffId } : {}),
    ...(q.locationNodeId ? { locationNodeId: q.locationNodeId } : {}),
  };
  if (q.category) {
    const ids = (
      await SocietyStaff.findAll({
        where: { societyId: sid, category: q.category },
        attributes: ['id'],
        paranoid: false,
      })
    ).map(s => s.id);
    (where as Record<string, unknown>).staffId = q.staffId
      ? ids.includes(q.staffId)
        ? q.staffId
        : -1
      : { [Op.in]: ids.length ? ids : [-1] };
  }
  const rows = await StaffShift.findAll({
    where,
    order: [
      ['startAt', 'ASC'],
      ['id', 'ASC'],
    ],
    limit: 5000,
  });
  return { items: await shiftDtos(sid, rows, await lateGraceOf(sid)) };
}

// ------------------------------------------------------------------ POST /staff/shifts
const FIELD_OF: Record<string, string> = {
  [ERR.staffNotFound]: 'staffId',
  [ERR.locationNotFound]: 'locationNodeId',
};
/** One row's failure as `errors[]` entries `shifts.<i>.<field>` (8.16). */
function rowErrors(i: number, e: AppError): FieldError[] {
  const list: FieldError[] = e.errors?.length
    ? e.errors
    : [{ field: FIELD_OF[e.code] ?? 'staffId', message: e.message }];
  return list.map(x => ({ ...x, field: `shifts.${i}.${x.field}`, message: x.message, index: i }));
}

export async function createShifts(
  ctx: Ctx,
  input: { shifts: ShiftRowInput[]; publish: boolean },
  t: Transaction,
): Promise<{ created: number; items: ShiftDto[] }> {
  const sid = societyIdOf(ctx);
  const tz = tzOf(ctx);
  const today = todayOf(ctx);
  const at = now();
  const staff = await lockStaffRows(
    sid,
    input.shifts.map(s => s.staffId),
    t,
  );
  const planned = input.shifts.map(r => ({
    row: r,
    ...shiftInstants(r.dutyDate, r.startTime, r.endTime, tz),
  }));
  const ids = [...staff.keys()];
  const minStart = new Date(Math.min(...planned.map(p => p.startAt.getTime())));
  const maxEnd = new Date(Math.max(...planned.map(p => p.endAt.getTime())));
  const dates = planned.map(p => p.row.dutyDate).sort();
  const [existing, leave] = await Promise.all([
    liveShiftsIn(sid, ids, minStart, maxEnd, t),
    leaveDatesOf(sid, ids, dates[0]!, dates[dates.length - 1]!, t),
  ]);
  const errors: FieldError[] = [];
  let first: AppError | null = null;
  const ok: { row: ShiftRowInput; startAt: Date; endAt: Date; postLabel: string | null }[] = [];
  for (const [i, p] of planned.entries()) {
    try {
      const s = staff.get(p.row.staffId);
      if (!s) throw staffNotFound();
      if (s.status !== 'ACTIVE') throw staffNotActive();
      assertShiftDate(p.row.dutyDate, today);
      assertShiftDuration(p.minutes);
      const nodeLabel = p.row.locationNodeId ? await assertPostNode(sid, p.row.locationNodeId, t) : null;
      const clash = overlappingShifts(
        p,
        existing.filter(x => x.staffId === s.id),
      );
      if (clash.length) throw shiftOverlapError(clash);
      if (
        ok.some(
          o =>
            o.row.staffId === s.id &&
            o.startAt.getTime() < p.endAt.getTime() &&
            p.startAt.getTime() < o.endAt.getTime(),
        )
      )
        throw shiftOverlapError([]);
      if (leave.get(s.id)?.has(p.row.dutyDate)) throw staffOnLeave();
      ok.push({
        row: p.row,
        startAt: p.startAt,
        endAt: p.endAt,
        postLabel: p.row.postLabel ?? nodeLabel?.slice(0, 60) ?? null,
      });
    } catch (e) {
      if (!(e instanceof AppError)) throw e;
      first ??= e;
      errors.push(...rowErrors(i, e));
    }
  }
  if (first) throw new AppError(first.status, first.code, first.message, errors);
  const userId = userIdOf(ctx);
  const rows: StaffShift[] = [];
  for (const o of ok) {
    const row = await StaffShift.create(
      {
        societyId: sid,
        staffId: o.row.staffId,
        dutyDate: o.row.dutyDate,
        shiftName: o.row.shiftName,
        startTime: o.row.startTime,
        endTime: o.row.endTime,
        startAt: o.startAt,
        endAt: o.endAt,
        locationNodeId: o.row.locationNodeId ?? null,
        postLabel: o.postLabel,
        status: input.publish ? 'PUBLISHED' : 'DRAFT',
        source: 'MANUAL',
        publishedAt: input.publish ? at : null,
        note: o.row.note ?? null,
        createdBy: userId,
        updatedBy: userId,
      },
      { transaction: t },
    );
    rows.push(row);
    await auditStaff(ctx, t, {
      action: AUDIT.shiftCreated,
      entityType: ENTITY.shift,
      entityId: row.id,
      entityLabel: `${row.shiftName} ${row.dutyDate}`,
      after: snapshot(row),
    });
  }
  touchReports(t, sid);
  rows.sort((a, b) => a.startAt.getTime() - b.startAt.getTime() || a.id - b.id);
  return { created: rows.length, items: await shiftDtos(sid, rows, await lateGraceOf(sid), t) };
}

// ------------------------------------------------------------------ PATCH /staff/shifts/:id and /cancel
/** Loads the shift's staff id, locks the staff row then the shift (BR-20-38 order). */
async function lockShiftWithStaff(
  societyId: number,
  id: number,
  version: number,
  t: Transaction,
): Promise<{ staff: SocietyStaff; shift: StaffShift }> {
  const pre = await StaffShift.findOne({
    where: { id, societyId },
    attributes: ['id', 'staffId'],
    transaction: t,
  });
  if (!pre) throw shiftNotFound();
  const staff = await SocietyStaff.findOne({
    where: { id: pre.staffId, societyId },
    transaction: t,
    lock: t.LOCK.UPDATE,
    paranoid: false,
  });
  if (!staff) throw shiftNotFound();
  const shift = await lockShift(societyId, id, t, { version });
  return { staff, shift };
}

/** BR-20-39: only DRAFT / PUBLISHED shifts that have not ended. */
function assertChangeable(shift: StaffShift, action: 'EDIT' | 'CANCEL'): void {
  shiftMachine.assert(shift.status, action);
  if (shift.endAt.getTime() <= now().getTime()) throw invalidState('shift', 'ENDED', action);
}

function tellShiftChanged(t: Transaction, staff: SocietyStaff, shift: StaffShift, change: string): void {
  const userId = staffLoginUserId(staff);
  if (!userId) return;
  notifyAfterCommit(
    t,
    NOTIFY.shiftChanged,
    toRecipients([userId]),
    {
      shiftName: shift.shiftName,
      dutyDate: shift.dutyDate,
      change: change.slice(0, 120),
    },
    { societyId: staff.societyId },
  );
}

export async function patchShift(
  ctx: Ctx,
  id: number,
  input: ShiftPatchInput,
  t: Transaction,
): Promise<ShiftDto> {
  const sid = societyIdOf(ctx);
  const { staff, shift } = await lockShiftWithStaff(sid, id, input.version, t);
  assertChangeable(shift, 'EDIT');
  if (staff.status !== 'ACTIVE' || staff.deletedAt) throw staffNotActive();
  const before = snapshot(shift);
  const wasPublished = shift.status === 'PUBLISHED';
  const dutyDate = input.dutyDate ?? shift.dutyDate;
  const startTime = input.startTime ?? hhmm(shift.startTime)!;
  const endTime = input.endTime ?? hhmm(shift.endTime)!;
  const timesChanged =
    dutyDate !== shift.dutyDate || startTime !== hhmm(shift.startTime) || endTime !== hhmm(shift.endTime);
  const changes: string[] = [];
  if (timesChanged) {
    if (dutyDate !== shift.dutyDate) assertShiftDate(dutyDate, todayOf(ctx));
    const inst = shiftInstants(dutyDate, startTime, endTime, tzOf(ctx));
    assertShiftDuration(inst.minutes);
    const others = await liveShiftsIn(sid, [staff.id], inst.startAt, inst.endAt, t);
    const clash = overlappingShifts({ id: shift.id, ...inst }, others);
    if (clash.length) throw shiftOverlapError(clash);
    const leave = await leaveDatesOf(sid, [staff.id], dutyDate, dutyDate, t);
    if (leave.get(staff.id)?.has(dutyDate)) throw staffOnLeave();
    shift.set({ dutyDate, startTime, endTime, startAt: inst.startAt, endAt: inst.endAt });
    changes.push(
      dutyDate !== before!.dutyDate
        ? `Moved to ${dutyDate}, ${startTime} to ${endTime}`
        : `Time changed to ${startTime} to ${endTime}`,
    );
  }
  if (input.locationNodeId !== undefined) {
    const label = input.locationNodeId ? await assertPostNode(sid, input.locationNodeId, t) : null;
    if (input.locationNodeId !== shift.locationNodeId) changes.push('Post changed');
    shift.set({
      locationNodeId: input.locationNodeId,
      postLabel: input.postLabel !== undefined ? input.postLabel : (label?.slice(0, 60) ?? null),
    });
  } else if (input.postLabel !== undefined) {
    if (input.postLabel !== shift.postLabel) changes.push('Post changed');
    shift.set({ postLabel: input.postLabel });
  }
  if (input.shiftName !== undefined && input.shiftName !== shift.shiftName) {
    changes.push(`Renamed to ${input.shiftName}`);
    shift.set({ shiftName: input.shiftName });
  }
  if (input.note !== undefined) shift.set({ note: input.note });
  shift.set({ version: shift.version + 1, updatedBy: userIdOf(ctx) });
  await shift.save({ transaction: t });
  await auditStaff(ctx, t, {
    action: AUDIT.shiftUpdated,
    entityType: ENTITY.shift,
    entityId: shift.id,
    entityLabel: `${shift.shiftName} ${shift.dutyDate}`,
    before,
    after: snapshot(shift),
  });
  if (wasPublished && changes.length) tellShiftChanged(t, staff, shift, changes.join('; '));
  touchReports(t, sid);
  return (await shiftDtos(sid, [shift], await lateGraceOf(sid), t))[0]!;
}

export async function cancelShift(
  ctx: Ctx,
  id: number,
  input: { reason: string; version: number },
  t: Transaction,
): Promise<ShiftDto> {
  const sid = societyIdOf(ctx);
  const { staff, shift } = await lockShiftWithStaff(sid, id, input.version, t);
  assertChangeable(shift, 'CANCEL');
  const before = snapshot(shift);
  const wasPublished = shift.status === 'PUBLISHED';
  await shift.update(
    {
      status: shiftMachine.assert(shift.status, 'CANCEL'),
      cancelReason: input.reason,
      version: shift.version + 1,
      updatedBy: userIdOf(ctx),
    },
    { transaction: t },
  );
  await auditStaff(ctx, t, {
    action: AUDIT.shiftCancelled,
    entityType: ENTITY.shift,
    entityId: shift.id,
    entityLabel: `${shift.shiftName} ${shift.dutyDate}`,
    before,
    after: snapshot(shift),
    reason: input.reason,
  });
  if (wasPublished) tellShiftChanged(t, staff, shift, `Cancelled: ${input.reason}`);
  touchReports(t, sid);
  return (await shiftDtos(sid, [shift], await lateGraceOf(sid), t))[0]!;
}

// ------------------------------------------------------------------ POST /staff/shifts/generate (BR-20-46)
export async function generateShifts(
  ctx: Ctx,
  input: { fromDate: string; toDate: string; staffIds?: number[]; skipHolidays: boolean },
  t: Transaction,
): Promise<{
  created: number;
  skipped: { weeklyOff: number; onLeave: number; existing: number; holiday: number; noDefault: number };
}> {
  const sid = societyIdOf(ctx);
  const tz = tzOf(ctx);
  if (input.fromDate < todayOf(ctx))
    throw new UnprocessableError(ERR.rosterRangeTooLong, 'Generate from today onwards', [
      { field: 'fromDate', message: 'Must be today or later' },
    ]);
  assertRosterRange(input.fromDate, input.toDate);
  const candidates = await SocietyStaff.findAll({
    where: {
      societyId: sid,
      status: 'ACTIVE',
      ...(input.staffIds ? { id: { [Op.in]: input.staffIds } } : {}),
    },
    attributes: ['id'],
    transaction: t,
  });
  const locked = await lockStaffRows(
    sid,
    candidates.map(c => c.id),
    t,
  );
  const staff = [...locked.values()].filter(s => s.status === 'ACTIVE');
  const ids = staff.map(s => s.id);
  const [leave, existingRows, hol] = await Promise.all([
    leaveDatesOf(sid, ids, input.fromDate, input.toDate, t),
    ids.length
      ? StaffShift.findAll({
          where: {
            societyId: sid,
            staffId: { [Op.in]: ids },
            status: { [Op.ne]: 'CANCELLED' },
            dutyDate: { [Op.between]: [input.fromDate, input.toDate] },
          },
          attributes: ['staffId', 'dutyDate'],
          transaction: t,
        })
      : [],
    input.skipHolidays ? holidays.listBetween(sid, input.fromDate, input.toDate) : [],
  ]);
  const plan = generatePlan({
    staff: staff.map(s => ({
      id: s.id,
      defaultShiftName: s.defaultShiftName ?? null,
      defaultShiftStart: hhmm(s.defaultShiftStart),
      defaultShiftEnd: hhmm(s.defaultShiftEnd),
      weeklyOffMask: s.weeklyOffMask,
    })),
    dates: datesBetween(input.fromDate, input.toDate),
    leaveDates: leave,
    existing: new Set(existingRows.map(r => existingKey(r.staffId, r.dutyDate))),
    holidays: new Set(hol.map(h => h.holidayDate)),
    skipHolidays: input.skipHolidays,
  });
  const userId = userIdOf(ctx);
  if (plan.create.length)
    await StaffShift.bulkCreate(
      plan.create.map(c => {
        const inst = shiftInstants(c.dutyDate, c.startTime, c.endTime, tz);
        return {
          societyId: sid,
          staffId: c.staffId,
          dutyDate: c.dutyDate,
          shiftName: c.shiftName.slice(0, 40),
          startTime: c.startTime,
          endTime: c.endTime,
          startAt: inst.startAt,
          endAt: inst.endAt,
          status: 'DRAFT' as ShiftStatus,
          source: 'GENERATED' as const,
          createdBy: userId,
          updatedBy: userId,
        };
      }),
      { transaction: t },
    );
  await auditStaff(ctx, t, {
    action: AUDIT.shiftGenerated,
    entityType: ENTITY.society,
    entityId: sid,
    after: {
      fromDate: input.fromDate,
      toDate: input.toDate,
      staffIds: input.staffIds ?? null,
      skipHolidays: input.skipHolidays,
      created: plan.create.length,
      skipped: plan.skipped,
    },
  });
  if (plan.create.length) touchReports(t, sid);
  return { created: plan.create.length, skipped: plan.skipped };
}

// ------------------------------------------------------------------ POST /staff/shifts/publish (BR-20-47)
export async function publishShifts(
  ctx: Ctx,
  input: { fromDate: string; toDate: string; staffIds?: number[] },
  t: Transaction,
): Promise<{ published: number }> {
  const sid = societyIdOf(ctx);
  assertRosterRange(input.fromDate, input.toDate);
  const drafts = await StaffShift.findAll({
    where: {
      societyId: sid,
      status: 'DRAFT',
      dutyDate: { [Op.between]: [input.fromDate, input.toDate] },
      ...(input.staffIds ? { staffId: { [Op.in]: input.staffIds } } : {}),
    },
    attributes: ['id', 'staffId'],
    transaction: t,
  });
  const staff = await lockStaffRows(
    sid,
    drafts.map(d => d.staffId),
    t,
  );
  const rows = await StaffShift.findAll({
    where: { societyId: sid, id: { [Op.in]: drafts.map(d => d.id) }, status: 'DRAFT' },
    order: [
      ['startAt', 'ASC'],
      ['id', 'ASC'],
    ],
    transaction: t,
    lock: t.LOCK.UPDATE,
  });
  const at = now();
  const userId = userIdOf(ctx);
  if (rows.length)
    await StaffShift.update(
      {
        status: 'PUBLISHED',
        publishedAt: at,
        updatedBy: userId,
        version: StaffShift.sequelize!.literal('version + 1') as never,
      },
      { where: { societyId: sid, id: { [Op.in]: rows.map(r => r.id) }, status: 'DRAFT' }, transaction: t },
    );
  await auditStaff(ctx, t, {
    action: AUDIT.shiftPublished,
    entityType: ENTITY.society,
    entityId: sid,
    after: {
      fromDate: input.fromDate,
      toDate: input.toDate,
      staffIds: input.staffIds ?? null,
      published: rows.length,
    },
  });
  const byStaff = new Map<number, { count: number; firstDate: string }>();
  for (const r of rows) {
    const cur = byStaff.get(r.staffId);
    byStaff.set(r.staffId, {
      count: (cur?.count ?? 0) + 1,
      firstDate: cur && cur.firstDate < r.dutyDate ? cur.firstDate : r.dutyDate,
    });
  }
  for (const [staffId, v] of byStaff) {
    const s = staff.get(staffId);
    const userId = s ? staffLoginUserId(s) : null;
    if (userId) notifyAfterCommit(t, NOTIFY.rosterPublished, toRecipients([userId]), v, { societyId: sid });
  }
  if (rows.length) touchReports(t, sid);
  return { published: rows.length };
}
