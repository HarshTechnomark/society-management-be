import {
  ENTRY_STATUSES,
  INCIDENT_CATEGORIES,
  INCIDENT_STATUSES,
  SEVERITIES,
  VISITOR_TYPES,
} from '../gate/gate.constants';
import { readers } from './reports.readers';
import { registerReport, type ColumnDef, type ReadInput, type ReportDefinition } from './reports.registry';
import { enumOf, lower, num, pctOf, r, rangeOf, scopeIds, sortAndPage, str, sum } from './reports.ops.shared';

/**
 * Part 24.3: the three security reports of 5.3.1 (`security.*`), read from module 17 (`gateReports.visitorLog`, `gateStats.daily`,
 * `gateReports.incidents`). PHONE columns are masked again by the runner (README D9).
 */

const c = (
  key: string,
  label: string,
  type: ColumnDef['type'],
  sortable = false,
  defaultVisible = true,
): ColumnDef => ({
  key,
  label,
  type,
  sortable,
  defaultVisible,
});

// ------------------------------------------------------------------ security.visitor_log
const VISITOR_COLUMNS: readonly ColumnDef[] = [
  c('entryNo', 'Entry', 'INT'),
  c('visitorName', 'Visitor', 'TEXT', true),
  c('visitorMobile', 'Mobile', 'PHONE'),
  c('visitorType', 'Type', 'ENUM'),
  c('unitLabel', 'Flat', 'TEXT', true),
  c('purpose', 'Purpose', 'TEXT', false, false),
  c('vehicleNumber', 'Vehicle', 'TEXT'),
  c('status', 'Status', 'ENUM'),
  c('inAt', 'In', 'DATETIME', true),
  c('outAt', 'Out', 'DATETIME'),
  c('durationMinutes', 'Duration', 'DURATION'),
  c('approvedBy', 'Approved by', 'TEXT'),
];
const VISITOR_SORT: Record<string, string> = {
  inAt: 'date',
  visitorName: 'visitorName',
  unitLabel: 'unitLabel',
};
/** `q` (name or vehicle) is not a module 17 filter: the range is scanned in pages of this size and matched here. */
const SCAN_PAGE = 1000;
const SCAN_MAX_PAGES = 50;

type LogRow = Awaited<ReturnType<ReturnType<typeof readers>['gateReports']['visitorLog']>>['rows'][number];
const minutesBetween = (a: string | null, b: string | null): number | null =>
  a && b ? Math.max(0, Math.round((Date.parse(b) - Date.parse(a)) / 60_000)) : null;
const toRow = (x: LogRow) => ({
  entryNo: x.entryId,
  visitorName: x.visitorName,
  visitorMobile: x.mobile,
  visitorType: x.visitorType,
  unitLabel: x.unitLabel,
  // module 17's log has no purpose field
  purpose: null,
  vehicleNumber: x.vehicleNumber,
  status: x.status,
  inAt: x.checkedInAt,
  outAt: x.checkedOutAt,
  durationMinutes: minutesBetween(x.checkedInAt, x.checkedOutAt),
  approvedBy: x.approvedVia,
  date: x.date,
  gate: x.gate,
});

export const visitorLog: ReportDefinition = {
  key: 'security.visitor_log',
  version: 1,
  columns: VISITOR_COLUMNS,
  filters: [
    { name: 'visitorType', type: 'ENUM', enum: VISITOR_TYPES },
    { name: 'unitId', type: 'ID' },
    { name: 'status', type: 'ENUM', enum: ENTRY_STATUSES },
    { name: 'q', type: 'TEXT', min: 2, max: 40, label: 'Search' },
  ],
  sortWhitelist: ['inAt', 'visitorName', 'unitLabel'],
  defaultSort: { sortBy: 'inAt', sortDir: 'DESC' },
  rowKey: 'entryNo',
  drill: [],
  async read(input) {
    const sid = input.societyId;
    const { from, to } = rangeOf(input);
    const scope = scopeIds(input);
    const status = enumOf(input.params.status);
    const base = {
      from,
      to,
      sortBy: VISITOR_SORT[input.sortBy ?? 'inAt'] ?? 'date',
      sortDir: input.sortBy ? lower(input.sortDir) : ('desc' as const),
      piiClass: input.piiClass,
      ...(scope ? { buildingIds: scope } : {}),
      ...(enumOf(input.params.visitorType) ? { visitorType: enumOf(input.params.visitorType) } : {}),
      ...(status ? { status } : {}),
      ...(num(input.params.unitId) ? { unitId: num(input.params.unitId) } : {}),
    };
    const call = (page: number, limit: number, extra: Record<string, unknown> = {}) =>
      r(input, () =>
        readers().gateReports.visitorLog(
          sid,
          { ...base, ...extra, page, limit },
          { deadlineMs: input.deadlineMs },
        ),
      );
    const q = str(input.params.q)?.trim().toLowerCase();
    if (q && q.length >= 2) {
      const matched: LogRow[] = [];
      for (let page = 1; page <= SCAN_MAX_PAGES; page++) {
        const res = await call(page, SCAN_PAGE);
        for (const x of res.rows)
          if (
            x.visitorName.toLowerCase().includes(q) ||
            (x.vehicleNumber ?? '').toLowerCase().includes(q.replace(/\s+/g, ''))
          )
            matched.push(x);
        if (page * SCAN_PAGE >= res.total) break;
      }
      return {
        rows: matched.slice((input.page - 1) * input.limit, input.page * input.limit).map(toRow),
        total: matched.length,
        totals: { entries: matched.length, denied: matched.filter(x => x.status === 'DENIED').length },
      };
    }
    const [res, denied] = await Promise.all([
      call(input.page, input.limit),
      status ? Promise.resolve(null) : call(1, 1, { status: 'DENIED' }),
    ]);
    return {
      rows: res.rows.map(toRow),
      total: res.total,
      // denied entries are listed and counted apart (5.3.1)
      totals: {
        entries: res.total,
        denied: denied ? denied.total : status === 'DENIED' ? res.total : 0,
        byType: res.totals?.byType ?? {},
      },
    };
  },
};

// ------------------------------------------------------------------ security.gate_traffic
const TRAFFIC_COLUMNS: readonly ColumnDef[] = [
  c('date', 'Date', 'DATE', true),
  c('entries', 'Entries', 'INT'),
  c('guest', 'Guests', 'INT'),
  c('delivery', 'Delivery', 'INT'),
  c('cab', 'Cab', 'INT'),
  c('service', 'Service', 'INT'),
  c('other', 'Other', 'INT'),
  c('deliveries', 'Parcels received', 'INT'),
  c('sos', 'SOS', 'INT'),
  c('incidents', 'Incidents', 'INT'),
  c('patrolScanPct', 'Patrol scans %', 'PCT'),
];

export const gateTraffic: ReportDefinition = {
  key: 'security.gate_traffic',
  version: 1,
  columns: TRAFFIC_COLUMNS,
  filters: [],
  sortWhitelist: ['date'],
  defaultSort: { sortBy: 'date', sortDir: 'ASC' },
  rowKey: 'date',
  drill: [{ column: 'date', reportKey: 'security.visitor_log', params: ['from', 'to'] }],
  async read(input) {
    const { from, to } = rangeOf(input);
    const days = await r(input, () => readers().gateStats.daily(input.societyId, from, to));
    // module 17 splits entries by visitor type (GUEST, DELIVERY, CAB, SERVICE, OTHER)
    const rows = days.map(d => ({
      date: d.date,
      entries: d.entries,
      guest: d.byType.GUEST ?? 0,
      delivery: d.byType.DELIVERY ?? 0,
      cab: d.byType.CAB ?? 0,
      service: d.byType.SERVICE ?? 0,
      other: d.byType.OTHER ?? 0,
      deliveries: d.deliveries,
      sos: d.sos,
      incidents: d.incidents,
      patrolScanPct: pctOf(d.patrolScanPct),
    }));
    const keys = [
      'entries',
      'guest',
      'delivery',
      'cab',
      'service',
      'other',
      'deliveries',
      'sos',
      'incidents',
    ];
    return {
      rows: sortAndPage(rows, input, 'date', TRAFFIC_COLUMNS, gateTraffic.defaultSort),
      total: rows.length,
      totals: Object.fromEntries(keys.map(k => [k, sum(rows, k)])),
    };
  },
  rowDrill: row => ({
    reportKey: 'security.visitor_log',
    params: { preset: 'CUSTOM', from: row.date, to: row.date },
  }),
};

// ------------------------------------------------------------------ security.incidents
const INCIDENT_COLUMNS: readonly ColumnDef[] = [
  c('incidentNo', 'Incident', 'INT'),
  c('title', 'Title', 'TEXT'),
  c('reportedAt', 'Reported', 'DATETIME', true),
  c('category', 'Category', 'ENUM'),
  c('severity', 'Severity', 'ENUM', true),
  c('status', 'Status', 'ENUM', true),
  c('location', 'Location', 'TEXT'),
  c('closedAt', 'Closed', 'DATETIME'),
];
const INCIDENT_SORT: Record<string, string> = {
  reportedAt: 'occurredAt',
  severity: 'severity',
  status: 'status',
};

export const incidents: ReportDefinition = {
  key: 'security.incidents',
  version: 1,
  columns: INCIDENT_COLUMNS,
  filters: [
    { name: 'severity', type: 'ENUM', enum: SEVERITIES },
    { name: 'status', type: 'ENUM', enum: INCIDENT_STATUSES },
    { name: 'category', type: 'ENUM', enum: INCIDENT_CATEGORIES },
  ],
  sortWhitelist: ['reportedAt', 'severity', 'status'],
  defaultSort: { sortBy: 'reportedAt', sortDir: 'DESC' },
  rowKey: 'incidentNo',
  drill: [{ column: 'incidentNo', route: '/security/incidents', params: ['incidentNo'] }],
  async read(input: ReadInput) {
    const { from, to } = rangeOf(input);
    const scope = scopeIds(input);
    const res = await r(input, () =>
      readers().gateReports.incidents(
        input.societyId,
        {
          page: input.page,
          limit: input.limit,
          sortBy: INCIDENT_SORT[input.sortBy ?? 'reportedAt'] ?? 'occurredAt',
          sortDir: input.sortBy ? lower(input.sortDir) : 'desc',
          from,
          to,
          piiClass: input.piiClass,
          ...(scope ? { buildingIds: scope } : {}),
          ...(enumOf(input.params.severity) ? { severity: enumOf(input.params.severity) } : {}),
          ...(enumOf(input.params.status) ? { status: enumOf(input.params.status) } : {}),
          ...(enumOf(input.params.category) ? { category: enumOf(input.params.category) } : {}),
        },
        { deadlineMs: input.deadlineMs },
      ),
    );
    return {
      rows: res.rows.map(x => ({
        incidentNo: x.incidentId,
        title: x.title,
        reportedAt: x.occurredAt,
        category: x.category,
        severity: x.severity,
        status: x.status,
        location: x.location,
        closedAt: x.closedAt,
      })),
      total: res.total,
      totals: { incidents: res.total, bySeverity: res.totals?.bySeverity ?? {} },
    };
  },
};

export const SECURITY_DEFINITIONS: readonly ReportDefinition[] = [visitorLog, gateTraffic, incidents];
export function registerSecurityReports(): void {
  for (const d of SECURITY_DEFINITIONS) registerReport(d);
}
registerSecurityReports();
