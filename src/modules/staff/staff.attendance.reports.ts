import { Op, type Transaction, type WhereOptions } from 'sequelize';
import { SocietyStaff, StaffAttendance, StaffShift } from '../../models';
import { now } from '../../lib/clock';
import { ValidationError } from '../../utils/errors';
import { ReadTimeoutError } from '../gate/gate.public';
import type { EmployerType, StaffCategory } from './staff.constants';
import { maskMobile, summarise, summaryMonthOk } from './staff.rules';
import { staffSettings } from './staff.shared';
import { isYm, monthRange, todayIn } from './staff.time';
import type { AttendanceRegisterRow, StaffToday, SummaryDto, SummaryRowDto } from './staff.types';

/**
 * Part 20.3 readers built on BR-20-44: `monthSummary` (the lifecycle seam used by 8.17 summary, `/work/staff/attendance`, the staff detail
 * `thisMonth` and module 24), `staffStats.today` and `staffReports.attendanceRegister` (8.26). Read-only, scoped by `societyId`, no audit.
 */

export interface SummaryFilters {
  category?: StaffCategory;
  employerType?: EmployerType;
  vendorId?: number;
}

/** The staff rows a summary covers (non-deleted, name order), with filters and optional ids. */
async function summaryStaff(
  societyId: number,
  o: { staffIds?: readonly number[]; filters?: SummaryFilters; t?: Transaction },
): Promise<SocietyStaff[]> {
  if (o.staffIds && !o.staffIds.length) return [];
  const where: WhereOptions = {
    societyId,
    ...(o.staffIds ? { id: { [Op.in]: [...new Set(o.staffIds)] } } : {}),
    ...(o.filters?.category ? { category: o.filters.category } : {}),
    ...(o.filters?.employerType ? { employerType: o.filters.employerType } : {}),
    ...(o.filters?.vendorId ? { vendorId: o.filters.vendorId } : {}),
  };
  return SocietyStaff.findAll({
    where,
    attributes: ['id', 'name', 'category', 'employerType', 'mobile'],
    order: [
      ['name', 'ASC'],
      ['id', 'ASC'],
    ],
    transaction: o.t,
  });
}

/** BR-20-44 rows for `staff` (already loaded) in `month`. */
async function rowsFor(
  societyId: number,
  month: string,
  staff: readonly SocietyStaff[],
  lateGraceMinutes: number,
  t?: Transaction,
): Promise<SummaryRowDto[]> {
  if (!staff.length) return [];
  const { from, to } = monthRange(month);
  const ids = staff.map(s => s.id);
  const shifts = await StaffShift.findAll({
    where: {
      societyId,
      staffId: { [Op.in]: ids },
      dutyDate: { [Op.between]: [from, to] },
      status: { [Op.in]: ['PUBLISHED', 'ON_LEAVE'] },
    },
    attributes: ['id', 'staffId', 'status', 'dutyDate', 'startAt', 'endAt'],
    transaction: t,
  });
  const shiftIds = shifts.map(s => s.id);
  const [visits, leaves] = await Promise.all([
    StaffAttendance.findAll({
      where: {
        societyId,
        recordType: 'VISIT',
        personType: 'STAFF',
        staffId: { [Op.in]: ids },
        voidedAt: null,
        [Op.or]: [
          { workDate: { [Op.between]: [from, to] } },
          ...(shiftIds.length ? [{ staffShiftId: { [Op.in]: shiftIds } }] : []),
        ],
      },
      attributes: ['staffId', 'staffShiftId', 'workDate', 'inAt', 'outAt', 'lateMinutes', 'missingExit'],
      transaction: t,
    }),
    StaffAttendance.findAll({
      where: {
        societyId,
        recordType: 'LEAVE',
        personType: 'STAFF',
        staffId: { [Op.in]: ids },
        leaveStatus: 'APPROVED',
        leaveFrom: { [Op.lte]: to },
        leaveTo: { [Op.gte]: from },
      },
      attributes: ['staffId', 'leaveFrom', 'leaveTo', 'isHalfDay', 'leaveStatus'],
      transaction: t,
    }),
  ]);
  const group = <T extends { staffId: number | null }>(rows: readonly T[]) => {
    const m = new Map<number, T[]>();
    for (const r of rows) m.set(Number(r.staffId), [...(m.get(Number(r.staffId)) ?? []), r]);
    return m;
  };
  const byShift = group(shifts);
  const byVisit = group(visits);
  const byLeave = group(leaves);
  const at = now();
  return staff.map(s => ({
    staffId: s.id,
    name: s.name,
    category: s.category,
    employerType: s.employerType,
    ...summarise({
      month,
      shifts: (byShift.get(s.id) ?? []).map(x => ({
        id: x.id,
        status: x.status,
        dutyDate: x.dutyDate,
        startAt: x.startAt,
        endAt: x.endAt,
      })),
      visits: (byVisit.get(s.id) ?? []).map(v => ({
        staffShiftId: v.staffShiftId ?? null,
        workDate: v.workDate!,
        inAt: v.inAt!,
        outAt: v.outAt ?? null,
        lateMinutes: v.lateMinutes ?? null,
        missingExit: !!v.missingExit,
        voided: false,
      })),
      leaves: (byLeave.get(s.id) ?? []).map(l => ({
        leaveFrom: l.leaveFrom!,
        leaveTo: l.leaveTo!,
        isHalfDay: !!l.isHalfDay,
        leaveStatus: l.leaveStatus!,
      })),
      now: at,
      lateGraceMinutes,
    }),
  }));
}

/** `lifecycle.monthSummary` body (BR-20-44): rows of the given staff, or of every non-deleted staff member of the society. */
export async function monthSummary(
  societyId: number,
  month: string,
  o: { staffIds?: number[]; lateGraceMinutes?: number; filters?: SummaryFilters; t?: Transaction } = {},
): Promise<SummaryRowDto[]> {
  const grace = o.lateGraceMinutes ?? (await staffSettings(societyId)).lateGraceMinutes;
  const staff = await summaryStaff(societyId, o);
  return rowsFor(societyId, month, staff, grace, o.t);
}

/** BR-20-44: `month` must be `YYYY-MM` and not after the society's current month (`400 VALIDATION_FAILED`, field `month`). */
export function assertSummaryMonth(month: string, today: string): void {
  if (!isYm(month) || !summaryMonthOk(month, today))
    throw new ValidationError([{ field: 'month', message: 'Choose this month or an earlier one' }]);
}

export function totalsOf(items: readonly SummaryRowDto[]): SummaryDto['totals'] {
  const sum = (k: keyof SummaryRowDto) => items.reduce((n, r) => n + Number(r[k] ?? 0), 0);
  return {
    staff: items.length,
    scheduledShifts: sum('scheduledShifts'),
    presentShifts: sum('presentShifts'),
    absentShifts: sum('absentShifts'),
    onLeaveShifts: sum('onLeaveShifts'),
    upcomingShifts: sum('upcomingShifts'),
  };
}

/** `GET /staff/attendance/summary` (8.17). */
export async function summaryReport(
  societyId: number,
  today: string,
  q: { month: string } & SummaryFilters,
): Promise<SummaryDto> {
  assertSummaryMonth(q.month, today);
  const { lateGraceMinutes } = await staffSettings(societyId);
  const items = await monthSummary(societyId, q.month, {
    lateGraceMinutes,
    filters: { category: q.category, employerType: q.employerType, vendorId: q.vendorId },
  });
  return { month: q.month, lateGraceMinutes, items, totals: totalsOf(items) };
}

// ------------------------------------------------------------------ 8.26 staffStats.today
export async function statsToday(societyId: number, date: string): Promise<StaffToday> {
  const at = now();
  const [shifts, staffVisits, staffInside, helpsInside, helpVisits] = await Promise.all([
    StaffShift.findAll({
      where: { societyId, dutyDate: date, status: { [Op.in]: ['PUBLISHED', 'ON_LEAVE'] } },
      attributes: ['id', 'staffId', 'status', 'endAt'],
    }),
    StaffAttendance.findAll({
      where: { societyId, recordType: 'VISIT', personType: 'STAFF', workDate: date, voidedAt: null },
      attributes: ['staffId', 'staffShiftId'],
    }),
    StaffAttendance.count({
      where: { societyId, recordType: 'VISIT', personType: 'STAFF', outAt: null, voidedAt: null },
    }),
    StaffAttendance.count({
      where: { societyId, recordType: 'VISIT', personType: 'HELP', outAt: null, voidedAt: null },
    }),
    StaffAttendance.count({
      where: { societyId, recordType: 'VISIT', personType: 'HELP', workDate: date, voidedAt: null },
    }),
  ]);
  const shiftIds = shifts.map(s => s.id);
  const matched = new Set(
    shiftIds.length
      ? (
          await StaffAttendance.findAll({
            where: { societyId, recordType: 'VISIT', voidedAt: null, staffShiftId: { [Op.in]: shiftIds } },
            attributes: ['staffShiftId'],
          })
        ).map(v => Number(v.staffShiftId))
      : [],
  );
  const absent = new Set(
    shifts
      .filter(s => s.status === 'PUBLISHED' && !matched.has(s.id) && s.endAt.getTime() <= at.getTime())
      .map(s => s.staffId),
  );
  return {
    shiftsScheduled: shifts.length,
    staffPresent: new Set(staffVisits.map(v => Number(v.staffId))).size,
    staffAbsent: absent.size,
    staffInside,
    helpsInside,
    helpVisits,
  };
}

// ------------------------------------------------------------------ 8.26 staffReports.attendanceRegister
export type RegisterSort = 'name' | 'category' | 'presentShifts' | 'absentShifts' | 'workedMinutes';

/** Runs `fn` against a wall-clock deadline; an expired or non-positive deadline is module 17's `ReadTimeoutError`. */
async function withDeadline<T>(deadlineMs: number, fn: () => Promise<T>): Promise<T> {
  const ms = Math.floor(Number(deadlineMs));
  if (!Number.isFinite(ms) || ms <= 0) throw new ReadTimeoutError(deadlineMs);
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      fn(),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new ReadTimeoutError(ms)), ms);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export async function attendanceRegister(
  societyId: number,
  q: { month: string } & SummaryFilters,
  opts: {
    page: number;
    limit: number;
    sortBy: RegisterSort;
    sortDir: 'asc' | 'desc';
    buildingIds?: number[];
    deadlineMs: number;
    replica?: boolean;
  },
): Promise<{
  rows: AttendanceRegisterRow[];
  total: number;
  totals?: { scheduledShifts: number; presentShifts: number; absentShifts: number; onLeaveShifts: number };
}> {
  const errors = [];
  if (!Number.isInteger(opts.page) || opts.page < 1) errors.push({ field: 'page', message: 'At least 1' });
  if (!Number.isInteger(opts.limit) || opts.limit < 1 || opts.limit > 1000)
    errors.push({ field: 'limit', message: '1 to 1000' });
  if (!['name', 'category', 'presentShifts', 'absentShifts', 'workedMinutes'].includes(opts.sortBy))
    errors.push({ field: 'sortBy', message: 'Unknown sort' });
  if (errors.length) throw new ValidationError(errors);
  return withDeadline(opts.deadlineMs, async () => {
    const settings = await staffSettings(societyId);
    assertSummaryMonth(q.month, todayIn(now()));
    const staff = await summaryStaff(societyId, {
      filters: { category: q.category, employerType: q.employerType, vendorId: q.vendorId },
    });
    const mobiles = new Map(staff.map(s => [s.id, s.mobile]));
    const rows = await rowsFor(societyId, q.month, staff, settings.lateGraceMinutes);
    const dir = opts.sortDir === 'asc' ? 1 : -1;
    const key = opts.sortBy;
    rows.sort((a, b) => {
      const x = a[key];
      const y = b[key];
      const c = typeof x === 'number' && typeof y === 'number' ? x - y : String(x).localeCompare(String(y));
      return c * dir || a.name.localeCompare(b.name) || a.staffId - b.staffId;
    });
    const t = totalsOf(rows);
    const start = (opts.page - 1) * opts.limit;
    return {
      rows: rows
        .slice(start, start + opts.limit)
        .map(r => ({ ...r, maskedMobile: maskMobile(mobiles.get(r.staffId)) })),
      total: rows.length,
      totals: {
        scheduledShifts: t.scheduledShifts,
        presentShifts: t.presentShifts,
        absentShifts: t.absentShifts,
        onLeaveShifts: t.onLeaveShifts,
      },
    };
  });
}
