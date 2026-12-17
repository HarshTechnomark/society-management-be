import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  AuditLog,
  Invoice,
  ParkingSlot,
  Society,
  SlotAllotment,
  closeDb,
  sequelize,
} from '../../../src/models';
import { advance, setNow } from '../../../src/lib/clock';
import { resetRateLimits } from '../../../src/middlewares/rateLimit.middleware';
import { flushAcl } from '../../../src/modules/access-control/access-control.cache';
import { exitEntry } from '../../../src/modules/gate/gate.visitors.core';
import { gateTx } from '../../../src/modules/gate/gate.shared';
import { parkingPortCalls, realMoney, setParkingPorts } from '../../../src/modules/parking/parking.ports';
import { guestParking } from '../../../src/modules/parking/parking.public';
import { runGuestOverstay } from '../../../src/modules/parking/parking.guest.jobs';
import { guestSlotsBoard, listGuestSessions } from '../../../src/modules/parking/parking.guest.service';
import { settings } from '../../../src/modules/society-setup/society-setup.public';
import { systemCtx } from '../../../src/types/context';
import { idem, lifecycleColumns } from '../../helpers/access';
import { events } from '../../helpers/auth';
import { notifiedUsers } from '../../helpers/gate';
import { featureOff } from '../../helpers/society-setup';
import { resetParking } from '../../helpers/parking';
import { part3World, type Part3World } from './parking.violations.world';

afterAll(closeDb);

const T0 = '2026-11-16T04:30:00Z'; // 10:00 IST
const setSetting = (sid: number, key: string, value: unknown) =>
  sequelize.transaction(t => settings.set(systemCtx('t'), sid, key as never, value as never, t));
/** Moves a guest window (instants) without moving the frozen clock. */
const window = (id: number, startsAt: string, endsAt: string) =>
  SlotAllotment.update(
    { guestStartsAt: new Date(startsAt), guestEndsAt: new Date(endsAt) },
    { where: { id } },
  );
const clearGuests = () => sequelize.query("DELETE FROM slot_allotments WHERE tenure = 'GUEST'");

let w: Part3World;
let other: Part3World;
beforeAll(async () => {
  await resetParking();
  w = await part3World('PREMIUM');
  other = await part3World('PREMIUM');
}, 240_000);
beforeEach(async () => {
  setNow(T0);
  await clearGuests();
  parkingPortCalls.length = 0;
  events.length = 0;
  await resetRateLimits();
});

const checkIn = (body: Record<string, unknown>) =>
  w.guard('post', '/gate/parking/guest-sessions', body, { headers: idem() });
const guestBody = async (o: Record<string, unknown> = {}) => ({
  visitorEntryId: await w.walkIn({ vehicleNumber: 'GJ01CD5678' }),
  hostUnitId: w.units[0]!.id,
  regNo: 'GJ 01 CD 5678',
  guestName: 'Kunal Mehta',
  ...o,
});

describe('8.25 gate check-in (BR-19-31, BR-19-32)', () => {
  it('first free guest slot by code; host told; gate room event; one open slot per visitor entry; gate board', async () => {
    const body = await guestBody();
    const r = await checkIn(body);
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    expect(r.body.data).toMatchObject({
      slotCode: 'G-01',
      guestName: 'Kunal Mehta',
      guestRegNo: 'GJ01CD5678',
      hostUnitLabel: w.units[0]!.label,
      status: 'ACTIVE',
      guestStartsAt: '2026-11-16T04:30:00.000Z',
      guestEndsAt: '2026-11-16T08:30:00.000Z',
      guestCheckedInAt: '2026-11-16T04:30:00.000Z',
      oneTimeChargePaise: 0,
      version: 1,
    });
    const row = (await SlotAllotment.findByPk(r.body.data.id))!;
    expect(row).toMatchObject({
      tenure: 'GUEST',
      source: 'GATE',
      fromDate: '2026-11-16',
      toDate: '2026-11-16',
    });
    expect(events).toContainEqual({
      room: `society:${w.sid}:gate`,
      event: 'parking.guest.updated',
      payload: { allotmentId: row.id, slotCode: 'G-01', status: 'ACTIVE' },
    });
    expect(
      await AuditLog.count({ where: { action: 'parking.guest.checked_in', entityId: String(row.id) } }),
    ).toBe(1);
    const again = await checkIn(body);
    expect([again.status, again.body.code]).toEqual([409, 'GUEST_ALREADY_PARKED']);
    const board = await w.guard('get', '/gate/parking/guest-slots');
    expect(board.status, JSON.stringify(board.body)).toBe(200);
    expect(board.body.data.free.map((s: { slotCode: string }) => s.slotCode)).toEqual(['G-02', 'G-03']);
    expect(board.body.data.active).toEqual([
      {
        id: row.id,
        slotCode: 'G-01',
        guestName: 'Kunal Mehta',
        guestRegNo: 'GJ01CD5678',
        hostUnitLabel: w.units[0]!.label,
        guestEndsAt: '2026-11-16T08:30:00.000Z',
        overstay: false,
      },
    ]);
    expect(JSON.stringify(board.body.data)).not.toMatch(/mobile|phone/i);
    const bikes = await w.guard('get', '/gate/parking/guest-slots', undefined, {
      query: { vehicleClass: 'TWO_WHEELER' },
    });
    expect(bikes.body.data.free.map((s: { slotCode: string }) => s.slotCode)).toEqual(['G-03']);
  });

  it('T19-21 every guest slot busy → NO_FREE_GUEST_SLOT; slot rules; hours; entries of another society; society guest', async () => {
    expect((await checkIn(await guestBody())).body.data.slotCode).toBe('G-01');
    expect((await checkIn(await guestBody({ regNo: 'GJ01CD0002' }))).body.data.slotCode).toBe('G-02');
    const full = await checkIn(await guestBody({ regNo: 'GJ01CD0003' }));
    expect([full.status, full.body.code]).toEqual([409, 'NO_FREE_GUEST_SLOT']);
    const bike = await checkIn(
      await guestBody({ regNo: 'GJ01CD0004', vehicleClass: 'TWO_WHEELER', hostUnitId: null }),
    );
    expect(bike.status, JSON.stringify(bike.body)).toBe(201);
    expect(bike.body.data).toMatchObject({ slotCode: 'G-03', hostUnitLabel: null });
    const busy = await checkIn(await guestBody({ regNo: 'GJ01CD0005', slotId: w.slots['G-01']!.id }));
    expect([busy.status, busy.body.code]).toEqual([409, 'GUEST_SLOT_UNAVAILABLE']);
    const notGuest = await checkIn(await guestBody({ regNo: 'GJ01CD0006', slotId: w.slots['B1-001']!.id }));
    expect([notGuest.status, notGuest.body.code]).toEqual([422, 'SLOT_NOT_GUEST']);
    const foreignSlot = await checkIn(
      await guestBody({ regNo: 'GJ01CD0007', slotId: other.slots['G-01']!.id }),
    );
    expect([foreignSlot.status, foreignSlot.body.code]).toEqual([404, 'SLOT_NOT_FOUND']);
    const hours = await checkIn(await guestBody({ regNo: 'GJ01CD0008', hours: 5 }));
    expect([hours.status, hours.body.code]).toEqual([422, 'GUEST_WINDOW_INVALID']);
    const zero = await checkIn(await guestBody({ regNo: 'GJ01CD0008', hours: 0 }));
    expect([zero.status, zero.body.code]).toEqual([422, 'GUEST_WINDOW_INVALID']);
    const plate = await checkIn(await guestBody({ regNo: 'MH12AB12345' }));
    expect([plate.status, plate.body.code]).toEqual([422, 'VEHICLE_NUMBER_INVALID']);
    const theirs = await other.walkIn({ vehicleNumber: 'GJ01CD0009' });
    const foreign = await checkIn({ ...(await guestBody()), visitorEntryId: theirs, regNo: 'GJ01CD0009' });
    expect([foreign.status, foreign.body.code]).toEqual([404, 'VISITOR_ENTRY_NOT_FOUND']);
    const foreignUnit = await checkIn(
      await guestBody({ regNo: 'GJ01CD0010', hostUnitId: other.units[0]!.id }),
    );
    expect([foreignUnit.status, foreignUnit.body.code]).toEqual([404, 'UNIT_NOT_FOUND']);
    const strict = await checkIn({ ...(await guestBody()), extra: 1 });
    expect(strict.status).toBe(400);
  });
});

describe('8.25 check-out and BR-19-33 overstay fee', () => {
  it('T19-05 at the gate: 80 minutes late with 15 grace at ₹50/h → 10000 through module 11; repeat is a no-op', async () => {
    await setSetting(w.sid, 'parking.guestOverstayFeePerHourPaise', 5000);
    // the REAL module 11 port records the call and raises the invoice
    setParkingPorts({
      money: {
        createAdHoc: async (ctx, input, t) => {
          parkingPortCalls.push({ fn: 'money.createAdHoc', input, t });
          return realMoney.createAdHoc(ctx, input, t);
        },
      },
    });
    try {
      const r = await checkIn(await guestBody());
      expect(r.status, JSON.stringify(r.body)).toBe(201);
      expect(r.body.data.guestEndsAt).toBe('2026-11-16T08:30:00.000Z');
      // the spec example (18:00 to 22:00 IST, out at 23:20): the window is moved back so that "now" is 80 minutes after its end
      // (the HTTP access tokens of the test clients last 15 minutes of the frozen clock)
      await window(r.body.data.id, '2026-11-15T23:10:00Z', '2026-11-16T03:10:00Z');
      const stale = await w.guard('post', `/gate/parking/guest-sessions/${r.body.data.id}/check-out`, {
        version: 5,
      });
      expect([stale.status, stale.body.code]).toEqual([409, 'STALE_VERSION']);
      const out = await w.guard('post', `/gate/parking/guest-sessions/${r.body.data.id}/check-out`, {
        version: 1,
      });
      expect(out.status, JSON.stringify(out.body)).toBe(200);
      expect(out.body.data).toMatchObject({
        status: 'ENDED',
        guestCheckedOutAt: '2026-11-16T04:30:00.000Z',
        oneTimeChargePaise: 10000,
        version: 2,
      });
      const call = parkingPortCalls.find(c => c.fn === 'money.createAdHoc')!;
      expect(call.input).toMatchObject({
        unitId: w.units[0]!.id,
        chargeHeadKey: 'PARKING',
        amountPaise: 10000,
        refType: 'slot_allotment',
        refId: r.body.data.id,
      });
      const inv = (await Invoice.findByPk(out.body.data.oneTimeInvoiceId))!;
      expect(inv).toMatchObject({ refType: 'slot_allotment', unitId: w.units[0]!.id });
      expect(Number(inv.refId)).toBe(r.body.data.id);
      const row = (await SlotAllotment.findByPk(r.body.data.id))!;
      expect(row).toMatchObject({ endReason: 'CHECKED_OUT', toDate: '2026-11-16' });
      const again = await w.guard('post', `/gate/parking/guest-sessions/${r.body.data.id}/check-out`, {});
      expect(again.status).toBe(200);
      expect(again.body.data.version).toBe(2);
      expect(parkingPortCalls.filter(c => c.fn === 'money.createAdHoc')).toHaveLength(1);
    } finally {
      await setSetting(w.sid, 'parking.guestOverstayFeePerHourPaise', 0);
      setParkingPorts({ money: realMoney });
    }
  });

  it('module 27 lane B GUEST_PARKING_CHECK_OUT: an optional Idempotency-Key replays the first answer; another body with the key is 409', async () => {
    const r = await checkIn(await guestBody({ regNo: 'GJ01CD2750' }));
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    const path = `/gate/parking/guest-sessions/${r.body.data.id}/check-out`;
    const key = { 'Idempotency-Key': '27500000-0000-4000-8000-000000000019' };
    const out = await w.guard('post', path, { version: 1 }, { headers: key });
    expect(out.status, JSON.stringify(out.body)).toBe(200);
    expect(out.body.data).toMatchObject({ status: 'ENDED', version: 2 });
    // the console resends the same item (same key, same stale version): replay, not 409 STALE_VERSION
    const replay = await w.guard('post', path, { version: 1 }, { headers: key });
    expect([replay.status, replay.headers['idempotent-replay']]).toEqual([200, 'true']);
    expect(replay.body).toEqual(out.body);
    const reused = await w.guard('post', path, {}, { headers: key });
    expect([reused.status, reused.body.code]).toEqual([409, 'IDEMPOTENCY_KEY_REUSED']);
  });

  it('T19-38 suspended: check-out still works (fee skipped, audited); check-in is 423; admin check-out; a SCHEDULED row is INVALID_STATE', async () => {
    await setSetting(w.sid, 'parking.guestOverstayFeePerHourPaise', 5000);
    const r = await checkIn(await guestBody({ hours: 1 }));
    await window(r.body.data.id, '2026-11-16T01:30:00Z', '2026-11-16T02:30:00Z');
    await Society.update(lifecycleColumns('SUSPENDED') as never, { where: { id: w.sid } });
    await flushAcl();
    try {
      const blocked = await checkIn(await guestBody({ regNo: 'GJ01CD7777' }));
      expect([blocked.status, blocked.body.code]).toEqual([423, 'SOCIETY_SUSPENDED']);
      const out = await w.guard('post', `/gate/parking/guest-sessions/${r.body.data.id}/check-out`, {});
      expect(out.status, JSON.stringify(out.body)).toBe(200);
      expect(out.body.data).toMatchObject({ status: 'ENDED', oneTimeChargePaise: 0, oneTimeInvoiceId: null });
      const a = await AuditLog.findOne({
        where: { action: 'parking.guest.checked_out', entityId: String(r.body.data.id) },
      });
      expect((a!.after as { feeSkipped?: string }).feeSkipped).toBe('SOCIETY_SUSPENDED');
    } finally {
      await Society.update(lifecycleColumns('ACTIVE') as never, { where: { id: w.sid } });
      await flushAcl();
      await setSetting(w.sid, 'parking.guestOverstayFeePerHourPaise', 0);
    }
    setNow(T0); // the chairman's session idles after 30 minutes
    const second = await checkIn(await guestBody({ regNo: 'GJ01CD8888' }));
    const adm = await w.c('post', `/parking/guest-sessions/${second.body.data.id}/check-out`, { version: 1 });
    expect(adm.status, JSON.stringify(adm.body)).toBe(200);
    expect(adm.body.data.status).toBe('ENDED');
    const booking = await w.owners[0]!.c(
      'post',
      '/me/parking/guest-bookings',
      {
        unitId: w.units[0]!.id,
        guestName: 'Asha',
        startsAt: '2026-11-16T08:00:00Z',
        endsAt: '2026-11-16T10:00:00Z',
      },
      { headers: idem() },
    );
    const sch = await w.c('post', `/parking/guest-sessions/${booking.body.data.id}/check-out`, {});
    expect([sch.status, sch.body.code]).toEqual([409, 'INVALID_STATE']);
    const theirs = await other.guard(
      'post',
      '/gate/parking/guest-sessions',
      {
        visitorEntryId: await other.walkIn({ vehicleNumber: 'GJ01CD1212' }),
        hostUnitId: null,
        regNo: 'GJ01CD1212',
        guestName: 'Their guest',
      },
      { headers: idem() },
    );
    expect(theirs.status).toBe(201);
    for (const res of [
      await w.c('post', `/parking/guest-sessions/${theirs.body.data.id}/check-out`, {}),
      await w.guard('post', `/gate/parking/guest-sessions/${theirs.body.data.id}/check-out`, {}),
      await w.owners[0]!.c('post', `/me/parking/guest-bookings/${theirs.body.data.id}/cancel`, {
        version: 1,
      }),
    ])
      expect([res.status, res.body.code]).toEqual([404, 'ALLOTMENT_NOT_FOUND']);
  });
});

describe('module 17 port (wired by registerParking)', () => {
  it('a walk-in with guestParking checks the car in; the exit checks it out; without the pass feature nothing happens', async () => {
    const entryId = await w.walkIn({ vehicleNumber: 'MH 14 XY 9999', guestParking: {} });
    const row = await SlotAllotment.findOne({ where: { societyId: w.sid, visitorEntryId: entryId } });
    expect(row).toMatchObject({
      status: 'ACTIVE',
      guestRegNo: 'MH14XY9999',
      unitId: w.units[0]!.id,
      source: 'GATE',
    });
    advance(30 * 60_000);
    await gateTx(t => exitEntry(w.guardCtx, w.site, entryId, {}, t));
    setNow(T0); // HTTP access tokens of the test clients last 15 minutes
    await row!.reload();
    expect(row!.status).toBe('ENDED');
    expect(row!.endReason).toBe('CHECKED_OUT');
    // public API: repeat check-out returns the ended row; unknown entry → null
    const rep = await sequelize.transaction(t => guestParking.checkOut(w.guardCtx, entryId, t));
    expect(rep).toMatchObject({ id: row!.id, status: 'ENDED' });
    expect(await sequelize.transaction(t => guestParking.checkOut(w.guardCtx, 99_999_999, t))).toBeNull();
    // a parking error never fails the gate and leaves no parking row (every guest slot busy)
    await checkIn(await guestBody({ regNo: 'GJ01CD0101' }));
    await checkIn(await guestBody({ regNo: 'GJ01CD0102' }));
    const e2 = await w.walkIn({ vehicleNumber: 'MH14XY1111', guestParking: {} });
    expect(await SlotAllotment.count({ where: { visitorEntryId: e2 } })).toBe(0);
    await featureOff(other.sid, 'visitor.guest_parking_pass');
    const e3 = await other.walkIn({ vehicleNumber: 'MH14XY2222', guestParking: {} });
    expect(await SlotAllotment.count({ where: { visitorEntryId: e3 } })).toBe(0);
  });
});

describe('8.21 resident pre-booking (BR-19-34) and matching at the gate', () => {
  const book = (body: Record<string, unknown>, who = 0) =>
    w.owners[who]!.c(
      'post',
      '/me/parking/guest-bookings',
      { unitId: w.units[who]!.id, guestName: 'Meera Rao', ...body },
      { headers: idem() },
    );

  it('book, limits, windows, list, cancel; a matching check-in activates the booking', async () => {
    const a = await book({
      regNo: 'MH01AA1111',
      startsAt: '2026-11-16T04:50:00Z',
      endsAt: '2026-11-16T06:50:00Z',
    });
    expect(a.status, JSON.stringify(a.body)).toBe(201);
    expect(a.body.data).toMatchObject({
      slotCode: 'G-01',
      status: 'SCHEDULED',
      guestRegNo: 'MH01AA1111',
      version: 1,
    });
    expect((await SlotAllotment.findByPk(a.body.data.id))!.source).toBe('RESIDENT_PREBOOK');
    const b = await book({ startsAt: '2026-11-16T05:00:00Z', endsAt: '2026-11-16T06:00:00Z' });
    expect(b.body.data.slotCode).toBe('G-02');
    const limit = await book({ startsAt: '2026-11-16T12:00:00Z', endsAt: '2026-11-16T13:00:00Z' });
    expect([limit.status, limit.body.code]).toEqual([422, 'GUEST_BOOKING_LIMIT']);
    const soon = await book({ startsAt: '2026-11-16T04:40:00Z', endsAt: '2026-11-16T05:40:00Z' }, 1);
    expect([soon.status, soon.body.code]).toEqual([422, 'GUEST_WINDOW_INVALID']);
    const far = await book({ startsAt: '2026-11-25T04:40:00Z', endsAt: '2026-11-25T05:40:00Z' }, 1);
    expect([far.status, far.body.code]).toEqual([422, 'GUEST_WINDOW_INVALID']);
    const long = await book({ startsAt: '2026-11-17T04:40:00Z', endsAt: '2026-11-17T09:40:00Z' }, 1);
    expect([long.status, long.body.code]).toEqual([422, 'GUEST_WINDOW_INVALID']);
    const full = await book({ startsAt: '2026-11-16T05:30:00Z', endsAt: '2026-11-16T06:30:00Z' }, 1);
    expect([full.status, full.body.code]).toEqual([409, 'NO_FREE_GUEST_SLOT']);
    const notMine = await w.owners[1]!.c(
      'post',
      '/me/parking/guest-bookings',
      {
        unitId: w.units[0]!.id,
        guestName: 'X Y',
        startsAt: '2026-11-17T04:40:00Z',
        endsAt: '2026-11-17T05:40:00Z',
      },
      { headers: idem() },
    );
    expect([notMine.status, notMine.body.code]).toEqual([404, 'UNIT_NOT_FOUND']);
    const list = await w.owners[0]!.c('get', '/me/parking/guest-bookings');
    expect(list.status).toBe(200);
    expect(list.body.data.map((x: { id: number }) => x.id)).toEqual([a.body.data.id, b.body.data.id]);
    expect(list.body.pagination.total).toBe(2);
    expect((await w.owners[1]!.c('get', '/me/parking/guest-bookings')).body.data).toEqual([]);
    // cancel b: another flat 404, stale 409, ok, again INVALID_STATE
    const x = await w.owners[1]!.c('post', `/me/parking/guest-bookings/${b.body.data.id}/cancel`, {
      version: 1,
    });
    expect([x.status, x.body.code]).toEqual([404, 'ALLOTMENT_NOT_FOUND']);
    const st = await w.owners[0]!.c('post', `/me/parking/guest-bookings/${b.body.data.id}/cancel`, {
      version: 3,
    });
    expect([st.status, st.body.code]).toEqual([409, 'STALE_VERSION']);
    const c = await w.owners[0]!.c('post', `/me/parking/guest-bookings/${b.body.data.id}/cancel`, {
      version: 1,
    });
    expect(c.body.data.status).toBe('CANCELLED');
    const c2 = await w.owners[0]!.c('post', `/me/parking/guest-bookings/${b.body.data.id}/cancel`, {
      version: 2,
    });
    expect([c2.status, c2.body.code]).toEqual([409, 'INVALID_STATE']);
    // board shows today's booking; the guest arrives 20 minutes early: the booking is activated
    const board = await w.guard('get', '/gate/parking/guest-slots');
    expect(board.body.data.bookingsToday.map((r: { id: number }) => r.id)).toEqual([a.body.data.id]);
    const ci = await checkIn(await guestBody({ regNo: 'MH 01 AA 1111', guestName: 'Meera Rao' }));
    expect(ci.status, JSON.stringify(ci.body)).toBe(201);
    expect(ci.body.data).toMatchObject({
      id: a.body.data.id,
      status: 'ACTIVE',
      slotCode: 'G-01',
      version: 2,
    });
  });

  it('no-show job, overstay job (once, host and guards told), admin list with the overstay filter', async () => {
    setParkingPorts({ gate: { onDutyUserIds: async () => [w.guardId] } });
    try {
      const nb = await book({ startsAt: '2026-11-16T04:50:00Z', endsAt: '2026-11-16T05:50:00Z' });
      expect(nb.status).toBe(201);
      const parked = await checkIn(await guestBody({ hours: 1 }));
      setNow('2026-11-16T05:46:00Z'); // 76 minutes later: past the hour + 15 grace; booking start + 56 min
      let r = await runGuestOverstay();
      expect(r).toEqual({ alerted: 1, noShows: 0 });
      expect(await notifiedUsers('parking.guest_overstay')).toEqual(
        expect.arrayContaining([w.owners[0]!.userId, w.guardId]),
      );
      r = await runGuestOverstay();
      expect(r.alerted).toBe(0);
      // admin list (service level: the chairman's HTTP session idles after 30 minutes)
      const page = { page: 1, limit: 20 };
      const over = await listGuestSessions(w.admin, { ...page, overstay: true });
      expect(over.items.map(x => x.id)).toEqual([parked.body.data.id]);
      const notOver = await listGuestSessions(w.admin, { ...page, overstay: false, status: ['SCHEDULED'] });
      expect(notOver.items.map(x => x.id)).toEqual([nb.body.data.id]);
      setNow('2026-11-16T05:51:00Z');
      r = await runGuestOverstay();
      expect(r.noShows).toBe(1);
      expect(await SlotAllotment.findByPk(nb.body.data.id)).toMatchObject({
        status: 'CANCELLED',
        endReason: 'NO_SHOW',
      });
      const board = await guestSlotsBoard(w.guardCtx);
      expect(board.active[0]!.overstay).toBe(true);
    } finally {
      setParkingPorts({ gate: { onDutyUserIds: async () => [] } });
    }
  });

  it('plan gate: without parking.guest_parking_pre_booking the resident routes are 402', async () => {
    await featureOff(other.sid, 'parking.guest_parking_pre_booking');
    const r = await other.owners[0]!.c('get', '/me/parking/guest-bookings');
    expect([r.status, r.body.code]).toEqual([402, 'FEATURE_NOT_IN_PLAN']);
  });
});

describe('BR-19-32 check-in of a given pre-booking (allotmentId), BR-19-31 host and slot rules', () => {
  const book = (who: number, body: Record<string, unknown>) =>
    w.owners[who]!.c(
      'post',
      '/me/parking/guest-bookings',
      { unitId: w.units[who]!.id, guestName: 'Meera Rao', ...body },
      { headers: idem() },
    );
  const setSlot = (id: number, status: string) => ParkingSlot.update({ status } as never, { where: { id } });

  it('host and plate must match, ±60 minutes, slot in service and still free; the session starts now (a late guest is not overstaying)', async () => {
    const a = await book(0, {
      regNo: 'MH01AA2222',
      startsAt: '2026-11-16T05:00:00Z',
      endsAt: '2026-11-16T07:00:00Z',
    });
    const b = await book(1, { startsAt: '2026-11-16T06:00:00Z', endsAt: '2026-11-16T07:00:00Z' });
    const c = await book(2, { startsAt: '2026-11-16T05:00:00Z', endsAt: '2026-11-16T06:00:00Z' });
    for (const r of [a, b, c]) expect(r.status, JSON.stringify(r.body)).toBe(201);
    const aId = a.body.data.id as number;
    const cId = c.body.data.id as number;
    const cSlot = (await SlotAllotment.findByPk(cId))!.slotId;

    // another host flat, another plate, an unknown id → 404 (not this guest's booking)
    for (const body of [
      { allotmentId: aId, hostUnitId: w.units[1]!.id, regNo: 'MH01AA2222' },
      { allotmentId: aId, regNo: 'GJ01CD5678' },
      { allotmentId: aId, hostUnitId: null, regNo: 'MH01AA2222' },
      { allotmentId: 99_999_999, regNo: 'MH01AA2222' },
    ]) {
      const r = await checkIn(await guestBody(body));
      expect([r.status, r.body.code], JSON.stringify(body)).toEqual([404, 'ALLOTMENT_NOT_FOUND']);
    }
    // B starts in 90 minutes: outside the ±60-minute window
    const early = await checkIn(
      await guestBody({ allotmentId: b.body.data.id, hostUnitId: w.units[1]!.id, regNo: 'MH01AA3333' }),
    );
    expect([early.status, early.body.code]).toEqual([422, 'GUEST_WINDOW_INVALID']);
    expect(early.body.errors[0].field).toBe('allotmentId');

    // C's slot out of service → 422; back in service
    await setSlot(cSlot, 'OUT_OF_SERVICE');
    try {
      const oos = await checkIn(
        await guestBody({ allotmentId: cId, hostUnitId: w.units[2]!.id, regNo: 'MH01AA4444' }),
      );
      expect([oos.status, oos.body.code]).toEqual([422, 'SLOT_OUT_OF_SERVICE']);
    } finally {
      await setSlot(cSlot, 'ACTIVE');
    }
    // still free (6.2 re-check): B moved onto C's slot at 05:00-06:00 overlaps the new window [now, now + 1 h]
    await SlotAllotment.update(
      {
        slotId: cSlot,
        guestStartsAt: new Date('2026-11-16T05:00:00Z'),
        guestEndsAt: new Date('2026-11-16T06:00:00Z'),
      },
      { where: { id: b.body.data.id } },
    );
    const clash = await checkIn(
      await guestBody({ allotmentId: cId, hostUnitId: w.units[2]!.id, regNo: 'MH01AA4444', hours: 1 }),
    );
    expect([clash.status, clash.body.code]).toEqual([409, 'GUEST_SLOT_UNAVAILABLE']);
    await window(b.body.data.id, '2026-11-16T10:00:00Z', '2026-11-16T11:00:00Z');
    // C has no plate: any plate is accepted; starts now, ends now + hours
    const ok = await checkIn(
      await guestBody({ allotmentId: cId, hostUnitId: w.units[2]!.id, regNo: 'MH01AA4444', hours: 1 }),
    );
    expect(ok.status, JSON.stringify(ok.body)).toBe(201);
    expect(ok.body.data).toMatchObject({
      id: cId,
      status: 'ACTIVE',
      guestRegNo: 'MH01AA4444',
      guestStartsAt: '2026-11-16T04:30:00.000Z',
      guestEndsAt: '2026-11-16T05:30:00.000Z',
      version: 2,
    });
    // a second visitor entry cannot activate it again
    const twice = await checkIn(
      await guestBody({ allotmentId: cId, hostUnitId: w.units[2]!.id, regNo: 'MH01AA4444' }),
    );
    expect([twice.status, twice.body.code]).toEqual([409, 'INVALID_STATE']);

    // A was booked for 03:40-05:40 (shifted): the guest is 50 minutes late; without `hours` the window is now + guestSlotMaxHours (4 h)
    await window(aId, '2026-11-16T03:40:00Z', '2026-11-16T05:40:00Z');
    const late = await checkIn(await guestBody({ allotmentId: aId, regNo: 'MH 01 AA 2222' }));
    expect(late.status, JSON.stringify(late.body)).toBe(201);
    expect(late.body.data).toMatchObject({
      id: aId,
      status: 'ACTIVE',
      guestStartsAt: '2026-11-16T04:30:00.000Z',
      guestEndsAt: '2026-11-16T08:30:00.000Z',
      guestCheckedInAt: '2026-11-16T04:30:00.000Z',
    });
    expect(await SlotAllotment.findByPk(aId)).toMatchObject({ fromDate: '2026-11-16', toDate: '2026-11-16' });
    const board = await guestSlotsBoard(w.guardCtx);
    expect(board.active.find(x => x.id === aId)!.overstay).toBe(false);
    const over = await listGuestSessions(w.admin, { page: 1, limit: 20, overstay: true });
    expect(over.items).toEqual([]);
  });

  it('a PARKING_ONLY unit is not a host (422 UNIT_NOT_ELIGIBLE); an OUT_OF_SERVICE guest slot is 422', async () => {
    const po = await checkIn(await guestBody({ hostUnitId: w.parkingUnit.id }));
    expect([po.status, po.body.code]).toEqual([422, 'UNIT_NOT_ELIGIBLE']);
    expect(po.body.errors[0].field).toBe('hostUnitId');
    await setSlot(w.slots['G-02']!.id, 'OUT_OF_SERVICE');
    try {
      const oos = await checkIn(await guestBody({ slotId: w.slots['G-02']!.id }));
      expect([oos.status, oos.body.code]).toEqual([422, 'SLOT_OUT_OF_SERVICE']);
      // the automatic choice skips it
      expect((await checkIn(await guestBody({ regNo: 'GJ01CD0201' }))).body.data.slotCode).toBe('G-01');
      const full = await checkIn(await guestBody({ regNo: 'GJ01CD0202' }));
      expect([full.status, full.body.code]).toEqual([409, 'NO_FREE_GUEST_SLOT']);
    } finally {
      await setSlot(w.slots['G-02']!.id, 'ACTIVE');
    }
    expect(await SlotAllotment.count({ where: { societyId: w.sid, unitId: w.parkingUnit.id } })).toBe(0);
  });

  it('§14 a check-out after midnight uses the society-local date for toDate', async () => {
    setNow('2026-11-16T18:00:00Z'); // 23:30 IST
    const entryId = await w.walkIn({ vehicleNumber: 'GJ01CD6060' });
    const ci = await sequelize.transaction(t =>
      guestParking.checkIn(
        w.guardCtx,
        {
          visitorEntryId: entryId,
          hostUnitId: w.units[0]!.id,
          regNo: 'GJ01CD6060',
          guestName: 'Late Guest',
          hours: 2,
        },
        t,
      ),
    );
    expect(await SlotAllotment.findByPk(ci.id)).toMatchObject({
      fromDate: '2026-11-16',
      toDate: '2026-11-17',
    });
    setNow('2026-11-16T19:00:00Z'); // 00:30 IST on the 17th
    const out = await sequelize.transaction(t => guestParking.checkOut(w.guardCtx, entryId, t));
    expect(out).toMatchObject({ id: ci.id, status: 'ENDED', guestCheckedOutAt: '2026-11-16T19:00:00.000Z' });
    expect(await SlotAllotment.findByPk(ci.id)).toMatchObject({
      fromDate: '2026-11-16',
      toDate: '2026-11-17',
      endReason: 'CHECKED_OUT',
    });
  });

  it('§13 rate limit: more than 10 guest bookings a day for one flat → 429 RATE_LIMITED', async () => {
    const tooSoon = { startsAt: '2026-11-16T04:35:00Z', endsAt: '2026-11-16T05:35:00Z' };
    for (let i = 0; i < 10; i++) {
      const r = await book(1, tooSoon);
      expect([r.status, r.body.code]).toEqual([422, 'GUEST_WINDOW_INVALID']);
    }
    const r = await book(1, tooSoon);
    expect([r.status, r.body.code]).toEqual([429, 'RATE_LIMITED']);
    // another flat has its own budget
    expect((await book(2, tooSoon)).status).toBe(422);
  });
});
