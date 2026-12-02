import type { Transaction } from 'sequelize';
import type { Ctx, SystemCtx } from '../../types/context';
import type {
  AdmitMode,
  BlacklistAction,
  DecisionSource,
  Destination,
  EntrySource,
  EntryStatus,
  GateEventType,
  IncidentCategory,
  Observation,
  PassType,
  ScanMethod,
  Severity,
  SosCategory,
  SosVia,
  SyncConflict,
  VisitorType,
} from './gate.constants';

export type { Ctx, SystemCtx, Transaction };

/** One item of `guard_devices.guardPins` (7.3). Never returned by an API. */
export interface GuardPin {
  userId: number;
  pinHash: string;
  setAt: string;
  failedCount: number;
  lockedUntil: string | null;
}

/** `guard_shifts.handoverSnapshot` (BR-17-11), computed by the server at shift end. */
export interface HandoverSnapshot {
  insideCount: number;
  waitingCount: number;
  deliveriesAtGate: number;
  openIncidents: number;
  keysOut: number;
}

/** One plan of the setting `visitors.patrolPlans` (8.6.3). */
export interface PatrolPlan {
  key: string;
  name: string;
  startTimes: string[];
  windowMinutes: number;
  checkpointIds: number[];
  ordered?: boolean;
  active?: boolean;
}

/** Where a gate action happens: the paired device (BR-17-1) and its gate. `deviceId` is null for admin and resident callers. */
export interface GateSite {
  deviceId: number | null;
  gateNodeId: number | null;
}

/** Offline metadata every gate write carries (8.2, BR-17-57). */
export interface OfflineMeta {
  clientEventId?: string | null;
  deviceRecordedAt?: string | Date | null;
}

// ------------------------------------------------------------------ visitors and entries
export interface WalkInInput extends OfflineMeta {
  clientEventId: string;
  visitorType: VisitorType;
  name: string;
  mobile?: string | null;
  company?: string | null;
  destination?: Destination;
  unitIds?: number[];
  admitMode: AdmitMode;
  decidedByName?: string | null;
  decisionNote?: string | null;
  purpose?: string | null;
  guestCount?: number;
  vehicleNumber?: string | null;
  expectedMinutes?: number | null;
  isOvernight?: boolean;
  photoFileId?: number | null;
}
export interface WalkInResult {
  entries: EntryDto[];
  approverCounts: Record<string, number>;
  callFlat: boolean;
  duplicate: boolean;
}

/** 8.2 `EntryDto` (gate, resident and admin). `watchlist` and `syncConflict` are removed for `/me/*` by the caller. */
export interface EntryDto {
  id: number;
  status: EntryStatus;
  visitorType: VisitorType;
  destination: Destination;
  unitId: number | null;
  unitLabel: string | null;
  visitor: {
    id: number;
    name: string;
    mobileMasked: string | null;
    mobile?: string | null;
    visitCount: number;
    lastVisitAt: Date | null;
  };
  purpose: string | null;
  guestCount: number;
  vehicleNumber: string | null;
  source: EntrySource;
  passId: number | null;
  decisionSource: DecisionSource | null;
  decidedByName: string | null;
  decidedAt: Date | null;
  decisionNote: string | null;
  approvalExpiresAt: Date | null;
  approvalRequestCount: number;
  approverCount: number;
  entryGate: { id: number; name: string } | null;
  exitGate: { id: number; name: string } | null;
  checkedInAt: Date | null;
  checkedOutAt: Date | null;
  expectedMinutes: number | null;
  isOvernight: boolean;
  hasPhoto: boolean;
  watchlist: { entryId: number; reason: string } | null;
  syncConflict: SyncConflict | null;
  version: number;
  createdAt: Date;
}

/** Who decides or acts on an entry. */
export type EntryActor =
  | { kind: 'RESIDENT'; userId: number; name: string; source: 'APP' | 'WHATSAPP' }
  | { kind: 'GUARD'; userId: number; name: string }
  | { kind: 'ADMIN'; userId: number; name: string }
  | { kind: 'SYSTEM' };

// ------------------------------------------------------------------ passes
export interface PassFacts {
  status: 'ACTIVE' | 'USED' | 'EXPIRED' | 'CANCELLED';
  passType: PassType;
  validFrom: Date | null;
  validUntil: Date | null;
  maxEntries: number | null;
  entriesUsed: number;
  startDate: string | null;
  endDate: string | null;
  daysOfWeek: number | null;
  windowStart: string | null;
  windowEnd: string | null;
  lastUsedDate: string | null;
  lastUsedAt: Date | null;
}
export type PassCheck =
  | { ok: true }
  | {
      ok: false;
      code: 'PASS_USED' | 'PASS_NOT_VALID_NOW' | 'PASS_EXPIRED' | 'PASS_CANCELLED';
      lastUsedAt?: Date | null;
      nextWindow?: { from: Date; until: Date } | null;
    };
export interface QrPayload {
  p: number;
  s: number;
  n: string;
  e: number;
}

// ------------------------------------------------------------------ blacklist
export interface BlacklistMatch {
  action: BlacklistAction | null;
  entryId: number | null;
  reason: string | null;
  possibleMatches: number[];
  mobileLast4?: string | null;
  vehicleNumber?: string | null;
}

// ------------------------------------------------------------------ deliveries
export interface DeliveryReceiveInput extends OfflineMeta {
  clientEventId: string;
  unitId: number;
  courierName: string;
  recipientName?: string | null;
  packageCount?: number;
  shelfLabel?: string | null;
  isPerishable?: boolean;
  photoFileId?: number | null;
}
export interface DeliveryCollectInput extends OfflineMeta {
  method: 'CODE' | 'RESIDENT_CONFIRMED' | 'OVERRIDE';
  code?: string | null;
  collectedByName: string;
  overrideReason?: string | null;
}

// ------------------------------------------------------------------ SOS and incidents
export interface SosRaiseInput {
  category: SosCategory;
  unitId?: number | null;
  locationNodeId?: number | null;
  note?: string | null;
  startBroadcast?: boolean;
  latitude?: number | null;
  longitude?: number | null;
  clientEventId?: string | null;
}
export interface SosRaiseResult {
  id: number;
  status: string;
  category: SosCategory;
  unitLabel: string | null;
  createdAt: Date;
  notified: { guardsOnDuty: number; committee: number; emergencyContacts: number };
  duplicate: boolean;
}
export interface SosRaiseOpts {
  via: SosVia;
  site?: GateSite;
}
export interface IncidentCreateInput {
  title: string;
  category: IncidentCategory;
  severity?: Severity;
  description: string;
  occurredAt: string | Date;
  locationNodeId?: number | null;
  locationText?: string | null;
  involvedUnitIds?: number[];
  fileIds?: number[];
  clientEventId?: string | null;
  deviceRecordedAt?: string | Date | null;
}

// ------------------------------------------------------------------ patrol scans (pure check input)
export interface ScanFacts {
  method: ScanMethod;
  scannedAt: Date;
  receivedAt: Date;
  online: boolean;
  scheduledStart: Date;
  windowEnd: Date;
  checkpoint: { latitude: number | null; longitude: number | null; radiusMeters: number };
  location: { latitude: number; longitude: number; accuracyMeters: number | null } | null;
  observation?: Observation;
}

// ------------------------------------------------------------------ offline events (8.12.3)
export interface GateEvent {
  clientEventId: string;
  type: GateEventType;
  deviceRecordedAt: string;
  targetId?: number;
  targetClientEventId?: string;
  payload: Record<string, unknown>;
}
export interface GateEventResult {
  status: 'APPLIED' | 'DUPLICATE' | 'CONFLICT' | 'REJECTED';
  entityType: string;
  entityId: number | null;
  code?: string;
  message?: string;
}
