import { now } from '../../lib/clock';
import type { Frequency } from './reports.constants';
import { addDaysTo, localToUtc, societyToday } from './reports.dates';

/**
 * BR-24-28 next-run math: the slot is a society-local wall time (`timeOfDay`) on every day (DAILY), on an ISO weekday (WEEKLY, Monday = 1)
 * or on a day of the month 1–28 (MONTHLY), converted to UTC with the IANA zone. Pure apart from the clock default.
 */
export interface Slot {
  frequency: Frequency;
  dayOfWeek: number | null;
  dayOfMonth: number | null;
  timeOfDay: string;
}

const isoWeekday = (date: string): number => {
  const d = new Date(`${date}T00:00:00Z`).getUTCDay();
  return d === 0 ? 7 : d;
};
const matches = (s: Slot, date: string): boolean =>
  s.frequency === 'DAILY' ||
  (s.frequency === 'WEEKLY' && isoWeekday(date) === s.dayOfWeek) ||
  (s.frequency === 'MONTHLY' && Number(date.slice(8, 10)) === s.dayOfMonth);

/** The first slot strictly after `after` (UTC). */
export function nextRunAt(s: Slot, timezone = 'Asia/Kolkata', after: Date = now()): Date {
  // start one day before the local date of `after` so a zone ahead of UTC never skips today's slot
  let date = addDaysTo(societyToday(timezone, after), -1);
  for (let i = 0; i < 70; i++, date = addDaysTo(date, 1)) {
    if (!matches(s, date)) continue;
    const at = localToUtc(date, s.timeOfDay, timezone);
    if (at.getTime() > after.getTime()) return at;
  }
  throw new Error('no schedule slot found within 70 days');
}
/** The next `n` slots after `after` (editor preview, README 4.5 `nextRuns`). */
export function nextRuns(s: Slot, timezone = 'Asia/Kolkata', after: Date = now(), n = 3): Date[] {
  const out: Date[] = [];
  let from = after;
  for (let i = 0; i < n; i++) {
    from = nextRunAt(s, timezone, from);
    out.push(from);
  }
  return out;
}
