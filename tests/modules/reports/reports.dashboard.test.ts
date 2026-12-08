import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { Op } from 'sequelize';
import {
  KpiSnapshot,
  Permission,
  Role,
  RolePermission,
  Society,
  SocietyBalance,
  closeDb,
} from '../../../src/models';
import { setNow } from '../../../src/lib/clock';
import { setKv } from '../../../src/lib/kv';
import { flushAcl } from '../../../src/modules/access-control/access-control.cache';
import { invalidateSociety } from '../../../src/modules/access-control/access-control.public';
import { balance } from '../../../src/modules/accounts/accounts.public';
import { ReadTimeoutError as GateTimeout } from '../../../src/modules/gate/gate.public';
import { helpdeskReports } from '../../../src/modules/helpdesk/helpdesk.public';
import { getEntitlements } from '../../../src/modules/subscriptions/entitlements.service';
import { reportsCache } from '../../../src/modules/reports/reports.cache';
import { JOBS } from '../../../src/modules/reports/reports.constants';
import { layoutFor, TILES } from '../../../src/modules/reports/reports.dashboard.service';
import { runReportsJob } from '../../../src/modules/reports/reports.jobs';
import { computeSocietyKpis, SOCIETY_SNAPSHOT_KEYS } from '../../../src/modules/reports/reports.kpi';
import { setReportsSeams, resetReportsSeams } from '../../../src/modules/reports/reports.ports';
import { resetReaders, setReaders } from '../../../src/modules/reports/reports.readers';
import { kpiSnapshots } from '../../../src/modules/reports/reports.public';
import { purgeOldSnapshots, snapshotSociety } from '../../../src/modules/reports/reports.snapshots.jobs';
import {
  historyValue,
  SEED_DAYS,
  seedSocietySnapshots,
} from '../../../src/modules/reports/reports.snapshots.seed';
import { call } from '../../helpers/auth';
import { lifecycleColumns } from '../../helpers/access';
import { platformAs } from '../../helpers/societies';
import { makeSnapshots, reportsWorld, resetReports, type ReportsWorld } from '../../helpers/reports';

/** Part 24.1: Today (8.1), KPI registry and trends (8.2), snapshots (BR-24-39…43), platform trend (8.10). */
afterAll(closeDb);

let P: ReportsWorld; // PREMIUM
let S: ReportsWorld; // STARTER
const TODAY = '2026-10-30'; // resetReports freezes 2026-10-30 10:05 IST
const daysBack = (n: number, from = TODAY) => {
  const d = new Date(`${from}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() - n);
  return d.toISOString().slice(0, 10);
};
const series = (n: number, f: (i: number) => number) =>
  Array.from({ length: n }, (_, i) => ({ date: daysBack(n - 1 - i), value: f(i) }));
const keys = (r: { body: { data: { tiles: { key: string }[] } } }) => r.body.data.tiles.map(t => t.key);
const today = (w: ReportsWorld, role: keyof ReportsWorld['m']) => w.m[role].c('get', '/dashboards/today');

async function revoke(w: ReportsWorld, roleKey: string, permKeys: string[]): Promise<() => Promise<void>> {
  const role = (await Role.findOne({ where: { societyId: w.sid, key: roleKey } }))!;
  const perms = await Permission.findAll({ where: { key: { [Op.in]: permKeys } } });
  await RolePermission.destroy({ where: { roleId: role.id!, permissionId: perms.map(p => p.id!) } });
  await flushAcl();
  return async () => {
    await RolePermission.bulkCreate(perms.map(p => ({ roleId: role.id!, permissionId: p.id! })) as never, {
      ignoreDuplicates: true,
    });
    await flushAcl();
  };
}

beforeAll(async () => {
  await resetReports();
  P = await reportsWorld('PREMIUM', 'Sky Reports CHS');
  S = await reportsWorld('STARTER', 'Green Reports CHS', [
    'chairman',
    'treasurer',
    'committee_member',
    'society_admin', // the Starter plan has 2 admin seats
    'security_supervisor',
  ]);
}, 300_000);
beforeEach(async () => {
  setKv(undefined); // a fresh memory KV: no tile cache, rate limits or entitlement cache carried between tests
  resetReaders();
  resetReportsSeams();
  setNow('2026-10-30T04:35:00Z');
  await KpiSnapshot.destroy({ where: {} });
});

describe('GET /dashboards/today (8.1)', () => {
  it('401 without a session', async () => {
    expect((await call('get', '/dashboards/today', undefined, { app: 'ADMIN' })).status).toBe(401);
  });

  it('T24-01 Treasurer on Premium: balance equals balance.get, 8 tiles OK in 8.1 order, layout TREASURER', async () => {
    await SocietyBalance.upsert({
      societyId: P.sid,
      inBankPaise: 123030900,
      clearingPaise: 0,
      cashPaise: 610000,
      chequesPaise: 0,
      totalPaise: 123640900,
      lastChangedAt: new Date('2026-10-30T04:28:02.114Z'),
    } as never);
    const r = await today(P, 'treasurer');
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    const d = r.body.data;
    const b = await balance.get(P.sid);
    expect(d.balance).toEqual({
      totalPaise: b.totalPaise,
      inBankPaise: b.inBankPaise,
      clearingPaise: b.clearingPaise,
      cashPaise: b.cashPaise,
      chequesPaise: b.chequesPaise,
      lastChangedAt: b.lastChangedAt,
      freshness: 'LIVE',
      drill: { type: 'ROUTE', route: '/money?tab=balance' },
    });
    expect(d.balance.totalPaise).toBe(123640900);
    expect(d).toMatchObject({
      timezone: 'Asia/Kolkata',
      layout: 'TREASURER',
      locked: [],
      asOf: '2026-10-30T04:35:00.000Z',
    });
    expect(keys(r)).toEqual(TILES.map(t => t.key));
    expect(keys(r)).toEqual([
      'collection.today',
      'collection.month',
      'dues.outstanding',
      'issues.open',
      'approvals.pending',
      'visitors.today',
      'staff.present',
      'compliance.expiring',
    ]);
    for (const t of d.tiles) expect([t.key, t.state]).toEqual([t.key, 'OK']);
    const tile = (k: string) => d.tiles.find((t: { key: string }) => t.key === k);
    // edge case 1: nothing billed -> efficiency null (state OK), outstanding 0
    expect(tile('collection.month')).toEqual({
      key: 'collection.month',
      label: 'This month',
      state: 'OK',
      value: null,
      unit: 'PERCENT',
      secondary: { label: 'collected of billed', value: 0, unit: 'PAISE', of: 0 },
      drill: { type: 'REPORT', reportKey: 'finance.collection_summary', params: { preset: 'THIS_MONTH' } },
    });
    expect(tile('dues.outstanding')).toMatchObject({
      value: 0,
      unit: 'PAISE',
      secondary: { label: 'flats overdue', value: 0 },
    });
    expect(tile('collection.today')).toMatchObject({
      value: 0,
      secondary: { label: 'payments', value: 0, unit: 'COUNT' },
      drill: { type: 'REPORT', reportKey: 'finance.payments_register', params: { preset: 'TODAY' } },
    });
    expect(tile('issues.open')).toMatchObject({ value: 0, drill: { type: 'ROUTE', route: '/issues' } });
    expect(tile('visitors.today')).toMatchObject({
      value: 0,
      secondary: { label: 'guards on duty', value: 0 },
    });
    expect(tile('compliance.expiring')).toMatchObject({
      drill: { type: 'REPORT', reportKey: 'ops.compliance_status', params: { status: 'DUE_SOON' } },
    });
  });

  it('T24-02 a viewer without helpdesk.tickets.view and documents.compliance.view gets neither tile', async () => {
    const restore = await revoke(P, 'treasurer', ['helpdesk.tickets.view', 'documents.compliance.view']);
    try {
      const r = await today(P, 'treasurer');
      expect(r.status).toBe(200);
      expect(keys(r)).not.toContain('issues.open');
      expect(keys(r)).not.toContain('compliance.expiring');
      expect(keys(r)).toHaveLength(6);
      expect(r.body.data.locked).toEqual([]); // not a plan lock
    } finally {
      await restore();
    }
    // no finance.accounts.view (Facility Manager): no balance card, no finance tiles
    const fm = await today(P, 'facility_manager');
    expect(fm.body.data.balance).toBeNull();
    expect(keys(fm)).not.toContain('collection.today');
  });

  it('T24-03 a failing or slow tile source gives state ERROR; HTTP 200; the others and the balance stay OK', async () => {
    setReaders({
      staffStats: {
        today: async () => {
          throw new Error('boom');
        },
      },
      gateStats: {
        daily: async () => {
          throw new GateTimeout(2500);
        },
      },
    });
    const r = await today(P, 'treasurer');
    expect(r.status).toBe(200);
    const tiles = r.body.data.tiles as { key: string; state: string; errorCode?: string }[];
    expect(tiles.find(t => t.key === 'staff.present')).toEqual({
      key: 'staff.present',
      label: 'Staff present',
      state: 'ERROR',
      errorCode: 'INTERNAL_ERROR',
    });
    expect(tiles.find(t => t.key === 'visitors.today')).toMatchObject({
      state: 'ERROR',
      errorCode: 'REPORT_TIMEOUT',
    });
    expect(tiles.filter(t => t.state === 'OK')).toHaveLength(6);
    expect(r.body.data.balance).not.toBeNull();

    // a failing balance read drops only the card
    setReaders({
      balance: {
        get: async () => {
          throw new Error('books down');
        },
      },
    });
    const r2 = await today(P, 'treasurer');
    expect(r2.status).toBe(200);
    expect(r2.body.data.balance).toBeNull();
  });

  it('T24-04 Starter: visitors, staff, compliance absent; locked only for holders of settings.subscription.view', async () => {
    const plan = ['visitors.today', 'staff.present', 'compliance.expiring'];
    const lockedWant = [
      { key: 'visitors.today', featureKey: 'visitor.gate_dashboard' },
      { key: 'staff.present', featureKey: 'staff.attendance_register' },
      { key: 'compliance.expiring', featureKey: 'documents.compliance_calendar' },
    ];
    for (const role of ['society_admin', 'chairman'] as const) {
      const r = await today(S, role);
      expect(r.status, JSON.stringify(r.body)).toBe(200);
      for (const k of plan) expect(keys(r)).not.toContain(k);
      expect(r.body.data.locked).toEqual(lockedWant); // both roles hold settings.subscription.view (ROLES 3.3)
    }
    const cm = await today(S, 'committee_member'); // no settings.subscription.view
    for (const k of plan) expect(keys(cm)).not.toContain(k);
    expect(cm.body.data.locked).toEqual([]);
  });

  it('T24-05 layout: Security Supervisor SECURITY with reports.guard_supervisor_dashboard, ADMIN without; role order', async () => {
    const prem = await getEntitlements(P.sid);
    const starter = await getEntitlements(S.sid);
    expect(layoutFor('security_supervisor', prem)).toBe('SECURITY');
    expect(layoutFor('security_supervisor', starter)).toBe('ADMIN');
    expect(layoutFor('treasurer', starter)).toBe('TREASURER');
    expect(layoutFor('accountant', prem)).toBe('TREASURER');
    for (const r of ['chairman', 'secretary', 'committee_member'])
      expect(layoutFor(r, prem)).toBe('CHAIRMAN');
    for (const r of ['society_admin', 'facility_manager', 'auditor', 'custom_x', undefined])
      expect(layoutFor(r, prem)).toBe('ADMIN');
    expect((await today(P, 'security_supervisor')).body.data.layout).toBe('SECURITY');
    expect((await today(S, 'security_supervisor')).body.data.layout).toBe('ADMIN');
    expect((await today(P, 'chairman')).body.data.layout).toBe('CHAIRMAN');
    // the layout only orders cards: the tile list is the same for the same permissions
    expect(keys(await today(P, 'chairman'))).toEqual(TILES.map(t => t.key));
  });

  it('T24-55 the balance card is never cached; society tiles are cached 15 s until reportsCache.touch; approvals live', async () => {
    let open = 5;
    let pending = 1;
    setReaders({
      helpdeskReports: {
        openCounts: async () => ({ open, p1: 1, unassigned: 0, breached: 0, buildingOpen: 0 }),
      },
      approvals: { countForUser: async () => pending },
    });
    const first = await today(P, 'treasurer');
    await SocietyBalance.upsert({
      societyId: P.sid,
      inBankPaise: 777,
      clearingPaise: 0,
      cashPaise: 0,
      chequesPaise: 0,
      totalPaise: 777,
    } as never);
    const second = await today(P, 'treasurer');
    expect(second.body.data.balance.totalPaise).toBe(777);
    expect(second.body.data.balance.totalPaise).not.toBe(first.body.data.balance.totalPaise);

    const tile = async (k: string) =>
      ((await today(P, 'treasurer')).body.data.tiles as { key: string; value: number }[]).find(
        t => t.key === k,
      )!.value;
    expect(await tile('issues.open')).toBe(5);
    open = 6;
    pending = 2;
    expect(await tile('issues.open')).toBe(5); // cached (15 s, BR-24-35)
    expect(await tile('approvals.pending')).toBe(2); // per user, never cached
    reportsCache.touch(P.sid, 'helpdesk');
    await new Promise(r => setTimeout(r, 20));
    expect(await tile('issues.open')).toBe(6);
    open = 7;
    setNow('2026-10-30T04:35:16Z'); // TTL passed
    expect(await tile('issues.open')).toBe(7);
  });

  it('T24-49 a CLOSED society answers 423 SOCIETY_CLOSED; SUSPENDED still reads', async () => {
    try {
      await Society.update(lifecycleColumns('SUSPENDED') as never, { where: { id: S.sid } });
      await invalidateSociety(S.sid);
      expect((await today(S, 'chairman')).status).toBe(200);
      await Society.update(lifecycleColumns('CLOSED') as never, { where: { id: S.sid } });
      await invalidateSociety(S.sid);
      const r = await today(S, 'chairman');
      expect([r.status, r.body.code]).toEqual([423, 'SOCIETY_CLOSED']);
    } finally {
      await Society.update(lifecycleColumns('ACTIVE') as never, { where: { id: S.sid } });
      await invalidateSociety(S.sid);
    }
  });
});

describe('GET /dashboards/kpis and /kpis/:kpiKey/trend (8.2)', () => {
  it('lists the KPIs the viewer may see with the latest snapshot; platform.* and risk.* never listed', async () => {
    await makeSnapshots(
      P.sid,
      'dues.outstanding_paise',
      series(3, i => 1000 * (i + 1)),
      { unit: 'PAISE' },
    );
    await makeSnapshots(S.sid, 'dues.outstanding_paise', [{ date: TODAY, value: 42 }], { unit: 'PAISE' });
    const r = await P.m.treasurer.c('get', '/dashboards/kpis');
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    const items = r.body.data as {
      key: string;
      value: number | null;
      asOf: string | null;
      anomaly: boolean;
    }[];
    expect(items.some(k => k.key.startsWith('platform.') || k.key.startsWith('risk.'))).toBe(false);
    expect(items.find(k => k.key === 'dues.outstanding_paise')).toEqual({
      key: 'dues.outstanding_paise',
      label: 'Outstanding dues',
      unit: 'PAISE',
      definition: 'Outstanding of all open invoices',
      drill: { type: 'REPORT', reportKey: 'finance.ageing_by_unit', params: { asOf: 'TODAY' } },
      anomaly: true,
      dimensions: ['building'],
      value: 3000,
      asOf: TODAY,
    });
    expect(items.find(k => k.key === 'issues.p1_open')).toMatchObject({
      value: null,
      asOf: null,
      anomaly: false,
      dimensions: [],
    });
    // facility manager: no finance KPIs
    const fm = (await P.m.facility_manager.c('get', '/dashboards/kpis')).body.data as { key: string }[];
    expect(fm.some(k => k.key.startsWith('collection.') || k.key.startsWith('dues.'))).toBe(false);
    expect(fm.some(k => k.key === 'issues.open')).toBe(true);
    // Starter: kpi_registry on, plan-gated KPIs hidden, anomaly flags off (Premium only)
    const st = (await S.m.chairman.c('get', '/dashboards/kpis')).body.data as {
      key: string;
      anomaly: boolean;
      value: number;
    }[];
    expect(st.map(k => k.key)).not.toContain('visitors.entries');
    expect(st.map(k => k.key)).not.toContain('staff.present');
    expect(st.find(k => k.key === 'dues.outstanding_paise')).toMatchObject({ anomaly: false, value: 42 });
  });

  it('trend: ascending points of the window, own society only, anomaly through the 24.5 seam on Premium', async () => {
    await makeSnapshots(
      P.sid,
      'dues.outstanding_paise',
      series(100, i => 100 + i),
      { unit: 'PAISE' },
    );
    await makeSnapshots(
      S.sid,
      'dues.outstanding_paise',
      series(100, () => 9),
      { unit: 'PAISE' },
    );
    let seen: { date: string }[] = [];
    setReportsSeams({
      anomalyOf: (_k, pts) => {
        seen = pts;
        return {
          flagged: true,
          zScore: '2.31',
          text: 'Outstanding dues is ₹4.2 L above its 6-month average',
        };
      },
    });
    const r = await P.m.treasurer.c('get', '/dashboards/kpis/dues.outstanding_paise/trend', undefined, {
      query: { days: '30' },
    });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body.data).toMatchObject({
      kpiKey: 'dues.outstanding_paise',
      unit: 'PAISE',
      dimensionKey: 'ALL',
    });
    const pts = r.body.data.points as { date: string; value: number }[];
    expect(pts).toHaveLength(30);
    expect(pts[0]).toEqual({ date: daysBack(29), value: 170 });
    expect(pts[29]).toEqual({ date: TODAY, value: 199 });
    expect(r.body.data.anomaly).toEqual({
      flagged: true,
      zScore: '2.31',
      text: 'Outstanding dues is ₹4.2 L above its 6-month average',
    });
    expect(seen).toHaveLength(100); // the 180-day window holds all 100 points
    // default 90 days
    const d90 = await P.m.treasurer.c('get', '/dashboards/kpis/dues.outstanding_paise/trend');
    expect(d90.body.data.points).toHaveLength(90);
    // Starter: same seam, no flag (BR-24-42); its own series only
    const st = await S.m.chairman.c('get', '/dashboards/kpis/dues.outstanding_paise/trend');
    expect(st.body.data.anomaly).toBeNull();
    expect(new Set((st.body.data.points as { value: number }[]).map(p => p.value))).toEqual(new Set([9]));
    // KPI with anomaly = no
    await makeSnapshots(
      P.sid,
      'issues.p1_open',
      series(5, () => 1),
    );
    const p1 = await P.m.treasurer.c('get', '/dashboards/kpis/issues.p1_open/trend');
    expect(p1.body.data.anomaly).toBeNull();
    expect(p1.body.data.points).toHaveLength(5);
  });

  it('trend: building dimension of the society; 400 for unit:*, other buildings, bad days; 404 KPI_NOT_FOUND; 402', async () => {
    const dim = `building:${P.buildingIds.A}`;
    await makeSnapshots(
      P.sid,
      'issues.open',
      series(3, () => 4),
      { dimensionKey: dim },
    );
    await makeSnapshots(
      P.sid,
      'issues.open',
      series(3, () => 9),
    );
    const t = (
      w: ReportsWorld,
      role: keyof ReportsWorld['m'],
      key: string,
      query: Record<string, string> = {},
    ) => w.m[role].c('get', `/dashboards/kpis/${key}/trend`, undefined, { query });
    const b = await t(P, 'chairman', 'issues.open', { dimensionKey: dim });
    expect(b.status).toBe(200);
    expect(b.body.data).toMatchObject({ dimensionKey: dim, anomaly: null });
    expect((b.body.data.points as { value: number }[]).map(p => p.value)).toEqual([4, 4, 4]);
    for (const query of <Record<string, string>[]>[
      { dimensionKey: `unit:${P.unitIds[0]}` },
      { dimensionKey: `building:${S.buildingIds.A}` }, // another society's building
      { days: '31' },
      { days: 'x' },
      { other: '1' },
    ]) {
      const r = await t(P, 'chairman', 'issues.open', query);
      expect([JSON.stringify(query), r.status, r.body.code]).toEqual([
        JSON.stringify(query),
        400,
        'VALIDATION_FAILED',
      ]);
    }
    for (const key of ['nope.unknown', 'risk.default_score', 'platform.mrr_paise']) {
      const r = await t(P, 'chairman', key);
      expect([key, r.status, r.body.code]).toEqual([key, 404, 'KPI_NOT_FOUND']);
    }
    // not visible: facility manager lacks finance.billing.view
    const fm = await t(P, 'facility_manager', 'dues.outstanding_paise');
    expect([fm.status, fm.body.code]).toEqual([404, 'KPI_NOT_FOUND']);
    // KPI feature not in the plan
    const st = await t(S, 'chairman', 'visitors.entries');
    expect([st.status, st.body.code]).toEqual([402, 'FEATURE_NOT_IN_PLAN']);
    expect((await t(S, 'chairman', 'issues.open')).status).toBe(200);
  });

  it('kpi routes need dashboard.today.view (403) and a session (401)', async () => {
    const restore = await revoke(P, 'auditor', ['dashboard.today.view']);
    try {
      for (const p of ['/dashboards/today', '/dashboards/kpis', '/dashboards/kpis/issues.open/trend']) {
        const r = await P.m.auditor.c('get', p);
        expect([p, r.status, r.body.code]).toEqual([p, 403, 'PERMISSION_DENIED']);
      }
    } finally {
      await restore();
    }
    expect((await call('get', '/dashboards/kpis', undefined, { app: 'ADMIN' })).status).toBe(401);
  });
});

describe('snapshot jobs (BR-24-39, 40, 41)', () => {
  it('reports:kpi-snapshot writes every society KPI plus building rows; a failing source skips only its KPIs', async () => {
    setNow('2026-10-30T18:20:00Z'); // 23:50 IST
    const ran = await runReportsJob(JOBS.kpiSnapshot, { societyId: P.sid });
    expect(ran).toEqual([P.sid]);
    const rows = await KpiSnapshot.findAll({ where: { societyId: P.sid } });
    expect(new Set(rows.map(r => String(r.snapshotDate)))).toEqual(new Set([TODAY]));
    const all = rows.filter(r => r.dimensionKey === 'ALL').map(r => r.kpiKey);
    // efficiency is null with nothing billed: not stored (5.5)
    expect(all.sort()).toEqual(
      SOCIETY_SNAPSHOT_KEYS.filter(k => k !== 'collection.month_efficiency_bp').sort(),
    );
    expect(rows.find(r => r.kpiKey === 'units.total')!.valueInt).toBe(3);
    expect(rows.find(r => r.kpiKey === 'occupancy.vacant_units' && r.dimensionKey === 'ALL')!.valueInt).toBe(
      3,
    );
    const bld = rows
      .filter(r => r.dimensionKey !== 'ALL')
      .map(r => `${r.kpiKey}|${r.dimensionKey}|${r.valueInt}`);
    const A = P.buildingIds.A;
    const B = P.buildingIds.B;
    expect(bld.sort()).toEqual(
      [
        `dues.outstanding_paise|building:${A}|0`,
        `dues.outstanding_paise|building:${B}|0`,
        `issues.open|building:${A}|0`,
        `issues.open|building:${B}|0`,
        `occupancy.vacant_units|building:${A}|2`,
        `occupancy.vacant_units|building:${B}|1`,
      ].sort(),
    );
    expect(rows.every(r => r.scope === 'SOCIETY')).toBe(true);

    // a reader that fails is skipped and logged; the others still write
    await KpiSnapshot.destroy({ where: {} });
    setReaders({
      helpdeskReports: {
        openCounts: async () => {
          throw new Error('helpdesk down');
        },
      },
    });
    const res = await computeSocietyKpis(P.sid, TODAY);
    expect(res.skipped).toEqual(['helpdesk']);
    expect(res.rows.some(r => r.kpiKey.startsWith('issues.'))).toBe(false);
    expect(res.rows.some(r => r.kpiKey === 'units.total')).toBe(true);
  });

  it('T24-50 a second run on the same local date overwrites (one row per key, second value kept)', async () => {
    let units = 3;
    setReaders({ units: { count: async () => units } });
    await snapshotSociety(P.sid);
    const n1 = await KpiSnapshot.count({ where: { societyId: P.sid } });
    units = 11;
    await snapshotSociety(P.sid);
    expect(await KpiSnapshot.count({ where: { societyId: P.sid } })).toBe(n1);
    const rows = await KpiSnapshot.findAll({ where: { societyId: P.sid, kpiKey: 'units.total' } });
    expect(rows.map(r => r.valueInt)).toEqual([11]);
  });

  it('the snapshot job skips suspended societies; the platform job writes yesterday platform rows only', async () => {
    try {
      await Society.update(lifecycleColumns('SUSPENDED') as never, { where: { id: S.sid } });
      expect(await runReportsJob(JOBS.kpiSnapshot, { societyId: S.sid })).toEqual([]);
    } finally {
      await Society.update(lifecycleColumns('ACTIVE') as never, { where: { id: S.sid } });
      await invalidateSociety(S.sid);
    }
    setNow('2026-10-30T19:00:00Z'); // 00:30 IST on the 31st
    setReaders({
      platformBilling: {
        getMrrSummary: async () => ({ mrrPaise: 42_000, previousMrrPaise: 0, netChangePaise: 0 }),
      },
    });
    expect(await runReportsJob(JOBS.kpiSnapshotPlatform)).toEqual([0]);
    const rows = await KpiSnapshot.findAll({ order: [['kpiKey', 'ASC']] });
    expect(rows.map(r => [r.scope, r.societyId, String(r.snapshotDate), r.kpiKey, r.unit])).toEqual([
      ['PLATFORM', null, TODAY, 'platform.active_societies', 'COUNT'],
      ['PLATFORM', null, TODAY, 'platform.mrr_paise', 'PAISE'],
    ]);
    expect(rows[0]!.valueInt).toBe(await Society.count({ where: { status: ['ACTIVE', 'PAST_DUE'] } }));
    expect(rows[1]!.valueInt).toBe(42000);
    expect(await kpiSnapshots.series('platform.mrr_paise', 30)).toEqual([{ date: TODAY, value: 42000 }]);
  });

  it('reports:kpi-retention deletes rows past 400 days (35 for unit rows) on Sundays only', async () => {
    const SUN = '2026-11-01';
    const old = { date: daysBack(401, SUN), value: 1 };
    const kept = { date: daysBack(399, SUN), value: 1 };
    await makeSnapshots(P.sid, 'issues.open', [old, kept]);
    await makeSnapshots(P.sid, 'issues.open', [old, kept], { dimensionKey: `building:${P.buildingIds.A}` });
    await makeSnapshots(
      P.sid,
      'risk.default_score',
      [
        { date: daysBack(36, SUN), value: 10 },
        { date: daysBack(34, SUN), value: 10 },
      ],
      { dimensionKey: `unit:${P.unitIds[0]}` },
    );
    await runReportsJob(JOBS.kpiRetention); // Friday: nothing
    expect(await KpiSnapshot.count()).toBe(6);
    setNow('2026-11-01T00:00:00Z'); // Sunday 05:30 IST
    await runReportsJob(JOBS.kpiRetention);
    const left = await KpiSnapshot.findAll({ order: [['id', 'ASC']] });
    expect(left.map(r => `${r.dimensionKey}|${r.snapshotDate}`).sort()).toEqual(
      [
        `ALL|${daysBack(399, SUN)}`,
        `building:${P.buildingIds.A}|${daysBack(399, SUN)}`,
        `unit:${P.unitIds[0]}|${daysBack(34, SUN)}`,
      ].sort(),
    );
    expect(await purgeOldSnapshots(undefined, { force: true })).toBe(0); // idempotent
  });

  it('section 16 seed: 90 days per KPI ending today, latest value real, idempotent', async () => {
    setReaders({ units: { count: async () => 3 } });
    const n = await seedSocietySnapshots(P.sid);
    const keyCount = (await computeSocietyKpis(P.sid, TODAY)).rows.length;
    expect(n).toBe(keyCount * SEED_DAYS);
    expect(await KpiSnapshot.count({ where: { societyId: P.sid } })).toBe(n);
    expect(await seedSocietySnapshots(P.sid)).toBe(n);
    expect(await KpiSnapshot.count({ where: { societyId: P.sid } })).toBe(n);
    const dates = await KpiSnapshot.findAll({
      where: { societyId: P.sid, kpiKey: 'units.total' },
      order: [['snapshotDate', 'ASC']],
    });
    expect(String(dates[0]!.snapshotDate)).toBe(daysBack(89));
    expect(dates.every(d => d.valueInt === 3)).toBe(true);
    expect(historyValue(1000, 0, 'dues.outstanding_paise')).toBe(1000);
    for (let d = 1; d < SEED_DAYS; d += 1) {
      const v = historyValue(1000, d, 'dues.outstanding_paise');
      expect(v).toBeGreaterThanOrEqual(940);
      expect(v).toBeLessThanOrEqual(1060);
    }
  });

  it('helpdeskReports.openByBuilding (module 15 reader added by 24.1) is scoped to the society', async () => {
    expect(await helpdeskReports.openByBuilding(P.sid)).toEqual(new Map());
  });
});

describe('GET /platform/kpis/trend (8.10, T24-57)', () => {
  it('403 for a society user and for a platform user without platform.dashboard.view; series for holders', async () => {
    await makeSnapshots(
      null,
      'platform.active_societies',
      series(3, i => 10 + i),
    );
    await makeSnapshots(
      P.sid,
      'units.total',
      series(3, () => 3),
    );
    const society = await P.m.chairman.c('get', '/platform/kpis/trend', undefined, {
      query: { kpiKey: 'platform.active_societies' },
    });
    expect(society.status).toBe(403);

    const admin = await platformAs('super_admin');
    const ok = await admin.c('get', '/platform/kpis/trend', undefined, {
      query: { kpiKey: 'platform.active_societies', days: '30' },
    });
    expect(ok.status, JSON.stringify(ok.body)).toBe(200);
    expect(ok.body.data).toEqual({
      kpiKey: 'platform.active_societies',
      unit: 'COUNT',
      points: series(3, i => 10 + i),
    });
    for (const query of [{ kpiKey: 'units.total' }, { kpiKey: 'dues.outstanding_paise' }]) {
      const r = await admin.c('get', '/platform/kpis/trend', undefined, { query });
      expect([r.status, r.body.code]).toEqual([404, 'KPI_NOT_FOUND']);
    }
    for (const query of <Record<string, string>[]>[
      {},
      { kpiKey: 'platform.mrr_paise', days: '7' },
      { kpiKey: 'Bad Key' },
    ]) {
      const r = await admin.c('get', '/platform/kpis/trend', undefined, { query });
      expect([r.status, r.body.code]).toEqual([400, 'VALIDATION_FAILED']);
    }

    const support = await platformAs('platform_support');
    const perm = (await Permission.findOne({ where: { key: 'platform.dashboard.view' } }))!;
    const role = (await Role.findOne({ where: { societyId: null, key: 'platform_support' } }))!;
    await RolePermission.destroy({ where: { roleId: role.id!, permissionId: perm.id! } });
    await flushAcl();
    try {
      const r = await support.c('get', '/platform/kpis/trend', undefined, {
        query: { kpiKey: 'platform.mrr_paise' },
      });
      expect([r.status, r.body.code]).toEqual([403, 'PERMISSION_DENIED']);
    } finally {
      await RolePermission.create({ roleId: role.id!, permissionId: perm.id! } as never);
      await flushAcl();
    }
  });
});
