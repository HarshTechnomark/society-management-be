import { beforeAll, describe, expect, it } from 'vitest';
import { Delivery, VisitorEntry, sequelize } from '../../../src/models';
import { now } from '../../../src/lib/clock';
import { as, login, memberUser } from '../../helpers/access';
import { ceid, gateWorld, gcount, resetGate, type GateWorld } from '../../helpers/gate';
import { gateEvents } from '../../../src/modules/gate/gate.public';
import { gateTx } from '../../../src/modules/gate/gate.shared';
import { deliveryCode, receiveDelivery } from '../../../src/modules/gate/gate.deliveries.core';

/** Part 17.2: 8.12.3 offline events through the 17.2 handlers (validated payloads) and tenant isolation of the gate id routes (section 13). */
let w: GateWorld;
let w2: GateWorld;
const ago = (min: number) => new Date(now().getTime() - min * 60_000).toISOString();
const apply = (ev: Record<string, unknown>) =>
  sequelize.transaction(t => gateEvents.apply(w.guard, ev as never, t, w.site));

beforeAll(async () => {
  await resetGate();
  w = await gateWorld('PREMIUM');
  w2 = await gateWorld('PREMIUM');
}, 240_000);

describe('8.12.3 offline events (17.2 handlers)', () => {
  it('REQUEST_APPROVAL offline is REJECTED OFFLINE_APPROVAL_NOT_POSSIBLE; a bad payload is VALIDATION_FAILED; nothing is written', async () => {
    const before = await gcount('visitor_entries', w.sid);
    const base = {
      clientEventId: ceid(),
      type: 'VISITOR_ENTRY_CREATE',
      deviceRecordedAt: ago(1),
      payload: {
        visitorType: 'CAB',
        name: 'Ola Driver',
        mobile: '9812399999',
        unitIds: [w.a201],
        admitMode: 'REQUEST_APPROVAL',
      },
    };
    expect(await apply(base)).toMatchObject({ status: 'REJECTED', code: 'OFFLINE_APPROVAL_NOT_POSSIBLE' });
    expect(
      await apply({
        ...base,
        clientEventId: ceid(),
        payload: { ...base.payload, admitMode: 'PHONE_APPROVED', extra: 1 },
      }),
    ).toMatchObject({ status: 'REJECTED', code: 'VALIDATION_FAILED' });
    expect(await apply({ ...base, clientEventId: ceid(), deviceRecordedAt: ago(73 * 60) })).toMatchObject({
      status: 'REJECTED',
      code: 'OFFLINE_EVENT_TOO_OLD',
    });
    expect(await gcount('visitor_entries', w.sid)).toBe(before);
  });

  it('create APPLIED then DUPLICATE; exit through targetClientEventId; deliveries receive and return', async () => {
    const create = {
      clientEventId: ceid(),
      type: 'VISITOR_ENTRY_CREATE',
      deviceRecordedAt: ago(10),
      payload: {
        visitorType: 'CAB',
        name: 'Ola Driver',
        mobile: '9812399999',
        unitIds: [w.a201],
        admitMode: 'PHONE_APPROVED',
        decidedByName: 'Owner',
      },
    };
    const a = await apply(create);
    expect(a).toMatchObject({ status: 'APPLIED', entityType: 'visitor_entry' });
    const row = (await VisitorEntry.findByPk(a.entityId!))!;
    expect(row).toMatchObject({ status: 'INSIDE', offlineCaptured: true });
    expect(await apply(create)).toMatchObject({ status: 'DUPLICATE', entityId: a.entityId });
    const exit = await apply({
      clientEventId: ceid(),
      type: 'VISITOR_ENTRY_EXIT',
      deviceRecordedAt: ago(5),
      targetClientEventId: create.clientEventId,
      payload: {},
    });
    expect(exit).toMatchObject({ status: 'APPLIED', entityId: a.entityId });
    expect((await VisitorEntry.findByPk(a.entityId!))!.status).toBe('EXITED');

    const rec = await apply({
      clientEventId: ceid(),
      type: 'DELIVERY_RECEIVE',
      deviceRecordedAt: ago(10),
      payload: { unitId: w.a101, courierName: 'Swiggy' },
    });
    expect(rec).toMatchObject({ status: 'APPLIED', entityType: 'delivery' });
    const ret = await apply({
      clientEventId: ceid(),
      type: 'DELIVERY_RETURN',
      deviceRecordedAt: ago(5),
      targetId: rec.entityId,
      payload: { reason: 'No one home' },
    });
    expect(ret.status).toBe('APPLIED');
    expect((await Delivery.findByPk(rec.entityId!))!.status).toBe('RETURNED');
    const badCollect = await apply({
      clientEventId: ceid(),
      type: 'DELIVERY_COLLECT',
      deviceRecordedAt: ago(5),
      targetId: rec.entityId,
      payload: { method: 'CODE', collectedByName: 'X' },
    });
    expect(badCollect).toMatchObject({ status: 'REJECTED', code: 'VALIDATION_FAILED' });
  });
});

describe('8.12.3 offline delivery events (17.2 delivery handlers)', () => {
  it('wrong code offline: REJECTED DELIVERY_CODE_INVALID and the attempt counter persists; collect APPLIED, replay DUPLICATE (same row); missing target 404', async () => {
    const receivedOn = ago(30);
    const rec = await apply({
      clientEventId: ceid(),
      type: 'DELIVERY_RECEIVE',
      deviceRecordedAt: receivedOn,
      payload: { unitId: w.a101, courierName: 'Amazon', packageCount: 2 },
    });
    expect(rec).toMatchObject({ status: 'APPLIED', entityType: 'delivery' });
    const row = (await Delivery.findByPk(rec.entityId!))!;
    expect(row).toMatchObject({ offlineCaptured: true, packageCount: 2 });
    const code = deliveryCode(row)!;
    const wrong = await apply({
      clientEventId: ceid(),
      type: 'DELIVERY_COLLECT',
      deviceRecordedAt: ago(20),
      targetId: rec.entityId,
      payload: {
        method: 'CODE',
        code: String((Number(code) + 1) % 10_000).padStart(4, '0'),
        collectedByName: 'Riya',
      },
    });
    expect(wrong).toMatchObject({ status: 'REJECTED', code: 'DELIVERY_CODE_INVALID' });
    expect((await Delivery.findByPk(rec.entityId!))!.codeAttempts).toBe(1);
    const collectedOn = ago(10);
    const collect = {
      clientEventId: ceid(),
      type: 'DELIVERY_COLLECT',
      deviceRecordedAt: collectedOn,
      targetId: rec.entityId,
      payload: { method: 'CODE', code, collectedByName: 'Riya Shah' },
    };
    expect(await apply(collect)).toMatchObject({ status: 'APPLIED', entityId: rec.entityId });
    const done = (await Delivery.findByPk(rec.entityId!))!;
    expect(done.status).toBe('COLLECTED');
    // BR-17-58: both times are the device times (within the allowed skew), not the sync time
    expect(done.receivedAt.toISOString()).toBe(new Date(receivedOn).toISOString());
    expect(done.collectedAt!.toISOString()).toBe(new Date(collectedOn).toISOString());
    // BR-17-57: a replay of the same action is DUPLICATE; the same clientEventId on another parcel is CLIENT_EVENT_CONFLICT
    expect(await apply(collect)).toMatchObject({ status: 'DUPLICATE', entityId: rec.entityId });
    expect(await apply({ ...collect, targetId: rec.entityId! + 100_000 })).toMatchObject({
      status: 'REJECTED',
      code: 'CLIENT_EVENT_CONFLICT',
    });
    expect(await apply({ ...collect, clientEventId: ceid(), targetId: undefined })).toMatchObject({
      status: 'REJECTED',
      code: 'DELIVERY_NOT_FOUND',
    });
    expect(
      await apply({
        clientEventId: ceid(),
        type: 'DELIVERY_RECEIVE',
        deviceRecordedAt: ago(5),
        payload: { unitId: w2.a101, courierName: 'Amazon' },
      }),
    ).toMatchObject({ status: 'REJECTED', code: 'UNIT_NOT_FOUND' });
  });
});

describe('BR-17-57 / BR-17-58: offline action replays and device time', () => {
  it('receive and return keep the device times; a device clock 20 minutes fast falls back to the receive time; RETURN replay is DUPLICATE', async () => {
    const fast = new Date(now().getTime() + 20 * 60_000).toISOString();
    const rec = await apply({
      clientEventId: ceid(),
      type: 'DELIVERY_RECEIVE',
      deviceRecordedAt: fast,
      payload: { unitId: w.a101, courierName: 'Skewed' },
    });
    expect(rec.status).toBe('APPLIED');
    const r1 = (await Delivery.findByPk(rec.entityId!))!;
    expect(r1.receivedAt.getTime()).toBeLessThanOrEqual(now().getTime() + 1000);
    const back = ago(3);
    const ret = {
      clientEventId: ceid(),
      type: 'DELIVERY_RETURN',
      deviceRecordedAt: back,
      targetId: rec.entityId,
      payload: { reason: 'Nobody home' },
    };
    expect(await apply(ret)).toMatchObject({ status: 'APPLIED' });
    // the return cannot precede the (server-time) receive
    const r2 = (await Delivery.findByPk(rec.entityId!))!;
    expect(r2.returnedAt!.getTime()).toBe(Math.max(r2.receivedAt.getTime(), new Date(back).getTime()));
    expect(await apply(ret)).toMatchObject({ status: 'DUPLICATE', entityId: rec.entityId });
  });

  it('walk-in keeps the device check-in time; an exit replay is DUPLICATE; an exit with a skewed clock keeps the receive time and flags CLOCK_SKEW', async () => {
    const create = {
      clientEventId: ceid(),
      type: 'VISITOR_ENTRY_CREATE',
      deviceRecordedAt: ago(30),
      payload: {
        visitorType: 'GUEST',
        name: 'Replay Guest',
        mobile: '9812377777',
        unitIds: [w.a201],
        admitMode: 'PHONE_APPROVED',
        decidedByName: 'Owner',
      },
    };
    const a = await apply(create);
    expect(a.status).toBe('APPLIED');
    const inAt = (await VisitorEntry.findByPk(a.entityId!))!.checkedInAt!;
    expect(inAt.toISOString()).toBe(new Date(create.deviceRecordedAt).toISOString());
    const exit = {
      clientEventId: ceid(),
      type: 'VISITOR_ENTRY_EXIT',
      deviceRecordedAt: new Date(now().getTime() + 20 * 60_000).toISOString(),
      targetClientEventId: create.clientEventId,
      payload: {},
    };
    expect(await apply(exit)).toMatchObject({ status: 'APPLIED', entityId: a.entityId });
    const row = (await VisitorEntry.findByPk(a.entityId!))!;
    expect(row.syncConflict).toBe('CLOCK_SKEW');
    expect(row.checkedOutAt!.getTime()).toBeLessThanOrEqual(now().getTime() + 1000);
    expect(await apply(exit)).toMatchObject({ status: 'DUPLICATE', entityId: a.entityId });
  });
});

describe('BR-17-57: SOS action replays', () => {
  it('SOS_ACK and SOS_RESOLVE replays are DUPLICATE (not 409 SOS_ALREADY_ACKNOWLEDGED / INVALID_STATE)', async () => {
    const raised = await apply({
      clientEventId: ceid(),
      type: 'SOS_RAISE',
      deviceRecordedAt: ago(2),
      payload: { category: 'MEDICAL', unitId: w.a201 },
    });
    expect(raised).toMatchObject({ status: 'APPLIED', entityType: 'sos_alert' });
    const ack = {
      clientEventId: ceid(),
      type: 'SOS_ACK',
      deviceRecordedAt: ago(1),
      targetId: raised.entityId,
      payload: {},
    };
    expect(await apply(ack)).toMatchObject({ status: 'APPLIED', entityId: raised.entityId });
    expect(await apply(ack)).toMatchObject({ status: 'DUPLICATE', entityId: raised.entityId });
    const resolve = {
      clientEventId: ceid(),
      type: 'SOS_RESOLVE',
      deviceRecordedAt: ago(1),
      targetId: raised.entityId,
      payload: { outcome: 'RESOLVED', note: 'Ambulance came' },
    };
    expect(await apply(resolve)).toMatchObject({ status: 'APPLIED' });
    expect(await apply(resolve)).toMatchObject({ status: 'DUPLICATE', entityId: raised.entityId });
  });
});

describe('tenant isolation of the 17.2 gate delivery id routes (section 13)', () => {
  it("another society's delivery id is 404 DELIVERY_NOT_FOUND and stays AT_GATE; its device cookie is DEVICE_NOT_PAIRED", async () => {
    const del = await gateTx(t =>
      receiveDelivery(
        w2.guard,
        w2.site,
        { clientEventId: ceid(), unitId: w2.a101, courierName: 'Amazon' },
        t,
      ),
    );
    const guard = await memberUser(w.society, 'guard', { name: 'Iso Guard' });
    const cookies = await login(guard, { app: 'GATE' });
    const g = as({ ...cookies, sa_gate_device: w.deviceToken }, 'GATE');
    const cases: [string, unknown][] = [
      [
        `/gate/deliveries/${del.id}/collect`,
        { method: 'OVERRIDE', collectedByName: 'Riya Shah', overrideReason: 'Resident on the phone' },
      ],
      [`/gate/deliveries/${del.id}/return`, { reason: 'Nope' }],
    ];
    for (const [path, body] of cases) {
      const r = await g('post', path, body);
      expect(r.status, `${path} ${JSON.stringify(r.body)}`).toBe(404);
      expect(r.body.code).toBe('DELIVERY_NOT_FOUND');
    }
    expect((await Delivery.findByPk(del.id))!.status).toBe('AT_GATE');
    const list = await g('get', '/gate/deliveries');
    expect(list.body.data.some((d: { id: number }) => d.id === del.id)).toBe(false);
    const foreign = as({ ...cookies, sa_gate_device: w2.deviceToken }, 'GATE');
    expect((await foreign('get', '/gate/summary')).body.code).toBe('DEVICE_NOT_PAIRED');
  });
});
