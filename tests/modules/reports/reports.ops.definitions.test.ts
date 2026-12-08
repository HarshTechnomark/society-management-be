import { afterEach, describe, expect, it, vi } from 'vitest';
import { setNow } from '../../../src/lib/clock';
import { ReadTimeoutError as GateTimeout } from '../../../src/modules/gate/gate.public';
import { resetReaders, setReaders } from '../../../src/modules/reports/reports.readers';
import {
  REPORT_META,
  reportDefinition,
  type ReadInput,
  type ReportDefinition,
} from '../../../src/modules/reports/reports.registry';
import { OPS_DEFINITIONS } from '../../../src/modules/reports/reports.ops.definitions';
import { SECURITY_DEFINITIONS } from '../../../src/modules/reports/reports.security.definitions';
import {
  resetOpsLookups,
  setOpsLookups,
  type ViewReadResult,
} from '../../../src/modules/reports/reports.ops.shared';
import type { Ctx } from '../../../src/types/context';

/** Part 24.3: the eight `ops.*` definitions read through faked 5.4 readers (`def.read(...)`, no HTTP; runs are tested at integration). */

const SID = 41;
const ctx = {
  society: { id: SID, name: 'S', status: 'ACTIVE', timezone: 'Asia/Kolkata', planKey: 'PREMIUM' },
  permissions: new Set(),
} as unknown as Ctx;
const input = (o: Partial<ReadInput> = {}): ReadInput => ({
  ctx,
  societyId: SID,
  params: {},
  dates: { from: '2026-10-01', to: '2026-10-30', asOf: null },
  page: 1,
  limit: 20,
  sortBy: null,
  sortDir: 'ASC',
  piiClass: 'masked',
  deadlineMs: 2_000,
  ...o,
});
const def = (key: string): ReportDefinition => reportDefinition(key)!;
const hd = (i: ReadInput) => reportDefinition('ops.helpdesk_sla')!.read(i) as Promise<ViewReadResult>;
const fake = <T>(v: T) => vi.fn(async (..._a: unknown[]) => v);
const code = async (p: Promise<unknown>) => {
  try {
    await p;
  } catch (e) {
    return `${(e as { status?: number }).status} ${(e as { code?: string }).code}`;
  }
  return 'resolved';
};

afterEach(() => {
  resetReaders();
  resetOpsLookups();
  setNow(null);
});

describe('registration (README D8)', () => {
  it('registers a definition for every 24.3 key of REPORT_META, and only those', () => {
    const mine = REPORT_META.filter(m => m.part === '24.3')
      .map(m => m.key)
      .sort();
    expect([...OPS_DEFINITIONS, ...SECURITY_DEFINITIONS].map(d => d.key).sort()).toEqual(mine);
    expect(mine).toHaveLength(11);
    for (const k of mine) expect(reportDefinition(k)?.key).toBe(k);
  });

  it('every sort key and default sort is a column; filters never reuse the common run keys; drills name a target', () => {
    const common = [
      'preset',
      'from',
      'to',
      'asOf',
      'financialYear',
      'page',
      'limit',
      'sortBy',
      'sortDir',
      'columns',
      'savedReportId',
      'fresh',
      'piiClass',
    ];
    for (const d of [...OPS_DEFINITIONS, ...SECURITY_DEFINITIONS]) {
      const keys = d.columns.map(c => c.key);
      if (d.key !== 'ops.helpdesk_sla')
        for (const s of d.sortWhitelist) expect(keys, `${d.key} ${s}`).toContain(s);
      if (d.defaultSort) expect(d.sortWhitelist).toContain(d.defaultSort.sortBy);
      for (const f of d.filters) expect(common, `${d.key} ${f.name}`).not.toContain(f.name);
      for (const dr of d.drill) expect(Boolean(dr.reportKey || dr.route), d.key).toBe(true);
      expect(new Set(keys).size).toBe(keys.length);
    }
    expect(def('ops.tenancy_expiry').columns.find(c => c.key === 'tenantMobile')?.type).toBe('PHONE');
  });
});

describe('ops.helpdesk_sla', () => {
  const stats = {
    open: 7,
    openByPriority: { P1: 1, P2: 2, P3: 3, P4: 1 },
    urgent: 3,
    unassigned: 2,
    breachedOpen: 1,
    created: 12,
    resolved: 9,
    responseMetPct: 84.5,
    resolutionMetPct: 100,
    medianFirstResponseMinutes: 35,
    medianResolutionMinutes: 610,
    reopenRatePct: null,
    csatAvg: 4,
    csatCount: 5,
    backlogAge: { lt1d: 1, d1to3: 2, d3to7: 3, gt7d: 1 },
    topCategories: [{ categoryId: 3, name: 'Plumbing', count: 4 }],
  };

  it('summary view: one row, BR-24-4 percentage strings, filters passed, topCategories in extras with a drill', async () => {
    const summary = fake(stats);
    setReaders({ helpdeskReports: { summary: summary as never } });
    const res = await hd(input({ params: { kind: 'BUILDING', categoryId: 3 } }));
    expect(summary).toHaveBeenCalledWith(SID, '2026-10-01', '2026-10-30', {
      kind: 'BUILDING',
      categoryId: 3,
    });
    expect(res.total).toBe(1);
    expect(res.rows[0]).toMatchObject({
      open: 7,
      p1Open: 1,
      p2Open: 2,
      responseMetPct: '84.5',
      resolutionMetPct: '100.0',
      reopenRatePct: null,
      csatAvg: '4.0',
      medianResolutionMinutes: 610,
      backlogGt7d: 1,
    });
    expect(res.extras?.topCategories).toEqual([
      {
        categoryId: 3,
        name: 'Plumbing',
        count: 4,
        drill: { route: '/issues?categoryId=3&from=2026-10-01&to=2026-10-30' },
      },
    ]);
    // kind ALL is no filter
    await hd(input({ params: { kind: 'ALL' } }));
    expect(summary).toHaveBeenLastCalledWith(SID, '2026-10-01', '2026-10-30', {
      kind: undefined,
      categoryId: undefined,
    });
  });

  it('monthly view: months of the range only, its own columns, month ascending', async () => {
    setNow('2026-10-30T04:35:00Z');
    const monthly = fake([
      { month: '2026-08', created: 1, resolved: 1, resolutionMetPct: 50, csatAvg: null },
      { month: '2026-09', created: 3, resolved: 2, resolutionMetPct: 66.7, csatAvg: 4.5 },
      { month: '2026-10', created: 5, resolved: 4, resolutionMetPct: 75, csatAvg: null },
    ]);
    setReaders({ helpdeskReports: { monthly: monthly as never } });
    const res = await hd(
      input({ params: { view: 'monthly' }, dates: { from: '2026-09-01', to: '2026-10-30', asOf: null } }),
    );
    expect(monthly).toHaveBeenCalledWith(SID, 2);
    expect(res.rows.map(r => r.month)).toEqual(['2026-09', '2026-10']);
    expect(res.rows[0]).toMatchObject({ resolutionMetPct: '66.7', csatAvg: '4.5' });
    expect(res.totals).toEqual({ created: 8, resolved: 6 });
    expect(res.columns?.map(c => c.key)).toEqual([
      'month',
      'created',
      'resolved',
      'resolutionMetPct',
      'csatAvg',
    ]);
  });

  it('recurring and assignee views: default sort by count / resolved descending; a sort key of another view is ignored', async () => {
    setReaders({
      helpdeskReports: {
        recurring: fake([
          { locationNodeId: 5, unitId: null, assetId: null, categoryId: 2, count: 3, ticketIds: [1, 2, 3] },
          {
            locationNodeId: null,
            unitId: 9,
            assetId: null,
            categoryId: 4,
            count: 5,
            ticketIds: [4, 5, 6, 7, 8],
          },
        ]) as never,
        assigneeProductivity: fake([
          {
            assigneeType: 'STAFF',
            assigneeUserId: null,
            staffId: 1,
            vendorId: null,
            label: 'Ravi',
            resolved: 2,
            medianResolutionMinutes: 30,
            resolutionMetPct: 50,
            csatAvg: null,
          },
          {
            assigneeType: 'VENDOR',
            assigneeUserId: null,
            staffId: null,
            vendorId: 3,
            label: 'Acme',
            resolved: 6,
            medianResolutionMinutes: 90,
            resolutionMetPct: 83.3,
            csatAvg: 3.25,
          },
        ]) as never,
      },
    });
    const rec = await hd(input({ params: { view: 'recurring' }, sortBy: 'month' }));
    expect(rec.rows.map(r => r.ticketCount)).toEqual([5, 3]);
    expect(rec.rows[0]).toMatchObject({ unitId: 9, categoryId: 4, ticketIds: '4,5,6,7,8' });
    expect(rec.totals).toEqual({ groups: 2, tickets: 8 });
    const only2 = await hd(input({ params: { view: 'recurring', categoryId: 2 } }));
    expect(only2.rows).toHaveLength(1);
    const asg = await hd(input({ params: { view: 'assignees' } }));
    expect(asg.rows.map(r => r.label)).toEqual(['Acme', 'Ravi']);
    expect(asg.rows[0]).toMatchObject({ resolutionMetPct: '83.3', csatAvg: '3.3' });
    const byLabel = await hd(input({ params: { view: 'assignees' }, sortBy: 'label', sortDir: 'ASC' }));
    expect(byLabel.rows.map(r => r.label)).toEqual(['Acme', 'Ravi']);
    expect(asg.columns?.[0]?.key).toBe('label');
  });
});

describe('ops.residents_occupancy', () => {
  const units = [
    { id: 1, buildingId: 10, buildingCode: 'A' },
    { id: 2, buildingId: 10, buildingCode: 'A' },
    { id: 3, buildingId: 10, buildingCode: 'A' },
    { id: 4, buildingId: 20, buildingCode: 'B' },
  ];
  const occ = new Map([
    [1, 'OWNER_OCCUPIED'],
    [2, 'RENTED'],
    [3, 'VACANT'],
    [4, 'VACANT'],
  ]);

  it('per building: countable units only, occupancy split, pct and totals; BR-24-12 scope and buildingId filter', async () => {
    const listActive = vi.fn(async (_s: number, f: { buildingId?: number }) =>
      units.filter(u => !f.buildingId || u.buildingId === f.buildingId),
    );
    const occupancyOf = vi.fn(async (_s: number, ids: number[]) => new Map(ids.map(i => [i, occ.get(i)!])));
    setReaders({
      units: { listActive: listActive as never },
      residents: { occupancyOf: occupancyOf as never },
    });
    setOpsLookups({ buildingNames: async () => new Map([[10, 'Tower A']]) });
    const res = await def('ops.residents_occupancy').read(input());
    expect(listActive.mock.calls[0]![1]).toEqual({ unitTypes: ['FLAT', 'SHOP', 'OFFICE'] });
    expect(res.rows).toEqual([
      {
        buildingId: 20,
        buildingName: 'B',
        units: 1,
        ownerOccupied: 0,
        rented: 0,
        vacant: 1,
        occupancyPct: '0.0',
      },
      {
        buildingId: 10,
        buildingName: 'Tower A',
        units: 3,
        ownerOccupied: 1,
        rented: 1,
        vacant: 1,
        occupancyPct: '66.7',
      },
    ]);
    expect(res.totals).toEqual({ units: 4, ownerOccupied: 1, rented: 1, vacant: 2, occupancyPct: '50.0' });
    const scoped = await def('ops.residents_occupancy').read(input({ buildingIds: [20] }));
    expect(scoped.rows.map(r => r.buildingId)).toEqual([20]);
    expect(scoped.totals).toMatchObject({ units: 1 });
    // a building filter outside the viewer's buildings sees nothing (no reader call)
    listActive.mockClear();
    const outside = await def('ops.residents_occupancy').read(
      input({ buildingIds: [20], params: { buildingId: 10 } }),
    );
    expect(outside).toMatchObject({ rows: [], total: 0 });
    expect(listActive).not.toHaveBeenCalled();
    const byVacant = await def('ops.residents_occupancy').read(input({ sortBy: 'vacant', sortDir: 'DESC' }));
    expect(byVacant.rows.map(r => r.buildingId)).toEqual([10, 20]);
  });
});

describe('ops.tenancy_expiry', () => {
  it('passes piiClass, withinDays (default 60), sort and building scope to module 09 and maps the 5.3.1 columns', async () => {
    const tenancyExpiry = fake({
      rows: [
        {
          tenancyId: 7,
          unitId: 3,
          unitLabel: 'A-101',
          buildingId: 10,
          tenantName: 'T',
          tenantMobile: '98XXXXX111',
          landlordName: 'O',
          agreementStart: '2025-11-01',
          agreementEnd: '2026-11-15',
          daysToExpiry: 16,
          status: 'ACTIVE',
          policeVerificationStatus: 'VERIFIED',
          maintenancePayer: 'OWNER',
        },
      ],
      total: 1,
      totals: { expiring30: 1, expiring60: 1, expiring90: 1 },
    });
    setReaders({ residentsReports: { tenancyExpiry: tenancyExpiry as never } });
    const res = await def('ops.tenancy_expiry').read(
      input({ piiClass: 'unmasked', buildingIds: [10], page: 2, limit: 5 }),
    );
    expect(tenancyExpiry).toHaveBeenCalledWith(
      SID,
      { piiClass: 'unmasked', expiringWithinDays: 60 },
      { deadlineMs: 2000, page: 2, limit: 5, sortBy: 'agreementEnd', sortDir: 'asc', buildingIds: [10] },
    );
    expect(res.rows[0]).toEqual({
      tenancyId: 7,
      unitId: 3,
      unitLabel: 'A-101',
      tenantName: 'T',
      tenantMobile: '98XXXXX111',
      ownerName: 'O',
      agreementEndDate: '2026-11-15',
      daysLeft: 16,
      policeVerification: 'VERIFIED',
    });
    expect(res.totals).toEqual({ tenancies: 1, expiring30: 1, expiring60: 1, expiring90: 1 });
    await def('ops.tenancy_expiry').read(
      input({ params: { withinDays: 30, buildingId: 11 }, sortBy: 'unitLabel', sortDir: 'DESC' }),
    );
    expect(tenancyExpiry).toHaveBeenLastCalledWith(
      SID,
      { piiClass: 'masked', expiringWithinDays: 30 },
      expect.objectContaining({ sortBy: 'unitLabel', sortDir: 'desc', buildingIds: [11] }),
    );
  });
});

describe('ops.notices_read_rate', () => {
  it('rows from reachByNotice (null percentages without an audience), summary from reach.forNotices', async () => {
    const reachByNotice = fake({
      rows: [
        {
          noticeId: 1,
          title: 'Water cut',
          publishedAt: '2026-10-02T04:30:00.000Z',
          audienceSize: 40,
          readPct: '75.0',
          ackPct: null,
        },
        {
          noticeId: 2,
          title: 'Empty',
          publishedAt: '2026-10-03T04:30:00.000Z',
          audienceSize: 0,
          readPct: '0.0',
          ackPct: '0.0',
        },
      ],
      total: 2,
      totals: { notices: 2, avgReadPct: '37.5', avgAckPct: '0.0' },
    });
    const forNotices = fake({ notices: 2, avgReadPct: '37.5', avgAckPct: '0.0' });
    setReaders({
      noticeReports: { reachByNotice: reachByNotice as never },
      reach: { forNotices: forNotices as never },
    });
    const res = await def('ops.notices_read_rate').read(input({ sortBy: 'readPct', sortDir: 'ASC' }));
    expect(reachByNotice).toHaveBeenCalledWith(SID, '2026-10-01', '2026-10-30', {
      deadlineMs: 2000,
      sortBy: 'readPct',
      sortOrder: 'asc',
      page: 1,
      limit: 20,
    });
    expect(forNotices).toHaveBeenCalledWith(SID, '2026-10-01', '2026-10-30');
    expect(res.rows[0]).toMatchObject({ readPct: '75.0', ackPct: null });
    expect(res.rows[1]).toMatchObject({ readPct: null, ackPct: null });
    expect(res.totals).toEqual({ notices: 2, avgReadPct: '37.5', avgAckPct: '0.0' });
    await def('ops.notices_read_rate').read(input());
    expect(reachByNotice).toHaveBeenLastCalledWith(
      SID,
      '2026-10-01',
      '2026-10-30',
      expect.objectContaining({ sortBy: 'publishedAt', sortOrder: 'desc' }),
    );
  });
});

describe('ops.compliance_status', () => {
  const occ = (
    id: number,
    status: string,
    dueDate: string,
    daysLeft: number,
    ownerUserId: number | null,
  ) => ({
    occurrenceId: id,
    itemId: id * 10,
    itemTitle: `Item ${id}`,
    itemType: 'CUSTOM',
    category: 'SAFETY',
    dueDate,
    status,
    daysLeft,
    ownerUserId,
  });
  const rows = [
    occ(1, 'OVERDUE', '2026-10-20', -10, 5),
    occ(2, 'DUE', '2026-11-10', 11, null),
    occ(3, 'UPCOMING', '2026-12-31', 62, 6),
    occ(4, 'COMPLETED', '2026-10-01', -29, 5),
    occ(5, 'UPCOMING', '2026-11-29', 30, 99),
  ];

  it('maps module 23 statuses to OVERDUE / DUE_SOON (30 days) / OK, filters, names owners, sorts by due date', async () => {
    const status = fake({ rows, total: rows.length, totals: {} });
    setReaders({ complianceReports: { status: status as never } });
    setOpsLookups({
      userNames: async () =>
        new Map([
          [5, 'Secretary'],
          [6, 'Manager'],
        ]),
    });
    const res = await def('ops.compliance_status').read(
      input({ dates: { from: null, to: null, asOf: '2026-10-30' }, params: { category: 'SAFETY' } }),
    );
    expect(status).toHaveBeenCalledWith(
      SID,
      '2026-10-30',
      { category: 'SAFETY' },
      { page: 1, limit: 0, deadlineMs: 2000 },
    );
    expect(res.rows.map(r => [r.occurrenceId, r.status])).toEqual([
      [4, 'OK'],
      [1, 'OVERDUE'],
      [2, 'DUE_SOON'],
      [5, 'DUE_SOON'],
      [3, 'OK'],
    ]);
    expect(res.rows[1]).toMatchObject({
      name: 'Item 1',
      ownerName: 'Secretary',
      daysLeft: -10,
      dueDate: '2026-10-20',
    });
    expect(res.rows.find(r => r.occurrenceId === 5)?.ownerName).toBeNull();
    expect(res.totals).toEqual({ items: 5, overdue: 1, dueSoon: 2, ok: 2 });
    const soon = await def('ops.compliance_status').read(input({ params: { status: 'DUE_SOON' } }));
    expect(soon.rows.map(r => r.occurrenceId)).toEqual([2, 5]);
    expect(soon.total).toBe(2);
    // totals follow the Status filter (LOW #21)
    expect(soon.totals).toEqual({ items: 2, overdue: 0, dueSoon: 2, ok: 0 });
    const all = await def('ops.compliance_status').read(
      input({ params: { status: 'ALL' }, sortBy: 'dueDate', sortDir: 'DESC', limit: 2 }),
    );
    expect(all.rows.map(r => r.occurrenceId)).toEqual([3, 5]);
    expect(all.total).toBe(5);
  });
});

describe('ops.amenity_utilisation', () => {
  it('per amenity: status counts of module 18, utilisation one decimal, sorted numerically', async () => {
    const utilisation = fake({
      rows: [
        {
          amenityId: 1,
          amenityName: 'Clubhouse',
          period: null,
          bookedSlots: 0,
          availableSlots: 0,
          bookedHours: '9.50',
          availableHours: '100.00',
          utilisationPct: '9.50',
          bookings: 4,
          noShows: 1,
          noShowRatePct: '25.00',
          revenuePaise: 500000,
        },
        {
          amenityId: 2,
          amenityName: 'Gym',
          period: null,
          bookedSlots: 0,
          availableSlots: 0,
          bookedHours: '10.00',
          availableHours: '30.00',
          utilisationPct: '33.33',
          bookings: 3,
          noShows: 0,
          noShowRatePct: '0.00',
          revenuePaise: 0,
        },
        {
          amenityId: 3,
          amenityName: 'Pool',
          period: null,
          bookedSlots: 0,
          availableSlots: 0,
          bookedHours: '0.00',
          availableHours: '0.00',
          utilisationPct: '0.00',
          bookings: 0,
          noShows: 0,
          noShowRatePct: '0.00',
          revenuePaise: 0,
        },
      ],
      total: 3,
      totals: {
        bookedHours: '19.50',
        availableHours: '130.00',
        utilisationPct: '15.00',
        noShowRatePct: '14.29',
        revenuePaise: 500000,
      },
    });
    const zero = {
      WAITLISTED: 0,
      PENDING_APPROVAL: 0,
      HELD: 0,
      CONFIRMED: 0,
      CHECKED_IN: 0,
      COMPLETED: 0,
      CANCELLED: 0,
      NO_SHOW: 0,
      REJECTED: 0,
      EXPIRED: 0,
    };
    const perAmenity = fake({
      1: { ...zero, CONFIRMED: 1, COMPLETED: 2, NO_SHOW: 1, CANCELLED: 2 },
      2: { ...zero, CHECKED_IN: 3 },
    });
    setReaders({
      amenityReports: { utilisation: utilisation as never },
      bookings: { countByStatusPerAmenity: perAmenity as never },
    });
    const res = await def('ops.amenity_utilisation').read(input({ params: { amenityId: 1 } }));
    expect(utilisation).toHaveBeenCalledWith(
      SID,
      { from: '2026-10-01', to: '2026-10-30', groupBy: 'AMENITY', amenityId: 1 },
      { deadlineMs: 2000 },
    );
    expect(perAmenity).toHaveBeenCalledWith(SID, '2026-10-01', '2026-10-30');
    // default utilisationPct DESC: 33.3 before 9.5 (numeric, not text), the empty amenity (null) last
    expect(res.rows.map(r => [r.amenityId, r.utilisationPct])).toEqual([
      [2, '33.3'],
      [1, '9.5'],
      [3, null],
    ]);
    expect(res.rows[1]).toMatchObject({
      bookingsConfirmed: 3,
      bookingsCancelled: 2,
      noShows: 1,
      revenuePaise: 500000,
    });
    expect(res.rows[2]).toMatchObject({ bookingsConfirmed: 0, bookingsCancelled: 0, noShows: 0 });
    expect(res.totals).toMatchObject({
      bookingsConfirmed: 6,
      bookingsCancelled: 2,
      noShows: 1,
      utilisationPct: '15.0',
      revenuePaise: 500000,
    });
    const byName = await def('ops.amenity_utilisation').read(
      input({ sortBy: 'amenityName', sortDir: 'ASC' }),
    );
    expect(byName.rows.map(r => r.amenityName)).toEqual(['Clubhouse', 'Gym', 'Pool']);
  });
});

describe('ops.staff_attendance', () => {
  const row = (staffId: number, name: string, absent: number) => ({
    staffId,
    name,
    category: 'HOUSEKEEPING',
    employerType: 'SOCIETY',
    scheduledShifts: 20,
    presentShifts: 20 - absent,
    lateShifts: 1,
    absentShifts: absent,
    onLeaveShifts: 0,
    upcomingShifts: 0,
    leaveDays: '0',
    workedMinutes: 9000,
    extraMinutes: 45,
    missingExits: 0,
    unscheduledVisits: 0,
    maskedMobile: '98XXXXX111',
  });
  it('maps the register, defaults to the current month, adds staffStats.today; staffId is filtered over one scan', async () => {
    setNow('2026-10-30T04:35:00Z');
    const register = fake({
      rows: [row(1, 'Anil', 2), row(2, 'Bina', 0)],
      total: 2,
      totals: { scheduledShifts: 40, presentShifts: 38, absentShifts: 2, onLeaveShifts: 0 },
    });
    const today = fake({
      shiftsScheduled: 3,
      staffPresent: 2,
      staffAbsent: 1,
      staffInside: 2,
      helpsInside: 0,
      helpVisits: 4,
    });
    setReaders({
      staffReports: { attendanceRegister: register as never },
      staffStats: { today: today as never },
    });
    const res = await def('ops.staff_attendance').read(
      input({
        dates: { from: null, to: null, asOf: null },
        params: { category: 'HOUSEKEEPING' },
        sortBy: 'absentDays',
        sortDir: 'DESC',
      }),
    );
    expect(register).toHaveBeenCalledWith(
      SID,
      { month: '2026-10', category: 'HOUSEKEEPING' },
      { page: 1, limit: 20, sortBy: 'absentShifts', sortDir: 'desc', deadlineMs: 2000 },
    );
    expect(today).toHaveBeenCalledWith(SID, '2026-10-30');
    expect(res.rows[0]).toEqual({
      staffId: 1,
      staffName: 'Anil',
      category: 'HOUSEKEEPING',
      scheduledDays: 20,
      presentDays: 18,
      absentDays: 2,
      lateCount: 1,
      overtimeMinutes: 45,
    });
    expect(res.totals).toEqual({ staff: 2, scheduledDays: 40, presentDays: 38, absentDays: 2 });
    expect(res.extras).toMatchObject({ month: '2026-10', today: { date: '2026-10-30', staffPresent: 2 } });
    const one = await def('ops.staff_attendance').read(input({ params: { month: '2026-09', staffId: 2 } }));
    expect(register).toHaveBeenLastCalledWith(
      SID,
      { month: '2026-09' },
      expect.objectContaining({ page: 1, limit: 1000, sortBy: 'name', sortDir: 'asc' }),
    );
    expect(one.rows.map(r => r.staffId)).toEqual([2]);
    expect(one).toMatchObject({ total: 1, totals: { staff: 1, absentDays: 0 } });
  });
});

describe('ops.parking_occupancy', () => {
  it('one row per vehicle class plus GUEST; occupancy = allotted / (slots − guest slots)', async () => {
    const occupancy = fake({
      total: 14,
      byClass: {
        TWO_WHEELER: { total: 4, allotted: 1, free: 3, outOfService: 0 },
        FOUR_WHEELER: { total: 8, allotted: 6, free: 1, outOfService: 1 },
      },
      guest: { total: 2, occupied: 1 },
      waitlist: { TWO_WHEELER: 0, FOUR_WHEELER: 2 },
      pendingVehicles: 0,
      openViolations: 0,
    });
    setReaders({ parkingReports: { occupancy: occupancy as never } });
    const res = await def('ops.parking_occupancy').read(
      input({ dates: { from: null, to: null, asOf: '2026-10-30' } }),
    );
    expect(occupancy).toHaveBeenCalledWith(SID, '2026-10-30', { deadlineMs: 2000 });
    expect(res.rows.map(r => [r.slotType, r.slotsTotal, r.allotted, r.occupancyPct])).toEqual([
      ['FOUR_WHEELER', 8, 6, '75.0'],
      ['GUEST', 2, 0, null],
      ['TWO_WHEELER', 4, 1, '25.0'],
    ]);
    expect(res.rows[1]).toMatchObject({ guestSlots: 2, guestInUse: 1, free: 1 });
    expect(res.totals).toEqual({
      slotsTotal: 14,
      allotted: 7,
      free: 5,
      outOfService: 1,
      guestSlots: 2,
      guestInUse: 1,
      occupancyPct: '58.3',
    });
  });
});

describe('deadlines (BR-24-36)', () => {
  it('an owner ReadTimeoutError and a reader slower than the deadline both become 504 REPORT_TIMEOUT', async () => {
    setReaders({
      parkingReports: {
        occupancy: (async () => {
          throw new GateTimeout(10);
        }) as never,
      },
    });
    expect(await code(def('ops.parking_occupancy').read(input()))).toBe('504 REPORT_TIMEOUT');
    setReaders({ helpdeskReports: { summary: (() => new Promise(res => setTimeout(res, 500))) as never } });
    expect(await code(hd(input({ deadlineMs: 20 })))).toBe('504 REPORT_TIMEOUT');
  });
  it('other reader errors pass through unchanged', async () => {
    const err = Object.assign(new Error('bad'), { status: 400, code: 'VALIDATION_FAILED' });
    setReaders({
      staffReports: {
        attendanceRegister: (async () => {
          throw err;
        }) as never,
      },
      staffStats: { today: fake({}) as never },
    });
    expect(await code(def('ops.staff_attendance').read(input({ params: { month: '2027-01' } })))).toBe(
      '400 VALIDATION_FAILED',
    );
  });
});
