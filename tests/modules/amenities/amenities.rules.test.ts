import { describe, expect, it } from 'vitest';
import { ENT } from '../../../src/modules/amenities/amenities.constants';
import {
  activationTarget,
  allowedActions,
  approvalTarget,
  assertCheckInWindow,
  assertDamageAmount,
  assertDamageWindow,
  assertDepositHeldForDamage,
  assertDues,
  assertEligible,
  assertFree,
  assertGuest,
  assertHeadcount,
  assertOfferOpen,
  assertPayable,
  assertWaitlistRoom,
  assertWindow,
  base32Token,
  blackoutHit,
  blackedOut,
  bookingPaymentMode,
  cancelMoneyPlan,
  cancelPlan,
  checkLimits,
  completionDue,
  computePrice,
  creditPreview,
  damageSplit,
  depositHeldPaise,
  dueNowPaise,
  duesCheckApplies,
  featureKeysFor,
  fitsConfig,
  fixedSlotState,
  gstEstimate,
  holdSweepDecision,
  holidayHit,
  invoicesPaid,
  isExclusiveSlotDup,
  manualNoShowAllowed,
  noShowDue,
  offerHoldUntil,
  orderExpiryMinutes,
  refundPctFor,
  resolveTimes,
  settlementDue,
  validateAmenityConfig,
  validateRules,
  waitlistStale,
  approvalExpiresAt,
} from '../../../src/modules/amenities/amenities.rules';
import {
  addDaysYmd,
  localToUtc,
  monthBounds,
  parseHm,
  todayIn,
  toLocal,
  weekBounds,
  weekdayOf,
} from '../../../src/modules/amenities/amenities.time';
import type { AmenityConfig, Occupancy, RulesConfig } from '../../../src/modules/amenities/amenities.types';
import { SEED_AMENITIES } from '../../../src/modules/amenities/amenities.seed';

const code = (fn: () => unknown): string | undefined => {
  try {
    fn();
  } catch (e) {
    return (e as { code?: string }).code;
  }
  return undefined;
};
const errs = (fn: () => unknown): Record<string, unknown>[] => {
  try {
    fn();
  } catch (e) {
    return ((e as { errors?: Record<string, unknown>[] }).errors ?? []) as Record<string, unknown>[];
  }
  return [];
};
const seed = (k: string) => SEED_AMENITIES.find(s => s.key === k)!;
const HALL: AmenityConfig = seed('hall').config;
const HALL_RULES: RulesConfig = seed('hall').rules;
const GYM: AmenityConfig = seed('gym').config;
const COURT: AmenityConfig = seed('court').config;
const GUEST: AmenityConfig = seed('guest').config;
const NONE = new Set<string>();
const at = (iso: string) => new Date(iso);
const occ = (o: Partial<Occupancy> & { startAt: Date; endAt: Date }): Occupancy => ({
  id: 1,
  unitId: 5,
  bookedFor: 'UNIT',
  blockEndAt: o.endAt,
  headcount: 1,
  status: 'CONFIRMED',
  ...o,
});

describe('time helpers (BR-18-10, BR-18-16, section 14)', () => {
  it('converts local times with the society zone, 24:00 is the next day 00:00, DST gaps are null', () => {
    expect(localToUtc('2026-11-14', parseHm('17:00'))!.toISOString()).toBe('2026-11-14T11:30:00.000Z');
    expect(localToUtc('2026-11-14', 1440)!.toISOString()).toBe('2026-11-14T18:30:00.000Z');
    expect(localToUtc('2026-03-08', parseHm('02:30'), 'America/New_York')).toBeNull();
    expect(localToUtc('2026-03-08', parseHm('03:30'), 'America/New_York')!.toISOString()).toBe(
      '2026-03-08T07:30:00.000Z',
    );
    expect(toLocal(at('2026-11-14T18:29:00Z'))).toEqual({ date: '2026-11-14', minutes: 23 * 60 + 59 });
    expect(todayIn(at('2026-11-14T19:00:00Z'))).toBe('2026-11-15');
  });
  it('weeks run Monday to Sunday and months are calendar months', () => {
    expect(weekdayOf('2026-11-14')).toBe(6);
    expect(weekBounds('2026-11-14')).toEqual({ from: '2026-11-09', to: '2026-11-15' });
    expect(weekBounds('2026-11-16')).toEqual({ from: '2026-11-16', to: '2026-11-22' });
    expect(monthBounds('2026-02-10')).toEqual({ from: '2026-02-01', to: '2026-02-28' });
    expect(addDaysYmd('2026-12-31', 1)).toBe('2027-01-01');
  });
});

describe('BR-18-4 … BR-18-7 configuration (T18-05)', () => {
  it('every seeded amenity of 7.5 is valid', () => {
    for (const s of SEED_AMENITIES) {
      expect(validateAmenityConfig(s.config)).toEqual([]);
      expect(validateRules(s.rules, s.config)).toEqual([]);
    }
  });
  it('BR-18-5: SHARED needs fixed slots and no buffer; NIGHTLY is exclusive', () => {
    const f = validateAmenityConfig({ ...HALL, bookingMode: 'SHARED' }).map(e => e.field);
    expect(f).toContain('slotModel');
    expect(f).toContain('bufferMinutes');
    expect(validateAmenityConfig({ ...GUEST, bookingMode: 'SHARED' }).map(e => e.field)).toContain(
      'bookingMode',
    );
  });
  it('BR-18-3: capacity 1 … 2000', () => {
    for (const capacity of [0, 2001, 1.5])
      expect(validateAmenityConfig({ ...HALL, capacity }).map(e => e.field)).toContain('capacity');
    for (const capacity of [1, 2000])
      expect(validateAmenityConfig({ ...HALL, capacity }).map(e => e.field)).not.toContain('capacity');
  });
  it('BR-18-6: one entry per open weekday, open before close (24:00 allowed), [] only for NIGHTLY', () => {
    const fields = (openingHours: AmenityConfig['openingHours'], base: AmenityConfig = HALL) =>
      validateAmenityConfig({ ...base, openingHours }).map(e => e.field);
    expect(fields([{ day: 7, open: '10:00', close: '20:00' }])).toContain('openingHours[0].day');
    expect(
      fields([
        { day: 1, open: '10:00', close: '20:00' },
        { day: 1, open: '11:00', close: '21:00' },
      ]),
    ).toContain('openingHours[1].day');
    expect(fields([{ day: 1, open: '20:00', close: '10:00' }])).toContain('openingHours[0]');
    expect(fields([{ day: 1, open: '10:00', close: '10:00' }])).toContain('openingHours[0]');
    expect(fields([{ day: 6, open: '10:00', close: '24:00' }])).toEqual([]);
    expect(fields([])).toContain('openingHours');
    expect(fields([], GUEST)).toEqual([]); // NIGHTLY ignores opening hours
  });
  it('BR-18-4: slots must not overlap, must sit inside the hours, and fields of another model are refused', () => {
    const bad = validateAmenityConfig({
      ...COURT,
      fixedSlots: [
        { days: [1], start: '06:00', end: '07:30' },
        { days: [1], start: '07:00', end: '08:00' },
        { days: [2], start: '05:00', end: '06:00' },
      ],
      slotGranularityMinutes: 30,
    });
    expect(bad.some(e => /Overlaps/.test(e.message))).toBe(true);
    expect(bad.some(e => /Outside the opening hours/.test(e.message))).toBe(true);
    expect(bad.map(e => e.field)).toContain('slotGranularityMinutes');
    expect(validateAmenityConfig({ ...HALL, minDurationMinutes: 45 }).length).toBeGreaterThan(0);
    expect(validateAmenityConfig({ ...GUEST, checkOutTime: '13:00' }).map(e => e.field)).toContain(
      'checkOutTime',
    );
    expect(validateAmenityConfig({ ...HALL, openingHours: [] }).map(e => e.field)).toContain('openingHours');
  });
  it('T18-05: tiers not descending, deposit with CHARGE_TO_UNIT, PER_HOUR with FIXED_SLOTS', () => {
    const tiers = validateRules(
      {
        ...HALL_RULES,
        cancellationTiers: [
          { minHoursBefore: 24, refundPct: '50.0000' },
          { minHoursBefore: 72, refundPct: '100.0000' },
          { minHoursBefore: 0, refundPct: '0.0000' },
        ],
      },
      HALL,
    );
    expect(tiers.length).toBeGreaterThan(0);
    expect(validateRules({ ...HALL_RULES, paymentMode: 'CHARGE_TO_UNIT' }, HALL).map(e => e.field)).toContain(
      'paymentMode',
    );
    expect(validateRules({ ...HALL_RULES }, COURT).map(e => e.field)).toContain('pricingModel');
    expect(
      validateRules(
        { ...HALL_RULES, cancellationTiers: [{ minHoursBefore: 24, refundPct: '50.0000' }] },
        HALL,
      ).length,
    ).toBe(1);
    expect(validateRules({ ...HALL_RULES, pricingModel: 'FREE' }, HALL).map(e => e.field)).toContain(
      'memberRatePaise',
    );
    expect(validateRules({ ...HALL_RULES, maxHeadcountPerBooking: 81 }, HALL).map(e => e.field)).toContain(
      'maxHeadcountPerBooking',
    );
    expect(
      validateRules({ ...HALL_RULES, eligibleRelations: ['OWNER', 'OWNER'] }, HALL).map(e => e.field),
    ).toContain('eligibleRelations');
  });
  it('section 2.2 feature keys of a combination', () => {
    expect(featureKeysFor(HALL, HALL_RULES).sort()).toEqual(
      [ENT.pricing, ENT.peakPricing, ENT.deposits, ENT.approval, ENT.cancellation, ENT.limits].sort(),
    );
    expect(featureKeysFor(GYM, seed('gym').rules).sort()).toEqual(
      [ENT.slotTypes, ENT.sharedMode, ENT.limits].sort(),
    );
    expect(featureKeysFor(GUEST, null)).toContain(ENT.nightly);
    expect(featureKeysFor(COURT, seed('court').rules)).toContain(ENT.waitlist);
  });
});

describe('BR-18-10 … BR-18-15 request checks', () => {
  it('resolves free duration, fixed slots and nights', () => {
    const t = resolveTimes(HALL, { date: '2026-11-14', startTime: '17:00', endTime: '21:00' });
    expect(t.startAt.toISOString()).toBe('2026-11-14T11:30:00.000Z');
    expect(t.endAt.toISOString()).toBe('2026-11-14T15:30:00.000Z');
    expect(t.blockEndAt.toISOString()).toBe('2026-11-14T16:00:00.000Z');
    expect(t.slotLabel).toBe('17:00–21:00');
    const g = resolveTimes(GYM, { date: '2026-11-14', startTime: '06:00', endTime: '07:00' });
    expect(g.blockEndAt.getTime()).toBe(g.endAt.getTime());
    const n = resolveTimes(GUEST, { date: '2026-11-13', nights: 3 });
    expect(n.startAt.toISOString()).toBe('2026-11-13T06:30:00.000Z');
    expect(n.endAt.toISOString()).toBe('2026-11-16T05:30:00.000Z');
    expect(n.unitDates).toEqual(['2026-11-13', '2026-11-14', '2026-11-15']);
    expect(n.slotLabel).toBe('3 nights');
  });
  it('refuses invalid slots, misaligned times, outside hours, wrong durations and nights', () => {
    expect(code(() => resolveTimes(GYM, { date: '2026-11-14', startTime: '06:30', endTime: '07:30' }))).toBe(
      'BOOKING_SLOT_INVALID',
    );
    expect(code(() => resolveTimes(HALL, { date: '2026-11-14', startTime: '17:15', endTime: '21:00' }))).toBe(
      'BOOKING_SLOT_INVALID',
    );
    expect(code(() => resolveTimes(HALL, { date: '2026-11-14', startTime: '09:00', endTime: '12:00' }))).toBe(
      'BOOKING_OUTSIDE_HOURS',
    );
    expect(code(() => resolveTimes(HALL, { date: '2026-11-14', startTime: '17:00', endTime: '18:00' }))).toBe(
      'BOOKING_DURATION_INVALID',
    );
    expect(code(() => resolveTimes(GUEST, { date: '2026-11-14', nights: 4 }))).toBe(
      'BOOKING_DURATION_INVALID',
    );
    expect(
      code(() =>
        resolveTimes(
          { ...HALL, openingHours: [{ day: 6, open: '20:00', close: '24:00' }], minDurationMinutes: 120 },
          { date: '2026-11-14', startTime: '22:00', endTime: '24:00' },
        ),
      ),
    ).toBeUndefined();
  });
  it('BR-18-11 notice, past start and advance window', () => {
    const now = at('2026-11-14T10:00:00Z');
    const r = { minNoticeMinutes: 120, maxAdvanceDays: 60 };
    expect(code(() => assertWindow(at('2026-11-14T09:00:00Z'), '2026-11-14', r, now))).toBe(
      'BOOKING_NOTICE_TOO_SHORT',
    );
    expect(code(() => assertWindow(at('2026-11-14T11:00:00Z'), '2026-11-14', r, now))).toBe(
      'BOOKING_NOTICE_TOO_SHORT',
    );
    expect(code(() => assertWindow(at('2026-11-14T12:00:00Z'), '2026-11-14', r, now))).toBeUndefined();
    expect(code(() => assertWindow(at('2027-01-14T12:00:00Z'), '2027-01-14', r, now))).toBe(
      'BOOKING_TOO_FAR_AHEAD',
    );
    expect(
      code(() => assertWindow(at('2027-01-14T12:00:00Z'), '2027-01-14', r, now, 'Asia/Kolkata', true)),
    ).toBeUndefined();
    expect(
      code(() => assertWindow(at('2026-11-14T09:00:00Z'), '2026-11-14', r, now, 'Asia/Kolkata', true)),
    ).toBe('BOOKING_NOTICE_TOO_SHORT');
  });
  it('BR-18-12 headcount, BR-18-15 guests', () => {
    expect(code(() => assertHeadcount(0, HALL, HALL_RULES))).toBe('BOOKING_HEADCOUNT_INVALID');
    expect(code(() => assertHeadcount(81, HALL, HALL_RULES))).toBe('BOOKING_HEADCOUNT_INVALID');
    expect(code(() => assertHeadcount(10, HALL, { maxHeadcountPerBooking: 8 }))).toBe(
      'BOOKING_HEADCOUNT_INVALID',
    );
    expect(code(() => assertGuest({ guestBookingAllowed: false }, true))).toBe(
      'BOOKING_GUEST_RATE_NOT_ALLOWED',
    );
  });
  it('BR-18-13 blackouts (this amenity or all) and holiday closure', () => {
    const spans = [
      {
        id: 1,
        amenityId: 9,
        kind: 'MAINTENANCE' as const,
        title: 'Pool closed: deep cleaning',
        startAt: at('2026-11-20T00:30:00Z'),
        endAt: at('2026-11-21T16:30:00Z'),
      },
    ];
    expect(blackoutHit(spans, 9, at('2026-11-20T10:00:00Z'), at('2026-11-20T11:00:00Z'))?.id).toBe(1);
    expect(blackoutHit(spans, 8, at('2026-11-20T10:00:00Z'), at('2026-11-20T11:00:00Z'))).toBeNull();
    expect(
      blackoutHit(
        [{ ...spans[0]!, amenityId: null }],
        8,
        at('2026-11-20T10:00:00Z'),
        at('2026-11-20T11:00:00Z'),
      )?.id,
    ).toBe(1);
    expect(blackoutHit(spans, 9, at('2026-11-21T16:30:00Z'), at('2026-11-21T17:00:00Z'))).toBeNull();
    expect(blackedOut(spans[0]!).code).toBe('BOOKING_BLACKED_OUT');
    expect(blackedOut('HOLIDAY').errors?.[0]?.reason).toBe('HOLIDAY');
    expect(holidayHit(true, ['2026-11-13', '2026-11-14'], new Set(['2026-11-14']))).toBe(true);
    expect(holidayHit(false, ['2026-11-14'], new Set(['2026-11-14']))).toBe(false);
  });
  it('BR-18-14 eligibility by relation and rented-flat owner rule', () => {
    const r = {
      eligibleRelations: ['OWNER', 'TENANT'] as RulesConfig['eligibleRelations'],
      ownerOfRentedUnitCanBook: false,
    };
    const f = { bookedFor: 'UNIT' as const, isAdmin: false, overrideRules: false };
    expect(
      errs(() => assertEligible(r, { ...f, relation: 'FAMILY', occupancy: 'OWNER_OCCUPIED' }))[0]?.reason,
    ).toBe('RELATION');
    expect(errs(() => assertEligible(r, { ...f, relation: 'OWNER', occupancy: 'RENTED' }))[0]?.reason).toBe(
      'RENTED_OWNER',
    );
    expect(
      code(() =>
        assertEligible(
          { ...r, ownerOfRentedUnitCanBook: true },
          { ...f, relation: 'OWNER', occupancy: 'RENTED' },
        ),
      ),
    ).toBeUndefined();
    expect(code(() => assertEligible(r, { ...f, relation: 'TENANT', occupancy: 'RENTED' }))).toBeUndefined();
    expect(
      code(() => assertEligible(r, { ...f, isAdmin: true, relation: 'STAFF', occupancy: null })),
    ).toBeUndefined();
  });
});

describe('BR-18-16, BR-18-17 limits', () => {
  it('T18-10: the third booking of a month limit 2 is refused with { limit, used, period }', () => {
    const r = {
      maxBookingsPerUnitPerWeek: null,
      maxBookingsPerUnitPerMonth: 2,
      maxActiveBookingsPerUnit: null,
    };
    expect(checkLimits(r, { week: 0, month: 1, active: 1 })).toEqual({
      week: null,
      month: { limit: 2, used: 1 },
      active: null,
    });
    const e = errs(() => checkLimits(r, { week: 0, month: 2, active: 0 }));
    expect(e[0]).toMatchObject({ limit: 2, used: 2, period: 'MONTH' });
    expect(code(() => checkLimits(r, { week: 0, month: 2, active: 0 }, true))).toBeUndefined();
  });
  it('waitlist room', () => {
    expect(code(() => assertWaitlistRoom(0, 0))).toBe('WAITLIST_DISABLED');
    expect(code(() => assertWaitlistRoom(5, 5))).toBe('WAITLIST_LIMIT_REACHED');
    expect(code(() => assertWaitlistRoom(4, 5))).toBeUndefined();
  });
});

describe('BR-18-18, BR-18-19 pricing', () => {
  it('T18-01: PER_HOUR ₹1,500, 17:00–21:00 Saturday, 20 % → 600000 + 120000 = 720000; GST estimate 129600', () => {
    const t = resolveTimes(HALL, { date: '2026-11-14', startTime: '17:00', endTime: '21:00' });
    const p = computePrice(HALL, HALL_RULES, t, {
      isForGuests: false,
      headcount: 40,
      bookedFor: 'UNIT',
      holidays: NONE,
    });
    expect(p).toMatchObject({
      baseFeePaise: 600_000,
      surchargePaise: 120_000,
      feePaise: 720_000,
      rateType: 'MEMBER',
      ratePaise: 150_000,
    });
    expect(gstEstimate(p.feePaise, true)).toBe(129_600);
    expect(gstEstimate(p.feePaise, false)).toBe(0);
    expect(p.feePaise + gstEstimate(p.feePaise, true) + HALL_RULES.depositPaise).toBe(1_349_600);
    const weekday = resolveTimes(HALL, { date: '2026-11-12', startTime: '17:00', endTime: '21:00' });
    expect(
      computePrice(HALL, HALL_RULES, weekday, {
        isForGuests: false,
        headcount: 1,
        bookedFor: 'UNIT',
        holidays: NONE,
      }).surchargePaise,
    ).toBe(0);
  });
  it('T18-02: SHARED PER_SLOT guest ₹100 × 3 people on a holiday, 10 % → base 30000, surcharge 3000', () => {
    const pool = seed('pool');
    const t = resolveTimes(pool.config, { date: '2026-11-11', startTime: '07:00', endTime: '08:00' });
    const p = computePrice(pool.config, { ...pool.rules, weekendSurchargePct: '10.0000' }, t, {
      isForGuests: true,
      headcount: 3,
      bookedFor: 'UNIT',
      holidays: new Set(['2026-11-11']),
    });
    expect(p).toMatchObject({ baseFeePaise: 30_000, surchargePaise: 3000, rateType: 'GUEST' });
  });
  it('T18-03: NIGHTLY ₹1,200 × 3 nights Fri, Sat, Sun with 25 % → base 360000, surcharge 60000', () => {
    const g = seed('guest');
    const t = resolveTimes(g.config, { date: '2026-11-13', nights: 3 });
    const p = computePrice(g.config, { ...g.rules, weekendSurchargePct: '25.0000' }, t, {
      isForGuests: false,
      headcount: 2,
      bookedFor: 'UNIT',
      holidays: NONE,
    });
    expect(p).toMatchObject({ baseFeePaise: 360_000, surchargePaise: 60_000, surchargeUnits: 2, units: 3 });
  });
  it('society bookings and free amenities cost nothing', () => {
    const t = resolveTimes(HALL, { date: '2026-11-14', startTime: '17:00', endTime: '21:00' });
    expect(
      computePrice(HALL, HALL_RULES, t, {
        isForGuests: false,
        headcount: 1,
        bookedFor: 'SOCIETY',
        holidays: NONE,
      }).feePaise,
    ).toBe(0);
  });
});

describe('BR-18-21 … BR-18-23 occupancy', () => {
  const hallBooked = occ({
    startAt: at('2026-11-14T11:30:00Z'),
    endAt: at('2026-11-14T15:30:00Z'),
    blockEndAt: at('2026-11-14T16:00:00Z'),
  });
  it('T18-08: buffer 30 after 17:00–21:00 allows 21:30–23:00 and refuses 21:15–23:00', () => {
    // 90 minutes: the spec's hall minimum (2 h) would refuse it first, so the example runs with a 60-minute minimum
    const g = { ...HALL, slotGranularityMinutes: 15, minDurationMinutes: 60 };
    const ok = resolveTimes(g, { date: '2026-11-14', startTime: '21:30', endTime: '23:00' });
    expect(code(() => assertFree('EXCLUSIVE', [hallBooked], ok, 1, 80, false))).toBeUndefined();
    const bad = resolveTimes(g, { date: '2026-11-14', startTime: '21:15', endTime: '23:00' });
    expect(code(() => assertFree('EXCLUSIVE', [hallBooked], bad, 1, 80, true))).toBe('BOOKING_SLOT_TAKEN');
    expect(errs(() => assertFree('EXCLUSIVE', [hallBooked], bad, 1, 80, true))[0]?.waitlistAllowed).toBe(
      true,
    );
    const partial = resolveTimes(HALL, { date: '2026-11-14', startTime: '15:00', endTime: '18:00' });
    expect(code(() => assertFree('EXCLUSIVE', [hallBooked], partial, 1, 80, false))).toBe(
      'BOOKING_SLOT_TAKEN',
    );
    expect(
      code(() => assertFree('EXCLUSIVE', [{ ...hallBooked, status: 'CANCELLED' }], partial, 1, 80, false)),
    ).toBeUndefined();
  });
  it('BR-18-22 / US-18-03: shared capacity 15 with 14 booked refuses 2 people (remaining 1)', () => {
    const t = resolveTimes(GYM, { date: '2026-11-14', startTime: '06:00', endTime: '07:00' });
    const fourteen = [occ({ startAt: t.startAt, endAt: t.endAt, headcount: 14 })];
    expect(errs(() => assertFree('SHARED', fourteen, t, 2, 15, false))[0]).toMatchObject({ remaining: 1 });
    expect(code(() => assertFree('SHARED', fourteen, t, 1, 15, false))).toBeUndefined();
  });
  it('BR-18-23 maps only the exclusive-slot duplicate key', () => {
    expect(
      isExclusiveSlotDup({
        original: {
          code: 'ER_DUP_ENTRY',
          sqlMessage: "Duplicate entry for key 'bookings.uq_bookings_exclusive_slot'",
        },
      }),
    ).toBe(true);
    expect(
      isExclusiveSlotDup({ original: { code: 'ER_DUP_ENTRY', sqlMessage: "for key 'uq_bookings_no'" } }),
    ).toBe(false);
  });
  it('8.5 fixed slot states', () => {
    const t = resolveTimes(GYM, { date: '2026-11-14', startTime: '06:00', endTime: '07:00' });
    const base = {
      startAt: t.startAt,
      endAt: t.endAt,
      now: at('2026-11-10T00:00:00Z'),
      beyondAdvance: false,
      closed: false,
      blackout: null,
      mode: 'SHARED' as const,
      capacity: 15,
      bufferMinutes: 0,
      myUnitIds: [5],
    };
    expect(
      fixedSlotState({ ...base, occupancy: [occ({ startAt: t.startAt, endAt: t.endAt, headcount: 9 })] }),
    ).toMatchObject({ state: 'AVAILABLE', remaining: 6, mine: true });
    expect(
      fixedSlotState({
        ...base,
        occupancy: [occ({ startAt: t.startAt, endAt: t.endAt, headcount: 12, unitId: 7 })],
      }),
    ).toMatchObject({ state: 'FEW_LEFT', remaining: 3, mine: false });
    expect(
      fixedSlotState({ ...base, occupancy: [occ({ startAt: t.startAt, endAt: t.endAt, headcount: 15 })] })
        .state,
    ).toBe('FULL');
    expect(fixedSlotState({ ...base, occupancy: [], now: at('2026-11-15T00:00:00Z') }).state).toBe('PAST');
    expect(fixedSlotState({ ...base, occupancy: [], beyondAdvance: true }).state).toBe('NOT_YET_OPEN');
    expect(fixedSlotState({ ...base, occupancy: [], startAt: null }).state).toBe('CLOSED');
    const ex = { ...base, mode: 'EXCLUSIVE' as const };
    expect(
      fixedSlotState({
        ...ex,
        occupancy: [occ({ startAt: t.startAt, endAt: t.endAt, bookedFor: 'SOCIETY', unitId: null })],
      }).state,
    ).toBe('SOCIETY_EVENT');
    expect(
      fixedSlotState({ ...ex, occupancy: [occ({ startAt: t.startAt, endAt: t.endAt, unitId: 7 })] }).state,
    ).toBe('BOOKED');
  });
  it('BR-18-8 fitsConfig reports bookings outside new hours', () => {
    const t = resolveTimes(HALL, { date: '2026-11-14', startTime: '17:00', endTime: '21:00' });
    const b = { startAt: t.startAt, endAt: t.endAt, localDate: t.localDate, nights: null };
    expect(fitsConfig(HALL, b)).toBe(true);
    expect(
      fitsConfig({ ...HALL, openingHours: HALL.openingHours.map(h => ({ ...h, close: '20:00' })) }, b),
    ).toBe(false);
  });
});

describe('BR-18-25 … BR-18-30 lifecycle', () => {
  it('payment mode snapshot, amount due and activation target', () => {
    expect(bookingPaymentMode('PAY_NOW', { isAdmin: true, bookedFor: 'UNIT' })).toBe('CHARGE_TO_UNIT');
    expect(bookingPaymentMode('PAY_NOW', { isAdmin: true, bookedFor: 'SOCIETY' })).toBe('NONE');
    expect(dueNowPaise('PAY_NOW', 720_000, 500_000)).toBe(1_220_000);
    expect(dueNowPaise('CHARGE_TO_UNIT', 100_000, 0)).toBe(0);
    expect(activationTarget({ requiresApproval: true, isAdmin: false, dueNowPaise: 10 })).toBe(
      'PENDING_APPROVAL',
    );
    expect(activationTarget({ requiresApproval: true, isAdmin: true, dueNowPaise: 10 })).toBe('HELD');
    expect(activationTarget({ requiresApproval: false, isAdmin: false, dueNowPaise: 0 })).toBe('CONFIRMED');
    expect(approvalTarget('PAY_NOW', 150_000, 0)).toBe('HELD');
    expect(approvalTarget('CHARGE_TO_UNIT', 150_000, 0)).toBe('CONFIRMED');
    expect(approvalTarget('NONE', 0, 0)).toBe('CONFIRMED');
  });
  it('hold and expiry times', () => {
    const now = at('2026-11-10T04:30:00Z');
    expect(approvalExpiresAt(now, 48, at('2026-11-11T00:00:00Z')).toISOString()).toBe(
      '2026-11-11T00:00:00.000Z',
    );
    expect(offerHoldUntil(now, 120, at('2026-11-10T07:00:00Z'), 60).toISOString()).toBe(
      '2026-11-10T06:00:00.000Z',
    );
    expect(orderExpiryMinutes(at('2026-11-10T04:45:00Z'), now)).toBe(15);
    expect(orderExpiryMinutes(at('2026-11-10T04:31:00Z'), now)).toBe(5);
    expect(orderExpiryMinutes(at('2026-11-20T04:31:00Z'), now)).toBe(1440);
    expect(waitlistStale(at('2026-11-10T06:00:00Z'), 120, now)).toBe(true);
  });
  it('T18-31: pay or accept after the hold is 409 BOOKING_HOLD_EXPIRED; wrong reason 409 INVALID_STATE', () => {
    const now = at('2026-11-10T05:00:00Z');
    expect(code(() => assertPayable('HELD', 'PAYMENT', at('2026-11-10T04:59:00Z'), now))).toBe(
      'BOOKING_HOLD_EXPIRED',
    );
    expect(code(() => assertPayable('HELD', 'OFFER', at('2026-11-10T06:00:00Z'), now))).toBe('INVALID_STATE');
    expect(code(() => assertOfferOpen('HELD', 'OFFER', at('2026-11-10T04:00:00Z'), now))).toBe(
      'BOOKING_HOLD_EXPIRED',
    );
    expect(code(() => assertOfferOpen('CONFIRMED', null, null, now))).toBe('INVALID_STATE');
  });
  it('BR-18-28 paid and BR-18-29 sweep decisions', () => {
    expect(invoicesPaid([{ outstandingPaise: 0, status: 'PAID' }, null])).toBe(true);
    expect(invoicesPaid([{ outstandingPaise: 0, status: 'CANCELLED' }])).toBe(false);
    expect(invoicesPaid([{ outstandingPaise: 10, status: 'ISSUED' }])).toBe(false);
    const base = { holdExpiresAt: at('2026-11-10T04:45:00Z'), now: at('2026-11-10T04:50:00Z') };
    expect(holdSweepDecision({ ...base, holdReason: 'OFFER', paid: false, orderStatus: null })).toBe(
      'EXPIRE',
    );
    expect(holdSweepDecision({ ...base, holdReason: 'PAYMENT', paid: true, orderStatus: 'CREATED' })).toBe(
      'CONFIRM',
    );
    expect(holdSweepDecision({ ...base, holdReason: 'PAYMENT', paid: false, orderStatus: 'EXPIRED' })).toBe(
      'EXPIRE',
    );
    expect(holdSweepDecision({ ...base, holdReason: 'PAYMENT', paid: false, orderStatus: 'ATTEMPTED' })).toBe(
      'WAIT',
    );
    expect(
      holdSweepDecision({
        ...base,
        now: at('2026-11-10T06:00:00Z'),
        holdReason: 'PAYMENT',
        paid: false,
        orderStatus: 'CREATED',
      }),
    ).toBe('WAIT_WARN');
    expect(
      holdSweepDecision({
        ...base,
        now: at('2026-11-10T04:40:00Z'),
        holdReason: 'PAYMENT',
        paid: false,
        orderStatus: null,
      }),
    ).toBe('NONE');
  });
  it('BR-18-31 dues block (T18-19: threshold 500000, balance 1420000)', () => {
    expect(duesCheckApplies({ enabled: true, exempt: false, bookedFor: 'UNIT', override: false })).toBe(true);
    expect(duesCheckApplies({ enabled: true, exempt: true, bookedFor: 'UNIT', override: false })).toBe(false);
    expect(duesCheckApplies({ enabled: true, exempt: false, bookedFor: 'SOCIETY', override: false })).toBe(
      false,
    );
    expect(errs(() => assertDues(1_420_000, 500_000))[0]).toMatchObject({
      field: 'balancePaise',
      message: '1420000',
    });
    expect(code(() => assertDues(500_000, 500_000))).toBeUndefined();
  });
});

describe('BR-18-32 … BR-18-34 cancellation', () => {
  const tiers = HALL_RULES.cancellationTiers;
  const start = at('2026-11-14T11:30:00Z');
  const end = at('2026-11-14T15:30:00Z');
  const h = (hours: number) => new Date(start.getTime() - hours * 3_600_000);
  it('T18-04: 72.0 h, 71.99 h, 24 h, 23.5 h → 100, 50, 50, 0 %', () => {
    expect(refundPctFor(tiers, start, h(72))).toBe('100.0000');
    expect(refundPctFor(tiers, start, h(71.99))).toBe('50.0000');
    expect(refundPctFor(tiers, start, h(24))).toBe('50.0000');
    expect(refundPctFor(tiers, start, h(23.5))).toBe('0.0000');
  });
  it('T18-17 / US-18-06: resident cancel at 30 h → 50 %, credit of 849600 is 424800', () => {
    const p = cancelPlan({
      status: 'CONFIRMED',
      source: 'RESIDENT',
      tiers,
      cancelCutoffMinutes: 360,
      startAt: start,
      endAt: end,
      now: h(30),
    });
    expect(p.refundPct).toBe('50.0000');
    expect(creditPreview(849_600, p.refundPct)).toBe(424_800);
  });
  it('T18-18: resident cancel inside the cut-off is 422; after start 409', () => {
    const o = {
      status: 'CONFIRMED' as const,
      source: 'RESIDENT' as const,
      tiers,
      cancelCutoffMinutes: 360,
      startAt: start,
      endAt: end,
    };
    expect(code(() => cancelPlan({ ...o, now: h(5) }))).toBe('BOOKING_CANCEL_WINDOW_CLOSED');
    expect(code(() => cancelPlan({ ...o, now: h(-1) }))).toBe('INVALID_STATE');
    expect(cancelPlan({ ...o, status: 'HELD', now: h(1) }).refundPct).toBe('100.0000');
  });
  it('BR-18-33: admin, blackout and system refund 100 %; admin POLICY applies tiers; admin until end', () => {
    const o = {
      status: 'CONFIRMED' as const,
      tiers,
      cancelCutoffMinutes: 360,
      startAt: start,
      endAt: end,
      now: h(5),
    };
    expect(cancelPlan({ ...o, source: 'ADMIN' }).refundPct).toBe('100.0000');
    expect(cancelPlan({ ...o, source: 'ADMIN', refundMode: 'POLICY' }).refundPct).toBe('0.0000');
    expect(cancelPlan({ ...o, source: 'BLACKOUT' }).refundPct).toBe('100.0000');
    expect(cancelPlan({ ...o, source: 'ADMIN', now: h(-1) }).refundPct).toBe('100.0000');
    expect(code(() => cancelPlan({ ...o, source: 'ADMIN', now: new Date(end.getTime() + 1) }))).toBe(
      'INVALID_STATE',
    );
    expect(code(() => cancelPlan({ ...o, status: 'COMPLETED', source: 'ADMIN' }))).toBe('INVALID_STATE');
  });
  it('BR-18-34 money plan', () => {
    expect(
      cancelMoneyPlan({
        refundPct: '50.0000',
        chargeInvoiceId: 3,
        depositId: 4,
        depositStatus: 'HELD',
        paidAt: at('2026-11-10T00:00:00Z'),
      }),
    ).toMatchObject({
      creditFee: true,
      cancelDeposit: false,
      depositNote: 'Deposit refund will be raised by the settlement job',
    });
    expect(
      cancelMoneyPlan({
        refundPct: '0.0000',
        chargeInvoiceId: 3,
        depositId: 4,
        depositStatus: 'AWAITING_PAYMENT',
        paidAt: null,
      }),
    ).toMatchObject({
      creditFee: false,
      cancelDeposit: true,
    });
  });
});

describe('BR-18-36 … BR-18-40 check-in, no-show, completion, damage, settlement', () => {
  const start = at('2026-11-14T11:30:00Z');
  const end = at('2026-11-14T15:30:00Z');
  const before = (m: number) => new Date(start.getTime() - m * 60_000);
  it('T18-21 / US-18-09: 40 minutes early is closed (allowedFrom), 25 minutes early is open', () => {
    expect(errs(() => assertCheckInWindow(start, end, 30, before(40)))[0]?.allowedFrom).toBe(
      '2026-11-14T11:00:00.000Z',
    );
    expect(code(() => assertCheckInWindow(start, end, 30, before(25)))).toBeUndefined();
    expect(code(() => assertCheckInWindow(start, end, 30, end))).toBe('CHECKIN_WINDOW_CLOSED');
  });
  it('BR-18-37 / BR-18-38 job filters', () => {
    const o = {
      status: 'CONFIRMED' as const,
      checkInRequired: true,
      startAt: start,
      endAt: end,
      afterMinutes: 30,
    };
    expect(noShowDue({ ...o, now: new Date(start.getTime() + 29 * 60_000) })).toBe(false);
    expect(noShowDue({ ...o, now: new Date(start.getTime() + 30 * 60_000) })).toBe(true);
    expect(noShowDue({ ...o, checkInRequired: false, now: end })).toBe(false);
    expect(manualNoShowAllowed(start, before(1))).toBe(false);
    expect(completionDue({ status: 'CHECKED_IN', checkInRequired: true, endAt: end, now: end })).toBe(true);
    expect(completionDue({ status: 'CONFIRMED', checkInRequired: false, endAt: end, now: end })).toBe(true);
    expect(completionDue({ status: 'CONFIRMED', checkInRequired: true, endAt: end, now: end })).toBe(false);
  });
  it('T18-23: damage 700000 with 500000 held → deduct 500000, bill 200000; window and amount checks', () => {
    expect(damageSplit(700_000, 500_000)).toEqual({ deductedPaise: 500_000, excessPaise: 200_000 });
    expect(damageSplit(120_000, 500_000)).toEqual({ deductedPaise: 120_000, excessPaise: 0 });
    expect(
      depositHeldPaise({ depositStatus: 'HELD', depositSettleRequestedAt: null, depositPaise: 500_000 }),
    ).toBe(500_000);
    expect(
      depositHeldPaise({ depositStatus: 'SETTLING', depositSettleRequestedAt: end, depositPaise: 500_000 }),
    ).toBe(0);
    expect(code(() => assertDamageWindow(end, 3, new Date(end.getTime() + 3 * 86_400_000 + 1)))).toBe(
      'DAMAGE_WINDOW_CLOSED',
    );
    expect(code(() => assertDamageAmount(700_001, 700_000))).toBe('DAMAGE_AMOUNT_INVALID');
    expect(
      code(() =>
        assertDepositHeldForDamage({
          depositId: 4,
          depositStatus: 'AWAITING_PAYMENT',
          depositSettleRequestedAt: null,
        }),
      ),
    ).toBe('BOOKING_DEPOSIT_NOT_HELD');
    expect(
      code(() =>
        assertDepositHeldForDamage({
          depositId: null,
          depositStatus: 'NONE',
          depositSettleRequestedAt: null,
        }),
      ),
    ).toBeUndefined();
  });
  it('BR-18-40 settlement filter', () => {
    const o = {
      depositStatus: 'HELD' as const,
      depositSettleRequestedAt: null,
      damageStatus: 'NONE' as const,
      endAt: end,
      damageReportDays: 3,
    };
    expect(settlementDue({ ...o, status: 'NO_SHOW', now: end })).toBe(true);
    expect(settlementDue({ ...o, status: 'COMPLETED', now: end })).toBe(false);
    expect(settlementDue({ ...o, status: 'COMPLETED', now: new Date(end.getTime() + 3 * 86_400_000) })).toBe(
      true,
    );
    expect(settlementDue({ ...o, status: 'CANCELLED', damageStatus: 'PROPOSED', now: end })).toBe(false);
  });
  it('8.10 allowedActions', () => {
    const b = {
      startAt: start,
      endAt: end,
      depositStatus: 'HELD' as const,
      depositSettleRequestedAt: null,
      damageStatus: 'NONE' as const,
    };
    const s = { checkInEarlyMinutes: 30, damageReportDays: 3 };
    expect(allowedActions({ ...b, status: 'CONFIRMED' }, before(10), s)).toEqual(['CANCEL', 'CHECK_IN']);
    expect(allowedActions({ ...b, status: 'CHECKED_IN' }, end, s)).toEqual(['CHECK_OUT', 'RECORD_DAMAGE']);
    expect(allowedActions({ ...b, status: 'COMPLETED', damageStatus: 'PROPOSED' }, end, s)).toEqual([
      'DECIDE_DAMAGE',
    ]);
    expect(allowedActions({ ...b, status: 'NO_SHOW' }, end, s)).toEqual(['RELEASE_DEPOSIT']);
  });
  it('BR-18-36 token: 32 base32 characters', () => {
    const tok = base32Token(new Uint8Array(20).map((_, i) => i * 13));
    expect(tok).toMatch(/^[A-Z2-7]{32}$/);
  });
});
