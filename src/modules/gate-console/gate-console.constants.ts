import { ENT as GATE_ENT, GATE_QUEUE, PERM as GATE_PERM, type GateEventType } from '../gate/gate.constants';

/** Module 27 (guard console, sub-module 27.1 offline sync). Constants of spec sections 2, 7.1, 8, 9, 10 and 12. */

export { GATE_QUEUE };

export const PERM = {
  gateView: GATE_PERM.gateVisitorsView,
  guardsView: GATE_PERM.guardsView,
  guardsEdit: GATE_PERM.guardsEdit,
} as const;

export const ENT = { offlineConsole: GATE_ENT.offlineConsole } as const;

/** Section 8.9 table A: permission and entitlement per batch event type (`null` = always on, never checked). */
export const EVENT_RULES: Record<GateEventType, { permission: string; entitlement: string | null }> = {
  VISITOR_ENTRY_CREATE: { permission: GATE_PERM.gateVisitorsCreate, entitlement: GATE_ENT.walkIn },
  VISITOR_ENTRY_DECISION: { permission: GATE_PERM.gateVisitorsEdit, entitlement: GATE_ENT.walkIn },
  VISITOR_ENTRY_CHECK_IN: { permission: GATE_PERM.gateVisitorsEdit, entitlement: GATE_ENT.walkIn },
  VISITOR_ENTRY_EXIT: { permission: GATE_PERM.gateVisitorsEdit, entitlement: GATE_ENT.walkIn },
  VISITOR_ENTRY_CANCEL: { permission: GATE_PERM.gateVisitorsEdit, entitlement: GATE_ENT.walkIn },
  PASS_ADMIT: { permission: GATE_PERM.gateVisitorsCreate, entitlement: GATE_ENT.preApproved },
  DELIVERY_RECEIVE: { permission: GATE_PERM.gateDeliveriesCreate, entitlement: GATE_ENT.parcels },
  DELIVERY_COLLECT: { permission: GATE_PERM.gateDeliveriesEdit, entitlement: GATE_ENT.parcels },
  DELIVERY_RETURN: { permission: GATE_PERM.gateDeliveriesEdit, entitlement: GATE_ENT.parcels },
  PATROL_SCAN: { permission: GATE_PERM.gatePatrolCreate, entitlement: GATE_ENT.patrol },
  INCIDENT_CREATE: { permission: GATE_PERM.gatePatrolCreate, entitlement: GATE_ENT.incidents },
  SOS_RAISE: { permission: GATE_PERM.gateSos, entitlement: null },
  SOS_ACK: { permission: GATE_PERM.gateSos, entitlement: null },
  SOS_RESOLVE: { permission: GATE_PERM.gateSos, entitlement: null },
  KEY_ISSUE: { permission: GATE_PERM.gateVisitorsEdit, entitlement: GATE_ENT.accessCards },
  KEY_RETURN: { permission: GATE_PERM.gateVisitorsEdit, entitlement: GATE_ENT.accessCards },
};

/** Section 8.5 `features`: flag → entitlement keys (on when any key is on; `true` = always on while a console exists). */
export const FEATURE_FLAGS: Record<string, readonly string[] | true> = {
  offlineConsole: [GATE_ENT.offlineConsole],
  walkIn: [GATE_ENT.walkIn],
  preApproved: [GATE_ENT.preApproved],
  parcelRoom: [GATE_ENT.parcels],
  blacklist: [GATE_ENT.blacklist],
  handover: [GATE_ENT.shiftHandover],
  patrol: [GATE_ENT.patrol],
  incidents: [GATE_ENT.incidents],
  keysAndCards: [GATE_ENT.accessCards],
  dashboard: [GATE_ENT.gateDashboard],
  vehicleLookup: ['parking.guard_vehicle_lookup'],
  guestParking: ['parking.visitor_parking'],
  parkingFines: ['parking.parking_fines'],
  staffEntry: ['staff.gate_entry_and_exit_for_help'],
  amenityCheckIn: ['amenities.qr_check_in'],
  moves: ['residents.move_in_workflow', 'residents.move_out_workflow'],
  renovations: ['residents.renovation_permits'],
  buildingIssues: true,
  sos: true,
};

/** Section 2.3 settings (module 08 namespace `console`). */
export const SETTING = {
  idleLockSeconds: 'console.idleLockSeconds',
  offlineMaxHours: 'console.offlineMaxHours',
  requireFullscreen: 'console.requireFullscreen',
  emergencyContacts: 'console.emergencyContacts',
} as const;
/** Section 2.3 platform settings (module 07). */
export const PLATFORM_SETTING = {
  minAppVersion: 'gate.minAppVersion',
  latestAppVersion: 'gate.latestAppVersion',
} as const;

export const LIMITS = {
  /** BR-27-38 */
  maxEvents: 50,
  maxBodyBytes: 512 * 1024,
  maxPayloadBytes: 16 * 1024,
  futureSkewMs: 5 * 60_000,
  maxClockOffsetMs: 86_400_000,
  maxSeq: 4_294_967_295,
  /** BR-27-35: a PROCESSING batch younger than this answers BATCH_IN_PROGRESS. */
  inProgressMs: 60_000,
  maxAttempts: 255,
  /** 8.3: 30 batch calls a minute per device. */
  ratePerMinute: 30,
  /** 8.6 */
  historyDays: 7,
  /** 8.7 */
  adminRangeDays: 90,
  /** BR-27-42 */
  retentionDays: 90,
  /** 11.3 Sync health banner: an ACTIVE device not synced for more than this many hours. */
  notSyncedHours: 24,
  /** 9.1 stale sweep */
  staleMinutes: 15,
  purgeBatch: 1000,
  /** Section 10: clock offset above this many minutes notifies `gate.device_clock_wrong`. */
  clockWrongMinutes: 10,
  /** 8.5 `limits` (BR-27-26, BR-27-32). */
  outboxEvents: 2000,
  mediaFiles: 300,
  mediaMegabytes: 60,
} as const;

export const ERR = {
  batchPayloadMismatch: 'BATCH_PAYLOAD_MISMATCH',
  batchInProgress: 'BATCH_IN_PROGRESS',
  batchOrderInvalid: 'BATCH_ORDER_INVALID',
  actorNotAllowed: 'ACTOR_NOT_ALLOWED',
  permissionDenied: 'PERMISSION_DENIED',
  featureNotInPlan: 'FEATURE_NOT_IN_PLAN',
  targetRejected: 'TARGET_REJECTED',
  notFound: 'NOT_FOUND',
} as const;

export const AUDIT = { batchReceived: 'gate.sync_batch.received' } as const;
export const ENTITY = { batch: 'offline_sync_batch' } as const;
export const RT = { syncCompleted: 'gate.sync.completed' } as const;
export const NOTIFY = {
  syncRejected: 'gate.sync_rejected',
  deviceClockWrong: 'gate.device_clock_wrong',
} as const;
export const JOBS = {
  purge: 'gate:sync-batch-purge',
  staleSweep: 'gate:sync-stale-sweep',
} as const;

/** Module 05 export / purge registration (9.4). Purge handlers run from the highest order down: 141 runs before module 17's `gate` (140). */
export const EXPORT_MODULE = 'gate-sync';
export const PURGE_ORDER = 141;
