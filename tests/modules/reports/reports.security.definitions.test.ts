import { afterEach, describe, expect, it, vi } from 'vitest';
import { resetReaders, setReaders } from '../../../src/modules/reports/reports.readers';
import {
  reportDefinition,
  type ReadInput,
  type ReportDefinition,
} from '../../../src/modules/reports/reports.registry';
import '../../../src/modules/reports/reports.security.definitions';
import { maskRows } from '../../../src/modules/reports/reports.mask';
import type { Ctx } from '../../../src/types/context';

/** Part 24.3: the three `security.*` definitions read through faked module 17 readers (`def.read(...)`). */

const SID = 42;
const ctx = {
  society: { id: SID, name: 'S', status: 'ACTIVE', timezone: 'Asia/Kolkata', planKey: 'STANDARD' },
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
const fake = <T>(v: T) => vi.fn(async (..._a: unknown[]) => v);

afterEach(() => resetReaders());

const entry = (id: number, o: Record<string, unknown> = {}) => ({
  entryId: id,
  date: '2026-10-30',
  visitorName: `Visitor ${id}`,
  mobile: '9876543111',
  visitorType: 'GUEST',
  unitLabel: 'A-101',
  gate: 'Main gate',
  checkedInAt: '2026-10-30T04:00:00.000Z',
  checkedOutAt: '2026-10-30T05:10:00.000Z',
  status: 'EXITED',
  approvedVia: 'Resident app',
  guestCount: 1,
  vehicleNumber: null,
  ...o,
});

describe('security.visitor_log', () => {
  it('maps module 17 rows, passes range / filters / piiClass / scope, sorts inAt DESC by default, counts denied apart', async () => {
    const visitorLog = vi.fn(async (_s: number, q: { status?: string; limit: number }) =>
      q.status === 'DENIED'
        ? { rows: [entry(9, { status: 'DENIED' })].slice(0, q.limit), total: 3, totals: { byType: {} } }
        : {
            rows: [entry(1), entry(2, { checkedOutAt: null })],
            total: 12,
            totals: { byType: { GUEST: 10, CAB: 2 } },
          },
    );
    setReaders({ gateReports: { visitorLog: visitorLog as never } });
    const res = await def('security.visitor_log').read(
      input({ buildingIds: [7], params: { visitorType: 'GUEST', unitId: 3 } }),
    );
    expect(visitorLog.mock.calls[0]).toEqual([
      SID,
      {
        from: '2026-10-01',
        to: '2026-10-30',
        sortBy: 'date',
        sortDir: 'desc',
        piiClass: 'masked',
        buildingIds: [7],
        visitorType: 'GUEST',
        unitId: 3,
        page: 1,
        limit: 20,
      },
      { deadlineMs: 2000 },
    ]);
    expect(visitorLog.mock.calls[1]![1]).toMatchObject({ status: 'DENIED', page: 1, limit: 1 });
    expect(res.rows[0]).toMatchObject({
      entryNo: 1,
      visitorName: 'Visitor 1',
      visitorMobile: '9876543111',
      visitorType: 'GUEST',
      unitLabel: 'A-101',
      purpose: null,
      status: 'EXITED',
      inAt: '2026-10-30T04:00:00.000Z',
      outAt: '2026-10-30T05:10:00.000Z',
      durationMinutes: 70,
      approvedBy: 'Resident app',
    });
    expect(res.rows[1]!.durationMinutes).toBeNull();
    expect(res.total).toBe(12);
    expect(res.totals).toEqual({ entries: 12, denied: 3, byType: { GUEST: 10, CAB: 2 } });
    // the runner's masking (README D9) masks the PHONE column
    expect(maskRows(res.rows, def('security.visitor_log').columns, 'masked')[0]!.visitorMobile).toBe(
      '98XXXXX111',
    );
  });

  it('a status filter needs no second call; sort keys map to module 17 names', async () => {
    const visitorLog = fake({ rows: [entry(5, { status: 'DENIED' })], total: 4, totals: { byType: {} } });
    setReaders({ gateReports: { visitorLog: visitorLog as never } });
    const denied = await def('security.visitor_log').read(
      input({ params: { status: 'DENIED' }, sortBy: 'visitorName', sortDir: 'ASC', piiClass: 'unmasked' }),
    );
    expect(visitorLog).toHaveBeenCalledTimes(1);
    expect(visitorLog.mock.calls[0]![1]).toMatchObject({
      status: 'DENIED',
      sortBy: 'visitorName',
      sortDir: 'asc',
      piiClass: 'unmasked',
    });
    expect(denied.totals).toMatchObject({ entries: 4, denied: 4 });
    const exited = await def('security.visitor_log').read(
      input({ params: { status: 'EXITED' }, sortBy: 'unitLabel', sortDir: 'DESC' }),
    );
    expect(visitorLog.mock.calls[1]![1]).toMatchObject({ sortBy: 'unitLabel', sortDir: 'desc' });
    expect(exited.totals).toMatchObject({ denied: 0 });
  });

  it('q (name or vehicle) scans the range page by page and pages the matches', async () => {
    const all = Array.from({ length: 1500 }, (_, i) =>
      entry(i + 1, {
        visitorName: i % 500 === 0 ? `Ramesh ${i}` : `Guest ${i}`,
        vehicleNumber: i === 7 ? 'MH12AB1234' : null,
        status: i === 1000 ? 'DENIED' : 'EXITED',
      }),
    );
    const visitorLog = vi.fn(async (_s: number, q: { page: number; limit: number }) => ({
      rows: all.slice((q.page - 1) * q.limit, q.page * q.limit),
      total: all.length,
      totals: { byType: {} },
    }));
    setReaders({ gateReports: { visitorLog: visitorLog as never } });
    const res = await def('security.visitor_log').read(input({ params: { q: 'ramesh' }, limit: 2 }));
    expect(visitorLog).toHaveBeenCalledTimes(2);
    expect(visitorLog.mock.calls.map(c => [c[1].page, c[1].limit])).toEqual([
      [1, 1000],
      [2, 1000],
    ]);
    expect(res.total).toBe(3);
    expect(res.rows.map(r => r.visitorName)).toEqual(['Ramesh 0', 'Ramesh 500']);
    expect(res.totals).toEqual({ entries: 3, denied: 1 });
    const page2 = await def('security.visitor_log').read(
      input({ params: { q: 'ramesh' }, limit: 2, page: 2 }),
    );
    expect(page2.rows.map(r => r.visitorName)).toEqual(['Ramesh 1000']);
    const car = await def('security.visitor_log').read(input({ params: { q: 'mh12 ab' } }));
    expect(car.rows.map(r => r.entryNo)).toEqual([8]);
  });

  it('a building filter outside the viewer scope reads with an empty building list (module 17 returns nothing)', async () => {
    const visitorLog = fake({ rows: [], total: 0, totals: { byType: {} } });
    setReaders({ gateReports: { visitorLog: visitorLog as never } });
    await def('security.visitor_log').read(input({ buildingIds: [7], params: { buildingId: 8 } }));
    expect(visitorLog.mock.calls[0]![1]).toMatchObject({ buildingIds: [] });
  });
});

describe('security.gate_traffic', () => {
  it('one row per day with the visitor-type split, totals and a drill to the visitor log of that day', async () => {
    const daily = fake([
      {
        date: '2026-10-29',
        entries: 5,
        byType: { GUEST: 2, DELIVERY: 2, CAB: 0, SERVICE: 1, OTHER: 0 },
        deliveries: 3,
        sos: 0,
        incidents: 1,
        patrolScanPct: 87.5,
      },
      {
        date: '2026-10-30',
        entries: 2,
        byType: { GUEST: 1, DELIVERY: 0, CAB: 1, SERVICE: 0, OTHER: 0 },
        deliveries: 0,
        sos: 1,
        incidents: 0,
        patrolScanPct: null,
      },
    ]);
    setReaders({ gateStats: { daily: daily as never } });
    const d = def('security.gate_traffic');
    const res = await d.read(input());
    expect(daily).toHaveBeenCalledWith(SID, '2026-10-01', '2026-10-30');
    expect(res.rows[0]).toEqual({
      date: '2026-10-29',
      entries: 5,
      guest: 2,
      delivery: 2,
      cab: 0,
      service: 1,
      other: 0,
      deliveries: 3,
      sos: 0,
      incidents: 1,
      patrolScanPct: '87.5',
    });
    expect(res.rows[1]!.patrolScanPct).toBeNull();
    expect(res.totals).toEqual({
      entries: 7,
      guest: 3,
      delivery: 2,
      cab: 1,
      service: 1,
      other: 0,
      deliveries: 3,
      sos: 1,
      incidents: 1,
    });
    const desc = await d.read(input({ sortBy: 'date', sortDir: 'DESC', limit: 1 }));
    expect(desc.rows.map(r => r.date)).toEqual(['2026-10-30']);
    expect(desc.total).toBe(2);
    expect(d.rowDrill!(res.rows[0]!, input())).toEqual({
      reportKey: 'security.visitor_log',
      params: { preset: 'CUSTOM', from: '2026-10-29', to: '2026-10-29' },
    });
  });
});

describe('security.incidents', () => {
  it('maps module 17 incidents, passes filters / sort / scope, totals by severity', async () => {
    const incidents = fake({
      rows: [
        {
          incidentId: 4,
          occurredAt: '2026-10-20T10:00:00.000Z',
          title: 'Bike stolen',
          category: 'THEFT',
          severity: 'HIGH',
          status: 'OPEN',
          location: 'Basement',
          source: 'GUARD',
          closedAt: null,
        },
      ],
      total: 1,
      totals: { bySeverity: { HIGH: 1 } },
    });
    setReaders({ gateReports: { incidents: incidents as never } });
    const res = await def('security.incidents').read(
      input({
        params: { severity: 'HIGH', status: 'ALL', category: 'THEFT' },
        sortBy: 'severity',
        sortDir: 'DESC',
        buildingIds: [3],
      }),
    );
    expect(incidents).toHaveBeenCalledWith(
      SID,
      {
        page: 1,
        limit: 20,
        sortBy: 'severity',
        sortDir: 'desc',
        from: '2026-10-01',
        to: '2026-10-30',
        piiClass: 'masked',
        buildingIds: [3],
        severity: 'HIGH',
        category: 'THEFT',
      },
      { deadlineMs: 2000 },
    );
    expect(res.rows).toEqual([
      {
        incidentNo: 4,
        title: 'Bike stolen',
        reportedAt: '2026-10-20T10:00:00.000Z',
        category: 'THEFT',
        severity: 'HIGH',
        status: 'OPEN',
        location: 'Basement',
        closedAt: null,
      },
    ]);
    expect(res.totals).toEqual({ incidents: 1, bySeverity: { HIGH: 1 } });
    await def('security.incidents').read(input());
    expect(incidents.mock.calls[1]![1]).toMatchObject({ sortBy: 'occurredAt', sortDir: 'desc' });
  });
});
