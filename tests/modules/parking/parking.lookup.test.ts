import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import {
  AuditLog,
  ParkingSlot,
  Resident,
  Society,
  SlotAllotment,
  Vehicle,
  closeDb,
} from '../../../src/models';
import { advance, now, setNow } from '../../../src/lib/clock';
import { flushAcl } from '../../../src/modules/access-control/access-control.cache';
import { resetRateLimits } from '../../../src/middlewares/rateLimit.middleware';
import { LIMITS } from '../../../src/modules/parking/parking.constants';
import { vehicles } from '../../../src/modules/parking/parking.public';
import { setSetting } from '../../helpers/committee';
import { idem, lifecycleColumns } from '../../helpers/access';
import { parkingGuard, parkingWorld, resetParking, type ParkingWorld } from '../../helpers/parking';

afterAll(closeDb);

const looked = () => AuditLog.count({ where: { action: 'parking.vehicle.looked_up' } });

describe('8.12 / 8.23 lookup, search and cache (BR-19-59 … 61)', () => {
  let w: ParkingWorld;
  let guard: Awaited<ReturnType<typeof parkingGuard>>;
  let carId: number;
  let slotCode: string;
  beforeEach(async () => {
    await resetParking();
    w = await parkingWorld('PREMIUM');
    guard = await parkingGuard(w);
    const car = await w.c(
      'post',
      '/vehicles',
      {
        unitId: w.units[0]!.id,
        regNo: 'MH 12 AB 1234',
        vehicleClass: 'FOUR_WHEELER',
        make: 'Hyundai',
        model: 'Creta',
        colour: 'White',
        ownerResidentId: w.owners[0]!.residentId,
      },
      { headers: idem() },
    );
    carId = car.body.data.id;
    await w.c('post', '/parking/stickers', { vehicleId: carId }, { headers: idem() });
    const slot = await ParkingSlot.create({
      societyId: w.sid,
      slotCode: 'B1-045',
      structureType: 'BASEMENT',
      vehicleClass: 'FOUR_WHEELER',
      createdBy: null,
      updatedBy: null,
    } as never);
    slotCode = slot.slotCode;
    await SlotAllotment.create({
      societyId: w.sid,
      slotId: slot.id,
      unitId: w.units[0]!.id,
      tenure: 'SOCIETY_ALLOTTED',
      status: 'ACTIVE',
      fromDate: '2026-11-01',
      createdBy: null,
      updatedBy: null,
    } as never);
  }, 180_000);

  it('T19-20: gate lookup of a registered plate (no phone field) and of a guest plate; audit rows; NONE; 422', async () => {
    const r = await guard.c('get', '/gate/vehicles/lookup', undefined, { query: { regNo: 'mh12-ab-1234' } });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body.data).toEqual({
      kind: 'RESIDENT',
      regNo: 'MH12AB1234',
      vehicleClass: 'FOUR_WHEELER',
      make: 'Hyundai',
      model: 'Creta',
      colour: 'White',
      status: 'ACTIVE',
      unitLabel: w.units[0]!.label,
      slots: [slotCode],
      ownerFirstName: 'Owner',
      stickers: [expect.stringMatching(/^PKS\//)],
      vehicleId: carId,
      unitId: w.units[0]!.id,
    });
    const owner = (await Resident.findByPk(w.owners[0]!.residentId))!;
    expect(JSON.stringify(r.body)).not.toMatch(/mobile|phone|email/i);
    expect(JSON.stringify(r.body)).not.toContain(owner.mobile!);
    const slot = await ParkingSlot.create({
      societyId: w.sid,
      slotCode: 'G-01',
      structureType: 'OPEN',
      vehicleClass: 'FOUR_WHEELER',
      slotUsage: 'GUEST',
      createdBy: null,
      updatedBy: null,
    } as never);
    await SlotAllotment.create({
      societyId: w.sid,
      slotId: slot.id,
      unitId: w.units[1]!.id,
      tenure: 'GUEST',
      source: 'GATE',
      status: 'ACTIVE',
      fromDate: '2026-11-16',
      toDate: '2026-11-16',
      guestStartsAt: new Date(now().getTime() - 3_600_000),
      guestEndsAt: new Date(now().getTime() + 3 * 3_600_000),
      guestCheckedInAt: new Date(now().getTime() - 3_600_000),
      guestRegNo: 'MH14GG4321',
      guestName: 'Ravi Guest',
      createdBy: null,
      updatedBy: null,
    } as never);
    const g = await guard.c('get', '/gate/vehicles/lookup', undefined, { query: { regNo: 'MH 14 GG 4321' } });
    expect(g.body.data).toEqual({
      kind: 'GUEST',
      regNo: 'MH14GG4321',
      guestName: 'Ravi Guest',
      hostUnitLabel: w.units[1]!.label,
      slotCode: 'G-01',
      guestEndsAt: expect.any(String),
      status: 'ACTIVE',
    });
    const none = await guard.c('get', '/gate/vehicles/lookup', undefined, { query: { regNo: 'KA01AB0001' } });
    expect(none.body.data).toEqual({ kind: 'NONE', regNo: 'KA01AB0001' });
    const bad = await guard.c('get', '/gate/vehicles/lookup', undefined, { query: { regNo: 'MH12AB0000' } });
    expect([bad.status, bad.body.code]).toEqual([422, 'VEHICLE_NUMBER_INVALID']);
    const long = await guard.c('get', '/gate/vehicles/lookup', undefined, {
      query: { regNo: 'X'.repeat(17) },
    });
    expect([long.status, long.body.code]).toEqual([400, 'VALIDATION_FAILED']);
    expect(await looked()).toBe(3);
    const a = await AuditLog.findOne({
      where: { action: 'parking.vehicle.looked_up', entityId: 'MH12AB1234' } as never,
    });
    expect(a).toBeTruthy();
    // admin lookup, and the service API (no audit)
    const adm = await w.c('get', '/vehicles/lookup', undefined, { query: { regNo: 'MH12AB1234' } });
    expect([adm.status, adm.body.data.kind]).toEqual([200, 'RESIDENT']);
    expect((await vehicles.lookup(w.sid, 'mh 12 ab 1234')).kind).toBe('RESIDENT');
    expect(await looked()).toBe(4);
    // owner name hidden by the setting
    await setSetting(w.sid, 'parking.lookupShowsOwnerName', false);
    const hidden = await guard.c('get', '/gate/vehicles/lookup', undefined, {
      query: { regNo: 'MH12AB1234' },
    });
    expect(hidden.body.data).not.toHaveProperty('ownerFirstName');
  });

  it('access: no paired device 401, resident 403; T19-38 the gate lookup still answers while SUSPENDED', async () => {
    const nd = await guard.noDevice('get', '/gate/vehicles/lookup', undefined, {
      query: { regNo: 'MH12AB1234' },
    });
    expect([nd.status, nd.body.code]).toEqual([401, 'DEVICE_NOT_PAIRED']);
    const res = await w.owners[0]!.c('get', '/gate/vehicles/lookup', undefined, {
      query: { regNo: 'MH12AB1234' },
    });
    expect(res.status).toBe(403);
    await Society.update(lifecycleColumns('SUSPENDED') as never, { where: { id: w.sid } });
    await flushAcl();
    const ok = await guard.c('get', '/gate/vehicles/lookup', undefined, { query: { regNo: 'MH12AB1234' } });
    expect([ok.status, ok.body.data?.kind], JSON.stringify(ok.body)).toEqual([200, 'RESIDENT']);
    const cache = await guard.c('get', '/gate/vehicles/cache');
    expect(cache.status).toBe(200);
    const write = await w.c(
      'post',
      '/vehicles',
      { unitId: w.units[1]!.id, regNo: 'MH12AB2222', vehicleClass: 'FOUR_WHEELER' },
      { headers: idem() },
    );
    expect([write.status, write.body.code]).toEqual([423, 'SOCIETY_SUSPENDED']);
  });

  it('BR-19-60 search: 4–12 characters, exact match first, at most 10, audited', async () => {
    for (const n of ['MH12AB0123', 'MH12CD1234', 'KA01EF1234'])
      await w.c(
        'post',
        '/vehicles',
        { unitId: w.units[1]!.id, regNo: n, vehicleClass: 'TWO_WHEELER' },
        { headers: idem() },
      );
    const s = await guard.c('get', '/gate/vehicles/search', undefined, { query: { q: '1234' } });
    expect(s.status, JSON.stringify(s.body)).toBe(200);
    expect(s.body.data.map((x: any) => x.regNo)).toEqual(['KA01EF1234', 'MH12AB1234', 'MH12CD1234']);
    const exact = await guard.c('get', '/gate/vehicles/search', undefined, { query: { q: 'mh12cd1234' } });
    expect(exact.body.data[0].regNo).toBe('MH12CD1234');
    expect(exact.body.data.every((x: any) => x.kind === 'RESIDENT')).toBe(true);
    const short = await guard.c('get', '/gate/vehicles/search', undefined, { query: { q: '12' } });
    expect([short.status, short.body.code]).toEqual([400, 'VALIDATION_FAILED']);
    expect(
      await AuditLog.count({ where: { action: 'parking.vehicle.looked_up', entityId: '1234' } as never }),
    ).toBe(1);
  });

  it('BR-19-61 cache: full snapshot (audited), delta with deleted rows, old since → full', async () => {
    const full = await guard.c('get', '/gate/vehicles/cache');
    expect(full.status).toBe(200);
    expect(full.body.data).toMatchObject({ full: true, serverTime: '2026-11-16T04:30:00.000Z' });
    expect(full.body.data.items).toEqual([
      {
        regNo: 'MH12AB1234',
        vehicleClass: 'FOUR_WHEELER',
        make: 'Hyundai',
        colour: 'White',
        unitLabel: w.units[0]!.label,
        slots: [slotCode],
        ownerFirstName: 'Owner',
        status: 'ACTIVE',
        deleted: false,
      },
    ]);
    expect(await AuditLog.count({ where: { action: 'parking.vehicle.cache_downloaded' } })).toBe(1);
    const since = now().toISOString();
    advance(60_000);
    const v = (await Vehicle.findByPk(carId))!;
    await w.c('post', `/vehicles/${carId}/deactivate`, { version: v.version, reason: 'SOLD' });
    const other = await w.c(
      'post',
      '/vehicles',
      { unitId: w.units[1]!.id, regNo: 'MH12AB5678', vehicleClass: 'FOUR_WHEELER' },
      { headers: idem() },
    );
    const delta = await guard.c('get', '/gate/vehicles/cache', undefined, { query: { since } });
    expect(delta.body.data.full).toBe(false);
    expect(delta.body.data.items.map((i: any) => [i.regNo, i.deleted])).toEqual([
      ['MH12AB1234', true],
      ['MH12AB5678', false],
    ]);
    expect(other.status).toBe(201);
    expect(await AuditLog.count({ where: { action: 'parking.vehicle.cache_downloaded' } })).toBe(1);
    const old = await guard.c('get', '/gate/vehicles/cache', undefined, {
      query: { since: new Date(now().getTime() - 8 * 86_400_000).toISOString() },
    });
    expect([old.body.data.full, old.body.data.items.length]).toEqual([true, 1]);
    const badSince = await guard.c('get', '/gate/vehicles/cache', undefined, {
      query: { since: 'yesterday' },
    });
    expect(badSince.status).toBe(400);
    setNow('2026-11-16T04:30:00Z');
  });

  it('BR-19-61 the delta carries the vehicles of flats whose allotments or slot codes changed (no vehicle write needed)', async () => {
    const cache = (since: string) => guard.c('get', '/gate/vehicles/cache', undefined, { query: { since } });
    const rows = (r: { body: { data: { items: { regNo: string; slots: string[] }[] } } }) =>
      r.body.data.items.map(i => [i.regNo, [...i.slots].sort()]);
    let since = now().toISOString();
    advance(60_000);
    const s = await w.c(
      'post',
      '/parking/slots',
      { slotCode: 'B1-046', structureType: 'BASEMENT', vehicleClass: 'FOUR_WHEELER' },
      { headers: idem() },
    );
    expect(s.status).toBe(201);
    expect((await cache(since)).body.data.items).toEqual([]); // a new free slot changes no flat
    const a = await w.c(
      'post',
      '/parking/allotments',
      {
        slotId: s.body.data.id,
        unitId: w.units[0]!.id,
        tenure: 'SOCIETY_ALLOTTED',
        fromDate: '2026-11-01',
        chargeMode: 'NONE',
      },
      { headers: idem() },
    );
    expect(a.status, JSON.stringify(a.body)).toBe(201);
    const d1 = await cache(since);
    expect(d1.body.data.full).toBe(false);
    expect(rows(d1)).toEqual([['MH12AB1234', ['B1-045', 'B1-046']]]);
    // a renamed code of an allotted slot
    since = now().toISOString();
    advance(60_000);
    const ren = await w.c('patch', `/parking/slots/${s.body.data.id}`, {
      version: s.body.data.version,
      slotCode: 'B1-047',
    });
    expect(ren.status, JSON.stringify(ren.body)).toBe(200);
    expect(rows(await cache(since))).toEqual([['MH12AB1234', ['B1-045', 'B1-047']]]);
    // the allotment ends
    since = now().toISOString();
    advance(60_000);
    const end = await w.c(
      'post',
      `/parking/allotments/${a.body.data.id}/end`,
      { version: a.body.data.version, toDate: '2026-11-10', endReason: 'RELEASED' },
      { headers: idem() },
    );
    expect(end.status, JSON.stringify(end.body)).toBe(200);
    expect(rows(await cache(since))).toEqual([['MH12AB1234', ['B1-045']]]);
    since = now().toISOString();
    advance(60_000);
    expect((await cache(since)).body.data).toMatchObject({ full: false, items: [] });
    setNow('2026-11-16T04:30:00Z');
  });

  it('BR-19-61 a delta over the 20,000-row cap is a full snapshot (audited), never cut short; 8.23 the full snapshot is gzip', async () => {
    const since = now().toISOString();
    advance(60_000);
    await w.c(
      'post',
      '/vehicles',
      { unitId: w.units[1]!.id, regNo: 'MH12AB5678', vehicleClass: 'FOUR_WHEELER' },
      { headers: idem() },
    );
    await w.c(
      'post',
      '/vehicles',
      { unitId: w.units[2]!.id, regNo: 'MH12AB9012', vehicleClass: 'FOUR_WHEELER' },
      { headers: idem() },
    );
    const cap = LIMITS.cacheFullMax;
    const downloads = () => AuditLog.count({ where: { action: 'parking.vehicle.cache_downloaded' } });
    const before = await downloads();
    try {
      (LIMITS as { cacheFullMax: number }).cacheFullMax = 2;
      const atCap = await guard.c('get', '/gate/vehicles/cache', undefined, { query: { since } });
      expect([atCap.body.data.full, atCap.body.data.items.length]).toEqual([false, 2]);
      (LIMITS as { cacheFullMax: number }).cacheFullMax = 1;
      const over = await guard.c('get', '/gate/vehicles/cache', undefined, { query: { since } });
      expect(over.body.data.full).toBe(true);
      expect(over.body.data.items).toHaveLength(1);
      expect(await downloads()).toBe(before + 1);
    } finally {
      (LIMITS as { cacheFullMax: number }).cacheFullMax = cap;
    }
    const gz = await guard.c('get', '/gate/vehicles/cache', undefined, {
      headers: { 'Accept-Encoding': 'gzip' },
    });
    expect(gz.status).toBe(200);
    expect(gz.headers['content-encoding']).toBe('gzip');
    expect(String(gz.headers['vary'])).toContain('Accept-Encoding');
    expect(gz.body).toMatchObject({ success: true, data: { full: true } });
    expect(gz.body.data.items).toHaveLength(3);
    const plain = await guard.c('get', '/gate/vehicles/cache', undefined, {
      headers: { 'Accept-Encoding': 'identity' },
    });
    expect(plain.headers['content-encoding']).toBeUndefined();
    expect(plain.body.data.items).toHaveLength(3);
    const delta = await guard.c('get', '/gate/vehicles/cache', undefined, {
      query: { since },
      headers: { 'Accept-Encoding': 'gzip' },
    });
    expect(delta.headers['content-encoding']).toBeUndefined();
    setNow('2026-11-16T04:30:00Z');
  });

  it('§13 gate lookup and search allow 120 calls a minute per user, then 429 RATE_LIMITED', async () => {
    await resetRateLimits();
    for (const [path, query] of [
      ['/gate/vehicles/lookup', { regNo: 'MH12AB1234' }],
      ['/gate/vehicles/search', { q: '1234' }],
    ] as const) {
      for (let i = 0; i < 120; i++) {
        const r = await guard.c('get', path, undefined, { query });
        expect(r.status, `${path} call ${i + 1}`).toBe(200);
      }
      const over = await guard.c('get', path, undefined, { query });
      expect([over.status, over.body.code], path).toEqual([429, 'RATE_LIMITED']);
    }
    await resetRateLimits();
  });
});
