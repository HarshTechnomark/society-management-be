import { beforeAll, describe, expect, it } from 'vitest';
import { Delivery, VisitorEntry, sequelize } from '../../../src/models';
import { now } from '../../../src/lib/clock';
import { as, login, memberUser } from '../../helpers/access';
import { ceid, gateFile, gateWorld, gcount, resetGate, type GateWorld } from '../../helpers/gate';
import { gateEvents } from '../../../src/modules/gate/gate.public';
import { gateTx } from '../../../src/modules/gate/gate.shared';
import { createWalkIn } from '../../../src/modules/gate/gate.visitors.core';
import { deliveryCode, receiveDelivery } from '../../../src/modules/gate/gate.deliveries.core';
import type { WalkInResult } from '../../../src/modules/gate/gate.types';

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
  it('wrong code offline: REJECTED DELIVERY_CODE_INVALID and the attempt counter persists; collect APPLIED, replay DUPLICATE; missing target 404', async () => {
    const rec = await apply({
      clientEventId: ceid(),
      type: 'DELIVERY_RECEIVE',
      deviceRecordedAt: ago(30),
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
    const collect = {
      clientEventId: ceid(),
      type: 'DELIVERY_COLLECT',
      deviceRecordedAt: ago(10),
      targetId: rec.entityId,
      payload: { method: 'CODE', code, collectedByName: 'Riya Shah' },
    };
    expect(await apply(collect)).toMatchObject({ status: 'APPLIED', entityId: rec.entityId });
    const done = (await Delivery.findByPk(rec.entityId!))!;
    expect(done.status).toBe('COLLECTED');
    // the foundation core stamps `receivedAt` with the sync time and never lets `collectedAt` precede it (see the 17.2 report)
    expect(done.collectedAt!.getTime()).toBeGreaterThanOrEqual(done.receivedAt.getTime());
    expect(await apply(collect)).toMatchObject({ status: 'DUPLICATE', entityId: rec.entityId });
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

describe('tenant isolation of the 17.2 gate id routes (section 13)', () => {
  it("another society's entry and delivery ids are 404 with the entity code; its device cookie is DEVICE_NOT_PAIRED", async () => {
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
          admitMode: 'REQUEST_APPROVAL',
          photoFileId: gateFile(w2.sid, w2.guardId),
        },
        t,
      ),
    )) as WalkInResult;
    const eid = other.entries[0]!.id;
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
    const cases: [string, string, unknown, string][] = [
      ['get', `/gate/visitors/entries/${eid}`, undefined, 'VISITOR_ENTRY_NOT_FOUND'],
      ['post', `/gate/visitors/entries/${eid}/resend`, {}, 'VISITOR_ENTRY_NOT_FOUND'],
      [
        'post',
        `/gate/visitors/entries/${eid}/record-decision`,
        { decision: 'DENY', decisionNote: 'Not expected' },
        'VISITOR_ENTRY_NOT_FOUND',
      ],
      ['post', `/gate/visitors/entries/${eid}/cancel`, { reason: 'Left' }, 'VISITOR_ENTRY_NOT_FOUND'],
      ['post', `/gate/visitors/entries/${eid}/check-in`, {}, 'VISITOR_ENTRY_NOT_FOUND'],
      ['post', `/gate/visitors/entries/${eid}/exit`, {}, 'VISITOR_ENTRY_NOT_FOUND'],
      [
        'post',
        `/gate/visitors/entries/${eid}/photo`,
        { photoFileId: gateFile(w.sid, guard.id) },
        'VISITOR_ENTRY_NOT_FOUND',
      ],
      [
        'post',
        `/gate/deliveries/${del.id}/collect`,
        { method: 'OVERRIDE', collectedByName: 'Riya Shah', overrideReason: 'Resident on the phone' },
        'DELIVERY_NOT_FOUND',
      ],
      ['post', `/gate/deliveries/${del.id}/return`, { reason: 'Nope' }, 'DELIVERY_NOT_FOUND'],
    ];
    for (const [m, path, body, code] of cases) {
      const r = await g(m as 'get', path, body);
      expect(r.status, `${m} ${path} ${JSON.stringify(r.body)}`).toBe(404);
      expect(r.body.code).toBe(code);
    }
    expect((await VisitorEntry.findByPk(eid))!.status).toBe('WAITING');
    const foreign = as({ ...cookies, sa_gate_device: w2.deviceToken }, 'GATE');
    expect((await foreign('get', '/gate/summary')).body.code).toBe('DEVICE_NOT_PAIRED');
  });
});
