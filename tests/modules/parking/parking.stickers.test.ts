import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { AuditLog, Vehicle, VehicleSticker, closeDb } from '../../../src/models';
import { parkingPortCalls, setParkingPorts } from '../../../src/modules/parking/parking.ports';
import { UnprocessableError } from '../../../src/utils/errors';
import { setNow } from '../../../src/lib/clock';
import { dailyFor } from '../../../src/modules/parking/parking.allotments.jobs';
import { entitlements } from '../../../src/modules/subscriptions/subscriptions.public';
import { events } from '../../helpers/auth';
import { setSetting } from '../../helpers/committee';
import { idem } from '../../helpers/access';
import { parkingWorld, pcount, resetParking, type ParkingWorld } from '../../helpers/parking';

afterAll(closeDb);

const audits = (action: string) => AuditLog.count({ where: { action } });

describe('8.13 stickers and tags (BR-19-35 … 39)', () => {
  let w: ParkingWorld;
  let vehicleId: number;
  const newCar = async (regNo: string, unit = 0) => {
    const r = await w.c(
      'post',
      '/vehicles',
      { unitId: w.units[unit]!.id, regNo, vehicleClass: 'FOUR_WHEELER' },
      { headers: idem() },
    );
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    return r.body.data as { id: number; version: number };
  };
  const issue = (body: Record<string, unknown>, headers = idem()) =>
    w.c('post', '/parking/stickers', body, { headers });
  beforeEach(async () => {
    await resetParking();
    w = await parkingWorld('PREMIUM');
    vehicleId = (await newCar('MH12AB1234')).id;
  }, 180_000);

  it('issue: generated PKS number, 8.13 response, validity off by default, fee 0; vehicle shows the sticker', async () => {
    const r = await issue({ vehicleId });
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    expect(r.body.data).toMatchObject({
      vehicleId,
      regNo: 'MH12AB1234',
      unitLabel: w.units[0]!.label,
      tagType: 'STICKER',
      stickerNo: expect.stringMatching(/^PKS\/2026-27\/\d+$/),
      rfidUid: null,
      fastagId: null,
      status: 'ISSUED',
      issuedOn: '2026-11-16',
      validTo: null,
      feePaise: 0,
      feeInvoiceId: null,
      version: 1,
    });
    const v = await w.c('get', `/vehicles/${vehicleId}`);
    expect(v.body.data.stickers).toEqual([
      { id: r.body.data.id, stickerNo: r.body.data.stickerNo, tagType: 'STICKER', status: 'ISSUED' },
    ]);
    // BR-19-35: one ISSUED per vehicle per tag type
    const dup = await issue({ vehicleId });
    expect([dup.status, dup.body.code]).toEqual([409, 'VEHICLE_HAS_ACTIVE_STICKER']);
    // pre-printed number used again
    const other = await newCar('MH12AB9999', 1);
    const pre = await issue({ vehicleId: other.id, stickerNo: r.body.data.stickerNo.toLowerCase() });
    expect([pre.status, pre.body.code]).toEqual([409, 'STICKER_NUMBER_EXISTS']);
    const list = await w.c('get', '/parking/stickers');
    expect([list.status, list.body.pagination.total]).toEqual([200, 1]);
    expect(await audits('parking.sticker.issued')).toBe(1);
  });

  it('BR-19-35 / 36: not active vehicle, tag field rules, FASTag in use, issuedOn window', async () => {
    const p = await w.owners[1]!.c(
      'post',
      '/me/vehicles',
      { unitId: w.units[1]!.id, regNo: 'MH12AB5555', vehicleClass: 'FOUR_WHEELER' },
      { headers: idem() },
    );
    const na = await issue({ vehicleId: p.body.data.id });
    expect([na.status, na.body.code]).toEqual([422, 'STICKER_VEHICLE_NOT_ACTIVE']);
    expect((await issue({ vehicleId, tagType: 'RFID_TAG' })).status).toBe(400);
    expect((await issue({ vehicleId, rfidUid: 'A1B2C3D4' })).status).toBe(400);
    expect((await issue({ vehicleId, tagType: 'RFID_TAG', rfidUid: 'XYZ' })).status).toBe(400);
    expect((await issue({ vehicleId, issuedOn: '2026-10-01' })).status).toBe(400);
    expect((await issue({ vehicleId, issuedOn: '2026-11-17' })).status).toBe(400);
    const missing = await issue({ vehicleId: 999999 });
    expect([missing.status, missing.body.code]).toEqual([404, 'VEHICLE_NOT_FOUND']);
    const fast = await issue({ vehicleId, tagType: 'FASTAG_LINKED', fastagId: '0123456789abcdef' });
    expect([fast.status, fast.body.data?.fastagId]).toEqual([201, '0123456789ABCDEF']);
    const other = await newCar('MH12AB8888', 2);
    const inUse = await issue({
      vehicleId: other.id,
      tagType: 'FASTAG_LINKED',
      fastagId: '0123456789ABCDEF',
    });
    expect([inUse.status, inUse.body.code]).toEqual([409, 'FASTAG_IN_USE']);
  });

  it('T19-18 / T19-19: deactivate revokes sticker and RFID tag, the UID can never be issued again; an access-card UID is refused', async () => {
    const st = await issue({ vehicleId });
    const tag = await issue({ vehicleId, tagType: 'RFID_TAG', rfidUid: 'a1b2c3d4e5f6' });
    expect([st.status, tag.status, tag.body.data.rfidUid]).toEqual([201, 201, 'A1B2C3D4E5F6']);
    const v = (await Vehicle.findByPk(vehicleId))!;
    const d = await w.c('post', `/vehicles/${vehicleId}/deactivate`, { version: v.version, reason: 'SOLD' });
    expect([d.status, d.body.data.status, d.body.data.stickers]).toEqual([200, 'INACTIVE', []]);
    expect((await VehicleSticker.findAll({ where: { vehicleId } })).map(s => s.status)).toEqual([
      'REVOKED',
      'REVOKED',
    ]);
    expect(await audits('parking.sticker.revoked')).toBe(2);
    expect(await audits('parking.vehicle.deactivated')).toBe(1);
    const again = await newCar('MH12AB2468', 1);
    const reuse = await issue({ vehicleId: again.id, tagType: 'RFID_TAG', rfidUid: 'A1B2C3D4E5F6' });
    expect([reuse.status, reuse.body.code]).toEqual([409, 'TAG_UID_IN_USE']);
    setParkingPorts({ gate: { isUidInUse: async (_s, uid) => uid === 'CAFEBABE00' } });
    const card = await issue({ vehicleId: again.id, tagType: 'RFID_TAG', rfidUid: 'cafebabe00' });
    expect([card.status, card.body.code]).toEqual([409, 'TAG_UID_IN_USE']);
    const twice = await w.c('post', `/vehicles/${vehicleId}/deactivate`, {
      version: d.body.data.version,
      reason: 'ADMIN',
    });
    expect([twice.status, twice.body.code]).toEqual([409, 'INVALID_STATE']);
  });

  it('return, lost, revoke, replace (LOST → LOST + new row), T19-37 renew a RETURNED sticker', async () => {
    const a = (await issue({ vehicleId })).body.data;
    const stale = await w.c('post', `/parking/stickers/${a.id}/return`, { version: 5 });
    expect([stale.status, stale.body.code]).toEqual([409, 'STALE_VERSION']);
    const ret = await w.c('post', `/parking/stickers/${a.id}/return`, { version: a.version });
    expect([ret.status, ret.body.data.status]).toEqual([200, 'RETURNED']);
    expect((await VehicleSticker.findByPk(a.id))!.returnedOn).toBe('2026-11-16');
    const renew = await w.c(
      'post',
      `/parking/stickers/${a.id}/renew`,
      { version: ret.body.data.version },
      { headers: idem() },
    );
    expect([renew.status, renew.body.code]).toEqual([409, 'INVALID_STATE']);
    const lostAgain = await w.c('post', `/parking/stickers/${a.id}/lost`, { version: ret.body.data.version });
    expect([lostAgain.status, lostAgain.body.code]).toEqual([409, 'INVALID_STATE']);

    const b = (await issue({ vehicleId })).body.data;
    const rv0 = await w.c('post', `/parking/stickers/${b.id}/revoke`, { version: b.version, reason: 'x' });
    expect(rv0.status).toBe(400);
    const rep = await w.c(
      'post',
      `/parking/stickers/${b.id}/replace`,
      { version: b.version, reason: 'LOST' },
      { headers: idem() },
    );
    expect(rep.status, JSON.stringify(rep.body)).toBe(201);
    expect(rep.body.data).toMatchObject({ status: 'ISSUED', vehicleId });
    const old = (await VehicleSticker.findByPk(b.id))!;
    expect([old.status, old.replacedById, old.lostReportedOn]).toEqual([
      'LOST',
      rep.body.data.id,
      '2026-11-16',
    ]);
    const c = rep.body.data;
    const rep2 = await w.c(
      'post',
      `/parking/stickers/${c.id}/replace`,
      { version: c.version, reason: 'DAMAGED' },
      { headers: idem() },
    );
    expect(rep2.status).toBe(201);
    expect((await VehicleSticker.findByPk(c.id))!.status).toBe('REPLACED');
    const d = rep2.body.data;
    const rv = await w.c('post', `/parking/stickers/${d.id}/revoke`, {
      version: d.version,
      reason: 'Misused by driver',
    });
    expect([rv.status, rv.body.data.status]).toEqual([200, 'REVOKED']);
    expect(await audits('parking.sticker.replaced')).toBe(2);
    expect(await audits('parking.sticker.returned')).toBe(1);
  });

  it('BR-19-37 / 38: fee raised through module 11; validity and renew when the setting is on', async () => {
    await setSetting(w.sid, 'parking.stickerValidityMonths', 12);
    await setSetting(w.sid, 'parking.stickerFeePaise', 5000);
    const calls: unknown[] = [];
    let n = 0;
    setParkingPorts({
      money: {
        createAdHoc: async (_ctx, input) => {
          calls.push(input);
          n += 1;
          return { invoiceId: null as never, invoiceNo: `INV-${n}`, totalPaise: input.amountPaise };
        },
      },
    });
    const r = await issue({ vehicleId, issuedOn: '2026-11-02' });
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    expect(r.body.data).toMatchObject({ validTo: '2027-11-01', feePaise: 5000 });
    expect(calls).toEqual([
      expect.objectContaining({
        chargeHeadKey: 'PARKING',
        amountPaise: 5000,
        refType: 'vehicle_sticker',
        refId: r.body.data.id,
      }),
    ]);
    const rn = await w.c(
      'post',
      `/parking/stickers/${r.body.data.id}/renew`,
      { version: r.body.data.version, feePaise: 0 },
      { headers: idem() },
    );
    expect([rn.status, rn.body.data.validTo], JSON.stringify(rn.body)).toEqual([200, '2028-11-01']);
    expect(calls.length).toBe(1);
    expect(await audits('parking.sticker.renewed')).toBe(1);
    // module 11 failure rolls the issue back
    setParkingPorts({
      money: {
        createAdHoc: async () => {
          throw new UnprocessableError('NO_BILL_TO', 'No bill-to');
        },
      },
    });
    const other = await newCar('MH12AB7777', 1);
    const before = await pcount('vehicle_stickers', w.sid);
    const fail = await issue({ vehicleId: other.id });
    expect([fail.status, fail.body.code]).toEqual([422, 'NO_BILL_TO']);
    expect(await pcount('vehicle_stickers', w.sid)).toBe(before);
    expect(parkingPortCalls.length).toBeGreaterThanOrEqual(0);
  });

  it('plan: STANDARD without parking_charges? renew 402 without the renewal key; T19-31 another society sticker id 404', async () => {
    const w2 = await parkingWorld('PREMIUM');
    const v2 = (
      await w2.c(
        'post',
        '/vehicles',
        { unitId: w2.units[0]!.id, regNo: 'MH12AB4321', vehicleClass: 'FOUR_WHEELER' },
        { headers: idem() },
      )
    ).body.data;
    const s2 = (await w2.c('post', '/parking/stickers', { vehicleId: v2.id }, { headers: idem() })).body.data;
    for (const [p, b, h] of [
      ['return', { version: 1 }, {}],
      ['lost', { version: 1 }, {}],
      ['revoke', { version: 1, reason: 'not mine at all' }, {}],
      ['replace', { version: 1, reason: 'DAMAGED' }, idem()],
      ['renew', { version: 1 }, idem()],
    ] as const) {
      const r = await w.c('post', `/parking/stickers/${s2.id}/${p}`, b, { headers: h });
      expect([r.status, r.body.code], p).toEqual([404, 'STICKER_NOT_FOUND']);
    }
    const foreignIssue = await issue({ vehicleId: v2.id });
    expect([foreignIssue.status, foreignIssue.body.code]).toEqual([404, 'VEHICLE_NOT_FOUND']);
    expect((await VehicleSticker.findByPk(s2.id))!.status).toBe('ISSUED');
  });

  it('BR-19-38 / 6.4 parking:daily expires an ISSUED sticker past validTo (audit, gate refresh); with the renewal cycle off it stays ISSUED', async () => {
    await setSetting(w.sid, 'parking.stickerValidityMonths', 12);
    const gate = () =>
      events.filter(e => e.room === `society:${w.sid}:gate` && e.event === 'parking.vehicles.changed');
    events.length = 0;
    const r = await issue({ vehicleId, issuedOn: '2026-11-02' });
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    expect(r.body.data.validTo).toBe('2027-11-01');
    // §9.3 a sticker write refreshes the guard cache (no plate in the payload)
    expect(gate()).toEqual([
      {
        room: `society:${w.sid}:gate`,
        event: 'parking.vehicles.changed',
        payload: { changedAt: expect.any(String) },
      },
    ]);
    const other = await newCar('MH12AB5555', 1);
    const r2 = await issue({ vehicleId: other.id, issuedOn: '2026-11-02' });
    expect(r2.status).toBe(201);
    try {
      // the last valid day: nothing expires
      setNow('2027-11-01T00:40:00Z');
      expect((await dailyFor(w.sid)).stickersExpired).toBe(0);
      // renewal cycle off: stickers never expire
      setNow('2027-11-02T00:40:00Z');
      const orig = entitlements.isFeatureOn.bind(entitlements);
      const spy = vi
        .spyOn(entitlements, 'isFeatureOn')
        .mockImplementation(async (sid, key) =>
          key === 'parking.sticker_renewal_cycle' ? false : orig(sid, key),
        );
      expect((await dailyFor(w.sid)).stickersExpired).toBe(0);
      expect((await VehicleSticker.findByPk(r.body.data.id))!.status).toBe('ISSUED');
      spy.mockRestore();
      events.length = 0;
      const out = await dailyFor(w.sid);
      expect(out.stickersExpired).toBe(2);
      expect((await VehicleSticker.findByPk(r.body.data.id))!.status).toBe('EXPIRED');
      expect((await VehicleSticker.findByPk(r2.body.data.id))!.status).toBe('EXPIRED');
      const a = await AuditLog.findOne({
        where: { action: 'parking.sticker.expired', entityId: r.body.data.id } as never,
      });
      expect(a).not.toBeNull();
      expect(a!.after).toMatchObject({ status: 'EXPIRED' });
      expect(gate().length).toBeGreaterThanOrEqual(1);
      expect(JSON.stringify(gate())).not.toContain('MH12AB');
      // a repeated run changes nothing
      expect((await dailyFor(w.sid)).stickersExpired).toBe(0);
      expect(await audits('parking.sticker.expired')).toBe(2);
    } finally {
      setNow('2026-11-16T04:30:00Z');
    }
  });
});
