/**
 * Names, enums, limits and keys of module 19 (sections 2, 5, 6, 7, 9, 10 and 12). The enums are shared with the migrations' CHECKs and with Zod
 * (`z.enum(X)`); keep the lists identical.
 */
export const PARKING_QUEUE = 'parking';
/** Two-digit module number (`registerTemplates`). */
export const MODULE_NO = '19';

/** Section 2.1 permission keys (all exist in module 03's catalogue and default matrix, `gate.vehicles.create` included). */
export const PERM = {
  slotsView: 'parking.slots.view',
  slotsCreate: 'parking.slots.create',
  slotsEdit: 'parking.slots.edit',
  slotsDelete: 'parking.slots.delete',
  slotsApprove: 'parking.slots.approve',
  vehiclesView: 'parking.vehicles.view',
  vehiclesCreate: 'parking.vehicles.create',
  vehiclesEdit: 'parking.vehicles.edit',
  vehiclesDelete: 'parking.vehicles.delete',
  vehiclesExport: 'parking.vehicles.export',
  violationsView: 'parking.violations.view',
  violationsCreate: 'parking.violations.create',
  violationsEdit: 'parking.violations.edit',
  violationsApprove: 'parking.violations.approve',
  householdView: 'resident.household.view',
  householdCreate: 'resident.household.create',
  householdEdit: 'resident.household.edit',
  householdDelete: 'resident.household.delete',
  residentVisitorsView: 'resident.visitors.view',
  residentVisitorsCreate: 'resident.visitors.create',
  residentHelpdeskView: 'resident.helpdesk.view',
  residentHelpdeskCreate: 'resident.helpdesk.create',
  residentHelpdeskEdit: 'resident.helpdesk.edit',
  gateVehiclesView: 'gate.vehicles.view',
  gateVehiclesCreate: 'gate.vehicles.create',
  gateVisitorsView: 'gate.visitors.view',
  gateVisitorsCreate: 'gate.visitors.create',
  gateVisitorsEdit: 'gate.visitors.edit',
  /** 10: `parking.charge_failed` goes to members with this permission. */
  billingView: 'finance.billing.view',
} as const;

/** Section 2.2 entitlement keys (module 04 catalogue "Module 19 · Parking", all LIVE). */
export const ENT = {
  structure: 'parking.parking_structure',
  allotment: 'parking.slot_allotment',
  conflictDetection: 'parking.allocation_conflict_detection',
  vehicleRegistry: 'parking.vehicle_registry',
  documentReminders: 'parking.document_expiry_reminders',
  stickers: 'parking.stickers_rfid_tags',
  stickerRenewal: 'parking.sticker_renewal_cycle',
  guardLookup: 'parking.guard_vehicle_lookup',
  visitorParking: 'parking.visitor_parking',
  guestParkingPass: 'visitor.guest_parking_pass',
  guestPreBooking: 'parking.guest_parking_pre_booking',
  charges: 'parking.parking_charges',
  waitlist: 'parking.waitlist_fair_lottery',
  vehicleLimits: 'parking.vehicle_limits',
  fines: 'parking.parking_fines',
  residentViolations: 'parking.parking_violations',
  blockMyCar: 'parking.block_my_car_alert',
  repeatOffenders: 'parking.repeat_offender_handling',
  unknownVehicle: 'parking.unknown_vehicle_alert',
  evCharging: 'parking.ev_charging',
  parkingMap: 'parking.parking_map',
  swapRental: 'parking.slot_swap_rental_marketplace',
  smartSensors: 'parking.smart_parking_sensors',
  carWash: 'parking.car_wash_service_slots',
} as const;
export type ParkingEntitlement = (typeof ENT)[keyof typeof ENT];

/** Section 7.7 settings (namespace `parking`, owned and registered by module 08; read with `settings.getMany`). */
export const SETTING = {
  maxFourWheelersPerUnit: 'parking.maxFourWheelersPerUnit',
  maxTwoWheelersPerUnit: 'parking.maxTwoWheelersPerUnit',
  requireVehicleVerification: 'parking.requireVehicleVerification',
  allowOtherPlateFormat: 'parking.allowOtherPlateFormat',
  lookupShowsOwnerName: 'parking.lookupShowsOwnerName',
  defaultChargeMode: 'parking.defaultChargeMode',
  defaultMonthlyChargeFourWheelerPaise: 'parking.defaultMonthlyChargeFourWheelerPaise',
  defaultMonthlyChargeTwoWheelerPaise: 'parking.defaultMonthlyChargeTwoWheelerPaise',
  evTariffPerKwhPaise: 'parking.evTariffPerKwhPaise',
  guestSlotMaxHours: 'parking.guestSlotMaxHours',
  guestOverstayGraceMinutes: 'parking.guestOverstayGraceMinutes',
  guestOverstayFeePerHourPaise: 'parking.guestOverstayFeePerHourPaise',
  guestPreBookMaxDaysAhead: 'parking.guestPreBookMaxDaysAhead',
  guestPreBookMaxPerUnitPerDay: 'parking.guestPreBookMaxPerUnitPerDay',
  stickerValidityMonths: 'parking.stickerValidityMonths',
  stickerFeePaise: 'parking.stickerFeePaise',
  stickerReplacementFeePaise: 'parking.stickerReplacementFeePaise',
  violationEscalationMinutes: 'parking.violationEscalationMinutes',
  repeatOffenderWarnCount: 'parking.repeatOffenderWarnCount',
  repeatOffenderWindowDays: 'parking.repeatOffenderWindowDays',
  defaultFinePaise: 'parking.defaultFinePaise',
  waitlistMode: 'parking.waitlistMode',
  waitlistRequiresVehicle: 'parking.waitlistRequiresVehicle',
  waitlistOnlyWithoutSlot: 'parking.waitlistOnlyWithoutSlot',
  waitlistBlockOnDues: 'parking.waitlistBlockOnDues',
  waitlistDuesLimitPaise: 'parking.waitlistDuesLimitPaise',
  offerAcceptDays: 'parking.offerAcceptDays',
  inactiveVehicleRetentionDays: 'parking.inactiveVehicleRetentionDays',
} as const;
/** Module 08 settings also read (7.7): billing day and due days of module 11. */
export const BILLING_SETTING = { billingDay: 'billing.billingDay', dueDays: 'billing.dueDays' } as const;

/** Entity types (audit `entityType`, files owner, invoices `refType`, module 23 `refType`). */
export const ENTITY = {
  slot: 'parking_slot',
  allotment: 'slot_allotment',
  vehicle: 'vehicle',
  sticker: 'vehicle_sticker',
  violation: 'parking_violation',
  waitlist: 'parking_waitlist',
  draw: 'parking_draw',
  society: 'society',
} as const;
/** `invoices.createAdHoc` `refType`s (BR-19-20 … BR-19-22, BR-19-33, BR-19-37). */
export const REF_TYPE = {
  allotment: 'slot_allotment',
  allotmentEv: 'slot_allotment_ev',
  sticker: 'vehicle_sticker',
  violation: 'parking_violation',
} as const;
/** Module 01 number series (defined in `number_sequences`): `PKS/2026-27/000045`, `PVL/…`, `PLO/…`. */
export const NUMBER_SERIES = {
  sticker: 'PARKING_STICKER',
  violation: 'PARKING_VIOLATION',
  lottery: 'PARKING_LOTTERY',
} as const;
/** Module 11 charge heads (seeded by module 11: `PARKING`, `EV_CHARGING` ledger 4135). */
export const CHARGE_HEAD = { parking: 'PARKING', ev: 'EV_CHARGING' } as const;
/** Module 23 rule key of a parking fine (BR-19-50). */
export const FINE_RULE_KEY = 'PARKING';
/** Module 01 file purposes (section 13). */
export const FILE_PURPOSE = { vehicleDocument: 'VEHICLE_DOCUMENT', record: 'PARKING_RECORD' } as const;
export const LOTTERY_ALGORITHM = 'LOTTERY_V1';

/** Section 9.1 jobs of queue `parking` (names without the `parking:` prefix, as `registerProcessor(PARKING_QUEUE, name, ...)` takes them). */
export const JOBS = {
  daily: 'daily',
  monthlyCharges: 'monthly-charges',
  evBilling: 'ev-billing',
  documentReminders: 'document-reminders',
  stickerRenewals: 'sticker-renewals',
  guestOverstay: 'guest-overstay',
  violationEscalation: 'violation-escalation',
  waitlistOffers: 'waitlist-offers',
  reconcileResidents: 'reconcile-residents',
  retention: 'retention',
  integrityCheck: 'integrity-check',
} as const;
export type ParkingJob = (typeof JOBS)[keyof typeof JOBS];
/**
 * Module 05 job tags (BR-05-14, BR-19-63): `reconcile-residents` and `integrity-check` run on every plan and every state that allows `normal`
 * jobs; `monthly-charges` and `ev-billing` are `normal` too (ad-hoc invoices are writes, skipped while SUSPENDED).
 */
export const JOB_TAG: Record<ParkingJob, 'normal'> = {
  daily: 'normal',
  'monthly-charges': 'normal',
  'ev-billing': 'normal',
  'document-reminders': 'normal',
  'sticker-renewals': 'normal',
  'guest-overstay': 'normal',
  'violation-escalation': 'normal',
  'waitlist-offers': 'normal',
  'reconcile-residents': 'normal',
  retention: 'normal',
  'integrity-check': 'normal',
};
/** The entitlement a job checks with `isFeatureOn` before touching a society (9.1); null = every plan. */
export const JOB_FEATURE: Record<ParkingJob, ParkingEntitlement | null> = {
  daily: ENT.allotment,
  'monthly-charges': ENT.charges,
  'ev-billing': ENT.evCharging,
  'document-reminders': ENT.documentReminders,
  'sticker-renewals': ENT.stickerRenewal,
  'guest-overstay': ENT.visitorParking,
  'violation-escalation': ENT.fines,
  'waitlist-offers': ENT.waitlist,
  'reconcile-residents': null,
  retention: null,
  'integrity-check': null,
};
/** Section 9.1 schedules (repeatables; the processor walks the societies itself, as modules 17 and 18 do). */
export const JOB_SCHEDULE = {
  daily: { dailyAtIst: '00:10' },
  'monthly-charges': { dailyAtIst: '02:00' },
  'ev-billing': { dailyAtIst: '02:30' },
  'document-reminders': { dailyAtIst: '09:00' },
  'sticker-renewals': { dailyAtIst: '09:15' },
  'guest-overstay': { everyMs: 5 * 60_000 },
  'violation-escalation': { everyMs: 5 * 60_000 },
  'waitlist-offers': { hourlyAtMinute: 0 },
  'reconcile-residents': { dailyAtIst: '00:45' },
  retention: { dailyAtIst: '03:30' },
  'integrity-check': { dailyAtIst: '04:00' },
} as const;
/** 9.1 jobId of one monthly charge (`parking-charges:<societyId>:<YYYY-MM>:<allotmentId>`). */
export const jobIdMonthlyCharge = (societyId: number, month: string, allotmentId: number): string =>
  `parking-charges:${societyId}:${month}:${allotmentId}`;

// ------------------------------------------------------------------ enums (section 7)
export const STRUCTURE_TYPES = [
  'BASEMENT',
  'STILT',
  'PODIUM',
  'OPEN',
  'COVERED_SHED',
  'MECHANICAL_STACK',
] as const;
export type StructureType = (typeof STRUCTURE_TYPES)[number];
export const VEHICLE_CLASSES = ['TWO_WHEELER', 'FOUR_WHEELER'] as const;
export type VehicleClass = (typeof VEHICLE_CLASSES)[number];
export const SLOT_USAGES = ['RESIDENT', 'GUEST', 'RESERVED', 'DIFFERENTLY_ABLED'] as const;
export type SlotUsage = (typeof SLOT_USAGES)[number];
/** BR-19-10: usages a flat may hold. */
export const ALLOTTABLE_USAGES: readonly SlotUsage[] = ['RESIDENT', 'DIFFERENTLY_ABLED'];
export const SIZE_CATEGORIES = ['SMALL', 'STANDARD', 'LARGE'] as const;
export type SizeCategory = (typeof SIZE_CATEGORIES)[number];
export const EV_CHARGER_TYPES = [
  'AC_SOCKET_15A',
  'AC_TYPE2',
  'DC_CCS2',
  'BHARAT_AC001',
  'BHARAT_DC001',
] as const;
export type EvChargerType = (typeof EV_CHARGER_TYPES)[number];
export const SLOT_STATUSES = ['ACTIVE', 'OUT_OF_SERVICE', 'ARCHIVED'] as const;
export type SlotStatus = (typeof SLOT_STATUSES)[number];
/** 8.2 map `occupancy`. */
export const OCCUPANCIES = ['FREE', 'ALLOTTED', 'GUEST', 'OUT_OF_SERVICE'] as const;
export type Occupancy = (typeof OCCUPANCIES)[number];

export const TENURES = ['OWNED', 'SOCIETY_ALLOTTED', 'RENTED', 'GUEST'] as const;
export type Tenure = (typeof TENURES)[number];
/** Holder tenures (`parentAllotmentId IS NULL`, BR-19-12 a). */
export const HOLDER_TENURES: readonly Tenure[] = ['OWNED', 'SOCIETY_ALLOTTED'];
export const ALLOTMENT_SOURCES = [
  'ADMIN',
  'WAITLIST',
  'TRANSFER',
  'SWAP',
  'MIGRATION',
  'GATE',
  'RESIDENT_PREBOOK',
] as const;
export type AllotmentSource = (typeof ALLOTMENT_SOURCES)[number];
export const ALLOTMENT_STATUSES = ['SCHEDULED', 'ACTIVE', 'ENDED', 'CANCELLED'] as const;
export type AllotmentStatus = (typeof ALLOTMENT_STATUSES)[number];
/** Statuses that hold a slot (BR-19-7, BR-19-12, BR-19-62). */
export const OPEN_ALLOTMENT_STATUSES: readonly AllotmentStatus[] = ['SCHEDULED', 'ACTIVE'];
export const FINAL_ALLOTMENT_STATUSES: readonly AllotmentStatus[] = ['ENDED', 'CANCELLED'];
export const CHARGE_MODES = ['NONE', 'BILLING_RULE', 'MONTHLY_ADHOC'] as const;
export type ChargeMode = (typeof CHARGE_MODES)[number];
export const END_REASONS = [
  'RELEASED',
  'REVOKED',
  'EXPIRED',
  'UNIT_ARCHIVED',
  'TRANSFERRED',
  'SWAPPED',
  'PARENT_ENDED',
  'CHECKED_OUT',
  'NO_SHOW',
  'CANCELLED',
] as const;
export type EndReason = (typeof END_REASONS)[number];
/** 8.8 `end` body reasons. */
export const MANUAL_END_REASONS = ['RELEASED', 'REVOKED'] as const;

export const PLATE_FORMATS = ['STANDARD', 'BH_SERIES', 'OTHER'] as const;
export type PlateFormat = (typeof PLATE_FORMATS)[number];
export const FUEL_TYPES = ['PETROL', 'DIESEL', 'CNG', 'LPG', 'EV', 'HYBRID', 'OTHER'] as const;
export type FuelType = (typeof FUEL_TYPES)[number];
export const VEHICLE_STATUSES = [
  'PENDING_VERIFICATION',
  'ACTIVE',
  'INACTIVE',
  'REJECTED',
  'BLOCKED',
] as const;
export type VehicleStatus = (typeof VEHICLE_STATUSES)[number];
/** BR-19-24, BR-19-25, BR-19-41, BR-19-59: statuses that count, are unique and are found by lookup. */
export const REGISTERED_STATUSES: readonly VehicleStatus[] = ['PENDING_VERIFICATION', 'ACTIVE', 'BLOCKED'];
export const DEACTIVATION_REASONS = [
  'REMOVED_BY_RESIDENT',
  'RESIDENT_LEFT',
  'ADMIN',
  'SOLD',
  'UNIT_ARCHIVED',
] as const;
export type DeactivationReason = (typeof DEACTIVATION_REASONS)[number];
/** 8.11 admin deactivate reasons. */
export const ADMIN_DEACTIVATION_REASONS = ['ADMIN', 'SOLD'] as const;
export const VERIFY_DECISIONS = ['APPROVE', 'REJECT'] as const;
export type VerifyDecision = (typeof VERIFY_DECISIONS)[number];
export const DOC_TYPES = ['RC', 'INSURANCE', 'PUC'] as const;
export type DocType = (typeof DOC_TYPES)[number];
/** BR-19-29 reminder stages. */
export const REMINDER_STAGE = { none: 0, days30: 1, days7: 2, expiry: 3 } as const;
/** 8.11 response warnings. */
export const VEHICLE_WARNINGS = ['INSURANCE_EXPIRED', 'PUC_EXPIRED', 'OVER_LIMIT'] as const;
export type VehicleWarning = (typeof VEHICLE_WARNINGS)[number];

export const TAG_TYPES = ['STICKER', 'RFID_TAG', 'FASTAG_LINKED'] as const;
export type TagType = (typeof TAG_TYPES)[number];
export const STICKER_STATUSES = ['ISSUED', 'RETURNED', 'LOST', 'REVOKED', 'EXPIRED', 'REPLACED'] as const;
export type StickerStatus = (typeof STICKER_STATUSES)[number];
export const REPLACE_REASONS = ['LOST', 'DAMAGED', 'OTHER'] as const;
export type ReplaceReason = (typeof REPLACE_REASONS)[number];

export const VIOLATION_TYPES = [
  'WRONG_SLOT',
  'UNREGISTERED_VEHICLE',
  'BLOCKING',
  'DOUBLE_PARKING',
  'NO_PARKING_ZONE',
  'GUEST_OVERSTAY',
  'OTHER',
] as const;
export type ViolationType = (typeof VIOLATION_TYPES)[number];
export const VIOLATION_SOURCES = ['RESIDENT', 'GUARD', 'ADMIN', 'SYSTEM'] as const;
export type ViolationSource = (typeof VIOLATION_SOURCES)[number];
export const VIOLATION_STATUSES = [
  'OPEN',
  'OWNER_NOTIFIED',
  'ACKNOWLEDGED',
  'ESCALATED',
  'RESOLVED',
  'DISMISSED',
] as const;
export type ViolationStatus = (typeof VIOLATION_STATUSES)[number];
export const FINAL_VIOLATION_STATUSES: readonly ViolationStatus[] = ['RESOLVED', 'DISMISSED'];
export const OPEN_VIOLATION_STATUSES: readonly ViolationStatus[] = [
  'OPEN',
  'OWNER_NOTIFIED',
  'ACKNOWLEDGED',
  'ESCALATED',
];
/** 8.22 resident report types offered by the screen (11.2); the route accepts every type. */
export const RESIDENT_REPORT_TYPES: readonly ViolationType[] = ['WRONG_SLOT', 'BLOCKING', 'OTHER'];

export const PRIORITY_GROUPS = ['NO_SLOT', 'ADDITIONAL'] as const;
export type PriorityGroup = (typeof PRIORITY_GROUPS)[number];
export const WAITLIST_STATUSES = [
  'WAITING',
  'OFFERED',
  'ALLOTTED',
  'DECLINED',
  'EXPIRED',
  'WITHDRAWN',
] as const;
export type WaitlistStatus = (typeof WAITLIST_STATUSES)[number];
export const OPEN_WAITLIST_STATUSES: readonly WaitlistStatus[] = ['WAITING', 'OFFERED'];
export const OFFER_SOURCES = ['FIFO', 'DRAW'] as const;
export type OfferSource = (typeof OFFER_SOURCES)[number];
export const DRAW_STATUSES = ['PENDING', 'CONFIRMED', 'REJECTED'] as const;
export type DrawStatus = (typeof DRAW_STATUSES)[number];
export const WAITLIST_MODES = ['FIFO', 'LOTTERY'] as const;
export type WaitlistMode = (typeof WAITLIST_MODES)[number];
/** BR-19-52 `errors[0].reason` of `WAITLIST_NOT_ELIGIBLE`. */
export const WAITLIST_NOT_ELIGIBLE_REASONS = ['NO_VEHICLE', 'ALREADY_HAS_SLOT'] as const;
export type WaitlistNotEligibleReason = (typeof WAITLIST_NOT_ELIGIBLE_REASONS)[number];

/** 8.12 lookup result kinds. */
export const LOOKUP_KINDS = ['RESIDENT', 'GUEST', 'NONE'] as const;
export type LookupKind = (typeof LOOKUP_KINDS)[number];

/** BR-19-23: the state and union-territory codes accepted for the standard series. */
export const STATE_CODES: readonly string[] = [
  'AN', 'AP', 'AR', 'AS', 'BR', 'CG', 'CH', 'DD', 'DL', 'GA', 'GJ', 'HP', 'HR', 'JH', 'JK', 'KA', 'KL', 'LA', 'LD', 'MH',
  'ML', 'MN', 'MP', 'MZ', 'NL', 'OD', 'OR', 'PB', 'PY', 'RJ', 'SK', 'TN', 'TR', 'TS', 'UK', 'UP', 'WB',
]; // prettier-ignore

// ------------------------------------------------------------------ numbers of sections 5 and 8
export const LIMITS = {
  slotCodeMax: 20,
  levelLabelMax: 20,
  notesMax: 300,
  evKwMin: 1,
  evKwMax: 60,
  mapMax: 10_000,
  bulkMax: 500,
  bulkPrefixMax: 10,
  bulkFromMax: 99_999,
  bulkPaddingMin: 1,
  bulkPaddingMax: 5,
  bulkPaddingDefault: 3,
  reasonMin: 5,
  reasonMax: 300,
  allotmentReasonMax: 200,
  endNoteMax: 300,
  /** BR-19-11 back-dating and forward window (days). */
  allotmentBackDays: 365,
  allotmentAheadDays: 365,
  /** 8.9 transfer date window. */
  transferBackDays: 30,
  chargeMaxPaise: 10_000_000,
  stickerFeeMaxPaise: 100_000,
  regNoInputMin: 4,
  regNoInputMax: 16,
  regNoMin: 4,
  regNoMax: 12,
  makeMax: 40,
  colourMax: 30,
  overLimitReasonMin: 5,
  overLimitReasonMax: 200,
  /** BR-19-28 document date window (years back / ahead). */
  docYearsBack: 5,
  docYearsAhead: 10,
  /** BR-19-29 reminder offsets (days before expiry). */
  reminderDays: [30, 7, 0] as readonly number[],
  stickerNoMin: 3,
  stickerNoMax: 30,
  stickerIssueBackDays: 30,
  stickerNoteMax: 200,
  stickerRenewalReminderDays: 30,
  guestNameMin: 2,
  guestNameMax: 80,
  /** BR-19-32 a pre-booking matches a check-in starting within ±60 minutes; BR-19-34 no-show after start + 60. */
  guestMatchMinutes: 60,
  guestNoShowMinutes: 60,
  /** BR-19-34 earliest pre-booking start: now + 15 minutes. */
  guestPreBookLeadMinutes: 15,
  /** BR-19-65 guest name and plate dropped after 90 days. */
  guestRetentionDays: 90,
  violationPhotosMin: 1,
  violationPhotosMax: 5,
  locationTextMin: 3,
  locationTextMax: 120,
  violationNoteMax: 500,
  resolutionNoteMax: 300,
  /** BR-19-42 merge window. */
  mergeWindowMinutes: 30,
  /** BR-19-48 blocking alerts per resident per hour. */
  blockingPerHour: 3,
  /** 13: resident violation reports per day. */
  residentReportsPerDay: 20,
  fineMinPaise: 100,
  fineMaxPaise: 1_000_000,
  fineDescriptionMin: 5,
  fineDescriptionMax: 300,
  offendersWindowMin: 7,
  offendersWindowMax: 180,
  offendersMinCountMax: 50,
  /** BR-19-65 violation photos unlinked after a final state. */
  violationPhotoRetentionDays: 365,
  preferenceNoteMax: 200,
  overrideReasonMin: 5,
  overrideReasonMax: 200,
  /** 8.16 onboarding `queuedAt` up to 5 years back. */
  queuedAtYearsBack: 5,
  drawSlotsMin: 1,
  drawSlotsMax: 200,
  seedTextMin: 8,
  seedTextMax: 120,
  /** 9.1 `parking.waitlist_offer_expiring` 24 hours before expiry. */
  offerExpiringHours: 24,
  /** BR-19-60 search query length after normalisation; at most 10 rows. */
  searchMin: 4,
  searchMax: 12,
  searchRows: 10,
  /** 8.11 admin list `q`. */
  listQMin: 2,
  /** BR-19-61 delta window and full snapshot size. */
  cacheDeltaMaxDays: 7,
  cacheFullMax: 20_000,
  lookupPerMinute: 120,
  searchPerMinute: 120,
  exportPerHour: 10,
  guestBookingsPerDayPerUnit: 10,
  listRangeMaxDays: 366,
  slotHistoryMax: 50,
  invoicesShown: 12,
  /** 8.14 photo URL lifetime (minutes). */
  photoUrlMinutes: 5,
  jobBatch: 200,
  retentionBatch: 500,
  purgeBatch: 1000,
} as const;
/** BR-19-11 open-ended upper date used by the overlap rule. */
export const OPEN_END_DATE = '9999-12-31';

// ------------------------------------------------------------------ audit actions (9.2)
export const AUDIT = {
  slotCreated: 'parking.slot.created',
  slotUpdated: 'parking.slot.updated',
  slotBulkCreated: 'parking.slot.bulk_created',
  slotArchived: 'parking.slot.archived',
  slotRestored: 'parking.slot.restored',
  slotDeleted: 'parking.slot.deleted',
  allotmentCreated: 'parking.allotment.created',
  allotmentUpdated: 'parking.allotment.updated',
  allotmentActivated: 'parking.allotment.activated',
  allotmentEnded: 'parking.allotment.ended',
  allotmentCancelled: 'parking.allotment.cancelled',
  allotmentTransferred: 'parking.allotment.transferred',
  allotmentSwapped: 'parking.allotment.swapped',
  allotmentCharged: 'parking.allotment.charged',
  vehicleRegistered: 'parking.vehicle.registered',
  vehicleUpdated: 'parking.vehicle.updated',
  vehicleVerified: 'parking.vehicle.verified',
  vehicleRejected: 'parking.vehicle.rejected',
  vehicleBlocked: 'parking.vehicle.blocked',
  vehicleUnblocked: 'parking.vehicle.unblocked',
  vehicleDeactivated: 'parking.vehicle.deactivated',
  vehicleAnonymised: 'parking.vehicle.anonymised',
  vehicleLookedUp: 'parking.vehicle.looked_up',
  vehicleExported: 'parking.vehicle.exported',
  vehicleDocumentDownloaded: 'parking.vehicle.document_downloaded',
  vehicleCacheDownloaded: 'parking.vehicle.cache_downloaded',
  stickerIssued: 'parking.sticker.issued',
  stickerReturned: 'parking.sticker.returned',
  stickerLost: 'parking.sticker.lost',
  stickerRevoked: 'parking.sticker.revoked',
  stickerReplaced: 'parking.sticker.replaced',
  stickerRenewed: 'parking.sticker.renewed',
  stickerExpired: 'parking.sticker.expired',
  violationReported: 'parking.violation.reported',
  violationMerged: 'parking.violation.merged',
  violationIdentified: 'parking.violation.identified',
  violationAcknowledged: 'parking.violation.acknowledged',
  violationEscalated: 'parking.violation.escalated',
  violationResolved: 'parking.violation.resolved',
  violationDismissed: 'parking.violation.dismissed',
  violationFined: 'parking.violation.fined',
  violationWarningSent: 'parking.violation.warning_sent',
  waitlistJoined: 'parking.waitlist.joined',
  waitlistOffered: 'parking.waitlist.offered',
  waitlistAccepted: 'parking.waitlist.accepted',
  waitlistDeclined: 'parking.waitlist.declined',
  waitlistExpired: 'parking.waitlist.expired',
  waitlistWithdrawn: 'parking.waitlist.withdrawn',
  drawRun: 'parking.waitlist.drawn',
  drawConfirmed: 'parking.waitlist.draw_confirmed',
  drawRejected: 'parking.waitlist.draw_rejected',
  guestBooked: 'parking.guest.booked',
  guestCheckedIn: 'parking.guest.checked_in',
  guestCheckedOut: 'parking.guest.checked_out',
  guestCancelled: 'parking.guest.cancelled',
  guestOverstayed: 'parking.guest.overstayed',
} as const;

// ------------------------------------------------------------------ realtime (9.3)
export const RT = {
  vehiclesChanged: 'parking.vehicles.changed',
  guestUpdated: 'parking.guest.updated',
  violationCreated: 'parking.violation.created',
  violationUpdated: 'parking.violation.updated',
  slotsChanged: 'parking.slots.changed',
  waitlistUpdated: 'parking.waitlist.updated',
  changed: 'parking.changed',
  violationReported: 'parking.violation.reported',
} as const;
export const roomGate = (societyId: number): string => `society:${societyId}:gate`;
export const roomAdmin = (societyId: number): string => `society:${societyId}:admin`;
export const roomUnit = (unitId: number): string => `unit:${unitId}`;

// ------------------------------------------------------------------ notification templates (section 10)
export const NOTIFY = {
  allotmentCreated: 'parking.allotment_created',
  allotmentEnded: 'parking.allotment_ended',
  allotmentConflict: 'parking.allotment_conflict',
  vehiclePending: 'parking.vehicle_pending',
  vehicleVerified: 'parking.vehicle_verified',
  vehicleRejected: 'parking.vehicle_rejected',
  vehicleBlocked: 'parking.vehicle_blocked',
  vehicleRemoved: 'parking.vehicle_removed',
  documentExpiring: 'parking.document_expiring',
  documentExpired: 'parking.document_expired',
  stickerRenewalDue: 'parking.sticker_renewal_due',
  guestParked: 'parking.guest_parked',
  guestOverstay: 'parking.guest_overstay',
  violationOwner: 'parking.violation_owner',
  violationUnidentified: 'parking.violation_unidentified',
  violationUpdate: 'parking.violation_update',
  violationEscalated: 'parking.violation_escalated',
  blockingAlert: 'parking.blocking_alert',
  repeatOffenderWarning: 'parking.repeat_offender_warning',
  unknownVehicle: 'parking.unknown_vehicle',
  waitlistOffer: 'parking.waitlist_offer',
  waitlistOfferExpiring: 'parking.waitlist_offer_expiring',
  lotteryPending: 'parking.lottery_pending',
  lotteryResult: 'parking.lottery_result',
  evReadingMissing: 'parking.ev_reading_missing',
  chargeFailed: 'parking.charge_failed',
} as const;
export type ParkingTemplateKey = (typeof NOTIFY)[keyof typeof NOTIFY];

// ------------------------------------------------------------------ error codes (section 12 and the standard codes it uses)
export const ERR = {
  slotNotFound: 'SLOT_NOT_FOUND',
  allotmentNotFound: 'ALLOTMENT_NOT_FOUND',
  vehicleNotFound: 'VEHICLE_NOT_FOUND',
  stickerNotFound: 'STICKER_NOT_FOUND',
  violationNotFound: 'VIOLATION_NOT_FOUND',
  waitlistEntryNotFound: 'WAITLIST_ENTRY_NOT_FOUND',
  drawNotFound: 'DRAW_NOT_FOUND',
  documentNotFound: 'DOCUMENT_NOT_FOUND',
  unitNotFound: 'UNIT_NOT_FOUND',
  locationNotFound: 'LOCATION_NOT_FOUND',
  visitorEntryNotFound: 'VISITOR_ENTRY_NOT_FOUND',
  slotCodeExists: 'SLOT_CODE_EXISTS',
  unitAlreadyLinkedToSlot: 'UNIT_ALREADY_LINKED_TO_SLOT',
  slotHasAllotments: 'SLOT_HAS_ALLOTMENTS',
  slotHasHistory: 'SLOT_HAS_HISTORY',
  slotAlreadyAllotted: 'SLOT_ALREADY_ALLOTTED',
  slotOnOffer: 'SLOT_ON_OFFER',
  allotmentHasRental: 'ALLOTMENT_HAS_RENTAL',
  vehicleAlreadyRegistered: 'VEHICLE_ALREADY_REGISTERED',
  stickerNumberExists: 'STICKER_NUMBER_EXISTS',
  tagUidInUse: 'TAG_UID_IN_USE',
  fastagInUse: 'FASTAG_IN_USE',
  vehicleHasActiveSticker: 'VEHICLE_HAS_ACTIVE_STICKER',
  waitlistAlreadyJoined: 'WAITLIST_ALREADY_JOINED',
  notHeadOfQueue: 'NOT_HEAD_OF_QUEUE',
  drawPendingConfirmation: 'DRAW_PENDING_CONFIRMATION',
  guestSlotUnavailable: 'GUEST_SLOT_UNAVAILABLE',
  noFreeGuestSlot: 'NO_FREE_GUEST_SLOT',
  guestAlreadyParked: 'GUEST_ALREADY_PARKED',
  locationInvalid: 'LOCATION_INVALID',
  parkingUnitInvalid: 'PARKING_UNIT_INVALID',
  evMeterInvalid: 'EV_METER_INVALID',
  slotOutOfService: 'SLOT_OUT_OF_SERVICE',
  slotNotAllottable: 'SLOT_NOT_ALLOTTABLE',
  slotNotGuest: 'SLOT_NOT_GUEST',
  slotClassMismatch: 'SLOT_CLASS_MISMATCH',
  unitNotEligible: 'UNIT_NOT_ELIGIBLE',
  reasonRequired: 'REASON_REQUIRED',
  allotmentDatesInvalid: 'ALLOTMENT_DATES_INVALID',
  parkingUnitOwnerMismatch: 'PARKING_UNIT_OWNER_MISMATCH',
  documentRequired: 'DOCUMENT_REQUIRED',
  rentalParentInvalid: 'RENTAL_PARENT_INVALID',
  rentalOfRented: 'RENTAL_OF_RENTED',
  rentalSameUnit: 'RENTAL_SAME_UNIT',
  rentalOutsideParent: 'RENTAL_OUTSIDE_PARENT',
  chargeInvalid: 'CHARGE_INVALID',
  vehicleNumberInvalid: 'VEHICLE_NUMBER_INVALID',
  plateFormatNotAllowed: 'PLATE_FORMAT_NOT_ALLOWED',
  vehicleLimitExceeded: 'VEHICLE_LIMIT_EXCEEDED',
  ownerNotLinked: 'OWNER_NOT_LINKED',
  guestWindowInvalid: 'GUEST_WINDOW_INVALID',
  guestBookingLimit: 'GUEST_BOOKING_LIMIT',
  stickerVehicleNotActive: 'STICKER_VEHICLE_NOT_ACTIVE',
  violationPhotoRequired: 'VIOLATION_PHOTO_REQUIRED',
  violationPlaceRequired: 'VIOLATION_PLACE_REQUIRED',
  violationSelfReport: 'VIOLATION_SELF_REPORT',
  violationNotFineable: 'VIOLATION_NOT_FINEABLE',
  fineAmountInvalid: 'FINE_AMOUNT_INVALID',
  waitlistNotEligible: 'WAITLIST_NOT_ELIGIBLE',
  waitlistDuesOutstanding: 'WAITLIST_DUES_OUTSTANDING',
  evPreferenceMismatch: 'EV_PREFERENCE_MISMATCH',
  offerExpired: 'OFFER_EXPIRED',
  drawNoEntries: 'DRAW_NO_ENTRIES',
  drawSlotsInvalid: 'DRAW_SLOTS_INVALID',
  fileNotLinkable: 'FILE_NOT_LINKABLE',
  chargeHeadNotFound: 'CHARGE_HEAD_NOT_FOUND',
  chargeHeadArchived: 'CHARGE_HEAD_ARCHIVED',
  noBillTo: 'NO_BILL_TO',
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
  /** Module 08 unit guard reason (BR-19-62). */
  unitHasParking: 'UNIT_HAS_PARKING',
  /** Foundation stubs answer 501 until their part fills them. */
  notImplemented: 'NOT_IMPLEMENTED_IN_FOUNDATION',
} as const;
/** Module 11 errors that roll back a parking write and pass through unchanged (BR-19-21) or fail one job row (9.1). */
export const BILLING_PASS_THROUGH: readonly string[] = [
  ERR.chargeHeadNotFound,
  ERR.chargeHeadArchived,
  ERR.noBillTo,
];
