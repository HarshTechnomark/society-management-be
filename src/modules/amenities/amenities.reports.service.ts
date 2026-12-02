import { QueryTypes } from 'sequelize';
import { sequelize } from '../../models';
import { roundHalfUp } from '../../lib/money';
import { ReadTimeoutError } from '../billing/billing.public';
import { getSocietyInfo } from '../access-control/access-control.access';
import { UnprocessableError } from '../../utils/errors';
import { ERR, LIMITS } from './amenities.constants';
import { fixedSlotsOn, hoursOn } from './amenities.rules';
import { holidaySet, rangeWithin } from './amenities.shared';
import { DEFAULT_TZ, addDaysYmd, hm, localToUtc, parseHm, weekdayOf } from './amenities.time';
import type { FixedSlot, OpeningHour } from './amenities.types';

/**
 * Part 18.3 reports: 8.18 `GET /amenities/reports/summary` and the module 24 reader `amenityReports.utilisation` (8.22, T18-36).
 * Read-only, scoped by `societyId`. The utilisation reader honours `deadlineMs` twice: the MySQL `MAX_EXECUTION_TIME` hint on each SELECT
 * and the elapsed time of the whole read (`ReadTimeoutError`, the class module 11 exports). `replica` is accepted; there is no replica yet.
 */
export { ReadTimeoutError };

const TIMEOUT_CODES = new Set([3024, 1317, 1969]);
const isTimeout = (err: unknown): boolean => {
  const e = err as { original?: { errno?: number }; parent?: { errno?: number }; errno?: number };
  return TIMEOUT_CODES.has(Number(e?.original?.errno ?? e?.parent?.errno ?? e?.errno));
};
async function readRows<T extends object>(
  sql: string,
  replacements: Record<string, unknown>,
  deadlineMs?: number,
): Promise<T[]> {
  const text =
    deadlineMs && deadlineMs > 0
      ? sql.replace(
          /^\s*SELECT\b/i,
          `SELECT /*+ MAX_EXECUTION_TIME(${Math.max(1, Math.floor(deadlineMs))}) */`,
        )
      : sql;
  try {
    return await sequelize.query<T>(text, { replacements, type: QueryTypes.SELECT });
  } catch (err) {
    if (isTimeout(err)) throw new ReadTimeoutError();
    throw err;
  }
}

const n = (v: unknown): number => Number(v ?? 0);
const json = <T>(v: unknown): T => (typeof v === 'string' ? (JSON.parse(v) as T) : (v as T));
/** Minutes as hours with `decimals` (half-up). */
export function hoursText(minutes: number, decimals: 1 | 2): string {
  const scale = decimals === 1 ? 10 : 100;
  const c = roundHalfUp(minutes * scale, 60);
  return `${Math.trunc(c / scale)}.${String(c % scale).padStart(decimals, '0')}`;
}
/** `part ÷ whole × 100`, 2 decimals half-up; `'0.00'` when `whole` is 0. */
export function pct2(part: number, whole: number): string {
  if (whole <= 0) return '0.00';
  const c = roundHalfUp(part * 10_000, whole);
  return `${Math.trunc(c / 100)}.${String(c % 100).padStart(2, '0')}`;
}
function assertRange(from: string, to: string): void {
  if (!rangeWithin(from, to, LIMITS.listRangeMaxDays))
    throw new UnprocessableError(ERR.rangeTooLarge, 'Choose a range of at most 366 days', [
      { field: 'to', message: 'At most 366 days after from, and not before it' },
    ]);
}

// ------------------------------------------------------------------ 8.18 summary
export interface SummaryRow {
  amenityId: number;
  name: string;
  bookings: number;
  completed: number;
  cancelled: number;
  noShows: number;
  bookedHours: string;
  feeBilledPaise: number;
  creditedPaise: number;
  damageChargedPaise: number;
  depositsHeldPaise: number;
}
const BOOKED_SQL = "('CONFIRMED','CHECKED_IN','COMPLETED','NO_SHOW')";

/**
 * 8.18. `bookings` counts every booking except WAITLISTED, EXPIRED and REJECTED; `bookedHours` sums CONFIRMED, CHECKED_IN, COMPLETED and
 * NO_SHOW; `feeBilledPaise` = Σ (chargeTotalPaise − creditedPaise) (the full charge of a kept booking, the retained part of a cancelled or
 * expired one); `depositsHeldPaise` = deposits HELD or SETTLING (received, not yet refunded).
 */
export async function bookingSummary(
  societyId: number,
  q: { from: string; to: string; amenityId?: number },
): Promise<{ from: string; to: string; rows: SummaryRow[]; totals: Omit<SummaryRow, 'amenityId' | 'name'> }> {
  assertRange(q.from, q.to);
  const filter = q.amenityId ? 'AND b.amenityId = :amenityId' : '';
  const agg = await readRows<Record<string, unknown>>(
    `SELECT b.amenityId,
            SUM(b.status NOT IN ('WAITLISTED','EXPIRED','REJECTED')) AS bookings,
            SUM(b.status = 'COMPLETED') AS completed,
            SUM(b.status = 'CANCELLED') AS cancelled,
            SUM(b.status = 'NO_SHOW') AS noShows,
            SUM(CASE WHEN b.status IN ${BOOKED_SQL} THEN TIMESTAMPDIFF(MINUTE, b.startAt, b.endAt) ELSE 0 END) AS bookedMinutes,
            SUM(b.chargeTotalPaise - b.creditedPaise) AS feeBilledPaise,
            SUM(b.creditedPaise) AS creditedPaise,
            SUM(b.damageChargedPaise) AS damageChargedPaise,
            SUM(CASE WHEN b.depositStatus IN ('HELD','SETTLING') THEN b.depositPaise ELSE 0 END) AS depositsHeldPaise
       FROM bookings b
      WHERE b.societyId = :societyId AND b.localDate BETWEEN :from AND :to ${filter}
      GROUP BY b.amenityId`,
    { societyId, from: q.from, to: q.to, amenityId: q.amenityId ?? null },
  );
  const byId = new Map(agg.map(r => [n(r.amenityId), r]));
  const amenities = await readRows<{ id: number; name: string; deletedAt: Date | null }>(
    `SELECT id, name, deletedAt FROM amenities WHERE societyId = :societyId ${q.amenityId ? 'AND id = :amenityId' : ''}
      ORDER BY sortOrder ASC, name ASC, id ASC`,
    { societyId, amenityId: q.amenityId ?? null },
  );
  const rows: SummaryRow[] = [];
  const minutes = new Map<number, number>();
  for (const a of amenities) {
    const r = byId.get(n(a.id));
    if (a.deletedAt && !r) continue;
    minutes.set(n(a.id), n(r?.bookedMinutes));
    rows.push({
      amenityId: n(a.id),
      name: a.name,
      bookings: n(r?.bookings),
      completed: n(r?.completed),
      cancelled: n(r?.cancelled),
      noShows: n(r?.noShows),
      bookedHours: hoursText(n(r?.bookedMinutes), 1),
      feeBilledPaise: n(r?.feeBilledPaise),
      creditedPaise: n(r?.creditedPaise),
      damageChargedPaise: n(r?.damageChargedPaise),
      depositsHeldPaise: n(r?.depositsHeldPaise),
    });
  }
  const sum = (k: keyof SummaryRow) => rows.reduce((s, r) => s + n(r[k]), 0);
  return {
    from: q.from,
    to: q.to,
    rows,
    totals: {
      bookings: sum('bookings'),
      completed: sum('completed'),
      cancelled: sum('cancelled'),
      noShows: sum('noShows'),
      bookedHours: hoursText(
        [...minutes.values()].reduce((s, m) => s + m, 0),
        1,
      ),
      feeBilledPaise: sum('feeBilledPaise'),
      creditedPaise: sum('creditedPaise'),
      damageChargedPaise: sum('damageChargedPaise'),
      depositsHeldPaise: sum('depositsHeldPaise'),
    },
  };
}

// ------------------------------------------------------------------ 8.22 utilisation (module 24)
export interface UtilisationQueryIn {
  from: string;
  to: string;
  amenityId?: number;
  groupBy: 'AMENITY' | 'MONTH';
}
export interface UtilisationRowOut {
  amenityId: number;
  amenityName: string;
  period: string | null;
  bookedSlots: number;
  availableSlots: number;
  bookedHours: string;
  availableHours: string;
  utilisationPct: string;
  bookings: number;
  noShows: number;
  noShowRatePct: string;
  revenuePaise: number;
}
interface Acc {
  amenityId: number;
  amenityName: string;
  period: string | null;
  bookedSlots: number;
  availableSlots: number;
  bookedMin: number;
  availMin: number;
  bookings: number;
  noShows: number;
  revenuePaise: number;
}
interface AmenityRow {
  id: number;
  name: string;
  capacity: number;
  bookingMode: string;
  slotModel: string;
  fixedSlots: unknown;
  openingHours: unknown;
  slotGranularityMinutes: number | null;
  checkInTime: string | null;
  checkOutTime: string | null;
  closedOnHolidays: number | boolean;
}
type Span = { s: number; e: number };

/** Minutes of `[s, e)` not covered by the (possibly overlapping) spans. */
function uncoveredMinutes(s: number, e: number, spans: Span[]): number {
  const cut = spans
    .map(x => ({ s: Math.max(s, x.s), e: Math.min(e, x.e) }))
    .filter(x => x.s < x.e)
    .sort((a, b) => a.s - b.s);
  let covered = 0;
  let curS = -1;
  let curE = -1;
  for (const c of cut) {
    if (c.s > curE) {
      covered += curE - curS;
      curS = c.s;
      curE = c.e;
    } else curE = Math.max(curE, c.e);
  }
  covered += curE - curS;
  return Math.max(0, Math.round((e - s - covered) / 60_000));
}
const overlaps = (s: number, e: number, spans: Span[]): boolean => spans.some(x => x.s < e && s < x.e);

/**
 * 8.22 / T18-36: utilisation = booked ÷ available. Available is the opening hours (FREE_DURATION), the fixed slots (FIXED_SLOTS) or the
 * nights (NIGHTLY, 24 h each) of every day of the range, minus blackout time (a fixed slot or night touched by a blackout is removed whole)
 * and minus holiday closures; SHARED amenities multiply by capacity (booked by headcount). Booked counts CONFIRMED, CHECKED_IN, COMPLETED
 * and NO_SHOW by `localDate`; `bookedSlots` / `availableSlots` count fixed slots, nights, or `slotGranularityMinutes` units of free time.
 * `noShowRatePct` = NO_SHOW ÷ those bookings; `revenuePaise` = Σ chargeTotalPaise − creditedPaise + damageChargedPaise of every booking.
 */
export async function utilisationReport(
  societyId: number,
  q: UtilisationQueryIn,
  opts: { deadlineMs: number; replica?: boolean },
): Promise<{
  rows: UtilisationRowOut[];
  total: number;
  totals?: {
    bookedHours: string;
    availableHours: string;
    utilisationPct: string;
    noShowRatePct: string;
    revenuePaise: number;
  };
}> {
  assertRange(q.from, q.to);
  const started = Date.now();
  const deadline = opts.deadlineMs;
  const check = () => {
    if (deadline > 0 && Date.now() - started > deadline) throw new ReadTimeoutError();
  };
  const tz = (await getSocietyInfo(societyId))?.timezone || DEFAULT_TZ;
  const params = { societyId, from: q.from, to: q.to, amenityId: q.amenityId ?? null };
  const amenities = await readRows<AmenityRow>(
    `SELECT a.id, a.name, a.capacity, a.bookingMode, a.slotModel, a.fixedSlots, a.openingHours, a.slotGranularityMinutes,
            a.checkInTime, a.checkOutTime, r.closedOnHolidays
       FROM amenities a JOIN amenity_rules r ON r.amenityId = a.id
      WHERE a.societyId = :societyId AND a.deletedAt IS NULL ${q.amenityId ? 'AND a.id = :amenityId' : ''}
      ORDER BY a.sortOrder ASC, a.name ASC, a.id ASC`,
    params,
    deadline,
  );
  check();
  const bookings = await readRows<Record<string, unknown>>(
    `SELECT amenityId, status, localDate, startAt, endAt, headcount, nights, chargeTotalPaise, creditedPaise, damageChargedPaise
       FROM bookings
      WHERE societyId = :societyId AND localDate BETWEEN :from AND :to AND status <> 'WAITLISTED'
            ${q.amenityId ? 'AND amenityId = :amenityId' : ''}`,
    params,
    deadline,
  );
  check();
  const fromUtc = localToUtc(q.from, 0, tz) ?? new Date(`${q.from}T00:00:00Z`);
  const toUtc = localToUtc(addDaysYmd(q.to, 2), 0, tz) ?? new Date(`${q.to}T00:00:00Z`);
  const blackouts = await readRows<{ amenityId: number | null; startAt: Date; endAt: Date }>(
    `SELECT amenityId, startAt, endAt FROM amenity_blackouts
      WHERE societyId = :societyId AND startAt < :toUtc AND endAt > :fromUtc`,
    { societyId, fromUtc, toUtc },
    deadline,
  );
  check();
  const holidays = await holidaySet(societyId, q.from, q.to);
  check();

  const acc = new Map<string, Acc>();
  const keyOf = (amenityId: number, ymd: string) =>
    `${amenityId}|${q.groupBy === 'MONTH' ? ymd.slice(0, 7) : ''}`;
  const get = (a: AmenityRow, ymd: string): Acc => {
    const k = keyOf(n(a.id), ymd);
    let x = acc.get(k);
    if (!x) {
      x = {
        amenityId: n(a.id),
        amenityName: a.name,
        period: q.groupBy === 'MONTH' ? ymd.slice(0, 7) : null,
        bookedSlots: 0,
        availableSlots: 0,
        bookedMin: 0,
        availMin: 0,
        bookings: 0,
        noShows: 0,
        revenuePaise: 0,
      };
      acc.set(k, x);
    }
    return x;
  };
  const days: string[] = [];
  for (let d = q.from; d <= q.to; d = addDaysYmd(d, 1)) days.push(d);

  for (const a of amenities) {
    const spans: Span[] = blackouts
      .filter(b => b.amenityId === null || n(b.amenityId) === n(a.id))
      .map(b => ({ s: new Date(b.startAt).getTime(), e: new Date(b.endAt).getTime() }));
    const mult = a.bookingMode === 'SHARED' ? n(a.capacity) : 1;
    const gran = n(a.slotGranularityMinutes) || 30;
    const fixed = json<FixedSlot[] | null>(a.fixedSlots);
    const hours = json<OpeningHour[] | null>(a.openingHours) ?? [];
    for (const d of days) {
      const x = get(a, d);
      if (Boolean(a.closedOnHolidays) && holidays.has(d)) continue;
      const wd = weekdayOf(d);
      if (a.slotModel === 'FIXED_SLOTS') {
        for (const sl of fixedSlotsOn(fixed, wd)) {
          const s = localToUtc(d, parseHm(sl.start), tz);
          const e = localToUtc(d, parseHm(sl.end), tz);
          if (!s || !e || overlaps(s.getTime(), e.getTime(), spans)) continue;
          x.availableSlots += mult;
          x.availMin += Math.round((e.getTime() - s.getTime()) / 60_000) * mult;
        }
      } else if (a.slotModel === 'FREE_DURATION') {
        const h = hoursOn(hours, wd);
        if (!h) continue;
        const s = localToUtc(d, h.open, tz);
        const e = localToUtc(d, h.close, tz);
        if (!s || !e) continue;
        const free = uncoveredMinutes(s.getTime(), e.getTime(), spans);
        x.availMin += free * mult;
        x.availableSlots += Math.floor(free / gran) * mult;
      } else {
        const s = localToUtc(d, parseHm(hm(a.checkInTime) ?? '12:00'), tz);
        const e = localToUtc(addDaysYmd(d, 1), parseHm(hm(a.checkOutTime) ?? '11:00'), tz);
        if (!s || !e || overlaps(s.getTime(), e.getTime(), spans)) continue;
        x.availableSlots += mult;
        x.availMin += 1440 * mult;
      }
    }
  }
  const byId = new Map(amenities.map(a => [n(a.id), a]));
  for (const b of bookings) {
    const a = byId.get(n(b.amenityId));
    if (!a) continue;
    const ymd = String(b.localDate).slice(0, 10);
    const x = get(a, ymd);
    x.revenuePaise += n(b.chargeTotalPaise) - n(b.creditedPaise) + n(b.damageChargedPaise);
    const status = String(b.status);
    if (!['CONFIRMED', 'CHECKED_IN', 'COMPLETED', 'NO_SHOW'].includes(status)) continue;
    x.bookings += 1;
    if (status === 'NO_SHOW') x.noShows += 1;
    const mult = a.bookingMode === 'SHARED' ? n(b.headcount) : 1;
    if (a.slotModel === 'NIGHTLY') {
      const nights = n(b.nights) || 1;
      x.bookedSlots += nights * mult;
      x.bookedMin += nights * 1440 * mult;
    } else {
      const minutes = Math.round(
        (new Date(b.endAt as Date).getTime() - new Date(b.startAt as Date).getTime()) / 60_000,
      );
      x.bookedMin += minutes * mult;
      x.bookedSlots +=
        a.slotModel === 'FIXED_SLOTS'
          ? mult
          : Math.floor(minutes / (n(a.slotGranularityMinutes) || 30)) * mult;
    }
  }
  check();
  const list = [...acc.values()];
  const rows: UtilisationRowOut[] = list.map(x => ({
    amenityId: x.amenityId,
    amenityName: x.amenityName,
    period: x.period,
    bookedSlots: x.bookedSlots,
    availableSlots: x.availableSlots,
    bookedHours: hoursText(x.bookedMin, 2),
    availableHours: hoursText(x.availMin, 2),
    utilisationPct: pct2(x.bookedMin, x.availMin),
    bookings: x.bookings,
    noShows: x.noShows,
    noShowRatePct: pct2(x.noShows, x.bookings),
    revenuePaise: x.revenuePaise,
  }));
  const s = (f: (a: Acc) => number) => list.reduce((t, a) => t + f(a), 0);
  return {
    rows,
    total: rows.length,
    totals: {
      bookedHours: hoursText(
        s(a => a.bookedMin),
        2,
      ),
      availableHours: hoursText(
        s(a => a.availMin),
        2,
      ),
      utilisationPct: pct2(
        s(a => a.bookedMin),
        s(a => a.availMin),
      ),
      noShowRatePct: pct2(
        s(a => a.noShows),
        s(a => a.bookings),
      ),
      revenuePaise: s(a => a.revenuePaise),
    },
  };
}
