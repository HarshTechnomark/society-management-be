import { z } from 'zod';
import {
  AMENITY_STATUSES,
  AMENITY_TYPES,
  BLACKOUT_KINDS,
  BOOKING_MODES,
  BOOKING_STATUSES,
  LIMITS,
  PAYMENT_MODES,
  PRICING_MODELS,
  RELATIONS,
  SLOT_MODELS,
} from './amenities.constants';
import { isYmd } from './amenities.time';

/**
 * Zod schemas of part 18.1 (spec 8.1 to 8.7, 8.19). Bodies and queries are `.strict()`. Field shapes and ranges give `400 VALIDATION_FAILED`;
 * the cross-field rules of BR-18-3 … BR-18-7 are checked by the service (`422 AMENITY_CONFIG_INVALID`).
 */
const idStr = z
  .string()
  .regex(/^[1-9]\d{0,18}$/, 'Not a valid id')
  .transform(Number);
const idNum = z.number().int().positive();
const version = z.number().int().min(1);
const bool = z.enum(['true', 'false']).transform(v => v === 'true');
const ymd = z.string().refine(isYmd, 'Use YYYY-MM-DD');
const HM = /^([01]\d|2[0-3]):[0-5]\d$/;
const hm = z.string().regex(HM, 'Use HH:mm');
const hm24 = z.string().refine(v => HM.test(v) || v === '24:00', 'Use HH:mm (or 24:00)');
const pct = z.string().regex(/^\d{1,3}\.\d{4}$/, 'Use 0.0000');
// eslint-disable-next-line no-control-regex
const NO_CONTROL = /^[^\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]*$/;
const text = (min: number, max: number) => z.string().trim().min(min).max(max).regex(NO_CONTROL);
const paise = z.number().int().min(0).max(LIMITS.rateMaxPaise);
const isoDate = z
  .string()
  .datetime({ offset: true })
  .transform(v => new Date(v));
/** One value or a repeated query key → array. */
const many = <T extends z.ZodTypeAny>(item: T, max: number) =>
  z
    .union([item, z.array(item)])
    .transform(v => (Array.isArray(v) ? v : [v]) as z.output<T>[])
    .refine(v => v.length <= max, `At most ${max}`);

export const idParam = z.object({ id: idStr }).strict();

const fixedSlot = z
  .object({
    days: z.array(z.number().int().min(0).max(6)).min(1).max(7),
    start: hm,
    end: hm24,
    label: z.string().trim().min(1).max(LIMITS.slotLabelMax).nullable().optional(),
  })
  .strict()
  .refine(s => new Set(s.days).size === s.days.length, { message: 'Each weekday once', path: ['days'] });
const openingHour = z.object({ day: z.number().int().min(0).max(6), open: hm, close: hm24 }).strict();

/** The catalogue fields of 8.2 (nullable where a slot model does not use them, so PATCH can clear them). */
const catalogueFields = {
  name: text(LIMITS.nameMin, LIMITS.nameMax),
  amenityType: z.enum(AMENITY_TYPES),
  description: z.string().trim().max(LIMITS.descriptionMax).regex(NO_CONTROL).nullable(),
  locationNodeId: idNum,
  coverPhotoFileId: idNum.nullable(),
  capacity: z.number().int().min(LIMITS.capacityMin).max(LIMITS.capacityMax),
  bookingMode: z.enum(BOOKING_MODES),
  slotModel: z.enum(SLOT_MODELS),
  fixedSlots: z.array(fixedSlot).min(LIMITS.fixedSlotsMin).max(LIMITS.fixedSlotsMax).nullable(),
  openingHours: z
    .array(openingHour)
    .max(7)
    .refine(a => new Set(a.map(h => h.day)).size === a.length, 'Each weekday once'),
  slotGranularityMinutes: z.union([z.literal(15), z.literal(30), z.literal(60)]).nullable(),
  minDurationMinutes: z.number().int().min(LIMITS.durationMin).max(LIMITS.durationMax).nullable(),
  maxDurationMinutes: z.number().int().min(LIMITS.durationMin).max(LIMITS.durationMax).nullable(),
  bufferMinutes: z.number().int().min(0).max(LIMITS.bufferMax),
  checkInTime: hm.nullable(),
  checkOutTime: hm.nullable(),
  minNights: z.number().int().min(LIMITS.nightsMin).max(LIMITS.nightsMax).nullable(),
  maxNights: z.number().int().min(LIMITS.nightsMin).max(LIMITS.nightsMax).nullable(),
  sortOrder: z.number().int().min(0).max(LIMITS.sortOrderMax),
};

/** 8.3 rules body (without `version`). */
const rulesFields = {
  eligibleRelations: z
    .array(z.enum(RELATIONS))
    .min(1)
    .max(3)
    .refine(a => new Set(a).size === a.length, 'Each relation once'),
  ownerOfRentedUnitCanBook: z.boolean(),
  minNoticeMinutes: z.number().int().min(0).max(LIMITS.noticeMaxMinutes),
  maxAdvanceDays: z.number().int().min(LIMITS.advanceDaysMin).max(LIMITS.advanceDaysMax),
  maxBookingsPerUnitPerWeek: z.number().int().min(1).max(LIMITS.perWeekMax).nullable(),
  maxBookingsPerUnitPerMonth: z.number().int().min(1).max(LIMITS.perMonthMax).nullable(),
  maxActiveBookingsPerUnit: z.number().int().min(1).max(LIMITS.activeMax).nullable(),
  maxHeadcountPerBooking: z.number().int().min(1).max(LIMITS.capacityMax).nullable(),
  closedOnHolidays: z.boolean(),
  pricingModel: z.enum(PRICING_MODELS),
  memberRatePaise: paise,
  guestBookingAllowed: z.boolean(),
  guestRatePaise: paise,
  weekendSurchargePct: pct,
  paymentMode: z.enum(PAYMENT_MODES),
  depositPaise: z.number().int().min(0).max(LIMITS.depositMaxPaise),
  requiresApproval: z.boolean(),
  checkInRequired: z.boolean(),
  waitlistEnabled: z.boolean(),
  cancellationTiers: z
    .array(
      z.object({ minHoursBefore: z.number().int().min(0).max(LIMITS.tierHoursMax), refundPct: pct }).strict(),
    )
    .min(LIMITS.tiersMin)
    .max(LIMITS.tiersMax),
  cancelCutoffMinutes: z.number().int().min(0).max(LIMITS.cutoffMaxMinutes),
  duesBlockExempt: z.boolean(),
  termsText: z.string().trim().max(LIMITS.termsMax).nullable(),
};
export const rulesBody = z.object(rulesFields).strict();
export type RulesBody = z.infer<typeof rulesBody>;

const c = catalogueFields;
export const createBody = z
  .object({
    name: c.name,
    amenityType: c.amenityType,
    description: c.description.optional(),
    locationNodeId: c.locationNodeId,
    coverPhotoFileId: c.coverPhotoFileId.optional(),
    capacity: c.capacity,
    bookingMode: c.bookingMode,
    slotModel: c.slotModel,
    fixedSlots: c.fixedSlots.optional(),
    openingHours: c.openingHours,
    slotGranularityMinutes: c.slotGranularityMinutes.optional(),
    minDurationMinutes: c.minDurationMinutes.optional(),
    maxDurationMinutes: c.maxDurationMinutes.optional(),
    bufferMinutes: c.bufferMinutes.optional(),
    checkInTime: c.checkInTime.optional(),
    checkOutTime: c.checkOutTime.optional(),
    minNights: c.minNights.optional(),
    maxNights: c.maxNights.optional(),
    sortOrder: c.sortOrder.optional(),
    rules: rulesBody,
  })
  .strict();
export type CreateBody = z.infer<typeof createBody>;

export const patchBody = z
  .object({
    name: c.name.optional(),
    amenityType: c.amenityType.optional(),
    description: c.description.optional(),
    locationNodeId: c.locationNodeId.optional(),
    coverPhotoFileId: c.coverPhotoFileId.optional(),
    capacity: c.capacity.optional(),
    bookingMode: c.bookingMode.optional(),
    slotModel: c.slotModel.optional(),
    fixedSlots: c.fixedSlots.optional(),
    openingHours: c.openingHours.optional(),
    slotGranularityMinutes: c.slotGranularityMinutes.optional(),
    minDurationMinutes: c.minDurationMinutes.optional(),
    maxDurationMinutes: c.maxDurationMinutes.optional(),
    bufferMinutes: c.bufferMinutes.optional(),
    checkInTime: c.checkInTime.optional(),
    checkOutTime: c.checkOutTime.optional(),
    minNights: c.minNights.optional(),
    maxNights: c.maxNights.optional(),
    sortOrder: c.sortOrder.optional(),
    version,
  })
  .strict();
export type PatchBody = z.infer<typeof patchBody>;

export const putRulesBody = rulesBody.extend({ version }).strict();
export type PutRulesBody = z.infer<typeof putRulesBody>;

export const statusBody = z
  .object({
    status: z.enum(AMENITY_STATUSES),
    reason: text(LIMITS.inactiveReasonMin, LIMITS.inactiveReasonMax).optional(),
    version,
  })
  .strict()
  .refine(b => b.status !== 'INACTIVE' || !!b.reason, {
    message: 'Give a reason (5 to 300 characters)',
    path: ['reason'],
  });
export const versionBody = z.object({ version }).strict();

export const listQuery = z
  .object({
    status: z.enum(AMENITY_STATUSES).optional(),
    amenityType: z.enum(AMENITY_TYPES).optional(),
    q: z.string().trim().min(1).max(80).optional(),
    page: z.coerce.number().int().min(1).default(1),
    limit: z.coerce.number().int().min(1).max(100).default(20),
    sortBy: z.enum(['sortOrder', 'name', 'createdAt']).default('sortOrder'),
    sortOrder: z.enum(['asc', 'desc']).optional(),
  })
  .strict();
export type ListQuery = z.infer<typeof listQuery>;

export const meListQuery = z.object({ unitId: idStr.optional() }).strict();

// ------------------------------------------------------------------ 8.5 availability, 8.6 calendar
export const availabilityQuery = z
  .object({
    from: ymd.optional(),
    days: z.coerce.number().int().min(1).max(LIMITS.availabilityNightlyDaysMax).optional(),
    unitId: idStr.optional(),
  })
  .strict();
export type AvailabilityQuery = z.infer<typeof availabilityQuery>;
export const adminAvailabilityQuery = availabilityQuery.omit({ unitId: true }).strict();

export const calendarQuery = z
  .object({
    from: ymd,
    to: ymd,
    amenityId: many(idStr, LIMITS.calendarMaxAmenities).optional(),
    status: many(z.enum(BOOKING_STATUSES), BOOKING_STATUSES.length).optional(),
  })
  .strict();
export type CalendarQuery = z.infer<typeof calendarQuery>;

// ------------------------------------------------------------------ 8.7 blackouts
export const blackoutListQuery = z
  .object({
    amenityId: idStr.optional(),
    all: bool.optional(),
    from: ymd.optional(),
    to: ymd.optional(),
    page: z.coerce.number().int().min(1).default(1),
    limit: z.coerce.number().int().min(1).max(100).default(20),
    sortBy: z.enum(['startAt']).default('startAt'),
    sortOrder: z.enum(['asc', 'desc']).default('asc'),
  })
  .strict();
export type BlackoutListQuery = z.infer<typeof blackoutListQuery>;

export const blackoutCreateBody = z
  .object({
    amenityId: idNum.nullable(),
    kind: z.enum(BLACKOUT_KINDS),
    title: text(LIMITS.blackoutTitleMin, LIMITS.blackoutTitleMax),
    startAt: isoDate,
    endAt: isoDate,
    cancelExisting: z.boolean(),
  })
  .strict();
export type BlackoutCreateBody = z.infer<typeof blackoutCreateBody>;

export const blackoutPatchBody = z
  .object({
    title: text(LIMITS.blackoutTitleMin, LIMITS.blackoutTitleMax).optional(),
    endAt: isoDate.optional(),
    version,
  })
  .strict();
export type BlackoutPatchBody = z.infer<typeof blackoutPatchBody>;

export const catalogueSchemas = {
  idParam,
  list: listQuery,
  create: createBody,
  patch: patchBody,
  rules: putRulesBody,
  status: statusBody,
  version: versionBody,
  meList: meListQuery,
  availability: availabilityQuery,
  adminAvailability: adminAvailabilityQuery,
  calendar: calendarQuery,
  blackoutList: blackoutListQuery,
  blackoutCreate: blackoutCreateBody,
  blackoutPatch: blackoutPatchBody,
};
