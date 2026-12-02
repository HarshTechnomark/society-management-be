import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import { AmenityBlackout } from '../../../src/models';
import { setNow } from '../../../src/lib/clock';
import { ReadTimeoutError } from '../../../src/modules/billing/billing.public';
import { amenityReports } from '../../../src/modules/amenities/amenities.public';
import { amenityPortCalls } from '../../../src/modules/amenities/amenities.ports';
import { staffCheckIn } from '../../../src/modules/amenities/amenities.ops.service';
import { bookingSummary, hoursText, pct2 } from '../../../src/modules/amenities/amenities.reports.service';
import { resetAmenities } from '../../helpers/amenities';
import { insertBooking, ist, opsWorld, type OpsWorld } from '../../helpers/amenities-ops';

let w: OpsWorld;
beforeAll(async () => {
  await resetAmenities();
  w = await opsWorld('PREMIUM', { staff: false });
}, 240_000);
afterEach(() => setNow('2026-11-10T04:30:00Z'));

describe('pure formatting', () => {
  it('rounds hours and percentages half-up', () => {
    expect(pct2(10, 127)).toBe('7.87');
    expect(pct2(1, 8)).toBe('12.50');
    expect(pct2(1, 0)).toBe('0.00');
    expect(hoursText(600, 2)).toBe('10.00');
    expect(hoursText(95, 1)).toBe('1.6');
  });
});

describe('8.22 amenityReports.utilisation (T18-36)', () => {
  it('10 booked hall hours of 130 open hours minus a 3-hour blackout = 7.87 %, 1 no-show of 4 = 25.00 %, revenue in paise', async () => {
    const fee = { chargeTotalPaise: 100_000 };
    await insertBooking(w, 'hall', 0, {
      date: '2026-10-20',
      start: '10:00',
      end: '13:00',
      status: 'COMPLETED',
      ...fee,
    });
    await insertBooking(w, 'hall', 1, {
      date: '2026-10-21',
      start: '10:00',
      end: '13:00',
      status: 'COMPLETED',
      ...fee,
    });
    await insertBooking(w, 'hall', 2, {
      date: '2026-10-22',
      start: '18:00',
      end: '20:00',
      status: 'NO_SHOW',
      ...fee,
    });
    await insertBooking(w, 'hall', 0, {
      date: '2026-10-23',
      start: '14:00',
      end: '16:00',
      status: 'COMPLETED',
      ...fee,
      damageChargedPaise: 20_000,
      damageProposedPaise: 20_000,
      damageStatus: 'CHARGED',
    });
    await insertBooking(w, 'hall', 1, {
      date: '2026-10-24',
      start: '14:00',
      end: '16:00',
      status: 'CANCELLED',
      chargeTotalPaise: 100_000,
      creditedPaise: 50_000,
    });
    await AmenityBlackout.create({
      societyId: w.sid,
      amenityId: w.amenity.hall,
      kind: 'MAINTENANCE',
      title: 'AC service',
      startAt: ist('2026-10-25', '12:00'),
      endAt: ist('2026-10-25', '15:00'),
      createdBy: null,
      updatedBy: null,
    } as never);
    const r = await amenityReports.utilisation(
      w.sid,
      { from: '2026-10-20', to: '2026-10-29', amenityId: w.amenity.hall, groupBy: 'AMENITY' },
      { deadlineMs: 10_000 },
    );
    expect(r.total).toBe(1);
    expect(r.rows[0]).toEqual({
      amenityId: w.amenity.hall,
      amenityName: 'Clubhouse hall',
      period: null,
      bookedSlots: 20, // 30-minute units
      availableSlots: 254,
      bookedHours: '10.00',
      availableHours: '127.00',
      utilisationPct: '7.87',
      bookings: 4,
      noShows: 1,
      noShowRatePct: '25.00',
      revenuePaise: 400_000 + 20_000 + 50_000,
    });
    expect(r.totals).toMatchObject({ utilisationPct: '7.87', noShowRatePct: '25.00', revenuePaise: 470_000 });

    const byMonth = await amenityReports.utilisation(
      w.sid,
      { from: '2026-10-29', to: '2026-11-01', amenityId: w.amenity.hall, groupBy: 'MONTH' },
      { deadlineMs: 10_000 },
    );
    expect(byMonth.rows.map(x => [x.period, x.availableHours])).toEqual([
      ['2026-10', '39.00'],
      ['2026-11', '13.00'],
    ]);
  });

  it('SHARED fixed slots count capacity × slots and headcount', async () => {
    await insertBooking(w, 'gym', 2, {
      date: '2026-10-20',
      start: '06:00',
      end: '07:00',
      status: 'COMPLETED',
      headcount: 2,
    });
    const r = await amenityReports.utilisation(
      w.sid,
      { from: '2026-10-20', to: '2026-10-20', amenityId: w.amenity.gym, groupBy: 'AMENITY' },
      { deadlineMs: 10_000 },
    );
    expect(r.rows[0]).toMatchObject({
      availableSlots: 120,
      bookedSlots: 2,
      availableHours: '120.00',
      utilisationPct: '1.67',
    });
  });

  it('a deadline of 1 ms throws ReadTimeoutError; a range over 366 days is RANGE_TOO_LARGE', async () => {
    await expect(
      amenityReports.utilisation(
        w.sid,
        { from: '2026-01-01', to: '2026-12-31', groupBy: 'MONTH' },
        { deadlineMs: 1 },
      ),
    ).rejects.toBeInstanceOf(ReadTimeoutError);
    await expect(
      amenityReports.utilisation(
        w.sid,
        { from: '2026-01-01', to: '2027-03-01', groupBy: 'AMENITY' },
        { deadlineMs: 1000 },
      ),
    ).rejects.toMatchObject({ code: 'RANGE_TOO_LARGE' });
  });

  it('a booking write calls reportsCache.touch once, after commit; a failed write does not', async () => {
    const b = await insertBooking(w, 'court', 0, {
      date: '2026-11-10',
      start: '10:10',
      end: '11:10',
      status: 'CONFIRMED',
    });
    const touches = () => amenityPortCalls.filter(c => c.fn === 'reports.touch').length;
    const before = touches();
    await expect(staffCheckIn(w.admin, b.id, { version: b.version + 1 })).rejects.toMatchObject({
      code: 'STALE_VERSION',
    });
    expect(touches()).toBe(before);
    await staffCheckIn(w.admin, b.id, { version: b.version });
    expect(touches()).toBe(before + 1);
    expect(amenityPortCalls.filter(c => c.fn === 'reports.touch').at(-1)!.input).toEqual({
      societyId: w.sid,
      area: 'amenities',
    });
  });
});

describe('8.18 summary (service)', () => {
  it('sums the hall rows of the T18-36 range', async () => {
    const r = await bookingSummary(w.sid, {
      from: '2026-10-20',
      to: '2026-10-29',
      amenityId: w.amenity.hall,
    });
    expect(r.rows[0]).toMatchObject({
      bookings: 5,
      completed: 3,
      cancelled: 1,
      noShows: 1,
      bookedHours: '10.0',
      feeBilledPaise: 450_000,
      creditedPaise: 50_000,
      damageChargedPaise: 20_000,
    });
  });
});
