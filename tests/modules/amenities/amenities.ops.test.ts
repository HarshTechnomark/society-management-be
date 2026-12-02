import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { AuditLog, Booking, InboxItem, Invoice, Notification, Society } from '../../../src/models';
import { setNow } from '../../../src/lib/clock';
import { placeholderFiles } from '../../../src/modules/societies/societies.ports';
import { flushAcl } from '../../../src/modules/access-control/access-control.cache';
import { lifecycle } from '../../../src/modules/amenities/amenities.lifecycle';
import { amenityPortCalls } from '../../../src/modules/amenities/amenities.ports';
import { runComplete, runNoShow, runReminders } from '../../../src/modules/amenities/amenities.ops.jobs';
import { runSettleDeposits } from '../../../src/modules/amenities/amenities.booking.jobs';
import { LIMITS, NOTIFY } from '../../../src/modules/amenities/amenities.constants';
import { idem, lifecycleColumns } from '../../helpers/access';
import { resetAmenities } from '../../helpers/amenities';
import { setAmenitySetting } from '../../helpers/amenities-booking';
import {
  dayIst,
  fakeDeposit,
  insertBooking,
  ist,
  opsWorld,
  type OpsWorld,
} from '../../helpers/amenities-ops';

let w: OpsWorld;
beforeAll(async () => {
  await resetAmenities();
  w = await opsWorld('PREMIUM');
}, 240_000);
afterEach(() => {
  vi.restoreAllMocks();
  setNow('2026-11-10T04:30:00Z'); // 10:00 IST
});

/** Simulates part 18.2's `lifecycle.settleDeposit` (HELD → SETTLING) and records the calls. */
function stubSettle() {
  return vi.spyOn(lifecycle, 'settleDeposit').mockImplementation(async (_ctx, b, _input, t) => {
    await b.update(
      { depositStatus: 'SETTLING', depositSettleRequestedAt: new Date(), version: b.version + 1 },
      { transaction: t },
    );
    return b;
  });
}
/**
 * Module 16 rows of a template for a booking: delivery rows (any channel or status) plus inbox items (IN_APP is the inbox).
 * Proves `notify()` really ran: it used to fail with `NotifyError 500` when `societyId` was missing.
 */
const sent = async (key: string, bookingId: number) => {
  const where = { sourceType: 'booking', sourceId: bookingId, templateKey: key };
  return (await Notification.count({ where })) + (await InboxItem.count({ where }));
};
const gate = (path: string, body?: unknown) =>
  body === undefined ? w.guard('get', path) : w.guard('post', path, body, { headers: idem() });

describe('8.21 gate check-in (T18-21)', () => {
  it('QR check-in: 40 min early is CHECKIN_WINDOW_CLOSED, 25 min early checks in, a repeat scan answers 200 unchanged', async () => {
    const date = dayIst(0);
    const b = await insertBooking(w, 'court', 0, { date, start: '10:40', end: '11:40', status: 'CONFIRMED' });
    setNow(ist(date, '10:00').toISOString()); // sessions were issued at 10:00, so every call stays inside 10:00–10:14
    const early = await gate('/gate/amenity-bookings/check-in', { qrToken: b.checkInToken });
    expect(early.status).toBe(422);
    expect(early.body.code).toBe('CHECKIN_WINDOW_CLOSED');
    expect(early.body.errors[0].allowedFrom).toBe(ist(date, '10:10').toISOString());

    setNow(ist(date, '10:14').toISOString());
    const ok = await gate('/gate/amenity-bookings/check-in', { qrToken: b.checkInToken, actualHeadcount: 3 });
    expect(ok.status).toBe(200);
    expect(ok.body.data).toMatchObject({
      id: b.id,
      bookingNo: b.bookingNo,
      amenityName: 'Badminton court',
      unitLabel: w.units[0]!.label,
      status: 'CHECKED_IN',
      slotLabel: '10:40–11:40',
      actualHeadcount: 3,
    });
    expect(JSON.stringify(ok.body)).not.toContain(b.checkInToken!);
    const row = (await Booking.findByPk(b.id))!;
    expect(row).toMatchObject({ status: 'CHECKED_IN', checkInMethod: 'QR', checkedInByUserId: w.guardId });

    setNow(new Date(ist(date, '10:14').getTime() + 30_000).toISOString());
    const again = await gate('/gate/amenity-bookings/check-in', { qrToken: b.checkInToken });
    expect(again.status).toBe(200);
    expect(again.body.data.checkedInAt).toBe(ok.body.data.checkedInAt);
    expect((await Booking.findByPk(b.id))!.version).toBe(row.version);
    const audits = await AuditLog.count({
      where: { entityType: 'booking', entityId: String(b.id), action: 'amenities.booking.checked_in' },
    });
    expect(audits).toBe(1);
    const log = (await AuditLog.findOne({
      where: { entityId: String(b.id), action: 'amenities.booking.checked_in' },
    }))!;
    expect(JSON.stringify(log.after)).not.toContain(b.checkInToken!);
    expect(amenityPortCalls.some(c => c.fn === 'gateConsole.bookingChanged')).toBe(true);
  });

  it('booking number + unit label, wrong token, unit mismatch, neither identifier, another society', async () => {
    const date = dayIst(0);
    const b = await insertBooking(w, 'court', 1, { date, start: '10:10', end: '11:10', status: 'CONFIRMED' });
    const wrongUnit = await gate('/gate/amenity-bookings/check-in', {
      bookingNo: b.bookingNo,
      unitLabel: w.units[0]!.label,
    });
    expect([wrongUnit.status, wrongUnit.body.code]).toEqual([404, 'CHECKIN_TOKEN_INVALID']);
    const bad = await gate('/gate/amenity-bookings/check-in', { qrToken: 'A'.repeat(32) });
    expect([bad.status, bad.body.code]).toEqual([404, 'CHECKIN_TOKEN_INVALID']);
    const neither = await gate('/gate/amenity-bookings/check-in', { actualHeadcount: 2 });
    expect([neither.status, neither.body.code]).toEqual([400, 'VALIDATION_FAILED']);
    const both = await gate('/gate/amenity-bookings/check-in', {
      qrToken: b.checkInToken,
      bookingNo: b.bookingNo,
      unitLabel: 'x',
    });
    expect(both.status).toBe(400);
    const ok = await gate('/gate/amenity-bookings/check-in', {
      bookingNo: b.bookingNo,
      unitLabel: w.units[1]!.label.toLowerCase(),
    });
    expect(ok.status).toBe(200);
    expect((await Booking.findByPk(b.id))!.checkInMethod).toBe('BOOKING_NO');
  });

  it('T18-31: a CANCELLED booking by number is 409 INVALID_STATE; the today list has no amounts or tokens', async () => {
    const date = dayIst(0);
    const b = await insertBooking(w, 'court', 2, { date, start: '10:20', end: '11:20', status: 'CANCELLED' });
    const r = await gate('/gate/amenity-bookings/check-in', {
      bookingNo: b.bookingNo,
      unitLabel: w.units[2]!.label,
    });
    expect([r.status, r.body.code]).toEqual([409, 'INVALID_STATE']);
    const today = await gate('/gate/amenity-bookings/today');
    expect(today.status).toBe(200);
    expect(today.body.data.length).toBeGreaterThan(0);
    for (const row of today.body.data) {
      expect(Object.keys(row).sort()).toEqual(
        [
          'amenityName',
          'bookerFirstName',
          'bookingNo',
          'endAt',
          'headcount',
          'id',
          'slotLabel',
          'startAt',
          'status',
          'unitLabel',
        ].sort(),
      );
      expect(['CONFIRMED', 'CHECKED_IN', 'COMPLETED', 'NO_SHOW']).toContain(row.status);
    }
    expect(today.body.data.map((x: { id: number }) => x.id)).not.toContain(b.id);
  });

  it('without the paired device cookie the gate routes answer 401 DEVICE_NOT_PAIRED', async () => {
    const r = await w.guardNoDevice('get', '/gate/amenity-bookings/today');
    expect([r.status, r.body.code]).toEqual([401, 'DEVICE_NOT_PAIRED']);
  });

  it('T18-33: the gate check-in works while the society is SUSPENDED; staff check-in is 423', async () => {
    const date = dayIst(0);
    const b = await insertBooking(w, 'court', 0, { date, start: '10:05', end: '11:05', status: 'CONFIRMED' });
    const c = await insertBooking(w, 'court', 1, { date, start: '10:06', end: '11:06', status: 'CONFIRMED' });
    await Society.update(lifecycleColumns('SUSPENDED') as never, { where: { id: w.sid } });
    await flushAcl();
    try {
      const staff = await w.chair('post', `/bookings/${c.id}/check-in`, { version: c.version });
      expect([staff.status, staff.body.code]).toEqual([423, 'SOCIETY_SUSPENDED']);
      const r = await gate('/gate/amenity-bookings/check-in', { qrToken: b.checkInToken });
      expect(r.status).toBe(200);
    } finally {
      await Society.update(lifecycleColumns('ACTIVE') as never, { where: { id: w.sid } });
      await flushAcl();
    }
  });
});

describe('8.15 staff check-in, check-out and no-show', () => {
  it('check-in with version, stale version, check-out; T18-31 CANCELLED is INVALID_STATE', async () => {
    const date = dayIst(0);
    const b = await insertBooking(w, 'court', 0, { date, start: '09:30', end: '10:30', status: 'CONFIRMED' });
    const stale = await w.chair('post', `/bookings/${b.id}/check-in`, { version: b.version + 5 });
    expect([stale.status, stale.body.code]).toEqual([409, 'STALE_VERSION']);
    const big = await w.chair('post', `/bookings/${b.id}/check-in`, {
      version: b.version,
      actualHeadcount: 9,
    });
    expect([big.status, big.body.code]).toEqual([400, 'VALIDATION_FAILED']); // court capacity 4
    const r = await w.chair('post', `/bookings/${b.id}/check-in`, { version: b.version, actualHeadcount: 4 });
    expect(r.status).toBe(200);
    expect(r.body.data).toMatchObject({ status: 'CHECKED_IN', version: b.version + 1 });
    expect((await Booking.findByPk(b.id))!.checkInMethod).toBe('STAFF');
    const out = await w.chair('post', `/bookings/${b.id}/check-out`, { version: b.version + 1 });
    expect(out.status).toBe(200);
    const row = (await Booking.findByPk(b.id))!;
    expect(row.status).toBe('COMPLETED');
    expect(row.checkedOutAt).not.toBeNull();

    const x = await insertBooking(w, 'court', 1, { date, start: '09:30', end: '10:30', status: 'CANCELLED' });
    const bad = await w.chair('post', `/bookings/${x.id}/check-in`, { version: x.version });
    expect([bad.status, bad.body.code]).toEqual([409, 'INVALID_STATE']);
  });

  it('T18-28: the accountant (bookings view only) gets 403 on the operations', async () => {
    const b = await insertBooking(w, 'court', 2, {
      date: dayIst(1),
      start: '10:00',
      end: '11:00',
      status: 'CONFIRMED',
    });
    for (const path of ['check-in', 'check-out', 'no-show', 'release-deposit'])
      expect((await w.accountant('post', `/bookings/${b.id}/${path}`, { version: 1 })).body.code).toBe(
        'PERMISSION_DENIED',
      );
    expect((await w.accountant('get', `/bookings/${b.id}`)).status).toBe(200);
  });

  it('staff no-show: before the start 409, from the start NO_SHOW with the notice queued', async () => {
    const date = dayIst(0);
    const b = await insertBooking(w, 'court', 2, { date, start: '10:07', end: '11:07', status: 'CONFIRMED' });
    const early = await w.fm('post', `/bookings/${b.id}/no-show`, { version: b.version });
    expect([early.status, early.body.code]).toEqual([409, 'INVALID_STATE']);
    setNow(ist(date, '10:07').toISOString());
    const r = await w.fm('post', `/bookings/${b.id}/no-show`, { version: b.version });
    expect(r.status).toBe(200);
    expect(r.body.data.status).toBe('NO_SHOW');
    expect((await Booking.findByPk(b.id))!.noShowAt).not.toBeNull();
    expect(await sent(NOTIFY.bookingNoShow, b.id)).toBeGreaterThanOrEqual(1);
  });
});

describe('9.1 jobs: no-show, complete, reminders', () => {
  it('T18-22: the no-show job at start + 30 marks NO_SHOW; check-in-free bookings are left for completion', async () => {
    const date = dayIst(2);
    const b = await insertBooking(w, 'court', 0, { date, start: '14:00', end: '15:00', status: 'CONFIRMED' });
    const gym = await insertBooking(w, 'gym', 0, { date, start: '06:00', end: '07:00', status: 'CONFIRMED' });
    await runNoShow(ist(date, '14:29'));
    expect((await Booking.findByPk(b.id))!.status).toBe('CONFIRMED');
    await runNoShow(ist(date, '14:30'));
    expect((await Booking.findByPk(b.id))!.status).toBe('NO_SHOW');
    expect((await Booking.findByPk(gym.id))!.status).toBe('CONFIRMED');
    expect(
      await AuditLog.count({
        where: { entityId: String(b.id), action: 'amenities.booking.no_show', actorRole: 'system' },
      }),
    ).toBe(1);
    expect(await sent(NOTIFY.bookingNoShow, b.id)).toBeGreaterThanOrEqual(1);
    const noShowSent = await sent(NOTIFY.bookingNoShow, b.id);
    await runNoShow(ist(date, '14:40')); // idempotent
    expect(
      await AuditLog.count({ where: { entityId: String(b.id), action: 'amenities.booking.no_show' } }),
    ).toBe(1);
    expect(await sent(NOTIFY.bookingNoShow, b.id)).toBe(noShowSent);
    // T18-22: the deposit is later settled by the settlement job with deduction 0
    const held = await fakeDeposit((await Booking.findByPk(b.id))!, 'HELD');
    const settle = stubSettle();
    setNow(ist(date, '15:01').toISOString());
    await runSettleDeposits();
    const call = settle.mock.calls.find(c => c[1].id === b.id)!;
    expect(call[2]).toMatchObject({ deductionPaise: 0 });
    expect((await Booking.findByPk(held.id))!.depositStatus).toBe('SETTLING');
  });

  it('a suspended society’s overdue rows do not stall no-show and completion for the others (batch paging)', async () => {
    const date = dayIst(7);
    const other = await opsWorld('PREMIUM', { staff: false });
    // the suspended society's rows come first in every batch (earlier start and end)
    const stuck = [];
    for (const [i, h] of ['08', '09', '10'].entries())
      stuck.push(
        await insertBooking(other, 'court', i, {
          date,
          start: `${h}:00`,
          end: `${h}:30`,
          status: 'CONFIRMED',
        }),
      );
    const stuckDone = await insertBooking(other, 'gym', 0, {
      date,
      start: '06:00',
      end: '07:00',
      status: 'CONFIRMED',
    });
    const mine = await insertBooking(w, 'court', 0, {
      date,
      start: '11:00',
      end: '12:00',
      status: 'CONFIRMED',
    });
    const mineDone = await insertBooking(w, 'gym', 1, {
      date,
      start: '07:00',
      end: '08:00',
      status: 'CONFIRMED',
    });
    await Society.update(lifecycleColumns('SUSPENDED') as never, { where: { id: other.sid } });
    const limits = LIMITS as { jobBatch: number };
    const batch = limits.jobBatch;
    limits.jobBatch = 2; // smaller than the suspended society's backlog
    try {
      await runNoShow(ist(date, '12:00'));
      await runComplete(ist(date, '12:00'));
    } finally {
      limits.jobBatch = batch;
      await Society.update(lifecycleColumns('ACTIVE') as never, { where: { id: other.sid } });
    }
    expect((await Booking.findByPk(mine.id))!.status).toBe('NO_SHOW');
    expect((await Booking.findByPk(mineDone.id))!.status).toBe('COMPLETED');
    for (const b of stuck) expect((await Booking.findByPk(b.id))!.status).toBe('CONFIRMED');
    expect((await Booking.findByPk(stuckDone.id))!.status).toBe('CONFIRMED');
  });

  it('settle-deposits pages past rows that cannot settle yet; a suspended society still settles (tag payments)', async () => {
    const date = dayIst(9);
    const other = await opsWorld('PREMIUM', { staff: false });
    await setAmenitySetting(other.sid, 'amenities.damageReportDays', 14);
    // the other society's COMPLETED rows end first but stay inside its 14-day damage window
    const waiting = [];
    for (const [i, h] of ['06', '07', '08'].entries())
      waiting.push(
        await fakeDeposit(
          await insertBooking(other, 'court', i, {
            date,
            start: `${h}:00`,
            end: `${h}:30`,
            status: 'COMPLETED',
          }),
          'HELD',
        ),
      );
    const otherCancelled = await fakeDeposit(
      await insertBooking(other, 'court', 0, { date, start: '20:00', end: '21:00', status: 'CANCELLED' }),
      'HELD',
    );
    // ours ends later but is past the default 3-day window
    const mine = await fakeDeposit(
      await insertBooking(w, 'court', 0, { date, start: '11:00', end: '12:00', status: 'COMPLETED' }),
      'HELD',
    );
    await Society.update(lifecycleColumns('SUSPENDED') as never, { where: { id: other.sid } });
    const settle = stubSettle();
    const limits = LIMITS as { jobBatch: number };
    const batch = limits.jobBatch;
    limits.jobBatch = 2; // smaller than the other society's backlog
    try {
      setNow(ist(dayIst(13), '12:00').toISOString());
      await runSettleDeposits();
    } finally {
      limits.jobBatch = batch;
      await Society.update(lifecycleColumns('ACTIVE') as never, { where: { id: other.sid } });
    }
    expect((await Booking.findByPk(mine.id))!.depositStatus).toBe('SETTLING');
    expect((await Booking.findByPk(otherCancelled.id))!.depositStatus).toBe('SETTLING');
    for (const b of waiting) expect((await Booking.findByPk(b.id))!.depositStatus).toBe('HELD');
    expect(settle.mock.calls.map(c => c[1].id)).toEqual(expect.arrayContaining([mine.id, otherCancelled.id]));
  });

  it('BR-18-38: the complete job closes CHECKED_IN and check-in-free CONFIRMED bookings past their end', async () => {
    const date = dayIst(3);
    const gym = await insertBooking(w, 'gym', 1, { date, start: '06:00', end: '07:00', status: 'CONFIRMED' });
    const court = await insertBooking(w, 'court', 1, {
      date,
      start: '06:00',
      end: '07:00',
      status: 'CHECKED_IN',
    });
    await runComplete(ist(date, '06:59'));
    expect((await Booking.findByPk(gym.id))!.status).toBe('CONFIRMED');
    await runComplete(ist(date, '07:00'));
    expect((await Booking.findByPk(gym.id))!.status).toBe('COMPLETED');
    expect((await Booking.findByPk(court.id))!).toMatchObject({ status: 'COMPLETED', checkedOutAt: null });
  });

  it('reminders: CONFIRMED bookings within 24 h get one reminder', async () => {
    const date = dayIst(5);
    const b = await insertBooking(w, 'court', 2, { date, start: '20:00', end: '21:00', status: 'CONFIRMED' });
    await runReminders(ist(dayIst(4), '19:00'));
    expect((await Booking.findByPk(b.id))!.remindedAt).toBeNull();
    const at = ist(dayIst(4), '21:00');
    await runReminders(at);
    const row = (await Booking.findByPk(b.id))!;
    expect(row.remindedAt?.toISOString()).toBe(at.toISOString());
    const reminded = await sent(NOTIFY.bookingReminder, b.id);
    expect(reminded).toBeGreaterThanOrEqual(1);
    await runReminders(ist(dayIst(4), '22:00'));
    expect((await Booking.findByPk(b.id))!.remindedAt?.toISOString()).toBe(at.toISOString());
    expect(await sent(NOTIFY.bookingReminder, b.id)).toBe(reminded);
  });
});

describe('8.16 damage and 8.17 release deposit', () => {
  async function completedHall(unitIdx: number, depositStatus: string | null, date = dayIst(-1)) {
    const b = await insertBooking(w, 'hall', unitIdx, {
      date,
      start: unitIdx === 0 ? '10:00' : unitIdx === 1 ? '14:00' : '18:00',
      end: unitIdx === 0 ? '13:00' : unitIdx === 1 ? '17:00' : '21:00',
      status: 'COMPLETED',
    });
    return depositStatus ? fakeDeposit(b, depositStatus) : b;
  }

  it('T18-23: 700000 against a held 500000 deposit → deduction 500000 via module 13, AMENITY_DAMAGE invoice 200000', async () => {
    const settle = stubSettle();
    const b = await completedHall(0, 'HELD');
    const rec = await w.chair('post', `/bookings/${b.id}/damage`, {
      amountPaise: 700_000,
      note: 'Two chairs broken',
      version: b.version,
    });
    expect(rec.status).toBe(200);
    expect(rec.body.data.damageStatus).toBe('PROPOSED');
    expect(await sent(NOTIFY.damageRecorded, b.id)).toBeGreaterThanOrEqual(1);
    expect(await sent(NOTIFY.damageDecided, b.id)).toBe(0);
    const over = await w.fm(
      'post',
      `/bookings/${b.id}/damage/decide`,
      { decision: 'CHARGE', amountPaise: 800_000, reason: 'Two chairs', version: b.version + 1 },
      { headers: idem() },
    );
    expect([over.status, over.body.code]).toEqual([422, 'DAMAGE_AMOUNT_INVALID']);
    const r = await w.fm(
      'post',
      `/bookings/${b.id}/damage/decide`,
      { decision: 'CHARGE', amountPaise: 700_000, reason: 'Two chairs', version: b.version + 1 },
      { headers: idem() },
    );
    expect(r.status).toBe(200);
    expect(await sent(NOTIFY.damageDecided, b.id)).toBeGreaterThanOrEqual(1);
    expect(settle).toHaveBeenCalledTimes(1);
    expect(settle.mock.calls[0]![2]).toMatchObject({ deductionPaise: 500_000 });
    const row = (await Booking.findByPk(b.id))!;
    expect(row).toMatchObject({
      damageStatus: 'CHARGED',
      depositStatus: 'SETTLING',
      damageDecidedByUserId: w.fmId,
    });
    expect(Number(row.damageChargedPaise)).toBe(700_000);
    expect(Number(row.damageDeductedPaise)).toBe(500_000);
    const inv = (await Invoice.findByPk(row.damageInvoiceId!))!;
    expect(Number(inv.totalPaise)).toBeGreaterThanOrEqual(200_000);
    expect(inv).toMatchObject({ refType: 'booking_damage', refId: b.id });
  });

  it('T18-24: the recorder cannot decide (MAKER_CHECKER_VIOLATION); a deposit not yet HELD is BOOKING_DEPOSIT_NOT_HELD; WAIVE works', async () => {
    stubSettle();
    const b = await completedHall(1, 'AWAITING_PAYMENT');
    await w.chair('post', `/bookings/${b.id}/damage`, {
      amountPaise: 50_000,
      note: 'Stain on carpet',
      version: b.version,
    });
    const self = await w.chair(
      'post',
      `/bookings/${b.id}/damage/decide`,
      { decision: 'WAIVE', reason: 'Minor stain', version: b.version + 1 },
      { headers: idem() },
    );
    expect([self.status, self.body.code]).toEqual([409, 'MAKER_CHECKER_VIOLATION']);
    const notHeld = await w.fm(
      'post',
      `/bookings/${b.id}/damage/decide`,
      { decision: 'CHARGE', amountPaise: 50_000, reason: 'Carpet cleaning', version: b.version + 1 },
      { headers: idem() },
    );
    expect([notHeld.status, notHeld.body.code]).toEqual([409, 'BOOKING_DEPOSIT_NOT_HELD']);
    const waive = await w.fm(
      'post',
      `/bookings/${b.id}/damage/decide`,
      { decision: 'WAIVE', reason: 'Minor stain', version: b.version + 1 },
      { headers: idem() },
    );
    expect(waive.status).toBe(200);
    expect(waive.body.data.damageStatus).toBe('WAIVED');
    const again = await w.fm('post', `/bookings/${b.id}/damage`, {
      amountPaise: 50_000,
      note: 'Second record',
      version: b.version + 2,
    });
    expect([again.status, again.body.code]).toEqual([409, 'INVALID_STATE']);
  });

  it('section 13: damage photos (BOOKING_DAMAGE_PHOTO) come back as short-lived links on the admin and the flat detail only', async () => {
    const photo = (fileId: number, purpose: string) =>
      placeholderFiles.set(fileId, {
        fileId,
        societyId: w.sid,
        purpose,
        name: `chair-${fileId}.jpg`,
        contentType: 'image/jpeg',
        content: Buffer.from('x'),
        ownerUserId: w.adminId,
        status: 'CLEAN',
      } as never);
    photo(9101, 'BOOKING_DAMAGE_PHOTO');
    photo(9102, 'BOOKING_DAMAGE_PHOTO');
    photo(9103, 'AMENITY_PHOTO');
    const b = await completedHall(0, null, dayIst(-2));
    const wrong = await w.chair('post', `/bookings/${b.id}/damage`, {
      amountPaise: 120_000,
      note: 'Broken chair',
      fileIds: [9103],
      version: b.version,
    });
    expect([wrong.status, wrong.body.code]).toEqual([422, 'FILE_NOT_LINKABLE']);
    const before = await w.fm('get', `/bookings/${b.id}`);
    expect(before.body.data.damage).toBeNull();
    const rec = await w.chair('post', `/bookings/${b.id}/damage`, {
      amountPaise: 120_000,
      note: 'Broken chair',
      fileIds: [9101, 9102],
      version: b.version,
    });
    expect(rec.status, JSON.stringify(rec.body)).toBe(200);
    const adminView = await w.fm('get', `/bookings/${b.id}`);
    expect(adminView.status).toBe(200);
    expect(adminView.body.data.damage).toMatchObject({
      status: 'PROPOSED',
      proposedPaise: 120_000,
      note: 'Broken chair',
    });
    expect(adminView.body.data.damage.photos).toEqual([
      { fileId: 9101, url: expect.stringContaining('9101') },
      { fileId: 9102, url: expect.stringContaining('9102') },
    ]);
    const mine = await w.owners[0]!.c('get', `/me/bookings/${b.id}`);
    expect(mine.body.data.damage.photos.map((p: { fileId: number }) => p.fileId)).toEqual([9101, 9102]);
    // another flat cannot see the booking (or its photos); a file gone by retention is left out
    expect((await w.owners[1]!.c('get', `/me/bookings/${b.id}`)).status).toBe(404);
    placeholderFiles.delete(9102);
    const after = await w.fm('get', `/bookings/${b.id}`);
    expect(after.body.data.damage.photos.map((p: { fileId: number }) => p.fileId)).toEqual([9101]);
  });

  it('BR-18-39 damage window and booking state guards', async () => {
    const old = await completedHall(2, null, dayIst(-6));
    const late = await w.chair('post', `/bookings/${old.id}/damage`, {
      amountPaise: 10_000,
      note: 'Late report',
      version: old.version,
    });
    expect([late.status, late.body.code]).toEqual([422, 'DAMAGE_WINDOW_CLOSED']);
    const conf = await insertBooking(w, 'court', 0, {
      date: dayIst(6),
      start: '08:00',
      end: '09:00',
      status: 'CONFIRMED',
    });
    const st = await w.chair('post', `/bookings/${conf.id}/damage`, {
      amountPaise: 10_000,
      note: 'Not used yet',
      version: conf.version,
    });
    expect([st.status, st.body.code]).toEqual([409, 'INVALID_STATE']);
    const extra = await w.chair('post', `/bookings/${conf.id}/damage`, {
      amountPaise: 10_000,
      note: 'x x x',
      version: 1,
      feePaise: 1,
    });
    expect(extra.status).toBe(400);
  });

  it('8.17 release deposit: NO_SHOW with a HELD deposit settles with deduction 0; a second release is BOOKING_DEPOSIT_NOT_HELD', async () => {
    const settle = stubSettle();
    const b0 = await insertBooking(w, 'hall', 2, {
      date: dayIst(-2),
      start: '10:00',
      end: '12:00',
      status: 'NO_SHOW',
    });
    const b = await fakeDeposit(b0, 'HELD');
    const r = await w.chair('post', `/bookings/${b.id}/release-deposit`, {
      reason: 'Released early',
      version: b.version,
    });
    expect(r.status).toBe(200);
    expect(settle.mock.calls[0]![2]).toEqual({ deductionPaise: 0, reason: 'Released early' });
    expect(r.body.data.depositStatus).toBe('SETTLING');
    expect(
      await AuditLog.count({
        where: { entityId: String(b.id), action: 'amenities.booking.deposit_released' },
      }),
    ).toBe(1);
    const again = await w.chair('post', `/bookings/${b.id}/release-deposit`, {
      reason: 'Released early',
      version: r.body.data.version,
    });
    expect([again.status, again.body.code]).toEqual([409, 'BOOKING_DEPOSIT_NOT_HELD']);
    const conf = await insertBooking(w, 'court', 1, {
      date: dayIst(6),
      start: '09:00',
      end: '10:00',
      status: 'CONFIRMED',
    });
    const bad = await w.chair('post', `/bookings/${conf.id}/release-deposit`, {
      reason: 'Too early',
      version: conf.version,
    });
    expect([bad.status, bad.body.code]).toEqual([409, 'INVALID_STATE']);
  });
});
