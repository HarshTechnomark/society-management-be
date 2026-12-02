import type {
  AllotmentSource,
  AllotmentStatus,
  ChargeMode,
  DrawStatus,
  EndReason,
  EvChargerType,
  FuelType,
  Occupancy,
  PlateFormat,
  PriorityGroup,
  SizeCategory,
  SlotStatus,
  SlotUsage,
  StickerStatus,
  StructureType,
  TagType,
  Tenure,
  VehicleClass,
  VehicleStatus,
  VehicleWarning,
  ViolationSource,
  ViolationStatus,
  ViolationType,
  WaitlistMode,
  WaitlistStatus,
} from './parking.constants';

/**
 * Shapes of module 19: settings, pure-rule inputs and outputs, and the response DTOs of section 8 (the RESPONSE CONTRACT in README.md). Every money
 * amount is integer paise; dates are `YYYY-MM-DD` (society local); instants are ISO strings in responses.
 */

// ------------------------------------------------------------------ settings (7.7)
export interface ParkingSettings {
  maxFourWheelersPerUnit: number;
  maxTwoWheelersPerUnit: number;
  requireVehicleVerification: boolean;
  allowOtherPlateFormat: boolean;
  lookupShowsOwnerName: boolean;
  defaultChargeMode: ChargeMode;
  defaultMonthlyChargeFourWheelerPaise: number;
  defaultMonthlyChargeTwoWheelerPaise: number;
  evTariffPerKwhPaise: number;
  guestSlotMaxHours: number;
  guestOverstayGraceMinutes: number;
  guestOverstayFeePerHourPaise: number;
  guestPreBookMaxDaysAhead: number;
  guestPreBookMaxPerUnitPerDay: number;
  stickerValidityMonths: number;
  stickerFeePaise: number;
  stickerReplacementFeePaise: number;
  violationEscalationMinutes: number;
  repeatOffenderWarnCount: number;
  repeatOffenderWindowDays: number;
  defaultFinePaise: number;
  waitlistMode: WaitlistMode;
  waitlistRequiresVehicle: boolean;
  waitlistOnlyWithoutSlot: boolean;
  waitlistBlockOnDues: boolean;
  waitlistDuesLimitPaise: number;
  offerAcceptDays: number;
  inactiveVehicleRetentionDays: number;
}

// ------------------------------------------------------------------ pure-rule shapes
/** BR-19-23 result. */
export interface NormalisedPlate {
  regNo: string;
  plateFormat: PlateFormat;
}
/** A date range (`toDate` null = open-ended), BR-19-11 / BR-19-12. */
export interface DateRange {
  fromDate: string;
  toDate: string | null;
}
/** An existing allotment as the conflict check reads it (BR-19-12). */
export interface AllotmentSpan extends DateRange {
  id: number;
  unitId: number | null;
  unitLabel?: string | null;
  tenure: Tenure;
  parentAllotmentId: number | null;
  status: AllotmentStatus;
}
/** A guest window as the guest overlap check reads it (BR-19-31). */
export interface GuestSpan {
  id: number;
  startsAt: Date;
  endsAt: Date;
}
/** BR-19-57 lottery input entry. */
export interface LotteryEntry {
  entryId: number;
  priorityGroup: PriorityGroup;
}
export interface LotteryRanked extends LotteryEntry {
  drawHash: string;
  rank: number;
  /** `slotIds[rank − 1]` for ranks 1…k, else null. */
  slotId: number | null;
}
export interface LotteryResult {
  algorithm: 'LOTTERY_V1';
  seedText: string;
  snapshotHash: string;
  entries: LotteryRanked[];
}
/** BR-19-53 queue row. */
export interface QueueRow {
  id: number;
  priorityGroup: PriorityGroup;
  queuedAt: Date;
}

// ------------------------------------------------------------------ DTOs (section 8)
export interface IdLabel {
  id: number;
  label: string;
}
/** 8.2 slot list item (and the 8.3 POST/PATCH and 8.5 responses). EV and map fields only with the Premium feature. */
export interface SlotItemDto {
  id: number;
  slotCode: string;
  structureType: StructureType;
  vehicleClass: VehicleClass;
  slotUsage: SlotUsage;
  isCovered: boolean;
  sizeCategory: SizeCategory;
  levelLabel: string | null;
  location: { id: number; pathLabel: string } | null;
  parkingUnit: IdLabel | null;
  isEvCharging: boolean;
  evChargerType?: EvChargerType | null;
  evRatedKw?: string | null;
  evMeterId?: number | null;
  mapX?: number | null;
  mapY?: number | null;
  status: SlotStatus;
  version: number;
  /** An OFFERED waitlist entry holds the slot (BR-19-18); README deviation, not in 8.2. */
  onOffer: boolean;
  current: {
    allotmentId: number;
    tenure: Tenure;
    unitId: number;
    unitLabel: string;
    fromDate: string;
    toDate: string | null;
    user: { allotmentId: number; unitLabel: string; toDate: string | null } | null;
  } | null;
}
export interface SlotDetailDto extends SlotItemDto {
  notes: string | null;
  allotments: {
    id: number;
    tenure: Tenure;
    unitLabel: string | null;
    fromDate: string;
    toDate: string | null;
    status: AllotmentStatus;
    endReason: EndReason | null;
  }[];
  openViolations: number;
  offer: { waitlistId: number; unitLabel: string; offerExpiresAt: string } | null;
}
export interface ClassCounts {
  total: number;
  allotted: number;
  free: number;
  outOfService: number;
}
/** 8.2 summary and `parkingReports.occupancy` (9.4). */
export interface ParkingSummaryDto {
  total: number;
  byClass: Record<VehicleClass, ClassCounts>;
  guest: { total: number; occupied: number };
  waitlist: Record<VehicleClass, number>;
  pendingVehicles: number;
  openViolations: number;
}
export interface MapDto {
  location: { id: number; pathLabel: string };
  slots: {
    id: number;
    slotCode: string;
    mapX: number | null;
    mapY: number | null;
    vehicleClass: VehicleClass;
    slotUsage: SlotUsage;
    isEvCharging: boolean;
    status: SlotStatus;
    occupancy: Occupancy;
  }[];
}
/** 8.6 allotment item. */
export interface AllotmentDto {
  id: number;
  slot: { id: number; slotCode: string; vehicleClass: VehicleClass };
  unit: IdLabel | null;
  tenure: Tenure;
  source: AllotmentSource;
  status: AllotmentStatus;
  fromDate: string;
  toDate: string | null;
  parentAllotmentId: number | null;
  chargeMode: ChargeMode;
  monthlyChargePaise: number;
  lastBilledMonth: string | null;
  oneTimeChargePaise: number;
  oneTimeInvoiceId: number | null;
  documentFileId: number | null;
  reason: string | null;
  endReason: EndReason | null;
  version: number;
}
export interface RaisedInvoice {
  invoiceId: number;
  invoiceNo: string;
  totalPaise: number;
}
/** 8.11 vehicle item (admin). */
export interface VehicleDto {
  id: number;
  unit: IdLabel;
  owner: { residentId: number; name: string } | null;
  regNo: string | null;
  regNoDisplay: string;
  plateFormat: PlateFormat;
  vehicleClass: VehicleClass;
  fuelType: FuelType;
  make: string | null;
  model: string | null;
  colour: string | null;
  status: VehicleStatus;
  isOverLimit: boolean;
  insuranceValidTo: string | null;
  pucValidTo: string | null;
  documents: { RC: boolean; INSURANCE: boolean; PUC: boolean };
  stickers: { id: number; stickerNo: string; tagType: TagType; status: StickerStatus }[];
  version: number;
}
export interface VehicleWriteDto extends VehicleDto {
  warnings: VehicleWarning[];
}
/** `vehicles.listForUnit` (modules 17, 25): no files, no owner contact. */
export interface VehicleSummaryDto {
  id: number;
  regNo: string | null;
  regNoDisplay: string;
  vehicleClass: VehicleClass;
  make: string | null;
  model: string | null;
  colour: string | null;
  status: VehicleStatus;
  stickers: string[];
}
/** 8.13 sticker. */
export interface StickerDto {
  id: number;
  vehicleId: number;
  regNo: string | null;
  unitLabel: string;
  tagType: TagType;
  stickerNo: string;
  rfidUid: string | null;
  fastagId: string | null;
  status: StickerStatus;
  issuedOn: string;
  validTo: string | null;
  feePaise: number;
  feeInvoiceId: number | null;
  version: number;
}
/** 8.14 admin violation item (reporter visible to `parking.violations.view` only). */
export interface ViolationAdminDto {
  id: number;
  violationNo: string;
  violationType: ViolationType;
  source: ViolationSource;
  status: ViolationStatus;
  regNo: string | null;
  regNoDisplay: string | null;
  slot: { id: number; slotCode: string } | null;
  locationNodeId: number | null;
  locationText: string | null;
  offenderUnit: IdLabel | null;
  reporter: { name: string | null; unitLabel: string | null; source: ViolationSource };
  photoCount: number;
  duplicateCount: number;
  isConfirmed: boolean | null;
  finePaise: number | null;
  ruleViolationId: number | null;
  fineLeviedAt: string | null;
  escalatedAt: string | null;
  createdAt: string;
  version: number;
}
/** 8.22 `againstMyUnits` item: NEVER any reporter field (BR-19-44). */
export interface ViolationOffenderDto {
  id: number;
  violationNo: string;
  violationType: ViolationType;
  regNo: string | null;
  slotCode: string | null;
  status: ViolationStatus;
  createdAt: string;
  photoUrl: string | null;
  version: number;
}
/** Deviation (README) `GET /gate/parking/violations` item: no reporter identity, photos, notes or fine fields. */
export interface ViolationGateDto {
  id: number;
  violationNo: string;
  violationType: ViolationType;
  status: ViolationStatus;
  regNo: string | null;
  regNoDisplay: string | null;
  slotCode: string | null;
  location: string | null;
  locationText: string | null;
  offenderUnitLabel: string | null;
  createdAt: string;
  escalatedAt: string | null;
  version: number;
}
/** 8.14 create / merge response. */
export interface ViolationCreateDto {
  id: number;
  violationNo: string;
  status: ViolationStatus;
  offenderUnitLabel: string | null;
  merged: boolean;
  version: number;
}
/** 8.16 waitlist item (resident variant without other flats' labels). */
export interface WaitlistItemDto {
  id: number;
  unitLabel: string;
  vehicleClass: VehicleClass;
  wantsEv: boolean;
  preferCovered: boolean;
  priorityGroup: PriorityGroup;
  status: WaitlistStatus;
  queuedAt: string;
  queuePosition: number | null;
  offeredSlot: { id: number; slotCode: string } | null;
  offerExpiresAt: string | null;
  drawRef: string | null;
  drawRank: number | null;
  drawStatus: DrawStatus | null;
  version: number;
}
/** 8.17 draw result (the `/me` variant masks other flats as `X-XXXX`). */
export interface DrawDto {
  drawRef: string;
  drawKey: string;
  algorithm: 'LOTTERY_V1';
  seedText: string;
  snapshotHash: string;
  drawStatus: DrawStatus;
  drawnBy: { id: number; name: string } | null;
  resultFileId: number | null;
  entries: {
    entryId: number;
    unitLabel: string;
    priorityGroup: PriorityGroup;
    drawHash: string;
    rank: number;
    slotCode: string | null;
  }[];
}
/**
 * Draws list item (`GET /parking/waitlist/draws`, documented deviation: the spec has no list route but section 11.1 shows a "draws list
 * with status"). The `DrawDto` header without `entries`, plus counts and instants.
 */
export interface DrawSummaryDto extends Omit<DrawDto, 'entries'> {
  vehicleClass: VehicleClass;
  drawnAt: string | null;
  decidedAt: string | null;
  decidedBy: { id: number; name: string } | null;
  entryCount: number;
  slotCount: number;
}
/** `/me/parking` `recentDraws` item: a lottery the flat won and accepted in the last 30 days (link to `/me/parking/draws/:drawKey`). */
export interface MeRecentDrawDto {
  entryId: number;
  vehicleClass: VehicleClass;
  drawRef: string;
  drawKey: string;
  drawStatus: DrawStatus;
  drawRank: number | null;
  allotmentId: number | null;
  closedAt: string | null;
}
/** 8.12 lookup result (BR-19-59): never a phone number, email, file or reporter field. */
export type LookupResult =
  | {
      kind: 'RESIDENT';
      regNo: string;
      vehicleClass: VehicleClass;
      make: string | null;
      model: string | null;
      colour: string | null;
      status: VehicleStatus;
      unitLabel: string;
      slots: string[];
      ownerFirstName?: string | null;
      stickers: string[];
      vehicleId: number;
      unitId: number;
    }
  | {
      kind: 'GUEST';
      regNo: string;
      guestName: string | null;
      hostUnitLabel: string | null;
      slotCode: string;
      guestEndsAt: string;
      status: AllotmentStatus;
    }
  | { kind: 'NONE'; regNo: string };
/** 8.23 cache feed item (BR-19-61). */
export interface CacheItem {
  regNo: string | null;
  vehicleClass: VehicleClass;
  make: string | null;
  colour: string | null;
  unitLabel: string;
  slots: string[];
  ownerFirstName: string | null;
  status: VehicleStatus;
  deleted: boolean;
}
export interface CacheFeedDto {
  full: boolean;
  serverTime: string;
  items: CacheItem[];
}
/** 8.25 guest session (also `guestParking.checkIn/checkOut`). */
export interface GuestSessionDto {
  id: number;
  slotCode: string;
  guestName: string | null;
  guestRegNo: string | null;
  hostUnitLabel: string | null;
  status: AllotmentStatus;
  guestStartsAt: string;
  guestEndsAt: string;
  guestCheckedInAt: string | null;
  guestCheckedOutAt: string | null;
  oneTimeChargePaise: number;
  oneTimeInvoiceId: number | null;
  version: number;
}
/** 8.24 gate guest-slot board. */
export interface GuestSlotsDto {
  free: { id: number; slotCode: string; vehicleClass: VehicleClass; location: string | null }[];
  active: {
    id: number;
    slotCode: string;
    guestName: string | null;
    guestRegNo: string | null;
    hostUnitLabel: string | null;
    guestEndsAt: string;
    overstay: boolean;
  }[];
  bookingsToday: {
    id: number;
    slotCode: string;
    guestName: string | null;
    guestRegNo: string | null;
    hostUnitLabel: string | null;
    guestStartsAt: string;
    guestEndsAt: string;
  }[];
}
/** 8.18 `/me/parking` per flat (feature-gated parts omitted when off). */
export interface MeParkingUnitDto {
  unitId: number;
  unitLabel: string;
  slots: {
    allotmentId: number;
    slotId: number;
    slotCode: string;
    tenure: Tenure;
    fromDate: string;
    toDate: string | null;
    location: string | null;
    isEvCharging: boolean;
    monthlyChargePaise: number;
  }[];
  vehicles: {
    id: number;
    regNoDisplay: string;
    vehicleClass: VehicleClass;
    status: VehicleStatus;
    insuranceValidTo: string | null;
    stickers: string[];
    version: number;
  }[];
  limits?: Record<VehicleClass, { limit: number; current: number }>;
  waitlist?: WaitlistItemDto[];
  guestBookings?: GuestSessionDto[];
  openViolationsAgainstUnit?: number;
  recentDraws?: MeRecentDrawDto[];
}
/** 8.10 reconcile row. */
export interface ReconcileRowDto {
  unitId: number;
  unitLabel: string;
  allotments: { allotmentId: number; slotCode: string; chargeMode: ChargeMode; monthlyChargePaise: number }[];
  expectedPaise: number;
  adhocInvoicedPaise: number;
}
/** 8.15 repeat offender row. */
export interface OffenderRowDto {
  unitId: number;
  unitLabel: string;
  confirmedCount: number;
  lastViolationAt: string;
  finedCount: number;
  warningSentAt: string | null;
}
