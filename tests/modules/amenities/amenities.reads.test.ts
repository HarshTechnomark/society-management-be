import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { AuditLog, Booking } from '../../../src/models';
import { setNow } from '../../../src/lib/clock';
import { resetRateLimits } from '../../../src/middlewares/rateLimit.middleware';
import { lifecycle } from '../../../src/modules/amenities/amenities.lifecycle';
import { timelineLabel } from '../../../src/modules/amenities/amenities.reads.service';
import { resetAmenities } from '../../helpers/amenities';
import { dayIst, insertBooking, opsWorld, type OpsWorld } from '../../helpers/amenities-ops';

let w: OpsWorld;
let std: OpsWorld;
beforeAll(async () => {
  await resetAmenities();
  w = await opsWorld('PREMIUM');
  std = await opsWorld('STANDARD', { staff: false });
}, 300_000);
afterEach(() => {
  vi.restoreAllMocks();
  setNow('2026-11-10T04:30:00Z');
});

describe('8.10 admin list, detail, export', () => {
  it('lists with filters (repeatable status, q by unit label, dates) and pagination; a range over 366 days is RANGE_TOO_LARGE', async () => {
    const date = dayIst(20);
    const a = await insertBooking(w, 'court', 0, { date, start: '06:00', end: '07:00', status: 'CONFIRMED' });
    const b = await insertBooking(w, 'court', 1, { date, start: '07:00', end: '08:00', status: 'CANCELLED' });
    await insertBooking(w, 'court', 2, { date, start: '08:00', end: '09:00', status: 'NO_SHOW' });
    const r = await w.chair(
      'get',
      `/bookings?status=CONFIRMED&status=CANCELLED&from=${date}&to=${date}&sortBy=startAt&sortOrder=asc`,
    );
    expect(r.status).toBe(200);
    expect(r.body.data.map((x: { id: number }) => x.id)).toEqual([a.id, b.id]);
    expect(r.body.pagination).toMatchObject({ page: 1, total: 2 });
    expect(r.body.data[0]).not.toHaveProperty('checkInToken');
    expect(r.body.data[0]).toMatchObject({
      amenityName: 'Badminton court',
      unitLabel: w.units[0]!.label,
      feePaise: 0,
    });
    const q = await w.chair(
      'get',
      `/bookings?q=${encodeURIComponent(w.units[1]!.label)}&from=${date}&to=${date}`,
    );
    expect(q.body.data.map((x: { id: number }) => x.id)).toEqual([b.id]);
    const byNo = await w.chair('get', `/bookings?q=${encodeURIComponent(a.bookingNo)}`);
    expect(byNo.body.data.map((x: { id: number }) => x.id)).toEqual([a.id]);
    const page = await w.chair('get', `/bookings?limit=1&page=2&from=${date}&to=${date}`);
    expect(page.body.data).toHaveLength(1);
    expect(page.body.pagination).toMatchObject({ page: 2, limit: 1, total: 3, totalPages: 3 });
    const far = await w.chair('get', '/bookings?from=2026-01-01&to=2027-06-01');
    expect([far.status, far.body.code]).toEqual([422, 'RANGE_TOO_LARGE']);
    const bad = await w.chair('get', '/bookings?status=NOPE&feePaise=1');
    expect(bad.status).toBe(400);
  });

  it('detail timeline: oldest first by time, then by audit id for the same instant (browser test: out of order)', async () => {
    const b = await insertBooking(w, 'court', 2, {
      date: dayIst(3),
      start: '18:00',
      end: '19:00',
      status: 'CONFIRMED',
    });
    const audit = (action: string, createdAt: string) =>
      AuditLog.create({
        societyId: w.sid,
        actorUserId: null,
        actorName: 'System',
        actorRole: 'system',
        supportGrantId: null,
        action,
        entityType: 'booking',
        entityId: String(b.id),
        entityLabel: b.bookingNo,
        before: null,
        after: null,
        reason: null,
        ip: null,
        userAgent: null,
        requestId: null,
        createdAt: new Date(createdAt),
      } as never);
    // inserted out of time order, two rows share one instant
    await audit('amenities.booking.confirmed', '2026-11-10T04:31:40.000Z');
    await audit('amenities.booking.created', '2026-11-10T04:31:05.000Z');
    await audit('amenities.booking.checked_in', '2026-11-10T04:31:40.000Z');
    const d = await w.chair('get', `/bookings/${b.id}`);
    expect(d.status).toBe(200);
    expect(d.body.data.timeline.map((t: { at: string }) => t.at)).toEqual([
      '2026-11-10T04:31:05.000Z',
      '2026-11-10T04:31:40.000Z',
      '2026-11-10T04:31:40.000Z',
    ]);
    expect(d.body.data.timeline.map((t: { label: string }) => t.label)).toEqual(
      ['amenities.booking.created', 'amenities.booking.confirmed', 'amenities.booking.checked_in'].map(
        timelineLabel,
      ),
    );
    const again = await w.chair('get', `/bookings/${b.id}`);
    expect(again.body.data.timeline).toEqual(d.body.data.timeline);
  });

  it('detail: no token, relations, timeline from audit, allowedActions by permission; a HELD/PAYMENT read runs syncPayment', async () => {
    const b = await insertBooking(w, 'court', 0, {
      date: dayIst(0),
      start: '10:00',
      end: '11:00',
      status: 'CONFIRMED',
    });
    setNow(new Date(b.startAt.getTime() + 5 * 60_000).toISOString());
    await w.chair('post', `/bookings/${b.id}/check-in`, { version: b.version });
    const d = await w.chair('get', `/bookings/${b.id}`);
    expect(d.status).toBe(200);
    expect(d.body.data).not.toHaveProperty('checkInToken');
    expect(d.body.data).toMatchObject({
      id: b.id,
      status: 'CHECKED_IN',
      amenity: { id: w.amenity.court, name: 'Badminton court' },
      unit: { id: w.units[0]!.id, label: w.units[0]!.label },
      bookedBy: { id: w.owners[0]!.userId, name: 'Owner 1' },
      invoice: null,
      deposit: null,
      approval: null,
      allowedActions: ['CHECK_OUT', 'RECORD_DAMAGE'],
    });
    expect(d.body.data.timeline).toEqual([
      expect.objectContaining({ label: 'Checked in', byName: 'Ops CHS PREMIUM' }),
    ]);
    const acc = await w.accountant('get', `/bookings/${b.id}`);
    expect(acc.body.data.allowedActions).toEqual([]);

    const held = await insertBooking(w, 'hall', 1, {
      date: dayIst(10),
      start: '10:00',
      end: '12:00',
      status: 'HELD',
    });
    const sync = vi.spyOn(lifecycle, 'syncPayment').mockImplementation(async (_c, id, t) => {
      const row = (await Booking.findByPk(id, { transaction: t }))!;
      await row.update(
        { status: 'CONFIRMED', holdReason: null, holdExpiresAt: null, version: row.version + 1 },
        { transaction: t },
      );
      return row;
    });
    const h = await w.chair('get', `/bookings/${held.id}`);
    expect(sync).toHaveBeenCalledTimes(1);
    expect(h.body.data.status).toBe('CONFIRMED');
    sync.mockRejectedValue(new Error('down'));
    const held2 = await insertBooking(w, 'hall', 1, {
      date: dayIst(11),
      start: '10:00',
      end: '12:00',
      status: 'HELD',
    });
    expect((await w.chair('get', `/bookings/${held2.id}`)).body.data.status).toBe('HELD'); // a failing sync never fails the read
  });

  it('export: CSV with the 8.10 columns, audit exported, no tokens; the 11th export within an hour is 429', async () => {
    await resetRateLimits();
    const r = await w.chair('get', `/bookings/export?from=${dayIst(20)}&to=${dayIst(20)}`);
    expect(r.status).toBe(200);
    expect(r.headers['content-type']).toContain('text/csv');
    const lines = r.text.trim().split('\r\n');
    expect(lines[0]).toBe(
      'Booking no,Amenity,Unit,Booked for,Booked by,Date,Slot,Status,Headcount,Fee,Invoice total,Credited,Deposit,Deposit status,Damage charged,Created at',
    );
    expect(lines).toHaveLength(4);
    expect(lines[1]).toContain('0.00');
    expect(await AuditLog.count({ where: { societyId: w.sid, action: 'amenities.booking.exported' } })).toBe(
      1,
    );
    expect((await w.accountant('get', '/bookings/export')).body.code).toBe('PERMISSION_DENIED');
    for (let i = 0; i < 9; i++) expect((await w.chair('get', '/bookings/export')).status).toBe(200);
    const limited = await w.chair('get', '/bookings/export');
    expect([limited.status, limited.body.code]).toEqual([429, 'RATE_LIMITED']);
  });
});

describe('8.11 resident bookings and 8.20 ICS', () => {
  it("lists UPCOMING and PAST for the caller's flat; detail adds the token, refund preview and damage; another flat is 404 (T18-27)", async () => {
    const up = await insertBooking(w, 'court', 2, {
      date: dayIst(8),
      start: '06:00',
      end: '07:00',
      status: 'CONFIRMED',
    });
    const past = await insertBooking(w, 'court', 2, {
      date: dayIst(-3),
      start: '06:00',
      end: '07:00',
      status: 'COMPLETED',
      damageStatus: 'PROPOSED',
      damageProposedPaise: 10_000,
      damageNote: 'Net torn',
    });
    const other = await insertBooking(w, 'court', 0, {
      date: dayIst(8),
      start: '07:00',
      end: '08:00',
      status: 'CONFIRMED',
    });
    const me = w.owners[2]!.c;
    const list = await me('get', '/me/bookings');
    expect(list.status).toBe(200);
    const ids = list.body.data.map((x: { id: number }) => x.id);
    expect(ids).toContain(up.id);
    expect(ids).not.toContain(past.id);
    expect(ids).not.toContain(other.id);
    expect(JSON.stringify(list.body)).not.toContain(up.checkInToken!);
    const pastList = await me('get', '/me/bookings?scope=PAST');
    expect(pastList.body.data.map((x: { id: number }) => x.id)).toContain(past.id);
    const d = await me('get', `/me/bookings/${up.id}`);
    expect(d.status).toBe(200);
    expect(d.body.data.checkInToken).toBe(up.checkInToken);
    expect(d.body.data.refundPreview).toEqual({ refundPct: '100.0000', creditPaise: 0 });
    expect(d.body.data.payable).toBeNull();
    expect(d.body.data).not.toHaveProperty('allowedActions');
    const pd = await me('get', `/me/bookings/${past.id}`);
    expect(pd.body.data).toMatchObject({
      checkInToken: null,
      refundPreview: null,
      damage: { status: 'PROPOSED', proposedPaise: 10_000, note: 'Net torn' },
    });
    const nf = await me('get', `/me/bookings/${other.id}`);
    expect([nf.status, nf.body.code]).toEqual([404, 'BOOKING_NOT_FOUND']);
    const unit = await me('get', `/me/bookings?unitId=${w.units[0]!.id}`);
    expect([unit.status, unit.body.code]).toEqual([404, 'UNIT_NOT_FOUND']);
  });

  it('ICS on Premium for CONFIRMED (409 otherwise); T18-29: 402 on Standard', async () => {
    const b = await insertBooking(w, 'court', 1, {
      date: dayIst(9),
      start: '06:00',
      end: '07:00',
      status: 'CONFIRMED',
    });
    const r = await w.owners[1]!.c('get', `/me/bookings/${b.id}/calendar.ics`);
    expect(r.status).toBe(200);
    expect(r.headers['content-type']).toContain('text/calendar');
    expect(r.text).toContain(`UID:booking-${b.id}@societyapp.in`);
    expect(r.text).toContain(`DTSTART:${b.startAt.toISOString().replace(/[-:]/g, '').replace('.000', '')}`);
    expect(r.text).toContain('SUMMARY:Badminton court · Ops CHS PREMIUM');
    expect(r.text).toContain('LOCATION:Clubhouse');
    const c = await insertBooking(w, 'court', 1, {
      date: dayIst(9),
      start: '07:00',
      end: '08:00',
      status: 'CANCELLED',
    });
    const bad = await w.owners[1]!.c('get', `/me/bookings/${c.id}/calendar.ics`);
    expect([bad.status, bad.body.code]).toEqual([409, 'INVALID_STATE']);
    const s = await insertBooking(std, 'court', 0, {
      date: dayIst(9),
      start: '06:00',
      end: '07:00',
      status: 'CONFIRMED',
    });
    const p = await std.owners[0]!.c('get', `/me/bookings/${s.id}/calendar.ics`);
    expect([p.status, p.body.code]).toEqual([402, 'FEATURE_NOT_IN_PLAN']);
    expect((await std.owners[0]!.c('get', `/me/bookings/${s.id}`)).status).toBe(200);
  });

  it("T18-26: another society's booking id is 404 on every 18.3 id route", async () => {
    const s = await insertBooking(std, 'court', 1, {
      date: dayIst(9),
      start: '08:00',
      end: '09:00',
      status: 'CONFIRMED',
    });
    expect((await w.chair('get', `/bookings/${s.id}`)).body.code).toBe('BOOKING_NOT_FOUND');
    for (const [path, body] of [
      ['check-in', { version: 1 }],
      ['check-out', { version: 1 }],
      ['no-show', { version: 1 }],
      ['damage', { amountPaise: 1000, note: 'Other society', version: 1 }],
      ['release-deposit', { reason: 'Other society', version: 1 }],
    ] as const)
      expect((await w.chair('post', `/bookings/${s.id}/${path}`, body)).status, path).toBe(404);
    const d = await w.fm(
      'post',
      `/bookings/${s.id}/damage/decide`,
      { decision: 'WAIVE', reason: 'Other society', version: 1 },
      { headers: { 'Idempotency-Key': '00000000-0000-4000-8000-0000000000aa' } },
    );
    expect(d.status).toBe(404);
    expect((await w.owners[0]!.c('get', `/me/bookings/${s.id}`)).status).toBe(404);
    expect((await w.owners[0]!.c('get', `/me/bookings/${s.id}/calendar.ics`)).status).toBe(404);
  });
});

describe('8.18 summary', () => {
  it('per amenity and totals; Standard has the revenue report', async () => {
    const date = dayIst(30);
    await insertBooking(w, 'terrace', 0, {
      date,
      start: '10:00',
      end: '13:00',
      status: 'COMPLETED',
      chargeTotalPaise: 177_000,
    });
    await insertBooking(w, 'terrace', 1, {
      date,
      start: '14:00',
      end: '16:00',
      status: 'CANCELLED',
      chargeTotalPaise: 177_000,
      creditedPaise: 88_500,
    });
    await insertBooking(w, 'terrace', 2, {
      date,
      start: '17:00',
      end: '19:00',
      status: 'NO_SHOW',
      damageChargedPaise: 0,
    });
    const r = await w.chair(
      'get',
      `/amenities/reports/summary?from=${date}&to=${date}&amenityId=${w.amenity.terrace}`,
    );
    expect(r.status).toBe(200);
    expect(r.body.data.rows).toEqual([
      {
        amenityId: w.amenity.terrace,
        name: 'Terrace hall',
        bookings: 3,
        completed: 1,
        cancelled: 1,
        noShows: 1,
        bookedHours: '5.0',
        feeBilledPaise: 177_000 + 88_500,
        creditedPaise: 88_500,
        damageChargedPaise: 0,
        depositsHeldPaise: 0,
      },
    ]);
    expect(r.body.data.totals).toMatchObject({ bookings: 3, bookedHours: '5.0' });
    const all = await w.chair('get', `/amenities/reports/summary?from=${date}&to=${date}`);
    expect(all.body.data.rows).toHaveLength(6);
    expect((await w.chair('get', '/amenities/reports/summary?from=2026-01-01&to=2027-06-01')).body.code).toBe(
      'RANGE_TOO_LARGE',
    );
    expect((await std.chair('get', `/amenities/reports/summary?from=${date}&to=${date}`)).status).toBe(200);
  });
});
