import { beforeAll, describe, expect, it, vi } from 'vitest';
import { AuditLog, LocationNode, ParkingSlot, ParkingWaitlist, Unit, sequelize } from '../../../src/models';
import { parkingPortCalls } from '../../../src/modules/parking/parking.ports';
import { parkingReports } from '../../../src/modules/parking/parking.public';
import { ReadTimeoutError } from '../../../src/modules/gate/gate.public';
import { events } from '../../helpers/auth';
import { createNode } from '../../../src/modules/society-setup/society-setup.locations.service';
import { idemKey, makeUnit } from '../../helpers/society-setup';
import { parkingWorld, pcount, resetParking, type ParkingWorld } from '../../helpers/parking';

/** Part 19.1 slot register through the API: 8.2 to 8.5, 9.4 occupancy (T19-07, T19-08, T19-31 slot ids, T19-34, T19-35, T19-41, T19-42). */

let w: ParkingWorld; // PREMIUM
let std: ParkingWorld; // STANDARD
let starter: ParkingWorld; // STARTER

beforeAll(async () => {
  await resetParking();
  w = await parkingWorld('PREMIUM');
  std = await parkingWorld('STANDARD');
  starter = await parkingWorld('STARTER');
}, 300_000);

const slotBody = (slotCode: string, o: Record<string, unknown> = {}) => ({
  slotCode,
  structureType: 'BASEMENT',
  vehicleClass: 'FOUR_WHEELER',
  ...o,
});
const post = (x: ParkingWorld, path: string, body: unknown) =>
  x.c('post', path, body, { headers: idemKey() });
const mkSlot = async (x: ParkingWorld, code: string, o: Record<string, unknown> = {}) => {
  const r = await post(x, '/parking/slots', slotBody(code, o));
  expect(r.status, JSON.stringify(r.body)).toBe(201);
  return r.body.data as { id: number; version: number; slotCode: string };
};
const allot = async (x: ParkingWorld, slotId: number, unitIdx = 0, o: Record<string, unknown> = {}) => {
  const r = await post(x, '/parking/allotments', {
    slotId,
    unitId: x.units[unitIdx]!.id,
    tenure: 'SOCIETY_ALLOTTED',
    fromDate: '2026-11-16',
    ...o,
  });
  expect(r.status, JSON.stringify(r.body)).toBe(201);
  return r.body.data as { id: number; version: number };
};

describe('POST /parking/slots (8.3, BR-19-1 … BR-19-6)', () => {
  it('T19-07 creates a slot (audit, realtime, touch, idempotent replay); the same code is 409; archived code is reusable', async () => {
    events.length = 0;
    parkingPortCalls.length = 0;
    const key = idemKey();
    const r = await w.c('post', '/parking/slots', slotBody(' b1-045 ', { levelLabel: 'B1' }), {
      headers: key,
    });
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    const s = r.body.data;
    expect(s).toMatchObject({
      slotCode: 'B1-045',
      structureType: 'BASEMENT',
      vehicleClass: 'FOUR_WHEELER',
      slotUsage: 'RESIDENT',
      isCovered: true,
      sizeCategory: 'STANDARD',
      levelLabel: 'B1',
      location: null,
      parkingUnit: null,
      isEvCharging: false,
      evChargerType: null,
      evRatedKw: null,
      evMeterId: null,
      mapX: null,
      mapY: null,
      status: 'ACTIVE',
      version: 1,
      current: null,
    });
    expect(
      await AuditLog.count({ where: { societyId: w.sid, action: 'parking.slot.created', entityId: s.id } }),
    ).toBe(1);
    expect(events).toContainEqual({
      room: `society:${w.sid}:admin`,
      event: 'parking.slots.changed',
      payload: { slotIds: [s.id] },
    });
    expect(parkingPortCalls.filter(c => c.fn === 'reports.touch')).toHaveLength(1);
    const again = await w.c('post', '/parking/slots', slotBody(' b1-045 ', { levelLabel: 'B1' }), {
      headers: key,
    });
    expect([again.status, again.body.data.id]).toEqual([201, s.id]);
    // T19-42: a rolled-back write never touches the reports cache
    const dup = await post(w, '/parking/slots', slotBody('B1-045'));
    expect([dup.status, dup.body.code]).toEqual([409, 'SLOT_CODE_EXISTS']);
    expect(dup.body.errors).toEqual([{ field: 'slotCode', message: 'B1-045', slotCode: 'B1-045' }]);
    expect(parkingPortCalls.filter(c => c.fn === 'reports.touch')).toHaveLength(1);
    const arch = await post(w, `/parking/slots/${s.id}/archive`, { version: 1, reason: 'Pillar rebuilt' });
    expect(arch.status, JSON.stringify(arch.body)).toBe(200);
    expect(arch.body.data.status).toBe('ARCHIVED');
    const reuse = await mkSlot(w, 'B1-045', { structureType: 'OPEN' });
    expect(reuse.id).not.toBe(s.id);
    expect((await w.c('get', `/parking/slots/${reuse.id}`)).body.data.isCovered).toBe(false); // BR-19-2 OPEN
  });

  it('T19-35 a 21-character code and an unknown field are 400', async () => {
    const r = await post(w, '/parking/slots', slotBody('A'.repeat(21)));
    expect([r.status, r.body.code]).toEqual([400, 'VALIDATION_FAILED']);
    const u = await post(w, '/parking/slots', slotBody('OK-1', { colour: 'red' }));
    expect(u.status).toBe(400);
    const bad = await post(w, '/parking/slots', slotBody('-X1'));
    expect(bad.status).toBe(400);
  });

  it('BR-19-4 location and BR-19-5 parking-only unit link', async () => {
    const loc = await mkSlot(w, 'LOC-1', { locationNodeId: w.basementNodeId });
    expect((await w.c('get', `/parking/slots/${loc.id}`)).body.data.location).toEqual({
      id: w.basementNodeId,
      pathLabel: expect.stringContaining('Basement 1'),
    });
    const nf = await post(w, '/parking/slots', slotBody('LOC-2', { locationNodeId: 999_999 }));
    expect([nf.status, nf.body.code]).toEqual([404, 'LOCATION_NOT_FOUND']);
    const linked = await mkSlot(w, 'PU-1', { unitId: w.parkingUnit.id });
    expect((await w.c('get', `/parking/slots/${linked.id}`)).body.data.parkingUnit).toEqual({
      id: w.parkingUnit.id,
      label: w.parkingUnit.label,
    });
    const twice = await post(w, '/parking/slots', slotBody('PU-2', { unitId: w.parkingUnit.id }));
    expect([twice.status, twice.body.code]).toEqual([409, 'UNIT_ALREADY_LINKED_TO_SLOT']);
    const flat = await post(w, '/parking/slots', slotBody('PU-3', { unitId: w.units[0]!.id }));
    expect([flat.status, flat.body.code]).toEqual([422, 'PARKING_UNIT_INVALID']);
    const other = await post(w, '/parking/slots', slotBody('PU-4', { unitId: std.parkingUnit.id }));
    expect([other.status, other.body.code]).toEqual([404, 'UNIT_NOT_FOUND']);
  });

  it('BR-19-6 EV on Premium; T19-34 EV and map fields are 402 on Standard, every slot route 402 on Starter', async () => {
    const ev = await post(
      w,
      '/parking/slots',
      slotBody('EV-01', {
        isEvCharging: true,
        evChargerType: 'AC_TYPE2',
        evRatedKw: '7.4',
        mapX: 10,
        mapY: 20,
      }),
    );
    expect(ev.status, JSON.stringify(ev.body)).toBe(201);
    expect(ev.body.data).toMatchObject({
      isEvCharging: true,
      evChargerType: 'AC_TYPE2',
      evRatedKw: '7.4',
      mapX: 10,
      mapY: 20,
    });
    const noType = await post(w, '/parking/slots', slotBody('EV-02', { isEvCharging: true }));
    expect([noType.status, noType.body.code]).toEqual([400, 'VALIDATION_FAILED']);
    const meter = await post(
      w,
      '/parking/slots',
      slotBody('EV-03', { isEvCharging: true, evChargerType: 'AC_TYPE2', evMeterId: 5 }),
    );
    expect([meter.status, meter.body.code]).toEqual([422, 'EV_METER_INVALID']);
    const half = await post(w, '/parking/slots', slotBody('M-1', { mapX: 10 }));
    expect(half.status).toBe(400);

    const sEv = await post(
      std,
      '/parking/slots',
      slotBody('EV-01', { isEvCharging: true, evChargerType: 'AC_TYPE2' }),
    );
    expect([sEv.status, sEv.body.code]).toEqual([402, 'FEATURE_NOT_IN_PLAN']);
    const sMap = await post(std, '/parking/slots', slotBody('M-1', { mapX: 1, mapY: 1 }));
    expect([sMap.status, sMap.body.code]).toEqual([402, 'FEATURE_NOT_IN_PLAN']);
    const plain = await mkSlot(std, 'STD-1', { isEvCharging: false });
    const list = await std.c('get', '/parking/slots');
    const item = list.body.data.find((x: { id: number }) => x.id === plain.id);
    expect(item).not.toHaveProperty('evChargerType');
    expect(item).not.toHaveProperty('mapX');
    expect(
      (
        await std.c('get', '/parking/map', undefined, {
          query: { locationNodeId: String(std.basementNodeId) },
        })
      ).status,
    ).toBe(402);
    expect((await starter.c('get', '/parking/slots')).body.code).toBe('FEATURE_NOT_IN_PLAN');
    expect((await post(starter, '/parking/slots', slotBody('X-1'))).status).toBe(402);
    expect((await starter.c('get', '/parking/summary')).status).toBe(402);
  });
});

describe('POST /parking/slots/bulk (8.4, BR-19-9)', () => {
  it('T19-08 a range clashing with an existing code is 409 listing it and inserts nothing; a clean range inserts all', async () => {
    await mkSlot(w, 'BK-045');
    const before = await pcount('parking_slots', w.sid);
    const r = await post(w, '/parking/slots/bulk', {
      range: { prefix: 'bk-', from: 1, to: 120 },
      structureType: 'BASEMENT',
      vehicleClass: 'FOUR_WHEELER',
    });
    expect([r.status, r.body.code]).toEqual([409, 'SLOT_CODE_EXISTS']);
    expect(r.body.errors).toEqual([{ field: 'slotCode', message: 'BK-045', slotCode: 'BK-045' }]);
    expect(await pcount('parking_slots', w.sid)).toBe(before);
    const ok = await post(w, '/parking/slots/bulk', {
      range: { prefix: 'S-', from: 1, to: 20, padding: 2 },
      structureType: 'STILT',
      vehicleClass: 'TWO_WHEELER',
      levelLabel: 'Stilt',
    });
    expect(ok.status, JSON.stringify(ok.body)).toBe(201);
    expect(ok.body.data.created).toBe(20);
    expect(ok.body.data.slotIds).toHaveLength(20);
    const first = await ParkingSlot.findByPk(ok.body.data.slotIds[0]);
    expect(first).toMatchObject({
      slotCode: 'S-01',
      vehicleClass: 'TWO_WHEELER',
      isCovered: true,
      levelLabel: 'Stilt',
    });
    const audit = await AuditLog.findOne({
      where: { societyId: w.sid, action: 'parking.slot.bulk_created' },
    });
    expect(audit!.after).toEqual({ count: 20, firstCode: 'S-01', lastCode: 'S-20' });
  });

  it('rows mode: duplicates inside the request are 409; both or neither of range and rows are 400; over 499 is 400', async () => {
    const dup = await post(w, '/parking/slots/bulk', { rows: [slotBody('RW-1'), slotBody('rw-1')] });
    expect([dup.status, dup.body.code]).toEqual([409, 'SLOT_CODE_EXISTS']);
    expect(dup.body.errors.map((e: { slotCode: string }) => e.slotCode)).toEqual(['RW-1']);
    expect(
      (await post(w, '/parking/slots/bulk', { structureType: 'OPEN', vehicleClass: 'FOUR_WHEELER' })).status,
    ).toBe(400);
    expect(
      (
        await post(w, '/parking/slots/bulk', {
          range: { prefix: 'Z', from: 0, to: 500 },
          structureType: 'OPEN',
          vehicleClass: 'FOUR_WHEELER',
        })
      ).status,
    ).toBe(400);
    const rows = await post(w, '/parking/slots/bulk', {
      rows: [slotBody('RW-1'), slotBody('RW-2', { slotUsage: 'GUEST' })],
      structureType: 'OPEN',
    });
    expect(rows.status, JSON.stringify(rows.body)).toBe(201);
    expect(rows.body.data.created).toBe(2);
  });
});

describe('PATCH, archive, restore, DELETE (8.3, 8.5, BR-19-7, BR-19-8)', () => {
  it('edits with version, toggles out of service, and refuses class / usage changes while allotted', async () => {
    const s = await mkSlot(w, 'PT-1');
    const stale = await w.c('patch', `/parking/slots/${s.id}`, { version: 9, notes: 'x' });
    expect([stale.status, stale.body.code]).toEqual([409, 'STALE_VERSION']);
    const oos = await w.c('patch', `/parking/slots/${s.id}`, {
      version: 1,
      status: 'OUT_OF_SERVICE',
      notes: 'Leak',
    });
    expect(oos.status, JSON.stringify(oos.body)).toBe(200);
    expect(oos.body.data).toMatchObject({ status: 'OUT_OF_SERVICE', version: 2 });
    const back = await w.c('patch', `/parking/slots/${s.id}`, { version: 2, status: 'ACTIVE' });
    expect(back.body.data.status).toBe('ACTIVE');
    await allot(w, s.id, 0);
    const cls = await w.c('patch', `/parking/slots/${s.id}`, { version: 3, vehicleClass: 'TWO_WHEELER' });
    expect([cls.status, cls.body.code]).toEqual([409, 'SLOT_HAS_ALLOTMENTS']);
    const usage = await w.c('patch', `/parking/slots/${s.id}`, { version: 3, slotUsage: 'GUEST' });
    expect(usage.body.code).toBe('SLOT_HAS_ALLOTMENTS');
    const level = await w.c('patch', `/parking/slots/${s.id}`, { version: 3, levelLabel: 'B2' });
    expect(level.body.data).toMatchObject({
      levelLabel: 'B2',
      current: { unitLabel: w.units[0]!.label, tenure: 'SOCIETY_ALLOTTED' },
    });
    await mkSlot(w, 'PT-2');
    const code = await w.c('patch', `/parking/slots/${s.id}`, { version: 4, slotCode: 'pt-2' });
    expect(code.body.code).toBe('SLOT_CODE_EXISTS');
    const arch = await post(w, `/parking/slots/${s.id}/archive`, { version: 4, reason: 'Closing it' });
    expect([arch.status, arch.body.code]).toEqual([409, 'SLOT_HAS_ALLOTMENTS']);
    const del = await w.c('delete', `/parking/slots/${s.id}`, undefined, { query: { version: '4' } });
    expect([del.status, del.body.code]).toEqual([409, 'SLOT_HAS_HISTORY']);
  });

  it('archive → INVALID_STATE twice; restore blocked by a reused code; DELETE of an unused slot', async () => {
    const s = await mkSlot(w, 'AR-1');
    const a = await post(w, `/parking/slots/${s.id}/archive`, { version: 1, reason: 'Removed' });
    expect(a.status).toBe(200);
    const again = await post(w, `/parking/slots/${s.id}/archive`, { version: 2, reason: 'Removed' });
    expect([again.status, again.body.code]).toEqual([409, 'INVALID_STATE']);
    const short = await post(w, `/parking/slots/${s.id}/archive`, { version: 2, reason: 'x' });
    expect(short.status).toBe(400);
    const taken = await mkSlot(w, 'AR-1');
    const rest = await post(w, `/parking/slots/${s.id}/restore`, { version: 2 });
    expect([rest.status, rest.body.code]).toEqual([409, 'SLOT_CODE_EXISTS']);
    const restActive = await post(w, `/parking/slots/${taken.id}/restore`, { version: 1 });
    expect(restActive.body.code).toBe('INVALID_STATE');
    const del = await w.c('delete', `/parking/slots/${taken.id}`, undefined, { query: { version: '1' } });
    expect(del.status, JSON.stringify(del.body)).toBe(200);
    expect(del.body.data).toEqual({ id: taken.id, deleted: true });
    const ok = await post(w, `/parking/slots/${s.id}/restore`, { version: 2 });
    expect(ok.status, JSON.stringify(ok.body)).toBe(200);
    expect(ok.body.data).toMatchObject({ status: 'ACTIVE', version: 3 });
    const patchArchived = await w.c('patch', `/parking/slots/${taken.id}`, { version: 1, notes: 'x' });
    expect(patchArchived.body.code).toBe('SLOT_NOT_FOUND');
  });
});

describe('GET list, detail, summary, map, occupancy (8.2, 9.4)', () => {
  it('lists with filters and shows the current holder; detail adds history, violations and offer', async () => {
    const s = await mkSlot(w, 'LS-1');
    await mkSlot(w, 'LS-2');
    const a = await allot(w, s.id, 1);
    const all = await w.c('get', '/parking/slots', undefined, { query: { q: 'ls-', sortOrder: 'asc' } });
    expect(all.body.data.map((x: { slotCode: string }) => x.slotCode)).toEqual(['LS-1', 'LS-2']);
    expect(all.body.pagination).toMatchObject({ page: 1, total: 2 });
    // spec 8.2 `allotted=false` = free today (as the summary): a slot whose holder starts later (SCHEDULED) is free today
    const later = await mkSlot(w, 'LS-3');
    const sched = await allot(w, later.id, 2, { fromDate: '2027-06-01' });
    expect(sched).toMatchObject({ status: 'SCHEDULED' });
    const offered = await mkSlot(w, 'LS-4');
    const entry = await ParkingWaitlist.create({
      societyId: w.sid,
      unitId: w.units[2]!.id,
      vehicleClass: 'FOUR_WHEELER',
      priorityGroup: 'NO_SLOT',
      queuedAt: new Date(),
      status: 'OFFERED',
      offeredSlotId: offered.id,
      offerSource: 'DRAW',
      offeredAt: new Date(),
      offerExpiresAt: new Date(Date.now() + 86_400_000),
      createdBy: null,
      updatedBy: null,
    } as never);
    const codes = (r: { body: { data: { slotCode: string }[] } }) => r.body.data.map(x => x.slotCode);
    const list = (query: Record<string, string>) =>
      w.c('get', '/parking/slots', undefined, { query: { q: 'LS', sortOrder: 'asc', ...query } });
    expect(codes(await list({ allotted: 'true' }))).toEqual(['LS-1']);
    expect(codes(await list({ allotted: 'false' }))).toEqual(['LS-2', 'LS-3', 'LS-4']);
    // the Offer slot and Run lottery pickers: no holder today or later and not on an open offer (BR-19-12, BR-19-18)
    expect(codes(await list({ offerable: 'true' }))).toEqual(['LS-2']);
    expect(codes(await list({ offerable: 'false' }))).toEqual(['LS-1', 'LS-3', 'LS-4']);
    expect(codes(await list({ allotted: 'false', offerable: 'true' }))).toEqual(['LS-2']);
    const flags = (await list({})).body.data.map((x: { slotCode: string; onOffer: boolean }) => [
      x.slotCode,
      x.onOffer,
    ]);
    expect(flags).toEqual([
      ['LS-1', false],
      ['LS-2', false],
      ['LS-3', false],
      ['LS-4', true],
    ]);
    expect((await list({ offerable: 'maybe' })).status).toBe(400);
    await entry.update({ status: 'WITHDRAWN' } as never); // frees the flat's one open entry for the later tests
    const mine = await w.c('get', '/parking/slots', undefined, { query: { unitId: String(w.units[1]!.id) } });
    expect(mine.body.data.map((x: { id: number }) => x.id)).toContain(s.id);
    expect((await w.c('get', '/parking/slots', undefined, { query: { sortBy: 'nope' } })).status).toBe(400);
    const d = await w.c('get', `/parking/slots/${s.id}`);
    expect(d.body.data).toMatchObject({
      current: { allotmentId: a.id, unitId: w.units[1]!.id, user: null },
      notes: null,
      openViolations: 0,
      offer: null,
    });
    expect(d.body.data.allotments).toEqual([
      expect.objectContaining({ id: a.id, status: 'ACTIVE', unitLabel: w.units[1]!.label, endReason: null }),
    ]);
  });

  it('T19-41 occupancy equals the summary and moves by one with an allotment; a slow read throws ReadTimeoutError', async () => {
    const x = await parkingWorld('PREMIUM');
    await mkSlot(x, 'OC-1');
    const two = await mkSlot(x, 'OC-2');
    await mkSlot(x, 'G-01', { slotUsage: 'GUEST', structureType: 'OPEN' });
    const s0 = (await x.c('get', '/parking/summary')).body.data;
    expect(s0).toEqual({
      total: 3,
      byClass: {
        FOUR_WHEELER: { total: 2, allotted: 0, free: 2, outOfService: 0 },
        TWO_WHEELER: { total: 0, allotted: 0, free: 0, outOfService: 0 },
      },
      guest: { total: 1, occupied: 0 },
      waitlist: { FOUR_WHEELER: 0, TWO_WHEELER: 0 },
      pendingVehicles: 0,
      openViolations: 0,
    });
    expect(await parkingReports.occupancy(x.sid, '2026-11-16', { deadlineMs: 5000 })).toEqual(s0);
    await allot(x, two.id, 0);
    const s1 = (await x.c('get', '/parking/summary')).body.data;
    expect(s1.byClass.FOUR_WHEELER).toEqual({ total: 2, allotted: 1, free: 1, outOfService: 0 });
    expect(await parkingReports.occupancy(x.sid, '2026-11-16', { deadlineMs: 5000 })).toEqual(s1);
    // as of a date before the allotment
    expect(
      (await parkingReports.occupancy(x.sid, '2026-11-15', { deadlineMs: 5000 })).byClass.FOUR_WHEELER
        .allotted,
    ).toBe(0);
    const slow = vi
      .spyOn(sequelize, 'query')
      .mockImplementation((() => new Promise(resolve => setTimeout(() => resolve([]), 200))) as never);
    try {
      await expect(parkingReports.occupancy(x.sid, '2026-11-16', { deadlineMs: 1 })).rejects.toBeInstanceOf(
        ReadTimeoutError,
      );
    } finally {
      slow.mockRestore();
    }
    await expect(parkingReports.occupancy(x.sid, '2026-11-16', { deadlineMs: 0 })).rejects.toBeInstanceOf(
      ReadTimeoutError,
    );
  });

  it('GET /parking/map lists the slots of a node with occupancy (Premium); an unknown node is 404', async () => {
    const s = await mkSlot(w, 'MP-1', { locationNodeId: w.basementNodeId, mapX: 100, mapY: 200 });
    await mkSlot(w, 'MP-2', { locationNodeId: w.basementNodeId });
    await allot(w, s.id, 2);
    const m = await w.c('get', '/parking/map', undefined, {
      query: { locationNodeId: String(w.basementNodeId) },
    });
    expect(m.status, JSON.stringify(m.body)).toBe(200);
    expect(m.body.data.location.id).toBe(w.basementNodeId);
    const byCode = Object.fromEntries(m.body.data.slots.map((x: { slotCode: string }) => [x.slotCode, x]));
    expect(byCode['MP-1']).toMatchObject({ mapX: 100, mapY: 200, occupancy: 'ALLOTTED' });
    expect(byCode['MP-2']).toMatchObject({ mapX: null, occupancy: 'FREE' });
    const nf = await w.c('get', '/parking/map', undefined, { query: { locationNodeId: '999999' } });
    expect([nf.status, nf.body.code]).toEqual([404, 'LOCATION_NOT_FOUND']);
  });
});

describe('T19-31 another society’s slot id is 404 SLOT_NOT_FOUND on every slot route', () => {
  it('GET, PATCH, archive, restore, DELETE', async () => {
    const foreign = await mkSlot(std, 'FX-1');
    const id = foreign.id;
    const calls = [
      w.c('get', `/parking/slots/${id}`),
      w.c('patch', `/parking/slots/${id}`, { version: 1, notes: 'x' }),
      post(w, `/parking/slots/${id}/archive`, { version: 1, reason: 'Hello there' }),
      post(w, `/parking/slots/${id}/restore`, { version: 1 }),
      w.c('delete', `/parking/slots/${id}`, undefined, { query: { version: '1' } }),
    ];
    for (const r of await Promise.all(calls))
      expect([r.status, r.body.code]).toEqual([404, 'SLOT_NOT_FOUND']);
    expect((await w.c('get', '/parking/slots/abc')).status).toBe(400);
  });
});

describe('gap tests: BR-19-9 every clashing code, BR-19-4, BR-19-7, BR-19-8, 6.1 restore guard', () => {
  it('BR-19-9 a bulk request with in-request duplicates and existing codes lists every clashing code in one 409', async () => {
    await mkSlot(w, 'MX-1');
    const r = await post(w, '/parking/slots/bulk', {
      rows: [slotBody('MX-1'), slotBody('MX-2'), slotBody('mx-2'), slotBody('MX-3')],
    });
    expect([r.status, r.body.code]).toEqual([409, 'SLOT_CODE_EXISTS']);
    expect(r.body.errors.map((e: { slotCode: string }) => e.slotCode).sort()).toEqual(['MX-1', 'MX-2']);
    expect(await ParkingSlot.count({ where: { societyId: w.sid, slotCode: ['MX-2', 'MX-3'] } })).toBe(0);
  });

  it('BR-19-4 an archived location is 422 LOCATION_INVALID', async () => {
    const node = await createNode(w.admin, w.sid, {
      parentId: null,
      nodeType: 'AREA',
      areaType: 'BASEMENT_PARKING',
      name: 'Old basement',
    } as never);
    await LocationNode.update({ status: 'ARCHIVED' }, { where: { id: node.id } });
    const r = await post(w, '/parking/slots', slotBody('LI-1', { locationNodeId: node.id }));
    expect([r.status, r.body.code]).toEqual([422, 'LOCATION_INVALID']);
    const bulk = await post(w, '/parking/slots/bulk', {
      range: { prefix: 'LI-', from: 2, to: 3 },
      structureType: 'BASEMENT',
      vehicleClass: 'FOUR_WHEELER',
      locationNodeId: node.id,
    });
    expect([bulk.status, bulk.body.code]).toEqual([422, 'LOCATION_INVALID']);
    expect(await ParkingSlot.count({ where: { societyId: w.sid, slotCode: ['LI-1', 'LI-2', 'LI-3'] } })).toBe(
      0,
    );
  });

  it('BR-19-8 archive is 409 SLOT_HAS_ALLOTMENTS while the slot is offered to a waitlist entry', async () => {
    const s = await mkSlot(w, 'OF-1');
    const e = await ParkingWaitlist.create({
      societyId: w.sid,
      unitId: w.units[2]!.id,
      vehicleClass: 'FOUR_WHEELER',
      priorityGroup: 'NO_SLOT',
      queuedAt: new Date(),
      status: 'OFFERED',
      offeredSlotId: s.id,
      offerSource: 'FIFO',
      offeredAt: new Date(),
      offerExpiresAt: new Date(Date.now() + 86_400_000),
      createdBy: null,
      updatedBy: null,
    } as never);
    const r = await post(w, `/parking/slots/${s.id}/archive`, { version: 1, reason: 'Closing it' });
    expect([r.status, r.body.code]).toEqual([409, 'SLOT_HAS_ALLOTMENTS']);
    expect((await ParkingSlot.findByPk(s.id))!.status).toBe('ACTIVE');
    await e.update({ status: 'WITHDRAWN' } as never);
    const ok = await post(w, `/parking/slots/${s.id}/archive`, { version: 1, reason: 'Closing it' });
    expect(ok.status, JSON.stringify(ok.body)).toBe(200);
  });

  it('BR-19-7 the linked unit cannot change while the slot is allotted', async () => {
    const buildingId = (await Unit.findByPk(w.units[0]!.id))!.buildingId;
    const pu = await makeUnit(w.c, buildingId, 'P071', 0, { unitType: 'PARKING_ONLY' });
    const s = await mkSlot(w, 'UC-1');
    await allot(w, s.id, 0);
    const r = await w.c('patch', `/parking/slots/${s.id}`, { version: 1, unitId: pu.id });
    expect([r.status, r.body.code]).toEqual([409, 'SLOT_HAS_ALLOTMENTS']);
    expect((await ParkingSlot.findByPk(s.id))!.unitId).toBeNull();
  });

  it('6.1 restore is 422 PARKING_UNIT_INVALID when the linked unit is no longer an active PARKING_ONLY unit', async () => {
    const buildingId = (await Unit.findByPk(w.units[0]!.id))!.buildingId;
    const pu = await makeUnit(w.c, buildingId, 'P072', 0, { unitType: 'PARKING_ONLY' });
    const s = await mkSlot(w, 'RU-1', { unitId: pu.id });
    const a = await post(w, `/parking/slots/${s.id}/archive`, { version: 1, reason: 'Unit sold off' });
    expect(a.status).toBe(200);
    await Unit.update({ status: 'ARCHIVED', archivedAt: new Date() } as never, { where: { id: pu.id } });
    const r = await post(w, `/parking/slots/${s.id}/restore`, { version: 2 });
    expect([r.status, r.body.code]).toEqual([422, 'PARKING_UNIT_INVALID']);
    expect((await ParkingSlot.findByPk(s.id))!.status).toBe('ARCHIVED');
  });
});
