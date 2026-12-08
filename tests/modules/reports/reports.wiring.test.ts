import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { QueryTypes } from 'sequelize';
import { closeDb, KpiSnapshot, ScheduledReport, sequelize } from '../../../src/models';
import { kv } from '../../../src/lib/kv';
import { listRoutes } from '../../../src/modules/access-control/access-control.registry';
import { exportProviders } from '../../../src/modules/societies/societies.exports';
import { purgeHandlerList } from '../../../src/modules/societies/societies.purge';
import { gatePorts } from '../../../src/modules/gate/gate.ports';
import { getUsage } from '../../../src/modules/subscriptions/entitlements.service';
import { ENT, KV, LIMIT_SCHEDULES, PERM } from '../../../src/modules/reports/reports.constants';
import { REPORT_META, registeredReportKeys } from '../../../src/modules/reports/reports.registry';
import { REPORTS_TABLES } from '../../../src/modules/reports/reports.exports-provider';
import { purgeReports } from '../../../src/modules/reports/reports.purge';
import { upsertKpiSnapshots } from '../../../src/modules/reports/reports.snapshots-store';
import { touchFromAudit, wireReportsPorts } from '../../../src/modules/reports/reports.wire';
import { jobMayRun, runReportsJob, setJobSlot } from '../../../src/modules/reports/reports.jobs';
import { JOBS } from '../../../src/modules/reports/reports.constants';
import { app } from '../../helpers/auth';
import {
  makeSavedReport,
  makeSchedule,
  makeSnapshots,
  reportsWorld,
  resetReports,
  type ReportsWorld,
} from '../../helpers/reports';

afterAll(closeDb);

const dbError = async (p: Promise<unknown>): Promise<string> => {
  try {
    await p;
  } catch (e) {
    const err = e as { name: string; original?: { code?: string }; parent?: { code?: string } };
    return err.original?.code ?? err.parent?.code ?? err.name;
  }
  return 'OK';
};
const ours = (p: string) =>
  p.startsWith('/reports') || p.startsWith('/dashboards/') || p === '/platform/kpis/trend';
const IDEM = { 'Idempotency-Key': '00000000-0000-4000-8000-000000000024' };
const tick = () => new Promise(r => setTimeout(r, 20));

describe('module 24 foundation wiring', () => {
  let w: ReportsWorld;
  beforeAll(async () => {
    await resetReports();
    w = await reportsWorld('PREMIUM');
  }, 180_000);

  it('section 7: the three tables, their CHECKs, the generated scope column and the unique keys', async () => {
    const rows = await sequelize.query<{ t: string }>(
      'SELECT TABLE_NAME AS t FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME IN (?)',
      { replacements: [[...REPORTS_TABLES]], type: QueryTypes.SELECT },
    );
    expect(rows.map(r => r.t).sort()).toEqual([...REPORTS_TABLES].sort());
    const checks = await sequelize.query<{ n: number }>(
      "SELECT COUNT(*) AS n FROM information_schema.TABLE_CONSTRAINTS WHERE TABLE_SCHEMA = DATABASE() AND CONSTRAINT_TYPE = 'CHECK' AND TABLE_NAME IN (?)",
      { replacements: [[...REPORTS_TABLES]], type: QueryTypes.SELECT },
    );
    expect(Number(checks[0]!.n)).toBeGreaterThan(15);
    const gen = await sequelize.query<{ c: string }>(
      "SELECT CONCAT(TABLE_NAME, '.', COLUMN_NAME) AS c FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND EXTRA LIKE '%GENERATED%' AND TABLE_NAME IN (?)",
      { replacements: [[...REPORTS_TABLES]], type: QueryTypes.SELECT },
    );
    expect(gen.map(g => g.c)).toEqual(['kpi_snapshots.scopeSocietyId']);

    const chair = w.m.chairman.userId;
    const saved = await makeSavedReport(w.sid, chair, { name: 'Defaulters 90' });
    expect(await dbError(makeSavedReport(w.sid, chair, { name: 'Defaulters 90' }))).toBe('ER_DUP_ENTRY');
    await makeSavedReport(w.sid, chair, {
      name: 'Shared',
      visibility: 'SHARED',
      sharedRoleKeys: ['treasurer'],
    });
    // SHARED needs roles, PRIVATE has none
    expect(await dbError(saved.update({ visibility: 'SHARED' } as never))).toBe(
      'ER_CHECK_CONSTRAINT_VIOLATED',
    );
    const sched = await makeSchedule(w.sid, chair, { frequency: 'WEEKLY', dayOfWeek: 1 });
    expect(await dbError(ScheduledReport.update({ dayOfWeek: null }, { where: { id: sched.id } }))).toBe(
      'ER_CHECK_CONSTRAINT_VIOLATED',
    );
    expect(await dbError(ScheduledReport.update({ timeOfDay: '25:00' }, { where: { id: sched.id } }))).toBe(
      'ER_CHECK_CONSTRAINT_VIOLATED',
    );
    expect(
      await dbError(ScheduledReport.update({ consecutiveFailures: 4 } as never, { where: { id: sched.id } })),
    ).toBe('ER_CHECK_CONSTRAINT_VIOLATED');
    await makeSchedule(w.sid, chair, { frequency: 'MONTHLY', dayOfMonth: 28, status: 'PAUSED' });

    // kpi upsert is idempotent on (scope society, date, key, dimension); platform rows use scopeSocietyId 0
    const row = {
      scope: 'SOCIETY' as const,
      societyId: w.sid,
      snapshotDate: '2026-10-29',
      kpiKey: 'issues.open',
      dimensionKey: 'ALL',
      valueInt: 5,
      unit: 'COUNT' as const,
    };
    await upsertKpiSnapshots([row]);
    await upsertKpiSnapshots([{ ...row, valueInt: 7 }]);
    const snaps = await KpiSnapshot.findAll({ where: { societyId: w.sid, kpiKey: 'issues.open' } });
    expect(snaps.map(s => Number(s.valueInt))).toEqual([7]);
    await makeSnapshots(null, 'platform.active_societies', [{ date: '2026-10-29', value: 3 }]);
    expect(
      await dbError(makeSnapshots(null, 'platform.active_societies', [{ date: '2026-10-29', value: 4 }])),
    ).toBe('ER_DUP_ENTRY');
    expect(await dbError(makeSnapshots(w.sid, 'Bad Key', [{ date: '2026-10-29', value: 1 }]))).toBe(
      'ER_CHECK_CONSTRAINT_VIOLATED',
    );
    const [gen0] = await sequelize.query<{ s: number }>(
      "SELECT scopeSocietyId AS s FROM kpi_snapshots WHERE kpiKey = 'platform.active_societies' LIMIT 1",
      { type: QueryTypes.SELECT },
    );
    expect(Number(gen0!.s)).toBe(0);
  });

  it('routes: 26 module 24 routes (25 society + platform 8.10) with the chain of section 8', async () => {
    const routes = listRoutes(app).filter(r => ours(r.path));
    expect(routes.length).toBe(26);
    const find = (m: string, p: string) => routes.find(r => r.method === m && r.path === p)!;
    for (const r of routes) {
      const id = `${r.method} ${r.path}`;
      if (r.path === '/platform/kpis/trend') {
        expect([r.kind, r.permissions]).toEqual(['platform', [PERM.platformDashboardView]]);
        continue;
      }
      expect(r.kind, id).toBe('society');
      expect(r.permissions.length, id).toBeGreaterThan(0);
      // download-url: view on the route (BR-24-31/32 recipients); the requester's export right is checked in the service
      if (r.path === '/reports/exports/:jobId/download-url')
        expect(r.permissions, id).toEqual([PERM.reportsView]);
      else if (r.path.startsWith('/reports/schedules') || /\/(export|cancel)$/.test(r.path))
        expect(r.permissions, id).toContain(PERM.reportsExport);
      // Today, catalogue (locked entries), saved reports and reconciliation have no static key; :reportKey routes check theirs in reportAccess
      const noStatic = [
        '/dashboards/today',
        '/reports/catalogue',
        '/reports/reconciliation',
        '/reports/:reportKey',
        '/reports/:reportKey/run',
      ];
      if (!noStatic.includes(r.path) && !r.path.startsWith('/reports/saved'))
        expect(r.features.length, id).toBeGreaterThan(0);
    }
    expect(find('GET', '/dashboards/today').permissions).toEqual([PERM.todayView]);
    expect(find('GET', '/reports/exports').permissions).toEqual([PERM.reportsView]); // own jobs list (8.6)
    expect(find('GET', '/reports/reconciliation').permissions).toEqual([PERM.reportsView, PERM.accountsView]);
    for (const [m, p] of [
      ['POST', '/reports/saved'],
      ['POST', '/reports/schedules'],
      ['POST', '/reports/schedules/:id/run-now'],
      ['POST', '/reports/:reportKey/export'],
    ])
      expect(find(m!, p!).idempotent, p).toBe(true);
    // 13: export and download-url are not reachable under a support grant; export and cancel stay open while SUSPENDED
    expect(find('POST', '/reports/:reportKey/export')).toMatchObject({
      noSupportAccess: true,
      allowWhenSuspended: true,
    });
    expect(find('GET', '/reports/exports/:jobId/download-url').noSupportAccess).toBe(true);
    expect(find('POST', '/reports/exports/:jobId/cancel').allowWhenSuspended).toBe(true);
    expect(find('GET', '/reports/schedules').features).toEqual([ENT.scheduledEmails]);
    expect(find('GET', '/dashboards/kpis').features).toEqual([ENT.kpiRegistry]);
  });

  it('no module 24 route answers 501: every report key has a definition and every literal GET path is implemented', async () => {
    expect(registeredReportKeys().sort()).toEqual(REPORT_META.map(m => m.key).sort());
    const c = w.m.chairman.c;
    const literal = listRoutes(app).filter(r => ours(r.path) && r.method === 'GET' && !r.path.includes(':'));
    expect(literal.length).toBeGreaterThan(0);
    for (const r of literal) {
      if (r.path.startsWith('/platform')) continue; // platform route: tests/modules/reports/reports.dashboard.test.ts
      const res = await c('get', r.path);
      expect([r.path, res.status]).toEqual([r.path, 200]);
    }
    // every report's definition and run answer (no 501); literal paths are not swallowed by :reportKey
    for (const m of REPORT_META) {
      const d = await c('get', `/reports/${m.key}`);
      expect(d.status, m.key).not.toBe(501);
      if (!m.runnable) continue;
      const run = await c('get', `/reports/${m.key}/run`);
      expect(run.status, m.key).not.toBe(501);
    }
    const rec = await c('get', '/reports/reconciliation');
    expect([rec.status, rec.body.data.overall]).toEqual([200, 'PASS']);
  });

  it('reportAccess: unknown key 404, missing source permission 403, plan 402; piiClass is never accepted', async () => {
    const chair = w.m.chairman.c;
    const nf = await chair('get', '/reports/nope.nothing');
    expect([nf.status, nf.body.code]).toEqual([404, 'REPORT_NOT_FOUND']);
    // the accountant runs reports but has no security.visitors.view (ROLES 3.3)
    const denied = await w.m.accountant.c('get', '/reports/security.visitor_log');
    expect([denied.status, denied.body.code]).toEqual([403, 'PERMISSION_DENIED']);
    const pii = await chair('get', '/reports/finance.defaulters/run?piiClass=unmasked');
    expect([pii.status, pii.body.code]).toEqual([400, 'VALIDATION_FAILED']);
    // the Facility Manager views reports but has no reports.reports.export (403 before validation)
    const fm = await w.m.facility_manager.c(
      'post',
      '/reports/finance.defaulters/export',
      { format: 'CSV' },
      {
        headers: IDEM,
      },
    );
    expect([fm.status, fm.body.code]).toEqual([403, 'PERMISSION_DENIED']);

    const starter = await reportsWorld('STARTER', 'Starter CHS', ['chairman']);
    const sec = await starter.m.chairman.c('get', '/reports/security.visitor_log');
    expect([sec.status, sec.body.code]).toEqual([402, 'FEATURE_NOT_IN_PLAN']);
    const sch = await starter.m.chairman.c('get', '/reports/schedules');
    expect([sch.status, sch.body.code]).toEqual([402, 'FEATURE_NOT_IN_PLAN']);
  });

  it('section 9.4: export provider, purge handler (order 190, own society only), usage provider, jobs', async () => {
    expect(
      exportProviders()
        .find(p => p.module === 'reports')
        ?.tables.map(t => t.name),
    ).toEqual([...REPORTS_TABLES]);
    expect(purgeHandlerList().find(h => h.module === 'reports')?.order).toBe(190);
    expect((await getUsage(w.sid, LIMIT_SCHEDULES as never)).used).toBeGreaterThanOrEqual(0);

    const other = await reportsWorld('PREMIUM', 'Other CHS');
    const ou = other.m.chairman.userId;
    const saved = await makeSavedReport(other.sid, ou);
    await makeSchedule(other.sid, ou);
    await ScheduledReport.update({ savedReportId: saved.id } as never, { where: { societyId: other.sid } });
    await makeSnapshots(other.sid, 'issues.open', [{ date: '2026-10-29', value: 2 }]);
    const before = await ScheduledReport.count({ where: { societyId: w.sid } });
    const out = await purgeReports(other.sid);
    expect(out).toEqual({ deleted: 3, anonymised: 0 });
    expect(await ScheduledReport.count({ where: { societyId: other.sid } })).toBe(0);
    expect(await ScheduledReport.count({ where: { societyId: w.sid } })).toBe(before);

    expect(await jobMayRun(w.sid, JOBS.kpiSnapshot)).toBe(true);
    const seen: number[] = [];
    setJobSlot(JOBS.reconcile, async sid => void seen.push(sid));
    await runReportsJob(JOBS.reconcile, { societyId: w.sid });
    expect(seen).toEqual([w.sid]);
  });

  it('wireReportsPorts: owner ports and the audit hook bump the domain counter (BR-24-35)', async () => {
    wireReportsPorts();
    const get = (d: string) => kv().counterGet(KV.version(w.sid, d as never));
    const g0 = await get('gate');
    gatePorts().reportsCache.touch(w.sid, 'gate');
    await tick();
    expect(await get('gate')).toBe(g0 + 1);
    const n0 = await get('notices');
    touchFromAudit({ societyId: w.sid, action: 'communication.notice.publish' });
    touchFromAudit({ societyId: w.sid, action: 'gate.visitor.entry' });
    await tick();
    expect(await get('notices')).toBe(n0 + 1);
  });
});
