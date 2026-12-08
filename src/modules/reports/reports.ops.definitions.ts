import { COMPLIANCE_CATEGORIES } from '../documents/documents.constants';
import { STAFF_CATEGORIES } from '../staff/staff.constants';
import { readers } from './reports.readers';
import { pctString } from './reports.paging';
import {
  registerReport,
  type ColumnDef,
  type ReadInput,
  type ReadResult,
  type ReportDefinition,
} from './reports.registry';
import {
  asOfOf,
  enumOf,
  hundredths,
  lower,
  num,
  opsLookups,
  pctOf,
  r,
  rangeOf,
  scopeIds,
  sortAndPage,
  sum,
  todayOf,
  type ViewReadResult,
} from './reports.ops.shared';

/**
 * Part 24.3: the eight operations reports of 5.3.1 (`ops.*`). Each `read()` calls the owner readers of 5.4 through `readers()` with the run's
 * deadline, maps the owner rows to the 5.3.1 columns, sorts / pages in memory where the owner reader does not, and returns `totals`.
 * Masking of PHONE / EMAIL columns is done by the runner after the read (README D9); `piiClass` is passed to readers that accept it.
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
const empty = (): ReadResult => ({ rows: [], total: 0, totals: {} });

// ------------------------------------------------------------------ ops.helpdesk_sla
const HELPDESK_VIEWS = ['summary', 'monthly', 'recurring', 'assignees'] as const;
type HelpdeskView = (typeof HELPDESK_VIEWS)[number];

const HELPDESK_SUMMARY_COLUMNS: readonly ColumnDef[] = [
  c('open', 'Open', 'INT'),
  c('p1Open', 'Open P1', 'INT'),
  c('p2Open', 'Open P2', 'INT'),
  c('p3Open', 'Open P3', 'INT', false, false),
  c('p4Open', 'Open P4', 'INT', false, false),
  c('unassigned', 'Unassigned', 'INT'),
  c('breachedOpen', 'Open past SLA', 'INT'),
  c('created', 'Created', 'INT'),
  c('resolved', 'Resolved', 'INT'),
  c('responseMetPct', 'Response SLA met %', 'PCT'),
  c('resolutionMetPct', 'Resolution SLA met %', 'PCT'),
  c('medianFirstResponseMinutes', 'Median first response', 'DURATION'),
  c('medianResolutionMinutes', 'Median resolution', 'DURATION'),
  c('reopenRatePct', 'Reopen rate %', 'PCT'),
  c('csatAvg', 'Average rating', 'TEXT'),
  c('backlogLt1d', 'Backlog < 1 day', 'INT', false, false),
  c('backlog1to3d', 'Backlog 1–3 days', 'INT', false, false),
  c('backlog3to7d', 'Backlog 3–7 days', 'INT', false, false),
  c('backlogGt7d', 'Backlog > 7 days', 'INT', false, false),
];
const HELPDESK_MONTHLY_COLUMNS: readonly ColumnDef[] = [
  c('month', 'Month', 'TEXT', true),
  c('created', 'Created', 'INT', true),
  c('resolved', 'Resolved', 'INT', true),
  c('resolutionMetPct', 'Resolution SLA met %', 'PCT'),
  c('csatAvg', 'Average rating', 'TEXT'),
];
const HELPDESK_RECURRING_COLUMNS: readonly ColumnDef[] = [
  c('categoryId', 'Category', 'INT'),
  c('locationNodeId', 'Location', 'INT'),
  c('unitId', 'Flat', 'INT'),
  c('assetId', 'Asset', 'INT'),
  c('ticketCount', 'Tickets', 'INT', true),
  c('ticketIds', 'Ticket ids', 'TEXT', false, false),
];
const HELPDESK_ASSIGNEE_COLUMNS: readonly ColumnDef[] = [
  c('label', 'Assignee', 'TEXT', true),
  c('assigneeType', 'Type', 'ENUM'),
  c('resolved', 'Resolved', 'INT', true),
  c('medianResolutionMinutes', 'Median resolution', 'DURATION'),
  c('resolutionMetPct', 'Resolution SLA met %', 'PCT'),
  c('csatAvg', 'Average rating', 'TEXT'),
];
const csat = (v: number | null): string | null => (v === null ? null : v.toFixed(1));

/** Months from the month of `from` up to the current month (module 15 `monthly` always ends with the current month), capped at 24. */
function monthsBack(from: string, today: string): number {
  const [fy, fm] = from.split('-').map(Number) as [number, number];
  const [ty, tm] = today.split('-').map(Number) as [number, number];
  return Math.min(24, Math.max(1, (ty - fy) * 12 + (tm - fm) + 1));
}

export const helpdeskSla: ReportDefinition = {
  key: 'ops.helpdesk_sla',
  version: 1,
  columns: HELPDESK_SUMMARY_COLUMNS,
  filters: [
    { name: 'kind', type: 'ENUM', enum: ['PERSONAL', 'BUILDING', 'ALL'], default: 'ALL' },
    { name: 'categoryId', type: 'ID' },
    { name: 'view', type: 'ENUM', enum: HELPDESK_VIEWS, default: 'summary' },
  ],
  // the sort keys of the list views (summary is one row); a key of another view is ignored
  sortWhitelist: ['month', 'created', 'resolved', 'ticketCount', 'label'],
  defaultSort: null,
  rowKey: 'rowKey',
  drill: [{ column: 'categoryId', route: '/issues', params: ['categoryId', 'from', 'to'] }],
  async read(input): Promise<ViewReadResult> {
    const sid = input.societyId;
    const { from, to } = rangeOf(input);
    const view = (enumOf(input.params.view) ?? 'summary') as HelpdeskView;
    const kind = enumOf(input.params.kind) as 'PERSONAL' | 'BUILDING' | undefined;
    const categoryId = num(input.params.categoryId);
    const R = readers().helpdeskReports;
    if (view === 'monthly') {
      const all = await r(input, () => R.monthly(sid, monthsBack(from, todayOf(input))));
      const rows = all
        .filter(m => m.month >= from.slice(0, 7) && m.month <= to.slice(0, 7))
        .map(m => ({
          rowKey: m.month,
          month: m.month,
          created: m.created,
          resolved: m.resolved,
          resolutionMetPct: pctOf(m.resolutionMetPct),
          csatAvg: csat(m.csatAvg),
        }));
      return {
        rows: sortAndPage(rows, ok(input, HELPDESK_MONTHLY_COLUMNS), 'rowKey', HELPDESK_MONTHLY_COLUMNS, {
          sortBy: 'month',
          sortDir: 'ASC',
        }),
        total: rows.length,
        totals: { created: sum(rows, 'created'), resolved: sum(rows, 'resolved') },
        columns: HELPDESK_MONTHLY_COLUMNS,
      };
    }
    if (view === 'recurring') {
      const all = await r(input, () => R.recurring(sid, from, to));
      const rows = all
        .filter(g => !categoryId || g.categoryId === categoryId)
        .map(g => ({
          rowKey: `${g.assetId ? `a${g.assetId}` : g.locationNodeId ? `l${g.locationNodeId}` : `u${g.unitId}`}:${g.categoryId}`,
          categoryId: g.categoryId,
          locationNodeId: g.locationNodeId,
          unitId: g.unitId,
          assetId: g.assetId,
          ticketCount: g.count,
          ticketIds: g.ticketIds.join(','),
        }));
      return {
        rows: sortAndPage(rows, ok(input, HELPDESK_RECURRING_COLUMNS), 'rowKey', HELPDESK_RECURRING_COLUMNS, {
          sortBy: 'ticketCount',
          sortDir: 'DESC',
        }),
        total: rows.length,
        totals: { groups: rows.length, tickets: sum(rows, 'ticketCount') },
        columns: HELPDESK_RECURRING_COLUMNS,
      };
    }
    if (view === 'assignees') {
      const all = await r(input, () => R.assigneeProductivity(sid, from, to));
      const rows = all.map(a => ({
        rowKey: `${a.assigneeType}:${a.assigneeUserId ?? ''}:${a.staffId ?? ''}:${a.vendorId ?? ''}:${a.label}`,
        label: a.label,
        assigneeType: a.assigneeType,
        resolved: a.resolved,
        medianResolutionMinutes: a.medianResolutionMinutes,
        resolutionMetPct: pctOf(a.resolutionMetPct),
        csatAvg: csat(a.csatAvg),
      }));
      return {
        rows: sortAndPage(rows, ok(input, HELPDESK_ASSIGNEE_COLUMNS), 'rowKey', HELPDESK_ASSIGNEE_COLUMNS, {
          sortBy: 'resolved',
          sortDir: 'DESC',
        }),
        total: rows.length,
        totals: { resolved: sum(rows, 'resolved') },
        columns: HELPDESK_ASSIGNEE_COLUMNS,
      };
    }
    const s = await r(input, () => R.summary(sid, from, to, { kind, categoryId }));
    const row = {
      rowKey: 'summary',
      open: s.open,
      p1Open: s.openByPriority.P1,
      p2Open: s.openByPriority.P2,
      p3Open: s.openByPriority.P3,
      p4Open: s.openByPriority.P4,
      unassigned: s.unassigned,
      breachedOpen: s.breachedOpen,
      created: s.created,
      resolved: s.resolved,
      responseMetPct: pctOf(s.responseMetPct),
      resolutionMetPct: pctOf(s.resolutionMetPct),
      medianFirstResponseMinutes: s.medianFirstResponseMinutes,
      medianResolutionMinutes: s.medianResolutionMinutes,
      reopenRatePct: pctOf(s.reopenRatePct),
      csatAvg: csat(s.csatAvg),
      backlogLt1d: s.backlogAge.lt1d,
      backlog1to3d: s.backlogAge.d1to3,
      backlog3to7d: s.backlogAge.d3to7,
      backlogGt7d: s.backlogAge.gt7d,
    };
    return {
      rows: input.page === 1 ? [row] : [],
      total: 1,
      totals: { csatCount: s.csatCount },
      extras: {
        topCategories: s.topCategories.map(t => ({
          categoryId: t.categoryId,
          name: t.name,
          count: t.count,
          drill: { route: `/issues?categoryId=${t.categoryId}&from=${from}&to=${to}` },
        })),
      },
      columns: HELPDESK_SUMMARY_COLUMNS,
    };
  },
};
/** Keeps the requested sort only when it is a column of the view (the whitelist is the union of the views). */
function ok(input: ReadInput, columns: readonly ColumnDef[]): ReadInput {
  return input.sortBy && !columns.some(x => x.key === input.sortBy) ? { ...input, sortBy: null } : input;
}

// ------------------------------------------------------------------ ops.residents_occupancy
const OCCUPANCY_COLUMNS: readonly ColumnDef[] = [
  c('buildingName', 'Building', 'TEXT', true),
  c('units', 'Flats', 'INT'),
  c('ownerOccupied', 'Owner-occupied', 'INT'),
  c('rented', 'Rented', 'INT'),
  c('vacant', 'Vacant', 'INT', true),
  c('occupancyPct', 'Occupancy %', 'PCT'),
];
/** Module 08 countable unit types (BR-08-20); `units.count` counts the same set. */
const COUNTABLE = ['FLAT', 'SHOP', 'OFFICE'] as const;

export const residentsOccupancy: ReportDefinition = {
  key: 'ops.residents_occupancy',
  version: 1,
  columns: OCCUPANCY_COLUMNS,
  filters: [{ name: 'buildingId', type: 'ID' }],
  sortWhitelist: ['buildingName', 'vacant'],
  defaultSort: { sortBy: 'buildingName', sortDir: 'ASC' },
  rowKey: 'buildingId',
  // module 09 `occupancyOf` answers for today only
  presets: ['TODAY'],
  drill: [],
  async read(input) {
    const sid = input.societyId;
    const scope = scopeIds(input);
    if (scope && !scope.length) return empty();
    const list = await r(input, () =>
      readers().units.listActive(sid, {
        unitTypes: [...COUNTABLE],
        ...(scope?.length === 1 ? { buildingId: scope[0] } : {}),
      }),
    );
    const visible = scope ? list.filter(u => scope.includes(u.buildingId)) : list;
    const occ = await r(input, () =>
      readers().residents.occupancyOf(
        sid,
        visible.map(u => u.id),
      ),
    );
    const names = await opsLookups().buildingNames(sid);
    const by = new Map<
      number,
      {
        buildingId: number;
        buildingName: string;
        units: number;
        ownerOccupied: number;
        rented: number;
        vacant: number;
      }
    >();
    for (const u of visible) {
      const b = by.get(u.buildingId) ?? {
        buildingId: u.buildingId,
        buildingName: names.get(u.buildingId) ?? u.buildingCode,
        units: 0,
        ownerOccupied: 0,
        rented: 0,
        vacant: 0,
      };
      b.units++;
      const o = occ.get(u.id) ?? 'VACANT';
      if (o === 'OWNER_OCCUPIED') b.ownerOccupied++;
      else if (o === 'RENTED') b.rented++;
      else b.vacant++;
      by.set(u.buildingId, b);
    }
    const rows = [...by.values()].map(b => ({
      ...b,
      occupancyPct: pctString(b.ownerOccupied + b.rented, b.units),
    }));
    const t = {
      units: sum(rows, 'units'),
      ownerOccupied: sum(rows, 'ownerOccupied'),
      rented: sum(rows, 'rented'),
      vacant: sum(rows, 'vacant'),
    };
    return {
      rows: sortAndPage(rows, input, 'buildingId', OCCUPANCY_COLUMNS, residentsOccupancy.defaultSort),
      total: rows.length,
      totals: { ...t, occupancyPct: pctString(t.ownerOccupied + t.rented, t.units) },
    };
  },
};

// ------------------------------------------------------------------ ops.tenancy_expiry
const TENANCY_COLUMNS: readonly ColumnDef[] = [
  c('unitLabel', 'Flat', 'TEXT', true),
  c('tenantName', 'Tenant', 'TEXT'),
  c('tenantMobile', 'Tenant mobile', 'PHONE'),
  c('ownerName', 'Owner', 'TEXT'),
  c('agreementEndDate', 'Agreement ends', 'DATE', true),
  c('daysLeft', 'Days left', 'INT'),
  c('policeVerification', 'Police verification', 'ENUM'),
];
const TENANCY_SORT: Record<string, 'agreementEnd' | 'unitLabel'> = {
  agreementEndDate: 'agreementEnd',
  unitLabel: 'unitLabel',
};

export const tenancyExpiry: ReportDefinition = {
  key: 'ops.tenancy_expiry',
  version: 1,
  columns: TENANCY_COLUMNS,
  filters: [
    { name: 'withinDays', type: 'INT', min: 1, max: 365, default: 60 },
    { name: 'buildingId', type: 'ID' },
  ],
  sortWhitelist: ['agreementEndDate', 'unitLabel'],
  defaultSort: { sortBy: 'agreementEndDate', sortDir: 'ASC' },
  rowKey: 'tenancyId',
  drill: [{ column: 'unitLabel', route: '/people/tenancies', params: ['tenancyId'] }],
  async read(input) {
    const scope = scopeIds(input);
    if (scope && !scope.length) return empty();
    const sortBy = TENANCY_SORT[input.sortBy ?? 'agreementEndDate'] ?? 'agreementEnd';
    const res = await r(input, () =>
      readers().residentsReports.tenancyExpiry(
        input.societyId,
        { piiClass: input.piiClass, expiringWithinDays: num(input.params.withinDays) ?? 60 },
        {
          deadlineMs: input.deadlineMs,
          page: input.page,
          limit: input.limit,
          sortBy,
          sortDir: input.sortBy ? lower(input.sortDir) : 'asc',
          ...(scope ? { buildingIds: scope } : {}),
        },
      ),
    );
    return {
      rows: res.rows.map(x => ({
        tenancyId: x.tenancyId,
        unitId: x.unitId,
        unitLabel: x.unitLabel,
        tenantName: x.tenantName,
        tenantMobile: x.tenantMobile,
        ownerName: x.landlordName,
        agreementEndDate: x.agreementEnd,
        daysLeft: x.daysToExpiry,
        policeVerification: x.policeVerificationStatus,
      })),
      total: res.total,
      totals: { tenancies: res.total, ...(res.totals ?? {}) },
    };
  },
};

// ------------------------------------------------------------------ ops.notices_read_rate
const NOTICE_COLUMNS: readonly ColumnDef[] = [
  c('title', 'Notice', 'TEXT'),
  c('publishedAt', 'Published', 'DATETIME', true),
  c('audienceSize', 'Audience', 'INT'),
  c('readPct', 'Read %', 'PCT', true),
  c('ackPct', 'Acknowledged %', 'PCT'),
];

export const noticesReadRate: ReportDefinition = {
  key: 'ops.notices_read_rate',
  version: 1,
  columns: NOTICE_COLUMNS,
  filters: [],
  sortWhitelist: ['publishedAt', 'readPct'],
  defaultSort: { sortBy: 'publishedAt', sortDir: 'DESC' },
  rowKey: 'noticeId',
  drill: [{ column: 'title', route: '/notices', params: ['noticeId'] }],
  async read(input) {
    const sid = input.societyId;
    const { from, to } = rangeOf(input);
    const sortBy = input.sortBy === 'readPct' ? 'readPct' : 'publishedAt';
    const [res, summary] = await Promise.all([
      r(input, () =>
        readers().noticeReports.reachByNotice(sid, from, to, {
          deadlineMs: input.deadlineMs,
          sortBy,
          sortOrder: input.sortBy ? lower(input.sortDir) : 'desc',
          page: input.page,
          limit: input.limit,
        }),
      ),
      r(input, () => readers().reach.forNotices(sid, from, to)),
    ]);
    return {
      // BR-24-4: no audience → null, not "0.0"
      rows: res.rows.map(x => ({
        ...x,
        readPct: x.audienceSize ? x.readPct : null,
        ackPct: x.audienceSize ? x.ackPct : null,
      })),
      total: res.total,
      totals: { notices: summary.notices, avgReadPct: summary.avgReadPct, avgAckPct: summary.avgAckPct },
    };
  },
};

// ------------------------------------------------------------------ ops.compliance_status
const COMPLIANCE_COLUMNS: readonly ColumnDef[] = [
  c('name', 'Item', 'TEXT', true),
  c('category', 'Category', 'ENUM'),
  c('dueDate', 'Due date', 'DATE', true),
  c('status', 'Status', 'ENUM'),
  c('daysLeft', 'Days left', 'INT', true),
  c('ownerName', 'Owner', 'TEXT'),
];
const DUE_SOON_DAYS = 30;
const OPEN = new Set(['UPCOMING', 'DUE', 'OVERDUE']);

export const complianceStatus: ReportDefinition = {
  key: 'ops.compliance_status',
  version: 1,
  columns: COMPLIANCE_COLUMNS,
  filters: [
    { name: 'status', type: 'ENUM', enum: ['OVERDUE', 'DUE_SOON', 'OK', 'ALL'], default: 'ALL' },
    { name: 'category', type: 'ENUM', enum: COMPLIANCE_CATEGORIES },
  ],
  sortWhitelist: ['dueDate', 'daysLeft', 'name'],
  defaultSort: { sortBy: 'dueDate', sortDir: 'ASC' },
  rowKey: 'occurrenceId',
  drill: [{ column: 'name', route: '/documents/compliance', params: ['itemId'] }],
  async read(input) {
    const sid = input.societyId;
    const asOf = asOfOf(input);
    const category = enumOf(input.params.category);
    const res = await r(input, () =>
      readers().complianceReports.status(sid, asOf, category ? { category } : {}, {
        page: 1,
        limit: 0,
        deadlineMs: input.deadlineMs,
      }),
    );
    const src = res.rows as {
      occurrenceId: number;
      itemId: number;
      itemTitle: string;
      category: string;
      dueDate: string;
      status: string;
      daysLeft: number;
      ownerUserId: number | null;
    }[];
    // 5.3.1: OVERDUE = open and past due; DUE_SOON = open and due within 30 days; OK = everything else (done, not applicable, later)
    const statusOf = (o: (typeof src)[number]): 'OVERDUE' | 'DUE_SOON' | 'OK' =>
      !OPEN.has(o.status)
        ? 'OK'
        : o.daysLeft < 0
          ? 'OVERDUE'
          : o.daysLeft <= DUE_SOON_DAYS
            ? 'DUE_SOON'
            : 'OK';
    const all = src.map(o => ({ o, status: statusOf(o) }));
    const want = enumOf(input.params.status);
    const kept = want ? all.filter(x => x.status === want) : all;
    const names = await opsLookups().userNames(
      kept.map(x => x.o.ownerUserId).filter((x): x is number => !!x),
    );
    const rows = kept.map(({ o, status }) => ({
      occurrenceId: Number(o.occurrenceId),
      itemId: Number(o.itemId),
      name: o.itemTitle,
      category: o.category,
      dueDate: o.dueDate,
      status,
      sourceStatus: o.status,
      daysLeft: Number(o.daysLeft),
      ownerName: o.ownerUserId ? (names.get(o.ownerUserId) ?? null) : null,
    }));
    // the totals follow the Status filter (LOW #21): a DUE_SOON view counts only its own rows
    const count = (s: string) => kept.filter(x => x.status === s).length;
    return {
      rows: sortAndPage(rows, input, 'occurrenceId', COMPLIANCE_COLUMNS, complianceStatus.defaultSort),
      total: rows.length,
      totals: { items: rows.length, overdue: count('OVERDUE'), dueSoon: count('DUE_SOON'), ok: count('OK') },
    };
  },
};

// ------------------------------------------------------------------ ops.amenity_utilisation
const AMENITY_COLUMNS: readonly ColumnDef[] = [
  c('amenityName', 'Amenity', 'TEXT', true),
  c('bookingsConfirmed', 'Confirmed', 'INT'),
  c('bookingsCancelled', 'Cancelled', 'INT'),
  c('noShows', 'No-shows', 'INT'),
  c('bookedHours', 'Booked (hours)', 'TEXT'),
  c('availableHours', 'Available (hours)', 'TEXT'),
  c('utilisationPct', 'Utilisation %', 'PCT', true),
  c('revenuePaise', 'Revenue', 'MONEY'),
];
/** Bookings that hold their slot (module 18): CONFIRMED and the used states. */
const CONFIRMED_STATES = ['CONFIRMED', 'CHECKED_IN', 'COMPLETED'] as const;

export const amenityUtilisation: ReportDefinition = {
  key: 'ops.amenity_utilisation',
  version: 1,
  columns: AMENITY_COLUMNS,
  filters: [{ name: 'amenityId', type: 'ID' }],
  sortWhitelist: ['utilisationPct', 'amenityName'],
  defaultSort: { sortBy: 'utilisationPct', sortDir: 'DESC' },
  rowKey: 'amenityId',
  drill: [{ column: 'amenityName', route: '/amenities', params: ['amenityId'] }],
  async read(input) {
    const sid = input.societyId;
    const { from, to } = rangeOf(input);
    const amenityId = num(input.params.amenityId);
    const [u, counts] = await Promise.all([
      r(input, () =>
        readers().amenityReports.utilisation(
          sid,
          { from, to, groupBy: 'AMENITY', ...(amenityId ? { amenityId } : {}) },
          { deadlineMs: input.deadlineMs },
        ),
      ),
      r(input, () => readers().bookings.countByStatusPerAmenity(sid, from, to)),
    ]);
    const rows = u.rows.map(x => {
      const st = counts[x.amenityId];
      return {
        amenityId: x.amenityId,
        amenityName: x.amenityName,
        bookingsConfirmed: st ? CONFIRMED_STATES.reduce((s, k) => s + st[k], 0) : 0,
        bookingsCancelled: st ? st.CANCELLED : 0,
        noShows: st ? st.NO_SHOW : x.noShows,
        bookedHours: x.bookedHours,
        availableHours: x.availableHours,
        utilisationPct: pctString(hundredths(x.bookedHours), hundredths(x.availableHours)),
        revenuePaise: x.revenuePaise,
      };
    });
    const booked = rows.reduce((s, x) => s + hundredths(x.bookedHours), 0);
    const avail = rows.reduce((s, x) => s + hundredths(x.availableHours), 0);
    return {
      rows: sortAndPage(rows, input, 'amenityId', AMENITY_COLUMNS, amenityUtilisation.defaultSort),
      total: rows.length,
      totals: {
        bookingsConfirmed: sum(rows, 'bookingsConfirmed'),
        bookingsCancelled: sum(rows, 'bookingsCancelled'),
        noShows: sum(rows, 'noShows'),
        bookedHours: u.totals?.bookedHours ?? null,
        availableHours: u.totals?.availableHours ?? null,
        utilisationPct: pctString(booked, avail),
        revenuePaise: sum(rows, 'revenuePaise'),
      },
    };
  },
};

// ------------------------------------------------------------------ ops.staff_attendance
const STAFF_COLUMNS: readonly ColumnDef[] = [
  c('staffName', 'Staff member', 'TEXT', true),
  c('category', 'Category', 'ENUM'),
  c('scheduledDays', 'Scheduled', 'INT'),
  c('presentDays', 'Present', 'INT'),
  c('absentDays', 'Absent', 'INT', true),
  c('lateCount', 'Late', 'INT'),
  c('overtimeMinutes', 'Overtime', 'DURATION'),
];
const STAFF_SORT: Record<string, 'name' | 'absentShifts'> = { staffName: 'name', absentDays: 'absentShifts' };
const STAFF_SCAN_LIMIT = 1000;

export const staffAttendance: ReportDefinition = {
  key: 'ops.staff_attendance',
  version: 1,
  columns: STAFF_COLUMNS,
  filters: [
    { name: 'month', type: 'MONTH' },
    { name: 'staffId', type: 'ID' },
    { name: 'category', type: 'ENUM', enum: STAFF_CATEGORIES },
  ],
  sortWhitelist: ['staffName', 'absentDays'],
  defaultSort: { sortBy: 'staffName', sortDir: 'ASC' },
  rowKey: 'staffId',
  drill: [{ column: 'staffName', route: '/staff', params: ['staffId'] }],
  async read(input) {
    const sid = input.societyId;
    const today = todayOf(input);
    const month =
      typeof input.params.month === 'string' && /^\d{4}-\d{2}$/.test(input.params.month)
        ? input.params.month
        : (input.dates.from?.slice(0, 7) ?? today.slice(0, 7));
    const category = enumOf(input.params.category) as (typeof STAFF_CATEGORIES)[number] | undefined;
    const staffId = num(input.params.staffId);
    const sortBy = STAFF_SORT[input.sortBy ?? 'staffName'] ?? 'name';
    const sortDir = input.sortBy ? lower(input.sortDir) : 'asc';
    // module 20 has no staff filter: one scan of the month, filtered here; otherwise the owner pages
    const [reg, todayStats] = await Promise.all([
      r(input, () =>
        readers().staffReports.attendanceRegister(
          sid,
          { month, ...(category ? { category } : {}) },
          {
            page: staffId ? 1 : input.page,
            limit: staffId ? STAFF_SCAN_LIMIT : input.limit,
            sortBy,
            sortDir,
            deadlineMs: input.deadlineMs,
            ...(input.buildingIds ? { buildingIds: input.buildingIds } : {}),
          },
        ),
      ),
      r(input, () => readers().staffStats.today(sid, today)),
    ]);
    const mapped = reg.rows
      .filter(x => !staffId || x.staffId === staffId)
      .map(x => ({
        staffId: x.staffId,
        staffName: x.name,
        category: x.category,
        scheduledDays: x.scheduledShifts,
        presentDays: x.presentShifts,
        absentDays: x.absentShifts,
        lateCount: x.lateShifts,
        overtimeMinutes: x.extraMinutes,
      }));
    const rows = staffId ? mapped.slice((input.page - 1) * input.limit, input.page * input.limit) : mapped;
    const totals = staffId
      ? {
          scheduledDays: sum(mapped, 'scheduledDays'),
          presentDays: sum(mapped, 'presentDays'),
          absentDays: sum(mapped, 'absentDays'),
        }
      : {
          scheduledDays: reg.totals?.scheduledShifts ?? sum(mapped, 'scheduledDays'),
          presentDays: reg.totals?.presentShifts ?? sum(mapped, 'presentDays'),
          absentDays: reg.totals?.absentShifts ?? sum(mapped, 'absentDays'),
        };
    return {
      rows,
      total: staffId ? mapped.length : reg.total,
      totals: { staff: staffId ? mapped.length : reg.total, ...totals },
      extras: { month, today: { date: today, ...todayStats } },
    };
  },
};

// ------------------------------------------------------------------ ops.parking_occupancy
const PARKING_COLUMNS: readonly ColumnDef[] = [
  c('slotType', 'Slot type', 'ENUM', true),
  c('slotsTotal', 'Slots', 'INT'),
  c('allotted', 'Allotted', 'INT'),
  c('free', 'Free', 'INT'),
  c('outOfService', 'Out of service', 'INT', false, false),
  c('guestSlots', 'Guest slots', 'INT'),
  c('guestInUse', 'Guest in use', 'INT'),
  c('occupancyPct', 'Occupancy %', 'PCT'),
];

export const parkingOccupancy: ReportDefinition = {
  key: 'ops.parking_occupancy',
  version: 1,
  columns: PARKING_COLUMNS,
  filters: [],
  sortWhitelist: ['slotType'],
  defaultSort: { sortBy: 'slotType', sortDir: 'ASC' },
  rowKey: 'slotType',
  drill: [{ column: 'slotType', route: '/parking', params: ['slotType'] }],
  async read(input) {
    const p = await r(input, () =>
      readers().parkingReports.occupancy(input.societyId, asOfOf(input), { deadlineMs: input.deadlineMs }),
    );
    // module 19 counts resident / differently-abled slots per vehicle class and guest slots apart: one row per class plus GUEST
    const rows: Record<string, unknown>[] = Object.entries(p.byClass).map(([slotType, k]) => ({
      slotType,
      slotsTotal: k.total,
      allotted: k.allotted,
      free: k.free,
      outOfService: k.outOfService,
      guestSlots: 0,
      guestInUse: 0,
      occupancyPct: pctString(k.allotted, k.total),
    }));
    rows.push({
      slotType: 'GUEST',
      slotsTotal: p.guest.total,
      allotted: 0,
      free: Math.max(0, p.guest.total - p.guest.occupied),
      outOfService: 0,
      guestSlots: p.guest.total,
      guestInUse: p.guest.occupied,
      occupancyPct: null,
    });
    const t = {
      slotsTotal: sum(rows, 'slotsTotal'),
      allotted: sum(rows, 'allotted'),
      free: sum(rows, 'free'),
      outOfService: sum(rows, 'outOfService'),
      guestSlots: p.guest.total,
      guestInUse: p.guest.occupied,
    };
    return {
      rows: sortAndPage(rows, input, 'slotType', PARKING_COLUMNS, parkingOccupancy.defaultSort),
      total: rows.length,
      // 5.3.1: allotted × 100 / (slotsTotal − guestSlots)
      totals: { ...t, occupancyPct: pctString(t.allotted, t.slotsTotal - t.guestSlots) },
    };
  },
};

export const OPS_DEFINITIONS: readonly ReportDefinition[] = [
  helpdeskSla,
  residentsOccupancy,
  tenancyExpiry,
  noticesReadRate,
  complianceStatus,
  amenityUtilisation,
  staffAttendance,
  parkingOccupancy,
];
export function registerOpsReports(): void {
  for (const d of OPS_DEFINITIONS) registerReport(d);
}
registerOpsReports();
