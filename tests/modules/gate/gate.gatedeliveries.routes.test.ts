import { beforeAll, describe, expect, it } from 'vitest';
import { AuditLog, BlacklistEntry, Delivery, Visitor, VisitorEntry } from '../../../src/models';
import { now } from '../../../src/lib/clock';
import { as, idem, login, memberUser } from '../../helpers/access';
import { featureOff } from '../../helpers/society-setup';
import { suspend } from '../../helpers/committee';
import { ceid, gateFile, gateWorld, resetGate, type GateWorld } from '../../helpers/gate';
import { gateTx } from '../../../src/modules/gate/gate.shared';
import { createPass } from '../../../src/modules/gate/gate.passes.core';
import { allowHandover, deliveryCode } from '../../../src/modules/gate/gate.deliveries.core';
import { gatePortCalls } from '../../../src/modules/gate/gate.ports';
import { mobileHash, offlineHash } from '../../../src/modules/gate/gate.crypto';
import { createWalkIn } from '../../../src/modules/gate/gate.visitors.core';
import type { WalkInResult } from '../../../src/modules/gate/gate.types';

/**
 * Part 17.2 (delivery and bootstrap half) over HTTP: 8.7.1 to 8.7.3 and the gate return of 8.7.4 (BR-17-34 to 37, commit-then-fail wrong code),
 * 8.12.1 bootstrap (salted hashes only, `since` delta, module 09 readers), 8.12.2 summary, 8.15 unknown vehicle, device / permission / plan guards
 * and the suspended allow-list (BR-17-61).
 */
let w: GateWorld;
let w2: GateWorld;
type C = ReturnType<typeof as>;
let g: C;
let noDevice: C;

const receiveBody = (o: Record<string, unknown> = {}) => ({
  clientEventId: ceid(),
  unitId: w.a101,
  courierName: 'Amazon',
  ...o,
});
const receive = async (o: Record<string, unknown> = {}): Promise<number> => {
  const r = await g('post', '/gate/deliveries', receiveBody(o), { headers: idem() });
  expect(r.status, JSON.stringify(r.body)).toBe(201);
  return r.body.data.id as number;
};
const codeOf = async (id: number) => deliveryCode((await Delivery.findByPk(id))!)!;
const wrongCode = (c: string) => String((Number(c) + 1) % 10_000).padStart(4, '0');

beforeAll(async () => {
  await resetGate();
  w = await gateWorld('PREMIUM');
  w2 = await gateWorld('PREMIUM');
  const guard = await memberUser(w.society, 'guard', { name: 'Gate Guard' });
  const cookies = await login(guard, { app: 'GATE' });
  noDevice = as({ ...cookies }, 'GATE');
  g = as({ ...cookies, sa_gate_device: w.deviceToken }, 'GATE');
}, 240_000);

describe('guards on the 17.2 delivery and bootstrap routes', () => {
  it('BR-17-1: no device cookie is 401 DEVICE_NOT_PAIRED; another society device is DEVICE_NOT_PAIRED', async () => {
    for (const [m, path] of [
      ['get', '/gate/deliveries'],
      ['post', '/gate/deliveries'],
      ['get', '/gate/bootstrap'],
      ['get', '/gate/summary'],
      ['post', '/gate/vehicles/unknown'],
    ] as const) {
      const r = await noDevice(m, path, m === 'post' ? {} : undefined, { headers: idem() });
      expect(r.status, `${m} ${path}`).toBe(401);
      expect(r.body.code).toBe('DEVICE_NOT_PAIRED');
    }
  });

  it('a member without gate permissions gets 403 PERMISSION_DENIED with a paired device', async () => {
    const cm = await memberUser(w.society, 'committee_member', { name: 'Committee' });
    const c = as({ ...(await login(cm)), sa_gate_device: w.deviceToken });
    for (const [m, path] of [
      ['get', '/gate/deliveries'],
      ['post', '/gate/deliveries'],
      ['post', '/gate/deliveries/1/collect'],
      ['post', '/gate/deliveries/1/return'],
      ['get', '/gate/bootstrap'],
      ['get', '/gate/summary'],
      ['post', '/gate/vehicles/unknown'],
    ] as const) {
      const r = await c(m, path, m === 'post' ? {} : undefined, { headers: idem() });
      expect(r.status, `${m} ${path} ${JSON.stringify(r.body)}`).toBe(403);
      expect(r.body.code).toBe('PERMISSION_DENIED');
    }
  });
});

describe('8.7.1 receive and 8.7.2 list', () => {
  it('201 without the code; replay 200; changed replay 409; strict 400; Idempotency-Key required; unknown unit 404', async () => {
    const body = receiveBody({ shelfLabel: 'S-1', packageCount: 2, recipientName: 'Riya Shah' });
    const r = await g('post', '/gate/deliveries', body, { headers: idem() });
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    expect(Object.keys(r.body.data).sort()).toEqual(['id', 'receivedAt', 'status', 'unitLabel']);
    expect(r.body.data).toMatchObject({ unitLabel: 'A-101', status: 'AT_GATE' });
    const replay = await g('post', '/gate/deliveries', body, { headers: idem() });
    expect(replay.status).toBe(200);
    expect(replay.body.data).toMatchObject({ id: r.body.data.id, duplicate: true });
    const conflict = await g('post', '/gate/deliveries', { ...body, packageCount: 3 }, { headers: idem() });
    expect(conflict.status).toBe(409);
    expect(conflict.body.code).toBe('CLIENT_EVENT_CONFLICT');
    const strict = await g(
      'post',
      '/gate/deliveries',
      { ...receiveBody(), code: '1234' },
      { headers: idem() },
    );
    expect(strict.status).toBe(400);
    expect(strict.body.errors[0].field).toBe('code');
    expect((await g('post', '/gate/deliveries', receiveBody())).status).toBe(400);
    const badShelf = await g('post', '/gate/deliveries', receiveBody({ shelfLabel: 'S#1' }), {
      headers: idem(),
    });
    expect(badShelf.status).toBe(400);
    const otherUnit = await g('post', '/gate/deliveries', receiveBody({ unitId: w2.a101 }), {
      headers: idem(),
    });
    expect(otherUnit.status).toBe(404);
    expect(otherUnit.body.code).toBe('UNIT_NOT_FOUND');
    const audit = await AuditLog.findOne({
      where: { action: 'gate.delivery.received', entityId: r.body.data.id },
    });
    expect(audit).toBeTruthy();
    expect(JSON.stringify(audit!.get())).not.toContain(await codeOf(r.body.data.id));
  });

  it('list: default AT_GATE oldest first with ageHours; q, unitId, olderThanHours, status filters; pagination', async () => {
    await receive({ unitId: w.a201, courierName: 'Flipkart', isPerishable: true });
    const list = await g('get', '/gate/deliveries');
    expect(list.status, JSON.stringify(list.body)).toBe(200);
    expect(list.body.pagination).toMatchObject({ page: 1, limit: 20 });
    const items = list.body.data as { id: number; courierName: string; receivedAt: string }[];
    expect(items.length).toBeGreaterThanOrEqual(2);
    expect(items[0]).toMatchObject({
      unitLabel: 'A-101',
      courierName: 'Amazon',
      packageCount: 2,
      shelfLabel: 'S-1',
      isPerishable: false,
      ageHours: 0,
      codeLocked: false,
      handoverAllowed: false,
      photoUrl: null,
    });
    expect(JSON.stringify(list.body)).not.toMatch(/collectCode|"code"/);
    const flip = await g('get', '/gate/deliveries', undefined, { query: { q: 'flip' } });
    expect(flip.body.data.map((d: { courierName: string }) => d.courierName)).toEqual(['Flipkart']);
    const byUnit = await g('get', '/gate/deliveries', undefined, { query: { q: 'A-201' } });
    expect(byUnit.body.data.every((d: { unitLabel: string }) => d.unitLabel === 'A-201')).toBe(true);
    const unit = await g('get', '/gate/deliveries', undefined, { query: { unitId: String(w.a201) } });
    expect(unit.body.data.length).toBe(1);
    const old = await g('get', '/gate/deliveries', undefined, { query: { olderThanHours: '1' } });
    expect(old.body.data).toEqual([]);
    const desc = await g('get', '/gate/deliveries', undefined, { query: { sortOrder: 'desc', limit: '1' } });
    expect(desc.body.data[0].courierName).toBe('Flipkart');
    expect(desc.body.pagination.total).toBe(items.length);
    const collected = await g('get', '/gate/deliveries', undefined, { query: { status: 'COLLECTED' } });
    expect(collected.body.data).toEqual([]);
    expect((await g('get', '/gate/deliveries', undefined, { query: { olderThanHours: '721' } })).status).toBe(
      400,
    );
    expect((await g('get', '/gate/deliveries', undefined, { query: { extra: '1' } })).status).toBe(400);
  });
});

describe('8.7.3 collect (BR-17-35, commit-then-fail) and return (BR-17-37)', () => {
  it('wrong code 422 with attemptsLeft (counter committed); 5 wrong codes lock (429), the right code then fails; override still works', async () => {
    const id = await receive();
    const right = await codeOf(id);
    const bad = wrongCode(right);
    const statuses: number[] = [];
    for (let i = 0; i < 5; i++) {
      const r = await g('post', `/gate/deliveries/${id}/collect`, {
        method: 'CODE',
        code: bad,
        collectedByName: 'Riya',
      });
      statuses.push(r.status);
      if (i === 0) {
        expect(r.body.code).toBe('DELIVERY_CODE_INVALID');
        expect(r.body.errors[0].attemptsLeft).toBe(4);
        expect(JSON.stringify(r.body)).not.toContain(right);
      }
      expect((await Delivery.findByPk(id))!.codeAttempts).toBe(i + 1);
    }
    expect(statuses.slice(0, 4)).toEqual([422, 422, 422, 422]);
    expect(statuses[4]).toBe(429);
    const locked = await g('post', `/gate/deliveries/${id}/collect`, {
      method: 'CODE',
      code: right,
      collectedByName: 'Riya',
    });
    expect(locked.status).toBe(429);
    expect(locked.body.code).toBe('DELIVERY_CODE_LOCKED');
    const list = await g('get', '/gate/deliveries');
    expect(list.body.data.find((d: { id: number }) => d.id === id).codeLocked).toBe(true);
    const ov = await g('post', `/gate/deliveries/${id}/collect`, {
      method: 'OVERRIDE',
      collectedByName: 'Riya Shah',
      overrideReason: 'Resident confirmed on the intercom',
    });
    expect(ov.status, JSON.stringify(ov.body)).toBe(200);
    expect(ov.body.data).toMatchObject({ id, status: 'COLLECTED' });
    const row = (await Delivery.findByPk(id))!;
    expect(row).toMatchObject({ collectMethod: 'OVERRIDE', status: 'COLLECTED' });
  });

  it('right code 200 { id, status, collectedAt }; again 409 INVALID_STATE; a replay of the same clientEventId is 200', async () => {
    const id = await receive();
    const body = { method: 'CODE', code: await codeOf(id), collectedByName: 'Riya', clientEventId: ceid() };
    const r = await g('post', `/gate/deliveries/${id}/collect`, body);
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(Object.keys(r.body.data).sort()).toEqual(['collectedAt', 'id', 'status']);
    expect((await g('post', `/gate/deliveries/${id}/collect`, body)).status).toBe(200);
    const again = await g('post', `/gate/deliveries/${id}/collect`, { ...body, clientEventId: undefined });
    expect(again.status).toBe(409);
    expect(again.body.code).toBe('INVALID_STATE');
    const audit = await AuditLog.findOne({ where: { action: 'gate.delivery.collected', entityId: id } });
    expect(JSON.stringify(audit!.get())).not.toContain(`"${body.code}"`);
    expect(audit!.get('after')).toMatchObject({ method: 'CODE' });
  });

  it('RESIDENT_CONFIRMED needs a valid allowance; OVERRIDE is refused while one is valid; validation of method fields', async () => {
    const id = await receive();
    const rc = { method: 'RESIDENT_CONFIRMED', collectedByName: 'Ramesh Driver' };
    const no = await g('post', `/gate/deliveries/${id}/collect`, rc);
    expect(no.status).toBe(422);
    expect(no.body.code).toBe('HANDOVER_NOT_ALLOWED');
    await gateTx(t => allowHandover(w.resident, id, 'Ramesh Driver', t));
    const list = await g('get', '/gate/deliveries');
    expect(list.body.data.find((d: { id: number }) => d.id === id).handoverAllowed).toBe(true);
    const ov = await g('post', `/gate/deliveries/${id}/collect`, {
      method: 'OVERRIDE',
      collectedByName: 'Ramesh Driver',
      overrideReason: 'Resident said so on the phone',
    });
    expect(ov.status).toBe(422);
    expect(ov.body.code).toBe('HANDOVER_NOT_ALLOWED');
    for (const bad of [
      { method: 'CODE', collectedByName: 'Riya' },
      { method: 'CODE', code: '12345', collectedByName: 'Riya' },
      { method: 'OVERRIDE', collectedByName: 'Riya', overrideReason: 'short' },
      { method: 'CODE', code: '1234', collectedByName: 'R' },
      { method: 'HAND', collectedByName: 'Riya' },
    ])
      expect((await g('post', `/gate/deliveries/${id}/collect`, bad)).status, JSON.stringify(bad)).toBe(400);
    const ok = await g('post', `/gate/deliveries/${id}/collect`, rc);
    expect(ok.status, JSON.stringify(ok.body)).toBe(200);
    expect((await Delivery.findByPk(id))!.collectedByUserId).toBe(w.residentId);
  });

  it('return: 200 DTO RETURNED; again 409 INVALID_STATE; unknown id 404; reason 3 to 300', async () => {
    const id = await receive();
    expect((await g('post', `/gate/deliveries/${id}/return`, { reason: 'No' })).status).toBe(400);
    const r = await g('post', `/gate/deliveries/${id}/return`, { reason: 'Refused by the flat' });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body.data).toMatchObject({ id, status: 'RETURNED', unitLabel: 'A-101' });
    expect(r.body.data).toHaveProperty('ageHours');
    const again = await g('post', `/gate/deliveries/${id}/return`, { reason: 'Again' });
    expect(again.status).toBe(409);
    expect(again.body.code).toBe('INVALID_STATE');
    const collectReturned = await g('post', `/gate/deliveries/${id}/collect`, {
      method: 'OVERRIDE',
      collectedByName: 'Riya',
      overrideReason: 'Resident confirmed on the intercom',
    });
    expect(collectReturned.body.code).toBe('INVALID_STATE');
    expect((await g('post', '/gate/deliveries/99999999/return', { reason: 'Gone' })).body.code).toBe(
      'DELIVERY_NOT_FOUND',
    );
  });
});

describe('8.12.1 bootstrap and 8.12.2 summary', () => {
  it('bootstrap: settings, gates, units with approver counts, salted pass and blacklist hashes only, since delta', async () => {
    const p = await gateTx(t =>
      createPass(
        w.resident,
        {
          passType: 'ONE_TIME',
          unitId: w.a101,
          visitorType: 'GUEST',
          visitorName: 'Asha Patil',
          visitorMobile: '9812300001',
          guestCount: 2,
          validFrom: now(),
          validUntil: new Date(now().getTime() + 3_600_000),
        },
        { admin: false },
        t,
      ),
    );
    // a known visitor on the blacklist: the hash is salted per device and day
    const known = (await gateTx(t =>
      createWalkIn(
        w.guard,
        w.site,
        {
          clientEventId: ceid(),
          visitorType: 'GUEST',
          name: 'Bad Actor',
          mobile: '9812355555',
          unitIds: [w.a101],
          admitMode: 'PHONE_APPROVED',
          decidedByName: 'Owner',
          photoFileId: gateFile(w.sid, w.guardId),
        },
        t,
      ),
    )) as WalkInResult;
    expect(known.entries[0]!.status).toBe('INSIDE');
    const bl = await BlacklistEntry.create({
      societyId: w.sid,
      mobileHash: mobileHash(w.sid, '9812355555'),
      mobileLast4: '5555',
      vehicleNumber: null,
      personName: null,
      action: 'BLOCK',
      reason: 'Theft in 2025',
      photoFileId: null,
      subjectId: null,
      expiresAt: null,
      removedAt: null,
      removedBy: null,
      removeReason: null,
      lastHitAt: null,
      createdBy: w.adminId,
      updatedBy: w.adminId,
    });

    const b = await g('get', '/gate/bootstrap');
    expect(b.status, JSON.stringify(b.body)).toBe(200);
    const d = b.body.data;
    expect(d.society).toMatchObject({ id: w.sid, timezone: 'Asia/Kolkata' });
    expect(Object.keys(d.settings).sort()).toEqual(
      [
        'approvalMode',
        'approvalTimeoutSeconds',
        'capturePhoto',
        'deliveryDefault',
        'overstayMinutes',
        'passGraceMinutes',
      ].sort(),
    );
    expect(d.gates).toEqual([
      { id: w.gate1, name: 'Main Gate' },
      { id: w.gate2, name: 'Gate 2' },
    ]);
    expect(d.units.find((u: { id: number }) => u.id === w.a101)).toMatchObject({
      label: 'A-101',
      approverCount: 2,
    });
    expect(d.offlineSalt).toBeTruthy();
    expect(d.passPublicKey).toBeTruthy();
    const pass = d.passes.find((x: { id: number }) => x.id === p.id);
    expect(pass.codeHashOffline).toBe(offlineHash(d.offlineSalt, p.code));
    expect(pass).toMatchObject({
      passType: 'ONE_TIME',
      visitorName: 'Asha Patil',
      guestCount: 2,
      status: 'ACTIVE',
    });
    const blRow = d.blacklist.find((x: { id: number }) => x.id === bl.id);
    expect(blRow).toMatchObject({ action: 'BLOCK', mobileLast4: '5555', reason: 'Theft in 2025' });
    expect(blRow.mobileHashOffline).toBe(offlineHash(d.offlineSalt, '9812355555'));
    expect(d.insideNow.find((x: { entryId: number }) => x.entryId === known.entries[0]!.id)).toMatchObject({
      visitorName: 'Bad Actor',
      unitLabel: 'A-101',
    });
    const raw = JSON.stringify(d);
    expect(raw).not.toContain('9812355555');
    expect(raw).not.toContain('9812300001');
    expect(raw).not.toContain(`"${p.code}"`);
    expect(raw).not.toMatch(/codeEnc|"mobileHash"|"mobile"/);
    expect(Array.isArray(d.moveRequests) && Array.isArray(d.renovationPermits)).toBe(true);
    expect(Array.isArray(d.revokedPassIds) && Array.isArray(d.removedBlacklistIds)).toBe(true);

    const later = await g('get', '/gate/bootstrap', undefined, {
      query: { since: new Date(now().getTime() + 60_000).toISOString() },
    });
    expect(later.body.data.passes).toEqual([]);
    expect(later.body.data.blacklist).toEqual([]);
    expect((await g('get', '/gate/bootstrap', undefined, { query: { since: 'yesterday' } })).status).toBe(
      400,
    );
    expect(await Visitor.count({ where: { societyId: w.sid } })).toBeGreaterThan(0);
  });

  it('summary: device gate by default, another gate, all; foreign gate 422 GATE_INVALID', async () => {
    const mine = await g('get', '/gate/summary');
    expect(mine.status, JSON.stringify(mine.body)).toBe(200);
    expect(Object.keys(mine.body.data).sort()).toEqual(
      [
        'gateNodeId',
        'insideNow',
        'keysOut',
        'onDutyGuards',
        'openSos',
        'overstayNow',
        'parcelsAtGate',
        'roundsDueNext2h',
        'waitingNow',
      ].sort(),
    );
    expect(mine.body.data.gateNodeId).toBe(w.gate1);
    expect(mine.body.data.parcelsAtGate).toBe(
      await Delivery.count({ where: { societyId: w.sid, status: 'AT_GATE', receivedGateNodeId: w.gate1 } }),
    );
    const two = await g('get', '/gate/summary', undefined, { query: { gateNodeId: String(w.gate2) } });
    expect(two.body.data).toMatchObject({ gateNodeId: w.gate2, parcelsAtGate: 0, insideNow: 0 });
    const all = await g('get', '/gate/summary', undefined, { query: { gateNodeId: 'all' } });
    expect(all.body.data.gateNodeId).toBeNull();
    expect(all.body.data.insideNow).toBe(
      await VisitorEntry.count({ where: { societyId: w.sid, status: 'INSIDE' } }),
    );
    const foreign = await g('get', '/gate/summary', undefined, { query: { gateNodeId: String(w2.gate1) } });
    expect(foreign.status).toBe(422);
    expect(foreign.body.code).toBe('GATE_INVALID');
  });
});

describe('8.15 unknown vehicle', () => {
  it('normalised number to module 19 (port call); another society entry 404; bad number 400', async () => {
    gatePortCalls.length = 0;
    const r = await g('post', '/gate/vehicles/unknown', { vehicleNumber: 'mh 12 ab 1234' });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body.data).toEqual({ vehicleNumber: 'MH12AB1234', reported: true });
    expect(gatePortCalls.find(c => c.fn === 'parking.onUnknownVehicle')?.input).toEqual({
      regNo: 'MH12AB1234',
      visitorEntryId: null,
      photoFileIds: [],
    });
    const other = (await gateTx(t =>
      createWalkIn(
        w2.guard,
        w2.site,
        {
          clientEventId: ceid(),
          visitorType: 'GUEST',
          name: 'Other Society',
          mobile: '9812377777',
          unitIds: [w2.a101],
          admitMode: 'PHONE_APPROVED',
          decidedByName: 'Owner',
          photoFileId: gateFile(w2.sid, w2.guardId),
        },
        t,
      ),
    )) as WalkInResult;
    const iso = await g('post', '/gate/vehicles/unknown', {
      vehicleNumber: 'MH12AB1234',
      visitorEntryId: other.entries[0]!.id,
    });
    expect(iso.status).toBe(404);
    expect(iso.body.code).toBe('VISITOR_ENTRY_NOT_FOUND');
    expect((await g('post', '/gate/vehicles/unknown', { vehicleNumber: '12' })).status).toBe(400);
    expect(
      (
        await g('post', '/gate/vehicles/unknown', {
          vehicleNumber: 'MH12AB1234',
          fileIds: [1, 2, 3, 4, 5, 6],
        })
      ).status,
    ).toBe(400);
  });
});

describe('plan gates and the suspended allow-list (BR-17-61)', () => {
  it('parcel room off: 402 on deliveries; offline console and dashboard off: 402 on bootstrap and summary', async () => {
    await featureOff(w.sid, 'visitor.leave_at_gate_parcel_room');
    await featureOff(w.sid, 'visitor.offline_capable_guard_web_console');
    await featureOff(w.sid, 'visitor.gate_dashboard');
    for (const [m, path] of [
      ['get', '/gate/deliveries'],
      ['post', '/gate/deliveries'],
      ['get', '/gate/bootstrap'],
      ['get', '/gate/summary'],
    ] as const) {
      const r = await g(m, path, m === 'post' ? receiveBody() : undefined, { headers: idem() });
      expect(r.status, `${m} ${path} ${JSON.stringify(r.body)}`).toBe(402);
      expect(r.body.code).toBe('FEATURE_NOT_IN_PLAN');
    }
    // the unknown vehicle report has no entitlement
    expect((await g('post', '/gate/vehicles/unknown', { vehicleNumber: 'MH12AB1234' })).status).toBe(200);
  });

  it('a SUSPENDED society still logs, hands over and returns parcels at the gate (Allow rows)', async () => {
    const guard = await memberUser(w2.society, 'guard', { name: 'Second Guard' });
    const g2 = as({ ...(await login(guard, { app: 'GATE' })), sa_gate_device: w2.deviceToken }, 'GATE');
    const id1 = (
      await g2(
        'post',
        '/gate/deliveries',
        { clientEventId: ceid(), unitId: w2.a101, courierName: 'Zepto' },
        { headers: idem() },
      )
    ).body.data.id;
    const id2 = (
      await g2(
        'post',
        '/gate/deliveries',
        { clientEventId: ceid(), unitId: w2.a101, courierName: 'Blinkit' },
        { headers: idem() },
      )
    ).body.data.id;
    await suspend(w2.sid);
    const r = await g2(
      'post',
      '/gate/deliveries',
      { clientEventId: ceid(), unitId: w2.a101, courierName: 'BigBasket' },
      { headers: idem() },
    );
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    const c = await g2('post', `/gate/deliveries/${id1}/collect`, {
      method: 'CODE',
      code: await codeOf(id1),
      collectedByName: 'Neighbour',
    });
    expect(c.status, JSON.stringify(c.body)).toBe(200);
    expect((await g2('post', `/gate/deliveries/${id2}/return`, { reason: 'Nobody home' })).status).toBe(200);
    expect((await g2('post', '/gate/vehicles/unknown', { vehicleNumber: 'MH12AB1234' })).status).toBe(200);
    expect((await g2('get', '/gate/deliveries')).status).toBe(200);
  });
});
