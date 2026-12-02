import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Op } from 'sequelize';
import { Booking, closeDb, sequelize } from '../../../src/models';
import { cancelMine, createBooking } from '../../../src/modules/amenities/amenities.booking.service';
import { ACTIVE_STATUSES, PERM } from '../../../src/modules/amenities/amenities.constants';
import { actx, resetAmenities } from '../../helpers/amenities';
import { addAmenity, bookingWorld, ist } from '../../helpers/amenities-booking';

/**
 * BR-18-20 … BR-18-23 with real parallel transactions on the pool database (T18-06 to T18-10). Each request is its own `amenityTx`; the amenity
 * row lock serialises them. In CI the loops run `LOOPS` times (20 per the definition of done); locally once.
 */
afterAll(closeDb);
let w: Awaited<ReturnType<typeof bookingWorld>>;
beforeAll(async () => {
  await resetAmenities();
  w = await bookingWorld();
}, 240_000);
const LOOPS = process.env.CI ? 20 : 1;

const settle = async (ps: Promise<unknown>[]) => {
  const r = await Promise.allSettled(ps);
  const codes = r.map(x =>
    x.status === 'fulfilled'
      ? 'OK'
      : ((x.reason as { code?: string }).code ?? String(x.reason).slice(0, 120)),
  );
  return { ok: codes.filter(c => c === 'OK').length, codes };
};
const activeOf = (amenityId: number) =>
  Booking.count({ where: { amenityId, status: { [Op.in]: [...ACTIVE_STATUSES] } } });
const admin = () => actx(w.society, w.adminId, { permissions: [PERM.bookingsCreate] });

describe('no double booking', () => {
  it('T18-06 50 parallel creates of one exclusive slot: exactly 1, 49 × BOOKING_SLOT_TAKEN', async () => {
    for (let loop = 0; loop < LOOPS; loop++) {
      ist('2026-11-10', '10:00');
      const court = await addAmenity(w, 'court', { rules: { maxBookingsPerUnitPerWeek: null } });
      const r = await settle(
        Array.from({ length: 50 }, (_, i) =>
          createBooking(
            admin(),
            {
              amenityId: court.id,
              unitId: w.units[i % 3]!.id,
              bookedFor: 'UNIT',
              date: '2026-11-12',
              startTime: '18:00',
              endTime: '19:00',
              headcount: 2,
            },
            'ADMIN',
          ),
        ),
      );
      expect(r.ok, r.codes.join(',')).toBe(1);
      expect(
        r.codes.filter(c => c === 'BOOKING_SLOT_TAKEN'),
        [...new Set(r.codes)].join(','),
      ).toHaveLength(49);
      expect(await activeOf(court.id)).toBe(1);
    }
  });

  it('T18-07 partial overlaps in parallel: one wins; T18-08 buffer 30 allows 21:30, refuses 21:15', async () => {
    for (let loop = 0; loop < LOOPS; loop++) {
      ist('2026-11-10', '10:00');
      const hall = await addAmenity(w, 'hall', {
        rules: {
          requiresApproval: false,
          paymentMode: 'CHARGE_TO_UNIT',
          depositPaise: 0,
          maxBookingsPerUnitPerMonth: null,
        },
        config: { minDurationMinutes: 60 },
      });
      const body = (s: string, e: string, u = 0) => ({
        amenityId: hall.id,
        unitId: w.units[u]!.id,
        bookedFor: 'UNIT' as const,
        date: '2026-11-16',
        startTime: s,
        endTime: e,
        headcount: 10,
      });
      const r = await settle([
        createBooking(admin(), body('17:00', '21:00', 0), 'ADMIN'),
        createBooking(admin(), body('18:00', '22:00', 1), 'ADMIN'),
      ]);
      expect(r.ok).toBe(1);
      expect(r.codes).toContain('BOOKING_SLOT_TAKEN');
      // T18-08 on a fresh hall: 17:00–21:00 then 21:30–23:00 (gap = buffer) allowed, 21:15–23:00 refused
      const hall2 = await addAmenity(w, 'hall', {
        rules: {
          requiresApproval: false,
          paymentMode: 'CHARGE_TO_UNIT',
          depositPaise: 0,
          maxBookingsPerUnitPerMonth: null,
        },
        config: { minDurationMinutes: 60, slotGranularityMinutes: 15 },
      });
      const b2 = (s2: string, e2: string, u = 0) => ({ ...body(s2, e2, u), amenityId: hall2.id });
      await createBooking(admin(), b2('17:00', '21:00', 0), 'ADMIN');
      expect(await createBooking(admin(), b2('21:15', '23:00', 1), 'ADMIN').catch(e => e.code)).toBe(
        'BOOKING_SLOT_TAKEN',
      );
      expect((await createBooking(admin(), b2('21:30', '23:00', 2), 'ADMIN')).data.booking.status).toBe(
        'CONFIRMED',
      );
    }
  });

  it('T18-09 / BR-18-22 shared capacity 15, 20 parallel requests of 1: 15 created, 5 × BOOKING_CAPACITY_FULL', async () => {
    for (let loop = 0; loop < LOOPS; loop++) {
      ist('2026-11-10', '10:00');
      const gym = await addAmenity(w, 'gym', { rules: { maxBookingsPerUnitPerWeek: null } });
      const r = await settle(
        Array.from({ length: 20 }, (_, i) =>
          createBooking(
            admin(),
            {
              amenityId: gym.id,
              unitId: w.units[i % 3]!.id,
              bookedFor: 'UNIT',
              date: '2026-11-12',
              startTime: '07:00',
              endTime: '08:00',
              headcount: 1,
            },
            'ADMIN',
          ),
        ),
      );
      expect(r.ok, r.codes.join(',')).toBe(15);
      expect(
        r.codes.filter(c => c === 'BOOKING_CAPACITY_FULL'),
        [...new Set(r.codes)].join(','),
      ).toHaveLength(5);
      expect(await activeOf(gym.id)).toBe(15);
    }
  });

  it('T18-10 month limit 2: two parallel third bookings both refused; one existing + two parallel → never 3', async () => {
    for (let loop = 0; loop < LOOPS; loop++) {
      ist('2026-11-10', '10:00');
      const court = await addAmenity(w, 'court', {
        rules: { maxBookingsPerUnitPerWeek: null, maxBookingsPerUnitPerMonth: 2 },
      });
      const me = w.owners[0]!.ctx;
      const slot = (date: string, h: string) => ({
        amenityId: court.id,
        unitId: w.units[0]!.id,
        date,
        startTime: `${h}:00`,
        endTime: `${String(Number(h) + 1).padStart(2, '0')}:00`,
        headcount: 2,
      });
      await createBooking(me, slot('2026-11-12', '06'), 'RESIDENT');
      const r = await settle([
        createBooking(me, slot('2026-11-13', '06'), 'RESIDENT'),
        createBooking(me, slot('2026-11-14', '06'), 'RESIDENT'),
      ]);
      expect(r.ok).toBe(1);
      expect(r.codes).toContain('BOOKING_LIMIT_REACHED');
      const again = await settle([
        createBooking(me, slot('2026-11-15', '06'), 'RESIDENT'),
        createBooking(me, slot('2026-11-16', '06'), 'RESIDENT'),
      ]);
      expect(again.codes).toEqual(['BOOKING_LIMIT_REACHED', 'BOOKING_LIMIT_REACHED']);
      expect(await activeOf(court.id)).toBe(2);
    }
  });
});

/** The `FOR UPDATE` reads of amenities, units and bookings that `fn` runs, in order (consecutive repeats collapsed). */
async function lockOrder(fn: () => Promise<unknown>): Promise<string[]> {
  const opts = (sequelize as unknown as { options: { logging?: unknown } }).options;
  const saved = opts.logging;
  const seen: string[] = [];
  opts.logging = (sql: string) => {
    const m = /\bFROM `?(amenities|units|bookings)`?\b[\s\S]*\bFOR UPDATE\b/.exec(sql);
    if (m && seen[seen.length - 1] !== m[1]) seen.push(m[1]!);
  };
  try {
    await fn();
  } finally {
    opts.logging = saved;
  }
  return seen;
}

describe('BR-18-24 lock order', () => {
  it('BR-18-24 create locks amenity → unit; a change of an existing booking locks unit → booking, never the amenity after the unit', async () => {
    ist('2026-11-10', '10:00');
    const hall = await addAmenity(w, 'hall', {
      rules: { requiresApproval: false, maxBookingsPerUnitPerMonth: null },
    });
    const me = w.owners[0]!.ctx;
    const slot = { amenityId: hall.id, unitId: w.units[0]!.id, date: '2026-11-14', headcount: 10 };
    let id = 0;
    let version = 0;
    // PAY_NOW: money moves, so the unit is locked after the amenity
    const create = await lockOrder(async () => {
      const r = await createBooking(me, { ...slot, startTime: '10:00', endTime: '13:00' }, 'RESIDENT');
      id = r.data.booking.id;
      version = r.data.booking.version;
    });
    expect(create[0]).toBe('amenities');
    expect(create).toContain('units');
    expect(create.lastIndexOf('amenities')).toBeLessThan(create.indexOf('units'));
    // cancel (an existing booking): unit first, then the booking; no amenity lock (no occupancy added)
    const cancel = await lockOrder(() => cancelMine(me, id, { version }));
    expect(cancel.slice(0, 2)).toEqual(['units', 'bookings']);
    expect(cancel).not.toContain('amenities');
  });

  it('BR-18-24 creates and cancels of the same flat and amenity in parallel never deadlock', async () => {
    for (let loop = 0; loop < LOOPS; loop++) {
      ist('2026-11-10', '10:00');
      const hall = await addAmenity(w, 'hall', {
        rules: { requiresApproval: false, maxBookingsPerUnitPerMonth: null },
        config: { minDurationMinutes: 60 },
      });
      const me = w.owners[1]!.ctx;
      const body = (date: string) => ({
        amenityId: hall.id,
        unitId: w.units[1]!.id,
        date,
        startTime: '10:00',
        endTime: '11:00',
        headcount: 5,
      });
      const dates = ['2026-11-16', '2026-11-17', '2026-11-18', '2026-11-19', '2026-11-20'];
      const first = await Promise.all(dates.map(d => createBooking(me, body(d), 'RESIDENT')));
      const r = await settle([
        ...first.map(x => cancelMine(me, x.data.booking.id, { version: x.data.booking.version })),
        ...['2026-11-21', '2026-11-22', '2026-11-23', '2026-11-24', '2026-11-25'].map(d =>
          createBooking(me, body(d), 'RESIDENT'),
        ),
      ]);
      expect(r.codes.filter(c => /deadlock|LOCK_WAIT/i.test(c))).toEqual([]);
      expect(r.ok, r.codes.join(',')).toBe(10);
    }
  });
});
