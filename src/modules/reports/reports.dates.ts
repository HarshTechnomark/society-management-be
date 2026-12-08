import { now } from '../../lib/clock';
import { UnprocessableError, ValidationError } from '../../utils/errors';
import { ERR, LIMITS, type AsOfPreset, type RangePreset } from './reports.constants';

/**
 * BR-24-5 … 7: business dates in the society time zone, presets resolved by the server, financial year from `fyStartMonth`.
 * Pure functions (the clock is the only input besides the arguments); every date is a `YYYY-MM-DD` string.
 */

export interface SocietyClock {
  timezone: string;
  /** 1–12; April = 4. */
  fyStartMonth: number;
}
export const DEFAULT_CLOCK: SocietyClock = { timezone: 'Asia/Kolkata', fyStartMonth: 4 };

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const pad = (n: number) => String(n).padStart(2, '0');
const ymd = (y: number, m: number, d: number) => `${y}-${pad(m)}-${pad(d)}`;
const parts = (date: string): [number, number, number] => {
  const [y, m, d] = date.split('-').map(Number);
  return [y!, m!, d!];
};
const toUtc = (date: string): number => {
  const [y, m, d] = parts(date);
  return Date.UTC(y, m - 1, d);
};
const fromUtc = (ms: number): string => new Date(ms).toISOString().slice(0, 10);

export const isValidDate = (s: string): boolean => DATE_RE.test(s) && fromUtc(toUtc(s)) === s;
export const addDaysTo = (date: string, days: number): string => fromUtc(toUtc(date) + days * 86_400_000);
/** Inclusive day count of `from..to`. */
export const daysBetween = (from: string, to: string): number =>
  Math.round((toUtc(to) - toUtc(from)) / 86_400_000) + 1;
export const lastDayOfMonth = (y: number, m: number): number => new Date(Date.UTC(y, m, 0)).getUTCDate();
/** `YYYY-MM` → first and last day. */
export function monthRange(month: string): { from: string; to: string } {
  const [y, m] = month.split('-').map(Number) as [number, number];
  return { from: ymd(y, m, 1), to: ymd(y, m, lastDayOfMonth(y, m)) };
}
export const monthOf = (date: string): string => date.slice(0, 7);

/** Today's date in the society time zone (edge case 3: IST 00:30 on 31 Oct is 31 Oct). */
export function societyToday(timezone: string = DEFAULT_CLOCK.timezone, at: Date = now()): string {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: timezone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(at);
}

/** UTC instant of a society-local wall time `date HH:mm` (BR-24-28 next-run math; uses the IANA zone). */
export function localToUtc(date: string, time: string, timezone: string = DEFAULT_CLOCK.timezone): Date {
  const [y, m, d] = parts(date);
  const [hh, mm] = time.split(':').map(Number) as [number, number];
  const guess = Date.UTC(y, m - 1, d, hh, mm);
  // offset of the zone at that instant: format the guess in the zone and compare
  const f = new Intl.DateTimeFormat('en-CA', {
    timeZone: timezone,
    hourCycle: 'h23',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
  }).formatToParts(new Date(guess));
  const get = (t: string) => Number(f.find(p => p.type === t)!.value);
  const shown = Date.UTC(get('year'), get('month') - 1, get('day'), get('hour'), get('minute'));
  return new Date(guess - (shown - guess));
}

// ------------------------------------------------------------------ financial year (BR-24-5)
/** Start year of the financial year containing `date` (FY 2026-27 → 2026). */
export function fyStartYear(date: string, fyStartMonth = DEFAULT_CLOCK.fyStartMonth): number {
  const [y, m] = parts(date);
  return m >= fyStartMonth ? y : y - 1;
}
export const fyLabel = (startYear: number): string => `${startYear}-${pad((startYear + 1) % 100)}`;
export function fyRange(
  startYear: number,
  fyStartMonth = DEFAULT_CLOCK.fyStartMonth,
): { from: string; to: string } {
  const from = ymd(startYear, fyStartMonth, 1);
  return { from, to: addDaysTo(ymd(startYear + 1, fyStartMonth, 1), -1) };
}
export const fyOf = (date: string, fyStartMonth = DEFAULT_CLOCK.fyStartMonth) => {
  const start = fyStartYear(date, fyStartMonth);
  return { label: fyLabel(start), ...fyRange(start, fyStartMonth) };
};
/** `2026-27` → start year, or null when malformed (second part must be first + 1 modulo 100). */
export function parseFinancialYear(label: string): number | null {
  const m = /^(\d{4})-(\d{2})$/.exec(label);
  if (!m) return null;
  const start = Number(m[1]);
  return (start + 1) % 100 === Number(m[2]) ? start : null;
}

// ------------------------------------------------------------------ presets (BR-24-6)
export interface ResolvedRange {
  from: string;
  to: string;
}

/** Quarter start (financial-year quarters) containing `date`. */
function quarterStart(date: string, fyStartMonth: number): string {
  const [y, m] = parts(date);
  const offset = (m - fyStartMonth + 12) % 12;
  const qStartMonthIndex = m - (offset % 3); // 1-based month, may be ≤ 0
  const yy = qStartMonthIndex <= 0 ? y - 1 : y;
  const mm = qStartMonthIndex <= 0 ? qStartMonthIndex + 12 : qStartMonthIndex;
  return ymd(yy, mm, 1);
}

/**
 * Resolves a range preset; `CUSTOM` needs `from` and `to`. `TODAY` … `LAST_30_DAYS` include today; `THIS_*` end today; `LAST_*` are full
 * periods. Does not check the range length (see `checkRange`).
 */
export function resolveRange(
  preset: RangePreset,
  clock: SocietyClock = DEFAULT_CLOCK,
  custom: { from?: string; to?: string } = {},
  at: Date = now(),
): ResolvedRange {
  const today = societyToday(clock.timezone, at);
  const [y, m] = parts(today);
  switch (preset) {
    case 'TODAY':
      return { from: today, to: today };
    case 'YESTERDAY': {
      const d = addDaysTo(today, -1);
      return { from: d, to: d };
    }
    case 'THIS_WEEK': {
      const dow = (new Date(toUtc(today)).getUTCDay() + 6) % 7; // Monday = 0
      return { from: addDaysTo(today, -dow), to: today };
    }
    case 'LAST_7_DAYS':
      return { from: addDaysTo(today, -6), to: today };
    case 'LAST_30_DAYS':
      return { from: addDaysTo(today, -29), to: today };
    case 'THIS_MONTH':
      return { from: ymd(y, m, 1), to: today };
    case 'LAST_MONTH': {
      const ly = m === 1 ? y - 1 : y;
      const lm = m === 1 ? 12 : m - 1;
      return monthRange(`${ly}-${pad(lm)}`);
    }
    case 'THIS_QUARTER':
      return { from: quarterStart(today, clock.fyStartMonth), to: today };
    case 'LAST_QUARTER': {
      const thisQ = quarterStart(today, clock.fyStartMonth);
      const prevEnd = addDaysTo(thisQ, -1);
      return { from: quarterStart(prevEnd, clock.fyStartMonth), to: prevEnd };
    }
    case 'THIS_FY':
      return { from: fyRange(fyStartYear(today, clock.fyStartMonth), clock.fyStartMonth).from, to: today };
    case 'LAST_FY':
      return fyRange(fyStartYear(today, clock.fyStartMonth) - 1, clock.fyStartMonth);
    case 'CUSTOM': {
      if (!custom.from || !custom.to)
        throw new ValidationError([
          { field: custom.from ? 'to' : 'from', message: 'Required with preset CUSTOM' },
        ]);
      return { from: custom.from, to: custom.to };
    }
  }
}

/** As-of presets (`TODAY`, `LAST_MONTH_END`, `LAST_FY_END`) or an explicit date. */
export function resolveAsOf(
  value: AsOfPreset | string,
  clock: SocietyClock = DEFAULT_CLOCK,
  at: Date = now(),
): string {
  const today = societyToday(clock.timezone, at);
  if (value === 'TODAY') return today;
  if (value === 'LAST_MONTH_END') return addDaysTo(`${today.slice(0, 7)}-01`, -1);
  if (value === 'LAST_FY_END')
    return addDaysTo(fyRange(fyStartYear(today, clock.fyStartMonth), clock.fyStartMonth).from, -1);
  return value;
}

/**
 * BR-24-7: `400 VALIDATION_FAILED` for a malformed date, `from > to`, a date before 2000-01-01 or after today; `422 REPORT_RANGE_TOO_LARGE`
 * when the inclusive length exceeds `maxRangeDays`.
 */
export function checkRange(range: ResolvedRange, maxRangeDays: number, today: string): void {
  for (const f of ['from', 'to'] as const) {
    const v = range[f];
    if (!isValidDate(v)) throw new ValidationError([{ field: f, message: 'Must be a date YYYY-MM-DD' }]);
    if (v < LIMITS.minDate)
      throw new ValidationError([{ field: f, message: `Must be on or after ${LIMITS.minDate}` }]);
    if (v > today) throw new ValidationError([{ field: f, message: 'Must not be in the future' }]);
  }
  if (range.from > range.to)
    throw new ValidationError([{ field: 'to', message: 'Must be on or after from' }]);
  if (daysBetween(range.from, range.to) > maxRangeDays)
    throw new UnprocessableError(ERR.rangeTooLarge, `The date range may cover at most ${maxRangeDays} days`, [
      { field: 'to', message: `At most ${maxRangeDays} days` },
    ]);
}

/** As-of check: a valid date, not before 2000-01-01, not after today (400). */
export function checkAsOf(asOf: string, today: string): void {
  if (!isValidDate(asOf))
    throw new ValidationError([{ field: 'asOf', message: 'Must be a date YYYY-MM-DD' }]);
  if (asOf < LIMITS.minDate || asOf > today)
    throw new ValidationError([{ field: 'asOf', message: 'Must be between 2000-01-01 and today' }]);
}
