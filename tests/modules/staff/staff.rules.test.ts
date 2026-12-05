import { describe, expect, it } from 'vitest';
import {
  absenceAlertDue,
  assertEmployer,
  assertExitDate,
  assertHelpAbsence,
  assertLinkLimits,
  assertLoginRole,
  assertSchedule,
  assertShiftDate,
  assertShiftDuration,
  assertStaffLeave,
  assertVerified,
  assertVisitTimes,
  autoCloseDue,
  blocksResidentUpload,
  defaultShiftProblem,
  displayNameOf,
  dobOk,
  employeeCodeOk,
  eventTimeCheck,
  existingKey,
  generatePlan,
  helpStatusOnCreate,
  isLate,
  isWorkDay,
  lateMinutesFor,
  leaveDaysOf,
  linkStatusFor,
  loginRoleFor,
  maskMobile,
  matchShift,
  mirrorStatus,
  nameOk,
  normaliseMobile,
  overlappingShifts,
  ratingAggregate,
  ratingAvgText,
  recordedLate,
  reminderDue,
  reviewEligible,
  reviewStatusFor,
  reviewTextOk,
  rosterRangeOk,
  scheduleProblem,
  shiftAttendance,
  shiftOverlapError,
  summarise,
  todayStateOf,
  verificationExpired,
  verificationFieldErrors,
  visitRangeOk,
  visitsOverlap,
  workedMinutesOf,
  type SummaryShift,
  type SummaryVisit,
} from '../../../src/modules/staff/staff.rules';
import {
  addDaysYmd,
  hhmm,
  hhmmOf,
  minutesOf,
  shiftInstants,
  spanMinutes,
  weekdayOf,
  zonedToUtc,
  localDateOf,
  localTimeOf,
  datesBetween,
  addMonthsYmd,
} from '../../../src/modules/staff/staff.time';

const TZ = 'Asia/Kolkata';
/** The `{ status, code, errors }` of what `fn` throws, or null. */
function err(fn: () => unknown): { status: number; code: string; errors?: { field: string }[] } | null {
  try {
    fn();
  } catch (e) {
    return e as { status: number; code: string; errors?: { field: string }[] };
  }
  return null;
}
const code = (fn: () => unknown) => err(fn)?.code ?? null;
const ist = (ymd: string, t: string) => zonedToUtc(ymd, t, TZ);

describe('module 20 time helpers', () => {
  it('T20-04 night shift 22:00–06:00 on 2026-11-02 in Asia/Kolkata', () => {
    const s = shiftInstants('2026-11-02', '22:00', '06:00', TZ);
    expect(s.startAt.toISOString()).toBe('2026-11-02T16:30:00.000Z');
    expect(s.endAt.toISOString()).toBe('2026-11-03T00:30:00.000Z');
    expect(s.minutes).toBe(480);
    const d = shiftInstants('2026-11-02', '09:00', '18:00', TZ);
    expect(d.startAt.toISOString()).toBe('2026-11-02T03:30:00.000Z');
    expect(d.minutes).toBe(540);
  });
  it('zone conversion, weekdays, times', () => {
    expect(ist('2026-11-02', '00:00').toISOString()).toBe('2026-11-01T18:30:00.000Z');
    expect(localDateOf(new Date('2026-11-01T18:30:00.000Z'), TZ)).toBe('2026-11-02');
    expect(localTimeOf(new Date('2026-10-29T03:55:10.000Z'), TZ)).toBe('09:25');
    expect(zonedToUtc('2026-07-01', '12:00', 'America/New_York').toISOString()).toBe(
      '2026-07-01T16:00:00.000Z',
    );
    expect(weekdayOf('2026-11-01')).toBe(0); // Sunday
    expect(weekdayOf('2026-11-07')).toBe(6);
    expect(hhmm('07:30:00')).toBe('07:30');
    expect(hhmm(null)).toBeNull();
    expect(minutesOf('07:30')).toBe(450);
    expect(hhmmOf(-30)).toBe('23:30');
    expect(spanMinutes('22:00', '06:00')).toBe(480);
    expect(spanMinutes('09:00', '09:00')).toBe(1440);
    expect(datesBetween('2026-11-02', '2026-11-04')).toEqual(['2026-11-02', '2026-11-03', '2026-11-04']);
    expect(addMonthsYmd('2026-01-31', 1)).toBe('2026-02-28');
  });
});

describe('5.1 people, employer and login', () => {
  it('BR-20-2 names and mobiles; BR-20-55 masking', () => {
    expect(nameOk('  Ramesh Yadav ')).toBe(true);
    expect(nameOk('सुनीता पवार')).toBe(true);
    expect(nameOk("D'Souza-Mary J.")).toBe(true);
    expect(nameOk('R2D2')).toBe(false);
    expect(nameOk('A')).toBe(false);
    expect(nameOk('-Ann')).toBe(false);
    expect(normaliseMobile('+91 98200 11221')).toBe('9820011221');
    expect(normaliseMobile('09820011221')).toBe('9820011221');
    expect(normaliseMobile('98200-11221')).toBe('9820011221');
    expect(normaliseMobile('919820011221')).toBe('9820011221');
    expect(normaliseMobile('5820011221')).toBeNull();
    expect(normaliseMobile('98200')).toBeNull();
    expect(normaliseMobile(null)).toBeNull();
    expect(maskMobile('9820011111')).toBe('98XXXXX111');
    expect(maskMobile(null)).toBeNull();
  });
  it('BR-20-4 employee code; 8.3 date of birth', () => {
    expect(employeeCodeOk('SH-014')).toBe(true);
    expect(employeeCodeOk('A/B-1')).toBe(true);
    expect(employeeCodeOk('SH 014')).toBe(false);
    expect(employeeCodeOk('X'.repeat(21))).toBe(false);
    expect(dobOk('2008-11-02', '2026-11-02')).toBe(true);
    expect(dobOk('2008-11-03', '2026-11-02')).toBe(false);
    expect(dobOk('1939-12-31', '2026-11-02')).toBe(false);
  });
  it('8.3 default shift both or neither, 60–960 minutes', () => {
    expect(defaultShiftProblem(null, null)).toBeNull();
    expect(defaultShiftProblem('07:00', '15:00')).toBeNull();
    expect(defaultShiftProblem('22:00', '06:00')).toBeNull();
    expect(defaultShiftProblem('07:00', null)).toBe('defaultShiftEnd');
    expect(defaultShiftProblem(null, '15:00')).toBe('defaultShiftStart');
    expect(defaultShiftProblem('07:00', '07:30')).toBe('defaultShiftEnd');
    expect(defaultShiftProblem('07:00', '07:00')).toBe('defaultShiftEnd');
  });
  it('BR-20-5 employer', () => {
    expect(err(() => assertEmployer('SOCIETY', null, null))).toBeNull();
    expect(code(() => assertEmployer('SOCIETY', 5, null))).toBe('VENDOR_REQUIRED');
    expect(code(() => assertEmployer('AGENCY', null, null))).toBe('VENDOR_REQUIRED');
    expect(err(() => assertEmployer('AGENCY', 5, null))).toMatchObject({
      status: 404,
      code: 'VENDOR_NOT_FOUND',
    });
    expect(err(() => assertEmployer('AGENCY', 5, { id: 5, status: 'BLOCKED' }))).toMatchObject({
      status: 422,
      code: 'VENDOR_NOT_ACTIVE',
    });
    expect(err(() => assertEmployer('AGENCY', 5, { id: 5, status: 'ACTIVE' }))).toBeNull();
  });
  it('BR-20-10 login role (T20-10 pure half)', () => {
    expect(loginRoleFor('SECURITY_GUARD')).toBe('guard');
    expect(loginRoleFor('PLUMBER')).toBe('maintenance_staff');
    expect(loginRoleFor('SECURITY_SUPERVISOR')).toBe('maintenance_staff');
    expect(code(() => assertLoginRole('PLUMBER', 'guard'))).toBe('LOGIN_ROLE_NOT_ALLOWED');
    expect(code(() => assertLoginRole('SECURITY_GUARD', 'maintenance_staff'))).toBe('LOGIN_ROLE_NOT_ALLOWED');
    expect(err(() => assertLoginRole('PLUMBER', 'maintenance_staff'))).toBeNull();
  });
  it('BR-20-8 exit date', () => {
    expect(err(() => assertExitDate('2026-11-02', '2024-06-01', '2026-11-02'))).toBeNull();
    expect(err(() => assertExitDate('2026-12-02', '2024-06-01', '2026-11-02'))).toBeNull();
    expect(code(() => assertExitDate('2026-12-03', '2024-06-01', '2026-11-02'))).toBe('EXIT_DATE_INVALID');
    expect(code(() => assertExitDate('2024-05-31', '2024-06-01', '2026-11-02'))).toBe('EXIT_DATE_INVALID');
  });
});

describe('5.2 domestic help and links', () => {
  const base = { workDaysMask: 126, slot1From: '07:30', slot1To: '09:00' };
  it('BR-20-18 schedule (T20-42)', () => {
    expect(scheduleProblem(base)).toBeNull();
    expect(scheduleProblem({ ...base, slot2From: '18:30', slot2To: '20:00' })).toBeNull();
    expect(scheduleProblem({ ...base, slot2From: '09:00', slot2To: '10:00' })).toBeNull();
    expect(scheduleProblem({ ...base, slot2From: '08:30', slot2To: '10:00' })).toBe('slot2From');
    expect(scheduleProblem({ ...base, slot2From: '18:30' })).toBe('slot2To');
    expect(scheduleProblem({ ...base, slot2To: '20:00' })).toBe('slot2From');
    expect(scheduleProblem({ ...base, slot2From: '20:00', slot2To: '19:00' })).toBe('slot2To');
    expect(scheduleProblem({ ...base, slot1To: '07:30' })).toBe('slot1To');
    expect(scheduleProblem({ ...base, slot1From: '7:30' })).toBe('slot1From');
    expect(scheduleProblem({ ...base, workDaysMask: 0 })).toBe('workDaysMask');
    expect(scheduleProblem({ ...base, workDaysMask: 128 })).toBe('workDaysMask');
    expect(err(() => assertSchedule({ ...base, slot2From: '08:30', slot2To: '10:00' }))).toMatchObject({
      status: 422,
      code: 'SCHEDULE_INVALID',
      errors: [{ field: 'slot2From' }],
    });
    expect(isWorkDay(126, '2026-11-01')).toBe(false); // Sunday
    expect(isWorkDay(126, '2026-11-02')).toBe(true);
  });
  it('BR-20-14 / BR-20-15 statuses', () => {
    expect(helpStatusOnCreate({ addedVia: 'ADMIN', hasLinks: true, requiresApproval: true })).toBe('ACTIVE');
    expect(helpStatusOnCreate({ addedVia: 'ADMIN', hasLinks: false, requiresApproval: true })).toBe(
      'INACTIVE',
    );
    expect(helpStatusOnCreate({ addedVia: 'RESIDENT', hasLinks: true, requiresApproval: true })).toBe(
      'PENDING_APPROVAL',
    );
    expect(helpStatusOnCreate({ addedVia: 'RESIDENT', hasLinks: true, requiresApproval: false })).toBe(
      'ACTIVE',
    );
    expect(linkStatusFor('ACTIVE')).toEqual({ linkStatus: 'ACTIVE', helpStatus: 'ACTIVE' });
    expect(linkStatusFor('INACTIVE')).toEqual({ linkStatus: 'ACTIVE', helpStatus: 'ACTIVE' });
    expect(linkStatusFor('PENDING_APPROVAL')).toEqual({
      linkStatus: 'PENDING_APPROVAL',
      helpStatus: 'PENDING_APPROVAL',
    });
    for (const s of ['SUSPENDED', 'BLACKLISTED', 'REJECTED'] as const)
      expect(code(() => linkStatusFor(s))).toBe('HELP_NOT_ADDABLE');
  });
  it('BR-20-16 link limits (T20-30)', () => {
    const ok = {
      alreadyLinked: false,
      helpOpenLinks: 14,
      unitOpenLinks: 9,
      helpMaxUnits: 15,
      unitMaxHelps: 10,
    };
    expect(err(() => assertLinkLimits(ok))).toBeNull();
    expect(err(() => assertLinkLimits({ ...ok, alreadyLinked: true, helpOpenLinks: 15 }))).toMatchObject({
      status: 409,
      code: 'HELP_ALREADY_LINKED',
    });
    expect(code(() => assertLinkLimits({ ...ok, helpOpenLinks: 15 }))).toBe('HELP_UNIT_LIMIT_REACHED');
    expect(code(() => assertLinkLimits({ ...ok, unitOpenLinks: 10 }))).toBe('UNIT_HELP_LIMIT_REACHED');
  });
});

describe('5.4 gate entry and exit', () => {
  const now = new Date('2026-11-02T05:00:00.000Z');
  it('BR-20-28 event time and offline flag; BR-20-31 recorded late', () => {
    expect(eventTimeCheck(undefined, now)).toEqual({ at: now, isOfflineCapture: false });
    expect(eventTimeCheck(new Date(now.getTime() + 120_000), now).isOfflineCapture).toBe(false);
    expect(code(() => eventTimeCheck(new Date(now.getTime() + 121_000), now))).toBe('EVENT_TIME_INVALID');
    expect(eventTimeCheck(new Date(now.getTime() - 120_000), now).isOfflineCapture).toBe(false);
    expect(eventTimeCheck(new Date(now.getTime() - 121_000), now).isOfflineCapture).toBe(true);
    expect(eventTimeCheck(new Date(now.getTime() - 72 * 3_600_000), now).isOfflineCapture).toBe(true);
    expect(code(() => eventTimeCheck(new Date(now.getTime() - 72 * 3_600_000 - 1), now))).toBe(
      'EVENT_TIME_INVALID',
    );
    expect(recordedLate(new Date(now.getTime() - 3 * 3_600_000), now, true)).toBe(true);
    expect(recordedLate(new Date(now.getTime() - 20 * 60_000), now, true)).toBe(false);
    expect(recordedLate(new Date(now.getTime() - 3 * 3_600_000), now, false)).toBe(false);
  });
  it('T20-05 shift match: 06:00 and 14:00 shifts, IN 13:10 → 14:00 shift, 0 late', () => {
    const a = { id: 1, ...shiftInstants('2026-11-02', '06:00', '14:00', TZ) };
    const b = { id: 2, ...shiftInstants('2026-11-02', '14:00', '22:00', TZ) };
    const inAt = ist('2026-11-02', '13:10');
    const m = matchShift([a, b], inAt);
    expect(m?.id).toBe(2);
    expect(lateMinutesFor(m!.startAt, inAt, true)).toBe(0);
    // window edges: start − 120 min included, endAt excluded
    expect(matchShift([b], ist('2026-11-02', '12:00'))?.id).toBe(2);
    expect(matchShift([b], ist('2026-11-02', '11:59'))).toBeNull();
    expect(matchShift([b], ist('2026-11-02', '22:00'))).toBeNull();
    // tie → earlier start (13:00 is 60 min after a's 12:00 start… build a symmetric tie)
    const c = { id: 3, ...shiftInstants('2026-11-02', '12:00', '20:00', TZ) };
    const d = { id: 4, ...shiftInstants('2026-11-02', '14:00', '22:00', TZ) };
    expect(matchShift([d, c], ist('2026-11-02', '13:00'))?.id).toBe(3);
  });
  it('edge: night guard 22:00–06:00 checks in at 21:50 → matched, 0 late; 25 minutes late; later visits null', () => {
    const n = { id: 9, ...shiftInstants('2026-11-02', '22:00', '06:00', TZ) };
    const inAt = ist('2026-11-02', '21:50');
    expect(matchShift([n], inAt)?.id).toBe(9);
    expect(lateMinutesFor(n.startAt, inAt, true)).toBe(0);
    const g = shiftInstants('2026-10-29', '09:00', '18:00', TZ);
    const late = new Date('2026-10-29T03:55:10.000Z');
    expect(lateMinutesFor(g.startAt, late, true)).toBe(25);
    expect(lateMinutesFor(g.startAt, late, false)).toBeNull();
    expect(isLate(25, 10)).toBe(true);
    expect(isLate(10, 10)).toBe(false);
    expect(isLate(null, 10)).toBe(false);
    expect(workedMinutesOf(late, new Date('2026-10-29T12:31:40.000Z'))).toBe(516);
    expect(workedMinutesOf(late, null)).toBeNull();
  });
  it('BR-20-34 auto close (T20-19: 17 h vs 16)', () => {
    expect(autoCloseDue(new Date(now.getTime() - 17 * 3_600_000), now, 16)).toBe(true);
    expect(autoCloseDue(new Date(now.getTime() - 16 * 3_600_000), now, 16)).toBe(false);
  });
});

describe('5.5 help absence alert (BR-20-36, T20-34 timing)', () => {
  const base = {
    today: '2026-11-02',
    workDaysMask: 126,
    slot1From: '07:30',
    graceMinutes: 45,
    lastAbsenceAlertDate: null as string | null,
  };
  it('due from 08:15 for 3 hours, once a day, on work days only', () => {
    expect(absenceAlertDue({ ...base, nowMinutes: minutesOf('08:15') })).toBe(true);
    expect(absenceAlertDue({ ...base, nowMinutes: minutesOf('08:14') })).toBe(false);
    expect(absenceAlertDue({ ...base, nowMinutes: minutesOf('11:14') })).toBe(true);
    expect(absenceAlertDue({ ...base, nowMinutes: minutesOf('11:15') })).toBe(false);
    expect(
      absenceAlertDue({ ...base, nowMinutes: minutesOf('08:20'), lastAbsenceAlertDate: '2026-11-02' }),
    ).toBe(false);
    expect(
      absenceAlertDue({ ...base, nowMinutes: minutesOf('08:20'), lastAbsenceAlertDate: '2026-11-01' }),
    ).toBe(true);
    expect(absenceAlertDue({ ...base, today: '2026-11-01', nowMinutes: minutesOf('08:20') })).toBe(false); // Sunday off
  });
});

describe('5.6 roster, visits and leave', () => {
  it('BR-20-38 dates and durations', () => {
    const today = '2026-11-02';
    expect(err(() => assertShiftDate(addDaysYmd(today, -7), today))).toBeNull();
    expect(err(() => assertShiftDate(addDaysYmd(today, 92), today))).toBeNull();
    expect(code(() => assertShiftDate(addDaysYmd(today, -8), today))).toBe('SHIFT_DATE_OUT_OF_RANGE');
    expect(code(() => assertShiftDate(addDaysYmd(today, 93), today))).toBe('SHIFT_DATE_OUT_OF_RANGE');
    expect(code(() => assertShiftDuration(30))).toBe('SHIFT_TIME_INVALID'); // T20-42
    expect(code(() => assertShiftDuration(961))).toBe('SHIFT_TIME_INVALID');
    expect(err(() => assertShiftDuration(60))).toBeNull();
    expect(err(() => assertShiftDuration(960))).toBeNull();
  });
  it('T20-13 overlap 14:00–22:00 vs 20:00–04:00; back-to-back and cancelled do not overlap', () => {
    const a = { id: 1, status: 'PUBLISHED' as const, ...shiftInstants('2026-11-02', '14:00', '22:00', TZ) };
    const cand = shiftInstants('2026-11-02', '20:00', '04:00', TZ);
    expect(overlappingShifts(cand, [a])).toEqual([1]);
    expect(overlappingShifts(cand, [{ ...a, status: 'CANCELLED' }])).toEqual([]);
    expect(overlappingShifts(shiftInstants('2026-11-02', '22:00', '06:00', TZ), [a])).toEqual([]);
    expect(overlappingShifts(a, [a])).toEqual([]); // itself (PATCH)
    const e = shiftOverlapError([1, 2]);
    expect(e).toMatchObject({ status: 409, code: 'SHIFT_OVERLAP', errors: [{ shiftIds: [1, 2] }] });
  });
  it('BR-20-39 roster range', () => {
    expect(rosterRangeOk('2026-11-01', '2026-12-01')).toBe(true); // 31 days
    expect(rosterRangeOk('2026-11-01', '2026-12-02')).toBe(false);
    expect(rosterRangeOk('2026-11-02', '2026-11-01')).toBe(false);
  });
  it('T20-14 generate: 3 staff, Sunday off, one leave day → 17 created', () => {
    const staff = [1, 2, 3].map(id => ({
      id,
      defaultShiftName: null,
      defaultShiftStart: '07:00:00',
      defaultShiftEnd: '15:00:00',
      weeklyOffMask: 1,
    }));
    const dates = datesBetween('2026-11-02', '2026-11-08');
    const plan = generatePlan({
      staff,
      dates,
      leaveDates: new Map([[2, new Set(['2026-11-04'])]]),
      existing: new Set(),
      holidays: new Set(),
      skipHolidays: false,
    });
    expect(plan.create).toHaveLength(17);
    expect(plan.skipped).toEqual({ weeklyOff: 3, onLeave: 1, existing: 0, holiday: 0, noDefault: 0 });
    expect(plan.create[0]).toEqual({
      staffId: 1,
      dutyDate: '2026-11-02',
      shiftName: 'General',
      startTime: '07:00',
      endTime: '15:00',
    });
    const more = generatePlan({
      staff: [
        ...staff,
        { id: 4, defaultShiftName: 'X', defaultShiftStart: null, defaultShiftEnd: null, weeklyOffMask: 0 },
      ],
      dates,
      leaveDates: new Map(),
      existing: new Set([existingKey(1, '2026-11-02')]),
      holidays: new Set(['2026-11-03']),
      skipHolidays: true,
    });
    expect(more.skipped).toEqual({ weeklyOff: 3, onLeave: 0, existing: 1, holiday: 3, noDefault: 7 });
    expect(more.create).toHaveLength(14);
  });
  it('BR-20-40 manual visit times and overlap', () => {
    const now = new Date('2026-11-02T10:00:00.000Z');
    const h = (n: number) => new Date(now.getTime() - n * 3_600_000);
    expect(err(() => assertVisitTimes(h(9), h(1), now))).toBeNull();
    expect(err(() => assertVisitTimes(h(9), null, now))).toBeNull();
    expect(code(() => assertVisitTimes(h(1), h(2), now))).toBe('VISIT_TIME_INVALID');
    expect(code(() => assertVisitTimes(h(2), new Date(now.getTime() + 60_000), now))).toBe(
      'VISIT_TIME_INVALID',
    );
    expect(code(() => assertVisitTimes(h(30), h(5), now))).toBe('VISIT_TIME_INVALID'); // > 24 h
    expect(code(() => assertVisitTimes(h(63 * 24), h(63 * 24 - 1), now))).toBe('VISIT_TIME_INVALID');
    expect(visitsOverlap({ inAt: h(5), outAt: h(3) }, { inAt: h(4), outAt: h(2) }, now)).toBe(true);
    expect(visitsOverlap({ inAt: h(5), outAt: h(3) }, { inAt: h(3), outAt: h(2) }, now)).toBe(false);
    expect(visitsOverlap({ inAt: h(5), outAt: null }, { inAt: h(1), outAt: h(0.5) }, now)).toBe(true);
  });
  it('BR-20-41 staff leave (T20-42 61 days)', () => {
    const today = '2026-11-02';
    expect(leaveDaysOf('2026-11-05', '2026-11-06', false)).toBe('2.0');
    expect(leaveDaysOf('2026-11-05', '2026-11-05', true)).toBe('0.5');
    const ok = {
      fromDate: '2026-11-05',
      toDate: '2026-11-06',
      isHalfDay: false,
      today,
      via: 'WORK_APP' as const,
    };
    expect(err(() => assertStaffLeave(ok))).toBeNull();
    expect(code(() => assertStaffLeave({ ...ok, toDate: addDaysYmd('2026-11-05', 60) }))).toBe(
      'LEAVE_RANGE_INVALID',
    );
    expect(err(() => assertStaffLeave({ ...ok, toDate: addDaysYmd('2026-11-05', 59) }))).toBeNull();
    expect(code(() => assertStaffLeave({ ...ok, isHalfDay: true }))).toBe('LEAVE_RANGE_INVALID');
    expect(code(() => assertStaffLeave({ ...ok, fromDate: '2026-11-01' }))).toBe('LEAVE_RANGE_INVALID');
    expect(err(() => assertStaffLeave({ ...ok, fromDate: '2026-10-02', via: 'ADMIN' }))).toBeNull();
    expect(code(() => assertStaffLeave({ ...ok, fromDate: '2026-10-01', via: 'ADMIN' }))).toBe(
      'LEAVE_RANGE_INVALID',
    );
    expect(code(() => assertStaffLeave({ ...ok, fromDate: '2026-11-07' }))).toBe('LEAVE_RANGE_INVALID');
  });
  it('BR-20-37 help absence', () => {
    const today = '2026-11-02';
    expect(err(() => assertHelpAbsence({ fromDate: today, toDate: today, today }))).toBeNull();
    expect(code(() => assertHelpAbsence({ fromDate: '2026-11-01', toDate: today, today }))).toBe(
      'LEAVE_RANGE_INVALID',
    );
    expect(code(() => assertHelpAbsence({ fromDate: today, toDate: addDaysYmd(today, 30), today }))).toBe(
      'LEAVE_RANGE_INVALID',
    );
    expect(
      code(() =>
        assertHelpAbsence({ fromDate: addDaysYmd(today, 85), toDate: addDaysYmd(today, 91), today }),
      ),
    ).toBe('LEAVE_RANGE_INVALID');
  });
});

describe('5.7 summary (BR-20-44, T20-06)', () => {
  it('26 scheduled = 23 present (2 late) + 1 absent + 1 leave + 1 upcoming; 11,135 worked, 95 extra', () => {
    const shifts: SummaryShift[] = [];
    const visits: SummaryVisit[] = [];
    for (let i = 1; i <= 26; i++) {
      const dutyDate = `2026-10-${String(i).padStart(2, '0')}`;
      const { startAt, endAt } = shiftInstants(dutyDate, '09:00', '17:00', TZ);
      shifts.push({ id: i, status: i === 25 ? 'ON_LEAVE' : 'PUBLISHED', dutyDate, startAt, endAt });
      if (i <= 23) {
        const late = i === 3 || i === 7 ? 25 : 0;
        const inAt = new Date(startAt.getTime() + late * 60_000);
        const worked = i === 10 ? 480 + 95 : 480;
        visits.push({
          staffShiftId: i,
          workDate: dutyDate,
          inAt,
          outAt: new Date(inAt.getTime() + worked * 60_000),
          lateMinutes: late,
          missingExit: false,
          voided: false,
        });
      }
    }
    // a void visit and a draft shift never count
    shifts.push({
      id: 99,
      status: 'DRAFT',
      dutyDate: '2026-10-27',
      ...shiftInstants('2026-10-27', '09:00', '17:00', TZ),
    });
    visits.push({
      staffShiftId: 24,
      workDate: '2026-10-24',
      inAt: shifts[23]!.startAt,
      outAt: shifts[23]!.endAt,
      lateMinutes: 0,
      missingExit: false,
      voided: true,
    });
    const now = ist('2026-10-26', '10:30');
    const c = summarise({
      month: '2026-10',
      shifts,
      visits,
      leaves: [
        { leaveFrom: '2026-10-25', leaveTo: '2026-10-25', isHalfDay: false, leaveStatus: 'APPROVED' },
        { leaveFrom: '2026-10-20', leaveTo: '2026-10-21', isHalfDay: false, leaveStatus: 'REJECTED' },
      ],
      now,
      lateGraceMinutes: 10,
    });
    expect(c).toEqual({
      scheduledShifts: 26,
      presentShifts: 23,
      lateShifts: 2,
      absentShifts: 1,
      onLeaveShifts: 1,
      upcomingShifts: 1,
      leaveDays: '1.0',
      workedMinutes: 11_135,
      extraMinutes: 95,
      missingExits: 0,
      unscheduledVisits: 0,
    });
    expect(c.presentShifts + c.absentShifts + c.onLeaveShifts + c.upcomingShifts).toBe(c.scheduledShifts);
  });
  it('leave days clipped to the month, half days; unscheduled and missing exits', () => {
    const c = summarise({
      month: '2026-10',
      shifts: [],
      visits: [
        {
          staffShiftId: null,
          workDate: '2026-10-05',
          inAt: ist('2026-10-05', '09:00'),
          outAt: ist('2026-10-05', '09:00'),
          lateMinutes: null,
          missingExit: true,
          voided: false,
        },
      ],
      leaves: [
        { leaveFrom: '2026-09-29', leaveTo: '2026-10-02', isHalfDay: false, leaveStatus: 'APPROVED' },
        { leaveFrom: '2026-10-10', leaveTo: '2026-10-10', isHalfDay: true, leaveStatus: 'APPROVED' },
      ],
      now: ist('2026-10-31', '12:00'),
      lateGraceMinutes: 10,
    });
    expect(c.leaveDays).toBe('2.5');
    expect(c.unscheduledVisits).toBe(1);
    expect(c.missingExits).toBe(1);
  });
  it('8.16 shift attendance', () => {
    const now = new Date('2026-11-02T10:00:00.000Z');
    const past = { status: 'PUBLISHED' as const, endAt: new Date(now.getTime() - 1) };
    expect(shiftAttendance({ ...past, status: 'DRAFT' }, [], now, 10)).toBeNull();
    expect(shiftAttendance({ ...past, status: 'CANCELLED' }, [], now, 10)).toBeNull();
    expect(shiftAttendance({ ...past, status: 'ON_LEAVE' }, [], now, 10)).toBe('ON_LEAVE');
    expect(shiftAttendance(past, [], now, 10)).toBe('ABSENT');
    expect(shiftAttendance({ ...past, endAt: new Date(now.getTime() + 1) }, [], now, 10)).toBe('UPCOMING');
    expect(shiftAttendance(past, [{ inAt: now, lateMinutes: 5 }], now, 10)).toBe('PRESENT');
    expect(shiftAttendance(past, [{ inAt: now, lateMinutes: 25 }], now, 10)).toBe('LATE');
    expect(shiftAttendance(past, [{ inAt: now, lateMinutes: 25, voided: true }], now, 10)).toBe('ABSENT');
  });
});

describe('5.7 verifications', () => {
  const today = '2026-11-02';
  it('8.15 field rules (400)', () => {
    const f = (o: Parameters<typeof verificationFieldErrors>[0]) =>
      verificationFieldErrors(o).map(e => e.field);
    expect(f({ verificationType: 'POLICE', submittedOn: today, today })).toEqual([]);
    expect(f({ verificationType: 'ID_PROOF', submittedOn: today, today })).toEqual(['idDocumentType']);
    expect(f({ verificationType: 'POLICE', idDocumentType: 'PAN', submittedOn: today, today })).toEqual([
      'idDocumentType',
    ]);
    expect(
      f({
        verificationType: 'ID_PROOF',
        idDocumentType: 'AADHAAR',
        idLast4: 'AB12',
        submittedOn: today,
        today,
      }),
    ).toEqual(['idLast4']);
    expect(
      f({ verificationType: 'ID_PROOF', idDocumentType: 'PAN', idLast4: 'AB12', submittedOn: today, today }),
    ).toEqual([]);
    expect(f({ verificationType: 'OTHER', submittedOn: today, today })).toEqual(['title']);
    expect(
      f({
        verificationType: 'ID_PROOF',
        idDocumentType: 'PAN',
        policeStation: 'X',
        submittedOn: today,
        today,
      }),
    ).toEqual(['policeStation']);
    expect(f({ verificationType: 'POLICE', submittedOn: '2026-11-03', today })).toEqual(['submittedOn']);
    expect(f({ verificationType: 'POLICE', submittedOn: '2021-11-01', today })).toEqual(['submittedOn']);
  });
  it('T20-38 VERIFIED needs a document and valid dates; POLICE expiry defaults to + 24 months', () => {
    const v = {
      verificationType: 'POLICE' as const,
      submittedOn: '2026-09-02',
      verifiedOn: '2026-10-10',
      expiresOn: null,
      documentFileId: 9902,
      today,
      policeValidityMonths: 24,
    };
    expect(assertVerified(v)).toBe('2028-10-10');
    expect(code(() => assertVerified({ ...v, documentFileId: null }))).toBe('DOCUMENT_REQUIRED');
    expect(code(() => assertVerified({ ...v, expiresOn: '2026-10-09' }))).toBe('VERIFICATION_DATES_INVALID');
    expect(code(() => assertVerified({ ...v, expiresOn: '2026-10-10' }))).toBe('VERIFICATION_DATES_INVALID');
    expect(code(() => assertVerified({ ...v, verifiedOn: '2026-11-03' }))).toBe('VERIFICATION_DATES_INVALID');
    expect(code(() => assertVerified({ ...v, verifiedOn: '2026-09-01' }))).toBe('VERIFICATION_DATES_INVALID');
    expect(code(() => assertVerified({ ...v, verifiedOn: null }))).toBe('VERIFICATION_DATES_INVALID');
    expect(assertVerified({ ...v, verificationType: 'MEDICAL_FITNESS' })).toBeNull();
    expect(assertVerified({ ...v, expiresOn: '2027-01-01' })).toBe('2027-01-01');
    expect(mirrorStatus(null)).toBe('NOT_SUBMITTED');
    expect(mirrorStatus({ status: 'VERIFIED' })).toBe('VERIFIED');
  });
  it('T20-39 reminders at 30, 7, 0 days once each; expired after the date', () => {
    const days = [30, 7, 0];
    expect(reminderDue('2026-12-02', today, days, null)).toBe(30);
    expect(reminderDue('2026-12-02', today, days, 30)).toBeNull();
    expect(reminderDue('2026-11-09', today, days, 30)).toBe(7);
    expect(reminderDue('2026-11-02', today, days, 7)).toBe(0);
    expect(reminderDue('2026-11-02', today, days, 0)).toBeNull();
    expect(reminderDue('2026-11-10', today, days, null)).toBeNull();
    expect(verificationExpired('2026-11-01', today)).toBe(true);
    expect(verificationExpired('2026-11-02', today)).toBe(false);
    expect(verificationExpired(null, today)).toBe(false);
    expect(blocksResidentUpload({ status: 'VERIFIED', expiresOn: '2027-01-01' }, today)).toBe(true);
    expect(blocksResidentUpload({ status: 'VERIFIED', expiresOn: '2026-11-01' }, today)).toBe(false);
    expect(blocksResidentUpload({ status: 'SUBMITTED', expiresOn: null }, today)).toBe(false);
    expect(blocksResidentUpload(null, today)).toBe(false);
  });
});

describe('5.7 reviews and rating', () => {
  it('T20-07 review text', () => {
    expect(reviewTextOk('Very good cook')).toBe(true);
    expect(reviewTextOk('call 98200 11221')).toBe(false);
    expect(reviewTextOk('see www.x.in')).toBe(false);
    expect(reviewTextOk('98-200-11-221')).toBe(false);
    expect(reviewTextOk('mail me at a.b@c.in')).toBe(false);
    expect(reviewTextOk('http://x.in')).toBe(false);
    expect(reviewTextOk('code 123456 only')).toBe(true);
    expect(reviewTextOk('2 kids 3 dogs 4 cats 5 fish')).toBe(true);
    expect(reviewTextOk('x'.repeat(501))).toBe(false);
    expect(reviewTextOk(null)).toBe(true);
  });
  it('BR-20-51 eligibility and moderation', () => {
    const today = '2026-11-02';
    const b = {
      linkStatus: 'ACTIVE' as const,
      startDate: '2026-10-03',
      endDate: null,
      today,
      reviewMinDays: 30,
    };
    expect(reviewEligible(b)).toBe(true);
    expect(reviewEligible({ ...b, startDate: '2026-10-04' })).toBe(false);
    expect(reviewEligible({ ...b, linkStatus: 'ENDED', endDate: '2026-08-04' })).toBe(true);
    expect(reviewEligible({ ...b, linkStatus: 'ENDED', endDate: '2026-08-03' })).toBe(false);
    expect(reviewEligible({ ...b, linkStatus: 'PENDING_APPROVAL' })).toBe(false);
    expect(reviewStatusFor('NONE', 'text')).toBe('PUBLISHED');
    expect(reviewStatusFor('TEXT_ONLY', null)).toBe('PUBLISHED');
    expect(reviewStatusFor('TEXT_ONLY', '  ')).toBe('PUBLISHED');
    expect(reviewStatusFor('TEXT_ONLY', 'Good')).toBe('PENDING');
    expect(reviewStatusFor('ALL', null)).toBe('PENDING');
  });
  it('BR-20-52 aggregate half-up and text', () => {
    expect(ratingAggregate([4, 4, 5])).toEqual({ ratingAvgX100: 433, ratingCount: 3 });
    expect(ratingAggregate([4, 5, 5])).toEqual({ ratingAvgX100: 467, ratingCount: 3 });
    expect(ratingAggregate([1, 2])).toEqual({ ratingAvgX100: 150, ratingCount: 2 });
    expect(ratingAggregate([1, 1, 1, 1, 1, 1, 1, 2])).toEqual({ ratingAvgX100: 113, ratingCount: 8 }); // 112.5 → 113
    expect(ratingAggregate([])).toEqual({ ratingAvgX100: null, ratingCount: 0 });
    expect(ratingAvgText(433)).toBe('4.33');
    expect(ratingAvgText(500)).toBe('5.00');
    expect(ratingAvgText(105)).toBe('1.05');
    expect(ratingAvgText(null)).toBeNull();
  });
});

describe('resident views', () => {
  it('BR-20-56 visit range', () => {
    const today = '2026-11-02';
    const b = { fromDate: '2026-10-03', toDate: today, today, endDate: null };
    expect(visitRangeOk(b)).toBe(true);
    expect(visitRangeOk({ ...b, fromDate: '2026-10-02' })).toBe(false); // 32 days
    expect(visitRangeOk({ ...b, fromDate: '2026-08-03', toDate: '2026-08-10' })).toBe(false); // > 90 back
    expect(visitRangeOk({ ...b, fromDate: '2026-08-04', toDate: '2026-08-10' })).toBe(true);
    expect(visitRangeOk({ ...b, toDate: '2026-11-03' })).toBe(false);
    expect(visitRangeOk({ ...b, endDate: '2026-10-20' })).toBe(false);
    expect(visitRangeOk({ ...b, toDate: '2026-10-20', endDate: '2026-10-20' })).toBe(true);
    expect(visitRangeOk({ ...b, fromDate: today, toDate: '2026-11-01' })).toBe(false);
  });
  it('8.19 today state and 8.20 display name', () => {
    const s = { workDay: true, onAbsence: false, open: false, visitedToday: false };
    expect(todayStateOf(s)).toBe('NOT_YET');
    expect(todayStateOf({ ...s, open: true, visitedToday: true })).toBe('INSIDE');
    expect(todayStateOf({ ...s, visitedToday: true })).toBe('LEFT');
    expect(todayStateOf({ ...s, onAbsence: true })).toBe('ON_LEAVE');
    expect(todayStateOf({ ...s, workDay: false })).toBe('OFF_TODAY');
    expect(displayNameOf('Sunita Pawar')).toBe('Sunita P.');
    expect(displayNameOf('Sunita Rao Pawar')).toBe('Sunita P.');
    expect(displayNameOf('Sunita')).toBe('Sunita');
  });
});
