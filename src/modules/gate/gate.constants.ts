/**
 * Names, enums, limits and keys of module 17 (sections 2, 5, 6, 7, 9, 10 and 12). The enums are shared with the migrations' CHECKs and with Zod
 * (`z.enum(X)`); keep the lists identical.
 */
export const GATE_QUEUE = 'gate';

/** Section 2.1 permission keys (all exist in module 03's catalogue). */
export const PERM = {
  visitorsView: 'security.visitors.view',
  visitorsEdit: 'security.visitors.edit',
  visitorsExport: 'security.visitors.export',
  guardsView: 'security.guards.view',
  guardsCreate: 'security.guards.create',
  guardsEdit: 'security.guards.edit',
  guardsDelete: 'security.guards.delete',
  incidentsView: 'security.incidents.view',
  incidentsEdit: 'security.incidents.edit',
  cardsView: 'security.access_cards.view',
  cardsCreate: 'security.access_cards.create',
  cardsEdit: 'security.access_cards.edit',
  cardsDelete: 'security.access_cards.delete',
  residentVisitorsView: 'resident.visitors.view',
  residentVisitorsCreate: 'resident.visitors.create',
  residentVisitorsApprove: 'resident.visitors.approve',
  residentHome: 'resident.home.view',
  gateVisitorsView: 'gate.visitors.view',
  gateVisitorsCreate: 'gate.visitors.create',
  gateVisitorsEdit: 'gate.visitors.edit',
  gateDeliveriesView: 'gate.deliveries.view',
  gateDeliveriesCreate: 'gate.deliveries.create',
  gateDeliveriesEdit: 'gate.deliveries.edit',
  gatePatrolView: 'gate.patrol.view',
  gatePatrolCreate: 'gate.patrol.create',
  gateSos: 'gate.sos.create',
  contactsView: 'residents.contacts.view',
  emergencyCreate: 'communication.emergency.create',
} as const;

/** Section 2.2 entitlement keys (module 04). `visitor.sos_panic_button` is always on and never checked (BR-17-38). */
export const ENT = {
  typesPurpose: 'visitor.visitor_types_purpose',
  walkIn: 'visitor.walk_in_with_resident_approval',
  preApproved: 'visitor.pre_approved_invites',
  recurring: 'visitor.frequent_recurring_passes',
  groupInvite: 'visitor.group_invite_for_events',
  eventGuestList: 'visitor.event_guest_list',
  parcels: 'visitor.leave_at_gate_parcel_room',
  blacklist: 'visitor.blacklist_watchlist',
  shiftHandover: 'visitor.shift_handover_log',
  patrol: 'visitor.guard_patrolling_with_qr_checkpoints',
  incidents: 'visitor.incident_reports',
  gateDashboard: 'visitor.gate_dashboard',
  overstay: 'visitor.overstay_alerts',
  offlineConsole: 'visitor.offline_capable_guard_web_console',
  retention: 'visitor.retention_minimal_data',
  accessCards: 'visitor.access_cards_and_key_register',
  sos: 'visitor.sos_panic_button',
} as const;
export const LIMIT = { guardDevices: 'limit.guard_devices' } as const;

/** Section 7.15 settings (namespace `visitors`, owned and registered by module 08; read with `settings.get`). */
export const SETTING = {
  approvalMode: 'visitors.approvalMode',
  approvalTimeoutSeconds: 'visitors.approvalTimeoutSeconds',
  capturePhoto: 'visitors.capturePhoto',
  deliveryDefault: 'visitors.deliveryDefault',
  retentionDays: 'visitors.retentionDays',
  autoExitAfterHours: 'visitors.autoExitAfterHours',
  overstayMinutes: 'visitors.overstayMinutes',
  passGraceMinutes: 'visitors.passGraceMinutes',
  passMaxDays: 'visitors.passMaxDays',
  deliveryReminderHours: 'visitors.deliveryReminderHours',
  deliveryEscalateDays: 'visitors.deliveryEscalateDays',
  sosEscalationSeconds: 'visitors.sosEscalationSeconds',
  accessCardDepositPaise: 'visitors.accessCardDepositPaise',
  accessCardReplacementFeePaise: 'visitors.accessCardReplacementFeePaise',
  patrolPlans: 'visitors.patrolPlans',
} as const;

/** Entity types (audit `entityType`, files `linkedEntityType`, deposits `refType`). */
export const ENTITY = {
  visitor: 'visitor',
  visitorEntry: 'visitor_entry',
  visitorPass: 'visitor_pass',
  delivery: 'delivery',
  guardDevice: 'guard_device',
  guardShift: 'guard_shift',
  patrolCheckpoint: 'patrol_checkpoint',
  patrolPlan: 'patrol_plan',
  patrolRound: 'patrol_round',
  patrolScan: 'patrol_scan',
  incident: 'security_incident',
  sos: 'sos_alert',
  blacklist: 'blacklist_entry',
  accessCard: 'access_card',
  keyEntry: 'key_register_entry',
} as const;

/** Section 9.1 jobs of queue `gate` (names without the `gate:` prefix, as `registerProcessor(GATE_QUEUE, name, ...)` takes them). */
export const JOBS = {
  approvalTimeout: 'approval-timeout',
  approvedNotArrived: 'approved-not-arrived',
  autoExit: 'auto-exit',
  overstayCheck: 'overstay-check',
  passExpiry: 'pass-expiry',
  deliveryReminders: 'delivery-reminders',
  sosEscalate: 'sos-escalate',
  patrolSchedule: 'patrol-schedule',
  patrolClose: 'patrol-close',
  shiftWatch: 'shift-watch',
  deviceOfflineCheck: 'device-offline-check',
  keyOverdue: 'key-overdue',
  retentionPurge: 'retention-purge',
  conflictDigest: 'conflict-digest',
} as const;
/** Job tags for module 05 `isJobAllowed` (BR-05-14). */
export const JOB_TAG: Record<(typeof JOBS)[keyof typeof JOBS], 'safety' | 'normal' | 'lifecycle'> = {
  'approval-timeout': 'safety',
  'approved-not-arrived': 'safety',
  'auto-exit': 'safety',
  'overstay-check': 'safety',
  'pass-expiry': 'safety',
  'delivery-reminders': 'normal',
  'sos-escalate': 'safety',
  'patrol-schedule': 'safety',
  'patrol-close': 'safety',
  'shift-watch': 'safety',
  'device-offline-check': 'safety',
  'key-overdue': 'normal',
  'retention-purge': 'lifecycle',
  'conflict-digest': 'normal',
};

// ------------------------------------------------------------------ enums (section 7)
export const VISITOR_TYPES = ['GUEST', 'DELIVERY', 'CAB', 'SERVICE', 'OTHER'] as const;
export type VisitorType = (typeof VISITOR_TYPES)[number];
/** BR-17-14: types that need a mobile. */
export const MOBILE_REQUIRED_TYPES: readonly VisitorType[] = ['GUEST', 'DELIVERY', 'CAB', 'SERVICE'];
/** BR-17-24: online walk-ins of these types need a photo when `visitors.capturePhoto` is on. */
export const PHOTO_REQUIRED_TYPES: readonly VisitorType[] = ['GUEST', 'SERVICE', 'OTHER'];

export const PASS_TYPES = ['ONE_TIME', 'RECURRING'] as const;
export type PassType = (typeof PASS_TYPES)[number];
export const HOST_TYPES = ['UNIT', 'SOCIETY'] as const;
export type HostType = (typeof HOST_TYPES)[number];
export const PASS_STATUSES = ['ACTIVE', 'USED', 'EXPIRED', 'CANCELLED'] as const;
export type PassStatus = (typeof PASS_STATUSES)[number];
/** Mon=1 … Sun=64 (7.2). */
export const WEEKDAYS = ['MON', 'TUE', 'WED', 'THU', 'FRI', 'SAT', 'SUN'] as const;
export type Weekday = (typeof WEEKDAYS)[number];

export const DEVICE_TYPES = ['TABLET', 'PHONE'] as const;
export type DeviceType = (typeof DEVICE_TYPES)[number];
export const DEVICE_STATUSES = ['PENDING_PAIRING', 'ACTIVE', 'REVOKED'] as const;
export type DeviceStatus = (typeof DEVICE_STATUSES)[number];

export const DESTINATIONS = ['UNIT', 'SOCIETY_OFFICE'] as const;
export type Destination = (typeof DESTINATIONS)[number];
export const ENTRY_STATUSES = [
  'WAITING',
  'APPROVED',
  'DENIED',
  'TIMED_OUT',
  'CANCELLED',
  'INSIDE',
  'EXITED',
  'AUTO_EXITED',
] as const;
export type EntryStatus = (typeof ENTRY_STATUSES)[number];
/** Default `status` filter of the gate list (8.5.3). */
export const OPEN_ENTRY_STATUSES: readonly EntryStatus[] = ['WAITING', 'TIMED_OUT', 'APPROVED', 'INSIDE'];
export const ENTRY_SOURCES = ['WALK_IN', 'PASS'] as const;
export type EntrySource = (typeof ENTRY_SOURCES)[number];
export const DECISION_SOURCES = [
  'APP',
  'WHATSAPP',
  'PHONE_CALL',
  'GUARD_DISCRETION',
  'PASS',
  'ADMIN',
] as const;
export type DecisionSource = (typeof DECISION_SOURCES)[number];
/** 8.11.1 `approvedVia` labels. */
export const APPROVED_VIA: Record<DecisionSource, string> = {
  APP: 'Web push',
  WHATSAPP: 'WhatsApp',
  PHONE_CALL: 'Phone call',
  PASS: 'Pre-approved',
  GUARD_DISCRETION: 'Guard',
  ADMIN: 'Admin',
};
export const ADMIT_MODES = ['REQUEST_APPROVAL', 'GUARD_DISCRETION', 'PHONE_APPROVED'] as const;
export type AdmitMode = (typeof ADMIT_MODES)[number];
export const APPROVAL_MODES = ['RESIDENT_APPROVAL', 'GUARD_DISCRETION'] as const;
export type ApprovalMode = (typeof APPROVAL_MODES)[number];
export const SYNC_CONFLICTS = ['PASS_OVERUSED', 'PASS_CANCELLED', 'EXIT_DUPLICATE', 'CLOCK_SKEW'] as const;
export type SyncConflict = (typeof SYNC_CONFLICTS)[number];

export const DELIVERY_STATUSES = ['AT_GATE', 'COLLECTED', 'RETURNED'] as const;
export type DeliveryStatus = (typeof DELIVERY_STATUSES)[number];
export const COLLECT_METHODS = ['CODE', 'RESIDENT_CONFIRMED', 'OVERRIDE'] as const;
export type CollectMethod = (typeof COLLECT_METHODS)[number];

export const SHIFT_STATUSES = ['SCHEDULED', 'ON_DUTY', 'ENDED', 'MISSED', 'CANCELLED'] as const;
export type ShiftStatus = (typeof SHIFT_STATUSES)[number];
export const SHIFT_END_REASONS = ['HANDOVER', 'LOGOUT', 'TIMEOUT', 'ADMIN', 'TAKEOVER', 'REVOKED'] as const;
export type ShiftEndReason = (typeof SHIFT_END_REASONS)[number];
/** 8.4.4: the fixed handover checklist (every key required, value true or false). */
export const HANDOVER_CHECKLIST_KEYS = [
  'gateKeys',
  'keyRegisterChecked',
  'cctvWorking',
  'torchCharged',
  'barrierWorking',
  'tabletOnCharger',
] as const;
export type HandoverChecklistKey = (typeof HANDOVER_CHECKLIST_KEYS)[number];

export const CHECKPOINT_STATUSES = ['ACTIVE', 'ARCHIVED'] as const;
export type CheckpointStatus = (typeof CHECKPOINT_STATUSES)[number];
export const ROUND_STATUSES = ['SCHEDULED', 'IN_PROGRESS', 'COMPLETED', 'PARTIAL', 'MISSED'] as const;
export type RoundStatus = (typeof ROUND_STATUSES)[number];
export const SCAN_METHODS = ['QR', 'NFC'] as const;
export type ScanMethod = (typeof SCAN_METHODS)[number];
export const SCAN_INVALID_REASONS = ['OUT_OF_WINDOW', 'TOO_FAR', 'LOW_ACCURACY', 'CLOCK_SKEW'] as const;
export type ScanInvalidReason = (typeof SCAN_INVALID_REASONS)[number];
export const OBSERVATIONS = [
  'ALL_OK',
  'LIGHT_NOT_WORKING',
  'DOOR_OPEN',
  'WATER_LEAK',
  'SUSPICIOUS_PERSON',
  'FIRE_HAZARD',
  'OTHER',
] as const;
export type Observation = (typeof OBSERVATIONS)[number];
/** The plan key of ad-hoc rounds (8.6.1); never allowed as a plan key (8.6.3). */
export const ADHOC_PLAN_KEY = 'adhoc';

export const INCIDENT_CATEGORIES = [
  'THEFT',
  'TRESPASS',
  'FIGHT',
  'DAMAGE',
  'FIRE',
  'MEDICAL',
  'SUSPICIOUS_ACTIVITY',
  'LOST_FOUND',
  'SAFETY_HAZARD',
  'OTHER',
] as const;
export type IncidentCategory = (typeof INCIDENT_CATEGORIES)[number];
export const SEVERITIES = ['LOW', 'MEDIUM', 'HIGH', 'CRITICAL'] as const;
export type Severity = (typeof SEVERITIES)[number];
export const INCIDENT_SOURCES = ['GUARD', 'ADMIN', 'SOS', 'PATROL'] as const;
export type IncidentSource = (typeof INCIDENT_SOURCES)[number];
export const INCIDENT_STATUSES = ['OPEN', 'UNDER_REVIEW', 'ACTION_TAKEN', 'CLOSED'] as const;
export type IncidentStatus = (typeof INCIDENT_STATUSES)[number];

export const SOS_VIA = ['RESIDENT_APP', 'GATE', 'ADMIN'] as const;
export type SosVia = (typeof SOS_VIA)[number];
export const SOS_CATEGORIES = ['MEDICAL', 'FIRE', 'SECURITY', 'ELDER', 'OTHER'] as const;
export type SosCategory = (typeof SOS_CATEGORIES)[number];
export const SOS_STATUSES = ['RAISED', 'ACKNOWLEDGED', 'RESOLVED', 'CANCELLED', 'FALSE_ALARM'] as const;
export type SosStatus = (typeof SOS_STATUSES)[number];
export const SOS_OPEN: readonly SosStatus[] = ['RAISED', 'ACKNOWLEDGED'];
export const RESPONDER_STATUSES = ['ON_THE_WAY', 'REACHED'] as const;
export type ResponderStatus = (typeof RESPONDER_STATUSES)[number];
export const SOS_OUTCOMES = ['RESOLVED', 'FALSE_ALARM'] as const;
export type SosOutcome = (typeof SOS_OUTCOMES)[number];

/** Human labels of codes that reach a person in a notification, incident title or broadcast (the admin and gate screens use the same words). */
export const SOS_CATEGORY_LABEL: Record<SosCategory, string> = {
  MEDICAL: 'Medical',
  FIRE: 'Fire',
  SECURITY: 'Security threat',
  ELDER: 'Elder care',
  OTHER: 'Other',
};
export const SOS_STATUS_LABEL: Record<SosStatus, string> = {
  RAISED: 'Raised',
  ACKNOWLEDGED: 'Acknowledged',
  RESOLVED: 'Resolved',
  CANCELLED: 'Cancelled',
  FALSE_ALARM: 'False alarm',
};
export const INCIDENT_CATEGORY_LABEL: Record<IncidentCategory, string> = {
  THEFT: 'Theft',
  TRESPASS: 'Trespass',
  FIGHT: 'Fight',
  DAMAGE: 'Damage',
  FIRE: 'Fire',
  MEDICAL: 'Medical',
  SUSPICIOUS_ACTIVITY: 'Suspicious activity',
  LOST_FOUND: 'Lost and found',
  SAFETY_HAZARD: 'Safety hazard',
  OTHER: 'Other',
};
export const INCIDENT_SEVERITY_LABEL: Record<Severity, string> = {
  LOW: 'Low',
  MEDIUM: 'Medium',
  HIGH: 'High',
  CRITICAL: 'Critical',
};

export const BLACKLIST_ACTIONS = ['BLOCK', 'WATCH'] as const;
export type BlacklistAction = (typeof BLACKLIST_ACTIONS)[number];
export const BLACKLIST_SUBJECTS = ['VISITOR', 'STAFF', 'HELP'] as const;
export type BlacklistSubject = (typeof BLACKLIST_SUBJECTS)[number];
export const BLACKLIST_STATUSES = ['ACTIVE', 'REMOVED'] as const;
export type BlacklistStatus = (typeof BLACKLIST_STATUSES)[number];

export const CARD_HOLDER_TYPES = ['RESIDENT', 'STAFF', 'VENDOR', 'OTHER'] as const;
export type CardHolderType = (typeof CARD_HOLDER_TYPES)[number];
export const CARD_STATUSES = [
  'PENDING_DEPOSIT',
  'ISSUED',
  'RETURNED',
  'LOST',
  'BLOCKED',
  'CANCELLED',
] as const;
export type CardStatus = (typeof CARD_STATUSES)[number];
/** BR-17-53: the "open" card statuses (generated keys `activeCardKey`, `activeRfidKey`). */
export const CARD_OPEN: readonly CardStatus[] = ['PENDING_DEPOSIT', 'ISSUED', 'BLOCKED'];
export const DEPOSIT_STATUSES = [
  'NONE',
  'AWAITING',
  'HELD',
  'REFUND_REQUESTED',
  'REFUNDED',
  'FORFEITED',
] as const;
export type GateDepositStatus = (typeof DEPOSIT_STATUSES)[number];
export const KEY_TO_TYPES = ['RESIDENT', 'STAFF', 'VENDOR', 'GUARD', 'OTHER'] as const;
export type KeyToType = (typeof KEY_TO_TYPES)[number];
export const KEY_STATUSES = ['OUT', 'RETURNED', 'LOST'] as const;
export type KeyStatus = (typeof KEY_STATUSES)[number];

/** 8.12.3 offline event types. */
export const GATE_EVENT_TYPES = [
  'VISITOR_ENTRY_CREATE',
  'VISITOR_ENTRY_DECISION',
  'VISITOR_ENTRY_CHECK_IN',
  'VISITOR_ENTRY_EXIT',
  'VISITOR_ENTRY_CANCEL',
  'PASS_ADMIT',
  'DELIVERY_RECEIVE',
  'DELIVERY_COLLECT',
  'DELIVERY_RETURN',
  'PATROL_SCAN',
  'INCIDENT_CREATE',
  'SOS_RAISE',
  'SOS_ACK',
  'SOS_RESOLVE',
  'KEY_ISSUE',
  'KEY_RETURN',
] as const;
export type GateEventType = (typeof GATE_EVENT_TYPES)[number];

/** Module 01 file purposes used here (section 13). */
export const FILE_PURPOSE = { visitorPhoto: 'VISITOR_PHOTO', evidence: 'SECURITY_EVIDENCE' } as const;
/** Module 01 section 8 purpose table: types and size of the two gate purposes (enforced today by the dev upload, later by module 01). */
export const GATE_FILE_RULES = {
  VISITOR_PHOTO: { types: ['image/jpeg', 'image/webp'], maxBytes: 2 * 1024 * 1024 },
  SECURITY_EVIDENCE: { types: ['image/jpeg', 'image/png', 'image/webp'], maxBytes: 5 * 1024 * 1024 },
} as const;

// ------------------------------------------------------------------ numbers of section 5
export const LIMITS = {
  pairingCodeMinutes: 30, // BR-17-3
  pairingAlphabet: 'ABCDEFGHJKMNPQRSTUVWXYZ23456789', // BR-17-3
  deviceTokenBytes: 32, // BR-17-4
  deviceCookie: 'sa_gate_device',
  deviceCookiePath: '/api/v1/gate',
  deviceCookieMaxAgeDays: 180,
  pinsPerDevice: 50, // BR-17-6
  pinMaxFailures: 5, // BR-17-7
  pinLockMinutes: 15,
  rosterPickBeforeHours: 2, // BR-17-9: plannedStart within [now − 2 h, now + 1 h]
  rosterPickAfterHours: 1,
  shiftMinHours: 1, // BR-17-10
  shiftMaxHours: 16,
  rosterDaysAhead: 60,
  shiftTimeoutHours: 14, // BR-17-12
  shiftMissedMinutes: 60,
  handoverAckHours: 12, // 8.4.5
  walkInUnitsMax: 10,
  walkInGuestsMax: 20,
  approvalResendMax: 3, // BR-17-20
  checkInWindowMinutes: 60, // BR-17-22
  overnightAutoExitHours: 36, // BR-17-26
  guardHistoryDays: 7, // BR-17-27
  adminRangeDays: 92,
  residentHistoryDays: 365,
  passesPerUnit: 50, // BR-17-28
  passGraceBeforeNowMinutes: 5,
  passMaxEntries: 20,
  recurringMaxDays: 365,
  passCodeDraws: 5, // BR-17-29
  guestCountBase: 10,
  guestCountGroup: 200,
  codeFailuresPerWindow: 10, // BR-17-33
  codeFailureWindowMinutes: 5,
  codeBlockMinutes: 5,
  deliveryCodeMaxAttempts: 5, // BR-17-35
  handoverAllowHours: 2,
  deliveryRemindersMax: 3, // BR-17-36
  perishableReminderHours: 4,
  sosMaxEscalation: 5, // BR-17-42
  clockSkewMinutes: 5, // BR-17-48, BR-17-58
  offlineMaxHours: 72, // BR-17-58
  offlineCapturedAfterMinutes: 2, // 8.5.2
  photoDays: 30, // BR-17-60
  lateLinkHours: 24, // BR-17-24
  scanMaxAccuracyMeters: 100,
  adhocWindowMinutes: 60,
  incidentReopenDays: 30,
  incidentMaxAgeDays: 30,
  incidentFiles: 5,
  exportMaxRows: 10_000,
  keyDueMinMinutes: 15, // BR-17-56
  keyDueMaxDays: 30,
  blacklistExpiryMaxDays: 3650,
  depositMinPaise: 100,
  depositMaxPaise: 100_000_000,
  replacementFeeMaxPaise: 1_000_000,
} as const;

// ------------------------------------------------------------------ audit actions (9.2)
export const AUDIT = {
  entryCreated: 'gate.visitor_entry.created',
  entryDecided: 'gate.visitor_entry.decided',
  entryResent: 'gate.visitor_entry.approval_resent',
  entryTimedOut: 'gate.visitor_entry.timed_out',
  entryCheckedIn: 'gate.visitor_entry.checked_in',
  entryExited: 'gate.visitor_entry.exited',
  entryAutoExited: 'gate.visitor_entry.auto_exited',
  entryCancelled: 'gate.visitor_entry.cancelled',
  entryPhotoAdded: 'gate.visitor_entry.photo_added',
  entryExported: 'gate.visitor_entry.exported',
  visitorAnonymised: 'gate.visitor.anonymised',
  blacklistHit: 'gate.blacklist.hit',
  passCreated: 'gate.visitor_pass.created',
  passCancelled: 'gate.visitor_pass.cancelled',
  passUsed: 'gate.visitor_pass.used',
  passExpired: 'gate.visitor_pass.expired',
  passCodeRegenerated: 'gate.visitor_pass.code_regenerated',
  deliveryReceived: 'gate.delivery.received',
  deliveryCollected: 'gate.delivery.collected',
  deliveryReturned: 'gate.delivery.returned',
  deliveryHandoverAllowed: 'gate.delivery.handover_allowed',
  deviceCreated: 'gate.guard_device.created',
  devicePaired: 'gate.guard_device.paired',
  deviceUpdated: 'gate.guard_device.updated',
  devicePairingCode: 'gate.guard_device.pairing_code_issued',
  devicePinSet: 'gate.guard_device.pin_set',
  devicePinReset: 'gate.guard_device.pin_reset',
  devicePinLocked: 'gate.guard_device.pin_locked',
  deviceRevoked: 'gate.guard_device.revoked',
  shiftCreated: 'gate.guard_shift.created',
  shiftUpdated: 'gate.guard_shift.updated',
  shiftStarted: 'gate.guard_shift.started',
  shiftEnded: 'gate.guard_shift.ended',
  shiftCancelled: 'gate.guard_shift.cancelled',
  shiftMissed: 'gate.guard_shift.missed',
  shiftHandoverAck: 'gate.guard_shift.handover_acknowledged',
  checkpointCreated: 'gate.patrol_checkpoint.created',
  checkpointUpdated: 'gate.patrol_checkpoint.updated',
  checkpointArchived: 'gate.patrol_checkpoint.archived',
  checkpointTokenRotated: 'gate.patrol_checkpoint.token_rotated',
  patrolPlanUpdated: 'gate.patrol_plan.updated',
  roundStarted: 'gate.patrol_round.started',
  roundClosed: 'gate.patrol_round.closed',
  scanRecorded: 'gate.patrol_scan.recorded',
  incidentCreated: 'gate.security_incident.created',
  incidentUpdated: 'gate.security_incident.updated',
  incidentClosed: 'gate.security_incident.closed',
  sosRaised: 'gate.sos_alert.raised',
  sosAcknowledged: 'gate.sos_alert.acknowledged',
  sosStatusUpdated: 'gate.sos_alert.status_updated',
  sosEscalated: 'gate.sos_alert.escalated',
  sosResolved: 'gate.sos_alert.resolved',
  sosCancelled: 'gate.sos_alert.cancelled',
  blacklistCreated: 'gate.blacklist_entry.created',
  blacklistUpdated: 'gate.blacklist_entry.updated',
  blacklistRemoved: 'gate.blacklist_entry.removed',
  cardIssued: 'gate.access_card.issued',
  cardActivated: 'gate.access_card.activated',
  cardBlocked: 'gate.access_card.blocked',
  cardUnblocked: 'gate.access_card.unblocked',
  cardReturned: 'gate.access_card.returned',
  cardLost: 'gate.access_card.lost',
  cardCancelled: 'gate.access_card.cancelled',
  keyIssued: 'gate.key_register_entry.issued',
  keyReturned: 'gate.key_register_entry.returned',
  keyLost: 'gate.key_register_entry.lost',
} as const;

// ------------------------------------------------------------------ realtime (9.3)
export const RT = {
  approvalRequested: 'visitor.approval_requested',
  visitorDecided: 'visitor.decided',
  visitorUpdated: 'visitor.updated',
  visitorEntered: 'visitor.entered',
  deliveryReceived: 'delivery.received',
  deliveryCollected: 'delivery.collected',
  sosRaised: 'sos.raised',
  sosUpdated: 'sos.updated',
  gateVisitorUpdated: 'gate.visitor.updated',
  passChanged: 'gate.pass.changed',
  blacklistChanged: 'gate.blacklist.changed',
  gateDeliveryUpdated: 'gate.delivery.updated',
  patrolUpdated: 'gate.patrol.updated',
  shiftUpdated: 'gate.shift.updated',
  deviceRevoked: 'gate.device.revoked',
  deviceUpdated: 'gate.device.updated',
  incidentCreated: 'gate.incident.created',
  accessCardChanged: 'gate.access_card.changed',
} as const;
export const roomGate = (societyId: number): string => `society:${societyId}:gate`;
export const roomAdmin = (societyId: number): string => `society:${societyId}:admin`;
export const roomUnit = (unitId: number): string => `unit:${unitId}`;

// ------------------------------------------------------------------ notification templates (section 10)
export const NOTIFY = {
  approvalRequest: 'gate.visitor_approval_request',
  visitorDecided: 'gate.visitor_decided',
  visitorMissed: 'gate.visitor_missed',
  visitorCancelled: 'gate.visitor_cancelled',
  visitorEntered: 'gate.visitor_entered',
  visitorOverstay: 'gate.visitor_overstay',
  passShared: 'gate.pass_shared',
  deliveryReceived: 'gate.delivery_received',
  deliveryReminder: 'gate.delivery_reminder',
  deliveryAged: 'gate.delivery_aged',
  deliveryCollected: 'gate.delivery_collected',
  deliveryReturned: 'gate.delivery_returned',
  blacklistHit: 'gate.blacklist_hit',
  sosRaised: 'gate.sos_raised',
  sosEscalated: 'gate.sos_escalated',
  sosAcknowledged: 'gate.sos_acknowledged',
  sosResolved: 'gate.sos_resolved',
  incidentReported: 'gate.incident_reported',
  patrolRoundMissed: 'gate.patrol_round_missed',
  shiftMissed: 'gate.shift_missed',
  deviceOffline: 'gate.device_offline',
  syncConflicts: 'gate.sync_conflicts',
  accessCardReady: 'gate.access_card_ready',
  keyOverdue: 'gate.key_overdue',
} as const;
export type GateTemplateKey = (typeof NOTIFY)[keyof typeof NOTIFY];

// ------------------------------------------------------------------ error codes (section 12)
export const ERR = {
  pairingCodeInvalid: 'PAIRING_CODE_INVALID',
  pairingCodeExpired: 'PAIRING_CODE_EXPIRED',
  deviceNotPaired: 'DEVICE_NOT_PAIRED',
  deviceRevoked: 'DEVICE_REVOKED',
  pinInvalid: 'PIN_INVALID',
  reauthRequired: 'REAUTH_REQUIRED',
  featureNotInPlan: 'FEATURE_NOT_IN_PLAN',
  usageLimitExceeded: 'USAGE_LIMIT_EXCEEDED',
  notAGuard: 'NOT_A_GUARD',
  pinSetupNeedsOtp: 'PIN_SETUP_NEEDS_OTP',
  permissionDenied: 'PERMISSION_DENIED',
  entryNotFound: 'VISITOR_ENTRY_NOT_FOUND',
  passNotFound: 'PASS_NOT_FOUND',
  deliveryNotFound: 'DELIVERY_NOT_FOUND',
  deviceNotFound: 'DEVICE_NOT_FOUND',
  guardPinNotFound: 'GUARD_PIN_NOT_FOUND',
  shiftNotFound: 'SHIFT_NOT_FOUND',
  checkpointNotFound: 'CHECKPOINT_NOT_FOUND',
  roundNotFound: 'ROUND_NOT_FOUND',
  incidentNotFound: 'INCIDENT_NOT_FOUND',
  sosNotFound: 'SOS_NOT_FOUND',
  blacklistNotFound: 'BLACKLIST_ENTRY_NOT_FOUND',
  cardNotFound: 'ACCESS_CARD_NOT_FOUND',
  keyNotFound: 'KEY_ENTRY_NOT_FOUND',
  photoNotAvailable: 'PHOTO_NOT_AVAILABLE',
  unitNotFound: 'UNIT_NOT_FOUND',
  pinNotSet: 'PIN_NOT_SET',
  guardOnDutyElsewhere: 'GUARD_ON_DUTY_ELSEWHERE',
  shiftOverlap: 'SHIFT_OVERLAP',
  alreadyDecided: 'VISITOR_ALREADY_DECIDED',
  approvalTimedOut: 'APPROVAL_TIMED_OUT',
  passUsed: 'PASS_USED',
  clientEventConflict: 'CLIENT_EVENT_CONFLICT',
  roundClosed: 'ROUND_CLOSED',
  checkpointInUse: 'CHECKPOINT_IN_USE',
  checkpointNameTaken: 'CHECKPOINT_NAME_TAKEN',
  nfcTagInUse: 'NFC_TAG_IN_USE',
  sosAlreadyAcknowledged: 'SOS_ALREADY_ACKNOWLEDGED',
  blacklistDuplicate: 'BLACKLIST_DUPLICATE',
  deviceNameTaken: 'DEVICE_NAME_TAKEN',
  cardNumberInUse: 'CARD_NUMBER_IN_USE',
  rfidInUse: 'RFID_IN_USE',
  keyAlreadyOut: 'KEY_ALREADY_OUT',
  invalidState: 'INVALID_STATE',
  staleVersion: 'STALE_VERSION',
  idempotencyKeyReused: 'IDEMPOTENCY_KEY_REUSED',
  requestInProgress: 'REQUEST_IN_PROGRESS',
  pinTooWeak: 'PIN_TOO_WEAK',
  devicePinLimit: 'DEVICE_PIN_LIMIT',
  gateInvalid: 'GATE_INVALID',
  locationInvalid: 'LOCATION_INVALID',
  guardNotEligible: 'GUARD_NOT_ELIGIBLE',
  checklistIncomplete: 'HANDOVER_CHECKLIST_INCOMPLETE',
  shiftTimesInvalid: 'SHIFT_TIMES_INVALID',
  mobileRequired: 'MOBILE_REQUIRED',
  photoRequired: 'PHOTO_REQUIRED',
  guardDiscretionNotAllowed: 'GUARD_DISCRETION_NOT_ALLOWED',
  visitorBlacklisted: 'VISITOR_BLACKLISTED',
  resendLimit: 'APPROVAL_RESEND_LIMIT',
  approvalWindowPassed: 'APPROVAL_WINDOW_PASSED',
  offlineTooOld: 'OFFLINE_EVENT_TOO_OLD',
  offlineApprovalNotPossible: 'OFFLINE_APPROVAL_NOT_POSSIBLE',
  passInvalid: 'PASS_INVALID',
  passNotValidNow: 'PASS_NOT_VALID_NOW',
  passExpired: 'PASS_EXPIRED',
  passCancelled: 'PASS_CANCELLED',
  passWindowInvalid: 'PASS_WINDOW_INVALID',
  passLimitReached: 'PASS_LIMIT_REACHED',
  deliveryCodeInvalid: 'DELIVERY_CODE_INVALID',
  handoverNotAllowed: 'HANDOVER_NOT_ALLOWED',
  sosUnitRequired: 'SOS_UNIT_REQUIRED',
  checkpointTokenInvalid: 'CHECKPOINT_TOKEN_INVALID',
  checkpointNotInRound: 'CHECKPOINT_NOT_IN_ROUND',
  checkpointNotActive: 'CHECKPOINT_NOT_ACTIVE',
  patrolWindowOverlap: 'PATROL_WINDOW_OVERLAP',
  assigneeNotEligible: 'ASSIGNEE_NOT_ELIGIBLE',
  ticketNotFound: 'TICKET_NOT_FOUND',
  blacklistNameOnlyBlock: 'BLACKLIST_NAME_ONLY_BLOCK',
  depositUnitRequired: 'DEPOSIT_UNIT_REQUIRED',
  deductionExceedsDeposit: 'DEDUCTION_EXCEEDS_DEPOSIT',
  replacedCardInvalid: 'REPLACED_CARD_INVALID',
  dueBackInvalid: 'DUE_BACK_INVALID',
  exportTooLarge: 'EXPORT_TOO_LARGE',
  fileNotLinkable: 'FILE_NOT_LINKABLE',
  businessRuleFailed: 'BUSINESS_RULE_FAILED',
  societySuspended: 'SOCIETY_SUSPENDED',
  societyClosed: 'SOCIETY_CLOSED',
  pinLocked: 'PIN_LOCKED',
  deliveryCodeLocked: 'DELIVERY_CODE_LOCKED',
  rateLimited: 'RATE_LIMITED',
  /** Module 08 unit guard (section 14): a unit with open access cards cannot be archived. */
  unitHasOpenCards: 'UNIT_HAS_OPEN_CARDS',
  /** Foundation stubs answer 501 until their part fills them. */
  notImplemented: 'NOT_IMPLEMENTED_IN_FOUNDATION',
} as const;
