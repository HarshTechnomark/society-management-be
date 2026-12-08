import type { Ctx } from '../../types/context';
import type {
  AsOfPreset,
  ColumnType,
  DateMode,
  ExportFormat,
  KpiUnit,
  PiiClass,
  PlanKey,
  RangePreset,
  ReportDomain,
  ReportGroup,
  ReportSet,
  ReportsEntitlement,
  SortDir,
} from './reports.constants';
import { ENT, PERM, RANGE_PRESETS } from './reports.constants';

/**
 * Report and KPI registry (5.3, 5.5, 16.2). `REPORT_META` is the static catalogue every route needs (README D8); each part registers the
 * full `ReportDefinition` of its keys with `registerReport(def)` from its own file (imported by `reports.definitions.ts`).
 */

export type TtlClass = 'ledger' | 'other';
export type ReportPart = '24.2' | '24.3' | '24.5';

export interface ReportMeta {
  key: string;
  name: string;
  description: string;
  group: ReportGroup;
  set: ReportSet;
  /** Plan of the report as shown in the catalogue. */
  plan: PlanKey;
  /** Permissions in addition to `reports.reports.view` (BR-24-11). */
  requires: readonly string[];
  /** The set key (F / O / S) or the Premium key for "A" reports. */
  setKey: ReportsEntitlement;
  /** Source features checked together with the set key; empty when none. */
  sourceFeatures: readonly ReportsEntitlement[];
  dateMode: DateMode;
  defaultPreset: RangePreset | AsOfPreset | null;
  maxRangeDays: number;
  exportFormats: readonly ExportFormat[];
  /** `false` for the PDF-only committee pack (422 REPORT_NOT_RUNNABLE). */
  runnable: boolean;
  /** Module 13 statutory reports (5.3 "delegated"). */
  delegated: boolean;
  /** Cache domains whose counters key the cached result (BR-24-35). */
  domains: readonly ReportDomain[];
  ttl: TtlClass;
  part: ReportPart;
}

export interface ColumnDef {
  key: string;
  label: string;
  type: ColumnType;
  sortable?: boolean;
  defaultVisible?: boolean;
}

export type FilterType =
  'INT' | 'MONEY' | 'DATE' | 'MONTH' | 'FY' | 'ENUM' | 'ENUM_LIST' | 'TEXT' | 'BOOL' | 'ID';
export interface FilterDef {
  name: string;
  type: FilterType;
  required?: boolean;
  enum?: readonly string[];
  min?: number;
  max?: number;
  default?: unknown;
  /** Display label sent to the client when the name alone reads badly (`q` → "Search"). */
  label?: string;
}

export interface DrillRule {
  column?: string;
  reportKey?: string;
  route?: string;
  params: readonly string[];
}

/** Resolved dates passed to a reader (BR-24-6; echoed in the run response). */
export interface ResolvedDates {
  from: string | null;
  to: string | null;
  asOf: string | null;
}

export interface ReadInput {
  ctx: Ctx;
  societyId: number;
  /** Validated report filters (no paging keys). */
  params: Record<string, unknown>;
  dates: ResolvedDates;
  page: number;
  limit: number;
  sortBy: string | null;
  sortDir: SortDir;
  /** BR-24-12 building scope of the viewer (undefined = society-wide). */
  buildingIds?: number[];
  piiClass: PiiClass;
  deadlineMs: number;
}

export interface ReadResult {
  rows: Record<string, unknown>[];
  total: number;
  totals?: Record<string, unknown>;
  /** Report-specific extra blocks (README 4.2: `extras`). */
  extras?: Record<string, unknown>;
  /** 24.3: a view's own columns when they differ from `def.columns`; runner and exports use `result.columns ?? def.columns`. */
  columns?: readonly ColumnDef[];
}

export interface ReportDefinition {
  key: string;
  version: number;
  columns: readonly ColumnDef[];
  filters: readonly FilterDef[];
  sortWhitelist: readonly string[];
  defaultSort: { sortBy: string; sortDir: SortDir } | null;
  /** Ties break on this key ascending (BR-24-8). */
  rowKey: string;
  drill: readonly DrillRule[];
  /** Presets allowed by `dateMode` (defaults to every preset of the mode). */
  presets?: readonly string[];
  read(input: ReadInput): Promise<ReadResult>;
  /** Builds the row drill (`{ reportKey, params }`) or null. */
  rowDrill?(
    row: Record<string, unknown>,
    input: ReadInput,
  ): { reportKey: string; params: Record<string, unknown> } | null;
}

const P = PERM;
const F = ENT.financeReports;
const O = ENT.operationsReports;
const S = ENT.securityReports;
const ALL: readonly ExportFormat[] = ['CSV', 'XLSX', 'PDF'];

type MetaRow = [
  key: string,
  name: string,
  group: ReportGroup,
  set: ReportSet,
  plan: PlanKey,
  requires: readonly string[],
  setKey: ReportsEntitlement,
  sourceFeatures: readonly ReportsEntitlement[],
  dateMode: DateMode,
  defaultPreset: RangePreset | AsOfPreset | null,
  domains: readonly ReportDomain[],
  part: ReportPart,
  description: string,
];

const ROWS: MetaRow[] = [
  [
    'finance.defaulters',
    'Defaulters',
    'finance',
    'F',
    'STARTER',
    [P.billingView],
    F,
    [ENT.defaulterList],
    'NONE',
    null,
    ['dues'],
    '24.2',
    'Flats overdue past a number of days and above an amount. Disputed bills are left out (they stay in Dues ageing).',
  ],
  [
    'finance.ageing_by_unit',
    'Dues ageing by flat',
    'finance',
    'F',
    'STARTER',
    [P.billingView],
    F,
    [],
    'AS_OF',
    'TODAY',
    ['dues'],
    '24.2',
    'Outstanding per flat split by days overdue',
  ],
  [
    'finance.collection_summary',
    'Collection summary',
    'finance',
    'F',
    'STARTER',
    [P.billingView],
    F,
    [ENT.collectionEfficiency],
    'RANGE',
    'THIS_FY',
    ['dues', 'finance'],
    '24.2',
    'Billed, collected and received by month, charge head or building',
  ],
  [
    'finance.payments_register',
    'Payments register',
    'finance',
    'F',
    'STARTER',
    [P.paymentsView],
    F,
    [],
    'RANGE',
    'THIS_MONTH',
    ['finance'],
    '24.2',
    'Every payment with receipt, method and status',
  ],
  [
    'finance.income_vs_expense',
    'Money in vs money out',
    'finance',
    'F',
    'STARTER',
    [P.expensesView],
    F,
    [ENT.simpleCashBook],
    'RANGE',
    'THIS_FY',
    ['finance'],
    '24.2',
    'Cash basis money in and out per month',
  ],
  [
    'finance.expense_by_head',
    'Expense by head',
    'finance',
    'F',
    'STARTER',
    [P.expensesView],
    F,
    [ENT.simpleCashBook],
    'RANGE',
    'THIS_FY',
    ['finance'],
    '24.2',
    'Posted expenses per expense head',
  ],
  [
    'finance.fund_statement',
    'Fund statement',
    'finance',
    'F',
    'STARTER',
    [P.accountsView],
    F,
    [ENT.fundBalances],
    'RANGE',
    'THIS_FY',
    ['finance'],
    '24.2',
    'Opening, every posted line and closing of a fund',
  ],
  [
    'finance.collections_progress',
    'Festival and event collections',
    'finance',
    'F',
    'STARTER',
    [P.collectionsView],
    F,
    [ENT.festivalCollections],
    'NONE',
    null,
    ['finance'],
    '24.2',
    'Target, collected and flats paid per collection',
  ],
  [
    'finance.vendor_payments_tds',
    'Vendor payments and TDS',
    'finance',
    'A',
    'PREMIUM',
    [P.vendorsView, P.expensesView],
    F,
    [ENT.tds],
    'FY',
    null,
    ['vendors', 'finance'],
    '24.2',
    'Bills, payments and TDS per vendor and section',
  ],
  [
    'finance.trial_balance',
    'Trial balance',
    'finance',
    'A',
    'PREMIUM',
    [P.accountsView],
    F,
    [ENT.financialReports],
    'AS_OF',
    'TODAY',
    ['finance'],
    '24.2',
    'Module 13 trial balance',
  ],
  [
    'finance.income_expenditure',
    'Income and expenditure',
    'finance',
    'A',
    'PREMIUM',
    [P.accountsView],
    F,
    [ENT.financialReports],
    'RANGE',
    'THIS_FY',
    ['finance'],
    '24.2',
    'Module 13 income and expenditure account',
  ],
  [
    'finance.balance_sheet',
    'Balance sheet',
    'finance',
    'A',
    'PREMIUM',
    [P.accountsView],
    F,
    [ENT.financialReports],
    'AS_OF',
    'TODAY',
    ['finance'],
    '24.2',
    'Module 13 balance sheet',
  ],
  [
    'finance.receipts_payments',
    'Receipts and payments',
    'finance',
    'A',
    'PREMIUM',
    [P.accountsView],
    F,
    [ENT.financialReports],
    'RANGE',
    'THIS_FY',
    ['finance'],
    '24.2',
    'Module 13 receipts and payments account',
  ],
  [
    'finance.general_ledger',
    'General ledger',
    'finance',
    'A',
    'PREMIUM',
    [P.accountsView],
    F,
    [ENT.financialReports],
    'RANGE',
    'THIS_MONTH',
    ['finance'],
    '24.2',
    'Module 13 general ledger of one account',
  ],
  [
    'finance.gst_summary',
    'GST summary',
    'finance',
    'A',
    'PREMIUM',
    [P.accountsView],
    F,
    [ENT.gstSummary],
    'RANGE',
    'THIS_FY',
    ['finance'],
    '24.2',
    'Module 13 GST summary',
  ],
  [
    'finance.tds_register',
    'TDS register',
    'finance',
    'A',
    'PREMIUM',
    [P.accountsView],
    F,
    [ENT.tds],
    'FY',
    null,
    ['finance', 'vendors'],
    '24.2',
    'Module 13 TDS register',
  ],
  [
    'ops.helpdesk_sla',
    'Helpdesk and SLA',
    'operations',
    'O',
    'STARTER',
    [P.ticketsView],
    O,
    [ENT.helpdeskAnalytics],
    'RANGE',
    'LAST_30_DAYS',
    ['helpdesk'],
    '24.3',
    'Tickets, SLA, response and resolution times',
  ],
  [
    'ops.residents_occupancy',
    'Residents and occupancy',
    'operations',
    'O',
    'STARTER',
    [P.peopleView],
    O,
    [ENT.occupancyAnalytics],
    'AS_OF',
    'TODAY',
    ['residents'],
    '24.3',
    'Owner-occupied, rented and vacant flats per building',
  ],
  [
    'ops.tenancy_expiry',
    'Tenancy expiry',
    'operations',
    'O',
    'STARTER',
    [P.peopleView],
    O,
    [ENT.tenancies],
    'NONE',
    null,
    ['residents'],
    '24.3',
    'Tenancies ending soon or overstaying',
  ],
  [
    'ops.notices_read_rate',
    'Notices read rate',
    'operations',
    'O',
    'STARTER',
    [P.noticesView],
    O,
    [ENT.readReceipts],
    'RANGE',
    'LAST_30_DAYS',
    ['notices'],
    '24.3',
    'Audience, read and acknowledged per notice',
  ],
  [
    'ops.compliance_status',
    'Compliance status',
    'operations',
    'O',
    'STANDARD',
    [P.complianceView],
    O,
    [ENT.complianceCalendar],
    'AS_OF',
    'TODAY',
    ['compliance'],
    '24.3',
    'Compliance items overdue, due soon or done',
  ],
  [
    'ops.amenity_utilisation',
    'Amenity utilisation',
    'operations',
    'O',
    'STANDARD',
    [P.bookingsView],
    O,
    [ENT.bookingRevenue],
    'RANGE',
    'LAST_30_DAYS',
    ['amenities'],
    '24.3',
    'Bookings, hours used and revenue per amenity',
  ],
  [
    'ops.staff_attendance',
    'Staff attendance',
    'operations',
    'O',
    'STANDARD',
    [P.attendanceView],
    O,
    [ENT.attendanceRegister],
    'MONTH',
    null,
    ['staff'],
    '24.3',
    'Scheduled, present and absent days per staff member',
  ],
  [
    'ops.parking_occupancy',
    'Parking occupancy',
    'operations',
    'O',
    'STANDARD',
    [P.slotsView],
    O,
    [ENT.parkingStructure],
    'AS_OF',
    'TODAY',
    ['parking'],
    '24.3',
    'Slots allotted and free per type',
  ],
  [
    'security.visitor_log',
    'Visitor log',
    'security',
    'S',
    'STANDARD',
    [P.visitorsView],
    S,
    [ENT.visitorAnalytics],
    'RANGE',
    'TODAY',
    ['gate'],
    '24.3',
    'Every visitor entry with times and approval',
  ],
  [
    'security.gate_traffic',
    'Gate traffic by day',
    'security',
    'S',
    'STANDARD',
    [P.visitorsView],
    S,
    [ENT.gateDashboard],
    'RANGE',
    'LAST_30_DAYS',
    ['gate'],
    '24.3',
    'Entries by type, deliveries, SOS and incidents per day',
  ],
  [
    'security.incidents',
    'Security incidents',
    'security',
    'S',
    'STANDARD',
    [P.incidentsView],
    S,
    [ENT.incidentReports],
    'RANGE',
    'LAST_30_DAYS',
    ['gate'],
    '24.3',
    'Incidents with severity and status',
  ],
  [
    'advanced.default_risk',
    'Default risk by flat',
    'advanced',
    'A',
    'PREMIUM',
    [P.billingView],
    ENT.defaultRiskScore,
    [],
    'NONE',
    null,
    [],
    '24.5',
    'Advisory payment risk score per flat',
  ],
  [
    'advanced.kpi_anomalies',
    'KPI anomalies',
    'advanced',
    'A',
    'PREMIUM',
    [P.billingView],
    ENT.anomalyFlags,
    [],
    'NONE',
    null,
    [],
    '24.5',
    'KPIs far from their 6-month average',
  ],
  [
    'advanced.committee_pack',
    'Monthly committee pack',
    'advanced',
    'A',
    'PREMIUM',
    [P.accountsView],
    ENT.committeePack,
    [],
    'MONTH',
    null,
    ['finance', 'dues', 'helpdesk', 'gate', 'compliance'],
    '24.5',
    'Multi-section PDF for the committee meeting',
  ],
];

/** Month-grouped reports get 731 days (BR-24-7). */
const MONTH_GROUPED = new Set(['finance.collection_summary', 'finance.income_vs_expense']);
/** Module 13 statutory reports listed as delegated (5.3, 1). */
const DELEGATED = new Set([
  'finance.trial_balance',
  'finance.income_expenditure',
  'finance.balance_sheet',
  'finance.receipts_payments',
  'finance.general_ledger',
  'finance.gst_summary',
  'finance.tds_register',
]);
const LEDGER_TTL = new Set<ReportDomain>(['finance', 'dues']);

export const REPORT_META: readonly ReportMeta[] = ROWS.map(
  ([
    key,
    name,
    group,
    set,
    plan,
    requires,
    setKey,
    sourceFeatures,
    dateMode,
    defaultPreset,
    domains,
    part,
    description,
  ]) => ({
    key,
    name,
    description,
    group,
    set,
    plan,
    requires,
    setKey,
    sourceFeatures,
    dateMode,
    defaultPreset,
    maxRangeDays: MONTH_GROUPED.has(key) ? 731 : 366,
    exportFormats: key === 'advanced.committee_pack' ? (['PDF'] as const) : ALL,
    runnable: key !== 'advanced.committee_pack',
    delegated: DELEGATED.has(key),
    domains,
    ttl: domains.some(d => LEDGER_TTL.has(d)) ? 'ledger' : 'other',
    part,
  }),
);

const META_BY_KEY = new Map(REPORT_META.map(m => [m.key, m]));
export const REPORT_KEY_RE = /^[a-z]+(\.[a-z_]+)+$/;
export const reportMeta = (key: string): ReportMeta | undefined => META_BY_KEY.get(key);
/** Every key the plan, permission and definition checks need (catalogue order). */
export const reportKeys = (): string[] => REPORT_META.map(m => m.key);

const definitions = new Map<string, ReportDefinition>();
/** A part registers the definition of one of its META keys (idempotent: the last registration wins). */
export function registerReport(def: ReportDefinition): void {
  if (!META_BY_KEY.has(def.key)) throw new Error(`registerReport: ${def.key} is not in REPORT_META`);
  definitions.set(def.key, def);
}
export const reportDefinition = (key: string): ReportDefinition | undefined => definitions.get(key);
export const registeredReportKeys = (): string[] => [...definitions.keys()];
/** Test helper: forget a registration (or all). */
export function unregisterReport(key?: string): void {
  if (key) definitions.delete(key);
  else definitions.clear();
}

/** Presets a date mode accepts (BR-24-6); `MONTH`, `FY` and `NONE` take explicit params instead. */
export function presetsFor(mode: DateMode): readonly string[] {
  if (mode === 'RANGE') return RANGE_PRESETS;
  if (mode === 'AS_OF') return ['TODAY', 'LAST_MONTH_END', 'LAST_FY_END'];
  return [];
}

// ------------------------------------------------------------------ KPI registry (5.5)
export interface KpiMeta {
  key: string;
  label: string;
  unit: KpiUnit;
  definition: string;
  /** Permission the viewer needs to see the KPI (8.2); null = `dashboard.today.view` only. */
  permission: string | null;
  /** Plan feature the KPI needs besides `reports.kpi_registry`; null = none. */
  feature: ReportsEntitlement | null;
  drill:
    | { type: 'REPORT'; reportKey: string; params: Record<string, unknown> }
    | { type: 'ROUTE'; route: string }
    | null;
  anomaly: boolean;
  /** BR-24-39 per-building rows (`building:<id>`). */
  perBuilding: boolean;
  /** `platform.*` and `risk.*` are never listed by `GET /dashboards/kpis`. */
  listed: boolean;
  scope: 'SOCIETY' | 'PLATFORM';
}

type KpiRow = [
  key: string,
  label: string,
  unit: KpiUnit,
  permission: string | null,
  feature: ReportsEntitlement | null,
  drill: KpiMeta['drill'],
  anomaly: boolean,
  perBuilding: boolean,
  definition: string,
];
const R = (reportKey: string, params: Record<string, unknown> = {}) => ({
  type: 'REPORT' as const,
  reportKey,
  params,
});
const KPI_ROWS: KpiRow[] = [
  [
    'collection.today_paise',
    'Collected today',
    'PAISE',
    P.billingView,
    null,
    R('finance.payments_register', { preset: 'TODAY' }),
    false,
    false,
    'Effective payments with a society-local payment date of today',
  ],
  [
    'collection.month_billed_paise',
    'Billed this month',
    'PAISE',
    P.billingView,
    null,
    R('finance.collection_summary', { preset: 'THIS_MONTH' }),
    false,
    false,
    'Total of non-cancelled bills of the month',
  ],
  [
    'collection.month_collected_paise',
    'Collected this month',
    'PAISE',
    P.billingView,
    null,
    R('finance.collection_summary', { preset: 'THIS_MONTH' }),
    false,
    false,
    'Paid against the bills of the month',
  ],
  [
    'collection.month_efficiency_bp',
    'Collection efficiency',
    'BASIS_POINTS',
    P.billingView,
    null,
    R('finance.collection_summary', { preset: 'THIS_MONTH' }),
    false,
    false,
    'Collected × 100 / billed for the month (basis points)',
  ],
  [
    'dues.outstanding_paise',
    'Outstanding dues',
    'PAISE',
    P.billingView,
    null,
    R('finance.ageing_by_unit', { asOf: 'TODAY' }),
    true,
    true,
    'Outstanding of all open invoices',
  ],
  [
    'dues.overdue_flats',
    'Flats overdue',
    'COUNT',
    P.billingView,
    null,
    R('finance.ageing_by_unit', { asOf: 'TODAY' }),
    true,
    false,
    'Flats with an overdue invoice',
  ],
  [
    'balance.total_paise',
    'Society balance',
    'PAISE',
    P.accountsView,
    ENT.liveSocietyBalance,
    { type: 'ROUTE', route: '/money?tab=balance' },
    false,
    false,
    'Live society balance of module 13',
  ],
  [
    'balance.in_bank_paise',
    'In bank',
    'PAISE',
    P.accountsView,
    ENT.liveSocietyBalance,
    { type: 'ROUTE', route: '/money?tab=balance' },
    false,
    false,
    'Money in the society bank accounts',
  ],
  [
    'issues.open',
    'Open issues',
    'COUNT',
    P.ticketsView,
    null,
    { type: 'ROUTE', route: '/issues' },
    true,
    true,
    'Open personal and building tickets',
  ],
  [
    'issues.p1_open',
    'Urgent open issues',
    'COUNT',
    P.ticketsView,
    null,
    { type: 'ROUTE', route: '/issues' },
    false,
    false,
    'Open P1 tickets',
  ],
  [
    'issues.breached_open',
    'Open issues past SLA',
    'COUNT',
    P.ticketsView,
    null,
    R('ops.helpdesk_sla'),
    false,
    false,
    'Open tickets past their SLA',
  ],
  [
    'visitors.entries',
    'Visitors today',
    'COUNT',
    P.visitorsView,
    ENT.gateDashboard,
    R('security.gate_traffic', { preset: 'TODAY' }),
    true,
    false,
    'Visitor entries of the day',
  ],
  [
    'staff.present',
    'Staff present',
    'COUNT',
    P.attendanceView,
    ENT.attendanceRegister,
    R('ops.staff_attendance'),
    false,
    false,
    'Society staff present today',
  ],
  [
    'compliance.expiring',
    'Expiring compliance',
    'COUNT',
    P.complianceView,
    ENT.complianceCalendar,
    R('ops.compliance_status', { status: 'DUE_SOON' }),
    false,
    false,
    'Compliance items due within 30 days',
  ],
  [
    'compliance.overdue',
    'Overdue compliance',
    'COUNT',
    P.complianceView,
    ENT.complianceCalendar,
    R('ops.compliance_status', { status: 'OVERDUE' }),
    false,
    false,
    'Compliance items past their due date',
  ],
  ['units.total', 'Flats', 'COUNT', null, null, null, false, false, 'Countable units of the society'],
  [
    'occupancy.vacant_units',
    'Vacant flats',
    'COUNT',
    P.peopleView,
    null,
    R('ops.residents_occupancy'),
    false,
    true,
    'Units with no owner or tenant living in them',
  ],
  [
    'occupancy.rented_units',
    'Rented flats',
    'COUNT',
    P.peopleView,
    null,
    R('ops.residents_occupancy'),
    false,
    false,
    'Units occupied by tenants',
  ],
  [
    'risk.default_score',
    'Default risk score',
    'COUNT',
    P.billingView,
    ENT.defaultRiskScore,
    R('advanced.default_risk'),
    false,
    false,
    'Advisory 0–100 score per flat (dimension unit:<id>)',
  ],
  [
    'platform.active_societies',
    'Active societies',
    'COUNT',
    null,
    null,
    null,
    false,
    false,
    'Societies ACTIVE or PAST_DUE',
  ],
  ['platform.mrr_paise', 'MRR', 'PAISE', null, null, null, false, false, 'Current monthly recurring revenue'],
];

export const KPI_META: readonly KpiMeta[] = KPI_ROWS.map(
  ([key, label, unit, permission, feature, drill, anomaly, perBuilding, definition]) => ({
    key,
    label,
    unit,
    permission,
    feature,
    drill,
    anomaly,
    perBuilding,
    definition,
    listed: !key.startsWith('platform.') && !key.startsWith('risk.'),
    scope: key.startsWith('platform.') ? 'PLATFORM' : 'SOCIETY',
  }),
);
const KPI_BY_KEY = new Map(KPI_META.map(k => [k.key, k]));
export const KPI_KEY_RE = /^[a-z]+\.[a-z0-9_]+$/;
export const kpiMeta = (key: string): KpiMeta | undefined => KPI_BY_KEY.get(key);
export const PLATFORM_KPI_KEYS = ['platform.active_societies', 'platform.mrr_paise'] as const;
