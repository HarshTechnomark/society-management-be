/**
 * Names, enums, limits and keys of module 18 (sections 2, 5, 6, 7, 9, 10 and 12). The enums are shared with the migrations' CHECKs and with Zod
 * (`z.enum(X)`); keep the lists identical.
 */
export const AMENITIES_QUEUE = 'amenities';
/** Two-digit module number (`payments.createOrder` `sourceModule`, `registerTemplates`). */
export const MODULE_NO = '18';

/** Section 2.1 permission keys (all exist in module 03's catalogue, `gate.amenities.*` included). */
export const PERM = {
  amenitiesView: 'amenities.amenities.view',
  amenitiesCreate: 'amenities.amenities.create',
  amenitiesEdit: 'amenities.amenities.edit',
  amenitiesDelete: 'amenities.amenities.delete',
  bookingsView: 'amenities.bookings.view',
  bookingsCreate: 'amenities.bookings.create',
  bookingsEdit: 'amenities.bookings.edit',
  bookingsExport: 'amenities.bookings.export',
  bookingsApprove: 'amenities.bookings.approve',
  residentView: 'resident.amenities.view',
  residentCreate: 'resident.amenities.create',
  gateView: 'gate.amenities.view',
  gateEdit: 'gate.amenities.edit',
} as const;

/** Section 2.2 entitlement keys (module 04 catalogue, all LIVE). */
export const ENT = {
  catalogue: 'amenities.amenity_catalogue',
  slotTypes: 'amenities.slot_types',
  sharedMode: 'amenities.exclusive_vs_capacity_booking',
  pricing: 'amenities.pricing_rate_cards',
  peakPricing: 'amenities.peak_pricing',
  deposits: 'amenities.deposits_refunds',
  approval: 'amenities.approval_rules',
  cancellation: 'amenities.cancellation_policy',
  limits: 'amenities.booking_limits',
  waitlist: 'amenities.waitlist_with_auto_promotion',
  blackouts: 'amenities.blackout_maintenance',
  concurrency: 'amenities.concurrency_safe_booking',
  qrCheckIn: 'amenities.qr_check_in',
  damage: 'amenities.damage_reports',
  duesBlock: 'amenities.dues_based_restriction',
  societyEvents: 'amenities.society_event_bookings',
  nightly: 'amenities.guest_room_hotel_style_booking',
  revenueReport: 'amenities.booking_revenue_report',
  calendarSync: 'amenities.calendar_sync',
} as const;
export type AmenityEntitlement = (typeof ENT)[keyof typeof ENT];

/** Section 16 settings (namespace `amenities`, owned and registered by module 08; read with `settings.getMany`). */
export const SETTING = {
  paymentHoldMinutes: 'amenities.paymentHoldMinutes',
  approvedPaymentHoldHours: 'amenities.approvedPaymentHoldHours',
  approvalHoldHours: 'amenities.approvalHoldHours',
  waitlistOfferMinutes: 'amenities.waitlistOfferMinutes',
  maxWaitlistPerUnit: 'amenities.maxWaitlistPerUnit',
  checkInEarlyMinutes: 'amenities.checkInEarlyMinutes',
  noShowAfterMinutes: 'amenities.noShowAfterMinutes',
  damageReportDays: 'amenities.damageReportDays',
  chargeDueDays: 'amenities.chargeDueDays',
  duesBlockEnabled: 'amenities.duesBlockEnabled',
  duesBlockAbovePaise: 'amenities.duesBlockAbovePaise',
  showBookerToResidents: 'amenities.showBookerToResidents',
  reminderHoursBefore: 'amenities.reminderHoursBefore',
} as const;
/** Module 14 setting read for the damage decision step-up (BR-18-39). */
export const STEP_UP_SETTING = 'approvals.stepUpAbovePaise';

/** Entity types (audit `entityType`, files owner, deposits / invoices / orders `refType`, approvals `entityType`). */
export const ENTITY = {
  amenity: 'amenity',
  rules: 'amenity_rules',
  blackout: 'amenity_blackout',
  booking: 'booking',
  bookingDamage: 'booking_damage',
} as const;
/** Module 14 approval type (catalogue row `BOOKING`, module 18). */
export const APPROVAL_TYPE = 'BOOKING';
/**
 * BR-18-25 `categoryKey` of the approval request. The spec writes `amenity:<amenityId>`, but module 14 accepts only `^[A-Z0-9_]{2,40}$`,
 * so the key is `AMENITY_<amenityId>` (same meaning: per-amenity approval rules).
 */
export const approvalCategoryKey = (amenityId: number): string => `AMENITY_${amenityId}`;
/** Module 08 number series (`BKG/2026-27/000123`). */
export const NUMBER_SERIES = 'BOOKING';
/** Module 11 charge heads (seeded by module 11) and module 13 deposit kind. */
export const CHARGE_HEAD = { booking: 'AMENITY_BOOKING', damage: 'AMENITY_DAMAGE' } as const;
export const DEPOSIT_KIND = 'AMENITY';
/** Module 01 file purposes (section 13; NEW purposes, the placeholder file store accepts any purpose). */
export const FILE_PURPOSE = { cover: 'AMENITY_PHOTO', damage: 'BOOKING_DAMAGE_PHOTO' } as const;

/** Section 9.1 jobs of queue `amenities` (names without the `amenities:` prefix, as `registerProcessor(AMENITIES_QUEUE, name, ...)` takes them). */
export const JOBS = {
  expireHolds: 'expire-holds',
  noShow: 'no-show',
  complete: 'complete',
  settleDeposits: 'settle-deposits',
  promoteWaitlist: 'promote-waitlist',
  blackoutCancel: 'blackout-cancel',
  reminders: 'reminders',
  revalidateBookers: 'revalidate-bookers',
} as const;
export type AmenityJob = (typeof JOBS)[keyof typeof JOBS];
/**
 * Module 05 job tags (BR-05-14, BR-18-46): the two money jobs are `payments` (run for suspended societies and always run on a downgrade, 9.1); the
 * others are `normal` (skip suspended societies) and check `amenities.amenity_catalogue` first.
 */
export const JOB_TAG: Record<AmenityJob, 'payments' | 'normal'> = {
  'expire-holds': 'payments',
  'no-show': 'normal',
  complete: 'normal',
  'settle-deposits': 'payments',
  'promote-waitlist': 'normal',
  'blackout-cancel': 'normal',
  reminders: 'normal',
  'revalidate-bookers': 'normal',
};
/** Section 9.1 schedules (repeatables). `promote-waitlist` and `blackout-cancel` are enqueued on events. */
export const JOB_SCHEDULE = {
  'expire-holds': { everyMs: 60_000 },
  'no-show': { everyMs: 5 * 60_000 },
  complete: { everyMs: 5 * 60_000 },
  'settle-deposits': { everyMs: 15 * 60_000 },
  reminders: { everyMs: 15 * 60_000 },
  'revalidate-bookers': { dailyAtIst: '02:00' },
} as const;
/** jobId builders (bursts collapse into one run). */
export const jobIdWaitlist = (amenityId: number): string => `wl:${amenityId}`;
export const jobIdBlackout = (blackoutId: number): string => `bo:${blackoutId}`;
export const WAITLIST_JOB_DELAY_MS = 2000;

// ------------------------------------------------------------------ enums (section 7)
export const AMENITY_TYPES = [
  'CLUBHOUSE',
  'PARTY_HALL',
  'GYM',
  'POOL',
  'COURT',
  'GUEST_ROOM',
  'TERRACE',
  'GARDEN',
  'OTHER',
] as const;
export type AmenityType = (typeof AMENITY_TYPES)[number];
export const BOOKING_MODES = ['EXCLUSIVE', 'SHARED'] as const;
export type BookingMode = (typeof BOOKING_MODES)[number];
export const SLOT_MODELS = ['FIXED_SLOTS', 'FREE_DURATION', 'NIGHTLY'] as const;
export type SlotModel = (typeof SLOT_MODELS)[number];
export const AMENITY_STATUSES = ['ACTIVE', 'INACTIVE'] as const;
export type AmenityStatus = (typeof AMENITY_STATUSES)[number];
export const GRANULARITIES = [15, 30, 60] as const;

export const RELATIONS = ['OWNER', 'TENANT', 'FAMILY'] as const;
export type EligibleRelation = (typeof RELATIONS)[number];
export const BOOKER_RELATIONS = ['OWNER', 'TENANT', 'FAMILY', 'STAFF'] as const;
export type BookerRelation = (typeof BOOKER_RELATIONS)[number];
export const PRICING_MODELS = ['FREE', 'PER_SLOT', 'PER_HOUR'] as const;
export type PricingModel = (typeof PRICING_MODELS)[number];
export const PAYMENT_MODES = ['NONE', 'PAY_NOW', 'CHARGE_TO_UNIT'] as const;
export type PaymentMode = (typeof PAYMENT_MODES)[number];
export const RATE_TYPES = ['MEMBER', 'GUEST'] as const;
export type RateType = (typeof RATE_TYPES)[number];

export const BLACKOUT_KINDS = ['MAINTENANCE', 'SOCIETY_EVENT', 'HOLIDAY', 'OTHER'] as const;
export type BlackoutKind = (typeof BLACKOUT_KINDS)[number];

export const BOOKED_FOR = ['UNIT', 'SOCIETY'] as const;
export type BookedFor = (typeof BOOKED_FOR)[number];
export const BOOKING_STATUSES = [
  'WAITLISTED',
  'PENDING_APPROVAL',
  'HELD',
  'CONFIRMED',
  'CHECKED_IN',
  'COMPLETED',
  'CANCELLED',
  'NO_SHOW',
  'REJECTED',
  'EXPIRED',
] as const;
export type BookingStatus = (typeof BOOKING_STATUSES)[number];
/** Slot-blocking statuses (6.1; BR-18-21, the generated `exclusiveSlotKey`). */
export const ACTIVE_STATUSES: readonly BookingStatus[] = [
  'PENDING_APPROVAL',
  'HELD',
  'CONFIRMED',
  'CHECKED_IN',
];
/** BR-18-16 week and month limits count these. */
export const COUNTED_STATUSES: readonly BookingStatus[] = [
  'PENDING_APPROVAL',
  'HELD',
  'CONFIRMED',
  'CHECKED_IN',
  'COMPLETED',
  'NO_SHOW',
];
export const FINAL_STATUSES: readonly BookingStatus[] = [
  'COMPLETED',
  'CANCELLED',
  'NO_SHOW',
  'REJECTED',
  'EXPIRED',
];
/** Gate "today" list (8.21) and the calendar default (8.6, plus COMPLETED). */
export const GATE_TODAY_STATUSES: readonly BookingStatus[] = [
  'CONFIRMED',
  'CHECKED_IN',
  'COMPLETED',
  'NO_SHOW',
];
/** BR-18-40 statuses whose received deposit is settled at once. */
export const SETTLE_NOW_STATUSES: readonly BookingStatus[] = ['CANCELLED', 'REJECTED', 'EXPIRED', 'NO_SHOW'];
/** 8.17 statuses that allow "release deposit now". */
export const RELEASE_DEPOSIT_STATUSES: readonly BookingStatus[] = [
  'COMPLETED',
  'NO_SHOW',
  'CANCELLED',
  'REJECTED',
  'EXPIRED',
];

export const HOLD_REASONS = ['PAYMENT', 'OFFER'] as const;
export type HoldReason = (typeof HOLD_REASONS)[number];
export const DEPOSIT_STATUSES = [
  'NONE',
  'AWAITING_PAYMENT',
  'HELD',
  'SETTLING',
  'REFUNDED',
  'FORFEITED',
  'CANCELLED',
] as const;
export type BookingDepositStatus = (typeof DEPOSIT_STATUSES)[number];
export const CANCEL_SOURCES = ['RESIDENT', 'ADMIN', 'BLACKOUT', 'SYSTEM'] as const;
export type CancelSource = (typeof CANCEL_SOURCES)[number];
export const REFUND_MODES = ['FULL', 'POLICY'] as const;
export type RefundMode = (typeof REFUND_MODES)[number];
export const CHECKIN_METHODS = ['QR', 'BOOKING_NO', 'STAFF'] as const;
export type CheckInMethod = (typeof CHECKIN_METHODS)[number];
export const DAMAGE_STATUSES = ['NONE', 'PROPOSED', 'CHARGED', 'WAIVED'] as const;
export type DamageStatus = (typeof DAMAGE_STATUSES)[number];
export const DAMAGE_DECISIONS = ['CHARGE', 'WAIVE'] as const;
export type DamageDecision = (typeof DAMAGE_DECISIONS)[number];

/** 8.5 slot states of the availability grid. */
export const SLOT_STATES = [
  'AVAILABLE',
  'FEW_LEFT',
  'FULL',
  'BOOKED',
  'SOCIETY_EVENT',
  'BLACKOUT',
  'CLOSED',
  'PAST',
  'NOT_YET_OPEN',
] as const;
export type SlotState = (typeof SLOT_STATES)[number];
export const BUSY_KINDS = ['BOOKED', 'SOCIETY_EVENT', 'BLACKOUT'] as const;
export type BusyKind = (typeof BUSY_KINDS)[number];
/** 8.11 resident list scopes. */
export const ME_SCOPES = ['UPCOMING', 'PAST'] as const;
/** 8.10 `allowedActions` of the booking detail drawer. */
export const BOOKING_ACTIONS = [
  'CANCEL',
  'CHECK_IN',
  'CHECK_OUT',
  'NO_SHOW',
  'RECORD_DAMAGE',
  'DECIDE_DAMAGE',
  'RELEASE_DEPOSIT',
] as const;
export type BookingAction = (typeof BOOKING_ACTIONS)[number];
/** BR-18-14 failure reasons (`errors[0].message` of `BOOKING_NOT_ELIGIBLE`, `notEligibleReason` of 8.19). */
export const NOT_ELIGIBLE_REASONS = ['RELATION', 'RENTED_OWNER', 'NO_LINK'] as const;
export type NotEligibleReason = (typeof NOT_ELIGIBLE_REASONS)[number];

// ------------------------------------------------------------------ numbers of section 5 and 8
export const LIMITS = {
  nameMin: 2,
  nameMax: 80,
  descriptionMax: 1000,
  capacityMin: 1,
  capacityMax: 2000,
  fixedSlotsMin: 1,
  fixedSlotsMax: 48,
  slotLabelMax: 40,
  durationMin: 15,
  durationMax: 1440,
  bufferMax: 240,
  nightsMin: 1,
  nightsMax: 30,
  sortOrderMax: 999,
  inactiveReasonMin: 5,
  inactiveReasonMax: 300,
  noticeMaxMinutes: 10080,
  advanceDaysMin: 1,
  advanceDaysMax: 365,
  perWeekMax: 50,
  perMonthMax: 100,
  activeMax: 20,
  rateMaxPaise: 10_000_000,
  depositMinPaise: 100,
  depositMaxPaise: 10_000_000,
  surchargeMaxPct: 200,
  tiersMin: 1,
  tiersMax: 5,
  tierHoursMax: 720,
  cutoffMaxMinutes: 10080,
  termsMax: 2000,
  purposeMin: 3,
  purposeMax: 200,
  overrideReasonMin: 5,
  overrideReasonMax: 300,
  cancelReasonMin: 5,
  cancelReasonMax: 500,
  blackoutTitleMin: 3,
  blackoutTitleMax: 120,
  blackoutMaxDays: 90,
  /** 8.7: a blackout may start up to 5 minutes in the past (clock skew). */
  blackoutPastSlackMinutes: 5,
  damageMinPaise: 100,
  damageMaxPaise: 10_000_000,
  damageNoteMin: 5,
  damageNoteMax: 1000,
  damagePhotosMax: 5,
  /** Life of a cover or damage photo link in a response (module 17 `photoUrl` pattern; section 13). */
  photoUrlMinutes: 10,
  damageReasonMin: 5,
  damageReasonMax: 500,
  releaseReasonMin: 5,
  releaseReasonMax: 300,
  /** 8.5 availability: `days` 1–31 (NIGHTLY up to 62); `from` not before today − 1. */
  availabilityDaysMax: 31,
  availabilityNightlyDaysMax: 62,
  calendarMaxDays: 62,
  calendarMaxBookings: 2000,
  calendarMaxAmenities: 20,
  listRangeMaxDays: 366,
  exportMaxRows: 50_000,
  exportPerHour: 10,
  gateCheckInPerMinute: 60,
  /** BR-18-27 order expiry clamp. */
  orderExpiryMinMinutes: 5,
  orderExpiryMaxMinutes: 1440,
  /** BR-18-29 warning when a hold waits more than this for module 12 to expire its order. */
  holdWaitWarnMinutes: 60,
  /** 8.5 FEW_LEFT threshold: remaining ≤ 20 % of capacity. */
  fewLeftPct: 20,
  /** 8.5 availability cache (seconds). */
  availabilityCacheSeconds: 30,
  jobBatch: 200,
  purgeBatch: 1000,
  upcomingMax: 20,
  /** BR-18-36 QR token: 32 base32 characters (160 bits). */
  tokenLength: 32,
} as const;

/** BR-18-7 default cancellation policy. */
export const DEFAULT_TIERS = [{ minHoursBefore: 0, refundPct: '100.0000' }] as const;
export const DEFAULT_RELATIONS: readonly EligibleRelation[] = ['OWNER', 'TENANT', 'FAMILY'];

/** Availability cache key (8.5). */
export const availabilityCacheKey = (societyId: number, amenityId: number, date: string): string =>
  `am:av:${societyId}:${amenityId}:${date}`;

// ------------------------------------------------------------------ audit actions (9.3)
export const AUDIT = {
  amenityCreated: 'amenities.amenity.created',
  amenityUpdated: 'amenities.amenity.updated',
  rulesUpdated: 'amenities.amenity.rules_updated',
  amenityStatusChanged: 'amenities.amenity.status_changed',
  amenityDeleted: 'amenities.amenity.deleted',
  blackoutCreated: 'amenities.blackout.created',
  blackoutUpdated: 'amenities.blackout.updated',
  blackoutDeleted: 'amenities.blackout.deleted',
  bookingCreated: 'amenities.booking.created',
  bookingWaitlisted: 'amenities.booking.waitlisted',
  offerMade: 'amenities.booking.offer_made',
  offerAccepted: 'amenities.booking.offer_accepted',
  bookingApproved: 'amenities.booking.approved',
  bookingRejected: 'amenities.booking.rejected',
  bookingHeld: 'amenities.booking.held',
  checkoutStarted: 'amenities.booking.checkout_started',
  bookingConfirmed: 'amenities.booking.confirmed',
  latePayment: 'amenities.booking.late_payment',
  bookingCancelled: 'amenities.booking.cancelled',
  bookingExpired: 'amenities.booking.expired',
  checkedIn: 'amenities.booking.checked_in',
  checkedOut: 'amenities.booking.checked_out',
  noShow: 'amenities.booking.no_show',
  completed: 'amenities.booking.completed',
  damageRecorded: 'amenities.booking.damage_recorded',
  damageCharged: 'amenities.booking.damage_charged',
  damageWaived: 'amenities.booking.damage_waived',
  depositReleased: 'amenities.booking.deposit_released',
  depositUpdated: 'amenities.booking.deposit_updated',
  duesOverridden: 'amenities.booking.dues_overridden',
  exported: 'amenities.booking.exported',
} as const;
/** System cancellation reason of `amenities:revalidate-bookers` (9.1). */
export const BOOKER_LEFT_UNIT = 'BOOKER_LEFT_UNIT';

// ------------------------------------------------------------------ realtime (9.4)
export const RT = {
  availabilityChanged: 'amenities.availability.changed',
  bookingUpdated: 'amenities.booking.updated',
  checkinUpdated: 'amenities.checkin.updated',
} as const;
/** NEW room `society:<id>:amenities` (members with `resident.amenities.view`, `amenities.bookings.view` or `gate.amenities.view`). */
export const roomAmenities = (societyId: number): string => `society:${societyId}:amenities`;
export const roomGate = (societyId: number): string => `society:${societyId}:gate`;
export const roomUnit = (unitId: number): string => `unit:${unitId}`;
export const roomUser = (userId: number): string => `user:${userId}`;

// ------------------------------------------------------------------ notification templates (section 10)
export const NOTIFY = {
  bookingConfirmed: 'amenities.booking_confirmed',
  pendingApproval: 'amenities.booking_pending_approval',
  payNow: 'amenities.booking_pay_now',
  bookingRejected: 'amenities.booking_rejected',
  bookingExpired: 'amenities.booking_expired',
  bookingCancelled: 'amenities.booking_cancelled',
  waitlistOffer: 'amenities.waitlist_offer',
  bookingReminder: 'amenities.booking_reminder',
  bookingNoShow: 'amenities.booking_no_show',
  damageRecorded: 'amenities.damage_recorded',
  damageDecided: 'amenities.damage_decided',
  latePayment: 'amenities.late_payment',
} as const;
export type AmenityTemplateKey = (typeof NOTIFY)[keyof typeof NOTIFY];

// ------------------------------------------------------------------ error codes (section 12 and the standard codes it uses)
export const ERR = {
  amenityNotFound: 'AMENITY_NOT_FOUND',
  bookingNotFound: 'BOOKING_NOT_FOUND',
  blackoutNotFound: 'BLACKOUT_NOT_FOUND',
  unitNotFound: 'UNIT_NOT_FOUND',
  checkinTokenInvalid: 'CHECKIN_TOKEN_INVALID',
  amenityNameTaken: 'AMENITY_NAME_TAKEN',
  amenityHasBookings: 'AMENITY_HAS_BOOKINGS',
  slotTaken: 'BOOKING_SLOT_TAKEN',
  capacityFull: 'BOOKING_CAPACITY_FULL',
  blackedOut: 'BOOKING_BLACKED_OUT',
  holdExpired: 'BOOKING_HOLD_EXPIRED',
  depositNotHeld: 'BOOKING_DEPOSIT_NOT_HELD',
  blackoutStarted: 'BLACKOUT_STARTED',
  configInvalid: 'AMENITY_CONFIG_INVALID',
  amenityInactive: 'AMENITY_INACTIVE',
  locationNotFound: 'LOCATION_NOT_FOUND',
  slotInvalid: 'BOOKING_SLOT_INVALID',
  outsideHours: 'BOOKING_OUTSIDE_HOURS',
  durationInvalid: 'BOOKING_DURATION_INVALID',
  noticeTooShort: 'BOOKING_NOTICE_TOO_SHORT',
  tooFarAhead: 'BOOKING_TOO_FAR_AHEAD',
  headcountInvalid: 'BOOKING_HEADCOUNT_INVALID',
  notEligible: 'BOOKING_NOT_ELIGIBLE',
  guestRateNotAllowed: 'BOOKING_GUEST_RATE_NOT_ALLOWED',
  limitReached: 'BOOKING_LIMIT_REACHED',
  duesPending: 'BOOKING_DUES_PENDING',
  cancelWindowClosed: 'BOOKING_CANCEL_WINDOW_CLOSED',
  waitlistDisabled: 'WAITLIST_DISABLED',
  waitlistLimitReached: 'WAITLIST_LIMIT_REACHED',
  checkinWindowClosed: 'CHECKIN_WINDOW_CLOSED',
  damageWindowClosed: 'DAMAGE_WINDOW_CLOSED',
  damageAmountInvalid: 'DAMAGE_AMOUNT_INVALID',
  blackoutRangeInvalid: 'BLACKOUT_RANGE_INVALID',
  rangeTooLarge: 'RANGE_TOO_LARGE',
  chargeHeadArchived: 'CHARGE_HEAD_ARCHIVED',
  noBillTo: 'NO_BILL_TO',
  gstSettingsInvalid: 'GST_SETTINGS_INVALID',
  fileNotLinkable: 'FILE_NOT_LINKABLE',
  gatewayNotConfigured: 'GATEWAY_NOT_CONFIGURED',
  // standard codes (Read Me First §6)
  validationFailed: 'VALIDATION_FAILED',
  reauthRequired: 'REAUTH_REQUIRED',
  featureNotInPlan: 'FEATURE_NOT_IN_PLAN',
  permissionDenied: 'PERMISSION_DENIED',
  staleVersion: 'STALE_VERSION',
  invalidState: 'INVALID_STATE',
  makerChecker: 'MAKER_CHECKER_VIOLATION',
  idempotencyKeyReused: 'IDEMPOTENCY_KEY_REUSED',
  societySuspended: 'SOCIETY_SUSPENDED',
  societyClosed: 'SOCIETY_CLOSED',
  rateLimited: 'RATE_LIMITED',
  /** Module 08 unit guard (13): a unit with active bookings cannot be archived. */
  unitHasActiveBookings: 'UNIT_HAS_ACTIVE_BOOKINGS',
  /** Foundation stubs answer 501 until their part fills them. */
  notImplemented: 'NOT_IMPLEMENTED_IN_FOUNDATION',
} as const;
/** Codes the quote returns inside `problems[]` instead of throwing (8.8: everything but 400, 402, 403, 404). */
export const QUOTE_PROBLEM_CODES: readonly string[] = [
  ERR.slotTaken,
  ERR.capacityFull,
  ERR.blackedOut,
  ERR.amenityInactive,
  ERR.slotInvalid,
  ERR.outsideHours,
  ERR.durationInvalid,
  ERR.noticeTooShort,
  ERR.tooFarAhead,
  ERR.headcountInvalid,
  ERR.notEligible,
  ERR.guestRateNotAllowed,
  ERR.limitReached,
  ERR.duesPending,
  ERR.waitlistLimitReached,
];
