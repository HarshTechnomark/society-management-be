/**
 * PURE local-date helpers of module 19 (BR-19-11, BR-19-20, BR-19-34, BR-19-38). Every function takes the society time zone (IANA,
 * `ctx.society.timezone`, default `Asia/Kolkata`) and never reads the clock: callers pass `now` from `lib/clock`. `Intl` only.
 */
export const DEFAULT_TZ = 'Asia/Kolkata';

const YMD = /^(\d{4})-(\d{2})-(\d{2})$/;
const YM = /^(\d{4})-(0[1-9]|1[0-2])$/;
export function isYmd(s: unknown): s is string {
  if (typeof s !== 'string') return false;
  const m = YMD.exec(s);
  if (!m) return false;
  return new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]))).toISOString().slice(0, 10) === s;
}
export const isYm = (s: unknown): s is string => typeof s === 'string' && YM.test(s);
const ymdMs = (ymd: string): number => {
  const m = YMD.exec(ymd);
  if (!m) throw new RangeError(`invalid date ${ymd}`);
  return Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
};
export const addDaysYmd = (ymd: string, days: number): string =>
  new Date(ymdMs(ymd) + days * 86_400_000).toISOString().slice(0, 10);
/** Whole days from `a` to `b` (`b − a`). */
export const daysBetween = (a: string, b: string): number => Math.round((ymdMs(b) - ymdMs(a)) / 86_400_000);
/** `YYYY-MM` of a date. */
export const monthOf = (ymd: string): string => ymd.slice(0, 7);
/** Days in the month `YYYY-MM`. */
export function daysInMonth(ym: string): number {
  const [y, m] = ym.split('-').map(Number) as [number, number];
  return new Date(Date.UTC(y, m, 0)).getUTCDate();
}
export const firstOfMonth = (ym: string): string => `${ym}-01`;
export const lastOfMonth = (ym: string): string => `${ym}-${String(daysInMonth(ym)).padStart(2, '0')}`;
/** `YYYY-MM` shifted by `n` months. */
export function addMonthsYm(ym: string, n: number): string {
  const [y, m] = ym.split('-').map(Number) as [number, number];
  const d = new Date(Date.UTC(y, m - 1 + n, 1));
  return d.toISOString().slice(0, 7);
}
/**
 * BR-19-38: a date plus `months` calendar months, clamped to the last day of the target month (`2026-01-31` + 1 → `2026-02-28`).
 */
export function addMonthsYmd(ymd: string, months: number): string {
  const ym = addMonthsYm(monthOf(ymd), months);
  const day = Math.min(Number(ymd.slice(8, 10)), daysInMonth(ym));
  return `${ym}-${String(day).padStart(2, '0')}`;
}
/** The billing day of a month (`billing.billingDay` 1–28, clamped to the month). */
export const billingDateOf = (ym: string, billingDay: number): string =>
  `${ym}-${String(Math.min(Math.max(1, billingDay), daysInMonth(ym))).padStart(2, '0')}`;

// ------------------------------------------------------------------ zone conversion
const fmtCache = new Map<string, Intl.DateTimeFormat>();
function formatter(tz: string): Intl.DateTimeFormat {
  let f = fmtCache.get(tz);
  if (!f) {
    f = new Intl.DateTimeFormat('en-US', {
      timeZone: tz,
      hourCycle: 'h23',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
    });
    fmtCache.set(tz, f);
  }
  return f;
}
function parts(at: Date, tz: string): Record<string, string> {
  return Object.fromEntries(
    formatter(tz)
      .formatToParts(at)
      .map(x => [x.type, x.value]),
  ) as Record<string, string>;
}
/** Local calendar date of a UTC instant (BR-19-31 `fromDate` of a guest allotment; edge case "guest checks out after midnight"). */
export function localDateOf(at: Date, tz = DEFAULT_TZ): string {
  const p = parts(at, tz);
  return `${p.year}-${p.month}-${p.day}`;
}
/** Today in the society zone. */
export const todayIn = (now: Date, tz = DEFAULT_TZ): string => localDateOf(now, tz);
/** The UTC instant of local midnight starting `ymd` (no DST in India; DST zones take the first instant of that date). */
export function startOfLocalDay(ymd: string, tz = DEFAULT_TZ): Date {
  const guess = ymdMs(ymd);
  for (const probe of [guess - 14 * 3_600_000, guess, guess + 14 * 3_600_000]) {
    const p = parts(new Date(probe), tz);
    const asUtc = Date.UTC(
      Number(p.year),
      Number(p.month) - 1,
      Number(p.day),
      Number(p.hour),
      Number(p.minute),
      Number(p.second),
    );
    const offset = asUtc - Math.floor(probe / 1000) * 1000;
    const candidate = new Date(guess - offset);
    if (localDateOf(candidate, tz) === ymd && localDateOf(new Date(candidate.getTime() - 1), tz) !== ymd)
      return candidate;
  }
  return new Date(guess);
}
/** Minutes between two instants (exact, may be negative). */
export const minutesBetween = (a: Date, b: Date): number => (b.getTime() - a.getTime()) / 60_000;
