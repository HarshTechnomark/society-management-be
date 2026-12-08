import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { closeDb } from '../../../src/models';
import { drainQueues } from '../../../src/lib/queue';
import { setReaders } from '../../../src/modules/reports/reports.readers';
import { REPORT_META } from '../../../src/modules/reports/reports.registry';
import { readAll, validateParams } from '../../../src/modules/reports/reports.runner.service';
import { reportsWorld, resetReports } from '../../helpers/reports';

/**
 * Integration (24.2 runner + 24.3 definitions): every ops / security report runs over HTTP through the real runner and real readers,
 * and a view's own `columns` (ops.helpdesk_sla view=monthly) drive the response columns and the `readAll` seam (README 4.2 rule
 * `result.columns ?? def.columns`).
 */
afterAll(async () => {
  await drainQueues();
  await closeDb();
});
beforeEach(async () => {
  await resetReports();
});

const KEYS = REPORT_META.filter(m => m.part === '24.3').map(m => m.key);

describe('24.3 reports through the 24.2 runner (HTTP)', () => {
  it('every ops.* and security.* report answers 200 with the run envelope on a Premium society', async () => {
    const w = await reportsWorld('PREMIUM', 'Ops Run CHS', ['chairman']);
    expect(KEYS).toHaveLength(11);
    for (const key of KEYS) {
      const res = await w.m.chairman.c('get', `/reports/${key}/run`);
      expect([key, res.status]).toEqual([key, 200]);
      expect(res.body.data).toMatchObject({ reportKey: key, freshness: { mode: expect.any(String) } });
      expect(Array.isArray(res.body.data.rows)).toBe(true);
      expect(res.body.data.columns.length).toBeGreaterThan(0);
      for (const row of res.body.data.rows as Record<string, unknown>[])
        for (const c of res.body.data.columns as { key: string }[])
          expect(c.key in row, `${key}.${c.key}`).toBe(true);
    }
  });

  it('ops.helpdesk_sla view=monthly answers with the view columns; summary keeps the definition columns', async () => {
    const w = await reportsWorld('PREMIUM', 'Helpdesk View CHS', ['chairman']);
    const monthly = vi.fn(async () => [
      { month: '2026-09', created: 3, resolved: 2, resolutionMetPct: 66.7, csatAvg: 4.5 },
      { month: '2026-10', created: 5, resolved: 4, resolutionMetPct: 75, csatAvg: null },
    ]);
    setReaders({ helpdeskReports: { monthly: monthly as never } });
    const res = await w.m.chairman.c('get', '/reports/ops.helpdesk_sla/run?view=monthly&preset=THIS_FY');
    expect(res.status).toBe(200);
    expect(res.body.data.columns.map((c: { key: string }) => c.key)).toEqual([
      'month',
      'created',
      'resolved',
      'resolutionMetPct',
      'csatAvg',
    ]);
    expect(res.body.data.rows.map((r: { month: string }) => r.month)).toEqual(['2026-09', '2026-10']);

    const summary = await w.m.chairman.c('get', '/reports/ops.helpdesk_sla/run');
    expect(summary.status).toBe(200);
    expect(summary.body.data.columns.map((c: { key: string }) => c.key)).not.toContain('month');

    // readAll (exports) carries the view columns too
    const v = await validateParams(
      w.m.chairman.ctx,
      'ops.helpdesk_sla',
      { params: { view: 'monthly', preset: 'THIS_FY' } },
      'export',
    );
    const all = await readAll(w.m.chairman.ctx, 'ops.helpdesk_sla', v, {
      piiClass: 'masked',
      deadlineMs: 5_000,
    });
    expect(all.columns?.map(c => c.key)).toContain('month');
    expect(all.rows).toHaveLength(2);
  });

  it('a Starter society gets 402 FEATURE_NOT_IN_PLAN on every non-Starter ops / security report', async () => {
    const w = await reportsWorld('STARTER', 'Ops Starter CHS', ['chairman']);
    const locked = REPORT_META.filter(m => m.part === '24.3' && m.plan !== 'STARTER');
    expect(locked.length).toBeGreaterThan(0);
    for (const m of locked) {
      const res = await w.m.chairman.c('get', `/reports/${m.key}/run`);
      expect([m.key, res.status, res.body.code]).toEqual([m.key, 402, 'FEATURE_NOT_IN_PLAN']);
    }
  });
});
