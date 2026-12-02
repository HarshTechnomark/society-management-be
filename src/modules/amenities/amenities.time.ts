/**
 * PURE local-time helpers of module 18 (spec step 5 `time.service.ts`; BR-18-10, BR-18-16, section 14 DST rows). Every function takes the society
 * time zone (IANA, `ctx.society.timezone`, default `Asia/Kolkata`) and never reads the clock: callers pass `now` from `lib/clock`.
 * Built on `Intl` only (no date library): a local wall time that does not exist on a DST day resolves to `null`.
 */
export const DEFAULT_TZ = 'Asia/Kolkata';
const MIN = 60_000;
const DAY_MIN = 1440;

const HM = /^([01]\d|2[0-3]):([0-5]\d)(?::[0-5]\d)?$/;
/** `HH:mm` (or `HH:mm:ss` from a TIME column, or `24:00`) → minutes of the day (0–1440). Throws on anything else. */
export function parseHm(s: string): number {
  if (s === '24:00' || s === '24:00:00') return DAY_MIN;
  const m = HM.exec(s);
  if (!m) throw new RangeError(`invalid time ${s}`);
  return Number(m[1]) * 60 + Number(m[2]);
}
export const isHm = (s: unknown, allow24 = false): s is string =>
  typeof s === 'string' && (HM.test(s) ? s.length === 5 : allow24 && s === '24:00');
/** Minutes of the day → `HH:mm` (1440 → `24:00`). */
export function fmtHm(minutes: number): string {
  const h = Math.floor(minutes / 60);
  const m = minutes % 60;
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}`;
}
/** `HH:mm:ss` TIME value → `HH:mm`. */
export const hm = (s: string | null): string | null => (s === null ? null : fmtHm(parseHm(s)));

const YMD = /^(\d{4})-(\d{2})-(\d{2})$/;
export function isYmd(s: unknown): s is string {
  if (typeof s !== 'string') return false;
  const m = YMD.exec(s);
  if (!m) return false;
  const d = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])));
  return d.toISOString().slice(0, 10) === s;
}
const ymdMs = (ymd: string): number => {
  const m = YMD.exec(ymd);
  if (!m) throw new RangeError(`invalid date ${ymd}`);
  return Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
};
/** Weekday of a calendar date, 0 = Sunday (BR-18-4). */
export const weekdayOf = (ymd: string): number => new Date(ymdMs(ymd)).getUTCDay();
export const addDaysYmd = (ymd: string, days: number): string =>
  new Date(ymdMs(ymd) + days * 86_400_000).toISOString().slice(0, 10);
/** Whole days from `a` to `b` (`b − a`). */
export const daysBetween = (a: string, b: string): number => Math.round((ymdMs(b) - ymdMs(a)) / 86_400_000);
export const isWeekend = (ymd: string): boolean => {
  const d = weekdayOf(ymd);
  return d === 0 || d === 6;
};
/** BR-18-16 week: Monday to Sunday containing `ymd`. */
export function weekBounds(ymd: string): { from: string; to: string } {
  const back = (weekdayOf(ymd) + 6) % 7;
  const from = addDaysYmd(ymd, -back);
  return { from, to: addDaysYmd(from, 6) };
}
/** BR-18-16 month: the calendar month containing `ymd`. */
export function monthBounds(ymd: string): { from: string; to: string } {
  const from = `${ymd.slice(0, 7)}-01`;
  const next = new Date(ymdMs(from));
  next.setUTCMonth(next.getUTCMonth() + 1);
  return { from, to: addDaysYmd(next.toISOString().slice(0, 10), -1) };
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
/** Local calendar date and minute of the day of a UTC instant. */
export function toLocal(at: Date, tz = DEFAULT_TZ): { date: string; minutes: number } {
  const p = Object.fromEntries(
    formatter(tz)
      .formatToParts(at)
      .map(x => [x.type, x.value]),
  ) as Record<string, string>;
  return {
    date: `${p.year}-${p.month}-${p.day}`,
    minutes: Number(p.hour) * 60 + Number(p.minute),
  };
}
/** Offset of the zone at an instant, in ms (local − UTC). */
function offsetMs(at: Date, tz: string): number {
  const p = Object.fromEntries(
    formatter(tz)
      .formatToParts(at)
      .map(x => [x.type, x.value]),
  ) as Record<string, string>;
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
/**
 * The UTC instant of a local wall time (`minutes` 0–1440; 1440 is the next day 00:00, section 14 "Booking ending at 24:00"). Returns `null` when
 * that wall time does not exist (spring-forward gap); an ambiguous time (fall-back) resolves to the earlier instant.
 */
export function localToUtc(ymd: string, minutes: number, tz = DEFAULT_TZ): Date | null {
  const date = minutes === DAY_MIN ? addDaysYmd(ymd, 1) : ymd;
  const mins = minutes === DAY_MIN ? 0 : minutes;
  const wall = ymdMs(date) + mins * MIN;
  const candidates = new Set<number>();
  for (const probe of [wall - 86_400_000, wall, wall + 86_400_000])
    candidates.add(wall - offsetMs(new Date(probe), tz));
  const hits = [...candidates]
    .filter(c => {
      const l = toLocal(new Date(c), tz);
      return l.date === date && l.minutes === mins;
    })
    .sort((a, b) => a - b);
  return hits.length ? new Date(hits[0]!) : null;
}
/** Today in the society zone. */
export const todayIn = (now: Date, tz = DEFAULT_TZ): string => toLocal(now, tz).date;
/** `17:00–21:00` (en dash, as the spec's labels). */
export const rangeLabel = (start: string, end: string): string => `${start}–${end}`;
/** Minutes between two instants (exact). */
export const minutesBetween = (a: Date, b: Date): number => Math.round((b.getTime() - a.getTime()) / MIN);
