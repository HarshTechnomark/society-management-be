import type { Transaction } from 'sequelize';
import { Amenity, type Booking } from '../../models';
import { firstName, unitLabels, userNames } from './amenities.shared';
import type { BookingDto, BookingSummaryDto, GateBookingDto } from './amenities.types';

/**
 * Booking DTO builders shared by every part (8.9 short booking, 8.22 summaries, 8.21 gate rows). None of them carries `checkInToken`: only the
 * resident detail route (`/me/bookings/:id`, part 18.3) adds it, for `CONFIRMED` and `CHECKED_IN`. Readers take the caller's `t` inside a
 * transaction and never run queries in parallel on it.
 */
const iso = (d: Date | null): string | null => (d ? d.toISOString() : null);

async function amenityNames(societyId: number, ids: number[], t?: Transaction): Promise<Map<number, string>> {
  const want = [...new Set(ids)];
  if (!want.length) return new Map();
  const rows = await Amenity.findAll({
    where: { societyId, id: want },
    attributes: ['id', 'name'],
    paranoid: false,
    transaction: t,
  });
  return new Map(rows.map(r => [r.id, r.name]));
}

/** 8.9 `booking` (short form) for several rows of one society. */
export async function bookingDtos(
  societyId: number,
  rows: Booking[],
  t?: Transaction,
): Promise<BookingDto[]> {
  const names = await amenityNames(
    societyId,
    rows.map(r => r.amenityId),
    t,
  );
  const labels = await unitLabels(
    societyId,
    rows.map(r => r.unitId),
    t,
  );
  return rows.map(b => ({
    id: b.id,
    bookingNo: b.bookingNo,
    status: b.status,
    holdReason: b.holdReason ?? null,
    holdExpiresAt: iso(b.holdExpiresAt ?? null),
    amenityId: b.amenityId,
    amenityName: names.get(b.amenityId) ?? '',
    bookedFor: b.bookedFor,
    unitId: b.unitId,
    unitLabel: b.unitId ? (labels.get(b.unitId) ?? null) : null,
    localDate: b.localDate,
    slotLabel: b.slotLabel,
    startAt: b.startAt.toISOString(),
    endAt: b.endAt.toISOString(),
    headcount: b.headcount,
    feePaise: Number(b.feePaise),
    chargeTotalPaise: Number(b.chargeTotalPaise),
    depositPaise: Number(b.depositPaise),
    depositStatus: b.depositStatus,
    damageStatus: b.damageStatus,
    version: b.version,
  }));
}
export const bookingDto = async (societyId: number, row: Booking, t?: Transaction): Promise<BookingDto> =>
  (await bookingDtos(societyId, [row], t))[0]!;

/** 8.22 `bookings.upcomingForUnits` items. */
export async function summaryDtos(societyId: number, rows: Booking[]): Promise<BookingSummaryDto[]> {
  const names = await amenityNames(
    societyId,
    rows.map(r => r.amenityId),
  );
  return rows.map(b => ({
    id: b.id,
    bookingNo: b.bookingNo,
    amenityId: b.amenityId,
    amenityName: names.get(b.amenityId) ?? '',
    unitId: b.unitId,
    localDate: b.localDate,
    slotLabel: b.slotLabel,
    startAt: b.startAt.toISOString(),
    endAt: b.endAt.toISOString(),
    status: b.status,
    holdExpiresAt: iso(b.holdExpiresAt ?? null),
  }));
}

/** 8.21 gate rows: unit label, amenity, time, headcount, booker first name; never amounts or the token (BR-18-45). */
export async function gateDtos(
  societyId: number,
  rows: Booking[],
  t?: Transaction,
): Promise<GateBookingDto[]> {
  const names = await amenityNames(
    societyId,
    rows.map(r => r.amenityId),
    t,
  );
  const labels = await unitLabels(
    societyId,
    rows.map(r => r.unitId),
    t,
  );
  const people = await userNames(
    rows.map(r => r.bookedByUserId),
    t,
  );
  return rows.map(b => ({
    id: b.id,
    bookingNo: b.bookingNo,
    amenityName: names.get(b.amenityId) ?? '',
    unitLabel: b.unitId ? (labels.get(b.unitId) ?? null) : null,
    bookerFirstName: firstName(people.get(b.bookedByUserId)),
    slotLabel: b.slotLabel,
    startAt: b.startAt.toISOString(),
    endAt: b.endAt.toISOString(),
    headcount: b.headcount,
    status: b.status,
  }));
}
