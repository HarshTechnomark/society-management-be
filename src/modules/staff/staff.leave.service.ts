import { Op, type Transaction, type WhereOptions } from 'sequelize';
import { DomesticHelp, SocietyStaff, StaffAttendance, StaffShift } from '../../models';
import { now } from '../../lib/clock';
import { AppError, ConflictError } from '../../utils/errors';
import type { Ctx } from '../../types/context';
import { assertMakerChecker } from '../access-control/access-control.policies';
import { AUDIT, ENTITY, ERR, NOTIFY, PERM, type StaffLeaveType } from './staff.constants';
import { leaveDtos } from './staff.dto';
import type { LeaveCreateInput, LeaveListQuery } from './staff.leave.validation';
import { staffNotActive } from './staff.roster.service';
import { assertStaffLeave, leaveDaysOf } from './staff.rules';
import {
  auditStaff,
  leaveNotFound,
  lockAttendance,
  lockStaff,
  membersWith,
  notifyAfterCommit,
  snapshot,
  societyIdOf,
  staffLoginUserId,
  todayOf,
  toRecipients,
  touchReports,
  userIdOf,
} from './staff.shared';
import { invalidState, leaveMachine } from './staff.state';
import type { LeaveDto } from './staff.types';

/**
 * Part 20.3 leave (8.18 admin, 8.25 work app; BR-20-41 … 43). Staff leave rows are `staff_attendance` LEAVE rows; admin cancel also cancels help
 * absences (BR-20-37). Lock order: person row, then shifts, then the leave row. Decisions tell the staff member's login (`staff.leave_decided`).
 *
 * Response: `LeaveDto` plus `requestedByUserId` and `staffUserId` (the login user id of the staff member the leave belongs to; null for helps
 * and staff without a login), additive to the README contract, so a screen can hide Approve / Reject from the requester and from the staff
 * member themselves (the server still refuses with `409 MAKER_CHECKER_VIOLATION`).
 */
export type LeaveOut = LeaveDto & { requestedByUserId: number | null; staffUserId: number | null };

export async function leaveOut(
  societyId: number,
  rows: readonly StaffAttendance[],
  t?: Transaction,
): Promise<LeaveOut[]> {
  const dtos = await leaveDtos(societyId, rows, t);
  const staffIds = [...new Set(rows.filter(r => r.personType === 'STAFF' && r.staffId).map(r => r.staffId!))];
  const staff = staffIds.length
    ? await SocietyStaff.findAll({
        where: { societyId, id: staffIds },
        attributes: ['id', 'userId', 'loginRoleKey'],
        paranoid: false,
        transaction: t,
      })
    : [];
  const loginOf = new Map(staff.map(s => [s.id, staffLoginUserId(s)]));
  return dtos.map((d, i) => {
    const r = rows[i]!;
    return {
      ...d,
      requestedByUserId: r.requestedBy ?? null,
      staffUserId: r.personType === 'STAFF' && r.staffId ? (loginOf.get(r.staffId) ?? null) : null,
    };
  });
}
const one = async (societyId: number, row: StaffAttendance, t: Transaction) =>
  (await leaveOut(societyId, [row], t))[0]!;

const LEAVE_LABEL: Record<string, string> = {
  CASUAL: 'Casual',
  SICK: 'Sick',
  EARNED: 'Earned',
  UNPAID: 'Unpaid',
  COMP_OFF: 'Comp off',
  OTHER: 'Other',
  HELP_ABSENCE: 'Absence',
};

// ------------------------------------------------------------------ GET /staff/leave
export async function listLeave(
  ctx: Ctx,
  q: LeaveListQuery,
): Promise<{
  items: LeaveOut[];
  pagination: { page: number; limit: number; total: number; totalPages: number };
}> {
  const sid = societyIdOf(ctx);
  const where: WhereOptions = {
    societyId: sid,
    recordType: 'LEAVE',
    personType: q.personType,
    ...(q.leaveStatus ? { leaveStatus: { [Op.in]: q.leaveStatus } } : {}),
    ...(q.staffId ? { staffId: q.staffId } : {}),
    ...(q.fromDate ? { leaveTo: { [Op.gte]: q.fromDate } } : {}),
    ...(q.toDate ? { leaveFrom: { [Op.lte]: q.toDate } } : {}),
  };
  const dir = q.sortOrder === 'asc' ? 'ASC' : 'DESC';
  const { rows, count } = await StaffAttendance.findAndCountAll({
    where,
    order: [
      [q.sortBy, dir],
      ['id', dir],
    ],
    limit: q.limit,
    offset: (q.page - 1) * q.limit,
  });
  return {
    items: await leaveOut(sid, rows),
    pagination: { page: q.page, limit: q.limit, total: count, totalPages: Math.ceil(count / q.limit) },
  };
}

/** Own leave of a staff member (work app), newest first. */
export async function listOwnLeave(
  societyId: number,
  staffId: number,
  q: { page: number; limit: number },
): Promise<{
  items: LeaveOut[];
  pagination: { page: number; limit: number; total: number; totalPages: number };
}> {
  const { rows, count } = await StaffAttendance.findAndCountAll({
    where: { societyId, recordType: 'LEAVE', personType: 'STAFF', staffId },
    order: [
      ['createdAt', 'DESC'],
      ['id', 'DESC'],
    ],
    limit: q.limit,
    offset: (q.page - 1) * q.limit,
  });
  return {
    items: await leaveOut(societyId, rows),
    pagination: { page: q.page, limit: q.limit, total: count, totalPages: Math.ceil(count / q.limit) },
  };
}

// ------------------------------------------------------------------ shifts (BR-20-42, BR-20-43)
/** Approve: DRAFT / PUBLISHED shifts with `dutyDate` in the range → ON_LEAVE with `leaveId` (a half day leaves shifts unchanged). */
async function shiftsToLeave(
  societyId: number,
  leave: StaffAttendance,
  userId: number | null,
  t: Transaction,
): Promise<number> {
  if (leave.isHalfDay) return 0;
  const shifts = await StaffShift.findAll({
    where: {
      societyId,
      staffId: leave.staffId!,
      status: { [Op.in]: ['DRAFT', 'PUBLISHED'] },
      dutyDate: { [Op.between]: [leave.leaveFrom!, leave.leaveTo!] },
    },
    transaction: t,
    lock: t.LOCK.UPDATE,
  });
  for (const s of shifts)
    await s.update(
      { status: 'ON_LEAVE', leaveId: leave.id, version: s.version + 1, updatedBy: userId },
      { transaction: t },
    );
  return shifts.length;
}
/** Cancel of an APPROVED leave: its ON_LEAVE shifts with `startAt` > now → PUBLISHED (DRAFT when never published); past ones stay. */
async function shiftsBack(
  societyId: number,
  leave: StaffAttendance,
  userId: number | null,
  t: Transaction,
): Promise<number> {
  const shifts = await StaffShift.findAll({
    where: { societyId, leaveId: leave.id, status: 'ON_LEAVE', startAt: { [Op.gt]: now() } },
    transaction: t,
    lock: t.LOCK.UPDATE,
  });
  for (const s of shifts)
    await s.update(
      {
        status: s.publishedAt ? 'PUBLISHED' : 'DRAFT',
        leaveId: null,
        version: s.version + 1,
        updatedBy: userId,
      },
      { transaction: t },
    );
  return shifts.length;
}

/** BR-20-41: no overlap with a PENDING or APPROVED leave of the staff member (`409 LEAVE_OVERLAP`). */
async function assertNoLeaveOverlap(
  societyId: number,
  staffId: number,
  from: string,
  to: string,
  t: Transaction,
): Promise<void> {
  const clash = await StaffAttendance.findOne({
    where: {
      societyId,
      recordType: 'LEAVE',
      personType: 'STAFF',
      staffId,
      leaveStatus: { [Op.in]: ['PENDING', 'APPROVED'] },
      leaveFrom: { [Op.lte]: to },
      leaveTo: { [Op.gte]: from },
    },
    attributes: ['id'],
    transaction: t,
  });
  if (clash)
    throw new AppError(409, ERR.leaveOverlap, 'This leave overlaps another leave', [
      { field: 'fromDate', message: 'Overlaps another leave', leaveId: clash.id },
    ]);
}

function tellDecided(
  t: Transaction,
  staff: SocietyStaff,
  leave: StaffAttendance,
  decision: string,
  note: string | null,
): void {
  const userId = staffLoginUserId(staff);
  if (!userId) return;
  notifyAfterCommit(
    t,
    NOTIFY.leaveDecided,
    toRecipients([userId]),
    {
      leaveType: LEAVE_LABEL[leave.leaveType!] ?? leave.leaveType,
      fromDate: leave.leaveFrom,
      toDate: leave.leaveTo,
      decision,
      note: note ?? '',
    },
    { societyId: staff.societyId },
  );
}

const leaveLabel = (l: StaffAttendance) => `${l.leaveType} ${l.leaveFrom} to ${l.leaveTo}`;

// ------------------------------------------------------------------ create (admin 8.18, work app 8.25)
async function createLeave(
  ctx: Ctx,
  staff: SocietyStaff,
  input: LeaveCreateInput & { leaveType: StaffLeaveType },
  via: 'ADMIN' | 'WORK_APP',
  approveNow: boolean,
  t: Transaction,
): Promise<StaffAttendance> {
  const sid = societyIdOf(ctx);
  if (staff.status !== 'ACTIVE') throw staffNotActive();
  assertStaffLeave({
    fromDate: input.fromDate,
    toDate: input.toDate,
    isHalfDay: input.isHalfDay,
    today: todayOf(ctx),
    via,
  });
  await assertNoLeaveOverlap(sid, staff.id, input.fromDate, input.toDate, t);
  const userId = userIdOf(ctx);
  if (approveNow && staff.userId && staff.userId === userId) assertMakerChecker(ctx, staff.userId);
  const at = now();
  const leave = await StaffAttendance.create(
    {
      societyId: sid,
      recordType: 'LEAVE',
      personType: 'STAFF',
      staffId: staff.id,
      leaveType: input.leaveType,
      leaveFrom: input.fromDate,
      leaveTo: input.toDate,
      isHalfDay: input.isHalfDay,
      leaveDays: leaveDaysOf(input.fromDate, input.toDate, input.isHalfDay),
      leaveStatus: approveNow ? 'APPROVED' : 'PENDING',
      leaveReason: input.reason ?? null,
      requestedBy: userId,
      requestedVia: via,
      decidedBy: approveNow ? userId : null,
      decidedAt: approveNow ? at : null,
      createdBy: userId,
      updatedBy: userId,
    },
    { transaction: t },
  );
  await auditStaff(ctx, t, {
    action: AUDIT.leaveRequested,
    entityType: ENTITY.attendance,
    entityId: leave.id,
    entityLabel: leaveLabel(leave),
    after: snapshot(leave),
  });
  if (approveNow) {
    const affected = await shiftsToLeave(sid, leave, userId, t);
    await auditStaff(ctx, t, {
      action: AUDIT.leaveApproved,
      entityType: ENTITY.attendance,
      entityId: leave.id,
      entityLabel: leaveLabel(leave),
      after: { ...snapshot(leave), affectedShifts: affected },
    });
    tellDecided(t, staff, leave, 'approved', null);
  }
  touchReports(t, sid);
  return leave;
}

export async function createAdminLeave(
  ctx: Ctx,
  input: LeaveCreateInput & { staffId: number; approveNow: boolean },
  t: Transaction,
): Promise<LeaveOut> {
  const sid = societyIdOf(ctx);
  const staff = await lockStaff(sid, input.staffId, t);
  return one(sid, await createLeave(ctx, staff, input, 'ADMIN', input.approveNow, t), t);
}

export async function createWorkLeave(
  ctx: Ctx,
  staffId: number,
  input: LeaveCreateInput,
  t: Transaction,
): Promise<LeaveOut> {
  const sid = societyIdOf(ctx);
  const staff = await lockStaff(sid, staffId, t);
  const leave = await createLeave(ctx, staff, input, 'WORK_APP', false, t);
  const recipients = (await membersWith(sid, PERM.attendanceEdit)).filter(u => u !== userIdOf(ctx));
  notifyAfterCommit(
    t,
    NOTIFY.leaveRequested,
    toRecipients(recipients),
    {
      staffName: staff.name,
      fromDate: leave.leaveFrom,
      toDate: leave.leaveTo,
      leaveDays: String(leave.leaveDays),
    },
    { societyId: sid },
  );
  return one(sid, leave, t);
}

// ------------------------------------------------------------------ decisions
/** Locks the person row first (BR-20-38 order), then the LEAVE row with its version. */
async function lockLeaveWithPerson(
  societyId: number,
  id: number,
  version: number,
  t: Transaction,
): Promise<{ leave: StaffAttendance; staff: SocietyStaff | null; help: DomesticHelp | null }> {
  const pre = await StaffAttendance.findOne({
    where: { id, societyId, recordType: 'LEAVE' },
    attributes: ['id', 'personType', 'staffId', 'domesticHelpId'],
    transaction: t,
  });
  if (!pre) throw leaveNotFound();
  const staff = pre.staffId
    ? await SocietyStaff.findOne({
        where: { id: pre.staffId, societyId },
        transaction: t,
        lock: t.LOCK.UPDATE,
        paranoid: false,
      })
    : null;
  const help = pre.domesticHelpId
    ? await DomesticHelp.findOne({
        where: { id: pre.domesticHelpId, societyId },
        transaction: t,
        lock: t.LOCK.UPDATE,
        paranoid: false,
      })
    : null;
  const leave = await lockAttendance(societyId, id, t, { recordType: 'LEAVE', version });
  return { leave, staff, help };
}

/** BR-20-42: the decider is neither the requester nor the staff member themself. */
function assertDecider(ctx: Ctx, leave: StaffAttendance, staff: SocietyStaff | null): void {
  if (leave.requestedBy) assertMakerChecker(ctx, leave.requestedBy);
  if (staff?.userId) assertMakerChecker(ctx, staff.userId);
}

export async function approveLeave(
  ctx: Ctx,
  id: number,
  input: { note?: string | null; version: number },
  t: Transaction,
): Promise<LeaveOut> {
  const sid = societyIdOf(ctx);
  const { leave, staff } = await lockLeaveWithPerson(sid, id, input.version, t);
  const to = leaveMachine.assert(leave.leaveStatus!, 'APPROVE');
  if (leave.personType !== 'STAFF' || !staff) throw invalidState('leave', leave.leaveStatus!, 'APPROVE');
  assertDecider(ctx, leave, staff);
  const before = snapshot(leave);
  const userId = userIdOf(ctx);
  await leave.update(
    {
      leaveStatus: to,
      decidedBy: userId,
      decidedAt: now(),
      decisionNote: input.note ?? null,
      version: leave.version + 1,
      updatedBy: userId,
    },
    { transaction: t },
  );
  const affected = await shiftsToLeave(sid, leave, userId, t);
  await auditStaff(ctx, t, {
    action: AUDIT.leaveApproved,
    entityType: ENTITY.attendance,
    entityId: leave.id,
    entityLabel: leaveLabel(leave),
    before,
    after: { ...snapshot(leave), affectedShifts: affected },
  });
  tellDecided(t, staff, leave, 'approved', input.note ?? null);
  touchReports(t, sid);
  return one(sid, leave, t);
}

export async function rejectLeave(
  ctx: Ctx,
  id: number,
  input: { note: string; version: number },
  t: Transaction,
): Promise<LeaveOut> {
  const sid = societyIdOf(ctx);
  const { leave, staff } = await lockLeaveWithPerson(sid, id, input.version, t);
  const to = leaveMachine.assert(leave.leaveStatus!, 'REJECT');
  if (leave.personType !== 'STAFF' || !staff) throw invalidState('leave', leave.leaveStatus!, 'REJECT');
  assertDecider(ctx, leave, staff);
  const before = snapshot(leave);
  const userId = userIdOf(ctx);
  await leave.update(
    {
      leaveStatus: to,
      decidedBy: userId,
      decidedAt: now(),
      decisionNote: input.note,
      version: leave.version + 1,
      updatedBy: userId,
    },
    { transaction: t },
  );
  await auditStaff(ctx, t, {
    action: AUDIT.leaveRejected,
    entityType: ENTITY.attendance,
    entityId: leave.id,
    entityLabel: leaveLabel(leave),
    before,
    after: snapshot(leave),
    reason: input.note,
  });
  tellDecided(t, staff, leave, 'rejected', input.note);
  touchReports(t, sid);
  return one(sid, leave, t);
}

/** Cancel (admin with a reason at any time; help absences while `toDate` ≥ today, BR-20-37). */
export async function cancelLeaveAdmin(
  ctx: Ctx,
  id: number,
  input: { reason: string; version: number },
  t: Transaction,
): Promise<LeaveOut> {
  const sid = societyIdOf(ctx);
  const { leave, staff } = await lockLeaveWithPerson(sid, id, input.version, t);
  const to = leaveMachine.assert(leave.leaveStatus!, 'CANCEL');
  if (leave.personType === 'HELP' && leave.leaveTo! < todayOf(ctx))
    throw invalidState('absence', 'PAST', 'CANCEL');
  return doCancel(ctx, leave, staff, to, input.reason, true, t);
}

/** Work app cancel (BR-20-43): own leave only; PENDING, or APPROVED with `fromDate` > today. */
export async function cancelLeaveWork(
  ctx: Ctx,
  staffId: number,
  id: number,
  version: number,
  t: Transaction,
): Promise<LeaveOut> {
  const sid = societyIdOf(ctx);
  const pre = await StaffAttendance.findOne({
    where: { id, societyId: sid, recordType: 'LEAVE', personType: 'STAFF', staffId },
    attributes: ['id'],
    transaction: t,
  });
  if (!pre) throw leaveNotFound();
  const { leave, staff } = await lockLeaveWithPerson(sid, id, version, t);
  const to = leaveMachine.assert(leave.leaveStatus!, 'CANCEL');
  if (leave.leaveStatus === 'APPROVED' && !(leave.leaveFrom! > todayOf(ctx)))
    throw new ConflictError(ERR.invalidState, 'This leave has started; ask the office to cancel it');
  return doCancel(ctx, leave, staff, to, null, false, t);
}

async function doCancel(
  ctx: Ctx,
  leave: StaffAttendance,
  staff: SocietyStaff | null,
  to: StaffAttendance['leaveStatus'],
  reason: string | null,
  byAdmin: boolean,
  t: Transaction,
): Promise<LeaveOut> {
  const sid = societyIdOf(ctx);
  const before = snapshot(leave);
  const wasApproved = leave.leaveStatus === 'APPROVED';
  const userId = userIdOf(ctx);
  await leave.update(
    {
      leaveStatus: to,
      decisionNote: reason ?? leave.decisionNote ?? null,
      version: leave.version + 1,
      updatedBy: userId,
    },
    { transaction: t },
  );
  const restored = wasApproved && leave.personType === 'STAFF' ? await shiftsBack(sid, leave, userId, t) : 0;
  await auditStaff(ctx, t, {
    action: leave.personType === 'HELP' ? AUDIT.absenceCancelled : AUDIT.leaveCancelled,
    entityType: ENTITY.attendance,
    entityId: leave.id,
    entityLabel: leaveLabel(leave),
    before,
    after: { ...snapshot(leave), restoredShifts: restored },
    reason,
  });
  if (byAdmin && staff && leave.personType === 'STAFF') tellDecided(t, staff, leave, 'cancelled', reason);
  touchReports(t, sid);
  return one(sid, leave, t);
}
