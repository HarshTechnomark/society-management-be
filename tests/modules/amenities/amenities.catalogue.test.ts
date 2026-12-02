import { beforeAll, describe, expect, it } from 'vitest';
import { Amenity, AuditLog } from '../../../src/models';
import { placeholderFiles } from '../../../src/modules/societies/societies.ports';
import { listMyAmenities } from '../../../src/modules/amenities/amenities.catalogue.service';
import { amenityPortCalls } from '../../../src/modules/amenities/amenities.ports';
import { events } from '../../helpers/auth';
import { amenityWorld, resetAmenities, type AmenityWorld } from '../../helpers/amenities';
import { residentUser } from '../../helpers/residents';
import { featureOff, idemKey, memberOf } from '../../helpers/society-setup';
import {
  FREE_RULES,
  HALL_RULES,
  gymBody,
  guestRoomBody,
  hallBody,
  insertBooking,
} from './amenities.catalogue.fixtures';

/** Part 18.1 catalogue: spec 8.1 to 8.4 and 8.19 through the API (T18-05 routes, T18-26 amenity ids, T18-29 Starter). */

type Client = Awaited<ReturnType<typeof memberOf>>['c'];
let w: AmenityWorld;
let other: AmenityWorld;
let admin: Client;
let otherAdmin: Client;
let resident: Client;
let hallId: number;
let hallVersion: number;

beforeAll(async () => {
  await resetAmenities();
  w = await amenityWorld('PREMIUM');
  other = await amenityWorld('STANDARD');
  admin = (await memberOf(w.society, 'chairman')).c;
  otherAdmin = (await memberOf(other.society, 'chairman')).c;
  resident = (await residentUser(w.society, w.units[0]!.id, { relation: 'FAMILY', name: 'Kid One' })).c;
}, 240_000);

const errField = (r: { body: { errors?: { field: string }[] } }) => (r.body.errors ?? []).map(e => e.field);

describe('POST /amenities (8.2, BR-18-1 … BR-18-7)', () => {
  it('creates the hall with its rules in one transaction; audit, realtime and idempotent replay', async () => {
    const key = idemKey();
    events.length = 0;
    const r = await admin('post', '/amenities', hallBody(w.clubhouseNodeId), { headers: key });
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    const a = r.body.data;
    expect(a).toMatchObject({
      name: 'Clubhouse hall',
      status: 'ACTIVE',
      slotModel: 'FREE_DURATION',
      bufferMinutes: 30,
      location: { id: w.clubhouseNodeId, pathLabel: 'Clubhouse' },
      checkInTime: null,
      version: 1,
    });
    expect(a.rules).toMatchObject({
      pricingModel: 'PER_HOUR',
      memberRatePaise: 150_000,
      weekendSurchargePct: '20.0000',
      depositPaise: 500_000,
      cancellationTiers: HALL_RULES.cancellationTiers,
      version: 1,
    });
    hallId = a.id;
    hallVersion = a.version;
    const audit = await AuditLog.findOne({
      where: { societyId: w.sid, action: 'amenities.amenity.created', entityId: hallId },
    });
    expect((audit!.after as { rules: { pricingModel: string } }).rules.pricingModel).toBe('PER_HOUR');
    expect(events).toContainEqual({
      room: `society:${w.sid}:amenities`,
      event: 'amenities.availability.changed',
      payload: { amenityId: hallId, date: null },
    });
    const again = await admin('post', '/amenities', hallBody(w.clubhouseNodeId), { headers: key });
    expect(again.status).toBe(201);
    expect(again.body.data.id).toBe(hallId);
    expect(await Amenity.count({ where: { societyId: w.sid } })).toBe(1);
  });

  it('BR-18-1 the name is unique per society, case-insensitively (409 AMENITY_NAME_TAKEN)', async () => {
    const r = await admin('post', '/amenities', hallBody(w.clubhouseNodeId, { name: 'CLUBHOUSE HALL' }), {
      headers: idemKey(),
    });
    expect(r.status).toBe(409);
    expect(r.body.code).toBe('AMENITY_NAME_TAKEN');
    // another society may use the same name
    const o = await otherAdmin('post', '/amenities', hallBody(other.clubhouseNodeId), { headers: idemKey() });
    expect(o.status, JSON.stringify(o.body)).toBe(201);
  });

  it('T18-05 through the route: tiers not descending; deposit with CHARGE_TO_UNIT; PER_HOUR with FIXED_SLOTS → 422', async () => {
    const tiers = await admin(
      'post',
      '/amenities',
      hallBody(w.clubhouseNodeId, {
        name: 'Hall 2',
        rules: {
          ...HALL_RULES,
          cancellationTiers: [
            { minHoursBefore: 24, refundPct: '50.0000' },
            { minHoursBefore: 72, refundPct: '100.0000' },
            { minHoursBefore: 0, refundPct: '0.0000' },
          ],
        },
      }),
      { headers: idemKey() },
    );
    expect(tiers.status).toBe(422);
    expect(tiers.body.code).toBe('AMENITY_CONFIG_INVALID');
    expect(errField(tiers)).toContain('rules.cancellationTiers[1].minHoursBefore');
    const deposit = await admin(
      'post',
      '/amenities',
      hallBody(w.clubhouseNodeId, {
        name: 'Hall 3',
        rules: { ...HALL_RULES, paymentMode: 'CHARGE_TO_UNIT' },
      }),
      { headers: idemKey() },
    );
    expect(deposit.status).toBe(422);
    expect(errField(deposit)).toContain('rules.paymentMode');
    const perHour = await admin(
      'post',
      '/amenities',
      gymBody(w.clubhouseNodeId, {
        name: 'Gym 2',
        rules: { ...FREE_RULES, pricingModel: 'PER_HOUR', memberRatePaise: 100, paymentMode: 'PAY_NOW' },
      }),
      { headers: idemKey() },
    );
    expect(perHour.status).toBe(422);
    expect(errField(perHour)).toContain('rules.pricingModel');
  });

  it('BR-18-4/5: SHARED needs FIXED_SLOTS; fields of another model are refused (422)', async () => {
    const r = await admin(
      'post',
      '/amenities',
      hallBody(w.clubhouseNodeId, { name: 'Shared hall', bookingMode: 'SHARED', bufferMinutes: 0 }),
      { headers: idemKey() },
    );
    expect(r.status).toBe(422);
    expect(errField(r)).toContain('slotModel');
    const extra = await admin(
      'post',
      '/amenities',
      hallBody(w.clubhouseNodeId, { name: 'Hall 4', checkInTime: '12:00' }),
      { headers: idemKey() },
    );
    expect(extra.status).toBe(422);
    expect(errField(extra)).toContain('checkInTime');
  });

  it('400 on shape errors and unknown keys (BR-18-3 capacity 0); BR-18-2 422 LOCATION_NOT_FOUND for another society node', async () => {
    const bad = await admin(
      'post',
      '/amenities',
      { ...hallBody(w.clubhouseNodeId, { name: 'X1', capacity: 0 }), feePaise: 1 },
      { headers: idemKey() },
    );
    expect(bad.status).toBe(400);
    expect(errField(bad)).toEqual(expect.arrayContaining(['capacity', 'feePaise']));
    const loc = await admin('post', '/amenities', hallBody(other.clubhouseNodeId, { name: 'Hall 5' }), {
      headers: idemKey(),
    });
    expect(loc.status).toBe(422);
    expect(loc.body.code).toBe('LOCATION_NOT_FOUND');
  });

  it('cover photo: linked through module 01 (purpose AMENITY_PHOTO); a file of another purpose is 422 FILE_NOT_LINKABLE', async () => {
    const adminUserId = (await AuditLog.findOne({ where: { societyId: w.sid, entityId: hallId } }))!
      .actorUserId!;
    placeholderFiles.set(9001, {
      fileId: 9001,
      societyId: w.sid,
      purpose: 'AMENITY_PHOTO',
      name: 'gym.jpg',
      contentType: 'image/jpeg',
      content: Buffer.from('x'),
      ownerUserId: adminUserId,
      status: 'CLEAN',
    } as never);
    placeholderFiles.set(9002, {
      ...(placeholderFiles.get(9001) as object),
      fileId: 9002,
      purpose: 'KYC_DOCUMENT',
    } as never);
    const bad = await admin('post', '/amenities', gymBody(w.clubhouseNodeId, { coverPhotoFileId: 9002 }), {
      headers: idemKey(),
    });
    expect(bad.status).toBe(422);
    expect(bad.body.code).toBe('FILE_NOT_LINKABLE');
    const gym = await admin('post', '/amenities', gymBody(w.clubhouseNodeId, { coverPhotoFileId: 9001 }), {
      headers: idemKey(),
    });
    expect(gym.status, JSON.stringify(gym.body)).toBe(201);
    expect(gym.body.data.coverPhotoFileId).toBe(9001);
    // section 13: a short-lived link from the module 01 files port, on the detail and the list item (no extra call)
    expect(gym.body.data.coverPhotoUrl).toContain('9001');
    const one = await admin('get', `/amenities/${gym.body.data.id}`);
    expect(one.body.data.coverPhotoUrl).toContain('9001');
    const list = await admin('get', '/amenities?limit=100');
    const items = list.body.data as {
      id: number;
      coverPhotoFileId: number | null;
      coverPhotoUrl: string | null;
    }[];
    expect(items.find(i => i.id === gym.body.data.id)?.coverPhotoUrl).toContain('9001');
    expect(items.filter(i => i.coverPhotoFileId === null).every(i => i.coverPhotoUrl === null)).toBe(true);
    expect(
      amenityPortCalls.some(
        c => c.fn === 'files.link' && (c.input as { ownerId: number }).ownerId === gym.body.data.id,
      ),
    ).toBe(true);
  });

  it('section 2.2 field keys: a fixed-slot amenity needs amenities.slot_types (402)', async () => {
    await featureOff(other.sid, 'amenities.slot_types');
    const r = await otherAdmin('post', '/amenities', gymBody(other.clubhouseNodeId), { headers: idemKey() });
    expect(r.status).toBe(402);
    expect(r.body.code).toBe('FEATURE_NOT_IN_PLAN');
  });
});

describe('GET /amenities and GET /amenities/:id (8.1, 8.2)', () => {
  it('lists with filters, sort and pagination; upcomingBookings counts active future bookings', async () => {
    const guest = await admin('post', '/amenities', guestRoomBody(w.clubhouseNodeId), { headers: idemKey() });
    expect(guest.status, JSON.stringify(guest.body)).toBe(201);
    expect(guest.body.data).toMatchObject({ checkInTime: '12:00', checkOutTime: '11:00', openingHours: [] });
    await insertBooking({
      societyId: w.sid,
      amenityId: hallId,
      unitId: w.units[0]!.id,
      userId: w.owners[0]!.userId,
      date: '2026-11-14',
      start: '17:00',
      end: '21:00',
      bufferMinutes: 30,
    });
    const r = await admin('get', '/amenities', undefined, { query: { sortBy: 'name' } });
    expect(r.status).toBe(200);
    expect(r.body.data.map((a: { name: string }) => a.name)).toEqual(['Clubhouse hall', 'Guest room', 'Gym']);
    expect(r.body.pagination).toMatchObject({ page: 1, total: 3 });
    const hall = r.body.data[0];
    expect(hall).toMatchObject({
      pricingModel: 'PER_HOUR',
      memberRatePaise: 150_000,
      depositPaise: 500_000,
      requiresApproval: true,
      upcomingBookings: 1,
      location: { pathLabel: 'Clubhouse' },
    });
    const q = await admin('get', '/amenities', undefined, { query: { q: 'gy', amenityType: 'GYM' } });
    expect(q.body.data).toHaveLength(1);
    const page = await admin('get', '/amenities', undefined, {
      query: { limit: '1', page: '2', sortBy: 'name' },
    });
    expect(page.body.data[0].name).toBe('Guest room');
    const one = await admin('get', `/amenities/${hallId}`);
    expect(one.body.data.rules.maxBookingsPerUnitPerMonth).toBe(2);
  });
});

describe('PATCH /amenities/:id and PUT /amenities/:id/rules (8.2, 8.3, BR-18-8)', () => {
  it('stale version is 409; changing hours reports affectedFutureBookings and keeps bookings', async () => {
    const stale = await admin('patch', `/amenities/${hallId}`, { capacity: 60, version: hallVersion + 5 });
    expect(stale.status).toBe(409);
    expect(stale.body.code).toBe('STALE_VERSION');
    const r = await admin('patch', `/amenities/${hallId}`, {
      openingHours: [0, 1, 2, 3, 4, 5, 6].map(day => ({ day, open: '10:00', close: '20:00' })),
      version: hallVersion,
    });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body.data.affectedFutureBookings).toBe(1); // the 17:00–21:00 booking now ends after closing
    expect(r.body.data.version).toBe(hallVersion + 1);
    hallVersion = r.body.data.version;
    expect(
      await AuditLog.count({
        where: { societyId: w.sid, action: 'amenities.amenity.updated', entityId: hallId },
      }),
    ).toBe(1);
  });

  it('mode or model change with active bookings is 409 AMENITY_HAS_BOOKINGS', async () => {
    const r = await admin('patch', `/amenities/${hallId}`, {
      slotModel: 'FIXED_SLOTS',
      fixedSlots: [{ days: [0, 1, 2, 3, 4, 5, 6], start: '10:00', end: '14:00' }],
      bufferMinutes: 0,
      version: hallVersion,
    });
    expect(r.status).toBe(409);
    expect(r.body.code).toBe('AMENITY_HAS_BOOKINGS');
  });

  it('PATCH validates against the rules (headcount above the new capacity → 422) and renames case-only', async () => {
    const rules = await admin('put', `/amenities/${hallId}/rules`, {
      ...HALL_RULES,
      maxHeadcountPerBooking: 50,
      version: 1,
    });
    expect(rules.status, JSON.stringify(rules.body)).toBe(200);
    expect(rules.body.data).toMatchObject({ maxHeadcountPerBooking: 50, version: 2 });
    const low = await admin('patch', `/amenities/${hallId}`, { capacity: 40, version: hallVersion });
    expect(low.status).toBe(422);
    expect(errField(low)).toContain('rules.maxHeadcountPerBooking');
    const ren = await admin('patch', `/amenities/${hallId}`, {
      name: 'Clubhouse Hall',
      version: hallVersion,
    });
    expect(ren.status, JSON.stringify(ren.body)).toBe(200);
    hallVersion = ren.body.data.version;
  });

  it('PUT rules: stale 409; T18-05 rule failure 422; audit with before and after', async () => {
    const stale = await admin('put', `/amenities/${hallId}/rules`, { ...HALL_RULES, version: 1 });
    expect(stale.body.code).toBe('STALE_VERSION');
    const bad = await admin('put', `/amenities/${hallId}/rules`, {
      ...HALL_RULES,
      pricingModel: 'FREE',
      version: 2,
    });
    expect(bad.status).toBe(422);
    const missing = await admin('put', `/amenities/${hallId}/rules`, { version: 2 });
    expect(missing.status).toBe(400);
    const a = await AuditLog.findOne({
      where: { societyId: w.sid, action: 'amenities.amenity.rules_updated', entityId: hallId },
    });
    expect(a!.before).toBeTruthy();
    expect(a!.after).toBeTruthy();
  });
});

describe('status, delete and the resident list (8.4, 8.19, BR-18-9)', () => {
  it('GET /me/amenities: eligibility per unit; guest rate only when allowed; unit outside ctx is 404', async () => {
    const r = await resident('get', '/me/amenities');
    const mine = r.body.data as { coverPhotoFileId: number | null; coverPhotoUrl: string | null }[];
    // section 13: cover photo links ride on the list (none for an amenity without a photo)
    expect(mine.some(i => i.coverPhotoFileId === 9001 && i.coverPhotoUrl?.includes('9001'))).toBe(true);
    expect(mine.filter(i => i.coverPhotoFileId === null).every(i => i.coverPhotoUrl === null)).toBe(true);
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    const hall = r.body.data.find((a: { id: number }) => a.id === hallId);
    expect(hall).toMatchObject({
      eligible: true,
      notEligibleReason: null,
      myRatePaise: 150_000,
      guestRatePaise: 200_000,
      depositPaise: 500_000,
      termsText: 'No loud music after 22:00.',
    });
    const guest = r.body.data.find((a: { name: string }) => a.name === 'Guest room');
    expect(guest.guestRatePaise).toBeNull();
    const out = await resident('get', '/me/amenities', undefined, {
      query: { unitId: String(w.units[2]!.id) },
    });
    expect(out.status).toBe(404);
    expect(out.body.code).toBe('UNIT_NOT_FOUND');
  });

  it('BR-18-14 reasons: a tenant is RELATION when only owners may book', async () => {
    const r = await admin('put', `/amenities/${hallId}/rules`, {
      ...HALL_RULES,
      maxHeadcountPerBooking: 50,
      eligibleRelations: ['OWNER'],
      version: 2,
    });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    const t = await listMyAmenities(w.tenantA102.ctx, {});
    const hall = t.items.find(a => a.id === hallId)!;
    expect(hall).toMatchObject({ eligible: false, notEligibleReason: 'RELATION' });
    // Booking constraints the resident picker needs (BR-18-4, BR-18-10, BR-18-12).
    expect(hall).toMatchObject({
      slotGranularityMinutes: 30,
      minDurationMinutes: 120,
      maxDurationMinutes: 360,
      bufferMinutes: 30,
      minNights: null,
      maxNights: null,
      maxHeadcountPerBooking: 50,
      maxHeadcount: 50,
      minNoticeMinutes: 120,
      maxAdvanceDays: 60,
    });
    const o = await listMyAmenities(w.owners[1]!.ctx, {});
    expect(o.items.find(a => a.id === hallId)!.eligible).toBe(true);
  });

  it('deactivate needs a reason; INACTIVE hides it from residents (list and availability 404); same status is 409 INVALID_STATE', async () => {
    const noReason = await admin('post', `/amenities/${hallId}/status`, {
      status: 'INACTIVE',
      version: hallVersion,
    });
    expect(noReason.status).toBe(400);
    const r = await admin('post', `/amenities/${hallId}/status`, {
      status: 'INACTIVE',
      reason: 'Renovation work',
      version: hallVersion,
    });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body.data).toMatchObject({
      status: 'INACTIVE',
      inactiveReason: 'Renovation work',
      activeFutureBookings: 1,
    });
    hallVersion = r.body.data.version;
    const again = await admin('post', `/amenities/${hallId}/status`, {
      status: 'INACTIVE',
      reason: 'Renovation work',
      version: hallVersion,
    });
    expect(again.body.code).toBe('INVALID_STATE');
    const list = await resident('get', '/me/amenities');
    expect(list.body.data.some((a: { id: number }) => a.id === hallId)).toBe(false);
    const av = await resident('get', `/me/amenities/${hallId}/availability`);
    expect(av.status).toBe(404);
    expect(av.body.code).toBe('AMENITY_NOT_FOUND');
    expect((await admin('get', `/amenities/${hallId}/availability`)).status).toBe(200);
    const back = await admin('post', `/amenities/${hallId}/status`, {
      status: 'ACTIVE',
      version: hallVersion,
    });
    expect(back.body.data.inactiveReason).toBeNull();
    hallVersion = back.body.data.version;
  });

  it('DELETE: 409 AMENITY_HAS_BOOKINGS when any booking exists; an unused amenity is soft-deleted (204) and its name freed', async () => {
    const has = await admin('delete', `/amenities/${hallId}`, { version: hallVersion });
    expect(has.status).toBe(409);
    expect(has.body.code).toBe('AMENITY_HAS_BOOKINGS');
    const tmp = await admin('post', '/amenities', hallBody(w.clubhouseNodeId, { name: 'Temp room' }), {
      headers: idemKey(),
    });
    const id = tmp.body.data.id;
    expect((await admin('delete', `/amenities/${id}`, { version: 9 })).body.code).toBe('STALE_VERSION');
    const del = await admin('delete', `/amenities/${id}`, { version: 1 });
    expect(del.status).toBe(204);
    expect((await admin('get', `/amenities/${id}`)).status).toBe(404);
    expect(await Amenity.count({ where: { id }, paranoid: false })).toBe(1);
    const reuse = await admin('post', '/amenities', hallBody(w.clubhouseNodeId, { name: 'temp ROOM' }), {
      headers: idemKey(),
    });
    expect(reuse.status).toBe(201);
  });
});

describe('isolation, permissions and plan (T18-26, T18-29)', () => {
  it('T18-26: another society’s amenity id is 404 AMENITY_NOT_FOUND on every amenity route', async () => {
    const calls: [string, string, unknown?][] = [
      ['get', `/amenities/${hallId}`],
      ['patch', `/amenities/${hallId}`, { capacity: 10, version: 1 }],
      ['put', `/amenities/${hallId}/rules`, { ...HALL_RULES, version: 1 }],
      ['post', `/amenities/${hallId}/status`, { status: 'ACTIVE', version: 1 }],
      ['delete', `/amenities/${hallId}`, { version: 1 }],
      ['get', `/amenities/${hallId}/availability`],
    ];
    for (const [m, p, b] of calls) {
      const r = await otherAdmin(m as 'get', p, b);
      expect([r.status, r.body.code], `${m} ${p}`).toEqual([404, 'AMENITY_NOT_FOUND']);
    }
    const foreign = (await Amenity.findOne({ where: { societyId: other.sid } }))!;
    const me = await resident('get', `/me/amenities/${foreign.id}/availability`);
    expect([me.status, me.body.code]).toEqual([404, 'AMENITY_NOT_FOUND']);
  });

  it('a resident without amenities.amenities.view gets 403 on the admin list', async () => {
    const r = await resident('get', '/amenities');
    expect(r.status).toBe(403);
  });

  it('T18-29: a Starter society calling GET /me/amenities gets 402 FEATURE_NOT_IN_PLAN', async () => {
    const s = await amenityWorld('STARTER');
    const kid = (await residentUser(s.society, s.units[0]!.id, { relation: 'FAMILY', name: 'Kid S' })).c;
    const r = await kid('get', '/me/amenities');
    expect(r.status).toBe(402);
    expect(r.body.code).toBe('FEATURE_NOT_IN_PLAN');
  }, 120_000);
});
