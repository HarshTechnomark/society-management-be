import { beforeAll, describe, expect, it } from 'vitest';
import { AmenityBlackout, AuditLog, Booking } from '../../../src/models';
import { drainQueues, registerProcessor, type JobData } from '../../../src/lib/queue';
import { AMENITIES_QUEUE } from '../../../src/modules/amenities/amenities.constants';
import { createBlackout } from '../../../src/modules/amenities/amenities.blackouts.service';
import { blackedOut, blackoutHit } from '../../../src/modules/amenities/amenities.rules';
import { amenityTx, blackoutsOf, lockAmenity } from '../../../src/modules/amenities/amenities.shared';
import { events } from '../../helpers/auth';
import { amenityWorld, resetAmenities, type AmenityWorld } from '../../helpers/amenities';
import { idemKey, memberOf } from '../../helpers/society-setup';
import { gymBody, hallBody, insertBooking } from './amenities.catalogue.fixtures';

/** Part 18.1 blackouts: spec 8.7, BR-18-13, BR-18-20 (T18-20 create half, T18-26 blackout ids, T18-35 backend). */

type Client = Awaited<ReturnType<typeof memberOf>>['c'];
let w: AmenityWorld;
let other: AmenityWorld;
let admin: Client;
let otherAdmin: Client;
let hallId: number;
let gymId: number;
const jobs: JobData[] = [];

const ist = (date: string, time: string) => `${date}T${time}:00+05:30`;

beforeAll(async () => {
  await resetAmenities();
  registerProcessor(AMENITIES_QUEUE, 'blackout-cancel', async d => {
    jobs.push(d);
  });
  w = await amenityWorld('PREMIUM');
  other = await amenityWorld('STANDARD');
  admin = (await memberOf(w.society, 'chairman')).c;
  otherAdmin = (await memberOf(other.society, 'chairman')).c;
  hallId = (await admin('post', '/amenities', hallBody(w.clubhouseNodeId), { headers: idemKey() })).body.data
    .id;
  gymId = (await admin('post', '/amenities', gymBody(w.clubhouseNodeId), { headers: idemKey() })).body.data
    .id;
  const base = { societyId: w.sid, amenityId: hallId, userId: w.owners[0]!.userId, bufferMinutes: 30 };
  await insertBooking({ ...base, unitId: w.units[0]!.id, date: '2026-11-14', start: '10:00', end: '12:00' });
  await insertBooking({ ...base, unitId: w.units[1]!.id, date: '2026-11-14', start: '13:00', end: '15:00' });
  await insertBooking({ ...base, unitId: w.units[2]!.id, date: '2026-11-14', start: '17:00', end: '19:00' });
  await insertBooking({
    ...base,
    unitId: w.units[2]!.id,
    date: '2026-11-14',
    start: '19:30',
    end: '21:30',
    status: 'CANCELLED',
  });
  await insertBooking({ ...base, unitId: w.units[0]!.id, date: '2026-11-15', start: '10:00', end: '12:00' });
}, 240_000);

describe('POST /amenities/blackouts (8.7, BR-18-20)', () => {
  let blackoutId: number;

  it('T18-20 (create half): counts the 3 overlapping active bookings, queues blackout-cancel bo:<id> after commit, audits, emits', async () => {
    events.length = 0;
    const key = idemKey();
    const body = {
      amenityId: hallId,
      kind: 'MAINTENANCE',
      title: 'Hall closed: floor polishing',
      startAt: ist('2026-11-14', '09:00'),
      endAt: ist('2026-11-14', '23:00'),
      cancelExisting: true,
    };
    const r = await admin('post', '/amenities/blackouts', body, { headers: key });
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    expect(r.body.data.overlappingBookings).toBe(3);
    expect(r.body.data.blackout).toMatchObject({
      amenityId: hallId,
      amenityName: 'Clubhouse hall',
      kind: 'MAINTENANCE',
      cancelExisting: true,
      cancelledCount: 0,
      version: 1,
    });
    blackoutId = r.body.data.blackout.id;
    await drainQueues();
    expect(jobs).toEqual([{ societyId: w.sid, blackoutId }]);
    expect(events).toContainEqual({
      room: `society:${w.sid}:amenities`,
      event: 'amenities.availability.changed',
      payload: { amenityId: hallId, date: null },
    });
    const a = await AuditLog.findOne({
      where: { societyId: w.sid, action: 'amenities.blackout.created', entityId: blackoutId },
    });
    expect((a!.after as { overlappingBookings: number }).overlappingBookings).toBe(3);
    // the existing bookings are left for the job (part 18.2)
    expect(await Booking.count({ where: { societyId: w.sid, amenityId: hallId, status: 'CONFIRMED' } })).toBe(
      4,
    );
    // replay
    const again = await admin('post', '/amenities/blackouts', body, { headers: key });
    expect(again.body.data.blackout.id).toBe(blackoutId);
    expect(await AmenityBlackout.count({ where: { societyId: w.sid } })).toBe(1);
  });

  it('T18-20: a new booking on that day is refused with 409 BOOKING_BLACKED_OUT and the title (the rule part 18.2 calls)', async () => {
    const start = new Date(ist('2026-11-14', '18:00'));
    const end = new Date(ist('2026-11-14', '20:00'));
    const spans = await blackoutsOf(w.sid, hallId, start, end);
    const hit = blackoutHit(spans, hallId, start, end);
    expect(hit?.id).toBe(blackoutId);
    const err = blackedOut(hit!);
    expect([err.status, err.code, err.errors![0]!.reason, err.errors![0]!.title]).toEqual([
      409,
      'BOOKING_BLACKED_OUT',
      'BLACKOUT',
      'Hall closed: floor polishing',
    ]);
  });

  it('cancelExisting false queues nothing; a society-wide blackout counts across amenities', async () => {
    jobs.length = 0;
    await insertBooking({
      societyId: w.sid,
      amenityId: gymId,
      unitId: w.units[1]!.id,
      userId: w.owners[1]!.userId,
      date: '2026-11-15',
      start: '07:00',
      end: '08:00',
      exclusive: false,
      headcount: 2,
    });
    const r = await admin(
      'post',
      '/amenities/blackouts',
      {
        amenityId: null,
        kind: 'SOCIETY_EVENT',
        title: 'Annual day',
        startAt: ist('2026-11-15', '06:00'),
        endAt: ist('2026-11-15', '13:00'),
        cancelExisting: false,
      },
      { headers: idemKey() },
    );
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    expect(r.body.data.overlappingBookings).toBe(2); // hall 10:00–12:00 and gym 07:00–08:00
    expect(r.body.data.blackout).toMatchObject({ amenityId: null, amenityName: null });
    await drainQueues();
    expect(jobs).toEqual([]);
  });

  it('BR-18-20: create waits for a writer holding the amenity lock and counts what it committed', async () => {
    let release!: () => void;
    let locked!: () => void;
    const gate = new Promise<void>(r => (release = r));
    const isLocked = new Promise<void>(r => (locked = r));
    const writer = amenityTx(async t => {
      await lockAmenity(w.sid, hallId, t);
      locked();
      await gate;
      await Booking.update(
        { status: 'CONFIRMED' },
        { where: { societyId: w.sid, status: 'CANCELLED' }, transaction: t },
      );
    });
    await isLocked;
    const create = createBlackout(w.admin, {
      amenityId: hallId,
      kind: 'OTHER',
      title: 'Late evening closure',
      startAt: new Date(ist('2026-11-14', '19:00')),
      endAt: new Date(ist('2026-11-14', '22:00')),
      cancelExisting: false,
    });
    await new Promise(r => setTimeout(r, 300));
    release();
    await writer;
    const res = await create;
    expect(res.overlappingBookings).toBe(1); // 17:00–19:00 ends at the start; 19:30–21:30 was re-activated by the writer
  });

  it('range rules: start in the past, end not after start, more than 90 days → 422 BLACKOUT_RANGE_INVALID; unknown amenity 404', async () => {
    const base = { amenityId: hallId, kind: 'OTHER', title: 'Closure', cancelExisting: false };
    for (const [startAt, endAt, field] of [
      ['2026-11-10T03:00:00Z', '2026-11-11T03:00:00Z', 'startAt'],
      ['2026-11-12T03:00:00Z', '2026-11-12T03:00:00Z', 'endAt'],
      ['2026-11-12T03:00:00Z', '2027-02-11T03:00:00Z', 'endAt'],
    ]) {
      const r = await admin(
        'post',
        '/amenities/blackouts',
        { ...base, startAt, endAt },
        { headers: idemKey() },
      );
      expect([r.status, r.body.code, r.body.errors[0].field]).toEqual([422, 'BLACKOUT_RANGE_INVALID', field]);
    }
    const slack = await admin(
      'post',
      '/amenities/blackouts',
      { ...base, startAt: '2026-11-10T04:27:00Z', endAt: '2026-11-10T06:00:00Z' },
      { headers: idemKey() },
    );
    expect(slack.status).toBe(201); // 3 minutes in the past is allowed (5-minute slack)
    const foreign = await otherAdmin(
      'post',
      '/amenities/blackouts',
      { ...base, startAt: '2026-11-12T03:00:00Z', endAt: '2026-11-12T05:00:00Z' },
      { headers: idemKey() },
    );
    expect([foreign.status, foreign.body.code]).toEqual([404, 'AMENITY_NOT_FOUND']);
    const bad = await admin(
      'post',
      '/amenities/blackouts',
      { ...base, title: 'ab', startAt: 'tomorrow', endAt: '2026-11-12T05:00:00Z' },
      { headers: idemKey() },
    );
    expect(bad.status).toBe(400);
  });
});

describe('list, PATCH and DELETE blackouts (8.7)', () => {
  it('lists by amenity (its own and society-wide), society-wide only, and by date range', async () => {
    const hall = await admin('get', '/amenities/blackouts', undefined, {
      query: { amenityId: String(hallId) },
    });
    expect(hall.status).toBe(200);
    expect(hall.body.pagination.total).toBe(4);
    expect(hall.body.data[0].startAt <= hall.body.data[1].startAt).toBe(true);
    const all = await admin('get', '/amenities/blackouts', undefined, { query: { all: 'true' } });
    expect(all.body.data.map((b: { title: string }) => b.title)).toEqual(['Annual day']);
    const range = await admin('get', '/amenities/blackouts', undefined, {
      query: { from: '2026-11-15', to: '2026-11-15' },
    });
    expect(range.body.data.map((b: { title: string }) => b.title)).toEqual(['Annual day']);
    const page = await admin('get', '/amenities/blackouts', undefined, {
      query: { limit: '1', sortOrder: 'desc' },
    });
    expect(page.body.data[0].title).toBe('Annual day');
  });

  it('PATCH: title and shorten only; lengthening, end before start or in the past → 422; stale 409', async () => {
    const b = (await AmenityBlackout.findOne({ where: { societyId: w.sid, title: 'Annual day' } }))!;
    const longer = await admin('patch', `/amenities/blackouts/${b.id}`, {
      endAt: ist('2026-11-15', '14:00'),
      version: 1,
    });
    expect([longer.status, longer.body.code]).toEqual([422, 'BLACKOUT_RANGE_INVALID']);
    const before = await admin('patch', `/amenities/blackouts/${b.id}`, {
      endAt: ist('2026-11-15', '06:00'),
      version: 1,
    });
    expect(before.status).toBe(422);
    const ok = await admin('patch', `/amenities/blackouts/${b.id}`, {
      title: 'Annual day (morning)',
      endAt: ist('2026-11-15', '09:00'),
      version: 1,
    });
    expect(ok.status, JSON.stringify(ok.body)).toBe(200);
    expect(ok.body.data).toMatchObject({ title: 'Annual day (morning)', version: 2 });
    expect(new Date(ok.body.data.endAt).toISOString()).toBe('2026-11-15T03:30:00.000Z');
    const stale = await admin('patch', `/amenities/blackouts/${b.id}`, { title: 'Again', version: 1 });
    expect(stale.body.code).toBe('STALE_VERSION');
    const started = (await AmenityBlackout.findOne({ where: { societyId: w.sid, title: 'Closure' } }))!;
    const past = await admin('patch', `/amenities/blackouts/${started.id}`, {
      endAt: '2026-11-10T04:29:00Z',
      version: 1,
    });
    expect(past.status).toBe(422);
    expect(
      await AuditLog.count({
        where: { societyId: w.sid, action: 'amenities.blackout.updated', entityId: b.id },
      }),
    ).toBe(1);
  });

  it('DELETE: a started blackout is 409 BLACKOUT_STARTED; a future one is removed (204) and audited', async () => {
    const started = (await AmenityBlackout.findOne({ where: { societyId: w.sid, title: 'Closure' } }))!;
    const r = await admin('delete', `/amenities/blackouts/${started.id}`, { version: 1 });
    expect([r.status, r.body.code]).toEqual([409, 'BLACKOUT_STARTED']);
    const future = (await AmenityBlackout.findOne({
      where: { societyId: w.sid, title: 'Late evening closure' },
    }))!;
    expect((await admin('delete', `/amenities/blackouts/${future.id}`, { version: 3 })).body.code).toBe(
      'STALE_VERSION',
    );
    const del = await admin('delete', `/amenities/blackouts/${future.id}`, { version: 1 });
    expect(del.status).toBe(204);
    expect(await AmenityBlackout.findByPk(future.id)).toBeNull();
    expect(
      await AuditLog.count({
        where: { societyId: w.sid, action: 'amenities.blackout.deleted', entityId: future.id },
      }),
    ).toBe(1);
  });

  it('T18-26: another society’s blackout id is 404 BLACKOUT_NOT_FOUND on PATCH and DELETE', async () => {
    const b = (await AmenityBlackout.findOne({ where: { societyId: w.sid, amenityId: hallId } }))!;
    const p = await otherAdmin('patch', `/amenities/blackouts/${b.id}`, { title: 'Hijack', version: 1 });
    expect([p.status, p.body.code]).toEqual([404, 'BLACKOUT_NOT_FOUND']);
    const d = await otherAdmin('delete', `/amenities/blackouts/${b.id}`, { version: 1 });
    expect([d.status, d.body.code]).toEqual([404, 'BLACKOUT_NOT_FOUND']);
    const list = await otherAdmin('get', '/amenities/blackouts');
    expect(list.body.data).toEqual([]);
  });
});
