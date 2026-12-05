/**
 * PURE local-date and time-of-day helpers of module 20 (BR-20-18, 28, 30, 36, 38, 44). Every function takes the society time zone (IANA,
 * `ctx.society.timezone`, default `Asia/Kolkata`) and never reads the clock: callers pass `now` from `lib/clock`. `Intl` only.
 */
export const DEFAULT_TZ = 'Asia/Kolkata';

const YMD = /^(\d{4})-(\d{2})-(\d{2})$/;
const YM = /^(\d{4})-(0[1-9]|1[0-2])$/;
/** `HH:mm` (BR-20-18 pattern). */
export const HHMM = /^([01]\d|2[0-3]):[0-5]\d$/;

export function isYmd(s: unknown): s is string {
  if (typeof s !== 'string') return false;
  const m = YMD.exec(s);
  if (!m) return false;
  return new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]))).toISOString().slice(0, 10) === s;
}
export const isYm = (s: unknown): s is string => typeof s === 'string' && YM.test(s);
export const isHhmm = (s: unknown): s is string => typeof s === 'string' && HHMM.test(s);
const ymdMs = (ymd: string): number => {
  const m = YMD.exec(ymd);
  if (!m) throw new RangeError(`invalid date ${ymd}`);
  return Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
};
export const addDaysYmd = (ymd: string, days: number): string =>
  new Date(ymdMs(ymd) + days * 86_400_000).toISOString().slice(0, 10);
/** Whole days from `a` to `b` (`b − a`). */
export const daysBetween = (a: string, b: string): number => Math.round((ymdMs(b) - ymdMs(a)) / 86_400_000);
/** Weekday of a calendar date, 0 = Sunday … 6 = Saturday (the bit index of `workDaysMask` / `weeklyOffMask`). */
export const weekdayOf = (ymd: string): number => new Date(ymdMs(ymd)).getUTCDay();
/** Every date from `from` to `to` inclusive. */
export function datesBetween(from: string, to: string): string[] {
  const out: string[] = [];
  for (let d = from; d <= to; d = addDaysYmd(d, 1)) out.push(d);
  return out;
}
/** `YYYY-MM` of a date. */
export const monthOf = (ymd: string): string => ymd.slice(0, 7);
export function daysInMonth(ym: string): number {
  const [y, m] = ym.split('-').map(Number) as [number, number];
  return new Date(Date.UTC(y, m, 0)).getUTCDate();
}
/** First and last date of `YYYY-MM`. */
export const monthRange = (ym: string): { from: string; to: string } => ({
  from: `${ym}-01`,
  to: `${ym}-${String(daysInMonth(ym)).padStart(2, '0')}`,
});
/** `YYYY-MM-DD` plus `months` calendar months, clamped to the end of the target month (BR-20-48 police expiry). */
export function addMonthsYmd(ymd: string, months: number): string {
  const [y, m] = monthOf(ymd).split('-').map(Number) as [number, number];
  const ym = new Date(Date.UTC(y, m - 1 + months, 1)).toISOString().slice(0, 7);
  const day = Math.min(Number(ymd.slice(8, 10)), daysInMonth(ym));
  return `${ym}-${String(day).padStart(2, '0')}`;
}
/** `YYYY-MM-DD` minus `years` (BR-20-2 age check; 29 Feb → 28 Feb). */
export const addYearsYmd = (ymd: string, years: number): string => addMonthsYmd(ymd, years * 12);

// ------------------------------------------------------------------ time of day
/** `HH:mm` of a TIME column (`'07:30:00'` → `'07:30'`); null stays null. */
export function hhmm(t: string | null | undefined): string | null {
  if (t === null || t === undefined) return null;
  return t.slice(0, 5);
}
/** Minutes since midnight of `HH:mm` or `HH:mm:ss`. */
export function minutesOf(t: string): number {
  return Number(t.slice(0, 2)) * 60 + Number(t.slice(3, 5));
}
/** `HH:mm` from minutes since midnight (wraps at 24 h). */
export function hhmmOf(minutes: number): string {
  const m = ((minutes % 1440) + 1440) % 1440;
  return `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`;
}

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
/** Local calendar date of a UTC instant (BR-20-28 `workDate`). */
export function localDateOf(at: Date, tz = DEFAULT_TZ): string {
  const p = parts(at, tz);
  return `${p.year}-${p.month}-${p.day}`;
}
/** Local `HH:mm` of a UTC instant (notifications, 8.23 schedule). */
export function localTimeOf(at: Date, tz = DEFAULT_TZ): string {
  const p = parts(at, tz);
  return `${p.hour}:${p.minute}`;
}
export const todayIn = (now: Date, tz = DEFAULT_TZ): string => localDateOf(now, tz);
/** Offset (ms) of the zone at an instant: local wall clock − UTC. */
function offsetAt(at: Date, tz: string): number {
  const p = parts(at, tz);
  const asUtc = Date.UTC(
    Number(p.year),
    Number(p.month) - 1,
    Number(p.day),
    Number(p.hour),
    Number(p.minute),
    Number(p.second),
  );
  return asUtc - Math.floor(at.getTime() / 1000) * 1000;
}
/** The UTC instant of a local wall-clock time `ymd` + `HH:mm` (DST zones: the first matching instant; India has no DST). */
export function zonedToUtc(ymd: string, time: string, tz = DEFAULT_TZ): Date {
  const wall = ymdMs(ymd) + minutesOf(time) * 60_000;
  let guess = wall - offsetAt(new Date(wall), tz);
  guess = wall - offsetAt(new Date(guess), tz);
  return new Date(guess);
}
/** Local midnight starting `ymd`. */
export const startOfLocalDay = (ymd: string, tz = DEFAULT_TZ): Date => zonedToUtc(ymd, '00:00', tz);
/**
 * BR-20-38 / T20-04: the UTC start and end of a shift on `dutyDate`; `endTime ≤ startTime` ends the next day. `minutes` is the duration.
 */
export function shiftInstants(
  dutyDate: string,
  startTime: string,
  endTime: string,
  tz = DEFAULT_TZ,
): { startAt: Date; endAt: Date; minutes: number } {
  const overnight = minutesOf(endTime) <= minutesOf(startTime);
  const startAt = zonedToUtc(dutyDate, startTime, tz);
  const endAt = zonedToUtc(overnight ? addDaysYmd(dutyDate, 1) : dutyDate, endTime, tz);
  return { startAt, endAt, minutes: Math.round((endAt.getTime() - startAt.getTime()) / 60_000) };
}
/** Duration in minutes of a time pair (overnight when `end ≤ start`), zone-free (8.3 default shift check). */
export function spanMinutes(startTime: string, endTime: string): number {
  const d = minutesOf(endTime) - minutesOf(startTime);
  return d <= 0 ? d + 1440 : d;
}
/** Whole minutes from `a` to `b` (floored; may be negative). */
export const wholeMinutes = (a: Date, b: Date): number => Math.floor((b.getTime() - a.getTime()) / 60_000);
