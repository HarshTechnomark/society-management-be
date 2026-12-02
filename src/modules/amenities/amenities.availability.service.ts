import { Op } from 'sequelize';
import { Amenity, AmenityBlackout, Booking } from '../../models';
import { now } from '../../lib/clock';
import { kv } from '../../lib/kv';
import { logger } from '../../lib/logger';
import type { Ctx } from '../../types/context';
import { NotFoundError, UnprocessableError, ValidationError } from '../../utils/errors';
import {
  ACTIVE_STATUSES,
  ERR,
  LIMITS,
  availabilityCacheKey,
  type BookedFor,
  type BookingStatus,
} from './amenities.constants';
import type { AvailabilityQuery, CalendarQuery } from './amenities.catalogue.validation';
import {
  availabilityRangeOk,
  blackoutHit,
  bookingConstraints,
  fixedSlotState,
  fixedSlotsOn,
  hoursOn,
} from './amenities.rules';
import {
  amenityConfigOf,
  amenitySettings,
  holidaySet,
  loadAmenity,
  rulesConfigOf,
  societyIdOf,
  tzOf,
  unitLabels,
} from './amenities.shared';
import { addDaysYmd, daysBetween, fmtHm, localToUtc, parseHm, todayIn, weekdayOf } from './amenities.time';
import type {
  AmenityConfig,
  AvailabilityDay,
  AvailabilityDto,
  AvailabilitySlot,
  BlackoutSpan,
  BusyInterval,
  Occupancy,
  RulesConfig,
} from './amenities.types';

/**
 * Part 18.1 availability (spec 8.5) and the admin calendar (8.6).
 *
 * The facts of one local date (active bookings and blackouts touching it, holiday flag) are cached in Redis under `am:av:<societyId>:<amenityId>:<date>`
 * for 30 s; every viewer's grid (states, `mine`, unit labels per BR-18-45, PAST) is derived from those facts on each request, so one cache entry
 * serves residents and admins. Writers drop the dates they touch with `availabilityChangedAfterCommit` (a booking touches every date from its
 * `localDate` to the local date of its `blockEndAt`; NIGHTLY: every night of the stay).
 */

interface BookingFact extends Occupancy {
  bookingNo: string;
}
interface DayFacts {
  bookings: BookingFact[];
  blackouts: BlackoutSpan[];
  holiday: boolean;
}

/** UTC window of a local date: 00:00 to 24:00 (NIGHTLY: the night, check-in to next day's check-out). */
function windowOf(date: string, cfg: AmenityConfig, tz: string): { from: Date; to: Date } {
  if (cfg.slotModel === 'NIGHTLY') {
    const from = localToUtc(date, parseHm(cfg.checkInTime!), tz) ?? localToUtc(date, 0, tz)!;
    const to = localToUtc(addDaysYmd(date, 1), parseHm(cfg.checkOutTime!), tz) ?? localToUtc(date, 1440, tz)!;
    return { from, to };
  }
  return { from: localToUtc(date, 0, tz)!, to: localToUtc(date, 1440, tz)! };
}

const ser = (f: DayFacts): string => JSON.stringify(f);
function de(s: string): DayFacts {
  const raw = JSON.parse(s) as DayFacts;
  const d = (x: unknown) => new Date(x as string);
  return {
    holiday: raw.holiday,
    bookings: raw.bookings.map(b => ({
      ...b,
      startAt: d(b.startAt),
      endAt: d(b.endAt),
      blockEndAt: d(b.blockEndAt),
    })),
    blackouts: raw.blackouts.map(b => ({ ...b, startAt: d(b.startAt), endAt: d(b.endAt) })),
  };
}

/** Facts of each date (cache first; one query pair for every date missing from the cache). */
async function factsFor(
  societyId: number,
  amenityId: number,
  cfg: AmenityConfig,
  dates: string[],
  tz: string,
): Promise<Map<string, DayFacts>> {
  const out = new Map<string, DayFacts>();
  const missing: string[] = [];
  for (const date of dates) {
    let hit: string | null = null;
    try {
      hit = await kv().cacheGet(availabilityCacheKey(societyId, amenityId, date));
    } catch (err) {
      logger.warn({ err }, 'amenities availability cache read failed');
    }
    if (hit) out.set(date, de(hit));
    else missing.push(date);
  }
  if (!missing.length) return out;
  const wins = new Map(missing.map(d => [d, windowOf(d, cfg, tz)]));
  const from = new Date(Math.min(...[...wins.values()].map(w => w.from.getTime())));
  const to = new Date(Math.max(...[...wins.values()].map(w => w.to.getTime())));
  const rows = await Booking.findAll({
    where: {
      societyId,
      amenityId,
      status: { [Op.in]: [...ACTIVE_STATUSES] },
      startAt: { [Op.lt]: to },
      blockEndAt: { [Op.gt]: from },
    },
    attributes: [
      'id',
      'bookingNo',
      'unitId',
      'bookedFor',
      'startAt',
      'endAt',
      'blockEndAt',
      'headcount',
      'status',
    ],
    order: [['startAt', 'ASC']],
  });
  const spans = await AmenityBlackout.findAll({
    where: {
      societyId,
      [Op.or]: [{ amenityId }, { amenityId: null }],
      startAt: { [Op.lt]: to },
      endAt: { [Op.gt]: from },
    },
    order: [['startAt', 'ASC']],
  });
  const hol = await holidaySet(societyId, missing[0]!, missing[missing.length - 1]!);
  for (const date of missing) {
    const w = wins.get(date)!;
    const f: DayFacts = {
      holiday: hol.has(date),
      bookings: rows
        .filter(b => b.startAt < w.to && b.blockEndAt > w.from)
        .map(b => ({
          id: b.id!,
          bookingNo: b.bookingNo,
          unitId: b.unitId,
          bookedFor: b.bookedFor as BookedFor,
          startAt: b.startAt,
          endAt: b.endAt,
          blockEndAt: b.blockEndAt,
          headcount: b.headcount,
          status: b.status,
        })),
      blackouts: spans
        .filter(b => b.startAt < w.to && b.endAt > w.from)
        .map(b => ({
          id: b.id!,
          amenityId: b.amenityId,
          kind: b.kind,
          title: b.title,
          startAt: b.startAt,
          endAt: b.endAt,
        })),
    };
    out.set(date, f);
    try {
      await kv().cacheSet(
        availabilityCacheKey(societyId, amenityId, date),
        ser(f),
        LIMITS.availabilityCacheSeconds,
      );
    } catch (err) {
      logger.warn({ err }, 'amenities availability cache write failed');
    }
  }
  return out;
}

interface Viewer {
  admin: boolean;
  myUnitIds: readonly number[];
  showBooker: boolean;
}

/** BR-18-45: a unit label is shown to admins, to the booking's own flat, and to residents only with `amenities.showBookerToResidents`. */
function labelFor(
  b: { unitId: number | null },
  v: Viewer,
  labels: Map<number, string>,
): string | null | undefined {
  if (b.unitId === null) return undefined;
  if (v.admin || v.showBooker || v.myUnitIds.includes(b.unitId)) return labels.get(b.unitId) ?? null;
  return undefined;
}

function dayBlackouts(f: DayFacts) {
  return f.blackouts.map(b => ({
    id: b.id,
    title: b.title,
    startAt: b.startAt.toISOString(),
    endAt: b.endAt.toISOString(),
  }));
}

function buildDays(o: {
  amenityId: number;
  cfg: AmenityConfig;
  rules: RulesConfig;
  dates: string[];
  facts: Map<string, DayFacts>;
  today: string;
  at: Date;
  tz: string;
  viewer: Viewer;
  labels: Map<number, string>;
}): AvailabilityDay[] {
  const { cfg, rules, viewer } = o;
  return o.dates.map(date => {
    const f = o.facts.get(date)!;
    const holidayClosed = rules.closedOnHolidays && f.holiday;
    const beyond = daysBetween(o.today, date) > rules.maxAdvanceDays;
    const day = weekdayOf(date);
    if (cfg.slotModel === 'FIXED_SLOTS') {
      const defs = fixedSlotsOn(cfg.fixedSlots, day);
      const slots: AvailabilitySlot[] = defs.map(s => {
        const startAt = localToUtc(date, parseHm(s.start), o.tz);
        const endAt = localToUtc(date, parseHm(s.end), o.tz);
        const r = fixedSlotState({
          startAt,
          endAt,
          now: o.at,
          beyondAdvance: beyond,
          closed: holidayClosed,
          blackout: startAt && endAt ? blackoutHit(f.blackouts, o.amenityId, startAt, endAt) : null,
          occupancy: f.bookings,
          mode: cfg.bookingMode,
          capacity: cfg.capacity,
          bufferMinutes: cfg.bufferMinutes,
          myUnitIds: viewer.myUnitIds,
        });
        const slot: AvailabilitySlot = {
          start: s.start,
          end: s.end,
          label: s.label ?? null,
          state: r.state,
          remaining: r.remaining,
          mine: r.mine,
        };
        if (r.title) slot.title = r.title;
        if (r.holder) {
          const l = labelFor(r.holder, viewer, o.labels);
          if (l !== undefined) slot.unitLabel = l;
        }
        return slot;
      });
      return { date, closed: holidayClosed || !defs.length, slots, blackouts: dayBlackouts(f) };
    }
    // FREE_DURATION: open windows and busy intervals (endAt includes the buffer)
    const h = hoursOn(cfg.openingHours, day);
    const closed = holidayClosed || !h;
    const open = closed || beyond || date < o.today ? [] : [{ start: fmtHm(h!.open), end: fmtHm(h!.close) }];
    const busy: BusyInterval[] = [
      ...f.bookings.map(b => {
        const item: BusyInterval = {
          startAt: b.startAt.toISOString(),
          endAt: b.blockEndAt.toISOString(),
          kind: b.bookedFor === 'SOCIETY' ? 'SOCIETY_EVENT' : 'BOOKED',
        };
        const l = labelFor(b, viewer, o.labels);
        if (l !== undefined) item.unitLabel = l;
        if (viewer.admin) {
          item.bookingId = b.id;
          item.bookingNo = b.bookingNo;
          item.status = b.status as BookingStatus;
        }
        return item;
      }),
      ...f.blackouts.map((b): BusyInterval => ({
        startAt: b.startAt.toISOString(),
        endAt: b.endAt.toISOString(),
        kind: 'BLACKOUT',
        title: b.title,
      })),
    ].sort((x, y) => x.startAt.localeCompare(y.startAt));
    return { date, closed, open, busy, blackouts: dayBlackouts(f) };
  });
}

function buildNights(o: {
  amenityId: number;
  cfg: AmenityConfig;
  rules: RulesConfig;
  dates: string[];
  facts: Map<string, DayFacts>;
  today: string;
  at: Date;
  tz: string;
  viewer: Viewer;
}): NonNullable<AvailabilityDto['nights']> {
  return o.dates.map(date => {
    const f = o.facts.get(date)!;
    const startAt = localToUtc(date, parseHm(o.cfg.checkInTime!), o.tz);
    const endAt = localToUtc(addDaysYmd(date, 1), parseHm(o.cfg.checkOutTime!), o.tz);
    const r = fixedSlotState({
      startAt,
      endAt,
      now: o.at,
      beyondAdvance: daysBetween(o.today, date) > o.rules.maxAdvanceDays,
      closed: o.rules.closedOnHolidays && f.holiday,
      blackout: startAt && endAt ? blackoutHit(f.blackouts, o.amenityId, startAt, endAt) : null,
      occupancy: f.bookings,
      mode: 'EXCLUSIVE',
      capacity: o.cfg.capacity,
      bufferMinutes: 0,
      myUnitIds: o.viewer.myUnitIds,
    });
    return r.title ? { date, state: r.state, title: r.title } : { date, state: r.state };
  });
}

/**
 * 8.5 grid. `admin` adds booking ids, numbers, unit labels and statuses to busy items and sees INACTIVE amenities; the resident route answers
 * `404 AMENITY_NOT_FOUND` for an INACTIVE amenity and `404 UNIT_NOT_FOUND` for a unit outside `ctx.unitIds`.
 */
export async function availability(
  ctx: Ctx,
  amenityId: number,
  q: AvailabilityQuery,
  admin: boolean,
): Promise<AvailabilityDto> {
  const societyId = societyIdOf(ctx);
  const tz = tzOf(ctx);
  const { amenity, rules: row } = await loadAmenity(societyId, amenityId, { activeOnly: !admin });
  const unitIds = ctx.unitIds ?? [];
  if (!admin && q.unitId !== undefined && !unitIds.includes(q.unitId))
    throw new NotFoundError(ERR.unitNotFound, 'Unit not found');
  const cfg = amenityConfigOf(amenity);
  const rules = rulesConfigOf(row);
  const at = now();
  const today = todayIn(at, tz);
  const from = q.from ?? today;
  const days = q.days ?? 7;
  if (!availabilityRangeOk(from, days, today, rules.maxAdvanceDays, cfg.slotModel === 'NIGHTLY'))
    throw new ValidationError([
      {
        field: 'from',
        message: `From ${addDaysYmd(today, -1)} to ${addDaysYmd(today, rules.maxAdvanceDays)}, at most ${
          cfg.slotModel === 'NIGHTLY' ? LIMITS.availabilityNightlyDaysMax : LIMITS.availabilityDaysMax
        } days`,
      },
    ]);
  const dates = Array.from({ length: days }, (_, i) => addDaysYmd(from, i));
  const facts = await factsFor(societyId, amenityId, cfg, dates, tz);
  const settings = await amenitySettings(societyId);
  const viewer: Viewer = {
    admin,
    myUnitIds: admin ? [] : q.unitId !== undefined ? [q.unitId] : unitIds,
    showBooker: Boolean(settings.showBookerToResidents),
  };
  const base = {
    amenityId,
    slotModel: cfg.slotModel,
    bookingMode: cfg.bookingMode,
    capacity: cfg.capacity,
    ...bookingConstraints(cfg, rules),
    generatedAt: at.toISOString(),
  };
  if (cfg.slotModel === 'NIGHTLY')
    return { ...base, nights: buildNights({ amenityId, cfg, rules, dates, facts, today, at, tz, viewer }) };
  const labels = await unitLabels(
    societyId,
    [...facts.values()].flatMap(f => f.bookings.map(b => b.unitId)),
  );
  return {
    ...base,
    days: buildDays({ amenityId, cfg, rules, dates, facts, today, at, tz, viewer, labels }),
  };
}

// ------------------------------------------------------------------ 8.6 calendar
export interface CalendarDto {
  /**
   * The lanes: active amenities plus any amenity with a booking in the range (filtered by `amenityId`), in
   * catalogue order. Additive to 8.6 so a `amenities.bookings.view` holder without `amenities.amenities.view`
   * (the Accountant, ROLES_AND_PERMISSIONS §3) can draw the calendar without `GET /amenities`.
   */
  amenities: { id: number; name: string; status: string }[];
  bookings: {
    id: number;
    bookingNo: string;
    amenityId: number;
    amenityName: string;
    unitLabel: string | null;
    bookedFor: BookedFor;
    status: BookingStatus;
    startAt: string;
    endAt: string;
    headcount: number;
    slotLabel: string;
  }[];
  blackouts: {
    id: number;
    amenityId: number | null;
    kind: string;
    title: string;
    startAt: string;
    endAt: string;
  }[];
}

export async function calendar(ctx: Ctx, q: CalendarQuery): Promise<CalendarDto> {
  const societyId = societyIdOf(ctx);
  const tz = tzOf(ctx);
  if (q.to < q.from || daysBetween(q.from, q.to) > LIMITS.calendarMaxDays)
    throw new ValidationError([
      { field: 'to', message: `On or after from, at most ${LIMITS.calendarMaxDays} days` },
    ]);
  const from = localToUtc(q.from, 0, tz)!;
  const to = localToUtc(q.to, 1440, tz)!;
  const statuses: BookingStatus[] = q.status?.length ? q.status : [...ACTIVE_STATUSES, 'COMPLETED'];
  const amenityIds = q.amenityId?.length ? [...new Set(q.amenityId)] : null;
  const where = {
    societyId,
    ...(amenityIds ? { amenityId: { [Op.in]: amenityIds } } : {}),
    status: { [Op.in]: statuses },
    startAt: { [Op.lt]: to },
    endAt: { [Op.gt]: from },
  };
  const total = await Booking.count({ where });
  if (total > LIMITS.calendarMaxBookings)
    throw new UnprocessableError(
      ERR.rangeTooLarge,
      'Too many bookings in this range; pick fewer days or amenities',
      [{ field: 'to', message: `More than ${LIMITS.calendarMaxBookings} bookings` }],
    );
  const rows = await Booking.findAll({
    where,
    attributes: [
      'id',
      'bookingNo',
      'amenityId',
      'unitId',
      'bookedFor',
      'status',
      'startAt',
      'endAt',
      'headcount',
      'slotLabel',
    ],
    order: [
      ['startAt', 'ASC'],
      ['id', 'ASC'],
    ],
  });
  const spans = await AmenityBlackout.findAll({
    where: {
      societyId,
      ...(amenityIds ? { [Op.or]: [{ amenityId: { [Op.in]: amenityIds } }, { amenityId: null }] } : {}),
      startAt: { [Op.lt]: to },
      endAt: { [Op.gt]: from },
    },
    order: [
      ['startAt', 'ASC'],
      ['id', 'ASC'],
    ],
  });
  const bookedIds = [...new Set(rows.map(r => r.amenityId))];
  const lanes = await Amenity.findAll({
    where: {
      societyId,
      ...(amenityIds ? { id: { [Op.in]: amenityIds } } : {}),
      // Booked lanes keep inactive or deleted amenities so no booking is hidden.
      [Op.or]: [
        { status: 'ACTIVE', deletedAt: null },
        ...(bookedIds.length ? [{ id: { [Op.in]: bookedIds } }] : []),
      ],
    },
    attributes: ['id', 'name', 'status', 'sortOrder'],
    order: [
      ['sortOrder', 'ASC'],
      ['name', 'ASC'],
      ['id', 'ASC'],
    ],
    paranoid: false,
  });
  const names = new Map(lanes.map(a => [a.id!, a.name]));
  const labels = await unitLabels(
    societyId,
    rows.map(r => r.unitId),
  );
  return {
    amenities: lanes.map(a => ({ id: a.id!, name: a.name, status: a.status })),
    bookings: rows.map(b => ({
      id: b.id!,
      bookingNo: b.bookingNo,
      amenityId: b.amenityId,
      amenityName: names.get(b.amenityId) ?? '',
      unitLabel: b.unitId ? (labels.get(b.unitId) ?? null) : null,
      bookedFor: b.bookedFor as BookedFor,
      status: b.status,
      startAt: b.startAt.toISOString(),
      endAt: b.endAt.toISOString(),
      headcount: b.headcount,
      slotLabel: b.slotLabel,
    })),
    blackouts: spans.map(b => ({
      id: b.id!,
      amenityId: b.amenityId,
      kind: b.kind,
      title: b.title,
      startAt: b.startAt.toISOString(),
      endAt: b.endAt.toISOString(),
    })),
  };
}
