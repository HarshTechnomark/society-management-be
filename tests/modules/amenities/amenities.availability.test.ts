import { beforeAll, describe, expect, it } from 'vitest';
import { Amenity, Booking, Holiday, sequelize } from '../../../src/models';
import { systemCtx } from '../../../src/types/context';
import { settings } from '../../../src/modules/society-setup/society-setup.public';
import { createAmenity, putRules } from '../../../src/modules/amenities/amenities.catalogue.service';
import { events } from '../../helpers/auth';
import { amenityWorld, resetAmenities, type AmenityWorld } from '../../helpers/amenities';
import { residentUser } from '../../helpers/residents';
import { idemKey, memberOf } from '../../helpers/society-setup';
import { gymBody, guestRoomBody, hallBody, insertBooking } from './amenities.catalogue.fixtures';

/** Part 18.1 availability grid (8.5, BR-18-45) and admin calendar (8.6); T18-35 backend (blackout shown in the grid via realtime). */

type Client = Awaited<ReturnType<typeof memberOf>>['c'];
let w: AmenityWorld;
let admin: Client;
let resident: Client;
let gymId: number;
let hallId: number;
let guestId: number;

type Slot = { start: string; state: string; remaining: number | null; mine: boolean; title?: string };
const slotsOf = (r: { body: { data: { days: { slots: Slot[] }[] } } }, day = 0) =>
  Object.fromEntries(r.body.data.days[day]!.slots.map(s => [s.start, s]));
const ist = (date: string, time: string) => `${date}T${time}:00+05:30`;

beforeAll(async () => {
  await resetAmenities();
  w = await amenityWorld('PREMIUM');
  admin = (await memberOf(w.society, 'chairman')).c;
  resident = (await residentUser(w.society, w.units[0]!.id, { relation: 'FAMILY', name: 'Kid One' })).c;
  gymId = (await createAmenity(w.admin, gymBody(w.clubhouseNodeId) as never)).id;
  hallId = (await createAmenity(w.admin, hallBody(w.clubhouseNodeId) as never)).id;
  guestId = (await createAmenity(w.admin, guestRoomBody(w.clubhouseNodeId) as never)).id;
  const gym = { societyId: w.sid, amenityId: gymId, exclusive: false, date: '2026-11-11' };
  await insertBooking({
    ...gym,
    unitId: w.units[1]!.id,
    userId: w.owners[1]!.userId,
    start: '06:00',
    end: '07:00',
    headcount: 12,
  });
  await insertBooking({
    ...gym,
    unitId: w.units[0]!.id,
    userId: w.owners[0]!.userId,
    start: '07:00',
    end: '08:00',
    headcount: 15,
  });
  await insertBooking({
    ...gym,
    unitId: null,
    userId: w.adminId,
    start: '08:00',
    end: '09:00',
    headcount: 15,
    bookedFor: 'SOCIETY',
  });
  const hall = { societyId: w.sid, amenityId: hallId, date: '2026-11-14', bufferMinutes: 30 };
  await insertBooking({
    ...hall,
    unitId: w.units[1]!.id,
    userId: w.owners[1]!.userId,
    start: '17:00',
    end: '21:00',
  });
  await insertBooking({
    ...hall,
    unitId: null,
    userId: w.adminId,
    start: '12:00',
    end: '14:00',
    bookedFor: 'SOCIETY',
  });
  await insertBooking({
    societyId: w.sid,
    amenityId: guestId,
    unitId: w.units[2]!.id,
    userId: w.owners[2]!.userId,
    date: '2026-11-15',
    start: '12:00',
    end: '11:00',
    nights: 2,
  });
}, 240_000);

describe('FIXED_SLOTS SHARED grid (8.5)', () => {
  it('PAST today, FEW_LEFT / FULL / SOCIETY_EVENT / AVAILABLE tomorrow; mine for the viewer’s flat', async () => {
    const r = await resident('get', `/me/amenities/${gymId}/availability`, undefined, {
      query: { days: '2' },
    });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body.data).toMatchObject({
      amenityId: gymId,
      slotModel: 'FIXED_SLOTS',
      bookingMode: 'SHARED',
      capacity: 15,
    });
    expect(r.body.data.days.map((d: { date: string }) => d.date)).toEqual(['2026-11-10', '2026-11-11']);
    const today = slotsOf(r, 0);
    expect([today['06:00']!.state, today['08:00']!.state, today['18:00']!.state]).toEqual([
      'PAST',
      'PAST',
      'AVAILABLE',
    ]);
    const tom = slotsOf(r, 1);
    expect(tom['06:00']).toMatchObject({ state: 'FEW_LEFT', remaining: 3, mine: false });
    expect(tom['07:00']).toMatchObject({ state: 'FULL', remaining: 0, mine: true });
    expect(tom['08:00']).toMatchObject({ state: 'SOCIETY_EVENT', remaining: 0 });
    expect(tom['18:00']).toMatchObject({ state: 'AVAILABLE', remaining: 15 });
  });

  it('NOT_YET_OPEN beyond maxAdvanceDays; from/days bounds are 400', async () => {
    const r = await resident('get', `/me/amenities/${gymId}/availability`, undefined, {
      query: { days: '9' },
    });
    expect(r.status).toBe(200);
    expect(slotsOf(r, 7)['18:00']!.state).toBe('AVAILABLE'); // 2026-11-17 = today + 7
    expect(slotsOf(r, 8)['18:00']!.state).toBe('NOT_YET_OPEN');
    for (const query of [
      { from: '2026-11-08' } as Record<string, string>,
      { from: '2026-11-18' },
      { days: '32' },
      { from: '2026-02-30' },
    ]) {
      const bad = await resident('get', `/me/amenities/${gymId}/availability`, undefined, { query });
      expect(bad.status, JSON.stringify(query)).toBe(400);
    }
    expect(
      (
        await resident('get', `/me/amenities/${gymId}/availability`, undefined, {
          query: { from: '2026-11-09' },
        })
      ).status,
    ).toBe(200);
  });

  it('BR-18-13 holiday closure: closedOnHolidays marks the day closed and every slot CLOSED', async () => {
    await Holiday.create({
      societyId: w.sid,
      holidayDate: '2026-11-12',
      name: 'Festival',
      holidayType: 'FESTIVAL',
      isOfficeClosed: true,
      notes: null,
      version: 1,
      createdBy: null,
      updatedBy: null,
    } as never);
    const rules = await putRules(w.admin, gymId, {
      ...(gymBody(0).rules as object),
      closedOnHolidays: true,
      version: 1,
    } as never);
    expect(rules.closedOnHolidays).toBe(true);
    const r = await resident('get', `/me/amenities/${gymId}/availability`, undefined, {
      query: { from: '2026-11-12', days: '1' },
    });
    expect(r.body.data.days[0].closed).toBe(true);
    expect(new Set(r.body.data.days[0].slots.map((s: Slot) => s.state))).toEqual(new Set(['CLOSED']));
  });

  it('unitId outside the caller’s flats is 404 UNIT_NOT_FOUND; the admin route needs amenities.amenities.view', async () => {
    const r = await resident('get', `/me/amenities/${gymId}/availability`, undefined, {
      query: { unitId: String(w.units[1]!.id) },
    });
    expect([r.status, r.body.code]).toEqual([404, 'UNIT_NOT_FOUND']);
    expect((await resident('get', `/amenities/${gymId}/availability`)).status).toBe(403);
  });
});

describe('FREE_DURATION busy intervals and BR-18-45', () => {
  it('residents see busy times (buffer included) without unit labels; admins see booking id, number, label and status', async () => {
    const r = await resident('get', `/me/amenities/${hallId}/availability`, undefined, {
      query: { from: '2026-11-14', days: '1' },
    });
    const day = r.body.data.days[0];
    expect(r.body.data).toMatchObject({
      slotGranularityMinutes: 30,
      minDurationMinutes: 120,
      maxDurationMinutes: 360,
      bufferMinutes: 30,
      minNights: null,
      maxNights: null,
      checkInTime: null,
      checkOutTime: null,
      maxHeadcountPerBooking: null,
      maxHeadcount: 80,
      minNoticeMinutes: 120,
      maxAdvanceDays: 60,
    });
    expect(day.open).toEqual([{ start: '10:00', end: '23:00' }]);
    expect(day.busy).toEqual([
      {
        startAt: new Date(ist('2026-11-14', '12:00')).toISOString(),
        endAt: new Date(ist('2026-11-14', '14:30')).toISOString(),
        kind: 'SOCIETY_EVENT',
      },
      {
        startAt: new Date(ist('2026-11-14', '17:00')).toISOString(),
        endAt: new Date(ist('2026-11-14', '21:30')).toISOString(),
        kind: 'BOOKED',
      },
    ]);
    const a = await admin('get', `/amenities/${hallId}/availability`, undefined, {
      query: { from: '2026-11-14', days: '1' },
    });
    expect(a.status).toBe(200);
    expect(a.body.data.days[0].busy[1]).toMatchObject({
      kind: 'BOOKED',
      unitLabel: w.units[1]!.label,
      status: 'CONFIRMED',
      bookingId: expect.any(Number),
      bookingNo: expect.stringMatching(/^BKG/),
    });
  });

  it('with amenities.showBookerToResidents the resident sees the unit label (never ids or numbers)', async () => {
    await sequelize.transaction(t =>
      settings.set(systemCtx('test'), w.sid, 'amenities.showBookerToResidents' as never, true as never, t),
    );
    const r = await resident('get', `/me/amenities/${hallId}/availability`, undefined, {
      query: { from: '2026-11-14', days: '1' },
    });
    expect(r.body.data.days[0].busy[1]).toEqual({
      startAt: expect.any(String),
      endAt: expect.any(String),
      kind: 'BOOKED',
      unitLabel: w.units[1]!.label,
    });
  });
});

describe('NIGHTLY nights', () => {
  it('nights of a stay are BOOKED; the night before check-in and after check-out are AVAILABLE', async () => {
    const r = await resident('get', `/me/amenities/${guestId}/availability`, undefined, {
      query: { from: '2026-11-14', days: '4' },
    });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body.data.days).toBeUndefined();
    expect(r.body.data).toMatchObject({
      slotGranularityMinutes: null,
      minDurationMinutes: null,
      maxDurationMinutes: null,
      checkInTime: '12:00',
      checkOutTime: '11:00',
      minNights: 1,
      maxNights: 5,
      maxHeadcount: 3,
    });
    expect(r.body.data.nights).toEqual([
      { date: '2026-11-14', state: 'AVAILABLE' },
      { date: '2026-11-15', state: 'BOOKED' },
      { date: '2026-11-16', state: 'BOOKED' },
      { date: '2026-11-17', state: 'AVAILABLE' },
    ]);
    const long = await resident('get', `/me/amenities/${guestId}/availability`, undefined, {
      query: { days: '62' },
    });
    expect(long.body.data.nights).toHaveLength(62);
  });
});

describe('cache, invalidation and T18-35', () => {
  it('the per-date facts are cached; a blackout drops the cache and emits; the grid shows BLACKOUT with the title', async () => {
    const q = { query: { from: '2026-11-13', days: '1' } };
    const first = await resident('get', `/me/amenities/${gymId}/availability`, undefined, q);
    expect(slotsOf(first)['18:00']!.state).toBe('AVAILABLE');
    await insertBooking({
      societyId: w.sid,
      amenityId: gymId,
      unitId: w.units[1]!.id,
      userId: w.owners[1]!.userId,
      date: '2026-11-13',
      start: '18:00',
      end: '19:00',
      exclusive: false,
      headcount: 15,
    });
    const cached = await resident('get', `/me/amenities/${gymId}/availability`, undefined, q);
    expect(slotsOf(cached)['18:00']!.state).toBe('AVAILABLE'); // raw insert, nobody dropped the cache
    events.length = 0;
    const b = await admin(
      'post',
      '/amenities/blackouts',
      {
        amenityId: gymId,
        kind: 'MAINTENANCE',
        title: 'Deep cleaning',
        startAt: ist('2026-11-13', '08:00'),
        endAt: ist('2026-11-13', '09:00'),
        cancelExisting: false,
      },
      { headers: idemKey() },
    );
    expect(b.status, JSON.stringify(b.body)).toBe(201);
    expect(events).toContainEqual({
      room: `society:${w.sid}:amenities`,
      event: 'amenities.availability.changed',
      payload: { amenityId: gymId, date: null },
    });
    const fresh = await resident('get', `/me/amenities/${gymId}/availability`, undefined, q);
    const s = slotsOf(fresh);
    expect(s['08:00']).toMatchObject({ state: 'BLACKOUT', title: 'Deep cleaning' });
    expect(s['07:00']!.state).toBe('AVAILABLE');
    expect(s['18:00']!.state).toBe('FULL');
    expect(fresh.body.data.days[0].blackouts).toEqual([
      expect.objectContaining({ title: 'Deep cleaning', id: b.body.data.blackout.id }),
    ]);
  });
});

describe('GET /amenities/calendar (8.6)', () => {
  it('bookings (active + completed by default) and blackouts in a range; filters by amenity and status', async () => {
    const r = await admin('get', '/amenities/calendar', undefined, {
      query: { from: '2026-11-10', to: '2026-11-20' },
    });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body.data.bookings).toHaveLength(7);
    const hallBooking = r.body.data.bookings.find(
      (b: { amenityId: number; bookedFor: string }) => b.amenityId === hallId && b.bookedFor === 'UNIT',
    );
    expect(hallBooking).toMatchObject({
      amenityName: 'Clubhouse hall',
      unitLabel: w.units[1]!.label,
      status: 'CONFIRMED',
      slotLabel: '17:00–21:00',
      headcount: 1,
    });
    expect(r.body.data.blackouts).toEqual([
      expect.objectContaining({ amenityId: gymId, kind: 'MAINTENANCE', title: 'Deep cleaning' }),
    ]);
    const hall = await admin('get', '/amenities/calendar', undefined, {
      query: { from: '2026-11-10', to: '2026-11-20', amenityId: String(hallId) },
    });
    expect(hall.body.data.bookings).toHaveLength(2);
    expect(hall.body.data.blackouts).toEqual([]);
    const cancelled = await admin('get', '/amenities/calendar', undefined, {
      query: { from: '2026-11-10', to: '2026-11-20', status: 'CANCELLED' },
    });
    expect(cancelled.body.data.bookings).toEqual([]);
    const tooLong = await admin('get', '/amenities/calendar', undefined, {
      query: { from: '2026-11-10', to: '2027-01-12' },
    });
    expect(tooLong.status).toBe(400);
    expect(
      (
        await resident('get', '/amenities/calendar', undefined, {
          query: { from: '2026-11-10', to: '2026-11-11' },
        })
      ).status,
    ).toBe(403);
  });

  it('lists the lanes (active amenities in catalogue order); the accountant (bookings view only) reads it but not GET /amenities', async () => {
    const r = await admin('get', '/amenities/calendar', undefined, {
      query: { from: '2026-11-10', to: '2026-11-20' },
    });
    const ids = r.body.data.amenities.map((a: { id: number }) => a.id);
    expect(ids).toEqual(expect.arrayContaining([gymId, hallId, guestId]));
    expect(r.body.data.amenities.find((a: { id: number }) => a.id === hallId)).toEqual({
      id: hallId,
      name: 'Clubhouse hall',
      status: 'ACTIVE',
    });
    const hall = await admin('get', '/amenities/calendar', undefined, {
      query: { from: '2026-11-10', to: '2026-11-20', amenityId: String(hallId) },
    });
    expect(hall.body.data.amenities.map((a: { id: number }) => a.id)).toEqual([hallId]);
    const acc = (await memberOf(w.society, 'accountant')).c;
    const cal = await acc('get', '/amenities/calendar', undefined, {
      query: { from: '2026-11-10', to: '2026-11-20' },
    });
    expect(cal.status, JSON.stringify(cal.body)).toBe(200);
    expect(cal.body.data.amenities.length).toBeGreaterThanOrEqual(3);
    expect((await acc('get', '/amenities')).body.code).toBe('PERMISSION_DENIED');
  });

  it('a booked amenity that is now inactive keeps its lane', async () => {
    await Amenity.update({ status: 'INACTIVE', inactiveReason: 'Repairs' }, { where: { id: hallId } });
    try {
      const r = await admin('get', '/amenities/calendar', undefined, {
        query: { from: '2026-11-10', to: '2026-11-20' },
      });
      expect(r.body.data.amenities.find((a: { id: number }) => a.id === hallId)).toMatchObject({
        status: 'INACTIVE',
      });
      const empty = await admin('get', '/amenities/calendar', undefined, {
        query: { from: '2027-03-01', to: '2027-03-02' },
      });
      expect(empty.body.data.amenities.map((a: { id: number }) => a.id)).not.toContain(hallId);
    } finally {
      await Amenity.update({ status: 'ACTIVE', inactiveReason: null }, { where: { id: hallId } });
    }
  });

  it('more than 2,000 bookings in the range is 422 RANGE_TOO_LARGE', async () => {
    const proto = (await Booking.findOne({ where: { societyId: w.sid, amenityId: gymId } }))!.get({
      plain: true,
    }) as Record<string, unknown>;
    const rows = Array.from({ length: 2001 }, (_, i) => {
      const { id: _id, ...rest } = proto;
      void _id;
      return { ...rest, bookingNo: `BKG/BULK/${i}`, status: 'COMPLETED', isExclusive: false };
    });
    await Booking.bulkCreate(rows as never);
    const r = await admin('get', '/amenities/calendar', undefined, {
      query: { from: '2026-11-10', to: '2026-11-20', status: 'COMPLETED' },
    });
    expect([r.status, r.body.code]).toEqual([422, 'RANGE_TOO_LARGE']);
  });
});
