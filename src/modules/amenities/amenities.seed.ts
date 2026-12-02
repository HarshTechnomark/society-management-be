import { QueryTypes, type Transaction } from 'sequelize';
import { Amenity, AmenityRule, Booking, LocationNode, Society, sequelize } from '../../models';
import { now } from '../../lib/clock';
import type { Ctx } from '../../types/context';
import { nextNumber } from '../../utils/numberSequences';
import { request as approvalRequest } from '../approvals/approvals.public';
import {
  APPROVAL_TYPE,
  approvalCategoryKey,
  DEFAULT_RELATIONS,
  ENTITY,
  NUMBER_SERIES,
  type AmenityType,
  type BookingStatus,
} from './amenities.constants';
import {
  assertConfig,
  computePrice,
  gstEstimate,
  priceSnapshot,
  resolveTimes,
  validateAmenityConfig,
  validateRules,
} from './amenities.rules';
import { amenityConfigOf, newCheckInToken, rulesConfigOf, societyCtx } from './amenities.shared';
import { DEFAULT_TZ, addDaysYmd, fmtHm, todayIn } from './amenities.time';
import type { AmenityConfig, FixedSlot, OpeningHour, RulesConfig } from './amenities.types';

/**
 * Section 7.5 demo data (extends the demo society `sky-heights`; development only, idempotent: skipped when the society already has amenities).
 * Five amenities of the spec plus the "Terrace hall" of the prototype's second approval card, each validated by the pure rules (BR-18-4 … 7);
 * two PENDING_APPROVAL bookings sent to module 14 (the Approvals inbox cards); confirmed and completed gym and court bookings for the calendar.
 * `seedAmenitiesFor(societyId)` is the same for any society (used by the wiring test).
 */
export interface AmenitySeedReport {
  created: string[];
  skipped: string[];
}

const DAILY = [0, 1, 2, 3, 4, 5, 6];
const hours = (days: number[], open: string, close: string): OpeningHour[] =>
  days.map(day => ({ day, open, close }));
const hourly = (days: number[], from: number, to: number): FixedSlot[] =>
  Array.from({ length: to - from }, (_, i) => ({
    days,
    start: fmtHm((from + i) * 60),
    end: fmtHm((from + i + 1) * 60),
  }));

const NO_FIELDS = {
  fixedSlots: null,
  slotGranularityMinutes: null,
  minDurationMinutes: null,
  maxDurationMinutes: null,
  bufferMinutes: 0,
  checkInTime: null,
  checkOutTime: null,
  minNights: null,
  maxNights: null,
};
const BASE_RULES: RulesConfig = {
  eligibleRelations: [...DEFAULT_RELATIONS],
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

interface SeedAmenity {
  key: 'hall' | 'gym' | 'pool' | 'court' | 'guest' | 'terrace';
  name: string;
  amenityType: AmenityType;
  description: string;
  config: AmenityConfig;
  rules: RulesConfig;
}
export const SEED_AMENITIES: SeedAmenity[] = [
  {
    key: 'hall',
    name: 'Clubhouse hall',
    amenityType: 'PARTY_HALL',
    description: 'Air-conditioned hall for parties and meetings, seats 80.',
    config: {
      ...NO_FIELDS,
      capacity: 80,
      bookingMode: 'EXCLUSIVE',
      slotModel: 'FREE_DURATION',
      openingHours: hours(DAILY, '10:00', '23:00'),
      slotGranularityMinutes: 30,
      minDurationMinutes: 120,
      maxDurationMinutes: 360,
      bufferMinutes: 30,
    },
    rules: {
      ...BASE_RULES,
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
    },
  },
  {
    key: 'gym',
    name: 'Gym',
    amenityType: 'GYM',
    description: 'Cardio and weights. Hourly slots, 15 people at a time.',
    config: {
      ...NO_FIELDS,
      capacity: 15,
      bookingMode: 'SHARED',
      slotModel: 'FIXED_SLOTS',
      openingHours: hours(DAILY, '06:00', '21:00'),
      fixedSlots: [...hourly(DAILY, 6, 10), ...hourly(DAILY, 17, 21)],
    },
    rules: { ...BASE_RULES, checkInRequired: false, maxBookingsPerUnitPerWeek: 7, duesBlockExempt: true },
  },
  {
    key: 'pool',
    name: 'Swimming pool',
    amenityType: 'POOL',
    description: 'Hourly batches, Tuesday to Sunday. Guests pay per person.',
    config: {
      ...NO_FIELDS,
      capacity: 20,
      bookingMode: 'SHARED',
      slotModel: 'FIXED_SLOTS',
      openingHours: hours([0, 2, 3, 4, 5, 6], '07:00', '19:00'),
      fixedSlots: hourly([0, 2, 3, 4, 5, 6], 7, 19),
    },
    rules: {
      ...BASE_RULES,
      pricingModel: 'PER_SLOT',
      memberRatePaise: 0,
      guestBookingAllowed: true,
      guestRatePaise: 10_000,
      paymentMode: 'PAY_NOW',
      closedOnHolidays: true,
    },
  },
  {
    key: 'court',
    name: 'Badminton court',
    amenityType: 'COURT',
    description: 'Indoor court, one hour per booking.',
    config: {
      ...NO_FIELDS,
      capacity: 4,
      bookingMode: 'EXCLUSIVE',
      slotModel: 'FIXED_SLOTS',
      openingHours: hours(DAILY, '06:00', '22:00'),
      fixedSlots: hourly(DAILY, 6, 22),
    },
    rules: { ...BASE_RULES, maxBookingsPerUnitPerWeek: 3, waitlistEnabled: true },
  },
  {
    key: 'guest',
    name: 'Guest room',
    amenityType: 'GUEST_ROOM',
    description: 'Room for visiting family, up to 3 guests. Check-in 12:00, check-out 11:00.',
    config: {
      ...NO_FIELDS,
      capacity: 3,
      bookingMode: 'EXCLUSIVE',
      slotModel: 'NIGHTLY',
      openingHours: [],
      checkInTime: '12:00',
      checkOutTime: '11:00',
      minNights: 1,
      maxNights: 3,
    },
    rules: {
      ...BASE_RULES,
      eligibleRelations: ['OWNER', 'TENANT'],
      pricingModel: 'PER_SLOT',
      memberRatePaise: 120_000,
      paymentMode: 'PAY_NOW',
      depositPaise: 200_000,
    },
  },
  {
    key: 'terrace',
    name: 'Terrace hall',
    amenityType: 'TERRACE',
    description: 'Open terrace with a covered hall, for birthdays and small events.',
    config: {
      ...NO_FIELDS,
      capacity: 60,
      bookingMode: 'EXCLUSIVE',
      slotModel: 'FREE_DURATION',
      openingHours: hours(DAILY, '08:00', '22:00'),
      slotGranularityMinutes: 60,
      minDurationMinutes: 120,
      maxDurationMinutes: 480,
    },
    rules: {
      ...BASE_RULES,
      pricingModel: 'PER_SLOT',
      memberRatePaise: 150_000,
      paymentMode: 'PAY_NOW',
      requiresApproval: true,
    },
  },
];

interface Flat {
  unitId: number;
  userId: number;
  label: string;
}
/** Flats with an active owner who can sign in, in label order. */
async function ownerFlats(societyId: number, limit: number): Promise<Flat[]> {
  const rows = await sequelize.query<{ unitId: number; userId: number; label: string }>(
    `SELECT ur.unitId AS unitId, r.userId AS userId, u.label AS label
       FROM unit_residents ur
       JOIN residents r ON r.id = ur.residentId
       JOIN units u ON u.id = ur.unitId
      WHERE ur.societyId = ? AND ur.relation = 'OWNER' AND ur.toDate IS NULL AND r.userId IS NOT NULL AND r.status = 'ACTIVE'
        AND u.status = 'ACTIVE'
      ORDER BY u.label ASC LIMIT ${limit}`,
    { replacements: [societyId], type: QueryTypes.SELECT },
  );
  return rows.map(r => ({ unitId: Number(r.unitId), userId: Number(r.userId), label: r.label }));
}

interface SeedBooking {
  amenity: SeedAmenity['key'];
  flat: number;
  dayOffset: number;
  startTime: string;
  endTime: string;
  headcount: number;
  status: BookingStatus;
  purpose?: string;
}
const SEED_BOOKINGS: SeedBooking[] = [
  {
    amenity: 'hall',
    flat: 0,
    dayOffset: 6,
    startTime: '18:00',
    endTime: '22:00',
    headcount: 40,
    status: 'PENDING_APPROVAL',
    purpose: 'Diwali get-together',
  },
  {
    amenity: 'terrace',
    flat: 1,
    dayOffset: 9,
    startTime: '10:00',
    endTime: '14:00',
    headcount: 25,
    status: 'PENDING_APPROVAL',
    purpose: 'Birthday party',
  },
  {
    amenity: 'gym',
    flat: 0,
    dayOffset: 1,
    startTime: '07:00',
    endTime: '08:00',
    headcount: 1,
    status: 'CONFIRMED',
  },
  {
    amenity: 'gym',
    flat: 1,
    dayOffset: 1,
    startTime: '07:00',
    endTime: '08:00',
    headcount: 2,
    status: 'CONFIRMED',
  },
  {
    amenity: 'gym',
    flat: 2,
    dayOffset: 2,
    startTime: '18:00',
    endTime: '19:00',
    headcount: 1,
    status: 'CONFIRMED',
  },
  {
    amenity: 'gym',
    flat: 0,
    dayOffset: -1,
    startTime: '06:00',
    endTime: '07:00',
    headcount: 1,
    status: 'COMPLETED',
  },
  {
    amenity: 'court',
    flat: 1,
    dayOffset: 2,
    startTime: '18:00',
    endTime: '19:00',
    headcount: 4,
    status: 'CONFIRMED',
  },
  {
    amenity: 'court',
    flat: 2,
    dayOffset: 3,
    startTime: '07:00',
    endTime: '08:00',
    headcount: 2,
    status: 'CONFIRMED',
  },
  {
    amenity: 'court',
    flat: 0,
    dayOffset: -2,
    startTime: '19:00',
    endTime: '20:00',
    headcount: 2,
    status: 'COMPLETED',
  },
];

async function createAmenity(
  ctx: Ctx,
  societyId: number,
  locationNodeId: number,
  s: SeedAmenity,
  sortOrder: number,
  t: Transaction,
) {
  assertConfig(validateAmenityConfig(s.config));
  assertConfig(validateRules(s.rules, s.config));
  const a = await Amenity.create(
    {
      societyId,
      name: s.name,
      amenityType: s.amenityType,
      description: s.description,
      locationNodeId,
      coverPhotoFileId: null,
      ...s.config,
      status: 'ACTIVE',
      inactiveReason: null,
      sortOrder,
      createdBy: ctx.user?.id ?? null,
      updatedBy: null,
    },
    { transaction: t },
  );
  const r = await AmenityRule.create(
    { societyId, amenityId: a.id, ...s.rules, createdBy: ctx.user?.id ?? null, updatedBy: null },
    { transaction: t },
  );
  return { a, r };
}

/** 7.5 for one society (idempotent). Bookings need flats with an owner who can sign in; without them only the catalogue is created. */
export async function seedAmenitiesFor(societyId: number): Promise<AmenitySeedReport> {
  const report: AmenitySeedReport = { created: [], skipped: [] };
  if (await Amenity.count({ where: { societyId }, paranoid: false })) {
    report.skipped.push('society already has amenities');
    return report;
  }
  const node =
    (await LocationNode.findOne({ where: { societyId, status: 'ACTIVE', name: 'Clubhouse' } })) ??
    (await LocationNode.findOne({ where: { societyId, status: 'ACTIVE' }, order: [['id', 'ASC']] }));
  if (!node) {
    report.skipped.push('no active location node');
    return report;
  }
  const ctx = await societyCtx(societyId, 'seed-amenities');
  const tz = ctx.society?.timezone || DEFAULT_TZ;
  const made = await sequelize.transaction(async t => {
    const out = new Map<SeedAmenity['key'], { a: Amenity; r: AmenityRule }>();
    let i = 0;
    for (const s of SEED_AMENITIES)
      out.set(s.key, await createAmenity(ctx, societyId, node.id!, s, (i += 10), t));
    return out;
  });
  report.created.push(`${made.size} amenities`);

  const flats = await ownerFlats(societyId, 3);
  if (flats.length < 3) {
    report.skipped.push('bookings: fewer than 3 flats with an owner login');
    return report;
  }
  const today = todayIn(now(), tz);
  let n = 0;
  for (const sb of SEED_BOOKINGS) {
    const { a, r } = made.get(sb.amenity)!;
    const flat = flats[sb.flat]!;
    const cfg = amenityConfigOf(a);
    const rules = rulesConfigOf(r);
    const date = addDaysYmd(today, sb.dayOffset);
    try {
      await sequelize.transaction(async t => {
        const times = resolveTimes(cfg, { date, startTime: sb.startTime, endTime: sb.endTime }, tz);
        const price = computePrice(cfg, rules, times, {
          isForGuests: false,
          headcount: sb.headcount,
          bookedFor: 'UNIT',
          holidays: new Set(),
        });
        const confirmed = sb.status === 'CONFIRMED' || sb.status === 'COMPLETED';
        const b = await Booking.create(
          {
            societyId,
            bookingNo: await nextNumber(societyId, NUMBER_SERIES, { transaction: t }),
            amenityId: a.id,
            bookedFor: 'UNIT',
            unitId: flat.unitId,
            bookedByUserId: flat.userId,
            bookerRelation: 'OWNER',
            purpose: sb.purpose ?? null,
            headcount: sb.headcount,
            localDate: times.localDate,
            startAt: times.startAt,
            endAt: times.endAt,
            blockEndAt: times.blockEndAt,
            nights: times.nights,
            slotLabel: times.slotLabel,
            isExclusive: cfg.bookingMode === 'EXCLUSIVE',
            status: sb.status,
            pricingModel: rules.pricingModel,
            rateType: price.rateType,
            ratePaise: price.ratePaise,
            baseFeePaise: price.baseFeePaise,
            surchargePaise: price.surchargePaise,
            feePaise: price.feePaise,
            depositPaise: rules.depositPaise,
            paymentMode: rules.paymentMode,
            priceSnapshot: priceSnapshot(price, rules, gstEstimate(price.feePaise, false)),
            checkInToken: sb.status === 'CONFIRMED' ? newCheckInToken() : null,
            paidAt: confirmed && price.feePaise > 0 ? times.startAt : null,
            completedAt: sb.status === 'COMPLETED' ? times.endAt : null,
            createdBy: flat.userId,
            updatedBy: null,
          },
          { transaction: t },
        );
        if (sb.status === 'PENDING_APPROVAL') {
          const owner: Ctx = {
            ...ctx,
            user: {
              id: flat.userId,
              name: null,
              mobile: null,
              email: null,
              platformRoleId: null,
              status: 'ACTIVE',
            },
            actorRoleKey: 'owner',
            unitIds: [flat.unitId],
            unitLinks: [{ unitId: flat.unitId, relation: 'OWNER' }],
          };
          const req = await approvalRequest(
            owner,
            {
              type: APPROVAL_TYPE,
              entityType: ENTITY.booking,
              entityId: b.id,
              title: `${a.name} for ${flat.label}`,
              amountPaise: price.feePaise,
              unitId: flat.unitId,
              categoryKey: approvalCategoryKey(a.id),
              payload: {
                amenityName: a.name,
                unitLabel: flat.label,
                localDate: times.localDate,
                slotLabel: times.slotLabel,
                purpose: sb.purpose ?? null,
                feePaise: price.feePaise,
              },
              expiresAt: times.startAt,
            },
            t,
          );
          await b.update({ approvalRequestId: req.id }, { transaction: t });
        }
      });
      n += 1;
    } catch (err) {
      report.skipped.push(`booking ${sb.amenity} ${date} ${sb.startTime}: ${(err as Error).message}`);
    }
  }
  report.created.push(`${n} bookings`);
  return report;
}

/** 7.5 for the demo society `sky-heights` (development only). */
export async function seedAmenitiesDemo(): Promise<AmenitySeedReport> {
  if (process.env.NODE_ENV === 'production') return { created: [], skipped: ['production'] };
  const society = await Society.findOne({ where: { slug: 'sky-heights' } });
  if (!society) return { created: [], skipped: ['sky-heights missing'] };
  return seedAmenitiesFor(society.id!);
}
