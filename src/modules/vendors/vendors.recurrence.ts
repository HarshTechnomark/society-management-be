import { MONTH_STEP, type Frequency } from './vendors.constants';
import { addDaysYmd, daysInMonth, weekdayOf } from './vendors.time';

/** PURE calendar recurrence of BR-21-53 / BR-21-54 (no clock: callers pass dates). */
export interface Recurrence {
  frequency: Frequency;
  intervalCount: number;
  /** ISO 1 = Monday … 7 = Sunday (WEEKLY). */
  weekday?: number | null;
  /** 1–31, clamped to the month's last day (month-based). */
  dayOfMonth?: number | null;
  startDate: string;
  endDate?: string | null;
}
/** BR-21-53 combination check (false → `422 INVALID_RECURRENCE`). */
export function recurrenceValid(r: Partial<Recurrence>): boolean {
  if (!r.frequency || !r.startDate) return false;
  const n = r.intervalCount ?? 1;
  if (!Number.isInteger(n) || n < 1 || n > 12) return false;
  if (r.frequency === 'DAILY') return r.weekday == null && r.dayOfMonth == null;
  if (r.frequency === 'WEEKLY')
    return r.weekday != null && r.weekday >= 1 && r.weekday <= 7 && r.dayOfMonth == null;
  return r.dayOfMonth != null && r.dayOfMonth >= 1 && r.dayOfMonth <= 31 && r.weekday == null;
}
const isoWeekday = (ymd: string) => ((weekdayOf(ymd) + 6) % 7) + 1;
function monthDate(startDate: string, monthsAhead: number, dayOfMonth: number): string {
  const y0 = Number(startDate.slice(0, 4));
  const m0 = Number(startDate.slice(5, 7)) - 1 + monthsAhead;
  const y = y0 + Math.floor(m0 / 12);
  const m = (m0 % 12) + 1;
  const ym = `${y}-${String(m).padStart(2, '0')}`;
  return `${ym}-${String(Math.min(dayOfMonth, daysInMonth(ym))).padStart(2, '0')}`;
}
/** Occurrence k (k = 0, 1, …) or null past `endDate`. */
export function occurrence(r: Recurrence, k: number): string | null {
  let d: string;
  if (r.frequency === 'DAILY') d = addDaysYmd(r.startDate, k * r.intervalCount);
  else if (r.frequency === 'WEEKLY') {
    const shift = (r.weekday! - isoWeekday(r.startDate) + 7) % 7;
    d = addDaysYmd(r.startDate, shift + 7 * r.intervalCount * k);
  } else {
    const step = MONTH_STEP[r.frequency]! * r.intervalCount;
    // the first month-based date may fall before startDate (day already passed): skip it
    const first = monthDate(r.startDate, 0, r.dayOfMonth!) < r.startDate ? 1 : 0;
    d = first
      ? monthDate(r.startDate, step * (k + 1), r.dayOfMonth!)
      : monthDate(r.startDate, step * k, r.dayOfMonth!);
  }
  return r.endDate && d > r.endDate ? null : d;
}
/** The next `count` occurrences on or after `from` (preview: 12; `nextDueDate`: 1). */
export function occurrencesFrom(r: Recurrence, from: string, count: number): string[] {
  const out: string[] = [];
  for (let k = 0; out.length < count && k < 100_000; k++) {
    const d = occurrence(r, k);
    if (d === null) break;
    if (d >= from) out.push(d);
  }
  return out;
}
/** `nextDueDate` = first occurrence ≥ max(today, startDate), or null (ended). */
export const nextDue = (r: Recurrence, today: string): string | null =>
  occurrencesFrom(r, today > r.startDate ? today : r.startDate, 1)[0] ?? null;
/** BR-21-54 `occurrenceKey`. */
export const occurrenceKey = (date: string): string => `D:${date}`;
/** BR-21-55 meter occurrence key: `M:<target>`. */
export const meterOccurrenceKey = (targetMilli: number): string => `M:${targetMilli}`;
