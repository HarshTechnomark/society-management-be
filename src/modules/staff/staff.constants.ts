/**
 * Names, enums, limits and keys of module 20 (sections 2, 5, 6, 7, 9, 10 and 12). The enums are shared with the migrations' CHECKs and with Zod
 * (`z.enum(X)`); keep the lists identical.
 */
export const STAFF_QUEUE = 'staff';
/** Two-digit module number (`registerTemplates`). */
export const MODULE_NO = '20';

/** Section 2.1 permission keys (all exist in module 03's catalogue and default matrix). */
export const PERM = {
  staffView: 'staff.society_staff.view',
  staffCreate: 'staff.society_staff.create',
  staffEdit: 'staff.society_staff.edit',
  staffDelete: 'staff.society_staff.delete',
  helpView: 'staff.domestic_help.view',
  helpCreate: 'staff.domestic_help.create',
  helpEdit: 'staff.domestic_help.edit',
  helpDelete: 'staff.domestic_help.delete',
  helpApprove: 'staff.domestic_help.approve',
  attendanceView: 'staff.attendance.view',
  attendanceEdit: 'staff.attendance.edit',
  attendanceExport: 'staff.attendance.export',
  contactsView: 'residents.contacts.view',
  membersCreate: 'settings.members.create',
  membersDelete: 'settings.members.delete',
  visitorsEdit: 'security.visitors.edit',
  incidentsView: 'security.incidents.view',
  householdView: 'resident.household.view',
  householdCreate: 'resident.household.create',
  householdEdit: 'resident.household.edit',
  householdDelete: 'resident.household.delete',
  gateStaffEntry: 'gate.staff_entry.create',
  workAttendance: 'work.attendance.create',
} as const;
export type StaffPermission = (typeof PERM)[keyof typeof PERM];

/** Section 2.2 entitlement keys (module 04 catalogue "Module 20", all LIVE). */
export const ENT = {
  workerMaster: 'staff.worker_master',
  agencyStaff: 'staff.agency_staff',
  multiFlatLinking: 'staff.multi_flat_help_linking',
  gateEntry: 'staff.gate_entry_and_exit_for_help',
  residentVisibility: 'staff.resident_entry_visibility',
  shifts: 'staff.shifts_and_rosters',
  selfCheckIn: 'staff.geo_fenced_self_check_in',
  attendanceRegister: 'staff.attendance_register',
  leave: 'staff.leave_management',
  payrollExport: 'staff.payroll_ready_export',
  policeVerification: 'staff.police_verification_tracking',
  documentExpiry: 'staff.document_expiry_tracking',
  blacklist: 'staff.blacklist_and_gate_block',
  reviews: 'staff.rate_and_review_help',
  noShowAlert: 'staff.help_no_show_alert',
  leaveIntimation: 'staff.help_leave_intimation',
} as const;
export type StaffEntitlement = (typeof ENT)[keyof typeof ENT];

/** Section 7.7 settings (namespace `staff`, owned and registered by module 08; read with `staffSettings`). */
export const SETTING = {
  helpRequiresApproval: 'staff.helpRequiresApproval',
  helpMaxUnits: 'staff.helpMaxUnits',
  unitMaxHelps: 'staff.unitMaxHelps',
  entryRequiresVerification: 'staff.entryRequiresVerification',
  absenceGraceMinutes: 'staff.absenceGraceMinutes',
  lateGraceMinutes: 'staff.lateGraceMinutes',
  autoCloseHours: 'staff.autoCloseHours',
  selfCheckInEnabled: 'staff.selfCheckInEnabled',
  staffAbsenceAlerts: 'staff.staffAbsenceAlerts',
  verificationReminderDays: 'staff.verificationReminderDays',
  policeVerificationValidityMonths: 'staff.policeVerificationValidityMonths',
  reviewMinDays: 'staff.reviewMinDays',
  reviewModeration: 'staff.reviewModeration',
  shiftTemplates: 'staff.shiftTemplates',
} as const;
export type StaffSettingKey = (typeof SETTING)[keyof typeof SETTING];

/** Entity types (audit `entityType`, files owner). */
export const ENTITY = {
  staff: 'society_staff',
  help: 'domestic_help',
  link: 'domestic_help_unit',
  shift: 'staff_shift',
  attendance: 'staff_attendance',
  verification: 'staff_verification',
  society: 'society',
} as const;
/** Module 01 file purposes (7.8 NEW `STAFF_DOCUMENT`; photos `USER_PHOTO`; export files `EXPORT_FILE`). */
export const FILE_PURPOSE = {
  document: 'STAFF_DOCUMENT',
  photo: 'USER_PHOTO',
  export: 'EXPORT_FILE',
} as const;
export type StaffFilePurpose = (typeof FILE_PURPOSE)[keyof typeof FILE_PURPOSE];
/** 7.8 limits of `STAFF_DOCUMENT`. */
export const STAFF_DOCUMENT_TYPES = ['application/pdf', 'image/png', 'image/jpeg', 'image/webp'] as const;
export const STAFF_DOCUMENT_MAX_BYTES = 10 * 1024 * 1024;

// ------------------------------------------------------------------ enums of section 7
export const GENDERS = ['MALE', 'FEMALE', 'OTHER', 'UNDISCLOSED'] as const;
export type Gender = (typeof GENDERS)[number];
export const STAFF_CATEGORIES = [
  'SECURITY_GUARD',
  'SECURITY_SUPERVISOR',
  'HOUSEKEEPING',
  'ELECTRICIAN',
  'PLUMBER',
  'GARDENER',
  'LIFT_OPERATOR',
  'MANAGER',
  'OFFICE_ASSISTANT',
  'OTHER',
] as const;
export type StaffCategory = (typeof STAFF_CATEGORIES)[number];
export const EMPLOYER_TYPES = ['SOCIETY', 'AGENCY'] as const;
export type EmployerType = (typeof EMPLOYER_TYPES)[number];
export const EXIT_REASONS = [
  'RESIGNED',
  'TERMINATED',
  'AGENCY_REPLACED',
  'CONTRACT_ENDED',
  'DECEASED',
  'OTHER',
] as const;
export type ExitReason = (typeof EXIT_REASONS)[number];
export const STAFF_STATUSES = ['ACTIVE', 'SUSPENDED', 'BLACKLISTED', 'EXITED'] as const;
export type StaffStatus = (typeof STAFF_STATUSES)[number];
export const LOGIN_ROLE_KEYS = ['guard', 'maintenance_staff'] as const;
export type LoginRoleKey = (typeof LOGIN_ROLE_KEYS)[number];
export const VERIFICATION_STATUSES = [
  'NOT_SUBMITTED',
  'SUBMITTED',
  'VERIFIED',
  'REJECTED',
  'EXPIRED',
] as const;
export type VerificationStatus = (typeof VERIFICATION_STATUSES)[number];

export const HELP_TYPES = [
  'MAID',
  'COOK',
  'DRIVER',
  'NANNY',
  'ELDERLY_CARE',
  'CAR_CLEANER',
  'LAUNDRY',
  'TUTOR',
  'OTHER',
] as const;
export type HelpType = (typeof HELP_TYPES)[number];
export const HELP_STATUSES = [
  'PENDING_APPROVAL',
  'ACTIVE',
  'INACTIVE',
  'SUSPENDED',
  'BLACKLISTED',
  'REJECTED',
] as const;
export type HelpStatus = (typeof HELP_STATUSES)[number];
export const ADDED_VIA = ['RESIDENT', 'ADMIN'] as const;
export type AddedVia = (typeof ADDED_VIA)[number];

export const LINK_STATUSES = ['PENDING_APPROVAL', 'ACTIVE', 'ENDED', 'REJECTED'] as const;
export type LinkStatus = (typeof LINK_STATUSES)[number];
/** BR-20-16 "non-ended" links. */
export const OPEN_LINK_STATUSES = ['PENDING_APPROVAL', 'ACTIVE'] as const satisfies readonly LinkStatus[];
export const END_REASONS = [
  'REMOVED_BY_RESIDENT',
  'REMOVED_BY_ADMIN',
  'ADDER_LEFT_UNIT',
  'UNIT_ARCHIVED',
  'HELP_REJECTED',
  'HELP_DELETED',
] as const;
export type EndReason = (typeof END_REASONS)[number];
export const REVIEW_STATUSES = ['PENDING', 'PUBLISHED', 'HIDDEN'] as const;
export type ReviewStatus = (typeof REVIEW_STATUSES)[number];
export const REVIEW_MODERATIONS = ['NONE', 'TEXT_ONLY', 'ALL'] as const;
export type ReviewModeration = (typeof REVIEW_MODERATIONS)[number];

export const SHIFT_STATUSES = ['DRAFT', 'PUBLISHED', 'ON_LEAVE', 'CANCELLED'] as const;
export type ShiftStatus = (typeof SHIFT_STATUSES)[number];
export const SHIFT_SOURCES = ['MANUAL', 'GENERATED'] as const;
export type ShiftSource = (typeof SHIFT_SOURCES)[number];
/** 8.16 `attendance` of a shift (BR-20-44). */
export const SHIFT_ATTENDANCE = ['PRESENT', 'LATE', 'ABSENT', 'ON_LEAVE', 'UPCOMING'] as const;
export type ShiftAttendance = (typeof SHIFT_ATTENDANCE)[number];

export const RECORD_TYPES = ['VISIT', 'LEAVE'] as const;
export type RecordType = (typeof RECORD_TYPES)[number];
export const PERSON_TYPES = ['STAFF', 'HELP'] as const;
export type PersonType = (typeof PERSON_TYPES)[number];
export const VISIT_METHODS = [
  'GUARD_QR',
  'GUARD_PASSCODE',
  'GUARD_SEARCH',
  'SELF_QR',
  'GUARD_SHIFT',
  'MANUAL',
] as const;
export type VisitMethod = (typeof VISIT_METHODS)[number];
export const OUT_METHODS = [...VISIT_METHODS, 'AUTO_CLOSE'] as const;
export type OutMethod = (typeof OUT_METHODS)[number];
/** 8.24 methods a guard may send. */
export const GATE_METHODS = [
  'GUARD_QR',
  'GUARD_PASSCODE',
  'GUARD_SEARCH',
] as const satisfies readonly VisitMethod[];
export type GateMethod = (typeof GATE_METHODS)[number];
export const DIRECTIONS = ['IN', 'OUT'] as const;
export type Direction = (typeof DIRECTIONS)[number];

export const LEAVE_TYPES = [
  'CASUAL',
  'SICK',
  'EARNED',
  'UNPAID',
  'COMP_OFF',
  'OTHER',
  'HELP_ABSENCE',
] as const;
export type LeaveType = (typeof LEAVE_TYPES)[number];
/** 8.18 / 8.25 staff leave types (every type but `HELP_ABSENCE`). */
export const STAFF_LEAVE_TYPES = [
  'CASUAL',
  'SICK',
  'EARNED',
  'UNPAID',
  'COMP_OFF',
  'OTHER',
] as const satisfies readonly LeaveType[];
export type StaffLeaveType = (typeof STAFF_LEAVE_TYPES)[number];
export const LEAVE_STATUSES = ['PENDING', 'APPROVED', 'REJECTED', 'CANCELLED'] as const;
export type LeaveStatus = (typeof LEAVE_STATUSES)[number];
export const REQUESTED_VIA = ['WORK_APP', 'ADMIN', 'RESIDENT'] as const;
export type RequestedVia = (typeof REQUESTED_VIA)[number];

export const VERIFICATION_TYPES = [
  'POLICE',
  'ID_PROOF',
  'ADDRESS_PROOF',
  'MEDICAL_FITNESS',
  'AGENCY_LICENCE',
  'OTHER',
] as const;
export type VerificationType = (typeof VERIFICATION_TYPES)[number];
/** Record statuses (7.6); the person mirror adds `NOT_SUBMITTED`. */
export const RECORD_STATUSES = ['SUBMITTED', 'VERIFIED', 'REJECTED', 'EXPIRED'] as const;
export type RecordStatus = (typeof RECORD_STATUSES)[number];
export const ID_DOCUMENT_TYPES = [
  'AADHAAR',
  'PAN',
  'VOTER_ID',
  'DRIVING_LICENCE',
  'PASSPORT',
  'OTHER',
] as const;
export type IdDocumentType = (typeof ID_DOCUMENT_TYPES)[number];
export const SUBMITTED_VIA = ['ADMIN', 'RESIDENT'] as const;
export type SubmittedVia = (typeof SUBMITTED_VIA)[number];

/** 8.19 `today.state`. */
export const TODAY_STATES = ['INSIDE', 'LEFT', 'NOT_YET', 'ON_LEAVE', 'OFF_TODAY'] as const;
export type TodayState = (typeof TODAY_STATES)[number];
/** 8.23 `blockReason`. */
export const BLOCK_REASONS = [
  'BLACKLISTED',
  'NOT_ACTIVE',
  'NO_ACTIVE_UNITS',
  'VERIFICATION_REQUIRED',
] as const;
export type BlockReason = (typeof BLOCK_REASONS)[number];
/** 2.2: the entitlement that gates a verification type. */
export const VERIFICATION_FEATURE = (type: VerificationType): StaffEntitlement =>
  type === 'POLICE' ? ENT.policeVerification : ENT.documentExpiry;
/** Staff categories grouped for the 11.1 segments. */
export const CATEGORY_GROUPS = {
  security: ['SECURITY_GUARD', 'SECURITY_SUPERVISOR'],
  housekeeping: ['HOUSEKEEPING'],
  technical: ['ELECTRICIAN', 'PLUMBER', 'LIFT_OPERATOR', 'GARDENER'],
} as const satisfies Record<string, readonly StaffCategory[]>;

// ------------------------------------------------------------------ numbers of sections 5, 8 and 13
export const LIMITS = {
  nameMin: 2,
  nameMax: 120,
  reasonMin: 5,
  reasonMax: 300,
  shortReasonMax: 200,
  noteMax: 500,
  employeeCodeMax: 20,
  designationMax: 60,
  agencyRefMax: 40,
  addressMax: 300,
  shiftNameMin: 2,
  shiftNameMax: 40,
  postLabelMax: 60,
  /** BR-20-21 passcode retries before `500 INTERNAL_ERROR`. */
  passcodeRetries: 10,
  /** BR-20-28 future tolerance and offline window. */
  eventFutureMs: 2 * 60_000,
  eventPastMs: 72 * 3_600_000,
  /** BR-20-31 an offline capture older than this carries `recordedLate`. */
  recordedLateMs: 30 * 60_000,
  /** BR-20-30 a shift may be matched from 120 minutes before its start. */
  shiftMatchEarlyMinutes: 120,
  /** BR-20-36 absence: visits from `slot1From − 120 min` count; evaluation stops 3 h after the alert time. */
  absenceLookbackMinutes: 120,
  absenceWindowMinutes: 180,
  graceMin: 10,
  graceMax: 240,
  /** BR-20-38 shift dates and durations. */
  shiftPastDays: 7,
  shiftFutureDays: 92,
  shiftMinMinutes: 60,
  shiftMaxMinutes: 960,
  /** BR-20-39 / 8.16 range operations and reads. */
  rosterMaxDays: 31,
  shiftsPerCreate: 200,
  staffIdsMax: 200,
  /** BR-20-40 manual visits. */
  visitBackDays: 62,
  visitMaxMinutes: 24 * 60,
  attendanceRangeDays: 62,
  /** BR-20-41 staff leave. */
  leaveMaxDays: 60,
  leaveAdminBackDays: 31,
  /** BR-20-37 help absence. */
  absenceAheadDays: 90,
  absenceMaxDays: 30,
  /** BR-20-51 reviews. */
  reviewTextMax: 500,
  reviewEndedDays: 90,
  reviewMaxDigits: 7,
  ratingWindowDays: 365,
  /** BR-20-56 resident visits. */
  visitsRangeDays: 31,
  visitsBackDays: 90,
  /** 8.10 links on create. */
  linksPerCreate: 15,
  /** BR-20-8 exit date. */
  exitAheadDays: 30,
  joiningAheadDays: 30,
  /** 8.15 submittedOn. */
  submittedBackYears: 5,
  reminderDaysMax: 90,
  /** 8.23 / 8.20 / 8.17 rate limits. */
  searchPerMinute: 60,
  lookupPerMinute: 30,
  probeFailures: 10,
  probeWindowMs: 10 * 60_000,
  checkinCodePerHour: 120,
  meLookupPerHour: 20,
  exportsPerHour: 10,
  gateSearchMax: 20,
  insideMax: 500,
  /** BR-20-33 rotating code window (seconds). */
  checkinWindowSeconds: 60,
  /** BR-20-58 retention. */
  helpVisitRetentionMonths: 24,
  documentRetentionYears: 3,
  /** 8.4 detail. */
  upcomingShifts: 5,
  recentVisits: 10,
  /** BR-20-2 date of birth. */
  dobMin: '1940-01-01',
  minAgeYears: 18,
  pageDefault: 20,
  pageMax: 100,
} as const;

// ------------------------------------------------------------------ jobs (9.1)
/** Section 9.1 jobs of queue `staff` (names without the `staff:` prefix, as `registerProcessor(STAFF_QUEUE, name, ...)` takes them). */
export const JOBS = {
  absenceScan: 'absence-scan',
  staffAbsenceScan: 'staff-absence-scan',
  autoCloseVisits: 'auto-close-visits',
  verificationExpiry: 'verification-expiry',
  helpLinkReconcile: 'help-link-reconcile',
  ratingRefresh: 'rating-refresh',
  retention: 'retention',
  exportAttendance: 'export-attendance',
} as const;
export type StaffJob = (typeof JOBS)[keyof typeof JOBS];
/** The entitlement a job checks with `isFeatureOn` before touching a society (9.1); null = every plan. */
export const JOB_FEATURE: Record<StaffJob, StaffEntitlement | null> = {
  'absence-scan': ENT.noShowAlert,
  'staff-absence-scan': ENT.shifts,
  'auto-close-visits': null,
  'verification-expiry': null,
  'help-link-reconcile': ENT.multiFlatLinking,
  'rating-refresh': ENT.reviews,
  retention: null,
  'export-attendance': ENT.payrollExport,
};
/** BR-20-57: jobs that also run for SUSPENDED societies (module 05 skips the rest, BR-05-14). */
export const JOBS_WHILE_SUSPENDED: readonly StaffJob[] = [JOBS.autoCloseVisits];
/** Section 9.1 schedules (repeatables; the processor walks the societies itself, as modules 17 to 19 do). */
export const JOB_SCHEDULE = {
  'absence-scan': { everyMs: 5 * 60_000 },
  'staff-absence-scan': { everyMs: 5 * 60_000 },
  'auto-close-visits': { hourlyAtMinute: 5 },
  'verification-expiry': { dailyAtIst: '08:00' },
  'help-link-reconcile': { dailyAtIst: '00:45' },
  'rating-refresh': { dailyAtIst: '03:10' },
  retention: { monthlyDay: 1, dailyAtIst: '04:00' },
} as const;
/** 9.1 jobId of one export (`staff-export:<societyId>:<requestId>`). */
export const jobIdExport = (societyId: number, requestId: string): string =>
  `staff-export:${societyId}:${requestId}`;

// ------------------------------------------------------------------ audit actions (9.2)
export const AUDIT = {
  staffCreated: 'staff.staff.created',
  staffUpdated: 'staff.staff.updated',
  staffDeleted: 'staff.staff.deleted',
  staffSuspended: 'staff.staff.suspended',
  staffReactivated: 'staff.staff.reactivated',
  staffExited: 'staff.staff.exited',
  staffBlacklisted: 'staff.staff.blacklisted',
  staffUnblacklisted: 'staff.staff.unblacklisted',
  staffLoginInvited: 'staff.staff.login_invited',
  staffLoginEnded: 'staff.staff.login_ended',
  staffCredentialViewed: 'staff.staff.credential_viewed',
  staffCredentialRegenerated: 'staff.staff.credential_regenerated',
  staffContactsRevealed: 'staff.staff.contacts_revealed',
  helpCreated: 'staff.help.created',
  helpUpdated: 'staff.help.updated',
  helpDeleted: 'staff.help.deleted',
  helpApproved: 'staff.help.approved',
  helpRejected: 'staff.help.rejected',
  helpSuspended: 'staff.help.suspended',
  helpReactivated: 'staff.help.reactivated',
  helpInactivated: 'staff.help.inactivated',
  helpBlacklisted: 'staff.help.blacklisted',
  helpUnblacklisted: 'staff.help.unblacklisted',
  helpCredentialViewed: 'staff.help.credential_viewed',
  helpCredentialRegenerated: 'staff.help.credential_regenerated',
  helpContactsRevealed: 'staff.help.contacts_revealed',
  helpLookedUp: 'staff.help.looked_up',
  linkCreated: 'staff.help_link.created',
  linkUpdated: 'staff.help_link.updated',
  linkEnded: 'staff.help_link.ended',
  reviewSubmitted: 'staff.help_link.review_submitted',
  reviewPublished: 'staff.help_link.review_published',
  reviewHidden: 'staff.help_link.review_hidden',
  reviewDeleted: 'staff.help_link.review_deleted',
  absenceCreated: 'staff.help_absence.created',
  absenceCancelled: 'staff.help_absence.cancelled',
  shiftCreated: 'staff.shift.created',
  shiftUpdated: 'staff.shift.updated',
  shiftCancelled: 'staff.shift.cancelled',
  shiftGenerated: 'staff.shift.generated',
  shiftPublished: 'staff.shift.published',
  entryRecorded: 'staff.attendance.entry_recorded',
  exitRecorded: 'staff.attendance.exit_recorded',
  manualCreated: 'staff.attendance.manual_created',
  visitCorrected: 'staff.attendance.corrected',
  visitVoided: 'staff.attendance.voided',
  autoClosed: 'staff.attendance.auto_closed',
  verificationOverridden: 'staff.attendance.verification_overridden',
  blockedAttempt: 'staff.attendance.blocked_attempt',
  attendanceExported: 'staff.attendance.exported',
  leaveRequested: 'staff.leave.requested',
  leaveApproved: 'staff.leave.approved',
  leaveRejected: 'staff.leave.rejected',
  leaveCancelled: 'staff.leave.cancelled',
  verificationCreated: 'staff.verification.created',
  verificationUpdated: 'staff.verification.updated',
  verificationVerified: 'staff.verification.verified',
  verificationRejected: 'staff.verification.rejected',
  verificationExpired: 'staff.verification.expired',
  documentDownloaded: 'staff.verification.document_downloaded',
} as const;
export type StaffAuditAction = (typeof AUDIT)[keyof typeof AUDIT];

// ------------------------------------------------------------------ realtime (9.3)
export const RT = {
  helpEntered: 'staff.help.entered',
  helpExited: 'staff.help.exited',
  helpChanged: 'staff.help.changed',
  insideChanged: 'staff.inside.changed',
  blockedAttempt: 'staff.blocked_attempt',
  changed: 'staff.changed',
  pendingChanged: 'staff.help.pending_changed',
  attendanceRecorded: 'staff.attendance.recorded',
} as const;
export const roomGate = (societyId: number): string => `society:${societyId}:gate`;
export const roomAdmin = (societyId: number): string => `society:${societyId}:admin`;
export const roomUnit = (unitId: number): string => `unit:${unitId}`;
export const roomUser = (userId: number): string => `user:${userId}`;

// ------------------------------------------------------------------ notification templates (section 10)
export const NOTIFY = {
  helpEntered: 'staff.help_entered',
  helpExited: 'staff.help_exited',
  helpAbsent: 'staff.help_absent',
  helpAbsenceIntimated: 'staff.help_absence_intimated',
  helpPendingApproval: 'staff.help_pending_approval',
  helpApproved: 'staff.help_approved',
  helpRejected: 'staff.help_rejected',
  helpLinkEnded: 'staff.help_link_ended',
  helpBlocked: 'staff.help_blocked',
  helpCredentialChanged: 'staff.help_credential_changed',
  blacklistedEntryAttempt: 'staff.blacklisted_entry_attempt',
  credentialProbe: 'staff.credential_probe',
  verificationExpiring: 'staff.verification_expiring',
  verificationExpired: 'staff.verification_expired',
  verificationSubmitted: 'staff.verification_submitted',
  verificationRejected: 'staff.verification_rejected',
  rosterPublished: 'staff.roster_published',
  shiftChanged: 'staff.shift_changed',
  staffAbsent: 'staff.staff_absent',
  leaveRequested: 'staff.leave_requested',
  leaveDecided: 'staff.leave_decided',
  agencyStaffSuspended: 'staff.agency_staff_suspended',
  reviewPendingModeration: 'staff.review_pending_moderation',
  reviewHidden: 'staff.review_hidden',
  attendanceExportReady: 'staff.attendance_export_ready',
} as const;
export type StaffTemplateKey = (typeof NOTIFY)[keyof typeof NOTIFY];
/** Section 10: templates gated by a feature (not sent when the feature is off). */
export const NOTIFY_FEATURE: Partial<Record<StaffTemplateKey, StaffEntitlement>> = {
  'staff.help_entered': ENT.residentVisibility,
  'staff.help_exited': ENT.residentVisibility,
  'staff.help_absent': ENT.noShowAlert,
  'staff.help_absence_intimated': ENT.leaveIntimation,
  'staff.review_pending_moderation': ENT.reviews,
  'staff.review_hidden': ENT.reviews,
  'staff.staff_absent': ENT.shifts,
  'staff.roster_published': ENT.shifts,
  'staff.shift_changed': ENT.shifts,
};

// ------------------------------------------------------------------ error codes (section 12 and the standard codes it uses)
export const ERR = {
  notAStaffMember: 'NOT_A_STAFF_MEMBER',
  staffNotFound: 'STAFF_NOT_FOUND',
  helpNotFound: 'HELP_NOT_FOUND',
  linkNotFound: 'HELP_LINK_NOT_FOUND',
  shiftNotFound: 'SHIFT_NOT_FOUND',
  attendanceNotFound: 'ATTENDANCE_NOT_FOUND',
  leaveNotFound: 'LEAVE_NOT_FOUND',
  absenceNotFound: 'ABSENCE_NOT_FOUND',
  verificationNotFound: 'VERIFICATION_NOT_FOUND',
  reviewNotFound: 'REVIEW_NOT_FOUND',
  credentialNotRecognised: 'CREDENTIAL_NOT_RECOGNISED',
  vendorNotFound: 'VENDOR_NOT_FOUND',
  unitNotFound: 'UNIT_NOT_FOUND',
  locationNotFound: 'LOCATION_NOT_FOUND',
  staffMobileExists: 'STAFF_MOBILE_EXISTS',
  helpMobileExists: 'HELP_MOBILE_EXISTS',
  employeeCodeExists: 'EMPLOYEE_CODE_EXISTS',
  personHasRecords: 'PERSON_HAS_RECORDS',
  staffHasLogin: 'STAFF_HAS_LOGIN',
  staffInvitationPending: 'STAFF_INVITATION_PENDING',
  noStaffLogin: 'NO_STAFF_LOGIN',
  helpAlreadyLinked: 'HELP_ALREADY_LINKED',
  alreadyBlacklisted: 'ALREADY_BLACKLISTED',
  notBlacklisted: 'NOT_BLACKLISTED',
  alreadyInside: 'ALREADY_INSIDE',
  notInside: 'NOT_INSIDE',
  shiftOverlap: 'SHIFT_OVERLAP',
  staffOnLeave: 'STAFF_ON_LEAVE',
  leaveOverlap: 'LEAVE_OVERLAP',
  visitOverlap: 'VISIT_OVERLAP',
  verificationAlreadyCurrent: 'VERIFICATION_ALREADY_CURRENT',
  invitationAlreadyPending: 'INVITATION_ALREADY_PENDING',
  alreadyMember: 'ALREADY_MEMBER',
  fileNotReady: 'FILE_NOT_READY',
  vendorRequired: 'VENDOR_REQUIRED',
  vendorNotActive: 'VENDOR_NOT_ACTIVE',
  exitDateInvalid: 'EXIT_DATE_INVALID',
  loginRoleNotAllowed: 'LOGIN_ROLE_NOT_ALLOWED',
  notResidingInUnit: 'NOT_RESIDING_IN_UNIT',
  helpNotAddable: 'HELP_NOT_ADDABLE',
  helpUnitLimitReached: 'HELP_UNIT_LIMIT_REACHED',
  unitHelpLimitReached: 'UNIT_HELP_LIMIT_REACHED',
  scheduleInvalid: 'SCHEDULE_INVALID',
  personBlacklisted: 'PERSON_BLACKLISTED',
  personNotAllowed: 'PERSON_NOT_ALLOWED',
  helpNoActiveUnits: 'HELP_NO_ACTIVE_UNITS',
  verificationRequired: 'VERIFICATION_REQUIRED',
  eventTimeInvalid: 'EVENT_TIME_INVALID',
  selfCheckinDisabled: 'SELF_CHECKIN_DISABLED',
  checkinCodeInvalid: 'CHECKIN_CODE_INVALID',
  checkinCodeExpired: 'CHECKIN_CODE_EXPIRED',
  staffNotActive: 'STAFF_NOT_ACTIVE',
  shiftDateOutOfRange: 'SHIFT_DATE_OUT_OF_RANGE',
  shiftTimeInvalid: 'SHIFT_TIME_INVALID',
  rosterRangeTooLong: 'ROSTER_RANGE_TOO_LONG',
  leaveRangeInvalid: 'LEAVE_RANGE_INVALID',
  visitTimeInvalid: 'VISIT_TIME_INVALID',
  visitRangeInvalid: 'VISIT_RANGE_INVALID',
  documentRequired: 'DOCUMENT_REQUIRED',
  verificationDatesInvalid: 'VERIFICATION_DATES_INVALID',
  reviewNotEligible: 'REVIEW_NOT_ELIGIBLE',
  reviewTextInvalid: 'REVIEW_TEXT_INVALID',
  fileNotLinkable: 'FILE_NOT_LINKABLE',
  // standard codes (Read Me First §6)
  validationFailed: 'VALIDATION_FAILED',
  featureNotInPlan: 'FEATURE_NOT_IN_PLAN',
  permissionDenied: 'PERMISSION_DENIED',
  staleVersion: 'STALE_VERSION',
  invalidState: 'INVALID_STATE',
  makerChecker: 'MAKER_CHECKER_VIOLATION',
  idempotencyKeyReused: 'IDEMPOTENCY_KEY_REUSED',
  requestInProgress: 'REQUEST_IN_PROGRESS',
  societySuspended: 'SOCIETY_SUSPENDED',
  societyClosed: 'SOCIETY_CLOSED',
  rateLimited: 'RATE_LIMITED',
  internalError: 'INTERNAL_ERROR',
} as const;
export type StaffErrorCode = (typeof ERR)[keyof typeof ERR];
/** Module 03 errors that pass through the login routes unchanged (8.6). */
export const MEMBERS_PASS_THROUGH: readonly string[] = [ERR.invitationAlreadyPending, ERR.alreadyMember];
