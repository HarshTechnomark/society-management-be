import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { QueryTypes } from 'sequelize';
import {
  AuditLog,
  InboxItem,
  Notification,
  ParkingWaitlist,
  SlotAllotment,
  Unit,
  sequelize,
} from '../../../src/models';
import { setNow } from '../../../src/lib/clock';
import { setParkingPorts } from '../../../src/modules/parking/parking.ports';
import { acceptOffer } from '../../../src/modules/parking/parking.waitlist.service';
import type { AppError } from '../../../src/utils/errors';
import { runWaitlistOffers } from '../../../src/modules/parking/parking.waitlist.jobs';
import { seedWaitlistDemo } from '../../../src/modules/parking/parking.waitlist.seed';
import { idem } from '../../helpers/access';
import { parkingWorld, resetParking, type ParkingWorld } from '../../helpers/parking';
import { makeBuilding, makeUnit, memberOf, setupSociety } from '../../helpers/society-setup';
import {
  holderAllotment,
  setParkingSetting,
  slot,
  stubCreateHolderAllotment,
  vehicle,
} from './parking.waitlist.fixtures';

/** Part 19.4 queue routes (8.16, 8.20; BR-19-52 … 55): T19-31 (waitlist ids), T19-37 (offer), plan, permission and job. */
let w: ParkingWorld;
let foreign: { c: ParkingWorld['c']; entryId: number; unitId: number };
const BASE = '2026-11-16T04:30:00Z';

beforeAll(async () => {
  await resetParking();
  w = await parkingWorld('PREMIUM');
  // a Starter society: 402 for every waitlist route, and the owner of a foreign entry (T19-31)
  const other = await setupSociety({ plan: 'STARTER', name: 'Other CHS' });
  const b = await makeBuilding(other.c, { code: 'Z' });
  const u = await makeUnit(other.c, b.id, '901', 9);
  const e = await ParkingWaitlist.create({
    societyId: other.society.id!,
    unitId: u.id,
    vehicleClass: 'FOUR_WHEELER',
    priorityGroup: 'NO_SLOT',
    queuedAt: new Date(BASE),
    createdBy: null,
    updatedBy: null,
  });
  foreign = { c: other.c, entryId: e.id, unitId: u.id };
}, 240_000);
afterEach(() => {
  vi.restoreAllMocks();
  setNow(BASE);
  setParkingPorts();
});

const admin = (m: 'get' | 'post', path: string, body?: unknown) =>
  w.c(m, path, body, m === 'post' ? { headers: idem() } : {});
const owner = (i: number) => (m: 'get' | 'post', path: string, body?: unknown) =>
  w.owners[i]!.c(m, path, body, m === 'post' ? { headers: idem() } : {});
const codeOf = (r: { status: number; body: { code?: string } }) => [r.status, r.body.code];
const entry = (id: number) => ParkingWaitlist.findByPk(id).then(e => e!);
async function clearQueue() {
  await ParkingWaitlist.destroy({ where: { societyId: w.sid } });
}

describe('8.20 / 8.16 join (BR-19-52)', () => {
  it('needs an active vehicle, one open entry per flat and class, an eligible flat of the caller', async () => {
    await clearQueue();
    const unitId = w.units[0]!.id;
    const noCar = await owner(0)('post', '/me/parking/waitlist', { unitId, vehicleClass: 'FOUR_WHEELER' });
    expect(codeOf(noCar)).toEqual([422, 'WAITLIST_NOT_ELIGIBLE']);
    expect(noCar.body.errors[0].reason).toBe('NO_VEHICLE');

    await vehicle(w.sid, unitId);
    const ok = await owner(0)('post', '/me/parking/waitlist', {
      unitId,
      vehicleClass: 'FOUR_WHEELER',
      wantsEv: true,
      preferenceNote: 'Near lift',
    });
    expect(ok.status).toBe(201);
    expect(ok.body.data).toMatchObject({
      unitLabel: w.units[0]!.label,
      vehicleClass: 'FOUR_WHEELER',
      wantsEv: true,
      preferCovered: false,
      priorityGroup: 'NO_SLOT',
      status: 'WAITING',
      queuePosition: 1,
      offeredSlot: null,
      drawRef: null,
      version: 1,
    });
    expect(
      await AuditLog.count({
        where: { entityId: String(ok.body.data.id), action: 'parking.waitlist.joined' },
      }),
    ).toBe(1);

    const again = await owner(0)('post', '/me/parking/waitlist', { unitId, vehicleClass: 'FOUR_WHEELER' });
    expect(codeOf(again)).toEqual([409, 'WAITLIST_ALREADY_JOINED']);
    // another flat's unit from the resident app; a PARKING_ONLY unit from the admin app
    const notMine = await owner(0)('post', '/me/parking/waitlist', {
      unitId: w.units[1]!.id,
      vehicleClass: 'FOUR_WHEELER',
    });
    expect(codeOf(notMine)).toEqual([404, 'UNIT_NOT_FOUND']);
    const parkingOnly = await admin('post', '/parking/waitlist', {
      unitId: w.parkingUnit.id,
      vehicleClass: 'FOUR_WHEELER',
    });
    expect(codeOf(parkingOnly)).toEqual([422, 'UNIT_NOT_ELIGIBLE']);
    // strict body, T19-31 foreign unit
    expect(
      codeOf(await owner(0)('post', '/me/parking/waitlist', { unitId, vehicleClass: 'FOUR_WHEELER', x: 1 })),
    ).toEqual([400, 'VALIDATION_FAILED']);
    expect(
      codeOf(
        await admin('post', '/parking/waitlist', { unitId: foreign.unitId, vehicleClass: 'FOUR_WHEELER' }),
      ),
    ).toEqual([404, 'UNIT_NOT_FOUND']);
  });

  it('ALREADY_HAS_SLOT, dues block, ADDITIONAL group, and a back-dated paper-list entry goes first', async () => {
    await clearQueue();
    const [u1, u2, u3] = w.units.map(u => u.id) as [number, number, number];
    for (const u of [u1, u2, u3]) await vehicle(w.sid, u, 'TWO_WHEELER');
    const s = await slot(w.sid, 'S-HOLD', { vehicleClass: 'TWO_WHEELER' });
    await holderAllotment(w.sid, s.id, u2);

    await setParkingSetting(w.sid, 'parking.waitlistOnlyWithoutSlot', true);
    const has = await admin('post', '/parking/waitlist', { unitId: u2, vehicleClass: 'TWO_WHEELER' });
    expect(codeOf(has)).toEqual([422, 'WAITLIST_NOT_ELIGIBLE']);
    expect(has.body.errors[0].reason).toBe('ALREADY_HAS_SLOT');
    await setParkingSetting(w.sid, 'parking.waitlistOnlyWithoutSlot', false);

    await setParkingSetting(w.sid, 'parking.waitlistBlockOnDues', true);
    await setParkingSetting(w.sid, 'parking.waitlistDuesLimitPaise', 10000);
    setParkingPorts({ money: { ledgerBalance: async () => 10001 } });
    const dues = await admin('post', '/parking/waitlist', { unitId: u1, vehicleClass: 'TWO_WHEELER' });
    expect(codeOf(dues)).toEqual([422, 'WAITLIST_DUES_OUTSTANDING']);
    setParkingPorts({ money: { ledgerBalance: async () => 10000 } });
    const first = await admin('post', '/parking/waitlist', { unitId: u1, vehicleClass: 'TWO_WHEELER' });
    expect(first.status).toBe(201);
    await setParkingSetting(w.sid, 'parking.waitlistBlockOnDues', false);

    const extra = await admin('post', '/parking/waitlist', { unitId: u2, vehicleClass: 'TWO_WHEELER' });
    expect(extra.body.data.priorityGroup).toBe('ADDITIONAL');
    const paper = await admin('post', '/parking/waitlist', {
      unitId: u3,
      vehicleClass: 'TWO_WHEELER',
      queuedAt: '2025-01-10T09:00:00.000Z',
    });
    expect(paper.status).toBe(201);
    expect(paper.body.data.queuePosition).toBe(1);
    const future = await admin('post', '/parking/waitlist', {
      unitId: u3,
      vehicleClass: 'FOUR_WHEELER',
      queuedAt: '2027-01-10T09:00:00.000Z',
    });
    expect(codeOf(future)).toEqual([400, 'VALIDATION_FAILED']);

    // 8.16 list: BR-19-53 order (NO_SLOT by queuedAt, then ADDITIONAL), filters, pagination
    const list = await admin('get', '/parking/waitlist?vehicleClass=TWO_WHEELER');
    expect(list.status).toBe(200);
    expect(list.body.data.map((x: { id: number }) => x.id)).toEqual([
      paper.body.data.id,
      first.body.data.id,
      extra.body.data.id,
    ]);
    expect(list.body.data.map((x: { queuePosition: number }) => x.queuePosition)).toEqual([1, 2, 3]);
    expect(list.body.pagination).toMatchObject({ page: 1, limit: 20, total: 3 });
    const one = await admin(
      'get',
      `/parking/waitlist?unitId=${u2}&status=WAITING,OFFERED&sortBy=queuedAt&limit=1`,
    );
    expect(one.body.data).toHaveLength(1);
    expect(codeOf(await admin('get', '/parking/waitlist?status=NOPE'))).toEqual([400, 'VALIDATION_FAILED']);
  });
});

describe('8.16 FIFO offer (BR-19-54)', () => {
  it('head of queue, override, class, EV preference, free slot and slot on offer', async () => {
    await clearQueue();
    const [u1, u2] = w.units.map(u => u.id) as [number, number];
    await vehicle(w.sid, u1);
    await vehicle(w.sid, u2);
    const a = (
      await admin('post', '/parking/waitlist', { unitId: u1, vehicleClass: 'FOUR_WHEELER', wantsEv: true })
    ).body.data;
    const b = (await admin('post', '/parking/waitlist', { unitId: u2, vehicleClass: 'FOUR_WHEELER' })).body
      .data;
    const plain = await slot(w.sid, 'F-001');
    const ev = await slot(w.sid, 'F-EV1', { ev: true });
    const two = await slot(w.sid, 'F-2W', { vehicleClass: 'TWO_WHEELER' });
    const guest = await slot(w.sid, 'F-G1', { slotUsage: 'GUEST' });
    const taken = await slot(w.sid, 'F-TAKEN');
    await holderAllotment(w.sid, taken.id, w.parkingUnit.id);

    const offer = (id: number, body: Record<string, unknown>) =>
      admin('post', `/parking/waitlist/${id}/offer`, body);
    expect(codeOf(await offer(b.id, { version: 1, slotId: plain.id }))).toEqual([409, 'NOT_HEAD_OF_QUEUE']);
    expect(codeOf(await offer(a.id, { version: 1, slotId: two.id }))).toEqual([422, 'SLOT_CLASS_MISMATCH']);
    expect(codeOf(await offer(a.id, { version: 1, slotId: guest.id }))).toEqual([422, 'SLOT_NOT_ALLOTTABLE']);
    const clash = await offer(a.id, { version: 1, slotId: taken.id });
    expect(codeOf(clash)).toEqual([409, 'SLOT_ALREADY_ALLOTTED']);
    expect(clash.body.errors[0].unitLabel).toBe(w.parkingUnit.label);
    expect(codeOf(await offer(a.id, { version: 1, slotId: plain.id }))).toEqual([
      422,
      'EV_PREFERENCE_MISMATCH',
    ]);
    expect(codeOf(await offer(a.id, { version: 9, slotId: ev.id }))).toEqual([409, 'STALE_VERSION']);
    expect(codeOf(await offer(a.id, { version: 1, slotId: 999999 }))).toEqual([404, 'SLOT_NOT_FOUND']);

    const made = await offer(a.id, { version: 1, slotId: plain.id, ignorePreference: true });
    expect(made.status).toBe(200);
    expect(made.body.data).toMatchObject({
      status: 'OFFERED',
      offeredSlot: { id: plain.id, slotCode: 'F-001' },
      offerExpiresAt: '2026-11-23T04:30:00.000Z', // now + parking.offerAcceptDays (7)
      queuePosition: null,
      version: 2,
    });
    expect(
      await Notification.count({ where: { societyId: w.sid, templateKey: 'parking.waitlist_offer' } }),
    ).toBeGreaterThan(0);
    expect(codeOf(await offer(a.id, { version: 2, slotId: ev.id }))).toEqual([409, 'INVALID_STATE']);
    // b is now the head; the slot offered to a is on offer
    expect(codeOf(await offer(b.id, { version: 1, slotId: plain.id }))).toEqual([409, 'SLOT_ON_OFFER']);
    // out of turn with a reason (audited)
    await vehicle(w.sid, w.units[2]!.id);
    const c = await admin('post', '/parking/waitlist', {
      unitId: w.units[2]!.id,
      vehicleClass: 'FOUR_WHEELER',
      queuedAt: '2026-01-01T00:00:00.000Z',
    });
    expect(c.body.data.queuePosition).toBe(1);
    expect(codeOf(await offer(b.id, { version: 1, slotId: ev.id }))).toEqual([409, 'NOT_HEAD_OF_QUEUE']);
    const out = await offer(b.id, { version: 1, slotId: ev.id, overrideReason: 'Medical need of a senior' });
    expect(out.status).toBe(200);
    const au = await AuditLog.findOne({
      where: { entityId: String(b.id), action: 'parking.waitlist.offered' },
    });
    expect(au!.reason).toBe('Medical need of a senior');
    expect(codeOf(await offer(b.id, { version: 1, slotId: ev.id, overrideReason: 'abc' }))).toEqual([
      400,
      'VALIDATION_FAILED',
    ]);
  });
});

describe('BR-19-55 accept, decline, withdraw; T19-37; waitlist-offers job', () => {
  it('accept creates a WAITLIST allotment; expired offers are 422 before the job and 409 after it', async () => {
    await clearQueue();
    const spy = stubCreateHolderAllotment();
    const [u1, u2] = w.units.map(u => u.id) as [number, number];
    await vehicle(w.sid, u1);
    await vehicle(w.sid, u2);
    const s1 = await slot(w.sid, 'A-001');
    const s2 = await slot(w.sid, 'A-002');
    const e1 = (await owner(0)('post', '/me/parking/waitlist', { unitId: u1, vehicleClass: 'FOUR_WHEELER' }))
      .body.data;
    const e2 = (await owner(1)('post', '/me/parking/waitlist', { unitId: u2, vehicleClass: 'FOUR_WHEELER' }))
      .body.data;
    expect(
      (await admin('post', `/parking/waitlist/${e1.id}/offer`, { version: 1, slotId: s1.id })).status,
    ).toBe(200);
    expect(
      (await admin('post', `/parking/waitlist/${e2.id}/offer`, { version: 1, slotId: s2.id })).status,
    ).toBe(200);

    // another flat's entry from the resident app (8.20)
    expect(codeOf(await owner(1)('post', `/me/parking/waitlist/${e1.id}/accept`, { version: 2 }))).toEqual([
      404,
      'WAITLIST_ENTRY_NOT_FOUND',
    ]);
    const acc = await owner(0)('post', `/me/parking/waitlist/${e1.id}/accept`, {
      version: 2,
      fromDate: '2026-11-10',
    });
    expect(acc.status).toBe(200);
    expect(acc.body.data).toMatchObject({ id: e1.id, status: 'ALLOTTED', version: 3 });
    expect(acc.body.data.allotment).toMatchObject({
      slot: { id: s1.id, slotCode: 'A-001' },
      unit: { id: u1 },
      tenure: 'SOCIETY_ALLOTTED',
      source: 'WAITLIST',
      fromDate: '2026-11-16', // max(today, fromDate sent)
    });
    expect(spy).toHaveBeenCalledTimes(1);
    expect((await entry(e1.id)).allotmentId).toBe(acc.body.data.allotment.id);

    // e2's offer lapses: before the job 422 OFFER_EXPIRED, after it 409 INVALID_STATE (T19-37)
    setNow('2026-11-23T05:00:00Z');
    // service calls: the HTTP sessions of the frozen clock do not survive a week
    const viaService = (version: number) =>
      acceptOffer(w.admin, e2.id, { version }, 'admin').then(
        () => [200, null],
        (err: AppError) => [err.status, err.code],
      );
    expect(await viaService(2)).toEqual([422, 'OFFER_EXPIRED']);
    const run = await runWaitlistOffers();
    expect(run.expired).toBe(1);
    expect((await entry(e2.id)).status).toBe('EXPIRED');
    expect(await runWaitlistOffers()).toEqual({ expired: 0, reminded: 0 });
    expect(
      await AuditLog.count({ where: { entityId: String(e2.id), action: 'parking.waitlist.expired' } }),
    ).toBe(1);
    expect(await viaService(3)).toEqual([409, 'INVALID_STATE']);
    // a flat may join again after a final state (new row, back of the queue)
    setNow(BASE);
    const back = await owner(1)('post', '/me/parking/waitlist', { unitId: u2, vehicleClass: 'FOUR_WHEELER' });
    expect(back.status).toBe(201);
    expect(back.body.data.id).not.toBe(e2.id);
  });

  it('offer-expiring reminder once; decline and withdraw; stale versions', async () => {
    await clearQueue();
    const [u1, u2] = w.units.map(u => u.id) as [number, number];
    await vehicle(w.sid, u1);
    await vehicle(w.sid, u2);
    const s = await slot(w.sid, 'D-001');
    const e1 = (await admin('post', '/parking/waitlist', { unitId: u1, vehicleClass: 'FOUR_WHEELER' })).body
      .data;
    const e2 = (await admin('post', '/parking/waitlist', { unitId: u2, vehicleClass: 'FOUR_WHEELER' })).body
      .data;
    // e1's flat holds A-001 since the previous test (ADDITIONAL), so its offer is out of turn
    const off = await admin('post', `/parking/waitlist/${e1.id}/offer`, {
      version: 1,
      slotId: s.id,
      overrideReason: 'Test of the reminder',
    });
    expect(off.status).toBe(200);
    const reminders = () =>
      Notification.count({ where: { societyId: w.sid, templateKey: 'parking.waitlist_offer_expiring' } });
    const before = await reminders();
    setNow('2026-11-22T05:00:00Z'); // 23.5 h before the deadline
    expect((await runWaitlistOffers()).reminded).toBe(1);
    setNow('2026-11-22T06:00:00Z');
    expect((await runWaitlistOffers()).reminded).toBe(0);
    expect(await reminders()).toBeGreaterThan(before);
    setNow(BASE);

    expect(codeOf(await owner(0)('post', `/me/parking/waitlist/${e1.id}/decline`, { version: 1 }))).toEqual([
      409,
      'STALE_VERSION',
    ]);
    const dec = await owner(0)('post', `/me/parking/waitlist/${e1.id}/decline`, { version: 2 });
    expect(dec.body.data.status).toBe('DECLINED');
    expect((await entry(e1.id)).offerSource).toBe('FIFO'); // FIFO: nobody else is offered automatically
    expect((await entry(e2.id)).status).toBe('WAITING');
    expect(codeOf(await admin('post', `/parking/waitlist/${e2.id}/decline`, { version: 1 }))).toEqual([
      409,
      'INVALID_STATE',
    ]);
    const wd = await admin('post', `/parking/waitlist/${e2.id}/withdraw`, {
      version: 1,
      reason: 'Bought a flat elsewhere',
    });
    expect(wd.body.data.status).toBe('WITHDRAWN');
    expect((await entry(e2.id)).closedReason).toBe('Bought a flat elsewhere');
    expect(
      await AuditLog.count({ where: { entityId: String(e2.id), action: 'parking.waitlist.withdrawn' } }),
    ).toBe(1);
  });
});

describe('T19-31 isolation, permission, plan', () => {
  it("another society's entry is 404 WAITLIST_ENTRY_NOT_FOUND on every id route", async () => {
    const id = foreign.entryId;
    for (const [p, b] of [
      ['offer', { version: 1, slotId: 1 }],
      ['accept', { version: 1 }],
      ['decline', { version: 1 }],
      ['withdraw', { version: 1 }],
    ] as const) {
      expect(codeOf(await admin('post', `/parking/waitlist/${id}/${p}`, b)), p).toEqual([
        404,
        'WAITLIST_ENTRY_NOT_FOUND',
      ]);
      if (p !== 'offer')
        expect(codeOf(await owner(0)('post', `/me/parking/waitlist/${id}/${p}`, { version: 1 })), p).toEqual([
          404,
          'WAITLIST_ENTRY_NOT_FOUND',
        ]);
    }
    expect(codeOf(await admin('post', '/parking/waitlist/abc/offer', { version: 1, slotId: 1 }))).toEqual([
      400,
      'VALIDATION_FAILED',
    ]);
  });

  it('403 without parking.slots.edit; 402 on Starter; demo seed is idempotent', async () => {
    const acc = await memberOf(w.society, 'accountant');
    const r = await acc.c(
      'post',
      '/parking/waitlist',
      { unitId: w.units[0]!.id, vehicleClass: 'FOUR_WHEELER' },
      { headers: idem() },
    );
    expect(codeOf(r)).toEqual([403, 'PERMISSION_DENIED']);
    expect(codeOf(await foreign.c('get', '/parking/waitlist'))).toEqual([402, 'FEATURE_NOT_IN_PLAN']);
    expect(
      codeOf(
        await foreign.c(
          'post',
          `/parking/waitlist/${foreign.entryId}/withdraw`,
          { version: 1 },
          { headers: idem() },
        ),
      ),
    ).toEqual([402, 'FEATURE_NOT_IN_PLAN']);
    // no sky-heights society in the test database: the seeder reports it and writes nothing
    expect(await seedWaitlistDemo()).toEqual({ created: [], skipped: ['sky-heights missing'] });
    expect(await Unit.count({ where: { societyId: w.sid } })).toBeGreaterThan(0);
  });
});

describe('gap tests: offer reminder sent marker; a real accept (no stub)', () => {
  it('9.1 a missed hourly run still sends the 24-hour reminder; a retried run does not send it twice', async () => {
    await clearQueue();
    const u1 = w.units[0]!.id;
    await vehicle(w.sid, u1);
    const s = await slot(w.sid, 'M-001');
    const e = (await admin('post', '/parking/waitlist', { unitId: u1, vehicleClass: 'FOUR_WHEELER' })).body
      .data;
    const off = await admin('post', `/parking/waitlist/${e.id}/offer`, { version: 1, slotId: s.id });
    expect(off.status, JSON.stringify(off.body)).toBe(200);
    expect(off.body.data.offerExpiresAt).toBe('2026-11-23T04:30:00.000Z');
    const stored = `parking.waitlist_offer_expiring|parking-offer-expiring:${e.id}:2026-11-23T04:30:00.000Z`;
    const rows = () => Notification.count({ where: { societyId: w.sid, dedupeKey: stored } });
    setNow('2026-11-21T04:00:00Z'); // 48.5 h before: too early
    expect((await runWaitlistOffers()).reminded).toBe(0);
    setNow('2026-11-22T20:00:00Z'); // 8.5 h before: every run in the 24-hour hour was missed
    expect((await runWaitlistOffers()).reminded).toBe(1);
    const n = await rows();
    expect(n).toBeGreaterThan(0);
    expect((await runWaitlistOffers()).reminded).toBe(0); // retried run
    setNow('2026-11-22T21:00:00Z');
    expect((await runWaitlistOffers()).reminded).toBe(0); // next hourly run
    expect(await rows()).toBe(n);
  });

  it('BR-19-55 / T19-40 a real accept re-checks conflicts, applies the default charges, tells the flat and shows in /me/parking', async () => {
    await clearQueue();
    const u3 = w.units[2]!.id;
    await vehicle(w.sid, u3);
    await setParkingSetting(w.sid, 'parking.defaultChargeMode', 'MONTHLY_ADHOC');
    await setParkingSetting(w.sid, 'parking.defaultMonthlyChargeFourWheelerPaise', 40_000);
    const s = await slot(w.sid, 'R-001');
    const e = (await admin('post', '/parking/waitlist', { unitId: u3, vehicleClass: 'FOUR_WHEELER' })).body
      .data;
    expect(
      (await admin('post', `/parking/waitlist/${e.id}/offer`, { version: 1, slotId: s.id })).status,
    ).toBe(200);
    // a row written around the service takes the slot: the accept re-checks BR-19-12 and changes nothing
    const rogue = await holderAllotment(w.sid, s.id, w.units[0]!.id, '2026-11-01');
    const clash = await owner(2)('post', `/me/parking/waitlist/${e.id}/accept`, { version: 2 });
    expect(codeOf(clash)).toEqual([409, 'SLOT_ALREADY_ALLOTTED']);
    expect((await entry(e.id)).status).toBe('OFFERED');
    await rogue.update({ status: 'CANCELLED', endReason: 'CANCELLED' } as never);

    const acc = await owner(2)('post', `/me/parking/waitlist/${e.id}/accept`, { version: 2 });
    expect(acc.status, JSON.stringify(acc.body)).toBe(200);
    expect(acc.body.data).toMatchObject({ status: 'ALLOTTED' });
    const al = acc.body.data.allotment;
    expect(al).toMatchObject({
      slot: { id: s.id, slotCode: 'R-001' },
      unit: { id: u3 },
      tenure: 'SOCIETY_ALLOTTED',
      source: 'WAITLIST',
      status: 'ACTIVE',
      fromDate: '2026-11-16',
      chargeMode: 'MONTHLY_ADHOC',
      monthlyChargePaise: 40_000,
      lastBilledMonth: '2026-11',
    });
    const row = (await SlotAllotment.findByPk(al.id))!;
    expect(row.source).toBe('WAITLIST');
    const invoices = await sequelize.query<{ id: number }>(
      `SELECT id FROM invoices WHERE societyId = ? AND refType = 'slot_allotment' AND refId = ?`,
      { replacements: [w.sid, al.id], type: QueryTypes.SELECT },
    );
    expect(invoices).toHaveLength(1);
    const told =
      (await InboxItem.count({
        where: { societyId: w.sid, templateKey: 'parking.allotment_created', sourceId: al.id },
      })) +
      (await Notification.count({
        where: { societyId: w.sid, templateKey: 'parking.allotment_created', sourceId: al.id },
      }));
    expect(told).toBeGreaterThan(0);
    const me = await owner(2)('get', '/me/parking');
    expect(me.status).toBe(200);
    const flat = me.body.data.units.find((x: { unitId: number }) => x.unitId === u3);
    expect(flat.slots).toContainEqual(expect.objectContaining({ allotmentId: al.id, slotCode: 'R-001' }));
    await setParkingSetting(w.sid, 'parking.defaultChargeMode', 'BILLING_RULE');
  });
});
