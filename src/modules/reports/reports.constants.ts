/**
 * Module 24 (reports and dashboards) names: permissions, entitlements, enums, limits, jobs, audit actions, realtime events, notification
 * keys, cache keys and error codes. Parts may APPEND in their own marked block at the end; never rename a name here.
 */

export const REPORTS_QUEUE = 'reports';
/** Two-digit module number (`registerTemplates`). */
export const MODULE_NO = '24';

// ------------------------------------------------------------------ permissions (section 2.1; no new key, all exist in module 03)
export const PERM = {
  todayView: 'dashboard.today.view',
  reportsView: 'reports.reports.view',
  reportsExport: 'reports.reports.export',
  /** Unmasked phones and e-mails on screen; with step-up for exports (BR-24-14). */
  contactsView: 'residents.contacts.view',
  /** `locked` tiles / catalogue entries are shown only to holders (2.1, 8.3). */
  subscriptionView: 'settings.subscription.view',
  /** Delete of someone else's SHARED saved report (BR-24-24). */
  membersEdit: 'settings.members.edit',
  /** Reconciliation (route 25) and the balance card. */
  accountsView: 'finance.accounts.view',
  billingView: 'finance.billing.view',
  paymentsView: 'finance.payments.view',
  expensesView: 'finance.expenses.view',
  collectionsView: 'finance.collections.view',
  vendorsView: 'vendors.vendors.view',
  ticketsView: 'helpdesk.tickets.view',
  peopleView: 'residents.people.view',
  noticesView: 'communication.notices.view',
  complianceView: 'documents.compliance.view',
  bookingsView: 'amenities.bookings.view',
  attendanceView: 'staff.attendance.view',
  slotsView: 'parking.slots.view',
  visitorsView: 'security.visitors.view',
  incidentsView: 'security.incidents.view',
  approvalsView: 'approvals.inbox.view',
  /** Platform route 8.10. */
  platformDashboardView: 'platform.dashboard.view',
} as const;

// ------------------------------------------------------------------ entitlements (2.2; all exist in the module 04 catalogue)
export const ENT = {
  kpiRegistry: 'reports.kpi_registry',
  societyAdminDashboard: 'reports.society_admin_dashboard',
  treasurerDashboard: 'reports.treasurer_dashboard',
  chairmanDashboard: 'reports.chairman_dashboard',
  guardSupervisorDashboard: 'reports.guard_supervisor_dashboard',
  financeReports: 'reports.standard_finance_reports',
  operationsReports: 'reports.standard_operations_reports',
  securityReports: 'reports.standard_security_reports',
  communityReports: 'reports.standard_community_reports',
  asyncExports: 'reports.async_exports',
  readModel: 'reports.read_model_and_refresh',
  drillDown: 'reports.drill_down',
  kpiDrillDown: 'reports.kpi_drill_down',
  customReportBuilder: 'reports.custom_report_builder',
  savedFilters: 'reports.saved_filters_and_views',
  scheduledEmails: 'reports.scheduled_report_emails',
  committeePack: 'reports.monthly_committee_pack_pdf',
  defaultRiskScore: 'reports.default_risk_score',
  anomalyFlags: 'reports.anomaly_flags',
  // source features (5.3 "Source feature" column and the Today tiles of 2.1)
  liveSocietyBalance: 'accounting.live_society_balance',
  defaulterList: 'billing.defaulter_list',
  collectionEfficiency: 'payments.collection_efficiency_analytics',
  simpleCashBook: 'accounting.simple_cash_book',
  fundBalances: 'accounting.collection_and_fund_balances',
  festivalCollections: 'billing.festival_and_event_collections',
  tds: 'accounting.tds',
  financialReports: 'accounting.financial_reports',
  gstSummary: 'accounting.gst_summary',
  helpdeskAnalytics: 'helpdesk.helpdesk_analytics',
  occupancyAnalytics: 'residents.occupancy_analytics',
  tenancies: 'residents.tenancies',
  readReceipts: 'communication.read_receipt_dashboard',
  complianceCalendar: 'documents.compliance_calendar',
  bookingRevenue: 'amenities.booking_revenue_report',
  attendanceRegister: 'staff.attendance_register',
  parkingStructure: 'parking.parking_structure',
  visitorAnalytics: 'visitor.visitor_analytics',
  gateDashboard: 'visitor.gate_dashboard',
  incidentReports: 'visitor.incident_reports',
} as const;
export type ReportsEntitlement = (typeof ENT)[keyof typeof ENT];
export const LIMIT_SCHEDULES = 'limit.scheduled_reports' as const;

// ------------------------------------------------------------------ enums (section 7 CHECK lists; the same arrays feed Zod)
export const SORT_DIRS = ['ASC', 'DESC'] as const;
export type SortDir = (typeof SORT_DIRS)[number];
export const VISIBILITIES = ['PRIVATE', 'SHARED'] as const;
export type Visibility = (typeof VISIBILITIES)[number];
export const EXPORT_FORMATS = ['CSV', 'XLSX', 'PDF'] as const;
export type ExportFormat = (typeof EXPORT_FORMATS)[number];
export const FREQUENCIES = ['DAILY', 'WEEKLY', 'MONTHLY'] as const;
export type Frequency = (typeof FREQUENCIES)[number];
export const SCHEDULE_STATUSES = ['ACTIVE', 'PAUSED', 'AUTO_PAUSED'] as const;
export type ScheduleStatus = (typeof SCHEDULE_STATUSES)[number];
export const PAUSE_REASONS = [
  'MANUAL',
  'SOCIETY_SUSPENDED',
  'PLAN_LOST',
  'OWNER_LOST',
  'FAILURES',
  'NO_RECIPIENTS',
] as const;
export type PauseReason = (typeof PAUSE_REASONS)[number];
export const RUN_STATUSES = ['SUCCESS', 'PARTIAL', 'FAILED'] as const;
export type RunStatus = (typeof RUN_STATUSES)[number];
export const RECIPIENT_TYPES = ['ROLE', 'USER'] as const;
export type ScheduleRecipient = { type: 'ROLE'; roleKey: string } | { type: 'USER'; userId: number };
/** 6.2 export job states (stored in the KV state, not a table). */
export const EXPORT_STATUSES = ['QUEUED', 'RUNNING', 'DONE', 'FAILED', 'CANCELLED', 'EXPIRED'] as const;
export type ExportStatus = (typeof EXPORT_STATUSES)[number];
export const ACTIVE_EXPORT_STATUSES: readonly ExportStatus[] = ['QUEUED', 'RUNNING'];
export const KPI_UNITS = ['PAISE', 'COUNT', 'BASIS_POINTS'] as const;
export type KpiUnit = (typeof KPI_UNITS)[number];
export const SNAPSHOT_SCOPES = ['SOCIETY', 'PLATFORM'] as const;
export type SnapshotScope = (typeof SNAPSHOT_SCOPES)[number];
/** BR-24-6: range presets, then the as-of presets. */
export const RANGE_PRESETS = [
  'TODAY',
  'YESTERDAY',
  'THIS_WEEK',
  'LAST_7_DAYS',
  'LAST_30_DAYS',
  'THIS_MONTH',
  'LAST_MONTH',
  'THIS_QUARTER',
  'LAST_QUARTER',
  'THIS_FY',
  'LAST_FY',
  'CUSTOM',
] as const;
export type RangePreset = (typeof RANGE_PRESETS)[number];
export const AS_OF_PRESETS = ['TODAY', 'LAST_MONTH_END', 'LAST_FY_END'] as const;
export type AsOfPreset = (typeof AS_OF_PRESETS)[number];
export const DATE_MODES = ['RANGE', 'AS_OF', 'MONTH', 'FY', 'NONE'] as const;
export type DateMode = (typeof DATE_MODES)[number];
/** 5.3 column types. */
export const COLUMN_TYPES = [
  'TEXT',
  'INT',
  'MONEY',
  'PCT',
  'DATE',
  'DATETIME',
  'DURATION',
  'ENUM',
  'PHONE',
  'EMAIL',
  'LINK',
] as const;
export type ColumnType = (typeof COLUMN_TYPES)[number];
export const PII_COLUMN_TYPES: readonly ColumnType[] = ['PHONE', 'EMAIL'];
export const PII_CLASSES = ['masked', 'unmasked'] as const;
export type PiiClass = (typeof PII_CLASSES)[number];
/** 5.3 set letters. */
export const REPORT_SETS = ['F', 'O', 'S', 'A'] as const;
export type ReportSet = (typeof REPORT_SETS)[number];
export const REPORT_GROUPS = ['finance', 'operations', 'security', 'advanced'] as const;
export type ReportGroup = (typeof REPORT_GROUPS)[number];
export const REPORT_GROUP_LABEL: Record<ReportGroup, string> = {
  finance: 'Finance',
  operations: 'Operations',
  security: 'Security',
  advanced: 'Advanced',
};
export const PLAN_KEYS = ['STARTER', 'STANDARD', 'PREMIUM', 'ENTERPRISE'] as const;
export type PlanKey = (typeof PLAN_KEYS)[number];
/** 9.6 cache domains. */
export const REPORT_DOMAINS = [
  'finance',
  'dues',
  'helpdesk',
  'gate',
  'staff',
  'residents',
  'amenities',
  'parking',
  'vendors',
  'compliance',
  'notices',
] as const;
export type ReportDomain = (typeof REPORT_DOMAINS)[number];
/** 8.1 Today layouts. */
export const LAYOUTS = ['TREASURER', 'CHAIRMAN', 'SECURITY', 'ADMIN'] as const;
export type Layout = (typeof LAYOUTS)[number];
export const TILE_STATES = ['OK', 'ERROR'] as const;
export type TileState = (typeof TILE_STATES)[number];
export const TILE_UNITS = ['PAISE', 'COUNT', 'PERCENT'] as const;
export type TileUnit = (typeof TILE_UNITS)[number];
export const FRESHNESS_MODES = ['LIVE', 'CACHED'] as const;
export type FreshnessMode = (typeof FRESHNESS_MODES)[number];
/** 5.9 reconciliation. */
export const CHECK_IDS = ['R1', 'R2', 'R3', 'R4', 'R5', 'R6', 'R7', 'R8', 'R9'] as const;
export type CheckId = (typeof CHECK_IDS)[number];
export const CHECK_STATUSES = ['PASS', 'FAIL', 'SKIPPED', 'ERROR'] as const;
export type CheckStatus = (typeof CHECK_STATUSES)[number];
export const RISK_BANDS = ['HIGH', 'MEDIUM', 'LOW'] as const;
export type RiskBand = (typeof RISK_BANDS)[number];
/** 5.3.1 committee pack sections, in print order. */
export const PACK_SECTIONS = [
  'balance',
  'collection',
  'ageing',
  'defaulters_top10',
  'expense_by_head',
  'helpdesk',
  'visitors',
  'compliance',
] as const;
export type PackSection = (typeof PACK_SECTIONS)[number];
/** Roles whose layout is chosen in 8.1 order (first match wins). */
export const LAYOUT_ROLES: Record<Exclude<Layout, 'ADMIN'>, readonly string[]> = {
  SECURITY: ['security_supervisor'],
  TREASURER: ['treasurer', 'accountant'],
  CHAIRMAN: ['chairman', 'secretary', 'committee_member'],
};

// ------------------------------------------------------------------ limits (BR-24-7, 8, 16, 17, 22, 28, 31, 36, 41, 42, 43; 8 rate limits)
export const LIMITS = {
  pageDefault: 20,
  pageMax: 100,
  readerPageMax: 1000,
  maxRangeDays: 366,
  maxRangeDaysMonthGrouped: 731,
  minDate: '2000-01-01',
  rowLimit: { CSV: 200_000, XLSX: 100_000, PDF: 5_000 } as Record<ExportFormat, number>,
  exportPageRows: 1000,
  exportsPerUserPerHour: 10,
  activeExportsPerSociety: 3,
  runsPerUserPerMinute: 60,
  freshRunsPerUserPerMinute: 10,
  reconciliationPerSocietyPerMinute: 6,
  runNowPerSchedulePerHour: 3,
  savedPerSociety: 100,
  privateSavedPerUser: 25,
  nameMin: 2,
  nameMax: 80,
  sharedRolesMax: 10,
  columnsMax: 40,
  recipientsMax: 20,
  scheduleDispatchBatch: 200,
  scheduleFailuresToPause: 3,
  /** BR-24-33 retry backoff (minutes). */
  scheduleRetryMinutes: [5, 20, 60] as readonly number[],
  todayTileDeadlineMs: 2500,
  reconciliationRunMs: 30_000,
  downloadUrlMinutes: 5,
  trendDays: [30, 90, 365] as readonly number[],
  trendMaxPoints: 366,
  anomalyWindowDays: 180,
  anomalyMinPoints: 60,
  anomalySigma: 2,
  riskInvoices: 6,
  retentionDaysAll: 400,
  retentionDaysUnit: 35,
  retentionBatch: 5000,
  dueSoonDays: 30,
  qMin: 2,
  qMax: 40,
} as const;
/** BR-24-35 cache TTLs (seconds). */
export const CACHE_TTL = { today: 15, ledger: 60, other: 120 } as const;

// ------------------------------------------------------------------ KV keys (9.5; on the module 01 KV store: Redis or memory)
export const KV = {
  /** `rep:<societyId>:<reportKey>:<sha1>:<domainVersions>` cached run result. */
  result: (societyId: number, reportKey: string, hash: string, versions: string) =>
    `rep:${societyId}:${reportKey}:${hash}:${versions}`,
  /** Domain counter bumped by `reportsCache.touch`. */
  version: (societyId: number, domain: ReportDomain) => `rep:ver:${societyId}:${domain}`,
  exportState: (jobId: string) => `reports:export:${jobId}`,
  /** README D3: job ids of a requester (newest first) and of a society (for the 3-active limit). */
  exportsOfUser: (societyId: number, userId: number) => `reports:export:user:${societyId}:${userId}`,
  exportsOfSociety: (societyId: number) => `reports:export:society:${societyId}`,
} as const;

// ------------------------------------------------------------------ jobs (9.1; queue `reports`, concurrency 4)
export const JOBS = {
  export: 'reports:export',
  scheduledRun: 'reports:scheduled-run',
  scheduleDispatch: 'reports:schedule-dispatch',
  kpiSnapshot: 'reports:kpi-snapshot',
  riskScore: 'reports:risk-score',
  reconcile: 'reports:reconcile',
  kpiSnapshotPlatform: 'reports:kpi-snapshot-platform',
  kpiRetention: 'reports:kpi-retention',
  exportCleanup: 'reports:export-cleanup',
} as const;
export type ReportsJob = (typeof JOBS)[keyof typeof JOBS];
export const QUEUE_CONCURRENCY = 4;
/** Society-local run times of the per-society jobs (dispatched by the module 01 society job dispatcher). */
export const LOCAL_TIMES = { kpiSnapshot: '23:50', riskScore: '02:00', reconcile: '03:40' } as const;

// ------------------------------------------------------------------ audit (9.2)
export const AUDIT = {
  exportRequested: 'reports.export.requested',
  exportDownloaded: 'reports.export.downloaded',
  exportFailed: 'reports.export.failed',
  savedCreated: 'reports.saved.created',
  savedUpdated: 'reports.saved.updated',
  savedShared: 'reports.saved.shared',
  savedDeleted: 'reports.saved.deleted',
  scheduleCreated: 'reports.schedule.created',
  scheduleUpdated: 'reports.schedule.updated',
  schedulePaused: 'reports.schedule.paused',
  scheduleResumed: 'reports.schedule.resumed',
  scheduleDeleted: 'reports.schedule.deleted',
  scheduleRun: 'reports.schedule.run',
  scheduleAutoPaused: 'reports.schedule.auto_paused',
  reconciliationFailed: 'reports.reconciliation.failed',
} as const;
export const ENTITY = {
  export: 'report_export',
  saved: 'saved_report',
  schedule: 'scheduled_report',
  reconciliation: 'reconciliation',
} as const;

// ------------------------------------------------------------------ realtime (9.3; `user:<id>` rooms only)
export const EVENTS = {
  exportReady: 'reports.export.ready',
  exportFailed: 'reports.export.failed',
} as const;

// ------------------------------------------------------------------ notifications (section 10)
export const NOTIFY = {
  exportReady: 'reports.export_ready',
  exportFailed: 'reports.export_failed',
  scheduledDelivery: 'reports.scheduled_delivery',
  scheduleFailed: 'reports.schedule_failed',
  schedulePaused: 'reports.schedule_paused',
  reconciliationFailed: 'reports.reconciliation_failed',
} as const;
export type ReportsTemplateKey = (typeof NOTIFY)[keyof typeof NOTIFY];

// ------------------------------------------------------------------ errors (section 12 + the standard codes used)
export const ERR = {
  reportNotFound: 'REPORT_NOT_FOUND',
  kpiNotFound: 'KPI_NOT_FOUND',
  exportExpired: 'EXPORT_EXPIRED',
  exportNotReady: 'EXPORT_NOT_READY',
  savedNameTaken: 'SAVED_REPORT_NAME_TAKEN',
  reportNotRunnable: 'REPORT_NOT_RUNNABLE',
  rangeTooLarge: 'REPORT_RANGE_TOO_LARGE',
  formatNotSupported: 'REPORT_FORMAT_NOT_SUPPORTED',
  exportTooLarge: 'EXPORT_TOO_LARGE',
  savedLimit: 'SAVED_REPORT_LIMIT_REACHED',
  shareRoleInvalid: 'SHARE_ROLE_INVALID',
  scheduleInvalid: 'SCHEDULE_INVALID',
  recipientsInvalid: 'SCHEDULE_RECIPIENTS_INVALID',
  timeout: 'REPORT_TIMEOUT',
  notFound: 'NOT_FOUND',
  validation: 'VALIDATION_FAILED',
  featureNotInPlan: 'FEATURE_NOT_IN_PLAN',
  usageLimit: 'USAGE_LIMIT_EXCEEDED',
  permissionDenied: 'PERMISSION_DENIED',
  staleVersion: 'STALE_VERSION',
  invalidState: 'INVALID_STATE',
  duplicate: 'DUPLICATE',
  rateLimited: 'RATE_LIMITED',
  reauthRequired: 'REAUTH_REQUIRED',
  notImplemented: 'NOT_IMPLEMENTED',
  // job-only result codes (pauseReason / lastError), never HTTP
  noRecipients: 'NO_RECIPIENTS',
  ownerLost: 'OWNER_LOST',
  planLost: 'PLAN_LOST',
} as const;

// ------------------------------------------------------------------ part additions (append below, one block per part)

// ---- 24.5 reconciliation, risk score, anomalies, committee pack
/**
 * Closed set of `Check.reason` codes (README 4.6). SKIPPED: `FEATURE_NOT_IN_PLAN` (the check needs a plan feature the society lacks),
 * `NO_FUNDS` (R8 with no active fund). ERROR (counts as a failure for the nightly notice): `REPORT_TIMEOUT` (a source function passed
 * its deadline), `SOURCE_ERROR` (any other failure of a source function). FAIL (amounts carry the detail): `BALANCE_PARTS_MISMATCH`
 * (R1 sides agree but `totalPaise ≠ inBank + clearing + cash + cheques`).
 */
export const CHECK_REASONS = [
  'FEATURE_NOT_IN_PLAN',
  'NO_FUNDS',
  'REPORT_TIMEOUT',
  'SOURCE_ERROR',
  'BALANCE_PARTS_MISMATCH',
] as const;
export type CheckReason = (typeof CHECK_REASONS)[number];
/** Edge case 14: a FAIL is confirmed by a second read after this delay (tests shorten it with `setRecheckDelayMs`). */
export const RECHECK_DELAY_MS = 5000;
/** BR-24-46 recipients of `reports.reconciliation_failed`. */
export const RECON_NOTIFY_ROLES = ['treasurer', 'chairman'] as const;
/** KV guard of the once-a-day notice (module 16 `dedupeKey` is the second guard). */
export const KV_RECON_NOTIFIED = (societyId: number, localDate: string) =>
  `reports:recon:notified:${societyId}:${localDate}`;
export const RISK_KPI = 'risk.default_score';
/** BR-24-44 bands (5.3.1 `advanced.default_risk`). */
export const RISK_BAND_MIN = { HIGH: 70, MEDIUM: 40 } as const;
/** `advanced.kpi_anomalies`: a KPI is listed when it was flagged on one of the last N days. */
export const ANOMALY_REPORT_DAYS = 7;
