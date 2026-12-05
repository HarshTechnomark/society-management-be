import {
  AppError,
  ConflictError,
  NotFoundError,
  UnprocessableError,
  ValidationError,
} from '../../utils/errors';
import {
  ERR,
  LIMITS,
  type EmployerType,
  type HelpStatus,
  type IdDocumentType,
  type LinkStatus,
  type LoginRoleKey,
  type RecordStatus,
  type ReviewModeration,
  type ReviewStatus,
  type ShiftAttendance,
  type ShiftStatus,
  type StaffCategory,
  type TodayState,
  type VerificationType,
} from './staff.constants';
import {
  addDaysYmd,
  addMonthsYmd,
  addYearsYmd,
  daysBetween,
  isHhmm,
  minutesOf,
  monthRange,
  spanMinutes,
  weekdayOf,
} from './staff.time';

/**
 * PURE business rules of section 5 (no database, no clock: callers pass `today` / `now`). Every part uses these instead of re-deriving a
 * rule; each throws the spec's error code or returns plain data. Grouped as the spec: 5.1 people, 5.2 help and links, 5.4 gate, 5.5 absence,
 * 5.6 roster and leave, 5.7 summary, verifications and reviews.
 */
const fail = (code: string, message: string, field?: string, extra: Record<string, unknown> = {}) =>
  new UnprocessableError(code, message, field ? [{ field, message, ...extra }] : undefined);

// ================================================================== 5.1 people, employer and login
const NAME = /^[\p{L}][\p{L}\p{M} .'-]*$/u; // \p{M}: Indic vowel signs (सुनीता)
/** BR-20-2: trimmed, 2–120 characters, Unicode letters, spaces, `.`, `'`, `-`. */
export function nameOk(raw: string): boolean {
  const n = raw.trim();
  return n.length >= LIMITS.nameMin && n.length <= LIMITS.nameMax && NAME.test(n);
}
/** BR-20-2: strips spaces, hyphens, `+91` and a leading 0; returns the 10 digits `^[6-9]\d{9}$` or null. */
export function normaliseMobile(raw: string | null | undefined): string | null {
  if (raw === null || raw === undefined) return null;
  let s = String(raw).replace(/[\s-]/g, '');
  if (s.startsWith('+91')) s = s.slice(3);
  else if (s.length === 12 && s.startsWith('91')) s = s.slice(2);
  if (s.length === 11 && s.startsWith('0')) s = s.slice(1);
  return /^[6-9]\d{9}$/.test(s) ? s : null;
}
/** BR-20-55: `98XXXXX111` (first 2, last 3); null stays null. */
export function maskMobile(mobile: string | null | undefined): string | null {
  if (!mobile) return null;
  return `${mobile.slice(0, 2)}XXXXX${mobile.slice(-3)}`;
}
/** BR-20-4: 1–20 characters `^[A-Za-z0-9/-]+$`. */
export const employeeCodeOk = (code: string): boolean =>
  code.length >= 1 && code.length <= LIMITS.employeeCodeMax && /^[A-Za-z0-9/-]+$/.test(code);
/** 8.3: date of birth 1940-01-01 … today − 18 years. */
export const dobOk = (dob: string, today: string): boolean =>
  dob >= LIMITS.dobMin && dob <= addYearsYmd(today, -LIMITS.minAgeYears);
/** 8.3: joining date ≤ today + 30. */
export const joiningDateOk = (joiningDate: string, today: string): boolean =>
  joiningDate <= addDaysYmd(today, LIMITS.joiningAheadDays);
/** 8.3: default shift start and end both or neither, 60–960 minutes; returns the bad field or null (`400 VALIDATION_FAILED`). */
export function defaultShiftProblem(
  start: string | null | undefined,
  end: string | null | undefined,
): string | null {
  const s = start ?? null;
  const e = end ?? null;
  if ((s === null) !== (e === null)) return s === null ? 'defaultShiftStart' : 'defaultShiftEnd';
  if (s === null || e === null) return null;
  if (!isHhmm(s.slice(0, 5)) || !isHhmm(e.slice(0, 5))) return 'defaultShiftStart';
  const m = spanMinutes(s, e);
  return m < LIMITS.shiftMinMinutes || m > LIMITS.shiftMaxMinutes ? 'defaultShiftEnd' : null;
}
/** Throws 400 with the field of `defaultShiftProblem`. */
export function assertDefaultShift(start: string | null | undefined, end: string | null | undefined): void {
  const f = defaultShiftProblem(start, end);
  if (f)
    throw new ValidationError([
      { field: f, message: 'Default shift needs a start and an end 1 to 16 hours apart' },
    ]);
}
/** 8.3 shift name default: 'General' when start and end are set and no name is given. */
export const defaultShiftNameOf = (
  name: string | null | undefined,
  start: string | null | undefined,
): string | null => name?.trim() || (start ? 'General' : null);

/**
 * BR-20-5: `SOCIETY` needs `vendorId` null; `AGENCY` needs a vendor (`422 VENDOR_REQUIRED`) that module 21 returns (`404 VENDOR_NOT_FOUND`) with
 * status ACTIVE (`422 VENDOR_NOT_ACTIVE`). The 402 for `staff.agency_staff` is the route's / service's job before this.
 */
export function assertEmployer(
  employerType: EmployerType,
  vendorId: number | null | undefined,
  vendor: { id: number; status: string } | null | undefined,
): void {
  if (employerType === 'SOCIETY') {
    if (vendorId) throw fail(ERR.vendorRequired, 'A society employee has no vendor', 'vendorId');
    return;
  }
  if (!vendorId)
    throw fail(ERR.vendorRequired, 'Choose the agency (vendor) that supplies this person', 'vendorId');
  if (!vendor) throw new NotFoundError(ERR.vendorNotFound, 'Vendor not found');
  if (vendor.status !== 'ACTIVE') throw fail(ERR.vendorNotActive, 'This vendor is not active', 'vendorId');
}
/** BR-20-10: `SECURITY_GUARD` → `guard`; every other category → `maintenance_staff`. */
export const loginRoleFor = (category: StaffCategory): LoginRoleKey =>
  category === 'SECURITY_GUARD' ? 'guard' : 'maintenance_staff';
export function assertLoginRole(category: StaffCategory, roleKey: LoginRoleKey): void {
  if (loginRoleFor(category) !== roleKey)
    throw fail(ERR.loginRoleNotAllowed, 'This role is not allowed for this staff category', 'roleKey');
}
/** BR-20-8: `exitDate` ≥ `joiningDate` and ≤ today + 30. */
export function assertExitDate(exitDate: string, joiningDate: string, today: string): void {
  if (exitDate < joiningDate || exitDate > addDaysYmd(today, LIMITS.exitAheadDays))
    throw fail(
      ERR.exitDateInvalid,
      'The exit date must be on or after joining and at most 30 days ahead',
      'exitDate',
    );
}

// ================================================================== 5.2 domestic help and flat links
export interface Schedule {
  workDaysMask: number;
  slot1From: string;
  slot1To: string;
  slot2From?: string | null;
  slot2To?: string | null;
}
/** BR-20-18: the first bad field of a schedule or null. Times `HH:mm`, slot 1 same-day, slot 2 both or neither and after slot 1. */
export function scheduleProblem(s: Schedule): string | null {
  if (!Number.isInteger(s.workDaysMask) || s.workDaysMask < 1 || s.workDaysMask > 127) return 'workDaysMask';
  if (!isHhmm(s.slot1From)) return 'slot1From';
  if (!isHhmm(s.slot1To) || minutesOf(s.slot1From) >= minutesOf(s.slot1To)) return 'slot1To';
  const f2 = s.slot2From ?? null;
  const t2 = s.slot2To ?? null;
  if ((f2 === null) !== (t2 === null)) return f2 === null ? 'slot2From' : 'slot2To';
  if (f2 === null || t2 === null) return null;
  if (!isHhmm(f2) || minutesOf(f2) < minutesOf(s.slot1To)) return 'slot2From';
  if (!isHhmm(t2) || minutesOf(f2) >= minutesOf(t2)) return 'slot2To';
  return null;
}
export function assertSchedule(s: Schedule): void {
  const f = scheduleProblem(s);
  if (f) throw fail(ERR.scheduleInvalid, 'The days or time slots are not valid', f);
}
/** Bit `weekday` (0 = Sunday) of a mask (`workDaysMask`, `weeklyOffMask`). */
export const maskHas = (mask: number, weekday: number): boolean => (mask & (1 << weekday)) !== 0;
export const isWorkDay = (workDaysMask: number, ymd: string): boolean =>
  maskHas(workDaysMask, weekdayOf(ymd));
/** BR-20-14 / 6.2: status of a new help. */
export function helpStatusOnCreate(input: {
  addedVia: 'RESIDENT' | 'ADMIN';
  hasLinks: boolean;
  requiresApproval: boolean;
}): HelpStatus {
  if (input.addedVia === 'ADMIN') return input.hasLinks ? 'ACTIVE' : 'INACTIVE';
  return input.requiresApproval ? 'PENDING_APPROVAL' : 'ACTIVE';
}
/**
 * BR-20-15: linking a help to a flat. ACTIVE / INACTIVE → link ACTIVE and help ACTIVE; PENDING_APPROVAL → both pending; SUSPENDED,
 * BLACKLISTED, REJECTED → `422 HELP_NOT_ADDABLE`.
 */
export function linkStatusFor(helpStatus: HelpStatus): { linkStatus: LinkStatus; helpStatus: HelpStatus } {
  if (helpStatus === 'ACTIVE' || helpStatus === 'INACTIVE')
    return { linkStatus: 'ACTIVE', helpStatus: 'ACTIVE' };
  if (helpStatus === 'PENDING_APPROVAL') return { linkStatus: 'PENDING_APPROVAL', helpStatus };
  throw fail(ERR.helpNotAddable, 'This help cannot be added right now');
}
/**
 * BR-20-16 (help row locked by the caller): one non-ended link per help and unit (`409 HELP_ALREADY_LINKED`), non-ended links per help ≤
 * `helpMaxUnits` (`422 HELP_UNIT_LIMIT_REACHED`), per unit ≤ `unitMaxHelps` (`422 UNIT_HELP_LIMIT_REACHED`). Counts exclude the new link.
 */
export function assertLinkLimits(input: {
  alreadyLinked: boolean;
  helpOpenLinks: number;
  unitOpenLinks: number;
  helpMaxUnits: number;
  unitMaxHelps: number;
}): void {
  if (input.alreadyLinked)
    throw new ConflictError(ERR.helpAlreadyLinked, 'This help is already linked to this flat');
  if (input.helpOpenLinks >= input.helpMaxUnits)
    throw fail(
      ERR.helpUnitLimitReached,
      'This help already works in the most flats allowed',
      'domesticHelpId',
      {
        limit: input.helpMaxUnits,
      },
    );
  if (input.unitOpenLinks >= input.unitMaxHelps)
    throw fail(ERR.unitHelpLimitReached, 'This flat already has the most helps allowed', 'unitId', {
      limit: input.unitMaxHelps,
    });
}

// ================================================================== 5.4 gate entry and exit
/**
 * BR-20-28: `occurredAt` defaults to now; it must be ≤ now + 2 min and ≥ now − 72 h (`422 EVENT_TIME_INVALID`). More than 2 minutes before now
 * is an offline capture.
 */
export function eventTimeCheck(
  occurredAt: Date | null | undefined,
  now: Date,
): { at: Date; isOfflineCapture: boolean } {
  const at = occurredAt ?? now;
  const diff = now.getTime() - at.getTime();
  if (diff < -LIMITS.eventFutureMs || diff > LIMITS.eventPastMs)
    throw fail(ERR.eventTimeInvalid, 'The event time is too far from now', 'occurredAt');
  return { at, isOfflineCapture: diff > LIMITS.eventFutureMs };
}
/** BR-20-31: offline captures older than 30 minutes say "recorded late". */
export const recordedLate = (at: Date, now: Date, isOfflineCapture: boolean): boolean =>
  isOfflineCapture && now.getTime() - at.getTime() > LIMITS.recordedLateMs;
/** BR-20-25: an OUT before the open visit's `inAt` → `422 EVENT_TIME_INVALID`. */
export function assertOutAfterIn(inAt: Date, outAt: Date): void {
  if (outAt.getTime() < inAt.getTime())
    throw fail(ERR.eventTimeInvalid, 'The exit is before the entry', 'occurredAt');
}
export interface MatchableShift {
  id: number;
  startAt: Date;
  endAt: Date;
}
/**
 * BR-20-30 / T20-05: among PUBLISHED shifts (the caller filters) with `startAt − 120 min ≤ inAt < endAt`, the one with the smallest
 * `|inAt − startAt|` (ties: earlier `startAt`), or null.
 */
export function matchShift<S extends MatchableShift>(shifts: readonly S[], inAt: Date): S | null {
  const t = inAt.getTime();
  let best: S | null = null;
  for (const s of shifts) {
    const start = s.startAt.getTime();
    if (start - LIMITS.shiftMatchEarlyMinutes * 60_000 > t || t >= s.endAt.getTime()) continue;
    if (!best) {
      best = s;
      continue;
    }
    const d = Math.abs(t - start);
    const bd = Math.abs(t - best.startAt.getTime());
    if (d < bd || (d === bd && start < best.startAt.getTime())) best = s;
  }
  return best;
}
/** BR-20-30: whole minutes late for the first non-void visit matched to the shift, else null; capped at 960. */
export function lateMinutesFor(shiftStartAt: Date, inAt: Date, firstVisitOfShift: boolean): number | null {
  if (!firstVisitOfShift) return null;
  const m = Math.floor((inAt.getTime() - shiftStartAt.getTime()) / 60_000);
  return Math.min(Math.max(0, m), LIMITS.shiftMaxMinutes);
}
/** BR-20-30: late when `lateMinutes > staff.lateGraceMinutes`. */
export const isLate = (lateMinutes: number | null | undefined, graceMinutes: number): boolean =>
  lateMinutes !== null && lateMinutes !== undefined && lateMinutes > graceMinutes;
/** BR-20-34 / BR-20-25: an open visit older than `autoCloseHours`. */
export const autoCloseDue = (inAt: Date, now: Date, autoCloseHours: number): boolean =>
  now.getTime() - inAt.getTime() > autoCloseHours * 3_600_000;
/** Whole worked minutes of a closed visit (8.17 `workedMinutes`; 03:55:10 → 12:31:40 = 516). */
export const workedMinutesOf = (inAt: Date, outAt: Date | null): number | null =>
  outAt ? Math.max(0, Math.floor((outAt.getTime() - inAt.getTime()) / 60_000)) : null;

// ================================================================== 5.5 help absence
/**
 * BR-20-36: whether a link is due an absence alert now (time and day part; the job also checks visits, approved absences and the help's
 * status). `nowMinutes` is the local minute of day, `today` the local date. Due once `slot1From + grace` has passed and for 3 hours after.
 */
export function absenceAlertDue(input: {
  today: string;
  nowMinutes: number;
  workDaysMask: number;
  slot1From: string;
  graceMinutes: number;
  lastAbsenceAlertDate: string | null;
}): boolean {
  if (input.lastAbsenceAlertDate === input.today) return false;
  if (!isWorkDay(input.workDaysMask, input.today)) return false;
  const alertAt = minutesOf(input.slot1From) + input.graceMinutes;
  return input.nowMinutes >= alertAt && input.nowMinutes < alertAt + LIMITS.absenceWindowMinutes;
}

// ================================================================== 5.6 roster and leave
/** BR-20-38: `dutyDate` from today − 7 to today + 92. */
export function assertShiftDate(dutyDate: string, today: string, field = 'dutyDate'): void {
  if (
    dutyDate < addDaysYmd(today, -LIMITS.shiftPastDays) ||
    dutyDate > addDaysYmd(today, LIMITS.shiftFutureDays)
  )
    throw fail(ERR.shiftDateOutOfRange, 'The duty date is out of range', field);
}
/** BR-20-38: duration 60–960 minutes. */
export function assertShiftDuration(minutes: number, field = 'endTime'): void {
  if (minutes < LIMITS.shiftMinMinutes || minutes > LIMITS.shiftMaxMinutes)
    throw fail(ERR.shiftTimeInvalid, 'A shift lasts 1 to 16 hours', field);
}
/** BR-20-38: ids of non-CANCELLED shifts overlapping `[startAt, endAt)` (half-open; back-to-back shifts do not overlap). */
export function overlappingShifts(
  candidate: { id?: number; startAt: Date; endAt: Date },
  others: readonly { id: number; startAt: Date; endAt: Date; status: ShiftStatus }[],
): number[] {
  return others
    .filter(
      o =>
        o.id !== candidate.id &&
        o.status !== 'CANCELLED' &&
        o.startAt.getTime() < candidate.endAt.getTime() &&
        candidate.startAt.getTime() < o.endAt.getTime(),
    )
    .map(o => o.id);
}
/** `409 SHIFT_OVERLAP` with the clashing ids (T20-13). */
export const shiftOverlapError = (shiftIds: number[], field = 'startTime'): AppError =>
  new AppError(409, ERR.shiftOverlap, 'This shift overlaps another shift of the same person', [
    { field, message: 'Overlaps another shift', shiftIds },
  ]);
/** BR-20-39 / 8.16: `from ≤ to` and at most 31 days (inclusive). */
export const rosterRangeOk = (from: string, to: string, maxDays: number = LIMITS.rosterMaxDays): boolean =>
  from <= to && daysBetween(from, to) + 1 <= maxDays;
export function assertRosterRange(from: string, to: string, maxDays: number = LIMITS.rosterMaxDays): void {
  if (!rosterRangeOk(from, to, maxDays))
    throw fail(ERR.rosterRangeTooLong, `The range must be at most ${maxDays} days`, 'toDate');
}
export interface GenerateStaff {
  id: number;
  defaultShiftName: string | null;
  defaultShiftStart: string | null;
  defaultShiftEnd: string | null;
  weeklyOffMask: number;
}
export interface GenerateSkipped {
  weeklyOff: number;
  onLeave: number;
  existing: number;
  holiday: number;
  noDefault: number;
}
/**
 * BR-20-46 / T20-14: the DRAFT shifts to create for `dates`, skipping (per staff-date, in this order) staff without a default shift, weekly offs,
 * dates of an APPROVED full-day leave, dates with a non-CANCELLED shift and (with `skipHolidays`) holidays.
 */
export function generatePlan(input: {
  staff: readonly GenerateStaff[];
  dates: readonly string[];
  leaveDates: ReadonlyMap<number, ReadonlySet<string>>;
  existing: ReadonlySet<string>;
  holidays: ReadonlySet<string>;
  skipHolidays: boolean;
}): {
  create: { staffId: number; dutyDate: string; shiftName: string; startTime: string; endTime: string }[];
  skipped: GenerateSkipped;
} {
  const skipped: GenerateSkipped = { weeklyOff: 0, onLeave: 0, existing: 0, holiday: 0, noDefault: 0 };
  const create: {
    staffId: number;
    dutyDate: string;
    shiftName: string;
    startTime: string;
    endTime: string;
  }[] = [];
  for (const s of input.staff) {
    for (const d of input.dates) {
      if (!s.defaultShiftStart || !s.defaultShiftEnd) skipped.noDefault++;
      else if (maskHas(s.weeklyOffMask, weekdayOf(d))) skipped.weeklyOff++;
      else if (input.leaveDates.get(s.id)?.has(d)) skipped.onLeave++;
      else if (input.existing.has(existingKey(s.id, d))) skipped.existing++;
      else if (input.skipHolidays && input.holidays.has(d)) skipped.holiday++;
      else
        create.push({
          staffId: s.id,
          dutyDate: d,
          shiftName: s.defaultShiftName?.trim() || 'General',
          startTime: s.defaultShiftStart.slice(0, 5),
          endTime: s.defaultShiftEnd.slice(0, 5),
        });
    }
  }
  return { create, skipped };
}
/** Key of `generatePlan`'s `existing` set. */
export const existingKey = (staffId: number, dutyDate: string): string => `${staffId}|${dutyDate}`;

/**
 * BR-20-40: manual visits and corrections. `inAt` < `outAt`, `outAt` ≤ now, ≤ 24 hours, `inAt` ≥ now − 62 days (`422 VISIT_TIME_INVALID`).
 * `outAt` null (an open visit corrected without an exit) checks only `inAt`.
 */
export function assertVisitTimes(inAt: Date, outAt: Date | null, now: Date): void {
  const bad = (field: string) => fail(ERR.visitTimeInvalid, 'The visit times are not valid', field);
  if (inAt.getTime() < now.getTime() - LIMITS.visitBackDays * 86_400_000 || inAt.getTime() > now.getTime())
    throw bad('inAt');
  if (!outAt) return;
  if (outAt.getTime() <= inAt.getTime() || outAt.getTime() > now.getTime()) throw bad('outAt');
  if (outAt.getTime() - inAt.getTime() > LIMITS.visitMaxMinutes * 60_000) throw bad('outAt');
}
/** BR-20-40: two visits overlap (an open visit runs until `now`). */
export function visitsOverlap(
  a: { inAt: Date; outAt: Date | null },
  b: { inAt: Date; outAt: Date | null },
  now: Date,
): boolean {
  const aEnd = (a.outAt ?? now).getTime();
  const bEnd = (b.outAt ?? now).getTime();
  return a.inAt.getTime() < bEnd && b.inAt.getTime() < aEnd;
}
/** Inclusive date ranges overlap. */
export const rangesOverlap = (aFrom: string, aTo: string, bFrom: string, bTo: string): boolean =>
  aFrom <= bTo && bFrom <= aTo;
/** BR-20-41: calendar days as `DECIMAL(4,1)` text (`'0.5'` for a half day). */
export const leaveDaysOf = (from: string, to: string, isHalfDay: boolean): string =>
  isHalfDay ? '0.5' : `${daysBetween(from, to) + 1}.0`;
/**
 * BR-20-41: `fromDate ≤ toDate`, ≤ 60 days, half day only on one date, work-app requests from today, admin entries from today − 31
 * (`422 LEAVE_RANGE_INVALID`).
 */
export function assertStaffLeave(input: {
  fromDate: string;
  toDate: string;
  isHalfDay: boolean;
  today: string;
  via: 'WORK_APP' | 'ADMIN';
}): void {
  const bad = (field: string) => fail(ERR.leaveRangeInvalid, 'The leave dates are not valid', field);
  if (input.fromDate > input.toDate) throw bad('toDate');
  if (daysBetween(input.fromDate, input.toDate) + 1 > LIMITS.leaveMaxDays) throw bad('toDate');
  if (input.isHalfDay && input.fromDate !== input.toDate) throw bad('isHalfDay');
  const earliest =
    input.via === 'WORK_APP' ? input.today : addDaysYmd(input.today, -LIMITS.leaveAdminBackDays);
  if (input.fromDate < earliest) throw bad('fromDate');
}
/** BR-20-37: help absence `fromDate ≥ today`, `toDate ≤ today + 90`, ≤ 30 days (`422 LEAVE_RANGE_INVALID`). */
export function assertHelpAbsence(input: { fromDate: string; toDate: string; today: string }): void {
  const bad = (field: string) => fail(ERR.leaveRangeInvalid, 'The absence dates are not valid', field);
  if (input.fromDate < input.today) throw bad('fromDate');
  if (input.fromDate > input.toDate) throw bad('toDate');
  if (input.toDate > addDaysYmd(input.today, LIMITS.absenceAheadDays)) throw bad('toDate');
  if (daysBetween(input.fromDate, input.toDate) + 1 > LIMITS.absenceMaxDays) throw bad('toDate');
}

// ================================================================== 5.7 summary (BR-20-44)
export interface SummaryShift {
  id: number;
  status: ShiftStatus;
  dutyDate: string;
  startAt: Date;
  endAt: Date;
}
export interface SummaryVisit {
  staffShiftId: number | null;
  workDate: string;
  inAt: Date;
  outAt: Date | null;
  lateMinutes: number | null;
  missingExit: boolean;
  voided: boolean;
}
export interface SummaryLeave {
  leaveFrom: string;
  leaveTo: string;
  isHalfDay: boolean;
  leaveStatus: string;
}
export interface SummaryCounts {
  scheduledShifts: number;
  presentShifts: number;
  lateShifts: number;
  absentShifts: number;
  onLeaveShifts: number;
  upcomingShifts: number;
  leaveDays: string;
  workedMinutes: number;
  extraMinutes: number;
  missingExits: number;
  unscheduledVisits: number;
}
/** First non-void visit of each shift (by `inAt`). */
function visitsByShift(visits: readonly SummaryVisit[]): Map<number, SummaryVisit[]> {
  const m = new Map<number, SummaryVisit[]>();
  for (const v of visits) {
    if (v.voided || v.staffShiftId === null) continue;
    const list = m.get(v.staffShiftId) ?? [];
    list.push(v);
    m.set(v.staffShiftId, list);
  }
  for (const list of m.values()) list.sort((a, b) => a.inAt.getTime() - b.inAt.getTime());
  return m;
}
/** 8.16 `attendance` of one shift (BR-20-44): null for DRAFT and CANCELLED. `visits` are the shift's non-void matched visits. */
export function shiftAttendance(
  shift: { status: ShiftStatus; endAt: Date },
  visits: readonly { inAt: Date; lateMinutes: number | null; voided?: boolean }[],
  now: Date,
  lateGraceMinutes: number,
): ShiftAttendance | null {
  if (shift.status === 'DRAFT' || shift.status === 'CANCELLED') return null;
  if (shift.status === 'ON_LEAVE') return 'ON_LEAVE';
  const live = visits.filter(v => !v.voided).sort((a, b) => a.inAt.getTime() - b.inAt.getTime());
  if (live.length) return isLate(live[0]!.lateMinutes, lateGraceMinutes) ? 'LATE' : 'PRESENT';
  return shift.endAt.getTime() <= now.getTime() ? 'ABSENT' : 'UPCOMING';
}
/**
 * BR-20-44 / T20-06: one staff member's month. `shifts` = the member's shifts with `dutyDate` in the month; `visits` = the member's visits with
 * `workDate` in the month or matched to one of those shifts (void ones are ignored); `leaves` = the member's leave rows. scheduled = present +
 * absent + onLeave + upcoming.
 */
export function summarise(input: {
  month: string;
  shifts: readonly SummaryShift[];
  visits: readonly SummaryVisit[];
  leaves: readonly SummaryLeave[];
  now: Date;
  lateGraceMinutes: number;
}): SummaryCounts {
  const { from, to } = monthRange(input.month);
  const byShift = visitsByShift(input.visits);
  const c: SummaryCounts = {
    scheduledShifts: 0,
    presentShifts: 0,
    lateShifts: 0,
    absentShifts: 0,
    onLeaveShifts: 0,
    upcomingShifts: 0,
    leaveDays: '0.0',
    workedMinutes: 0,
    extraMinutes: 0,
    missingExits: 0,
    unscheduledVisits: 0,
  };
  for (const s of input.shifts) {
    if (s.dutyDate < from || s.dutyDate > to) continue;
    if (s.status !== 'PUBLISHED' && s.status !== 'ON_LEAVE') continue;
    c.scheduledShifts++;
    if (s.status === 'ON_LEAVE') {
      c.onLeaveShifts++;
      continue;
    }
    const matched = byShift.get(s.id) ?? [];
    if (matched.length) {
      c.presentShifts++;
      if (isLate(matched[0]!.lateMinutes, input.lateGraceMinutes)) c.lateShifts++;
      const worked = matched.reduce((n, v) => n + (workedMinutesOf(v.inAt, v.outAt) ?? 0), 0);
      const shiftMinutes = Math.round((s.endAt.getTime() - s.startAt.getTime()) / 60_000);
      c.extraMinutes += Math.max(0, worked - shiftMinutes);
    } else if (s.endAt.getTime() <= input.now.getTime()) c.absentShifts++;
    else c.upcomingShifts++;
  }
  for (const v of input.visits) {
    if (v.voided || v.workDate < from || v.workDate > to) continue;
    c.workedMinutes += workedMinutesOf(v.inAt, v.outAt) ?? 0;
    if (v.missingExit) c.missingExits++;
    if (v.staffShiftId === null) c.unscheduledVisits++;
  }
  let halfDays = 0;
  for (const l of input.leaves) {
    if (l.leaveStatus !== 'APPROVED') continue;
    const a = l.leaveFrom > from ? l.leaveFrom : from;
    const b = l.leaveTo < to ? l.leaveTo : to;
    if (a > b) continue;
    halfDays += l.isHalfDay ? 1 : (daysBetween(a, b) + 1) * 2;
  }
  c.leaveDays = `${Math.floor(halfDays / 2)}.${halfDays % 2 ? 5 : 0}`;
  return c;
}
/** BR-20-44: `month` not after the current month. */
export const summaryMonthOk = (month: string, today: string): boolean => month <= today.slice(0, 7);

// ================================================================== 5.7 verifications
/** 7.6: `idLast4` `^[A-Z0-9]{4}$`, digits only for AADHAAR. */
export function idLast4Ok(idLast4: string, idDocumentType: IdDocumentType | null | undefined): boolean {
  if (!/^[A-Z0-9]{4}$/.test(idLast4)) return false;
  return idDocumentType !== 'AADHAAR' || /^\d{4}$/.test(idLast4);
}
/** 8.15 field rules that are `400 VALIDATION_FAILED` (type-dependent required fields); empty when fine. */
export function verificationFieldErrors(input: {
  verificationType: VerificationType;
  idDocumentType?: IdDocumentType | null;
  idLast4?: string | null;
  title?: string | null;
  policeStation?: string | null;
  submittedOn: string;
  today: string;
}): { field: string; message: string }[] {
  const out: { field: string; message: string }[] = [];
  const needsId = input.verificationType === 'ID_PROOF' || input.verificationType === 'ADDRESS_PROOF';
  if (needsId && !input.idDocumentType)
    out.push({ field: 'idDocumentType', message: 'Choose the document type' });
  if (!needsId && input.idDocumentType)
    out.push({ field: 'idDocumentType', message: 'Only for ID and address proofs' });
  if (input.idLast4 && !idLast4Ok(input.idLast4, input.idDocumentType))
    out.push({ field: 'idLast4', message: 'Only the last 4 characters' });
  if (input.verificationType === 'OTHER' && !input.title?.trim())
    out.push({ field: 'title', message: 'Give a title' });
  if (input.policeStation && input.verificationType !== 'POLICE')
    out.push({ field: 'policeStation', message: 'Only for police verification' });
  if (
    input.submittedOn > input.today ||
    input.submittedOn < addYearsYmd(input.today, -LIMITS.submittedBackYears)
  )
    out.push({ field: 'submittedOn', message: 'Submitted within the last 5 years and not in the future' });
  return out;
}
/** BR-20-48: police expiry default = `verifiedOn` + `policeVerificationValidityMonths`. */
export const defaultPoliceExpiry = (verifiedOn: string, months: number): string =>
  addMonthsYmd(verifiedOn, months);
/**
 * BR-20-48: a VERIFIED record needs `documentFileId` (`422 DOCUMENT_REQUIRED`), `submittedOn ≤ verifiedOn ≤ today`, `expiresOn > verifiedOn`
 * (`422 VERIFICATION_DATES_INVALID`). Returns the `expiresOn` to store (POLICE default applied).
 */
export function assertVerified(input: {
  verificationType: VerificationType;
  submittedOn: string;
  verifiedOn: string | null | undefined;
  expiresOn: string | null | undefined;
  documentFileId: number | null | undefined;
  today: string;
  policeValidityMonths: number;
}): string | null {
  if (!input.documentFileId) throw fail(ERR.documentRequired, 'Attach the document', 'documentFileId');
  const bad = (field: string) =>
    fail(ERR.verificationDatesInvalid, 'The verification dates are not valid', field);
  if (!input.verifiedOn || input.verifiedOn > input.today || input.verifiedOn < input.submittedOn)
    throw bad('verifiedOn');
  const expiresOn =
    input.expiresOn ??
    (input.verificationType === 'POLICE'
      ? defaultPoliceExpiry(input.verifiedOn, input.policeValidityMonths)
      : null);
  if (expiresOn && expiresOn <= input.verifiedOn) throw bad('expiresOn');
  return expiresOn;
}
/** BR-20-45: the person's mirror follows the current POLICE record (`NOT_SUBMITTED` when none). */
export const mirrorStatus = (currentPolice: { status: RecordStatus } | null | undefined) =>
  currentPolice ? currentPolice.status : ('NOT_SUBMITTED' as const);
/** BR-20-50: the reminder day due today (`expiresOn − today` ∈ `reminderDays` and ≠ `lastReminderDays`), else null. */
export function reminderDue(
  expiresOn: string,
  today: string,
  reminderDays: readonly number[],
  lastReminderDays: number | null,
): number | null {
  const d = daysBetween(today, expiresOn);
  return reminderDays.includes(d) && lastReminderDays !== d ? d : null;
}
/** BR-20-50: expired once `expiresOn < today`. */
export const verificationExpired = (expiresOn: string | null, today: string): boolean =>
  expiresOn !== null && expiresOn < today;
/** 8.15 resident upload: a current VERIFIED record that has not expired blocks it (`409 VERIFICATION_ALREADY_CURRENT`). */
export const blocksResidentUpload = (
  current: { status: RecordStatus; expiresOn: string | null } | null | undefined,
  today: string,
): boolean => !!current && current.status === 'VERIFIED' && !verificationExpired(current.expiresOn, today);

// ================================================================== 5.7 reviews and rating
/** BR-20-51 / T20-07: 0–500 characters, no run of 7+ digits once spaces and hyphens are removed, no link, no email address. */
export function reviewTextOk(text: string | null | undefined): boolean {
  if (!text) return true;
  if (text.length > LIMITS.reviewTextMax) return false;
  if (new RegExp(`\\d{${LIMITS.reviewMaxDigits},}`).test(text.replace(/[\s-]/g, ''))) return false;
  if (/https?:\/\/|www\./i.test(text)) return false;
  if (/[^\s@]+@[^\s@]+\.[^\s@]+/.test(text)) return false;
  return true;
}
/**
 * BR-20-51: the link is ACTIVE, or ENDED within 90 days, and started at least `reviewMinDays` ago.
 */
export function reviewEligible(input: {
  linkStatus: LinkStatus;
  startDate: string;
  endDate: string | null;
  today: string;
  reviewMinDays: number;
}): boolean {
  const live =
    input.linkStatus === 'ACTIVE' ||
    (input.linkStatus === 'ENDED' &&
      !!input.endDate &&
      input.endDate >= addDaysYmd(input.today, -LIMITS.reviewEndedDays));
  return live && input.startDate <= addDaysYmd(input.today, -input.reviewMinDays);
}
/** BR-20-51 moderation: NONE → PUBLISHED; TEXT_ONLY → PENDING with text; ALL → PENDING. */
export function reviewStatusFor(
  moderation: ReviewModeration,
  reviewText: string | null | undefined,
): ReviewStatus {
  if (moderation === 'NONE') return 'PUBLISHED';
  if (moderation === 'ALL') return 'PENDING';
  return reviewText && reviewText.trim() ? 'PENDING' : 'PUBLISHED';
}
/** BR-20-52: `ratingAvgX100` (average × 100, half-up) and `ratingCount` of the PUBLISHED stars of the last 365 days. */
export function ratingAggregate(stars: readonly number[]): {
  ratingAvgX100: number | null;
  ratingCount: number;
} {
  if (!stars.length) return { ratingAvgX100: null, ratingCount: 0 };
  const sum = stars.reduce((a, b) => a + b, 0);
  return {
    ratingAvgX100: Math.floor((sum * 200 + stars.length) / (2 * stars.length)),
    ratingCount: stars.length,
  };
}
/** BR-20-52: `"4.33"` from 433; null stays null. */
export const ratingAvgText = (x100: number | null | undefined): string | null =>
  x100 === null || x100 === undefined
    ? null
    : `${Math.floor(x100 / 100)}.${String(x100 % 100).padStart(2, '0')}`;

// ================================================================== resident views (BR-20-56, 8.19)
/** BR-20-56: ≤ 31 days per request, ≥ today − 90, ≤ today, and for an ENDED link ≤ `endDate`. */
export function visitRangeOk(input: {
  fromDate: string;
  toDate: string;
  today: string;
  endDate: string | null;
}): boolean {
  if (input.fromDate > input.toDate) return false;
  if (daysBetween(input.fromDate, input.toDate) + 1 > LIMITS.visitsRangeDays) return false;
  if (input.fromDate < addDaysYmd(input.today, -LIMITS.visitsBackDays)) return false;
  if (input.toDate > input.today) return false;
  return !input.endDate || input.toDate <= input.endDate;
}
/** 8.19 `today.state`: INSIDE (open visit), LEFT (closed visit today), ON_LEAVE (approved absence), OFF_TODAY, else NOT_YET. */
export function todayStateOf(input: {
  workDay: boolean;
  onAbsence: boolean;
  open: boolean;
  visitedToday: boolean;
}): TodayState {
  if (input.open) return 'INSIDE';
  if (input.visitedToday) return 'LEFT';
  if (input.onAbsence) return 'ON_LEAVE';
  if (!input.workDay) return 'OFF_TODAY';
  return 'NOT_YET';
}
/** 8.20 lookup display name: first name + initial of the last word (`Sunita P.`). */
export function displayNameOf(name: string): string {
  const parts = name.trim().split(/\s+/);
  if (parts.length < 2) return parts[0] ?? '';
  return `${parts[0]} ${parts[parts.length - 1]!.charAt(0).toUpperCase()}.`;
}
