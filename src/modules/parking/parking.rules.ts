import { createHash } from 'node:crypto';
import { AppError, UnprocessableError, ValidationError, type FieldError } from '../../utils/errors';
import {
  ERR,
  HOLDER_TENURES,
  LIMITS,
  LOTTERY_ALGORITHM,
  OPEN_END_DATE,
  OPEN_VIOLATION_STATUSES,
  STATE_CODES,
  type AllotmentStatus,
  type ChargeMode,
  type PlateFormat,
  type PriorityGroup,
  type StructureType,
  type Tenure,
  type VehicleClass,
  type VehicleStatus,
  type VehicleWarning,
  type ViolationStatus,
} from './parking.constants';
import { addDaysYmd, addMonthsYmd, daysInMonth, lastOfMonth, monthOf } from './parking.time';
import type {
  AllotmentSpan,
  DateRange,
  GuestSpan,
  LotteryEntry,
  LotteryResult,
  NormalisedPlate,
  ParkingSettings,
  QueueRow,
} from './parking.types';

/**
 * PURE business rules of section 5 (no database, no clock: callers pass `today` / `now` and the society settings). Services call these and
 * never re-implement a rule. Functions named `assert…` throw the section 12 error; the others return values or problem codes.
 */

// ------------------------------------------------------------------ money helpers
/** `round(a / b)` with halves away from zero, on integers (BR-19-20, BR-19-22). `b` > 0. */
export function roundHalfUpDiv(a: number | bigint, b: number | bigint): number {
  const A = BigInt(a);
  const B = BigInt(b);
  if (B <= 0n) throw new RangeError('divisor must be positive');
  const neg = A < 0n;
  const abs = neg ? -A : A;
  const q = (abs * 2n + B) / (2n * B);
  return Number(neg ? -q : q);
}

// ------------------------------------------------------------------ BR-19-23 registration numbers
const STRIP = /[\s.-]/g;
const BH = /^([0-9]{2})BH[0-9]{4}[A-Z]{1,2}$/;
const STD_PARSE = /^([A-Z]{2})([0-9]{1,2})([A-Z]{0,3})([0-9]{1,4})$/;
/** A standard plate with no series letters has a two-digit district (old format `MH 12 1234`); `MH12` is never district 1 + number 2. */
const STD_NO_SERIES = /^[A-Z]{2}[0-9]{2}[0-9]{1,4}$/;
/** A known state code and district (and maybe series letters) with no number: an incomplete standard plate (`MH12`, `MH 12 AB`). */
const STD_INCOMPLETE = /^([A-Z]{2})[0-9]{1,2}[A-Z]{0,3}$/;
const STD_FINAL = /^[A-Z]{2}[0-9]{1,2}[A-Z]{0,3}[0-9]{4}$/;
/** A known state code with a series and a number of five or more digits: a mistyped standard plate, never OTHER (T19-01 `MH12AB12345`). */
const STD_TYPO = /^([A-Z]{2})[0-9]{1,2}[A-Z]{1,3}[0-9]{5,}$/;
const STATES = new Set(STATE_CODES);

/** Upper-case and remove spaces, dots and hyphens (the first step of BR-19-23; also used for search fragments). */
export const stripPlate = (raw: string): string => raw.toUpperCase().replace(STRIP, '');

/**
 * BR-19-23 classification without settings: the normalised number and its format, or `null` when the text is not a vehicle number at all.
 * `yearYY` is the current year's last two digits (BH series upper bound).
 */
export function classifyPlate(raw: string, yearYY: number): NormalisedPlate | null {
  const s = stripPlate(raw);
  if (!/^[A-Z0-9]{4,12}$/.test(s)) return null;
  const bh = BH.exec(s);
  if (bh) {
    const yy = Number(bh[1]);
    if (yy >= 21 && yy <= yearYY) return { regNo: s, plateFormat: 'BH_SERIES' };
  }
  const incomplete = STD_INCOMPLETE.exec(s);
  if (incomplete && STATES.has(incomplete[1]!)) return null;
  const m = STD_PARSE.exec(s);
  if (m) {
    const [, state, district, series, number] = m as unknown as [string, string, string, string, string];
    if (!STATES.has(state)) return { regNo: s, plateFormat: 'OTHER' };
    if (series === '' && !STD_NO_SERIES.test(s)) return null;
    const num = number.padStart(4, '0');
    if (num === '0000') return null;
    const out = `${state}${district.padStart(2, '0')}${series}${num}`;
    if (!STD_FINAL.test(out) || out.length > LIMITS.regNoMax) return null;
    return { regNo: out, plateFormat: 'STANDARD' };
  }
  const typo = STD_TYPO.exec(s);
  if (typo && STATES.has(typo[1]!)) return null;
  return { regNo: s, plateFormat: 'OTHER' };
}

const plateInvalid = (field: string) =>
  new UnprocessableError(
    ERR.vehicleNumberInvalid,
    'Enter a valid vehicle number, for example MH 12 AB 1234',
    [{ field, message: 'Not a valid Indian registration number' }],
  );

/**
 * BR-19-23 `normaliseRegNo`: the one function used by registration, lookup, search, violations and guest check-in. Throws
 * `422 VEHICLE_NUMBER_INVALID`, or `422 PLATE_FORMAT_NOT_ALLOWED` for an OTHER number when `allowOther` is false.
 */
export function normaliseRegNo(
  raw: string,
  o: { yearYY: number; allowOther: boolean; field?: string },
): NormalisedPlate {
  const field = o.field ?? 'regNo';
  const shown = raw.trim();
  if (shown.length < LIMITS.regNoInputMin || shown.length > LIMITS.regNoInputMax) throw plateInvalid(field);
  const p = classifyPlate(shown, o.yearYY);
  if (!p) throw plateInvalid(field);
  if (p.plateFormat === 'OTHER' && !o.allowOther)
    throw new UnprocessableError(
      ERR.plateFormatNotAllowed,
      'This society accepts only standard and BH-series numbers',
      [{ field, message: 'Temporary, diplomatic and old-format numbers are not accepted' }],
    );
  return p;
}
/** Lookup and matching: like `normaliseRegNo` but an OTHER number is always looked up (the setting only limits registration). */
export const normaliseForLookup = (raw: string, yearYY: number, field = 'regNo'): string =>
  normaliseRegNo(raw, { yearYY, allowOther: true, field }).regNo;
/** BR-19-23 `regNoDisplay`: the text as typed, trimmed (4–16 characters). */
export const displayPlate = (raw: string): string => raw.trim();
/** BR-19-60 search fragment: stripped, 4–12 characters, else `400 VALIDATION_FAILED`. */
export function searchFragment(q: string): string {
  const s = stripPlate(q);
  if (s.length < LIMITS.searchMin || s.length > LIMITS.searchMax || !/^[A-Z0-9]+$/.test(s))
    throw new ValidationError([{ field: 'q', message: 'Type 4 to 12 letters or digits of the number' }]);
  return s;
}
/** Last two digits of the local year (BH series bound). */
export const yearYYOf = (today: string): number => Number(today.slice(2, 4));

// ------------------------------------------------------------------ 5.1 slots
const SLOT_CODE = /^[A-Z0-9][A-Z0-9-]{0,19}$/;
/** BR-19-1: upper-cased, trimmed slot code, or `null` when it does not match the pattern. */
export function normaliseSlotCode(raw: string): string | null {
  const s = raw.trim().toUpperCase();
  return SLOT_CODE.test(s) ? s : null;
}
/** BR-19-2: `isCovered` default by structure. */
export const defaultIsCovered = (structureType: StructureType): boolean => structureType !== 'OPEN';

export interface BulkRange {
  prefix: string;
  from: number;
  to: number;
  padding?: number;
}
/** BR-19-9: the codes of a range (prefix + zero-padded number); throws `400 VALIDATION_FAILED` on limits or a code that breaks BR-19-1. */
export function bulkCodes(r: BulkRange): string[] {
  const errors: FieldError[] = [];
  const padding = r.padding ?? LIMITS.bulkPaddingDefault;
  const prefix = r.prefix.trim().toUpperCase();
  if (prefix.length > LIMITS.bulkPrefixMax || !/^[A-Z0-9-]*$/.test(prefix))
    errors.push({ field: 'range.prefix', message: 'Up to 10 letters, digits or hyphens' });
  if (!Number.isInteger(r.from) || r.from < 0 || r.from > LIMITS.bulkFromMax)
    errors.push({ field: 'range.from', message: 'Between 0 and 99999' });
  if (!Number.isInteger(r.to) || r.to < r.from || r.to - r.from > LIMITS.bulkMax - 1)
    errors.push({ field: 'range.to', message: 'At least "from" and at most 499 more' });
  if (!Number.isInteger(padding) || padding < LIMITS.bulkPaddingMin || padding > LIMITS.bulkPaddingMax)
    errors.push({ field: 'range.padding', message: 'Between 1 and 5' });
  if (errors.length) throw new ValidationError(errors);
  const out: string[] = [];
  for (let n = r.from; n <= r.to; n++) {
    const code = `${prefix}${String(n).padStart(padding, '0')}`;
    if (!SLOT_CODE.test(code))
      throw new ValidationError([{ field: 'range', message: `Code ${code} is not a valid slot code` }]);
    out.push(code);
  }
  return out;
}
/** BR-19-9: codes that appear more than once in one request (each listed once, in first-seen order). */
export function duplicateCodes(codes: string[]): string[] {
  const seen = new Set<string>();
  const dup = new Set<string>();
  for (const c of codes) (seen.has(c) ? dup : seen).add(c);
  return [...dup];
}
/** `409 SLOT_CODE_EXISTS` with every clashing code in `errors[]` (BR-19-1, BR-19-9). */
export const slotCodeExists = (codes: string[]): AppError =>
  new AppError(
    409,
    ERR.slotCodeExists,
    codes.length === 1 ? `Slot ${codes[0]} already exists` : `${codes.length} slot codes already exist`,
    codes.map(c => ({ field: 'slotCode', message: c, slotCode: c })),
  );
/** BR-19-6 EV fields: problems as field errors (empty when fine). `evRatedKw` is the 8.3 string `^\d{1,2}(\.\d)?$`. */
export function evFieldProblems(i: {
  isEvCharging: boolean;
  evChargerType?: string | null;
  evRatedKw?: string | null;
  evMeterId?: number | null;
}): FieldError[] {
  const out: FieldError[] = [];
  if (!i.isEvCharging) {
    if (i.evChargerType || i.evRatedKw || i.evMeterId)
      out.push({ field: 'isEvCharging', message: 'EV details need an EV charging slot' });
    return out;
  }
  if (!i.evChargerType) out.push({ field: 'evChargerType', message: 'Choose the charger type' });
  if (i.evRatedKw !== undefined && i.evRatedKw !== null) {
    const kw = Number(i.evRatedKw);
    if (!/^\d{1,2}(\.\d)?$/.test(i.evRatedKw) || kw < LIMITS.evKwMin || kw > LIMITS.evKwMax)
      out.push({ field: 'evRatedKw', message: 'Between 1.0 and 60.0 kW' });
  }
  return out;
}
/** `ck_ps_map`: both or neither. */
export const mapPairOk = (x: number | null | undefined, y: number | null | undefined): boolean =>
  (x === null || x === undefined) === (y === null || y === undefined);

// ------------------------------------------------------------------ 5.2 allotments
/** BR-19-12 overlap of two inclusive date ranges (`toDate` null = open-ended). */
export const rangesOverlap = (a: DateRange, b: DateRange): boolean =>
  a.fromDate <= (b.toDate ?? OPEN_END_DATE) && b.fromDate <= (a.toDate ?? OPEN_END_DATE);
/** Holder allotment: `parentAllotmentId IS NULL` and not GUEST. */
export const isHolder = (a: { tenure: Tenure; parentAllotmentId: number | null }): boolean =>
  a.tenure !== 'GUEST' && a.parentAllotmentId === null;
/**
 * BR-19-12: the first SCHEDULED/ACTIVE non-guest allotment of the slot that clashes with `candidate` (holder vs holder, user vs user), or null.
 * `ignoreIds` skips the rows being replaced (transfer, swap, extension of the same row).
 */
export function findConflict(
  candidate: DateRange & { tenure: Tenure; parentAllotmentId: number | null },
  existing: AllotmentSpan[],
  ignoreIds: number[] = [],
): AllotmentSpan | null {
  const holder = isHolder(candidate);
  for (const e of existing) {
    if (ignoreIds.includes(e.id) || e.tenure === 'GUEST') continue;
    if (e.status !== 'SCHEDULED' && e.status !== 'ACTIVE') continue;
    if (isHolder(e) !== holder) continue;
    if (rangesOverlap(candidate, e)) return e;
  }
  return null;
}
/** `409 SLOT_ALREADY_ALLOTTED` with `errors[0] = { unitLabel, fromDate, toDate }` (US-19-03). */
export const slotAlreadyAllotted = (clash: {
  unitLabel?: string | null;
  fromDate: string;
  toDate: string | null;
}): AppError =>
  new AppError(
    409,
    ERR.slotAlreadyAllotted,
    `This slot is already allotted to ${clash.unitLabel ?? 'another flat'}`,
    [
      {
        field: 'slotId',
        message: 'Slot already allotted for these dates',
        unitLabel: clash.unitLabel ?? null,
        fromDate: clash.fromDate,
        toDate: clash.toDate,
      },
    ],
  );
const datesInvalid = (field: string, message: string) =>
  new UnprocessableError(ERR.allotmentDatesInvalid, message, [{ field, message }]);
/** BR-19-11: `fromDate` within today ± 365, `toDate` ≥ `fromDate` (and ≤ today + 365 when `capToDate`). */
export function assertAllotmentDates(r: DateRange, today: string, o: { capToDate?: boolean } = {}): void {
  if (
    r.fromDate < addDaysYmd(today, -LIMITS.allotmentBackDays) ||
    r.fromDate > addDaysYmd(today, LIMITS.allotmentAheadDays)
  )
    throw datesInvalid('fromDate', 'The start date must be within a year of today');
  if (r.toDate !== null && r.toDate < r.fromDate)
    throw datesInvalid('toDate', 'The end date cannot be before the start date');
  if (o.capToDate && r.toDate !== null && r.toDate > addDaysYmd(today, LIMITS.allotmentAheadDays))
    throw datesInvalid('toDate', 'The end date must be within a year of today');
}
/** BR-19-11: status on create. */
export const statusOnCreate = (fromDate: string, today: string): AllotmentStatus =>
  fromDate <= today ? 'ACTIVE' : 'SCHEDULED';
/** BR-19-15: end on `toDate` → ENDED at once when `toDate` < today, else stays ACTIVE until the daily job. */
export function endOutcome(fromDate: string, toDate: string, today: string): 'ENDED' | 'ACTIVE' {
  if (toDate < fromDate) throw datesInvalid('toDate', 'The end date cannot be before the start date');
  if (toDate > addDaysYmd(today, LIMITS.allotmentAheadDays))
    throw datesInvalid('toDate', 'The end date must be within a year of today');
  return toDate < today ? 'ENDED' : 'ACTIVE';
}
/** BR-19-14 rental checks: the problem code or null. */
export function rentalProblem(
  parent: { tenure: Tenure; status: AllotmentStatus; unitId: number | null; slotId: number } & DateRange,
  child: { slotId: number; unitId: number } & DateRange,
): string | null {
  if (parent.tenure === 'RENTED') return ERR.rentalOfRented;
  if (
    parent.slotId !== child.slotId ||
    !HOLDER_TENURES.includes(parent.tenure) ||
    (parent.status !== 'SCHEDULED' && parent.status !== 'ACTIVE')
  )
    return ERR.rentalParentInvalid;
  if (parent.unitId === child.unitId) return ERR.rentalSameUnit;
  const parentEnd = parent.toDate ?? OPEN_END_DATE;
  const childEnd = child.toDate ?? OPEN_END_DATE;
  if (child.fromDate < parent.fromDate || childEnd > parentEnd) return ERR.rentalOutsideParent;
  return null;
}
/** BR-19-16 / 8.9: transfer date within today − 30 … today + 365 and after the allotment's `fromDate`. */
export function assertTransferDate(transferDate: string, fromDate: string, today: string): void {
  if (
    transferDate < addDaysYmd(today, -LIMITS.transferBackDays) ||
    transferDate > addDaysYmd(today, LIMITS.allotmentAheadDays) ||
    transferDate <= fromDate
  )
    throw datesInvalid(
      'transferDate',
      'The transfer date must be after the start and within the allowed window',
    );
}

// ------------------------------------------------------------------ 5.3 charges
/** BR-19-19 defaults for a new allotment. */
export function defaultCharge(
  tenure: Tenure,
  vehicleClass: VehicleClass,
  s: Pick<
    ParkingSettings,
    'defaultChargeMode' | 'defaultMonthlyChargeFourWheelerPaise' | 'defaultMonthlyChargeTwoWheelerPaise'
  >,
): { chargeMode: ChargeMode; monthlyChargePaise: number } {
  const monthly =
    vehicleClass === 'FOUR_WHEELER'
      ? s.defaultMonthlyChargeFourWheelerPaise
      : s.defaultMonthlyChargeTwoWheelerPaise;
  if (tenure === 'OWNED') return { chargeMode: 'NONE', monthlyChargePaise: monthly };
  return { chargeMode: s.defaultChargeMode, monthlyChargePaise: monthly };
}
/** BR-19-19: `MONTHLY_ADHOC` needs a positive amount; range 0–10,000,000. */
export function assertCharge(chargeMode: ChargeMode, monthlyChargePaise: number): void {
  if (
    !Number.isInteger(monthlyChargePaise) ||
    monthlyChargePaise < 0 ||
    monthlyChargePaise > LIMITS.chargeMaxPaise
  )
    throw new ValidationError([{ field: 'monthlyChargePaise', message: 'Between 0 and 10,000,000 paise' }]);
  if (chargeMode === 'MONTHLY_ADHOC' && monthlyChargePaise <= 0)
    throw new UnprocessableError(ERR.chargeInvalid, 'A monthly charge needs an amount', [
      { field: 'monthlyChargePaise', message: 'Enter the monthly amount' },
    ]);
}
/** BR-19-20 proration: `roundHalfUp(monthly × daysActive, daysInMonth)` (T19-04: 50000 × 15 / 30 = 25000; 50000 × 1 / 31 = 1613). */
export const prorate = (monthlyPaise: number, daysActive: number, monthDays: number): number =>
  roundHalfUpDiv(BigInt(monthlyPaise) * BigInt(daysActive), monthDays);
/**
 * BR-19-20 charge at activation: when an allotment becomes ACTIVE on `fromDate` after the billing day of that month, the rest of the month
 * (`fromDate` … last day inclusive) is charged now. Returns `{ month, amountPaise }` (amount may be 0: nothing raised, `lastBilledMonth` still
 * set), or null when the regular monthly run covers the month (activation on or before the billing day).
 */
export function activationCharge(
  monthlyPaise: number,
  fromDate: string,
  billingDay: number,
): { month: string; amountPaise: number } | null {
  const month = monthOf(fromDate);
  const day = Number(fromDate.slice(8, 10));
  const billing = Math.min(Math.max(1, billingDay), daysInMonth(month));
  if (day <= billing) return null;
  const days = Number(lastOfMonth(month).slice(8, 10)) - day + 1;
  return { month, amountPaise: prorate(monthlyPaise, days, daysInMonth(month)) };
}
/** BR-19-20 monthly run: due when ACTIVE on the billing date of `month`, MONTHLY_ADHOC, and not billed for `month` yet. */
export function monthlyChargeDue(
  a: { status: AllotmentStatus; chargeMode: ChargeMode; lastBilledMonth: string | null } & DateRange,
  month: string,
  billingDate: string,
): boolean {
  if (a.chargeMode !== 'MONTHLY_ADHOC' || a.status !== 'ACTIVE') return false;
  if (a.lastBilledMonth !== null && a.lastBilledMonth >= month) return false;
  return a.fromDate <= billingDate && (a.toDate === null || a.toDate >= billingDate);
}
/** BR-19-22 EV energy: `roundHalfUp(quantityMilli × tariff, 1000)` (T19-06: 42500 × 1200 / 1000 = 51000; 1 × 1200 / 1000 = 1). */
export const evAmount = (quantityMilli: number | bigint, tariffPerKwhPaise: number): number =>
  roundHalfUpDiv(BigInt(quantityMilli) * BigInt(tariffPerKwhPaise), 1000);
/** BR-19-22 shared month: an allotment's share of `amount` for its ACTIVE days (same rounding as BR-19-20). */
export const evShare = (amountPaise: number, activeDays: number, monthDays: number): number =>
  prorate(amountPaise, activeDays, monthDays);
/** Days of `month` covered by an allotment range (inclusive), 0 when outside. */
export function activeDaysIn(month: string, r: DateRange): number {
  const first = `${month}-01`;
  const last = lastOfMonth(month);
  const from = r.fromDate > first ? r.fromDate : first;
  const to = (r.toDate ?? OPEN_END_DATE) < last ? r.toDate! : last;
  if (to < from) return 0;
  return Number(to.slice(8, 10)) - Number(from.slice(8, 10)) + 1;
}

// ------------------------------------------------------------------ 5.4 vehicles
/** BR-19-27 status on create. */
export function initialVehicleStatus(i: {
  byAdmin: boolean;
  requireVerification: boolean;
  plateFormat: PlateFormat;
}): VehicleStatus {
  if (i.plateFormat === 'OTHER') return 'PENDING_VERIFICATION';
  if (i.byAdmin || !i.requireVerification) return 'ACTIVE';
  return 'PENDING_VERIFICATION';
}
/** BR-19-27: a resident edit of `regNo`, `vehicleClass` or the RC file of an ACTIVE vehicle goes back to verification when it is on. */
export function needsReverification(i: {
  byResident: boolean;
  status: VehicleStatus;
  requireVerification: boolean;
  changed: { regNo?: boolean; vehicleClass?: boolean; rcFileId?: boolean };
}): boolean {
  return (
    i.byResident &&
    i.status === 'ACTIVE' &&
    i.requireVerification &&
    Boolean(i.changed.regNo || i.changed.vehicleClass || i.changed.rcFileId)
  );
}
export const vehicleLimitOf = (
  s: Pick<ParkingSettings, 'maxFourWheelersPerUnit' | 'maxTwoWheelersPerUnit'>,
  c: VehicleClass,
): number => (c === 'FOUR_WHEELER' ? s.maxFourWheelersPerUnit : s.maxTwoWheelersPerUnit);
/**
 * BR-19-24: within the limit → `{ isOverLimit: false }`; over it, admins with `overLimitReason` (5–200) → `{ isOverLimit: true }`; else
 * `422 VEHICLE_LIMIT_EXCEEDED` with `{ limit, current }`. `current` counts PENDING_VERIFICATION, ACTIVE and BLOCKED vehicles of the class.
 */
export function checkVehicleLimit(i: {
  current: number;
  limit: number;
  isAdmin: boolean;
  overLimitReason?: string | null;
}): { isOverLimit: boolean } {
  if (i.current < i.limit) return { isOverLimit: false };
  const reason = i.overLimitReason?.trim() ?? '';
  if (i.isAdmin && reason.length >= LIMITS.overLimitReasonMin && reason.length <= LIMITS.overLimitReasonMax)
    return { isOverLimit: true };
  throw new UnprocessableError(
    ERR.vehicleLimitExceeded,
    `This flat already has ${i.current} of ${i.limit} allowed vehicles`,
    [{ field: 'vehicleClass', message: 'Vehicle limit reached', limit: i.limit, current: i.current }],
  );
}
/** BR-19-28 document dates: today − 5 years … today + 10 years. */
export function docDateOk(date: string, today: string): boolean {
  return (
    date >= addMonthsYmd(today, -12 * LIMITS.docYearsBack) &&
    date <= addMonthsYmd(today, 12 * LIMITS.docYearsAhead)
  );
}
/** BR-19-28 / 8.11 response warnings. */
export function vehicleWarnings(
  v: { insuranceValidTo: string | null; pucValidTo: string | null; isOverLimit: boolean },
  today: string,
): VehicleWarning[] {
  const out: VehicleWarning[] = [];
  if (v.insuranceValidTo && v.insuranceValidTo < today) out.push('INSURANCE_EXPIRED');
  if (v.pucValidTo && v.pucValidTo < today) out.push('PUC_EXPIRED');
  if (v.isOverLimit) out.push('OVER_LIMIT');
  return out;
}
/**
 * BR-19-29: the reminder stage to send now for a document valid to `validTo` (1 = 30 days, 2 = 7 days, 3 = expiry date), or null when nothing is
 * due or the stage was already sent. A later stage that is due skips the earlier ones (a job that missed a day never sends two reminders).
 */
export function reminderStageDue(validTo: string | null, today: string, sentStage: number): 1 | 2 | 3 | null {
  if (!validTo) return null;
  const left = Math.round((Date.parse(validTo) - Date.parse(today)) / 86_400_000);
  if (left < 0 || left > 30) return null;
  const due: 1 | 2 | 3 = left === 0 ? 3 : left <= 7 ? 2 : 1;
  return due > sentStage ? due : null;
}

// ------------------------------------------------------------------ 5.5 guest parking
/** BR-19-31 window: end after start and at most `maxHours` long. */
export function guestWindowOk(startsAt: Date, endsAt: Date, maxHours: number): boolean {
  const ms = endsAt.getTime() - startsAt.getTime();
  return ms > 0 && ms <= maxHours * 3_600_000;
}
export const guestWindowInvalid = (
  message = 'Choose a guest window within the allowed hours',
): UnprocessableError =>
  new UnprocessableError(ERR.guestWindowInvalid, message, [{ field: 'endsAt', message }]);
/** BR-19-31: two guest windows overlap (half-open instants). */
export const guestOverlap = (a: GuestSpan, b: { startsAt: Date; endsAt: Date }): boolean =>
  a.startsAt < b.endsAt && b.startsAt < a.endsAt;
/** BR-19-34: pre-booking start between now + 15 minutes and now + `maxDaysAhead` days. */
export function preBookStartOk(startsAt: Date, now: Date, maxDaysAhead: number): boolean {
  const t = startsAt.getTime();
  return (
    t >= now.getTime() + LIMITS.guestPreBookLeadMinutes * 60_000 &&
    t <= now.getTime() + maxDaysAhead * 86_400_000
  );
}
/** BR-19-32: a SCHEDULED pre-booking matches a gate check-in when it starts within ±60 minutes of now. */
export const preBookingInMatchWindow = (guestStartsAt: Date, now: Date): boolean =>
  Math.abs(guestStartsAt.getTime() - now.getTime()) <= LIMITS.guestMatchMinutes * 60_000;
/** BR-19-34: a pre-booking not checked in by start + 60 minutes is a no-show. */
export const guestNoShowDue = (guestStartsAt: Date, now: Date): boolean =>
  now.getTime() > guestStartsAt.getTime() + LIMITS.guestNoShowMinutes * 60_000;
/** BR-19-33: overstay alert due (once): now > guestEndsAt + grace. */
export const overstayDue = (guestEndsAt: Date, graceMinutes: number, now: Date): boolean =>
  now.getTime() > guestEndsAt.getTime() + graceMinutes * 60_000;
/**
 * BR-19-33 overstay fee at check-out: billable minutes = out − (end + grace); when > 0, ceil(minutes / 60) hours × fee (T19-05: end 22:00, grace
 * 15, out 23:20, ₹50/h → 10000; out 22:14 → 0; out 22:16 → 5000). Fee 0 → 0.
 */
export function overstayFee(i: {
  guestEndsAt: Date;
  graceMinutes: number;
  checkedOutAt: Date;
  feePerHourPaise: number;
}): number {
  if (i.feePerHourPaise <= 0) return 0;
  const billableMs = i.checkedOutAt.getTime() - (i.guestEndsAt.getTime() + i.graceMinutes * 60_000);
  if (billableMs <= 0) return 0;
  return Math.ceil(billableMs / 3_600_000) * i.feePerHourPaise;
}

// ------------------------------------------------------------------ 5.6 stickers
const STICKER_NO = /^[A-Z0-9/-]+$/;
/** BR-19-36 pre-printed sticker number (upper-cased), or null when invalid. */
export function normaliseStickerNo(raw: string): string | null {
  const s = raw.trim().toUpperCase();
  return s.length >= LIMITS.stickerNoMin && s.length <= LIMITS.stickerNoMax && STICKER_NO.test(s) ? s : null;
}
/** BR-19-36 RFID UID: upper-case hex 8–64, or null. */
export function normaliseRfidUid(raw: string): string | null {
  const s = raw.trim().toUpperCase();
  return /^[0-9A-F]{8,64}$/.test(s) ? s : null;
}
/** BR-19-36 FASTag id: upper-case hex 16–32, or null. */
export function normaliseFastagId(raw: string): string | null {
  const s = raw.trim().toUpperCase();
  return /^[0-9A-F]{16,32}$/.test(s) ? s : null;
}
/** BR-19-38: `issuedOn + months − 1 day`, or null when `months` is 0 (no expiry) or the renewal feature is off. */
export const stickerValidTo = (issuedOn: string, months: number): string | null =>
  months > 0 ? addDaysYmd(addMonthsYmd(issuedOn, months), -1) : null;
/** BR-19-38 renew: the same months from max(today, old validTo + 1 day). */
export function renewedValidTo(oldValidTo: string, today: string, months: number): string {
  const next = addDaysYmd(oldValidTo, 1);
  const base = next > today ? next : today;
  return addDaysYmd(addMonthsYmd(base, months), -1);
}
/** BR-19-38 daily job: an ISSUED sticker with `validTo` < today expires. */
export const stickerExpired = (validTo: string | null, today: string): boolean =>
  validTo !== null && validTo < today;
/** 9.1 `parking:sticker-renewals`: 30 days before `validTo`, once per `validTo` (`renewalReminderFor`). */
export function renewalReminderDue(validTo: string | null, today: string, sentFor: string | null): boolean {
  if (!validTo || sentFor === validTo || validTo < today) return false;
  return addDaysYmd(today, LIMITS.stickerRenewalReminderDays) >= validTo;
}
/** BR-19-37 default fee. */
export const stickerDefaultFee = (
  s: Pick<ParkingSettings, 'stickerFeePaise' | 'stickerReplacementFeePaise'>,
  replacement: boolean,
): number => (replacement ? s.stickerReplacementFeePaise : s.stickerFeePaise);

// ------------------------------------------------------------------ 5.7 violations
/** BR-19-40: 1–5 distinct photos. */
export function assertPhotos(ids: number[]): void {
  if (ids.length < LIMITS.violationPhotosMin)
    throw new UnprocessableError(ERR.violationPhotoRequired, 'Add at least one photo', [
      { field: 'photoFileIds', message: 'Add 1 to 5 photos' },
    ]);
  if (ids.length > LIMITS.violationPhotosMax || new Set(ids).size !== ids.length)
    throw new ValidationError([{ field: 'photoFileIds', message: 'Up to 5 different photos' }]);
}
/** BR-19-40: a place (`slotId`, `locationNodeId` or `locationText` 3–120). */
export function assertPlace(i: {
  slotId?: number | null;
  locationNodeId?: number | null;
  locationText?: string | null;
}): void {
  const text = i.locationText?.trim() ?? '';
  if (
    i.slotId ||
    i.locationNodeId ||
    (text.length >= LIMITS.locationTextMin && text.length <= LIMITS.locationTextMax)
  )
    return;
  throw new UnprocessableError(ERR.violationPlaceRequired, 'Say where the vehicle is parked', [
    { field: 'slotId', message: 'Choose a slot or a place, or describe it' },
  ]);
}
export const isFinalViolation = (s: ViolationStatus): boolean => !OPEN_VIOLATION_STATUSES.includes(s);
/** BR-19-42: a new report merges into a non-final violation with the same plate and place created in the last 30 minutes. */
export function mergeable(
  existing: {
    regNo: string | null;
    slotId: number | null;
    locationNodeId: number | null;
    status: ViolationStatus;
    createdAt: Date;
  },
  input: { regNo: string | null; slotId?: number | null; locationNodeId?: number | null },
  now: Date,
): boolean {
  if (!input.regNo || existing.regNo !== input.regNo || isFinalViolation(existing.status)) return false;
  if (now.getTime() - existing.createdAt.getTime() > LIMITS.mergeWindowMinutes * 60_000) return false;
  if (input.slotId) return existing.slotId === input.slotId;
  if (input.locationNodeId) return existing.locationNodeId === input.locationNodeId;
  return false;
}
/** BR-19-42: photos after a merge (existing first, up to 5 in total, no duplicates). */
export const mergedPhotos = (existing: number[], added: number[]): number[] =>
  [...new Set([...existing, ...added])].slice(0, LIMITS.violationPhotosMax);
/** BR-19-46: escalation due once for OPEN, OWNER_NOTIFIED or ACKNOWLEDGED rows older than the setting. */
export function escalationDue(
  v: { status: ViolationStatus; createdAt: Date; escalatedAt: Date | null },
  minutes: number,
  now: Date,
): boolean {
  if (v.escalatedAt || !['OPEN', 'OWNER_NOTIFIED', 'ACKNOWLEDGED'].includes(v.status)) return false;
  return now.getTime() - v.createdAt.getTime() >= minutes * 60_000;
}
/** BR-19-49: the confirmed count crossed the threshold and no warning went out in this window. */
export const repeatWarningDue = (
  confirmedInWindow: number,
  warnCount: number,
  warnedInWindow: boolean,
): boolean => confirmedInWindow >= warnCount && !warnedInWindow;
/** BR-19-50 fineable state. */
export const fineable = (v: {
  status: ViolationStatus;
  isConfirmed: boolean | null;
  offenderUnitId: number | null;
  ruleViolationId: number | null;
}): boolean =>
  v.status === 'RESOLVED' &&
  v.isConfirmed === true &&
  v.offenderUnitId !== null &&
  v.ruleViolationId === null;
/** BR-19-50 amount: 100–1,000,000 paise, else `422 FINE_AMOUNT_INVALID`. */
export function assertFineAmount(finePaise: number): void {
  if (!Number.isInteger(finePaise) || finePaise < LIMITS.fineMinPaise || finePaise > LIMITS.fineMaxPaise)
    throw new UnprocessableError(ERR.fineAmountInvalid, 'A fine must be between ₹1 and ₹10,000', [
      { field: 'finePaise', message: 'Between 100 and 1,000,000 paise' },
    ]);
}

// ------------------------------------------------------------------ 5.8 waitlist and lottery
/** BR-19-52: NO_SLOT when the flat holds no ACTIVE holder allotment of the class, else ADDITIONAL. */
export const priorityGroupFor = (holdsSlotOfClass: boolean): PriorityGroup =>
  holdsSlotOfClass ? 'ADDITIONAL' : 'NO_SLOT';
/** BR-19-53 FIFO order: priority group (NO_SLOT first), `queuedAt`, `id`. Returns a new sorted array. */
export function queueOrder<T extends QueueRow>(rows: T[]): T[] {
  const g = (p: PriorityGroup) => (p === 'NO_SLOT' ? 0 : 1);
  return [...rows].sort(
    (a, b) =>
      g(a.priorityGroup) - g(b.priorityGroup) || a.queuedAt.getTime() - b.queuedAt.getTime() || a.id - b.id,
  );
}
/** BR-19-53 1-based position of `id` in the WAITING queue of its class, or null when absent. */
export function queuePosition(rows: QueueRow[], id: number): number | null {
  const i = queueOrder(rows).findIndex(r => r.id === id);
  return i < 0 ? null : i + 1;
}
/** BR-19-54 offer deadline. */
export const offerExpiresAt = (now: Date, acceptDays: number): Date =>
  new Date(now.getTime() + acceptDays * 86_400_000);
/** BR-19-55 accept before the deadline (`422 OFFER_EXPIRED` when the job has not run yet). */
export const offerOpen = (offerExpiresAt: Date | null, now: Date): boolean =>
  offerExpiresAt !== null && now.getTime() < offerExpiresAt.getTime();
/** 9.1 `parking.waitlist_offer_expiring`: within 24 hours of the deadline. */
export const offerExpiringSoon = (offerExpiresAt: Date, now: Date): boolean =>
  offerExpiresAt.getTime() - now.getTime() <= LIMITS.offerExpiringHours * 3_600_000 && offerExpiresAt > now;
/** BR-19-56: 8–120 printable characters (no control characters). */
export const seedTextOk = (s: string): boolean =>
  s.length >= LIMITS.seedTextMin &&
  s.length <= LIMITS.seedTextMax &&
  ![...s].some(ch => {
    const c = ch.codePointAt(0)!;
    return c < 0x20 || (c >= 0x7f && c < 0xa0);
  });
const sha256 = (s: string): string => createHash('sha256').update(s, 'utf8').digest('hex');
/**
 * BR-19-57 `LOTTERY_V1` (T19-24: the same inputs always give the same result): `snapshotHash = sha256(JSON.stringify(sortedEntryIds))`;
 * `drawHash = sha256(seedText + ":" + entryId)`; order by priority group (NO_SLOT first), `drawHash` ascending, `entryId`; ranks 1…n; ranks
 * 1…k get `slotIds[rank − 1]`.
 */
export function runLottery(seedText: string, entries: LotteryEntry[], slotIds: number[]): LotteryResult {
  const ids = entries.map(e => e.entryId).sort((a, b) => a - b);
  const snapshotHash = sha256(JSON.stringify(ids));
  const g = (p: PriorityGroup) => (p === 'NO_SLOT' ? 0 : 1);
  const hashed = entries.map(e => ({ ...e, drawHash: sha256(`${seedText}:${e.entryId}`) }));
  hashed.sort(
    (a, b) =>
      g(a.priorityGroup) - g(b.priorityGroup) ||
      (a.drawHash < b.drawHash ? -1 : a.drawHash > b.drawHash ? 1 : 0) ||
      a.entryId - b.entryId,
  );
  return {
    algorithm: LOTTERY_ALGORITHM,
    seedText,
    snapshotHash,
    entries: hashed.map((e, i) => ({ ...e, rank: i + 1, slotId: slotIds[i] ?? null })),
  };
}
/** BR-19-57 URL key: `PLO/2026-27/000001` → `PLO-2026-27-000001`. */
export const drawKeyOf = (drawRef: string): string => drawRef.replace(/\//g, '-');
const DRAW_KEY = /^PLO-(\d{4})-(\d{2})-(\d{6})$/;
/** 8.17 `drawKey` → `drawRef`, or null when the key does not match `^PLO-\d{4}-\d{2}-\d{6}$`. */
export function drawRefOf(drawKey: string): string | null {
  const m = DRAW_KEY.exec(drawKey);
  return m ? `PLO/${m[1]}-${m[2]}/${m[3]}` : null;
}
/** 8.17 `/me` masking of other flats. */
export const MASKED_UNIT_LABEL = 'X-XXXX';

// ------------------------------------------------------------------ 5.9 lookup, cache
/** BR-19-59 owner first name: first word of the resident name. */
export const firstName = (name: string | null | undefined): string | null =>
  name ? (name.trim().split(/\s+/)[0] ?? null) : null;
/** BR-19-61: a delta when `since` is at most 7 days back (and not in the future), else a full snapshot. */
export function cacheMode(since: Date | null, now: Date): 'FULL' | 'DELTA' {
  if (!since) return 'FULL';
  const age = now.getTime() - since.getTime();
  return age >= 0 && age <= LIMITS.cacheDeltaMaxDays * 86_400_000 ? 'DELTA' : 'FULL';
}
/** BR-19-60 order: exact match first, then `regNo`. */
export function searchOrder<T extends { regNo: string | null }>(rows: T[], q: string): T[] {
  return [...rows]
    .sort(
      (a, b) => Number(b.regNo === q) - Number(a.regNo === q) || (a.regNo ?? '').localeCompare(b.regNo ?? ''),
    )
    .slice(0, LIMITS.searchRows);
}
