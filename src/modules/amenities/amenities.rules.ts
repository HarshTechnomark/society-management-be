import { percentOf, rateUnits, roundHalfUp } from '../../lib/money';
import { AppError, ConflictError, UnprocessableError, type FieldError } from '../../utils/errors';
import {
  ACTIVE_STATUSES,
  DEFAULT_TIERS,
  ENT,
  ERR,
  GRANULARITIES,
  LIMITS,
  RELATIONS,
  SETTLE_NOW_STATUSES,
  type AmenityEntitlement,
  type BookedFor,
  type BookingAction,
  type BookingDepositStatus,
  type BookingStatus,
  type CancelSource,
  type DamageStatus,
  type HoldReason,
  type PaymentMode,
  type RefundMode,
  type SlotState,
} from './amenities.constants';
import { invalidState } from './amenities.state';
import {
  addDaysYmd,
  daysBetween,
  fmtHm,
  isHm,
  isWeekend,
  localToUtc,
  monthBounds,
  parseHm,
  rangeLabel,
  toLocal,
  todayIn,
  weekBounds,
  weekdayOf,
  DEFAULT_TZ,
} from './amenities.time';
import type {
  AmenityConfig,
  BlackoutSpan,
  BookerFacts,
  BookingConstraints,
  CancellationTier,
  FixedSlot,
  LimitsView,
  Occupancy,
  OpeningHour,
  PriceResult,
  PriceSnapshot,
  ResolvedTimes,
  RulesConfig,
  SlotRequest,
} from './amenities.types';

/**
 * PURE business rules of section 5 (BR-18-1 … BR-18-46). No database, no clock: every function takes `now` (from `lib/clock`) and the society time
 * zone. Rules that refuse throw the section 12 error (`AppError`); the quote (8.8) catches those codes into `problems[]`.
 */
const MIN = 60_000;
const HOUR = 3_600_000;
const PCT = /^\d{1,3}\.\d{4}$/;
const fe = (field: string, message: string): FieldError => ({ field, message });

export const configInvalid = (errors: FieldError[]): UnprocessableError =>
  new UnprocessableError(ERR.configInvalid, 'This amenity setup is not valid', errors);
/** Throws `422 AMENITY_CONFIG_INVALID` when `errors` is not empty. */
export function assertConfig(errors: FieldError[]): void {
  if (errors.length) throw configInvalid(errors);
}

// ------------------------------------------------------------------ BR-18-3 … BR-18-6 catalogue
function slotsOverlap(a: { s: number; e: number }, b: { s: number; e: number }): boolean {
  return a.s < b.e && b.s < a.e;
}
/** Opening hours of a weekday in minutes, or null when closed (BR-18-6). */
export function hoursOn(openingHours: OpeningHour[], day: number): { open: number; close: number } | null {
  const h = openingHours.find(x => x.day === day);
  return h ? { open: parseHm(h.open), close: parseHm(h.close) } : null;
}

/** BR-18-3 … BR-18-6 (8.2): every catalogue rule of the slot model; returns the field errors (empty = valid). */
export function validateAmenityConfig(a: AmenityConfig): FieldError[] {
  const errors: FieldError[] = [];
  if (!Number.isInteger(a.capacity) || a.capacity < LIMITS.capacityMin || a.capacity > LIMITS.capacityMax)
    errors.push(fe('capacity', 'Between 1 and 2000'));
  // opening hours (BR-18-6)
  const days = new Set<number>();
  if (a.openingHours.length > 7) errors.push(fe('openingHours', 'At most one entry per weekday'));
  a.openingHours.forEach((h, i) => {
    if (!Number.isInteger(h.day) || h.day < 0 || h.day > 6)
      errors.push(fe(`openingHours[${i}].day`, '0 (Sunday) to 6'));
    else if (days.has(h.day)) errors.push(fe(`openingHours[${i}].day`, 'Each weekday once'));
    days.add(h.day);
    if (!isHm(h.open) || !isHm(h.close, true) || parseHm(h.open) >= parseHm(h.close))
      errors.push(fe(`openingHours[${i}]`, 'Opening time must be before closing time'));
  });
  if (a.slotModel !== 'NIGHTLY' && a.openingHours.length === 0)
    errors.push(fe('openingHours', 'Add the opening hours of at least one day'));

  const notFor = (field: keyof AmenityConfig, model: string) => {
    if (a[field] !== null && a[field] !== undefined) errors.push(fe(field, `Not used with ${model}`));
  };
  // BR-18-5
  if (a.bookingMode === 'SHARED' && a.slotModel !== 'FIXED_SLOTS')
    errors.push(fe('slotModel', 'Shared amenities need fixed slots'));
  if (a.bookingMode === 'SHARED' && a.bufferMinutes !== 0)
    errors.push(fe('bufferMinutes', 'Must be 0 for shared amenities'));
  if (!Number.isInteger(a.bufferMinutes) || a.bufferMinutes < 0 || a.bufferMinutes > LIMITS.bufferMax)
    errors.push(fe('bufferMinutes', 'Between 0 and 240'));

  if (a.slotModel === 'FIXED_SLOTS') {
    notFor('slotGranularityMinutes', 'fixed slots');
    notFor('minDurationMinutes', 'fixed slots');
    notFor('maxDurationMinutes', 'fixed slots');
    notFor('checkInTime', 'fixed slots');
    notFor('checkOutTime', 'fixed slots');
    notFor('minNights', 'fixed slots');
    notFor('maxNights', 'fixed slots');
    const slots = a.fixedSlots ?? [];
    if (slots.length < LIMITS.fixedSlotsMin || slots.length > LIMITS.fixedSlotsMax)
      errors.push(fe('fixedSlots', 'Between 1 and 48 slots'));
    const perDay = new Map<number, { s: number; e: number; i: number }[]>();
    slots.forEach((s, i) => {
      const f = `fixedSlots[${i}]`;
      if (!isHm(s.start) || !isHm(s.end, true)) {
        errors.push(fe(f, 'Times are HH:mm'));
        return;
      }
      const st = parseHm(s.start);
      const en = parseHm(s.end);
      if (st >= en) errors.push(fe(f, 'Start must be before end on the same day'));
      if (
        s.label !== undefined &&
        s.label !== null &&
        (s.label.length < 1 || s.label.length > LIMITS.slotLabelMax)
      )
        errors.push(fe(`${f}.label`, '1 to 40 characters'));
      const ds = new Set(s.days);
      if (
        !s.days.length ||
        s.days.length > 7 ||
        ds.size !== s.days.length ||
        s.days.some(d => !Number.isInteger(d) || d < 0 || d > 6)
      )
        errors.push(fe(`${f}.days`, '1 to 7 different weekdays, 0 (Sunday) to 6'));
      for (const d of ds) {
        const h = hoursOn(a.openingHours, d);
        if (!h || st < h.open || en > h.close) errors.push(fe(f, `Outside the opening hours of day ${d}`));
        const list = perDay.get(d) ?? [];
        if (list.some(o => slotsOverlap(o, { s: st, e: en })))
          errors.push(fe(f, `Overlaps another slot on day ${d}`));
        list.push({ s: st, e: en, i });
        perDay.set(d, list);
      }
    });
  } else {
    notFor('fixedSlots', a.slotModel === 'NIGHTLY' ? 'nightly stays' : 'free duration');
  }

  if (a.slotModel === 'FREE_DURATION') {
    notFor('checkInTime', 'free duration');
    notFor('checkOutTime', 'free duration');
    notFor('minNights', 'free duration');
    notFor('maxNights', 'free duration');
    const g = a.slotGranularityMinutes;
    if (g === null || !(GRANULARITIES as readonly number[]).includes(g))
      errors.push(fe('slotGranularityMinutes', '15, 30 or 60'));
    const mn = a.minDurationMinutes;
    const mx = a.maxDurationMinutes;
    if (mn === null || mx === null || !Number.isInteger(mn) || !Number.isInteger(mx))
      errors.push(fe('minDurationMinutes', 'Minimum and maximum duration are required'));
    else {
      if (mn < LIMITS.durationMin || mx > LIMITS.durationMax || mn > mx)
        errors.push(fe('maxDurationMinutes', '15 ≤ minimum ≤ maximum ≤ 1440'));
      if (g && (mn % g !== 0 || mx % g !== 0))
        errors.push(fe('minDurationMinutes', 'Minimum and maximum must be multiples of the granularity'));
    }
  }

  if (a.slotModel === 'NIGHTLY') {
    notFor('slotGranularityMinutes', 'nightly stays');
    notFor('minDurationMinutes', 'nightly stays');
    notFor('maxDurationMinutes', 'nightly stays');
    if (a.bookingMode !== 'EXCLUSIVE') errors.push(fe('bookingMode', 'Nightly stays are exclusive'));
    if (a.bufferMinutes !== 0) errors.push(fe('bufferMinutes', 'Must be 0 for nightly stays'));
    if (
      !a.checkInTime ||
      !a.checkOutTime ||
      !isHm(a.checkInTime.slice(0, 5)) ||
      !isHm(a.checkOutTime.slice(0, 5))
    )
      errors.push(fe('checkInTime', 'Check-in and check-out times are required'));
    else if (parseHm(a.checkOutTime) > parseHm(a.checkInTime))
      errors.push(fe('checkOutTime', 'Check-out must not be after check-in'));
    const okN = (n: number | null) =>
      n !== null && Number.isInteger(n) && n >= LIMITS.nightsMin && n <= LIMITS.nightsMax;
    if (!okN(a.minNights) || !okN(a.maxNights) || a.minNights! > a.maxNights!)
      errors.push(fe('maxNights', '1 ≤ minimum nights ≤ maximum nights ≤ 30'));
  }
  return errors;
}

// ------------------------------------------------------------------ BR-18-7 rules
export const isDefaultTiers = (tiers: CancellationTier[]): boolean =>
  tiers.length === 1 &&
  tiers[0]!.minHoursBefore === 0 &&
  rateUnits(tiers[0]!.refundPct) === rateUnits(DEFAULT_TIERS[0].refundPct);

/** BR-18-7 (8.3): every rule check, including the ones crossing to the amenity (PER_HOUR ⇔ FREE_DURATION, headcount ≤ capacity). */
export function validateRules(
  r: RulesConfig,
  a: Pick<AmenityConfig, 'capacity' | 'slotModel'>,
): FieldError[] {
  const errors: FieldError[] = [];
  const rel = new Set(r.eligibleRelations);
  if (
    !r.eligibleRelations.length ||
    r.eligibleRelations.length > 3 ||
    rel.size !== r.eligibleRelations.length ||
    r.eligibleRelations.some(x => !(RELATIONS as readonly string[]).includes(x))
  )
    errors.push(fe('eligibleRelations', '1 to 3 different of OWNER, TENANT, FAMILY'));
  const intIn = (field: keyof RulesConfig, v: number | null, lo: number, hi: number, nullable = false) => {
    if (v === null) {
      if (!nullable) errors.push(fe(field, 'Required'));
      return;
    }
    if (!Number.isInteger(v) || v < lo || v > hi) errors.push(fe(field, `Between ${lo} and ${hi}`));
  };
  intIn('minNoticeMinutes', r.minNoticeMinutes, 0, LIMITS.noticeMaxMinutes);
  intIn('maxAdvanceDays', r.maxAdvanceDays, LIMITS.advanceDaysMin, LIMITS.advanceDaysMax);
  intIn('maxBookingsPerUnitPerWeek', r.maxBookingsPerUnitPerWeek, 1, LIMITS.perWeekMax, true);
  intIn('maxBookingsPerUnitPerMonth', r.maxBookingsPerUnitPerMonth, 1, LIMITS.perMonthMax, true);
  intIn('maxActiveBookingsPerUnit', r.maxActiveBookingsPerUnit, 1, LIMITS.activeMax, true);
  intIn('maxHeadcountPerBooking', r.maxHeadcountPerBooking, 1, a.capacity, true);
  intIn('memberRatePaise', r.memberRatePaise, 0, LIMITS.rateMaxPaise);
  intIn('guestRatePaise', r.guestRatePaise, 0, LIMITS.rateMaxPaise);
  intIn('cancelCutoffMinutes', r.cancelCutoffMinutes, 0, LIMITS.cutoffMaxMinutes);
  if (r.pricingModel === 'FREE' && (r.memberRatePaise !== 0 || r.guestRatePaise !== 0))
    errors.push(fe('memberRatePaise', 'Free amenities have no rates'));
  if (r.pricingModel === 'PER_HOUR' && a.slotModel !== 'FREE_DURATION')
    errors.push(fe('pricingModel', 'Per hour pricing needs free duration booking'));
  if (
    !PCT.test(r.weekendSurchargePct) ||
    rateUnits(r.weekendSurchargePct) > rateUnits(String(LIMITS.surchargeMaxPct))
  )
    errors.push(fe('weekendSurchargePct', '0.0000 to 200.0000'));
  if (
    r.depositPaise !== 0 &&
    (r.depositPaise < LIMITS.depositMinPaise ||
      r.depositPaise > LIMITS.depositMaxPaise ||
      !Number.isInteger(r.depositPaise))
  )
    errors.push(fe('depositPaise', '0, or 100 to 10,000,000 paise'));
  if (r.depositPaise > 0 && r.paymentMode !== 'PAY_NOW')
    errors.push(fe('paymentMode', 'A deposit needs pay now'));
  if (r.paymentMode === 'NONE' && (r.pricingModel !== 'FREE' || r.depositPaise > 0))
    errors.push(fe('paymentMode', 'Choose pay now or charge to flat for a paid amenity'));
  // tiers
  const t = r.cancellationTiers;
  if (t.length < LIMITS.tiersMin || t.length > LIMITS.tiersMax)
    errors.push(fe('cancellationTiers', '1 to 5 tiers'));
  t.forEach((x, i) => {
    if (!Number.isInteger(x.minHoursBefore) || x.minHoursBefore < 0 || x.minHoursBefore > LIMITS.tierHoursMax)
      errors.push(fe(`cancellationTiers[${i}].minHoursBefore`, 'Whole hours, 0 to 720'));
    if (!PCT.test(x.refundPct) || rateUnits(x.refundPct) > rateUnits('100'))
      errors.push(fe(`cancellationTiers[${i}].refundPct`, '0.0000 to 100.0000'));
    const prev = t[i - 1];
    if (prev) {
      if (x.minHoursBefore >= prev.minHoursBefore)
        errors.push(fe(`cancellationTiers[${i}].minHoursBefore`, 'Hours must go down the list'));
      if (
        PCT.test(x.refundPct) &&
        PCT.test(prev.refundPct) &&
        rateUnits(x.refundPct) > rateUnits(prev.refundPct)
      )
        errors.push(fe(`cancellationTiers[${i}].refundPct`, 'Refund cannot grow down the list'));
    }
  });
  if (t.length && t[t.length - 1]!.minHoursBefore !== 0)
    errors.push(fe(`cancellationTiers[${t.length - 1}].minHoursBefore`, 'The last tier starts at 0 hours'));
  if (r.termsText !== null && r.termsText.length > LIMITS.termsMax)
    errors.push(fe('termsText', 'At most 2000 characters'));
  return errors;
}

/** Section 2.2: the entitlement keys a catalogue plus rules combination needs (beyond `amenities.amenity_catalogue`). */
export function featureKeysFor(
  a: Pick<AmenityConfig, 'slotModel' | 'bookingMode'> | null,
  r: RulesConfig | null,
): AmenityEntitlement[] {
  const keys = new Set<AmenityEntitlement>();
  if (a) {
    if (a.slotModel !== 'FREE_DURATION') keys.add(ENT.slotTypes);
    if (a.slotModel === 'NIGHTLY') keys.add(ENT.nightly);
    if (a.bookingMode === 'SHARED') keys.add(ENT.sharedMode);
  }
  if (r) {
    if (r.pricingModel !== 'FREE') keys.add(ENT.pricing);
    if (rateUnits(r.weekendSurchargePct) > 0n) keys.add(ENT.peakPricing);
    if (r.depositPaise > 0) keys.add(ENT.deposits);
    if (r.requiresApproval) keys.add(ENT.approval);
    if (!isDefaultTiers(r.cancellationTiers)) keys.add(ENT.cancellation);
    if (
      r.maxBookingsPerUnitPerWeek !== null ||
      r.maxBookingsPerUnitPerMonth !== null ||
      r.maxActiveBookingsPerUnit !== null ||
      r.maxHeadcountPerBooking !== null
    )
      keys.add(ENT.limits);
    if (r.waitlistEnabled) keys.add(ENT.waitlist);
  }
  return [...keys];
}

// ------------------------------------------------------------------ BR-18-10 times
const slotErr = (msg: string) => new UnprocessableError(ERR.slotInvalid, msg, [fe('startTime', msg)]);
/** Fixed slots defined for a weekday, in start order (BR-18-4). */
export function fixedSlotsOn(slots: FixedSlot[] | null, day: number): FixedSlot[] {
  return (slots ?? []).filter(s => s.days.includes(day)).sort((x, y) => parseHm(x.start) - parseHm(y.start));
}
/**
 * BR-18-10: turns the request into UTC times with the society zone. Throws `422 BOOKING_SLOT_INVALID` (not a defined slot, not aligned, a wall time
 * that does not exist on a DST day), `BOOKING_OUTSIDE_HOURS`, `BOOKING_DURATION_INVALID`.
 */
export function resolveTimes(a: AmenityConfig, req: SlotRequest, tz = DEFAULT_TZ): ResolvedTimes {
  const date = req.date;
  const day = weekdayOf(date);
  const at = (d: string, minutes: number) => {
    const x = localToUtc(d, minutes, tz);
    if (!x) throw slotErr('This time does not exist on that day (clock change)');
    return x;
  };
  if (a.slotModel === 'NIGHTLY') {
    const n = req.nights;
    if (
      n === undefined ||
      !Number.isInteger(n) ||
      n < (a.minNights ?? 1) ||
      n > (a.maxNights ?? LIMITS.nightsMax)
    )
      throw new UnprocessableError(ERR.durationInvalid, `Stay ${a.minNights} to ${a.maxNights} nights`, [
        fe('nights', `${a.minNights} to ${a.maxNights}`),
      ]);
    const startAt = at(date, parseHm(a.checkInTime!));
    const endAt = at(addDaysYmd(date, n), parseHm(a.checkOutTime!));
    return {
      localDate: date,
      startAt,
      endAt,
      blockEndAt: endAt,
      slotLabel: `${n} night${n === 1 ? '' : 's'}`,
      nights: n,
      durationMinutes: Math.round((endAt.getTime() - startAt.getTime()) / MIN),
      unitDates: Array.from({ length: n }, (_, i) => addDaysYmd(date, i)),
    };
  }
  if (!isHm(req.startTime) || !isHm(req.endTime, true)) throw slotErr('Pick a start and end time');
  const st = parseHm(req.startTime);
  const en = parseHm(req.endTime);
  if (st >= en) throw slotErr('The start must be before the end');
  let label: string;
  if (a.slotModel === 'FIXED_SLOTS') {
    const slot = fixedSlotsOn(a.fixedSlots, day).find(s => parseHm(s.start) === st && parseHm(s.end) === en);
    if (!slot) throw slotErr('Not a slot of this amenity on that day');
    label = slot.label ?? rangeLabel(fmtHm(st), fmtHm(en));
  } else {
    const g = a.slotGranularityMinutes ?? 30;
    if (st % g !== 0 || en % g !== 0) throw slotErr(`Times must be on ${g}-minute steps`);
    const h = hoursOn(a.openingHours, day);
    if (!h || st < h.open || en > h.close)
      throw new UnprocessableError(ERR.outsideHours, 'Outside the opening hours', [
        fe('startTime', h ? `Open ${fmtHm(h.open)}–${fmtHm(h.close)}` : 'Closed that day'),
      ]);
    const dur = en - st;
    if (dur < (a.minDurationMinutes ?? 0) || dur > (a.maxDurationMinutes ?? LIMITS.durationMax))
      throw new UnprocessableError(ERR.durationInvalid, 'Duration outside the allowed range', [
        fe('endTime', `${a.minDurationMinutes} to ${a.maxDurationMinutes} minutes`),
      ]);
    label = rangeLabel(fmtHm(st), fmtHm(en));
  }
  const startAt = at(date, st);
  const endAt = at(date, en);
  const buffer = a.bookingMode === 'EXCLUSIVE' ? a.bufferMinutes : 0;
  return {
    localDate: date,
    startAt,
    endAt,
    blockEndAt: new Date(endAt.getTime() + buffer * MIN),
    slotLabel: label,
    nights: null,
    durationMinutes: Math.round((endAt.getTime() - startAt.getTime()) / MIN),
    unitDates: [date],
  };
}

/** BR-18-8: whether an existing booking still fits the (edited) hours, slots and model, for `affectedFutureBookings`. */
export function fitsConfig(
  a: AmenityConfig,
  b: { startAt: Date; endAt: Date; localDate: string; nights: number | null },
  tz = DEFAULT_TZ,
): boolean {
  if (a.slotModel === 'NIGHTLY') return b.nights !== null;
  const s = toLocal(b.startAt, tz);
  const e = toLocal(b.endAt, tz);
  const st = s.minutes;
  const en = e.date === s.date ? e.minutes : 1440;
  const day = weekdayOf(s.date);
  if (a.slotModel === 'FIXED_SLOTS')
    return fixedSlotsOn(a.fixedSlots, day).some(x => parseHm(x.start) === st && parseHm(x.end) === en);
  const h = hoursOn(a.openingHours, day);
  return !!h && st >= h.open && en <= h.close;
}

// ------------------------------------------------------------------ BR-18-11 window, BR-18-12 headcount
/** BR-18-11: notice and advance window. `override` (BR-18-33) skips both. */
export function assertWindow(
  startAt: Date,
  localDate: string,
  r: Pick<RulesConfig, 'minNoticeMinutes' | 'maxAdvanceDays'>,
  now: Date,
  tz = DEFAULT_TZ,
  override = false,
): void {
  if (startAt.getTime() <= now.getTime())
    throw new UnprocessableError(ERR.noticeTooShort, 'This time has already started', [
      fe('startTime', 'In the past'),
    ]);
  if (override) return;
  if (startAt.getTime() - now.getTime() < r.minNoticeMinutes * MIN)
    throw new UnprocessableError(ERR.noticeTooShort, `Book at least ${r.minNoticeMinutes} minutes ahead`, [
      fe('startTime', `${r.minNoticeMinutes} minutes notice`),
    ]);
  if (daysBetween(todayIn(now, tz), localDate) > r.maxAdvanceDays)
    throw new UnprocessableError(ERR.tooFarAhead, `Book at most ${r.maxAdvanceDays} days ahead`, [
      fe('date', `Up to ${addDaysYmd(todayIn(now, tz), r.maxAdvanceDays)}`),
    ]);
}
/** BR-18-12 upper bound. */
export const maxHeadcount = (
  a: Pick<AmenityConfig, 'capacity'>,
  r: Pick<RulesConfig, 'maxHeadcountPerBooking'>,
): number => Math.min(a.capacity, r.maxHeadcountPerBooking ?? a.capacity);
/** The booking limits the resident picker needs (BR-18-4, BR-18-10, BR-18-12); fields of other slot models are null. */
export function bookingConstraints(a: AmenityConfig, r: RulesConfig): BookingConstraints {
  const free = a.slotModel === 'FREE_DURATION';
  const nightly = a.slotModel === 'NIGHTLY';
  return {
    slotGranularityMinutes: free ? a.slotGranularityMinutes : null,
    minDurationMinutes: free ? a.minDurationMinutes : null,
    maxDurationMinutes: free ? a.maxDurationMinutes : null,
    bufferMinutes: a.bufferMinutes,
    checkInTime: nightly ? a.checkInTime : null,
    checkOutTime: nightly ? a.checkOutTime : null,
    minNights: nightly ? a.minNights : null,
    maxNights: nightly ? a.maxNights : null,
    maxHeadcountPerBooking: r.maxHeadcountPerBooking,
    maxHeadcount: maxHeadcount(a, r),
    minNoticeMinutes: r.minNoticeMinutes,
    maxAdvanceDays: r.maxAdvanceDays,
  };
}
export function assertHeadcount(
  headcount: number,
  a: Pick<AmenityConfig, 'capacity'>,
  r: Pick<RulesConfig, 'maxHeadcountPerBooking'>,
): void {
  const mx = maxHeadcount(a, r);
  if (!Number.isInteger(headcount) || headcount < 1 || headcount > mx)
    throw new UnprocessableError(ERR.headcountInvalid, `Between 1 and ${mx} people`, [
      fe('headcount', `1 to ${mx}`),
    ]);
}

// ------------------------------------------------------------------ BR-18-13 closures
/** First blackout of this amenity (or all amenities) overlapping `[startAt, endAt)`. */
export function blackoutHit(
  spans: BlackoutSpan[],
  amenityId: number,
  startAt: Date,
  endAt: Date,
): BlackoutSpan | null {
  return (
    spans.find(
      b =>
        (b.amenityId === null || b.amenityId === amenityId) &&
        b.startAt.getTime() < endAt.getTime() &&
        b.endAt.getTime() > startAt.getTime(),
    ) ?? null
  );
}
/** `409 BOOKING_BLACKED_OUT` with the blackout title, or reason `HOLIDAY`. */
export function blackedOut(hit: BlackoutSpan | 'HOLIDAY'): AppError {
  return new AppError(
    409,
    ERR.blackedOut,
    hit === 'HOLIDAY' ? 'Closed on holidays' : `Closed: ${hit.title}`,
    [
      hit === 'HOLIDAY'
        ? { field: 'date', message: 'HOLIDAY', reason: 'HOLIDAY' }
        : { field: 'date', message: hit.title, reason: 'BLACKOUT', blackoutId: hit.id, title: hit.title },
    ],
  );
}
/** BR-18-13 holiday closure: any charged date (each night for NIGHTLY) that is a holiday. */
export const holidayHit = (
  closedOnHolidays: boolean,
  unitDates: string[],
  holidays: ReadonlySet<string>,
): boolean => closedOnHolidays && unitDates.some(d => holidays.has(d));

// ------------------------------------------------------------------ BR-18-14, BR-18-15 eligibility
/** BR-18-14: `null` when the booker may book, else the reason. Admin bookings and society bookings are not checked here. */
export function eligibilityProblem(
  r: Pick<RulesConfig, 'eligibleRelations' | 'ownerOfRentedUnitCanBook'>,
  facts: Pick<BookerFacts, 'relation' | 'occupancy'>,
): 'NO_LINK' | 'RELATION' | 'RENTED_OWNER' | null {
  if (!facts.relation || facts.relation === 'STAFF') return 'NO_LINK';
  if (!(r.eligibleRelations as readonly string[]).includes(facts.relation)) return 'RELATION';
  if (facts.relation === 'OWNER' && facts.occupancy === 'RENTED' && !r.ownerOfRentedUnitCanBook)
    return 'RENTED_OWNER';
  return null;
}
const ELIGIBLE_TEXT = {
  NO_LINK: 'You are not a resident of this flat',
  RELATION: 'Your relation to the flat cannot book this amenity',
  RENTED_OWNER: 'Owners of a rented flat cannot book this amenity',
} as const;
export const eligibilityText = (reason: keyof typeof ELIGIBLE_TEXT): string => ELIGIBLE_TEXT[reason];
export function assertEligible(
  r: Pick<RulesConfig, 'eligibleRelations' | 'ownerOfRentedUnitCanBook'>,
  facts: BookerFacts,
): void {
  if (facts.bookedFor === 'SOCIETY' || facts.isAdmin) return;
  const p = eligibilityProblem(r, facts);
  if (p)
    throw new UnprocessableError(ERR.notEligible, eligibilityText(p), [
      { field: 'unitId', message: p, reason: p },
    ]);
}
export function assertGuest(r: Pick<RulesConfig, 'guestBookingAllowed'>, isForGuests: boolean): void {
  if (isForGuests && !r.guestBookingAllowed)
    throw new UnprocessableError(ERR.guestRateNotAllowed, 'Guest bookings are not allowed here', [
      fe('isForGuests', 'Not allowed'),
    ]);
}

// ------------------------------------------------------------------ BR-18-16, BR-18-17 limits
/** BR-18-16 counting windows of a booking date (week Monday–Sunday and calendar month, society local). */
export const limitWindows = (localDate: string) => ({
  week: weekBounds(localDate),
  month: monthBounds(localDate),
});
/** BR-18-16: builds the quote's `limits` view and throws `422 BOOKING_LIMIT_REACHED` (`{ limit, used, period }`) unless `override`. */
export function checkLimits(
  r: Pick<
    RulesConfig,
    'maxBookingsPerUnitPerWeek' | 'maxBookingsPerUnitPerMonth' | 'maxActiveBookingsPerUnit'
  >,
  used: { week: number; month: number; active: number },
  override = false,
): LimitsView {
  const view: LimitsView = {
    week:
      r.maxBookingsPerUnitPerWeek === null ? null : { limit: r.maxBookingsPerUnitPerWeek, used: used.week },
    month:
      r.maxBookingsPerUnitPerMonth === null
        ? null
        : { limit: r.maxBookingsPerUnitPerMonth, used: used.month },
    active:
      r.maxActiveBookingsPerUnit === null ? null : { limit: r.maxActiveBookingsPerUnit, used: used.active },
  };
  if (override) return view;
  for (const period of ['week', 'month', 'active'] as const) {
    const u = view[period];
    if (u && u.used >= u.limit)
      throw new UnprocessableError(ERR.limitReached, `Limit reached: ${u.used} of ${u.limit} (${period})`, [
        {
          field: 'period',
          message: period.toUpperCase(),
          limit: u.limit,
          used: u.used,
          period: period.toUpperCase(),
        },
      ]);
  }
  return view;
}
/** BR-18-17: waitlist rows of the flat across amenities (`max` 0 disables waitlists). */
export function assertWaitlistRoom(waitlistedForUnit: number, max: number): void {
  if (max === 0)
    throw new UnprocessableError(ERR.waitlistDisabled, 'Waitlists are switched off', [
      fe('joinWaitlist', 'Off'),
    ]);
  if (waitlistedForUnit >= max)
    throw new UnprocessableError(ERR.waitlistLimitReached, `At most ${max} waitlist places per flat`, [
      { field: 'joinWaitlist', message: String(max), limit: max, used: waitlistedForUnit },
    ]);
}

// ------------------------------------------------------------------ BR-18-18, BR-18-19 price
/**
 * BR-18-18 fee in paise. `holidays` holds the module 08 holiday dates of the charged units. SOCIETY bookings are free (BR-18-26).
 * PER_HOUR: base = roundHalfUp(rate × minutes ÷ 60), one charged unit (the booking date). PER_SLOT: rate per slot / night / booking.
 * SHARED multiplies the unit price by the headcount. Surcharge per charged unit on Saturday, Sunday or a holiday.
 */
export function computePrice(
  a: Pick<AmenityConfig, 'slotModel' | 'bookingMode'>,
  r: Pick<RulesConfig, 'pricingModel' | 'memberRatePaise' | 'guestRatePaise' | 'weekendSurchargePct'>,
  times: Pick<ResolvedTimes, 'durationMinutes' | 'unitDates' | 'nights'>,
  o: { isForGuests: boolean; headcount: number; bookedFor: BookedFor; holidays: ReadonlySet<string> },
): PriceResult {
  const rateType = o.isForGuests ? 'GUEST' : 'MEMBER';
  const ratePaise = o.isForGuests ? r.guestRatePaise : r.memberRatePaise;
  const unitLabel =
    r.pricingModel === 'PER_HOUR'
      ? 'hour'
      : a.slotModel === 'NIGHTLY'
        ? 'night'
        : a.slotModel === 'FIXED_SLOTS'
          ? 'slot'
          : 'booking';
  const zero = (units: number): PriceResult => ({
    rateType,
    ratePaise: o.bookedFor === 'SOCIETY' ? 0 : ratePaise,
    units,
    unitLabel,
    baseFeePaise: 0,
    surchargePaise: 0,
    surchargeUnits: 0,
    feePaise: 0,
  });
  if (o.bookedFor === 'SOCIETY' || r.pricingModel === 'FREE') return zero(times.nights ?? 1);
  const peak = (d: string) => isWeekend(d) || o.holidays.has(d);
  const people = a.bookingMode === 'SHARED' ? o.headcount : 1;
  if (r.pricingModel === 'PER_HOUR') {
    const base = roundHalfUp(BigInt(ratePaise) * BigInt(times.durationMinutes) * BigInt(people), 60);
    const date = times.unitDates[0]!;
    const surcharge = peak(date) ? percentOf(base, r.weekendSurchargePct) : 0;
    return {
      rateType,
      ratePaise,
      units: times.durationMinutes / 60,
      unitLabel,
      baseFeePaise: base,
      surchargePaise: surcharge,
      surchargeUnits: surcharge > 0 ? 1 : 0,
      feePaise: base + surcharge,
    };
  }
  const unitPrice = ratePaise * people;
  const dates = a.slotModel === 'NIGHTLY' ? times.unitDates : times.unitDates.slice(0, 1);
  let surcharge = 0;
  let surchargeUnits = 0;
  for (const d of dates)
    if (peak(d)) {
      const s = percentOf(unitPrice, r.weekendSurchargePct);
      surcharge += s;
      if (s > 0) surchargeUnits += 1;
    }
  const base = unitPrice * dates.length;
  return {
    rateType,
    ratePaise,
    units: dates.length,
    unitLabel,
    baseFeePaise: base,
    surchargePaise: surcharge,
    surchargeUnits,
    feePaise: base + surcharge,
  };
}
/** BR-18-19 GST estimate shown on the quote: 2 × roundHalfUp(fee × 9 %), only when module 11 `billing.applyGst` is on. */
export const gstEstimate = (feePaise: number, applyGst: boolean): number =>
  applyGst ? 2 * percentOf(feePaise, 9) : 0;
/** 7.4 `priceSnapshot`. */
export function priceSnapshot(
  p: PriceResult,
  r: Pick<RulesConfig, 'weekendSurchargePct' | 'cancellationTiers' | 'cancelCutoffMinutes'>,
  gstEstimatePaise: number,
): PriceSnapshot {
  return {
    units: p.units,
    unitLabel: p.unitLabel,
    surchargePct: r.weekendSurchargePct,
    surchargeUnits: p.surchargeUnits,
    cancellationTiers: r.cancellationTiers.map(t => ({ ...t })),
    cancelCutoffMinutes: r.cancelCutoffMinutes,
    gstEstimatePaise,
  };
}

// ------------------------------------------------------------------ BR-18-21, BR-18-22 occupancy (run under the amenity lock)
const isActive = (s: BookingStatus) => ACTIVE_STATUSES.includes(s);
/** BR-18-21: the first active exclusive booking overlapping `[startAt, blockEndAt)` (back-to-back allowed when the gap equals the buffer). */
export function overlapConflict(
  occ: Occupancy[],
  startAt: Date,
  blockEndAt: Date,
  ignoreId?: number,
): Occupancy | null {
  return (
    occ.find(
      o =>
        o.id !== ignoreId &&
        isActive(o.status) &&
        o.startAt.getTime() < blockEndAt.getTime() &&
        o.blockEndAt.getTime() > startAt.getTime(),
    ) ?? null
  );
}
/** BR-18-22: places left in a shared slot (same start and end). */
export function sharedRemaining(
  occ: Occupancy[],
  startAt: Date,
  endAt: Date,
  capacity: number,
  ignoreId?: number,
): number {
  const used = occ
    .filter(
      o =>
        o.id !== ignoreId &&
        isActive(o.status) &&
        o.startAt.getTime() === startAt.getTime() &&
        o.endAt.getTime() === endAt.getTime(),
    )
    .reduce((s, o) => s + o.headcount, 0);
  return Math.max(0, capacity - used);
}
export const slotTaken = (waitlistAllowed: boolean): AppError =>
  new AppError(409, ERR.slotTaken, 'This time is already booked', [
    { field: 'startTime', message: 'Taken', waitlistAllowed },
  ]);
export const capacityFull = (remaining: number, waitlistAllowed: boolean): AppError =>
  new AppError(409, ERR.capacityFull, remaining ? `Only ${remaining} places left` : 'This slot is full', [
    { field: 'headcount', message: String(remaining), remaining, waitlistAllowed },
  ]);
/** BR-18-21/22 together: throws the right 409 or returns. */
export function assertFree(
  mode: 'EXCLUSIVE' | 'SHARED',
  occ: Occupancy[],
  t: Pick<ResolvedTimes, 'startAt' | 'endAt' | 'blockEndAt'>,
  headcount: number,
  capacity: number,
  waitlistAllowed: boolean,
  ignoreId?: number,
): void {
  if (mode === 'EXCLUSIVE') {
    if (overlapConflict(occ, t.startAt, t.blockEndAt, ignoreId)) throw slotTaken(waitlistAllowed);
    return;
  }
  const left = sharedRemaining(occ, t.startAt, t.endAt, capacity, ignoreId);
  if (headcount > left) throw capacityFull(left, waitlistAllowed);
}
/** BR-18-23: MySQL duplicate key on `uq_bookings_exclusive_slot` → `409 BOOKING_SLOT_TAKEN`. */
export function isExclusiveSlotDup(err: unknown): boolean {
  const e = err as {
    name?: string;
    original?: { code?: string; sqlMessage?: string };
    parent?: { code?: string; sqlMessage?: string };
  };
  const o = e?.original ?? e?.parent;
  return o?.code === 'ER_DUP_ENTRY' && /uq_bookings_exclusive_slot/.test(o.sqlMessage ?? '');
}

// ------------------------------------------------------------------ BR-18-25 … BR-18-30 lifecycle
/** BR-18-26: payment mode snapshotted on the booking (admin flat bookings charge to the flat; society bookings pay nothing). */
export function bookingPaymentMode(
  rulesMode: PaymentMode,
  o: { isAdmin: boolean; bookedFor: BookedFor },
): PaymentMode {
  if (o.bookedFor === 'SOCIETY') return 'NONE';
  if (o.isAdmin) return 'CHARGE_TO_UNIT';
  return rulesMode;
}
/** BR-18-26 amount due now, before the invoices exist (fee + deposit for PAY_NOW; nothing otherwise). */
export function dueNowPaise(mode: PaymentMode, feePaise: number, depositPaise: number): number {
  return mode === 'PAY_NOW' ? feePaise + depositPaise : 0;
}
/** BR-18-25 activation target. Admin bookings never need approval. */
export function activationTarget(o: {
  requiresApproval: boolean;
  isAdmin: boolean;
  dueNowPaise: number;
}): 'PENDING_APPROVAL' | 'HELD' | 'CONFIRMED' {
  if (o.requiresApproval && !o.isAdmin) return 'PENDING_APPROVAL';
  if (o.dueNowPaise > 0) return 'HELD';
  return 'CONFIRMED';
}
/** BR-18-30 approval outcome: HELD/PAYMENT when money is due now, else CONFIRMED (CHARGE_TO_UNIT also creates the fee invoice). */
export const approvalTarget = (
  mode: PaymentMode,
  feePaise: number,
  depositPaise: number,
): 'HELD' | 'CONFIRMED' => (dueNowPaise(mode, feePaise, depositPaise) > 0 ? 'HELD' : 'CONFIRMED');
const minDate = (a: Date, b: Date): Date => (a.getTime() <= b.getTime() ? a : b);
/** BR-18-25 approval request expiry: min(now + approvalHoldHours, startAt). */
export const approvalExpiresAt = (now: Date, hours: number, startAt: Date): Date =>
  minDate(new Date(now.getTime() + hours * HOUR), startAt);
/** BR-18-25 payment hold: now + paymentHoldMinutes. */
export const paymentHoldUntil = (now: Date, minutes: number): Date => new Date(now.getTime() + minutes * MIN);
/** BR-18-30 approved payment hold: min(now + approvedPaymentHoldHours, startAt). */
export const approvedHoldUntil = (now: Date, hours: number, startAt: Date): Date =>
  minDate(new Date(now.getTime() + hours * HOUR), startAt);
/** BR-18-43 offer hold: min(now + waitlistOfferMinutes, startAt − minNotice). */
export const offerHoldUntil = (
  now: Date,
  offerMinutes: number,
  startAt: Date,
  minNoticeMinutes: number,
): Date =>
  minDate(new Date(now.getTime() + offerMinutes * MIN), new Date(startAt.getTime() - minNoticeMinutes * MIN));
/** BR-18-43 / 9.1: a waitlisted row whose `startAt − minNotice` has passed expires in the hold sweep. */
export const waitlistStale = (startAt: Date, minNoticeMinutes: number, now: Date): boolean =>
  startAt.getTime() - minNoticeMinutes * MIN <= now.getTime();
/** BR-18-27 `expiresInMinutes` of the payment order: clamp(ceil((holdExpiresAt − now) ÷ 60 s), 5, 1440). */
export function orderExpiryMinutes(holdExpiresAt: Date, now: Date): number {
  const m = Math.ceil((holdExpiresAt.getTime() - now.getTime()) / MIN);
  return Math.min(LIMITS.orderExpiryMaxMinutes, Math.max(LIMITS.orderExpiryMinMinutes, m));
}
/** BR-18-27 checkout guard: HELD with reason PAYMENT and not past its hold. */
export function assertPayable(
  status: BookingStatus,
  holdReason: HoldReason | null,
  holdExpiresAt: Date | null,
  now: Date,
): void {
  if (status !== 'HELD' || holdReason !== 'PAYMENT') throw invalidState('booking', status, 'PAY');
  if (!holdExpiresAt || holdExpiresAt.getTime() <= now.getTime())
    throw new ConflictError(ERR.holdExpired, 'This hold has expired. Book again.');
}
/** BR-18-44 accept-offer guard. */
export function assertOfferOpen(
  status: BookingStatus,
  holdReason: HoldReason | null,
  holdExpiresAt: Date | null,
  now: Date,
): void {
  if (status !== 'HELD' || holdReason !== 'OFFER') throw invalidState('booking', status, 'ACCEPT_OFFER');
  if (!holdExpiresAt || holdExpiresAt.getTime() <= now.getTime())
    throw new ConflictError(ERR.holdExpired, 'This offer has expired');
}
/** BR-18-28: paid when every non-null invoice has nothing outstanding and is not cancelled. */
export const invoicesPaid = (invoices: ({ outstandingPaise: number; status: string } | null)[]): boolean =>
  invoices.every(i => i === null || (i.outstandingPaise === 0 && i.status !== 'CANCELLED'));
/**
 * BR-18-29 hold sweep decision for one HELD booking past its hold. OFFER → EXPIRE. PAYMENT: paid → CONFIRM; no order or a dead order → EXPIRE;
 * a live order (CREATED, ATTEMPTED) → WAIT (WAIT_WARN after 60 minutes past the hold).
 */
export function holdSweepDecision(o: {
  holdReason: HoldReason;
  holdExpiresAt: Date;
  paid: boolean;
  orderStatus: string | null;
  now: Date;
}): 'EXPIRE' | 'CONFIRM' | 'WAIT' | 'WAIT_WARN' | 'NONE' {
  if (o.holdExpiresAt.getTime() > o.now.getTime()) return 'NONE';
  if (o.holdReason === 'OFFER') return 'EXPIRE';
  if (o.paid) return 'CONFIRM';
  if (o.orderStatus === null || ['EXPIRED', 'CANCELLED', 'FAILED'].includes(o.orderStatus)) return 'EXPIRE';
  return o.now.getTime() - o.holdExpiresAt.getTime() > LIMITS.holdWaitWarnMinutes * MIN
    ? 'WAIT_WARN'
    : 'WAIT';
}

// ------------------------------------------------------------------ BR-18-31 dues
/** BR-18-31: whether the dues check applies. */
export const duesCheckApplies = (o: {
  enabled: boolean;
  exempt: boolean;
  bookedFor: BookedFor;
  override: boolean;
}): boolean => o.enabled && !o.exempt && o.bookedFor === 'UNIT' && !o.override;
export function assertDues(balancePaise: number, thresholdPaise: number): void {
  if (balancePaise > thresholdPaise)
    throw new UnprocessableError(ERR.duesPending, 'Booking unavailable: dues pending', [
      { field: 'balancePaise', message: String(balancePaise), balancePaise },
    ]);
}

// ------------------------------------------------------------------ BR-18-32 … BR-18-34 cancellation
/** BR-18-32: refund percent of the first tier with `hoursBefore ≥ minHoursBefore` (hours not rounded); after the start `0.0000`. */
export function refundPctFor(tiers: CancellationTier[], startAt: Date, now: Date): string {
  const hoursBefore = (startAt.getTime() - now.getTime()) / HOUR;
  const tier = tiers.find(t => hoursBefore >= t.minHoursBefore);
  return tier ? tier.refundPct : '0.0000';
}
/**
 * BR-18-32/33 (8.14): who may cancel what and at which percent. Throws `409 INVALID_STATE` (final, CHECKED_IN, CONFIRMED after start for residents
 * or after end for admins, anything after start for residents) or `422 BOOKING_CANCEL_WINDOW_CLOSED` (inside the cut-off).
 */
export function cancelPlan(o: {
  status: BookingStatus;
  source: CancelSource;
  refundMode?: RefundMode;
  tiers: CancellationTier[];
  cancelCutoffMinutes: number;
  startAt: Date;
  endAt: Date;
  now: Date;
}): { refundPct: string } {
  if (!['WAITLISTED', 'PENDING_APPROVAL', 'HELD', 'CONFIRMED'].includes(o.status))
    throw invalidState('booking', o.status, 'CANCEL');
  const t = o.now.getTime();
  if (o.source === 'RESIDENT') {
    if (t >= o.startAt.getTime()) throw invalidState('booking', o.status, 'CANCEL');
    if (o.status !== 'CONFIRMED') return { refundPct: '100.0000' };
    if (t > o.startAt.getTime() - o.cancelCutoffMinutes * MIN)
      throw new UnprocessableError(ERR.cancelWindowClosed, 'Too late to cancel this booking', [
        {
          field: 'startAt',
          message: `${o.cancelCutoffMinutes} minutes before the start`,
          cutoffMinutes: o.cancelCutoffMinutes,
        },
      ]);
    return { refundPct: refundPctFor(o.tiers, o.startAt, o.now) };
  }
  if (o.status === 'CONFIRMED' && t >= o.endAt.getTime()) throw invalidState('booking', o.status, 'CANCEL');
  if (o.source === 'ADMIN' && o.refundMode === 'POLICY' && o.status === 'CONFIRMED')
    return { refundPct: refundPctFor(o.tiers, o.startAt, o.now) };
  return { refundPct: '100.0000' };
}
/** BR-18-34 money plan of a cancel or an expiry. */
export function cancelMoneyPlan(o: {
  refundPct: string;
  chargeInvoiceId: number | null;
  depositId: number | null;
  depositStatus: BookingDepositStatus;
  paidAt: Date | null;
}): { creditFee: boolean; cancelDeposit: boolean; depositNote: string | null } {
  const creditFee = !!o.chargeInvoiceId && rateUnits(o.refundPct) > 0n;
  const cancelDeposit = !!o.depositId && o.depositStatus === 'AWAITING_PAYMENT' && !o.paidAt;
  const depositNote =
    o.depositStatus === 'HELD'
      ? 'Deposit refund will be raised by the settlement job'
      : cancelDeposit
        ? 'Deposit request cancelled'
        : null;
  return { creditFee, cancelDeposit, depositNote };
}
/** 8.11 refund preview: the credit of a cancel now (`percentOf(chargeTotal, pct)`, informational; module 11 computes the real note). */
export const creditPreview = (chargeTotalPaise: number, refundPct: string): number =>
  percentOf(chargeTotalPaise, refundPct);

// ------------------------------------------------------------------ BR-18-36 … BR-18-38 check-in, no-show, completion
/** BR-18-36 window: `[startAt − early, endAt)`. */
export const checkInWindow = (startAt: Date, endAt: Date, earlyMinutes: number) => ({
  from: new Date(startAt.getTime() - earlyMinutes * MIN),
  until: endAt,
});
/** BR-18-36: `422 CHECKIN_WINDOW_CLOSED` with `allowedFrom` outside the window. */
export function assertCheckInWindow(startAt: Date, endAt: Date, earlyMinutes: number, now: Date): void {
  const w = checkInWindow(startAt, endAt, earlyMinutes);
  if (now.getTime() < w.from.getTime() || now.getTime() >= w.until.getTime())
    throw new UnprocessableError(ERR.checkinWindowClosed, 'Check-in is not open now', [
      {
        field: 'allowedFrom',
        message: w.from.toISOString(),
        allowedFrom: w.from.toISOString(),
        allowedUntil: w.until.toISOString(),
      },
    ]);
}
/** BR-18-37 job: CONFIRMED, check-in required, `now ≥ min(startAt + N, endAt)`. */
export function noShowDue(o: {
  status: BookingStatus;
  checkInRequired: boolean;
  startAt: Date;
  endAt: Date;
  now: Date;
  afterMinutes: number;
}): boolean {
  if (o.status !== 'CONFIRMED' || !o.checkInRequired) return false;
  const at = Math.min(o.startAt.getTime() + o.afterMinutes * MIN, o.endAt.getTime());
  return o.now.getTime() >= at;
}
/** BR-18-37 staff no-show: `now ≥ startAt`. */
export const manualNoShowAllowed = (startAt: Date, now: Date): boolean => now.getTime() >= startAt.getTime();
/** BR-18-38 job: CHECKED_IN past the end, or CONFIRMED past the end without check-in. */
export function completionDue(o: {
  status: BookingStatus;
  checkInRequired: boolean;
  endAt: Date;
  now: Date;
}): boolean {
  if (o.endAt.getTime() > o.now.getTime()) return false;
  return o.status === 'CHECKED_IN' || (o.status === 'CONFIRMED' && !o.checkInRequired);
}

// ------------------------------------------------------------------ BR-18-39, BR-18-40 damage and deposit
/** BR-18-39 window: until `endAt + damageReportDays`. */
export function assertDamageWindow(endAt: Date, days: number, now: Date): void {
  if (now.getTime() > endAt.getTime() + days * 86_400_000)
    throw new UnprocessableError(
      ERR.damageWindowClosed,
      `Damage can be recorded up to ${days} days after use`,
      [fe('amountPaise', 'Too late')],
    );
}
export function assertDamageAmount(amountPaise: number, proposedPaise: number): void {
  if (!Number.isInteger(amountPaise) || amountPaise < LIMITS.damageMinPaise || amountPaise > proposedPaise)
    throw new UnprocessableError(ERR.damageAmountInvalid, 'Charge between ₹1 and the recorded amount', [
      { field: 'amountPaise', message: `100 to ${proposedPaise}`, max: proposedPaise },
    ]);
}
/** BR-18-39 deposit held: `depositPaise` for a HELD deposit with no earlier settlement, else 0. */
export const depositHeldPaise = (b: {
  depositStatus: BookingDepositStatus;
  depositSettleRequestedAt: Date | null;
  depositPaise: number;
}): number => (b.depositStatus === 'HELD' && !b.depositSettleRequestedAt ? b.depositPaise : 0);
/** BR-18-39 split: deduction = min(charged, held), the rest is billed (`AMENITY_DAMAGE`). Example 700000 / 500000 → 500000 + 200000. */
export const damageSplit = (chargedPaise: number, heldPaise: number) => {
  const deductedPaise = Math.min(chargedPaise, heldPaise);
  return { deductedPaise, excessPaise: chargedPaise - deductedPaise };
};
/** BR-18-39: a deposit exists but is not yet HELD (or already settled) → `409 BOOKING_DEPOSIT_NOT_HELD`. */
export function assertDepositHeldForDamage(b: {
  depositId: number | null;
  depositStatus: BookingDepositStatus;
  depositSettleRequestedAt: Date | null;
}): void {
  if (b.depositId && (b.depositStatus !== 'HELD' || b.depositSettleRequestedAt))
    throw new ConflictError(ERR.depositNotHeld, 'The deposit is not held yet. Try again later.');
}
/** BR-18-40: the settlement job's filter, for one booking. */
export function settlementDue(o: {
  status: BookingStatus;
  depositStatus: BookingDepositStatus;
  depositSettleRequestedAt: Date | null;
  damageStatus: DamageStatus;
  endAt: Date;
  damageReportDays: number;
  now: Date;
}): boolean {
  if (o.depositStatus !== 'HELD' || o.depositSettleRequestedAt || o.damageStatus === 'PROPOSED') return false;
  if (SETTLE_NOW_STATUSES.includes(o.status)) return true;
  return o.status === 'COMPLETED' && o.endAt.getTime() + o.damageReportDays * 86_400_000 <= o.now.getTime();
}

// ------------------------------------------------------------------ 8.5 availability
/** 8.5: a SHARED slot is FEW_LEFT when remaining ≤ 20 % of capacity. */
export const fewLeft = (remaining: number, capacity: number): boolean =>
  remaining > 0 && remaining * 100 <= capacity * LIMITS.fewLeftPct;
/**
 * 8.5 state of one fixed slot. Order: PAST, NOT_YET_OPEN, CLOSED (holiday / hours / DST), BLACKOUT, then occupancy (SOCIETY_EVENT, BOOKED,
 * FULL, FEW_LEFT, AVAILABLE). `mine` is true when a booking of the viewer's unit holds the slot.
 */
export function fixedSlotState(o: {
  startAt: Date | null;
  endAt: Date | null;
  now: Date;
  beyondAdvance: boolean;
  closed: boolean;
  blackout: BlackoutSpan | null;
  occupancy: Occupancy[];
  mode: 'EXCLUSIVE' | 'SHARED';
  capacity: number;
  bufferMinutes: number;
  myUnitIds: readonly number[];
}): {
  state: SlotState;
  remaining: number | null;
  mine: boolean;
  title: string | null;
  holder: Occupancy | null;
} {
  const base = {
    remaining: null as number | null,
    mine: false,
    title: null as string | null,
    holder: null as Occupancy | null,
  };
  if (!o.startAt || !o.endAt) return { ...base, state: 'CLOSED' };
  if (o.startAt.getTime() <= o.now.getTime()) return { ...base, state: 'PAST' };
  if (o.beyondAdvance) return { ...base, state: 'NOT_YET_OPEN' };
  if (o.closed) return { ...base, state: 'CLOSED' };
  if (o.blackout) return { ...base, state: 'BLACKOUT', title: o.blackout.title };
  if (o.mode === 'EXCLUSIVE') {
    const blockEnd = new Date(o.endAt.getTime() + o.bufferMinutes * MIN);
    const h = overlapConflict(o.occupancy, o.startAt, blockEnd);
    if (!h) return { ...base, state: 'AVAILABLE' };
    const mine = h.unitId !== null && o.myUnitIds.includes(h.unitId);
    return { ...base, state: h.bookedFor === 'SOCIETY' ? 'SOCIETY_EVENT' : 'BOOKED', mine, holder: h };
  }
  const same = o.occupancy.filter(
    x =>
      isActive(x.status) &&
      x.startAt.getTime() === o.startAt!.getTime() &&
      x.endAt.getTime() === o.endAt!.getTime(),
  );
  const mine = same.some(x => x.unitId !== null && o.myUnitIds.includes(x.unitId));
  if (same.some(x => x.bookedFor === 'SOCIETY'))
    return { ...base, state: 'SOCIETY_EVENT', remaining: 0, mine };
  const remaining = sharedRemaining(o.occupancy, o.startAt, o.endAt, o.capacity);
  const state: SlotState =
    remaining === 0 ? 'FULL' : fewLeft(remaining, o.capacity) ? 'FEW_LEFT' : 'AVAILABLE';
  return { ...base, state, remaining, mine };
}
/** 8.5 `from` bounds: not before today − 1, not after today + maxAdvanceDays. */
export function availabilityRangeOk(
  from: string,
  days: number,
  today: string,
  maxAdvanceDays: number,
  nightly: boolean,
): boolean {
  const maxDays = nightly ? LIMITS.availabilityNightlyDaysMax : LIMITS.availabilityDaysMax;
  return (
    days >= 1 &&
    days <= maxDays &&
    daysBetween(today, from) >= -1 &&
    daysBetween(today, from) <= maxAdvanceDays
  );
}

// ------------------------------------------------------------------ 8.10 allowedActions
/**
 * 8.10 `allowedActions` of the admin drawer for a booking at `now` (permissions are applied by the caller: CANCEL … RELEASE_DEPOSIT need
 * `amenities.bookings.edit`, DECIDE_DAMAGE needs `amenities.bookings.approve` and a different user than the recorder).
 */
export function allowedActions(
  b: {
    status: BookingStatus;
    startAt: Date;
    endAt: Date;
    checkInRequired?: boolean;
    depositStatus: BookingDepositStatus;
    depositSettleRequestedAt: Date | null;
    damageStatus: DamageStatus;
  },
  now: Date,
  s: { checkInEarlyMinutes: number; damageReportDays: number },
): BookingAction[] {
  const out: BookingAction[] = [];
  const t = now.getTime();
  if (
    ['WAITLISTED', 'PENDING_APPROVAL', 'HELD'].includes(b.status) ||
    (b.status === 'CONFIRMED' && t < b.endAt.getTime())
  )
    out.push('CANCEL');
  if (b.status === 'CONFIRMED') {
    const w = checkInWindow(b.startAt, b.endAt, s.checkInEarlyMinutes);
    if (t >= w.from.getTime() && t < w.until.getTime()) out.push('CHECK_IN');
    if (manualNoShowAllowed(b.startAt, now)) out.push('NO_SHOW');
  }
  if (b.status === 'CHECKED_IN') out.push('CHECK_OUT');
  if (
    (b.status === 'CHECKED_IN' || b.status === 'COMPLETED') &&
    b.damageStatus === 'NONE' &&
    t <= b.endAt.getTime() + s.damageReportDays * 86_400_000
  )
    out.push('RECORD_DAMAGE');
  if (b.damageStatus === 'PROPOSED') out.push('DECIDE_DAMAGE');
  if (
    ['COMPLETED', 'NO_SHOW', 'CANCELLED', 'REJECTED', 'EXPIRED'].includes(b.status) &&
    b.depositStatus === 'HELD' &&
    !b.depositSettleRequestedAt &&
    b.damageStatus !== 'PROPOSED'
  )
    out.push('RELEASE_DEPOSIT');
  return out;
}

/** Errors of section 12 a rule may throw and the quote reports as `problems[]` (8.8). */
export const isQuoteProblem = (err: unknown, codes: readonly string[]): err is AppError =>
  err instanceof AppError && codes.includes(err.code);

/** BR-18-36: a 160-bit check-in token, 32 base32 characters (`^[A-Z2-7]{32}$`). Pass random bytes (20) from `crypto.randomBytes`. */
export function base32Token(bytes: Uint8Array): string {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
  let bits = 0;
  let value = 0;
  let out = '';
  for (const b of bytes) {
    value = (value << 8) | b;
    bits += 8;
    while (bits >= 5) {
      out += alphabet[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) out += alphabet[(value << (5 - bits)) & 31];
  return out;
}
