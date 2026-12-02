import { describe, expect, it } from 'vitest';
import {
  admitPlan,
  afterAdmit,
  afterPinFailure,
  assertDueBack,
  assertHistoryRange,
  assertPassWindow,
  assertPlanWindows,
  assertShiftTimes,
  autoExitDue,
  collectDecision,
  daysToMask,
  deliveryReminderDue,
  deviceTime,
  haversineMeters,
  localToUtc,
  maskToDays,
  missingChecklistKeys,
  overstayDue,
  passValidNow,
  pickRosteredShift,
  pinLocked,
  plannedRounds,
  residentDecisionCheck,
  roundAfterScan,
  roundCloseOutcome,
  scanValidity,
  shiftWatch,
  sosEscalation,
  sosUnitFor,
} from '../../../src/modules/gate/gate.rules';
import type { PassFacts } from '../../../src/modules/gate/gate.types';

const code = (fn: () => unknown): string | undefined => {
  try {
    fn();
    return undefined;
  } catch (e) {
    return (e as { code?: string }).code;
  }
};
const T = (s: string) => new Date(s);
const MIN = 60_000;

describe('BR-17-17 admit modes', () => {
  const base = { destination: 'UNIT' as const, approvalMode: 'RESIDENT_APPROVAL' as const, offline: false };
  it('request approval, discretion, phone (T17-05)', () => {
    expect(admitPlan({ ...base, admitMode: 'REQUEST_APPROVAL' }).status).toBe('WAITING');
    expect(code(() => admitPlan({ ...base, admitMode: 'GUARD_DISCRETION' }))).toBe(
      'GUARD_DISCRETION_NOT_ALLOWED',
    );
    expect(
      admitPlan({ ...base, admitMode: 'GUARD_DISCRETION', approvalMode: 'GUARD_DISCRETION' }).decisionSource,
    ).toBe('GUARD_DISCRETION');
    expect(admitPlan({ ...base, admitMode: 'GUARD_DISCRETION', destination: 'SOCIETY_OFFICE' }).status).toBe(
      'INSIDE',
    );
    expect(admitPlan({ ...base, admitMode: 'PHONE_APPROVED', decidedByName: 'Riya' }).decisionSource).toBe(
      'PHONE_CALL',
    );
    expect(code(() => admitPlan({ ...base, admitMode: 'PHONE_APPROVED' }))).toBe('BUSINESS_RULE_FAILED');
    expect(
      code(() => admitPlan({ ...base, admitMode: 'REQUEST_APPROVAL', destination: 'SOCIETY_OFFICE' })),
    ).toBe('BUSINESS_RULE_FAILED');
    expect(code(() => admitPlan({ ...base, admitMode: 'REQUEST_APPROVAL', offline: true }))).toBe(
      'OFFLINE_APPROVAL_NOT_POSSIBLE',
    );
  });
});

describe('BR-17-19 to 27 entries', () => {
  const now = T('2026-11-01T10:00:00Z');
  it('decision: ok, timeout, already decided with the name', () => {
    expect(
      residentDecisionCheck(
        { status: 'WAITING', approvalExpiresAt: T('2026-11-01T10:01:00Z'), decidedByName: null },
        now,
      ),
    ).toBe('ok');
    expect(
      residentDecisionCheck({ status: 'WAITING', approvalExpiresAt: now, decidedByName: null }, now),
    ).toBe('timeout');
    let err: { code?: string; errors?: { decidedByName?: string }[] } = {};
    try {
      residentDecisionCheck({ status: 'APPROVED', approvalExpiresAt: null, decidedByName: 'Riya Shah' }, now);
    } catch (e) {
      err = e as typeof err;
    }
    expect(err.code).toBe('VISITOR_ALREADY_DECIDED');
    expect(err.errors?.[0]?.decidedByName).toBe('Riya Shah');
  });
  it('overstay and auto exit', () => {
    const om = { GUEST: 720, DELIVERY: 20, CAB: 15, SERVICE: 480, OTHER: 240 };
    const e = {
      checkedInAt: T('2026-11-01T09:30:00Z'),
      expectedMinutes: null,
      isOvernight: false,
      overstayAlertedAt: null,
      visitorType: 'DELIVERY' as const,
    };
    expect(overstayDue(e, om, now)).toBe(true);
    expect(overstayDue({ ...e, isOvernight: true }, om, now)).toBe(false);
    expect(overstayDue({ ...e, expectedMinutes: 60 }, om, now)).toBe(false);
    expect(autoExitDue({ checkedInAt: T('2026-10-31T09:00:00Z'), isOvernight: false }, 24, now)).toBe(true);
    expect(autoExitDue({ checkedInAt: T('2026-10-31T09:00:00Z'), isOvernight: true }, 24, now)).toBe(false);
  });
  it('history ranges (BR-17-27)', () => {
    expect(code(() => assertHistoryRange('GUARD', T('2026-10-20T00:00:00Z'), null, now))).toBe(
      'BUSINESS_RULE_FAILED',
    );
    expect(code(() => assertHistoryRange('ADMIN', T('2026-01-01T00:00:00Z'), now, now))).toBe(
      'BUSINESS_RULE_FAILED',
    );
    expect(code(() => assertHistoryRange('ADMIN', T('2026-09-01T00:00:00Z'), now, now))).toBeUndefined();
  });
  it('device time (8.2, BR-17-58)', () => {
    expect(deviceTime(null, now)).toEqual({ at: now, offlineCaptured: false, clockSkew: false });
    expect(deviceTime(T('2026-11-01T09:50:00Z'), now).offlineCaptured).toBe(true);
    expect(deviceTime(T('2026-11-01T10:20:00Z'), now)).toEqual({
      at: now,
      offlineCaptured: false,
      clockSkew: true,
    });
    expect(code(() => deviceTime(T('2026-10-28T09:00:00Z'), now))).toBe('OFFLINE_EVENT_TOO_OLD');
  });
});

describe('BR-17-28 to 32 passes', () => {
  const now = T('2026-11-02T12:20:00Z'); // 17:50 IST
  const one: PassFacts = {
    status: 'ACTIVE',
    passType: 'ONE_TIME',
    validFrom: T('2026-11-02T12:30:00Z'),
    validUntil: T('2026-11-02T17:30:00Z'),
    maxEntries: 1,
    entriesUsed: 0,
    startDate: null,
    endDate: null,
    daysOfWeek: null,
    windowStart: null,
    windowEnd: null,
    lastUsedDate: null,
    lastUsedAt: null,
  };
  it('one-time with 15 minutes grace (T17-09, US-17-03)', () => {
    expect(passValidNow(one, now, 15)).toEqual({ ok: true });
    expect(passValidNow(one, new Date(one.validFrom!.getTime() - 16 * MIN), 15)).toMatchObject({
      ok: false,
      code: 'PASS_NOT_VALID_NOW',
    });
    expect(passValidNow(one, new Date(one.validFrom!.getTime() - 15 * MIN), 15).ok).toBe(true);
    expect(passValidNow({ ...one, entriesUsed: 1 }, now, 15)).toMatchObject({ code: 'PASS_USED' });
    expect(passValidNow({ ...one, status: 'CANCELLED' }, now, 15)).toMatchObject({ code: 'PASS_CANCELLED' });
    expect(passValidNow(one, T('2026-11-02T18:00:00Z'), 15)).toMatchObject({ code: 'PASS_EXPIRED' });
    expect(afterAdmit(one, now)).toMatchObject({ entriesUsed: 1, usedUp: true, lastUsedDate: '2026-11-02' });
  });
  it('recurring Mon/Wed/Fri 17:00–19:00 (T17-10, US-17-04)', () => {
    const rec: PassFacts = {
      ...one,
      passType: 'RECURRING',
      validFrom: null,
      validUntil: null,
      maxEntries: null,
      startDate: '2026-11-01',
      endDate: '2027-03-31',
      daysOfWeek: daysToMask(['MON', 'WED', 'FRI']),
      windowStart: '17:00:00',
      windowEnd: '19:00:00',
    };
    const wed1650 = localToUtc('2026-11-04', '16:50');
    expect(passValidNow(rec, wed1650, 15)).toEqual({ ok: true });
    const thu = passValidNow(rec, localToUtc('2026-11-05', '17:30'), 15);
    expect(thu).toMatchObject({ ok: false, code: 'PASS_NOT_VALID_NOW' });
    expect((thu as { nextWindow: { from: Date } }).nextWindow.from).toEqual(
      localToUtc('2026-11-06', '16:45'),
    );
    expect(passValidNow({ ...rec, lastUsedDate: '2026-11-04' }, wed1650, 15)).toMatchObject({
      code: 'PASS_USED',
    });
    expect(maskToDays(21)).toEqual(['MON', 'WED', 'FRI']);
  });
  it('windows (BR-17-28)', () => {
    const now2 = T('2026-11-01T10:00:00Z');
    expect(
      code(() =>
        assertPassWindow(
          {
            passType: 'ONE_TIME',
            validFrom: T('2026-11-01T09:00:00Z'),
            validUntil: T('2026-11-01T12:00:00Z'),
            maxEntries: 1,
          },
          now2,
          7,
        ),
      ),
    ).toBe('PASS_WINDOW_INVALID');
    expect(
      code(() =>
        assertPassWindow(
          { passType: 'ONE_TIME', validFrom: now2, validUntil: T('2026-11-10T10:00:00Z'), maxEntries: 1 },
          now2,
          7,
        ),
      ),
    ).toBe('PASS_WINDOW_INVALID');
    expect(
      code(() =>
        assertPassWindow(
          { passType: 'ONE_TIME', validFrom: now2, validUntil: T('2026-11-02T10:00:00Z'), maxEntries: 21 },
          now2,
          7,
        ),
      ),
    ).toBe('PASS_WINDOW_INVALID');
    expect(
      code(() =>
        assertPassWindow(
          {
            passType: 'RECURRING',
            startDate: '2026-11-01',
            endDate: '2027-11-03',
            daysOfWeek: 1,
            windowStart: '10:00',
            windowEnd: '11:00',
          },
          now2,
          7,
        ),
      ),
    ).toBe('PASS_WINDOW_INVALID');
    expect(
      code(() =>
        assertPassWindow(
          {
            passType: 'RECURRING',
            startDate: '2026-11-01',
            endDate: '2027-03-01',
            daysOfWeek: 1,
            windowStart: '10:00',
            windowEnd: '11:00',
          },
          now2,
          7,
        ),
      ),
    ).toBeUndefined();
  });
});

describe('BR-17-35, 36 deliveries', () => {
  const now = T('2026-11-01T10:00:00Z');
  it('collect decisions (T17-13)', () => {
    const d = { codeAttempts: 0, handoverAllowedUntil: null };
    expect(collectDecision(d, 'CODE', true, now)).toEqual({ ok: true });
    expect(collectDecision(d, 'CODE', false, now)).toMatchObject({
      code: 'DELIVERY_CODE_INVALID',
      attemptsLeft: 4,
    });
    expect(collectDecision({ ...d, codeAttempts: 4 }, 'CODE', false, now)).toMatchObject({
      code: 'DELIVERY_CODE_LOCKED',
    });
    expect(collectDecision({ ...d, codeAttempts: 5 }, 'CODE', true, now)).toMatchObject({
      code: 'DELIVERY_CODE_LOCKED',
    });
    expect(collectDecision(d, 'OVERRIDE', false, now)).toEqual({ ok: true });
    expect(collectDecision(d, 'RESIDENT_CONFIRMED', false, now)).toMatchObject({
      code: 'HANDOVER_NOT_ALLOWED',
    });
    const allowed = { codeAttempts: 5, handoverAllowedUntil: T('2026-11-01T11:00:00Z') };
    expect(collectDecision(allowed, 'RESIDENT_CONFIRMED', false, now)).toEqual({ ok: true });
    expect(collectDecision(allowed, 'OVERRIDE', false, now)).toMatchObject({ code: 'HANDOVER_NOT_ALLOWED' });
  });
  it('reminders and ageing', () => {
    const base = {
      receivedAt: T('2026-10-31T09:00:00Z'),
      isPerishable: false,
      remindersSent: 0,
      lastReminderAt: null,
      agedAlertedAt: null,
    };
    expect(deliveryReminderDue(base, 24, 7, now)).toEqual({ remind: true, aged: false });
    expect(
      deliveryReminderDue({ ...base, receivedAt: T('2026-11-01T05:00:00Z'), isPerishable: true }, 24, 7, now)
        .remind,
    ).toBe(true);
    expect(
      deliveryReminderDue({ ...base, remindersSent: 3, receivedAt: T('2026-10-20T00:00:00Z') }, 24, 7, now),
    ).toEqual({ remind: false, aged: true });
  });
});

describe('devices, shifts (BR-17-7, 9 to 12)', () => {
  const now = T('2026-11-01T10:00:00Z');
  it('PIN lock after 5 failures (T17-17)', () => {
    let pin = { userId: 1, pinHash: 'h', setAt: '', failedCount: 0, lockedUntil: null as string | null };
    for (let i = 0; i < 4; i++) pin = afterPinFailure(pin, now).pin;
    const fifth = afterPinFailure(pin, now);
    expect(fifth.lockedNow).toBe(true);
    expect(pinLocked(fifth.pin, now)).toBe(true);
    expect(pinLocked(fifth.pin, T('2026-11-01T10:16:00Z'))).toBe(false);
  });
  it('roster pick, times, checklist, watch', () => {
    const s = (h: number) => ({
      id: h,
      status: 'SCHEDULED',
      plannedStart: new Date(now.getTime() + h * 3_600_000),
    });
    expect(pickRosteredShift([s(-3), s(0.75), s(-0.5)], now)?.id).toBe(-0.5);
    expect(pickRosteredShift([s(2)], now)).toBeNull();
    expect(code(() => assertShiftTimes(now, T('2026-11-01T10:30:00Z'), now))).toBe('SHIFT_TIMES_INVALID');
    expect(code(() => assertShiftTimes(now, T('2026-11-02T03:00:00Z'), now))).toBe('SHIFT_TIMES_INVALID');
    expect(code(() => assertShiftTimes(now, T('2026-11-01T22:00:00Z'), now))).toBeUndefined();
    expect(missingChecklistKeys({ gateKeys: true, cctvWorking: false })).toEqual([
      'keyRegisterChecked',
      'torchCharged',
      'barrierWorking',
      'tabletOnCharger',
    ]);
    expect(
      shiftWatch({ status: 'ON_DUTY', startedAt: T('2026-10-31T19:00:00Z'), plannedStart: null }, now),
    ).toBe('TIMEOUT');
    expect(
      shiftWatch({ status: 'SCHEDULED', startedAt: null, plannedStart: T('2026-11-01T08:59:00Z') }, now),
    ).toBe('MISSED');
    expect(
      shiftWatch({ status: 'SCHEDULED', startedAt: null, plannedStart: T('2026-11-01T09:30:00Z') }, now),
    ).toBeNull();
  });
});

describe('patrol (BR-17-47 to 49)', () => {
  const start = T('2026-11-01T20:30:00Z');
  const base = {
    method: 'QR' as const,
    scannedAt: T('2026-11-01T20:40:00Z'),
    receivedAt: T('2026-11-01T20:40:00Z'),
    online: true,
    scheduledStart: start,
    windowEnd: T('2026-11-01T21:15:00Z'),
    checkpoint: { latitude: 18.5, longitude: 73.8, radiusMeters: 50 },
    location: null,
  };
  it('distance, accuracy, window, skew (T17-22)', () => {
    expect(Math.round(haversineMeters(18.5, 73.8, 18.501, 73.8))).toBe(111);
    expect(scanValidity(base)).toMatchObject({ isValid: true, invalidReason: null });
    expect(
      scanValidity({ ...base, location: { latitude: 18.50108, longitude: 73.8, accuracyMeters: 10 } }),
    ).toMatchObject({ isValid: false, invalidReason: 'TOO_FAR' });
    expect(
      scanValidity({ ...base, location: { latitude: 18.5, longitude: 73.8, accuracyMeters: 200 } }),
    ).toMatchObject({ invalidReason: 'LOW_ACCURACY' });
    expect(
      scanValidity({ ...base, scannedAt: T('2026-11-01T21:20:00Z'), receivedAt: T('2026-11-01T21:20:00Z') }),
    ).toMatchObject({ invalidReason: 'OUT_OF_WINDOW' });
    expect(
      scanValidity({ ...base, scannedAt: T('2026-11-01T20:40:00Z'), receivedAt: T('2026-11-01T21:30:00Z') }),
    ).toMatchObject({ invalidReason: 'CLOCK_SKEW' });
  });
  it('round counters and close (T17-21)', () => {
    expect(
      roundAfterScan({ status: 'SCHEDULED', expectedCount: 2, scannedCount: 0, validScanCount: 0 }, true),
    ).toEqual({ status: 'IN_PROGRESS', scannedCount: 1, validScanCount: 1 });
    expect(
      roundAfterScan({ status: 'IN_PROGRESS', expectedCount: 2, scannedCount: 1, validScanCount: 1 }, true)
        .status,
    ).toBe('COMPLETED');
    expect(roundCloseOutcome([1, 2, 3, 4, 5, 6, 7, 8], [1, 2, 3, 4, 5, 6])).toEqual({
      status: 'PARTIAL',
      missedCheckpointIds: [7, 8],
    });
    expect(roundCloseOutcome([1, 2], [])).toEqual({ status: 'MISSED', missedCheckpointIds: [1, 2] });
  });
  it('plans: windows and the next 24 hours', () => {
    const plan = {
      key: 'night',
      name: 'Night round',
      startTimes: ['22:00', '00:00', '02:00', '04:00'],
      windowMinutes: 45,
      checkpointIds: [1, 2],
    };
    expect(code(() => assertPlanWindows([plan]))).toBeUndefined();
    expect(code(() => assertPlanWindows([{ ...plan, windowMinutes: 120 }]))).toBe('PATROL_WINDOW_OVERLAP');
    const rounds = plannedRounds([plan], T('2026-11-01T10:00:00Z'));
    expect(rounds).toHaveLength(4);
    expect(rounds[0]!.scheduledStart).toEqual(localToUtc('2026-11-01', '22:00'));
    expect(plannedRounds([{ ...plan, active: false }], T('2026-11-01T10:00:00Z'))).toEqual([]);
  });
});

describe('SOS and keys', () => {
  it('unit choice (BR-17-39) and escalation (BR-17-42)', () => {
    expect(sosUnitFor([5], null)).toBe(5);
    expect(code(() => sosUnitFor([5, 6], null))).toBe('SOS_UNIT_REQUIRED');
    expect(code(() => sosUnitFor([5], 9))).toBe('UNIT_NOT_FOUND');
    expect(sosEscalation({ status: 'RAISED', escalationLevel: 0 })).toEqual({
      escalate: true,
      nextLevel: 1,
      scheduleNext: true,
    });
    expect(sosEscalation({ status: 'RAISED', escalationLevel: 4 })).toEqual({
      escalate: true,
      nextLevel: 5,
      scheduleNext: false,
    });
    expect(sosEscalation({ status: 'ACKNOWLEDGED', escalationLevel: 1 }).escalate).toBe(false);
  });
  it('key due back (BR-17-56)', () => {
    const now = T('2026-11-01T10:00:00Z');
    expect(code(() => assertDueBack(T('2026-11-01T10:10:00Z'), now))).toBe('DUE_BACK_INVALID');
    expect(code(() => assertDueBack(T('2026-11-01T12:00:00Z'), now))).toBeUndefined();
  });
});
