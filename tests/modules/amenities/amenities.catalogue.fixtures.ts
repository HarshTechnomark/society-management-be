import { randomUUID } from 'node:crypto';
import { Booking } from '../../../src/models';
import type { BookingStatus } from '../../../src/modules/amenities/amenities.constants';
import { localToUtc, parseHm } from '../../../src/modules/amenities/amenities.time';

/** Part 18.1 test fixtures: request bodies and raw booking rows (booking creation itself is part 18.2). */

export const FREE_RULES = {
  eligibleRelations: ['OWNER', 'TENANT', 'FAMILY'],
  ownerOfRentedUnitCanBook: false,
  minNoticeMinutes: 120,
  maxAdvanceDays: 60,
  maxBookingsPerUnitPerWeek: null,
  maxBookingsPerUnitPerMonth: null,
  maxActiveBookingsPerUnit: null,
  maxHeadcountPerBooking: null,
  closedOnHolidays: false,
  pricingModel: 'FREE',
  memberRatePaise: 0,
  guestBookingAllowed: false,
  guestRatePaise: 0,
  weekendSurchargePct: '0.0000',
  paymentMode: 'NONE',
  depositPaise: 0,
  requiresApproval: false,
  checkInRequired: true,
  waitlistEnabled: false,
  cancellationTiers: [{ minHoursBefore: 0, refundPct: '100.0000' }],
  cancelCutoffMinutes: 0,
  duesBlockExempt: false,
  termsText: null,
};

export const HALL_RULES = {
  ...FREE_RULES,
  maxBookingsPerUnitPerMonth: 2,
  pricingModel: 'PER_HOUR',
  memberRatePaise: 150_000,
  guestBookingAllowed: true,
  guestRatePaise: 200_000,
  weekendSurchargePct: '20.0000',
  paymentMode: 'PAY_NOW',
  depositPaise: 500_000,
  requiresApproval: true,
  cancellationTiers: [
    { minHoursBefore: 72, refundPct: '100.0000' },
    { minHoursBefore: 24, refundPct: '50.0000' },
    { minHoursBefore: 0, refundPct: '0.0000' },
  ],
  cancelCutoffMinutes: 360,
  termsText: 'No loud music after 22:00.',
};

const DAILY = [0, 1, 2, 3, 4, 5, 6];
export const hallBody = (locationNodeId: number, o: Record<string, unknown> = {}) => ({
  name: 'Clubhouse hall',
  amenityType: 'PARTY_HALL',
  description: 'Seats 80',
  locationNodeId,
  capacity: 80,
  bookingMode: 'EXCLUSIVE',
  slotModel: 'FREE_DURATION',
  openingHours: DAILY.map(day => ({ day, open: '10:00', close: '23:00' })),
  slotGranularityMinutes: 30,
  minDurationMinutes: 120,
  maxDurationMinutes: 360,
  bufferMinutes: 30,
  rules: HALL_RULES,
  ...o,
});

export const gymBody = (locationNodeId: number, o: Record<string, unknown> = {}) => ({
  name: 'Gym',
  amenityType: 'GYM',
  locationNodeId,
  capacity: 15,
  bookingMode: 'SHARED',
  slotModel: 'FIXED_SLOTS',
  openingHours: DAILY.map(day => ({ day, open: '06:00', close: '22:00' })),
  fixedSlots: [6, 7, 8, 18, 19].map(h => ({
    days: DAILY,
    start: `${String(h).padStart(2, '0')}:00`,
    end: `${String(h + 1).padStart(2, '0')}:00`,
  })),
  rules: { ...FREE_RULES, minNoticeMinutes: 0, maxAdvanceDays: 7 },
  ...o,
});

export const guestRoomBody = (locationNodeId: number, o: Record<string, unknown> = {}) => ({
  name: 'Guest room',
  amenityType: 'GUEST_ROOM',
  locationNodeId,
  capacity: 3,
  bookingMode: 'EXCLUSIVE',
  slotModel: 'NIGHTLY',
  openingHours: [],
  checkInTime: '12:00',
  checkOutTime: '11:00',
  minNights: 1,
  maxNights: 5,
  rules: {
    ...FREE_RULES,
    pricingModel: 'PER_SLOT',
    memberRatePaise: 120_000,
    paymentMode: 'CHARGE_TO_UNIT',
  },
  ...o,
});

/** A raw booking row (statuses and times as given; `blockEndAt = endAt + buffer`). */
export async function insertBooking(o: {
  societyId: number;
  amenityId: number;
  unitId: number | null;
  userId: number;
  date: string;
  start: string;
  end: string;
  status?: BookingStatus;
  headcount?: number;
  bufferMinutes?: number;
  exclusive?: boolean;
  bookedFor?: 'UNIT' | 'SOCIETY';
  nights?: number | null;
}): Promise<Booking> {
  const startAt = localToUtc(o.date, parseHm(o.start))!;
  const endAt = o.nights
    ? localToUtc(addDays(o.date, o.nights), parseHm(o.end))!
    : localToUtc(o.date, parseHm(o.end))!;
  return Booking.create({
    societyId: o.societyId,
    bookingNo: `BKG/T/${randomUUID().slice(0, 8)}`,
    amenityId: o.amenityId,
    bookedFor: o.bookedFor ?? (o.unitId ? 'UNIT' : 'SOCIETY'),
    unitId: o.unitId,
    bookedByUserId: o.userId,
    bookerRelation: o.unitId ? 'OWNER' : 'STAFF',
    isAdminBooking: !o.unitId,
    headcount: o.headcount ?? 1,
    localDate: o.date,
    startAt,
    endAt,
    blockEndAt: new Date(endAt.getTime() + (o.bufferMinutes ?? 0) * 60_000),
    nights: o.nights ?? null,
    slotLabel: o.nights ? `${o.nights} nights` : `${o.start}–${o.end}`,
    isExclusive: o.exclusive ?? true,
    status: o.status ?? 'CONFIRMED',
    pricingModel: 'FREE',
    paymentMode: 'NONE',
    priceSnapshot: {
      units: 1,
      unitLabel: 'booking',
      surchargePct: '0.0000',
      surchargeUnits: 0,
      cancellationTiers: [{ minHoursBefore: 0, refundPct: '100.0000' }],
      cancelCutoffMinutes: 0,
      gstEstimatePaise: 0,
    },
    createdBy: o.userId,
    updatedBy: null,
  } as never);
}

function addDays(ymd: string, n: number): string {
  const d = new Date(`${ymd}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}
