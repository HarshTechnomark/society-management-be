import type {
  AmenityStatus,
  AmenityType,
  BlackoutKind,
  BookedFor,
  BookerRelation,
  BookingDepositStatus,
  BookingMode,
  BookingStatus,
  BusyKind,
  DamageStatus,
  EligibleRelation,
  HoldReason,
  PaymentMode,
  PricingModel,
  RateType,
  SlotModel,
  SlotState,
} from './amenities.constants';

/** Shapes shared by the foundation and the parts (section 7 JSON columns, rule inputs, DTOs of sections 8.5, 8.8, 8.9 and 8.22). */

// ------------------------------------------------------------------ JSON columns (7.1, 7.2, 7.4)
/** BR-18-4 fixed slot. `days` 0 = Sunday; `end` may be `24:00`. */
export interface FixedSlot {
  days: number[];
  start: string;
  end: string;
  label?: string | null;
}
/** BR-18-6 opening hours of one weekday (`close` may be `24:00`). */
export interface OpeningHour {
  day: number;
  open: string;
  close: string;
}
/** BR-18-7 cancellation tier (`refundPct` `'50.0000'`). */
export interface CancellationTier {
  minHoursBefore: number;
  refundPct: string;
}
/** 7.4 `priceSnapshot`: what the booker agreed to (BR-18-8). */
export interface PriceSnapshot {
  units: number;
  unitLabel: string;
  surchargePct: string;
  surchargeUnits: number;
  cancellationTiers: CancellationTier[];
  cancelCutoffMinutes: number;
  gstEstimatePaise: number;
}

// ------------------------------------------------------------------ configuration (pure rule inputs)
/** The catalogue fields the rules read (an `Amenity` row or a create/patch body merged onto one). */
export interface AmenityConfig {
  capacity: number;
  bookingMode: BookingMode;
  slotModel: SlotModel;
  fixedSlots: FixedSlot[] | null;
  openingHours: OpeningHour[];
  slotGranularityMinutes: number | null;
  minDurationMinutes: number | null;
  maxDurationMinutes: number | null;
  bufferMinutes: number;
  /** `HH:mm` (a TIME column read back as `HH:mm:ss` is accepted). */
  checkInTime: string | null;
  checkOutTime: string | null;
  minNights: number | null;
  maxNights: number | null;
}
/** The rule fields of 8.3 (an `AmenityRule` row or the PUT body). */
export interface RulesConfig {
  eligibleRelations: EligibleRelation[];
  ownerOfRentedUnitCanBook: boolean;
  minNoticeMinutes: number;
  maxAdvanceDays: number;
  maxBookingsPerUnitPerWeek: number | null;
  maxBookingsPerUnitPerMonth: number | null;
  maxActiveBookingsPerUnit: number | null;
  maxHeadcountPerBooking: number | null;
  closedOnHolidays: boolean;
  pricingModel: PricingModel;
  memberRatePaise: number;
  guestBookingAllowed: boolean;
  guestRatePaise: number;
  weekendSurchargePct: string;
  paymentMode: PaymentMode;
  depositPaise: number;
  requiresApproval: boolean;
  checkInRequired: boolean;
  waitlistEnabled: boolean;
  cancellationTiers: CancellationTier[];
  cancelCutoffMinutes: number;
  duesBlockExempt: boolean;
  termsText: string | null;
}

/** Section 16 settings, typed (read through `amenitySettings(societyId)`). */
export interface AmenitySettings {
  paymentHoldMinutes: number;
  approvedPaymentHoldHours: number;
  approvalHoldHours: number;
  waitlistOfferMinutes: number;
  maxWaitlistPerUnit: number;
  checkInEarlyMinutes: number;
  noShowAfterMinutes: number;
  damageReportDays: number;
  chargeDueDays: number;
  duesBlockEnabled: boolean;
  duesBlockAbovePaise: number;
  showBookerToResidents: boolean;
  reminderHoursBefore: number;
}

// ------------------------------------------------------------------ booking request and its resolution (BR-18-10 … BR-18-18)
/** The time part of a quote or create body (8.8). */
export interface SlotRequest {
  date: string;
  startTime?: string;
  endTime?: string;
  nights?: number;
}
/** BR-18-10 result: UTC times, the society-local start date and the label. */
export interface ResolvedTimes {
  localDate: string;
  startAt: Date;
  endAt: Date;
  /** `endAt + bufferMinutes` (exclusive) or `endAt` (shared). */
  blockEndAt: Date;
  slotLabel: string;
  nights: number | null;
  durationMinutes: number;
  /** Local dates of each charged unit (one per night for NIGHTLY, else the start date) for the surcharge and the holiday check. */
  unitDates: string[];
}
/** BR-18-18 price. */
export interface PriceResult {
  rateType: RateType;
  ratePaise: number;
  units: number;
  unitLabel: string;
  baseFeePaise: number;
  surchargePaise: number;
  surchargeUnits: number;
  feePaise: number;
}
/** BR-18-16 usage of one limit (`null` when that limit is not set). */
export interface LimitUsage {
  limit: number;
  used: number;
}
export interface LimitsView {
  week: LimitUsage | null;
  month: LimitUsage | null;
  active: LimitUsage | null;
}
/** 8.8 `problems[]` item. */
export interface QuoteProblem {
  code: string;
  message: string;
  details?: Record<string, unknown>;
}
/** 8.8 quote response (`data`). */
export interface QuoteDto {
  available: boolean;
  amenityId: number;
  localDate: string | null;
  slotLabel: string | null;
  startAt: string | null;
  endAt: string | null;
  rateType: RateType;
  ratePaise: number;
  baseFeePaise: number;
  surchargePaise: number;
  feePaise: number;
  gstEstimatePaise: number;
  depositPaise: number;
  estimatedTotalPaise: number;
  paymentMode: PaymentMode;
  requiresApproval: boolean;
  limits: LimitsView;
  cancellationTiers: CancellationTier[];
  cancelCutoffMinutes: number;
  termsText: string | null;
  problems: QuoteProblem[];
}

// ------------------------------------------------------------------ booking DTOs (8.9, 8.10, 8.21, 8.22)
/** 8.9 `checkout` (from module 12 `createOrder`). */
export interface CheckoutDto {
  orderId: number;
  grossAmountPaise: number;
  expiresAt: string;
  gateway: Record<string, unknown> | null;
}
/** 8.9 response `data`. */
export interface BookingWriteResult<B> {
  booking: B;
  checkout: CheckoutDto | null;
  paymentError: { code: string; message: string } | null;
}
/** 8.9 `booking` (the short form returned by create, pay and accept-offer). */
export interface BookingDto {
  id: number;
  bookingNo: string;
  status: BookingStatus;
  holdReason: HoldReason | null;
  holdExpiresAt: string | null;
  amenityId: number;
  amenityName: string;
  bookedFor: BookedFor;
  unitId: number | null;
  unitLabel: string | null;
  localDate: string;
  slotLabel: string;
  startAt: string;
  endAt: string;
  headcount: number;
  feePaise: number;
  chargeTotalPaise: number;
  depositPaise: number;
  depositStatus: BookingDepositStatus;
  damageStatus: DamageStatus;
  version: number;
}
/** 8.22 `bookings.upcomingForUnits` item (modules 24 and 25). */
export interface BookingSummaryDto {
  id: number;
  bookingNo: string;
  amenityId: number;
  amenityName: string;
  unitId: number | null;
  localDate: string;
  slotLabel: string;
  startAt: string;
  endAt: string;
  status: BookingStatus;
  holdExpiresAt: string | null;
}
/** 8.21 / 8.22 `bookings.todayForGate` item: no amounts, no token (BR-18-45). */
export interface GateBookingDto {
  id: number;
  bookingNo: string;
  amenityName: string;
  unitLabel: string | null;
  bookerFirstName: string | null;
  slotLabel: string;
  startAt: string;
  endAt: string;
  headcount: number;
  status: BookingStatus;
}
/** 8.22 `bookings.getForLink` (module 26). */
export interface BookingLinkDto {
  id: number;
  bookingNo: string;
  amenityId: number;
  amenityName: string;
  locationNodeId: number | null;
  unitId: number;
  startAt: string;
  endAt: string;
  status: string;
}

// ------------------------------------------------------------------ availability (8.5)
export interface AvailabilitySlot {
  start: string;
  end: string;
  label: string | null;
  state: SlotState;
  remaining: number | null;
  mine: boolean;
  /** Blackout title when `state = 'BLACKOUT'`; `unitLabel` per BR-18-45. */
  title?: string | null;
  unitLabel?: string | null;
}
export interface BusyInterval {
  startAt: string;
  endAt: string;
  kind: BusyKind;
  unitLabel?: string | null;
  title?: string | null;
  // admin route only
  bookingId?: number;
  bookingNo?: string;
  status?: BookingStatus;
}
export interface AvailabilityDay {
  date: string;
  closed: boolean;
  slots?: AvailabilitySlot[];
  open?: { start: string; end: string }[];
  busy?: BusyInterval[];
  blackouts: { id: number; title: string; startAt: string; endAt: string }[];
}
/**
 * Booking limits a resident picker needs (BR-18-4, BR-18-10, BR-18-12), returned by `GET /me/amenities` items and the
 * 8.5 availability grid. Fields not used by the slot model are null.
 */
export interface BookingConstraints {
  /** FREE_DURATION: start times and lengths are multiples of this (15, 30 or 60). */
  slotGranularityMinutes: number | null;
  minDurationMinutes: number | null;
  maxDurationMinutes: number | null;
  /** Exclusive FREE_DURATION/FIXED_SLOTS: gap kept after each booking. */
  bufferMinutes: number;
  /** NIGHTLY: `HH:mm`. */
  checkInTime: string | null;
  checkOutTime: string | null;
  minNights: number | null;
  maxNights: number | null;
  /** Rule value as stored (null = up to capacity). */
  maxHeadcountPerBooking: number | null;
  /** Effective upper bound of `headcount`: `min(capacity, maxHeadcountPerBooking ?? capacity)`. */
  maxHeadcount: number;
  minNoticeMinutes: number;
  maxAdvanceDays: number;
}
export interface AvailabilityDto extends BookingConstraints {
  amenityId: number;
  slotModel: SlotModel;
  bookingMode: BookingMode;
  capacity: number;
  days?: AvailabilityDay[];
  nights?: { date: string; state: SlotState; title?: string | null }[];
  generatedAt: string;
}

/** An occupied interval the pure availability and overlap rules read (one active booking). */
export interface Occupancy {
  id: number;
  unitId: number | null;
  bookedFor: BookedFor;
  startAt: Date;
  endAt: Date;
  blockEndAt: Date;
  headcount: number;
  status: BookingStatus;
}
/** A blackout as the rules read it. */
export interface BlackoutSpan {
  id: number;
  amenityId: number | null;
  kind: BlackoutKind;
  title: string;
  startAt: Date;
  endAt: Date;
}

/** 8.1 list item. */
export interface AmenityListItem {
  id: number;
  name: string;
  amenityType: AmenityType;
  status: AmenityStatus;
  location: { id: number; pathLabel: string };
  capacity: number;
  bookingMode: BookingMode;
  slotModel: SlotModel;
  pricingModel: PricingModel;
  memberRatePaise: number;
  depositPaise: number;
  requiresApproval: boolean;
  upcomingBookings: number;
  coverPhotoFileId: number | null;
  /** Short-lived link of the cover photo (section 13); null when none. */
  coverPhotoUrl: string | null;
  version: number;
}

/** Who is booking (BR-18-14): the caller's relation to the unit, from module 09. */
export interface BookerFacts {
  bookedFor: BookedFor;
  relation: BookerRelation | null;
  /** module 09 `occupancyOf` for the unit (`RENTED`, `OWNER_OCCUPIED`, `VACANT`, ...). */
  occupancy: string | null;
  isAdmin: boolean;
  overrideRules: boolean;
}
