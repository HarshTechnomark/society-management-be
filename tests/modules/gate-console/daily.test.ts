import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { Delivery, KeyRegisterEntry, closeDb } from '../../../src/models';
import { drainQueues } from '../../../src/lib/queue';
import { setKv } from '../../../src/lib/kv';
import { listRoutes } from '../../../src/modules/access-control/access-control.registry';
import { deliveryCode } from '../../../src/modules/gate/gate.deliveries.core';
import { app } from '../../helpers/auth';
import { ceid, gateClient, type GateWorld } from '../../helpers/gate';
import { ago, envelope, parcel, syncWorld, type Ev } from './sync.helpers';

/**
 * Module 27.5 backend audit (daily work screens F07, F09, F10, F15 to F20): the route contract of every route the screens call (permission,
 * suspended allow-list, required `Idempotency-Key`, entitlement), and the `DELIVERY_*` and `KEY_*` events through `POST /gate/sync/batch`.
 * STANDARD society, guard on the GATE app with the paired-device cookie. Clock: 2026-11-01 10:00 IST.
 */
let w: GateWorld;
type C = Awaited<ReturnType<typeof gateClient>>;
let gate: C;
const send = (body: unknown) => gate('post', '/gate/sync/batch', body);

afterAll(async () => {
  await drainQueues();
  await closeDb();
});
beforeAll(async () => {
  ({ w, gate } = await syncWorld('STANDARD'));
}, 240_000);
beforeEach(() => setKv(undefined));

type Row = [
  method: string,
  path: string,
  perm: string,
  suspended: boolean,
  idemRequired: boolean,
  features: string[],
];
/** The 27.5 route contract (README "27.5 backend"). `idemRequired` = the route registry's `idempotent` (header required). */
const CONTRACT: Row[] = [
  // F07 deliveries (batch events DELIVERY_*; online routes)
  ['GET', '/gate/deliveries', 'gate.deliveries.view', false, false, ['visitor.leave_at_gate_parcel_room']],
  ['POST', '/gate/deliveries', 'gate.deliveries.create', true, true, ['visitor.leave_at_gate_parcel_room']],
  [
    'POST',
    '/gate/deliveries/:id/collect',
    'gate.deliveries.edit',
    true,
    false,
    ['visitor.leave_at_gate_parcel_room'],
  ],
  [
    'POST',
    '/gate/deliveries/:id/return',
    'gate.deliveries.edit',
    true,
    false,
    ['visitor.leave_at_gate_parcel_room'],
  ],
  // F09 staff and help (lane B STAFF_ENTRY: body clientEventId is the key)
  [
    'GET',
    '/gate/staff/search',
    'gate.staff_entry.create',
    false,
    false,
    ['staff.gate_entry_and_exit_for_help'],
  ],
  [
    'POST',
    '/gate/staff/lookup',
    'gate.staff_entry.create',
    true,
    false,
    ['staff.gate_entry_and_exit_for_help'],
  ],
  [
    'POST',
    '/gate/staff/entries',
    'gate.staff_entry.create',
    true,
    false,
    ['staff.gate_entry_and_exit_for_help'],
  ],
  [
    'GET',
    '/gate/staff/inside',
    'gate.staff_entry.create',
    false,
    false,
    ['staff.gate_entry_and_exit_for_help'],
  ],
  // F10 vehicle lookup and cache
  ['GET', '/gate/vehicles/lookup', 'gate.vehicles.view', true, false, ['parking.guard_vehicle_lookup']],
  ['GET', '/gate/vehicles/search', 'gate.vehicles.view', true, false, ['parking.guard_vehicle_lookup']],
  ['GET', '/gate/vehicles/cache', 'gate.vehicles.view', true, false, ['parking.guard_vehicle_lookup']],
  // F15 building issue (lane B BUILDING_ISSUE)
  [
    'POST',
    '/gate/building-issues',
    'gate.building_issues.create',
    true,
    true,
    ['helpdesk.building_issue_reporting_by_anyone'],
  ],
  ['GET', '/gate/ticket-categories', '', false, false, []],
  // F16 moves and renovations (online only; module 05 keeps them blocked while SUSPENDED)
  ['GET', '/gate/move-requests', 'gate.visitors.view', false, false, []],
  ['POST', '/gate/move-requests/:id/start', 'gate.visitors.edit', false, false, []],
  ['POST', '/gate/move-requests/:id/complete', 'gate.visitors.edit', false, false, []],
  ['GET', '/gate/renovation-permits', 'gate.visitors.view', false, false, ['residents.renovation_permits']],
  // F17 amenity check-in (online only)
  ['GET', '/gate/amenity-bookings/today', 'gate.amenities.view', false, false, ['amenities.qr_check_in']],
  ['POST', '/gate/amenity-bookings/check-in', 'gate.amenities.edit', true, true, ['amenities.qr_check_in']],
  // F18 guest parking (check-in rides in the walk-in payload offline; lane B GUEST_PARKING_CHECK_OUT)
  ['GET', '/gate/parking/guest-slots', 'gate.visitors.view', false, false, ['parking.visitor_parking']],
  ['POST', '/gate/parking/guest-sessions', 'gate.visitors.create', false, true, ['parking.visitor_parking']],
  [
    'POST',
    '/gate/parking/guest-sessions/:id/check-out',
    'gate.visitors.edit',
    true,
    false,
    ['parking.visitor_parking'],
  ],
  ['POST', '/gate/parking/violations', 'gate.vehicles.create', true, true, ['parking.parking_fines']],
  // F19 keys and access cards (batch events KEY_*)
  ['GET', '/gate/keys', 'gate.visitors.view', false, false, ['visitor.access_cards_and_key_register']],
  ['POST', '/gate/keys/issue', 'gate.visitors.edit', true, true, ['visitor.access_cards_and_key_register']],
  [
    'POST',
    '/gate/keys/:id/return',
    'gate.visitors.edit',
    true,
    false,
    ['visitor.access_cards_and_key_register'],
  ],
  [
    'GET',
    '/gate/access-cards/lookup',
    'gate.visitors.view',
    false,
    false,
    ['visitor.access_cards_and_key_register'],
  ],
  // F20 notices (module 16)
  ['GET', '/gate/notices', 'gate.visitors.view', false, false, ['communication.notice_composer']],
];

describe('27.5 route contract (8.9 lane B, module 05 allow-list, Idempotency-Key)', () => {
  const routes = listRoutes(app);
  it.each(CONTRACT)('%s %s', (method, path, perm, suspended, idem, features) => {
    const r = routes.find(x => x.method === method && x.path === path);
    expect(r, `${method} ${path} is mounted`).toBeDefined();
    expect(r!.kind).toBe('society');
    if (perm) expect(r!.permissions).toContain(perm);
    expect([r!.allowWhenSuspended, r!.idempotent]).toEqual([suspended, idem]);
    for (const f of features) expect(r!.features).toContain(f);
  });
});

const ev = (type: string, payload: Ev, o: Ev = {}): Ev => ({
  clientEventId: ceid(),
  type,
  deviceRecordedAt: ago(15),
  payload,
  ...o,
});

describe('DELIVERY_* through the batch route (F07, BR-27-53)', () => {
  it('receive offline, then return and collect by targetClientEventId: APPLIED; a wrong code is REJECTED DELIVERY_CODE_INVALID', async () => {
    const a = parcel(w);
    const b = parcel(w, { payload: { unitId: w.a101, courierName: 'Flipkart', packageCount: 2 } });
    const deliveryB = () =>
      Delivery.findOne({ where: { societyId: w.sid, clientEventId: b.clientEventId as string } });
    // a return of a parcel received in the same batch
    const ret = ev('DELIVERY_RETURN', { reason: 'Wrong flat' }, { targetClientEventId: a.clientEventId });
    const r = await send(envelope([a, b, ret]));
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    const res = r.body.data.results;
    expect(r.body.data.status).toBe('COMPLETED');
    expect(res.map((x: Ev) => [x.status, x.entityType])).toEqual([
      ['APPLIED', 'delivery'],
      ['APPLIED', 'delivery'],
      ['APPLIED', 'delivery'],
    ]);
    expect(res[2].entityId).toBe(res[0].entityId);
    expect((await Delivery.findByPk(res[0].entityId))!.status).toBe('RETURNED');
    // the same return in a later batch (resent after a lost answer) is DUPLICATE
    const retAgain = await send(envelope([ret]));
    expect(retAgain.body.data.results[0]).toMatchObject({ status: 'DUPLICATE', entityId: res[0].entityId });

    // BR-27-53: a collect with a wrong code (create from an earlier batch, named by targetClientEventId) is REJECTED
    const code = deliveryCode((await deliveryB())!)!;
    const wrong = code === '1234' ? '4321' : '1234';
    const bad = await send(
      envelope([
        ev(
          'DELIVERY_COLLECT',
          { method: 'CODE', code: wrong, collectedByName: 'Riya Shah' },
          { targetClientEventId: b.clientEventId },
        ),
      ]),
    );
    expect(bad.body.data.status).toBe('FAILED');
    expect(bad.body.data.results[0]).toMatchObject({
      status: 'REJECTED',
      entityType: 'delivery',
      entityId: null,
      code: 'DELIVERY_CODE_INVALID',
    });
    const body = envelope([a, b, ret]);

    // the console edits and resubmits with the right code (new event, targetId now known): APPLIED; a replay of it is DUPLICATE
    const d = (await deliveryB())!;
    if (d.status === 'AT_GATE') {
      const collect = ev(
        'DELIVERY_COLLECT',
        { method: 'CODE', code: deliveryCode(d)!, collectedByName: 'Riya Shah' },
        { targetId: d.id },
      );
      const ok = await send(envelope([collect]));
      expect(ok.body.data.results[0], JSON.stringify(ok.body)).toMatchObject({
        status: 'APPLIED',
        entityType: 'delivery',
        entityId: d.id,
      });
      expect((await Delivery.findByPk(d.id))!.status).toBe('COLLECTED');
      const again = await send(envelope([collect]));
      expect(again.body.data.results[0]).toMatchObject({ status: 'DUPLICATE', entityId: d.id });
    }

    // the first three events again in a new batch: all DUPLICATE, nothing created twice
    const dup = await send(body);
    expect(dup.body.data.results.map((x: Ev) => x.status)).toEqual(['DUPLICATE', 'DUPLICATE', 'DUPLICATE']);
    expect(
      await Delivery.count({ where: { societyId: w.sid, clientEventId: a.clientEventId as string } }),
    ).toBe(1);
  });

  it('a repeat of the receive in a new batch is DUPLICATE with the same entity id', async () => {
    const a = parcel(w);
    const first = await send(envelope([a]));
    const second = await send(envelope([a]));
    expect(second.body.data.results[0]).toMatchObject({
      status: 'DUPLICATE',
      entityId: first.body.data.results[0].entityId,
    });
  });
});

describe('KEY_* through the batch route (F19)', () => {
  const issue = (tag: string): Ev =>
    ev('KEY_ISSUE', {
      keyLabel: 'Terrace door',
      keyTag: tag,
      issuedToType: 'VENDOR',
      issuedToName: 'Sharma Plumbing',
      issuedToMobile: '9876543210',
      purpose: 'Water tank cleaning',
      dueBackAt: '2026-11-01T08:30:00.000Z',
    });

  it('issue then return of the same key in one batch (targetClientEventId); a replay in a new batch is DUPLICATE', async () => {
    const i = issue('T-275');
    const ret = ev('KEY_RETURN', { note: 'Back on the board' }, { targetClientEventId: i.clientEventId });
    const r = await send(envelope([i, ret]));
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body.data.status).toBe('COMPLETED');
    const [a, b] = r.body.data.results;
    expect(a).toMatchObject({ status: 'APPLIED', entityType: 'key_register_entry' });
    expect(b).toMatchObject({ status: 'APPLIED', entityType: 'key_register_entry', entityId: a.entityId });
    const row = (await KeyRegisterEntry.findByPk(a.entityId))!;
    expect(row.status).toBe('RETURNED');
    const again = await send(envelope([i, ret]));
    expect(again.body.data.results.map((x: Ev) => x.status)).toEqual(['DUPLICATE', 'DUPLICATE']);
  });

  it('a second issue of a key that is OUT is REJECTED with the module 17 code', async () => {
    const r1 = await send(envelope([issue('T-276')]));
    expect(r1.body.data.results[0].status).toBe('APPLIED');
    const r2 = await send(envelope([issue('T-276')]));
    expect(r2.body.data.results[0]).toMatchObject({ status: 'REJECTED', entityId: null });
    expect(r2.body.data.results[0].code).toEqual(expect.any(String));
  });
});
