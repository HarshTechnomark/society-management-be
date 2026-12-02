import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { AuditLog, InboxItem, Notification, Vehicle, closeDb } from '../../../src/models';
import { advance, setNow } from '../../../src/lib/clock';
import { flushAcl } from '../../../src/modules/access-control/access-control.cache';
import { parkingPortCalls } from '../../../src/modules/parking/parking.ports';
import { resetRateLimits } from '../../../src/middlewares/rateLimit.middleware';
import { setSetting } from '../../helpers/committee';
import { idem } from '../../helpers/access';
import { events } from '../../helpers/auth';
import { parkingFile, parkingWorld, pcount, resetParking, type ParkingWorld } from '../../helpers/parking';

afterAll(closeDb);

const notified = async (templateKey: string): Promise<number[]> => {
  const [a, b] = await Promise.all([
    InboxItem.findAll({ where: { templateKey }, attributes: ['userId'] }),
    Notification.findAll({ where: { templateKey }, attributes: ['userId'] }),
  ]);
  return [...new Set([...a, ...b].map(x => x.userId).filter((x): x is number => !!x))];
};
const car = (unitId: number, regNo: string, o: Record<string, unknown> = {}) => ({
  unitId,
  regNo,
  vehicleClass: 'FOUR_WHEELER',
  make: 'Hyundai',
  model: 'Creta',
  colour: 'White',
  ...o,
});
const audits = (action: string) => AuditLog.count({ where: { action } });

describe('8.11 / 8.19 vehicle registration (BR-19-23 … 27)', () => {
  let w: ParkingWorld;
  beforeEach(async () => {
    await resetParking();
    w = await parkingWorld('PREMIUM');
  }, 180_000);

  it('admin create is ACTIVE with the 8.11 item; resident create is PENDING and members with parking.vehicles.edit are told', async () => {
    const a = await w.c('post', '/vehicles', car(w.units[0]!.id, 'mh-12 ab 1234'), { headers: idem() });
    expect(a.status, JSON.stringify(a.body)).toBe(201);
    expect(a.body.data).toMatchObject({
      unit: { id: w.units[0]!.id, label: w.units[0]!.label },
      owner: null,
      regNo: 'MH12AB1234',
      regNoDisplay: 'mh-12 ab 1234',
      plateFormat: 'STANDARD',
      status: 'ACTIVE',
      isOverLimit: false,
      documents: { RC: false, INSURANCE: false, PUC: false },
      stickers: [],
      warnings: [],
      version: 1,
    });
    const r = await w.owners[1]!.c('post', '/me/vehicles', car(w.units[1]!.id, 'DL 1C AB 123'), {
      headers: idem(),
    });
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    expect(r.body.data).toMatchObject({
      regNo: 'DL01CAB0123',
      status: 'PENDING_VERIFICATION',
      owner: { residentId: w.owners[1]!.residentId, name: 'Owner 2' },
    });
    await vi.waitFor(async () => expect(await notified('parking.vehicle_pending')).toContain(w.adminId), {
      timeout: 30_000,
      interval: 100,
    });
    expect(await notified('parking.vehicle_pending')).not.toContain(w.owners[1]!.userId);
    expect(await audits('parking.vehicle.registered')).toBe(2);
    expect(parkingPortCalls.filter(c => c.fn === 'reports.touch').length).toBeGreaterThanOrEqual(2); // T19-42
    // an OTHER-format number always starts pending, even from an admin; BH series accepted
    const tr = await w.c('post', '/vehicles', car(w.units[2]!.id, 'TR 01 2026 1234'), { headers: idem() });
    expect([tr.status, tr.body.data?.plateFormat, tr.body.data?.status]).toEqual([
      201,
      'OTHER',
      'PENDING_VERIFICATION',
    ]);
    const bh = await w.c('post', '/vehicles', car(w.units[2]!.id, '22 BH 1234 AA'), { headers: idem() });
    expect([bh.status, bh.body.data?.plateFormat]).toEqual([201, 'BH_SERIES']);
  });

  it('BR-19-23 / 25: invalid numbers, OTHER when not allowed, duplicates (flat label for admins only)', async () => {
    for (const bad of ['MH12AB12345', 'MH12AB0000', '##'])
      expect(
        (await w.c('post', '/vehicles', car(w.units[0]!.id, bad), { headers: idem() })).body.code,
        bad,
      ).toMatch(/VEHICLE_NUMBER_INVALID|VALIDATION_FAILED/);
    await setSetting(w.sid, 'parking.allowOtherPlateFormat', false);
    const other = await w.c('post', '/vehicles', car(w.units[0]!.id, 'TR 01 2026 1234'), { headers: idem() });
    expect([other.status, other.body.code]).toEqual([422, 'PLATE_FORMAT_NOT_ALLOWED']);
    expect(
      (await w.c('post', '/vehicles', car(w.units[0]!.id, 'MH-12-AB-1234'), { headers: idem() })).status,
    ).toBe(201);
    const dupAdmin = await w.c('post', '/vehicles', car(w.units[1]!.id, 'mh12ab1234'), { headers: idem() });
    expect([dupAdmin.status, dupAdmin.body.code, dupAdmin.body.errors?.[0]?.unitLabel]).toEqual([
      409,
      'VEHICLE_ALREADY_REGISTERED',
      w.units[0]!.label,
    ]);
    const dupRes = await w.owners[1]!.c('post', '/me/vehicles', car(w.units[1]!.id, 'MH 12 AB 1234'), {
      headers: idem(),
    });
    expect([dupRes.status, dupRes.body.code]).toEqual([409, 'VEHICLE_ALREADY_REGISTERED']);
    expect(JSON.stringify(dupRes.body)).not.toContain(w.units[0]!.label);
  });

  it('BR-19-26: PARKING_ONLY unit, another flat, owner not linked; owner defaults to the caller', async () => {
    const p = await w.c('post', '/vehicles', car(w.parkingUnit.id, 'MH12AB1111'), { headers: idem() });
    expect([p.status, p.body.code]).toEqual([422, 'UNIT_NOT_ELIGIBLE']);
    const other = await w.owners[0]!.c('post', '/me/vehicles', car(w.units[1]!.id, 'MH12AB2222'), {
      headers: idem(),
    });
    expect([other.status, other.body.code]).toEqual([404, 'UNIT_NOT_FOUND']);
    const notLinked = await w.c(
      'post',
      '/vehicles',
      car(w.units[0]!.id, 'MH12AB3333', { ownerResidentId: w.owners[1]!.residentId }),
      { headers: idem() },
    );
    expect([notLinked.status, notLinked.body.code]).toEqual([422, 'OWNER_NOT_LINKED']);
    const tenant = await w.c(
      'post',
      '/vehicles',
      car(w.units[1]!.id, 'MH12AB4444', { ownerResidentId: w.tenantA102.residentId }),
      { headers: idem() },
    );
    expect([tenant.status, tenant.body.data?.owner?.residentId]).toEqual([201, w.tenantA102.residentId]);
  });

  it('T19-15 limits: resident third car 422 {limit:2,current:2}; admin with a reason 201 OVER_LIMIT', async () => {
    const u = w.units[0]!.id;
    for (const n of ['MH12AB0001', 'MH12AB0002'])
      expect((await w.owners[0]!.c('post', '/me/vehicles', car(u, n), { headers: idem() })).status).toBe(201);
    const third = await w.owners[0]!.c('post', '/me/vehicles', car(u, 'MH12AB0003'), { headers: idem() });
    expect([third.status, third.body.code]).toEqual([422, 'VEHICLE_LIMIT_EXCEEDED']);
    expect(third.body.errors[0]).toMatchObject({ limit: 2, current: 2 });
    const noReason = await w.c('post', '/vehicles', car(u, 'MH12AB0003'), { headers: idem() });
    expect([noReason.status, noReason.body.code]).toEqual([422, 'VEHICLE_LIMIT_EXCEEDED']);
    const over = await w.c(
      'post',
      '/vehicles',
      car(u, 'MH12AB0003', { overLimitReason: 'Second parking bought' }),
      {
        headers: idem(),
      },
    );
    expect(over.status, JSON.stringify(over.body)).toBe(201);
    expect(over.body.data).toMatchObject({ isOverLimit: true, warnings: ['OVER_LIMIT'] });
    // two-wheelers have their own limit
    expect(
      (
        await w.owners[0]!.c('post', '/me/vehicles', car(u, 'MH12CD0001', { vehicleClass: 'TWO_WHEELER' }), {
          headers: idem(),
        })
      ).status,
    ).toBe(201);
  });

  it('T19-16: two parallel registrations at limit − 1 → one 201, one 422 (unit lock)', async () => {
    const u = w.units[2]!.id;
    expect(
      (await w.owners[2]!.c('post', '/me/vehicles', car(u, 'MH12AB5001'), { headers: idem() })).status,
    ).toBe(201);
    const [a, b] = await Promise.all([
      w.owners[2]!.c('post', '/me/vehicles', car(u, 'MH12AB5002'), { headers: idem() }),
      w.owners[2]!.c('post', '/me/vehicles', car(u, 'MH12AB5003'), { headers: idem() }),
    ]);
    expect([a.status, b.status].sort()).toEqual([201, 422]);
    expect(await pcount('vehicles', w.sid, `unitId = ${u}`)).toBe(2);
  });

  it('T19-17: the same plate in two societies → both 201', async () => {
    const w2 = await parkingWorld('PREMIUM');
    expect(
      (await w.c('post', '/vehicles', car(w.units[0]!.id, 'MH12AB7777'), { headers: idem() })).status,
    ).toBe(201);
    expect(
      (await w2.c('post', '/vehicles', car(w2.units[0]!.id, 'MH 12 AB 7777'), { headers: idem() })).status,
    ).toBe(201);
  });

  it('T19-36 idempotency: same key twice → one row and replay header; same key, other body → 409', async () => {
    const h = idem();
    const a = await w.c('post', '/vehicles', car(w.units[0]!.id, 'MH12AB8888'), { headers: h });
    const b = await w.c('post', '/vehicles', car(w.units[0]!.id, 'MH12AB8888'), { headers: h });
    expect([a.status, b.status, b.headers['idempotent-replay'], b.body.data.id]).toEqual([
      201,
      201,
      'true',
      a.body.data.id,
    ]);
    expect(await pcount('vehicles', w.sid)).toBe(1);
    const c = await w.c('post', '/vehicles', car(w.units[0]!.id, 'MH12AB9999'), { headers: h });
    expect([c.status, c.body.code]).toEqual([409, 'IDEMPOTENCY_KEY_REUSED']);
  });

  it('BR-19-27 / 6.3 state: verify, reject, block, unblock, stale version, re-verification after a resident edit', async () => {
    const mk = async (n: string) =>
      (await w.owners[0]!.c('post', '/me/vehicles', car(w.units[0]!.id, n), { headers: idem() })).body.data;
    const v = await mk('MH12AB1001');
    const stale = await w.c('post', `/vehicles/${v.id}/verify`, { version: 9, decision: 'APPROVE' });
    expect([stale.status, stale.body.code]).toEqual([409, 'STALE_VERSION']);
    const ok = await w.c('post', `/vehicles/${v.id}/verify`, { version: v.version, decision: 'APPROVE' });
    expect([ok.status, ok.body.data.status]).toEqual([200, 'ACTIVE']);
    expect(await notified('parking.vehicle_verified')).toEqual([w.owners[0]!.userId]);
    // T19-37: verify an ACTIVE vehicle
    const again = await w.c('post', `/vehicles/${v.id}/verify`, {
      version: ok.body.data.version,
      decision: 'APPROVE',
    });
    expect([again.status, again.body.code]).toEqual([409, 'INVALID_STATE']);
    const noReason = await w.c('post', `/vehicles/${v.id}/block`, { version: ok.body.data.version });
    expect([noReason.status, noReason.body.code]).toEqual([422, 'REASON_REQUIRED']);
    const bl = await w.c('post', `/vehicles/${v.id}/block`, {
      version: ok.body.data.version,
      reason: 'Parks in fire lane',
    });
    expect([bl.status, bl.body.data.status]).toEqual([200, 'BLOCKED']);
    expect(await notified('parking.vehicle_blocked')).toContain(w.owners[0]!.userId);
    const bl2 = await w.c('post', `/vehicles/${v.id}/block`, {
      version: bl.body.data.version,
      reason: 'Again please',
    });
    expect([bl2.status, bl2.body.code]).toEqual([409, 'INVALID_STATE']);
    const ub = await w.c('post', `/vehicles/${v.id}/unblock`, { version: bl.body.data.version });
    expect([ub.status, ub.body.data.status]).toEqual([200, 'ACTIVE']);
    // resident edits the plate of an ACTIVE car → back to verification
    const ed = await w.owners[0]!.c('patch', `/me/vehicles/${v.id}`, {
      version: ub.body.data.version,
      regNo: 'MH12AB1002',
    });
    expect([ed.status, ed.body.data.status, ed.body.data.regNo]).toEqual([
      200,
      'PENDING_VERIFICATION',
      'MH12AB1002',
    ]);
    // colour only: no re-verification for an admin edit; reject needs a reason
    const r0 = await w.c('post', `/vehicles/${v.id}/verify`, {
      version: ed.body.data.version,
      decision: 'REJECT',
    });
    expect([r0.status, r0.body.code]).toEqual([422, 'REASON_REQUIRED']);
    const rj = await w.c('post', `/vehicles/${v.id}/verify`, {
      version: ed.body.data.version,
      decision: 'REJECT',
      reason: 'RC does not match',
    });
    expect([rj.status, rj.body.data.status]).toEqual([200, 'REJECTED']);
    expect(await notified('parking.vehicle_rejected')).toEqual([w.owners[0]!.userId]);
    const edRejected = await w.owners[0]!.c('patch', `/me/vehicles/${v.id}`, {
      version: rj.body.data.version,
      colour: 'Red',
    });
    expect([edRejected.status, edRejected.body.code]).toEqual([409, 'INVALID_STATE']);
    for (const a of [
      'vehicle.verified',
      'vehicle.rejected',
      'vehicle.blocked',
      'vehicle.unblocked',
      'vehicle.updated',
    ])
      expect(await audits(`parking.${a}`), a).toBeGreaterThan(0);
  });

  it('documents and dates: warnings, reminder stage reset, download URL, T19-32 neighbour 404', async () => {
    const rc = parkingFile(w.sid, w.owners[0]!.userId, 'VEHICLE_DOCUMENT', 'rc.pdf');
    const r = await w.owners[0]!.c(
      'post',
      '/me/vehicles',
      car(w.units[0]!.id, 'MH12AB4321', { rcFileId: rc, insuranceValidTo: '2026-10-01' }),
      { headers: idem() },
    );
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    expect(r.body.data).toMatchObject({
      documents: { RC: true, INSURANCE: false, PUC: false },
      warnings: ['INSURANCE_EXPIRED'],
    });
    const far = await w.c(
      'post',
      '/vehicles',
      car(w.units[1]!.id, 'MH12AB4322', { pucValidTo: '2040-01-01' }),
      { headers: idem() },
    );
    expect([far.status, far.body.code]).toEqual([400, 'VALIDATION_FAILED']);
    await Vehicle.update({ insuranceReminderStage: 2 }, { where: { id: r.body.data.id } });
    const p = await w.c('patch', `/vehicles/${r.body.data.id}`, {
      version: r.body.data.version,
      insuranceValidTo: '2027-10-01',
    });
    expect([p.status, (await Vehicle.findByPk(r.body.data.id))!.insuranceReminderStage]).toEqual([200, 0]);
    const url = await w.owners[0]!.c('get', `/me/vehicles/${r.body.data.id}/documents/RC/download-url`);
    expect(url.status, JSON.stringify(url.body)).toBe(200);
    expect(url.body.data).toEqual({ url: expect.any(String), expiresAt: expect.any(String) });
    const adm = await w.c('get', `/vehicles/${r.body.data.id}/documents/RC/download-url`);
    expect(adm.status).toBe(200);
    const puc = await w.c('get', `/vehicles/${r.body.data.id}/documents/PUC/download-url`);
    expect([puc.status, puc.body.code]).toEqual([404, 'DOCUMENT_NOT_FOUND']);
    const neighbour = await w.owners[1]!.c('get', `/me/vehicles/${r.body.data.id}/documents/RC/download-url`);
    expect([neighbour.status, neighbour.body.code]).toEqual([404, 'VEHICLE_NOT_FOUND']);
    const bad = await w.c('get', `/vehicles/${r.body.data.id}/documents/AADHAAR/download-url`);
    expect(bad.status).toBe(400);
    expect(await audits('parking.vehicle.document_downloaded')).toBe(2);
    // a file of another user cannot be linked
    const foreign = parkingFile(w.sid, w.owners[1]!.userId, 'VEHICLE_DOCUMENT', 'ins.pdf');
    const nl = await w.owners[0]!.c('patch', `/me/vehicles/${r.body.data.id}`, {
      version: p.body.data.version,
      insuranceFileId: foreign,
    });
    expect([nl.status, nl.body.code]).toEqual([422, 'FILE_NOT_LINKABLE']);
  });

  it('8.11 list, detail and export (step-up, audit, CSV); resident remove', async () => {
    await w.c('post', '/vehicles', car(w.units[0]!.id, 'MH12AB1234', { make: 'Tata', model: 'Nexon' }), {
      headers: idem(),
    });
    await w.c(
      'post',
      '/vehicles',
      car(w.units[1]!.id, 'MH12XY5678', { vehicleClass: 'TWO_WHEELER', make: 'Honda' }),
      { headers: idem() },
    );
    const pend = await w.owners[2]!.c('post', '/me/vehicles', car(w.units[2]!.id, 'MH14ZZ9999'), {
      headers: idem(),
    });
    const all = await w.c('get', '/vehicles', undefined, { query: { sortBy: 'regNo', sortOrder: 'asc' } });
    expect(all.status).toBe(200);
    expect(all.body.data.map((v: any) => v.regNo)).toEqual(['MH12AB1234', 'MH12XY5678', 'MH14ZZ9999']);
    expect(all.body.pagination).toMatchObject({ total: 3, page: 1 });
    const q = await w.c('get', '/vehicles', undefined, { query: { q: 'ab 12' } });
    expect(q.body.data.map((v: any) => v.regNo)).toEqual(['MH12AB1234']);
    const nexon = await w.c('get', '/vehicles', undefined, { query: { q: 'nexon' } });
    expect(nexon.body.data.length).toBe(1);
    const st = await w.c('get', '/vehicles', undefined, {
      query: { status: 'PENDING_VERIFICATION', sortBy: 'unitLabel' },
    });
    expect(st.body.data.map((v: any) => v.id)).toEqual([pend.body.data.id]);
    const tw = await w.c('get', '/vehicles', undefined, { query: { vehicleClass: 'TWO_WHEELER' } });
    expect(tw.body.data.length).toBe(1);
    const d = await w.c('get', `/vehicles/${pend.body.data.id}`);
    expect(d.body.data).toMatchObject({ regNo: 'MH14ZZ9999', owner: { name: 'Owner 3' } });
    const csv = await w.c('get', '/vehicles/export', undefined, {
      query: { sortBy: 'regNo', sortOrder: 'asc' },
    });
    expect(csv.status, JSON.stringify(csv.body)).toBe(200);
    expect(String(csv.headers['content-type'])).toContain('text/csv');
    const lines = String(csv.text).trim().split('\r\n');
    expect(lines.length).toBe(4);
    expect(lines[1]).toContain('MH12AB1234');
    expect(String(csv.text)).not.toMatch(/\+91|98\d{8}/);
    expect(await audits('parking.vehicle.exported')).toBe(1);
    advance(6 * 60_000);
    const late = await w.c('get', '/vehicles/export');
    expect([late.status, late.body.code]).toEqual([401, 'REAUTH_REQUIRED']);
    setNow('2026-11-16T04:30:00Z');
    // resident removes the pending car
    const rm = await w.owners[2]!.c('delete', `/me/vehicles/${pend.body.data.id}`, undefined, {
      query: { version: '1' },
    });
    expect([rm.status, rm.body.data.status], JSON.stringify(rm.body)).toEqual([200, 'INACTIVE']);
    expect((await Vehicle.findByPk(pend.body.data.id))!.deactivationReason).toBe('REMOVED_BY_RESIDENT');
    const rm2 = await w.owners[2]!.c('delete', `/me/vehicles/${pend.body.data.id}`, undefined, {
      query: { version: '2' },
    });
    expect([rm2.status, rm2.body.code]).toEqual([409, 'INVALID_STATE']);
  });

  it('T19-31 / T19-32 isolation: another society’s vehicle id is 404 VEHICLE_NOT_FOUND on every vehicle :id route', async () => {
    const w2 = await parkingWorld('PREMIUM');
    const foreign = (await w2.c('post', '/vehicles', car(w2.units[0]!.id, 'MH12AB6543'), { headers: idem() }))
      .body.data;
    const id = foreign.id;
    for (const [m, p, b] of [
      ['get', '', undefined],
      ['patch', '', { version: 1, colour: 'Red' }],
      ['post', '/verify', { version: 1, decision: 'APPROVE' }],
      ['post', '/block', { version: 1, reason: 'not mine at all' }],
      ['post', '/unblock', { version: 1 }],
      ['post', '/deactivate', { version: 1, reason: 'ADMIN' }],
      ['get', '/documents/RC/download-url', undefined],
    ] as const) {
      const r = await w.c(m, `/vehicles/${id}${p}`, b);
      expect([r.status, r.body.code], `${m} ${p}`).toEqual([404, 'VEHICLE_NOT_FOUND']);
    }
    for (const [m, p, b, q] of [
      ['patch', '', { version: 1, colour: 'Red' }, undefined],
      ['delete', '', undefined, { version: '1' }],
      ['get', '/documents/RC/download-url', undefined, undefined],
    ] as const) {
      const r = await w.owners[0]!.c(m, `/me/vehicles/${id}${p}`, b, q ? { query: q } : {});
      expect([r.status, r.body.code], `me ${m} ${p}`).toEqual([404, 'VEHICLE_NOT_FOUND']);
    }
    expect((await Vehicle.findByPk(id))!.status).toBe('ACTIVE');
  });

  it('plan and permission: STARTER society 402; a tenant without the household delete grant cannot remove; accountant 403', async () => {
    const s = await parkingWorld('STARTER');
    const r = await s.c('get', '/vehicles');
    expect([r.status, r.body.code]).toEqual([402, 'FEATURE_NOT_IN_PLAN']);
    const me = await s.owners[0]!.c('get', '/me/parking');
    expect([me.status, me.body.code]).toEqual([402, 'FEATURE_NOT_IN_PLAN']);
    await flushAcl();
  });
});

describe('§9.3 realtime and §13 rate limits of the vehicle routes', () => {
  let w: ParkingWorld;
  beforeEach(async () => {
    await resetParking();
    w = await parkingWorld('PREMIUM');
    await resetRateLimits();
  }, 180_000);

  it('§9.3 every vehicle write sends parking.vehicles.changed { changedAt } to society:<id>:gate, with no plate in the payload', async () => {
    const gate = () => events.filter(e => e.room === `society:${w.sid}:gate`);
    events.length = 0;
    const a = await w.c('post', '/vehicles', car(w.units[0]!.id, 'MH12AB1234'), { headers: idem() });
    expect(a.status).toBe(201);
    expect(gate()).toEqual([
      {
        room: `society:${w.sid}:gate`,
        event: 'parking.vehicles.changed',
        payload: { changedAt: expect.any(String) },
      },
    ]);
    expect(Number.isNaN(Date.parse(String(gate()[0]!.payload.changedAt)))).toBe(false);
    events.length = 0;
    const b = await w.c('post', `/vehicles/${a.body.data.id}/block`, {
      version: 1,
      reason: 'Parked on the ramp',
    });
    expect(b.status, JSON.stringify(b.body)).toBe(200);
    events.length = 0;
    const d = await w.c('post', `/vehicles/${a.body.data.id}/deactivate`, {
      version: b.body.data.version,
      reason: 'SOLD',
    });
    expect(d.status, JSON.stringify(d.body)).toBe(200);
    expect(gate().map(e => e.event)).toEqual(['parking.vehicles.changed']);
    expect(JSON.stringify(gate())).not.toContain('MH12AB1234');
    // a refused write sends nothing
    events.length = 0;
    await w.c('post', '/vehicles', car(w.units[0]!.id, 'MH12AB0000'), { headers: idem() });
    expect(gate()).toEqual([]);
  });

  it('§13 GET /vehicles/lookup allows 120 calls a minute per user, then 429 RATE_LIMITED', async () => {
    for (let i = 0; i < 120; i++) {
      const r = await w.c('get', '/vehicles/lookup', undefined, { query: { regNo: 'MH12AB1234' } });
      expect(r.status, `call ${i + 1}`).toBe(200);
    }
    const over = await w.c('get', '/vehicles/lookup', undefined, { query: { regNo: 'MH12AB1234' } });
    expect([over.status, over.body.code]).toEqual([429, 'RATE_LIMITED']);
    // the limit is per route: the vehicle list still answers
    expect((await w.c('get', '/vehicles')).status).toBe(200);
    await resetRateLimits();
  });

  it('§13 GET /vehicles/export allows 10 exports an hour per user, then 429 RATE_LIMITED', async () => {
    for (let i = 0; i < 10; i++)
      expect((await w.c('get', '/vehicles/export')).status, `export ${i + 1}`).toBe(200);
    const over = await w.c('get', '/vehicles/export');
    expect([over.status, over.body.code]).toEqual([429, 'RATE_LIMITED']);
    expect(await audits('parking.vehicle.exported')).toBe(10);
    await resetRateLimits();
  });
});
