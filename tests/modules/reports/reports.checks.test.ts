import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { AuditLog, closeDb } from '../../../src/models';
import { logger } from '../../../src/lib/logger';
import { setNow } from '../../../src/lib/clock';
import { call } from '../../helpers/auth';
import { setNotifyEngine } from '../../../src/lib/notify';
import { resetRateLimits } from '../../../src/middlewares/rateLimit.middleware';
import { ENT, JOBS, NOTIFY } from '../../../src/modules/reports/reports.constants';
import { runReportsJob } from '../../../src/modules/reports/reports.jobs';
import {
  ReportsTimeoutError,
  resetReaders,
  setReaders,
  readers,
} from '../../../src/modules/reports/reports.readers';
import {
  CHECKS,
  reconcileJob,
  setReconcileRunMs,
  setRecheckDelayMs,
} from '../../../src/modules/reports/reports.checks.service';
import { reportsWorld, resetReports, type ReportsWorld } from '../../helpers/reports';

/**
 * Part 24.5 route 25 (8.9) and the nightly `reports:reconcile` (T24-38) on a society with empty books (every side 0 → PASS); FAIL, ERROR,
 * SKIPPED and the two-pass rule are driven through `setReaders` (README section 3). The real-books cases T24-30…37 are in
 * `reports.checks.books.test.ts`.
 */
afterAll(closeDb);

const realBalance = readers().balance.get;
/** Society balance of one society off by `by` paise (the other societies read the real one). */
const skewBalance = (sid: number, by: number, times = Infinity) => {
  let left = times;
  setReaders({
    balance: {
      get: async (id: number) => {
        const b = await realBalance(id);
        if (id !== sid || left-- <= 0) return b;
        return { ...b, totalPaise: b.totalPaise + by, inBankPaise: b.inBankPaise + by };
      },
    },
  });
};

describe('GET /reports/reconciliation (8.9)', () => {
  let w: ReportsWorld;
  let other: ReportsWorld;
  beforeAll(async () => {
    await resetReports();
    w = await reportsWorld('PREMIUM');
    other = await reportsWorld('STANDARD', 'Other CHS', ['chairman', 'treasurer']);
  }, 180_000);
  beforeEach(async () => {
    resetReaders();
    await resetRateLimits();
    setRecheckDelayMs(20);
  });
  afterEach(() => {
    setRecheckDelayMs(null);
    setReconcileRunMs(null);
  });

  it('PASS on agreeing books: R1–R9 in order with owners, report links and the compared figures', async () => {
    const res = await w.m.treasurer.c('get', '/reports/reconciliation');
    expect(res.status).toBe(200);
    const d = res.body.data;
    expect(d.overall).toBe('PASS');
    expect(d.asOf).toBe('2026-10-30');
    expect(typeof d.generatedAt).toBe('string');
    expect(d.checks.map((c: { id: string }) => c.id)).toEqual([
      'R1',
      'R2',
      'R3',
      'R4',
      'R5',
      'R6',
      'R7',
      'R8',
      'R9',
    ]);
    for (const c of d.checks) {
      expect(['PASS', 'SKIPPED']).toContain(c.status);
      expect(c.owners.left).toBeTruthy();
      expect(c.owners.right).toBeTruthy();
      if (c.status === 'PASS') expect([c.leftPaise, c.rightPaise, c.differencePaise]).toEqual([0, 0, 0]);
    }
    const r1 = d.checks[0];
    expect(r1).toMatchObject({
      name: 'Society balance equals money ledgers',
      reportKey: 'finance.trial_balance',
    });
    const r6 = d.checks.find((c: { id: string }) => c.id === 'R6');
    expect(r6.details.map((x: { bucket: string }) => x.bucket)).toEqual([
      '1_30',
      '31_60',
      '61_90',
      '91_plus',
    ]);
    const r9 = d.checks.find((c: { id: string }) => c.id === 'R9');
    expect(r9.details.map((x: { tile: string }) => x.tile)).toEqual([
      'collection.month_collected_paise',
      'dues.outstanding_paise',
      'issues.open',
    ]);
  });

  it('check filter (repeatable) keeps the R order; an unknown check is 400', async () => {
    const res = await w.m.chairman.c('get', '/reports/reconciliation?check=R6&check=R1');
    expect(res.body.data.checks.map((c: { id: string }) => c.id)).toEqual(['R1', 'R6']);
    const one = await w.m.chairman.c('get', '/reports/reconciliation?check=R3');
    expect(one.body.data.checks.map((c: { id: string }) => c.id)).toEqual(['R3']);
    const bad = await w.m.chairman.c('get', '/reports/reconciliation?check=R10');
    expect([bad.status, bad.body.code]).toEqual([400, 'VALIDATION_FAILED']);
    const extra = await w.m.chairman.c('get', '/reports/reconciliation?fresh=true');
    expect([extra.status, extra.body.code]).toEqual([400, 'VALIDATION_FAILED']);
  });

  it('401 without a session; 403 without finance.accounts.view (Facility Manager, Security Supervisor)', async () => {
    const anon = await call('get', '/reports/reconciliation');
    expect(anon.status).toBe(401);
    for (const role of ['facility_manager', 'security_supervisor'] as const) {
      const r = await w.m[role].c('get', '/reports/reconciliation');
      expect([role, r.status, r.body.code]).toEqual([role, 403, 'PERMISSION_DENIED']);
    }
  });

  it('FAIL after the second read: both amounts and the signed difference; overall FAIL', async () => {
    skewBalance(w.sid, 12_345);
    const res = await w.m.treasurer.c('get', '/reports/reconciliation?check=R1&check=R5');
    const [r1, r5] = res.body.data.checks;
    expect(res.body.data.overall).toBe('FAIL');
    expect(r1).toMatchObject({
      id: 'R1',
      status: 'FAIL',
      leftPaise: 12_345,
      rightPaise: 0,
      differencePaise: 12_345,
    });
    expect(r5).toMatchObject({
      id: 'R5',
      status: 'FAIL',
      leftPaise: 0,
      rightPaise: 12_345,
      differencePaise: -12_345,
    });
  });

  it('edge case 14: a difference that is gone on the second read 5 s later is not a FAIL (two-pass)', async () => {
    skewBalance(w.sid, 500, 1); // only the first balance read is off (a payment half posted)
    const res = await w.m.treasurer.c('get', '/reports/reconciliation?check=R1');
    expect(res.body.data.checks[0]).toMatchObject({ status: 'PASS', leftPaise: 0, differencePaise: 0 });
    expect(res.body.data.overall).toBe('PASS');
  });

  it('R1 also fails when the balance parts do not add up to the total (BALANCE_PARTS_MISMATCH)', async () => {
    setReaders({
      balance: { get: async (id: number) => ({ ...(await realBalance(id)), cashPaise: 7 }) },
    });
    const res = await w.m.treasurer.c('get', '/reports/reconciliation?check=R1');
    expect(res.body.data.checks[0]).toMatchObject({
      status: 'FAIL',
      reason: 'BALANCE_PARTS_MISMATCH',
      differencePaise: 0,
    });
  });

  it('a source error is ERROR (SOURCE_ERROR, REPORT_TIMEOUT) and counts as FAIL overall; other checks still run', async () => {
    setReaders({
      helpdeskReports: {
        openCounts: async () => {
          throw new Error('helpdesk down');
        },
      },
      cashBook: {
        monthlyTotals: async () => {
          throw new ReportsTimeoutError(10_000);
        },
      },
    });
    const res = await w.m.treasurer.c('get', '/reports/reconciliation');
    const by = Object.fromEntries(res.body.data.checks.map((c: { id: string }) => [c.id, c]));
    expect(by.R9).toMatchObject({ status: 'ERROR', reason: 'SOURCE_ERROR' });
    expect(by.R5).toMatchObject({ status: 'ERROR', reason: 'REPORT_TIMEOUT' });
    expect(by.R1.status).toBe('PASS');
    expect(res.body.data.overall).toBe('FAIL');
  });

  it('SKIPPED: a check whose plan feature is missing (FEATURE_NOT_IN_PLAN); 402 is never returned', async () => {
    const feature = CHECKS.R8.feature;
    CHECKS.R8.feature = ENT.defaultRiskScore; // a Premium key the STANDARD society lacks
    try {
      const res = await other.m.chairman.c('get', '/reports/reconciliation?check=R8&check=R1');
      expect(res.status).toBe(200);
      expect(res.body.data.checks[1]).toMatchObject({
        id: 'R8',
        status: 'SKIPPED',
        reason: 'FEATURE_NOT_IN_PLAN',
      });
      expect(res.body.data.checks[1].leftPaise).toBeUndefined();
      expect(res.body.data.overall).toBe('PASS');
    } finally {
      CHECKS.R8.feature = feature;
    }
  });

  it('R8 without any active fund is SKIPPED with NO_FUNDS', async () => {
    setReaders({ balance: { get: async (id: number) => ({ ...(await realBalance(id)), funds: [] }) } });
    const res = await w.m.treasurer.c('get', '/reports/reconciliation?check=R8');
    expect(res.body.data.checks[0]).toMatchObject({ status: 'SKIPPED', reason: 'NO_FUNDS' });
  });

  it('tenant isolation: only the caller society is read (another society off by 999 stays PASS)', async () => {
    skewBalance(other.sid, 999);
    const mine = await w.m.treasurer.c('get', '/reports/reconciliation?check=R1');
    expect(mine.body.data.checks[0].status).toBe('PASS');
    const theirs = await other.m.treasurer.c('get', '/reports/reconciliation?check=R1');
    expect(theirs.body.data.checks[0]).toMatchObject({ status: 'FAIL', differencePaise: 999 });
  });

  it('504 REPORT_TIMEOUT when the whole run passes its limit (30 s)', async () => {
    setReconcileRunMs(50);
    setReaders({
      balance: {
        get: async (id: number) => {
          await new Promise(r => setTimeout(r, 300));
          return realBalance(id);
        },
      },
    });
    const res = await w.m.treasurer.c('get', '/reports/reconciliation?check=R1');
    expect([res.status, res.body.code]).toEqual([504, 'REPORT_TIMEOUT']);
  });

  it('rate limit: 6 runs a minute per society (429 RATE_LIMITED on the 7th, any member)', async () => {
    for (let i = 0; i < 6; i++) {
      const r = await (i % 2 ? w.m.chairman : w.m.treasurer).c('get', '/reports/reconciliation?check=R3');
      expect(r.status).toBe(200);
    }
    const r = await w.m.accountant.c('get', '/reports/reconciliation?check=R3');
    expect([r.status, r.body.code]).toEqual([429, 'RATE_LIMITED']);
  });
});

describe('nightly reports:reconcile (BR-24-46, T24-38)', () => {
  let w: ReportsWorld;
  beforeAll(async () => {
    await resetReports();
    w = await reportsWorld('PREMIUM', 'Recon CHS', ['chairman', 'treasurer', 'accountant']);
  }, 180_000);
  beforeEach(() => {
    resetReaders();
    setRecheckDelayMs(10);
  });
  afterEach(() => {
    setRecheckDelayMs(null);
    setNotifyEngine(undefined);
    vi.restoreAllMocks();
  });

  it('a seeded FAIL logs RECON at error level and sends one notice a day to Treasurer and Chairman', async () => {
    const sent: {
      key: string;
      to: number[];
      data: Record<string, unknown>;
      opts: Record<string, unknown>;
    }[] = [];
    setNotifyEngine(async (key, to, data, opts) => {
      sent.push({ key, to: to.map(r => r.userId!), data, opts: opts as Record<string, unknown> });
    });
    const errors = vi.spyOn(logger, 'error');
    skewBalance(w.sid, 4_200);

    expect(await runReportsJob(JOBS.reconcile, { societyId: w.sid })).toEqual([w.sid]);
    await new Promise(r => setTimeout(r, 50));
    const recon = errors.mock.calls.filter(c => (c[0] as { tag?: string })?.tag === 'RECON');
    expect(recon).toHaveLength(1);
    expect((recon[0]![0] as { failed: { id: string }[] }).failed.map(f => f.id)).toEqual(['R1', 'R5']);
    expect(sent).toHaveLength(1);
    expect(sent[0]!.key).toBe(NOTIFY.reconciliationFailed);
    expect(sent[0]!.to.sort()).toEqual([w.m.chairman.userId, w.m.treasurer.userId].sort());
    expect(sent[0]!.data).toEqual({
      failedChecks: 'R1, R5',
      link: '/reports/checks',
      emailLink: expect.stringMatching(/^https?:\/\/[^/]+\/reports\/checks$/),
    });
    expect(sent[0]!.opts).toMatchObject({ societyId: w.sid, dedupeKey: `recon:${w.sid}:2026-10-30` });
    // templates never carry figures (section 10)
    expect(JSON.stringify(sent[0]!.data)).not.toContain('4200');

    // the second run of the same local day logs again but sends nothing
    await runReportsJob(JOBS.reconcile, { societyId: w.sid });
    await new Promise(r => setTimeout(r, 50));
    expect(errors.mock.calls.filter(c => (c[0] as { tag?: string })?.tag === 'RECON')).toHaveLength(2);
    expect(sent).toHaveLength(1);
    const audits = await AuditLog.findAll({
      where: { societyId: w.sid, action: 'reports.reconciliation.failed' },
    });
    expect(audits).toHaveLength(1);
    expect([audits[0]!.entityType, audits[0]!.entityId, audits[0]!.actorRole]).toEqual([
      'reconciliation',
      '2026-10-30',
      'system',
    ]);
  });

  it('all PASS: no log, no notice, nothing corrected', async () => {
    const sent: unknown[] = [];
    setNotifyEngine(async (...a) => {
      sent.push(a);
    });
    const errors = vi.spyOn(logger, 'error');
    const res = await reconcileJob(w.sid);
    expect(res?.overall).toBe('PASS');
    expect(errors.mock.calls.filter(c => (c[0] as { tag?: string })?.tag === 'RECON')).toHaveLength(0);
    expect(sent).toHaveLength(0);
  });

  it('an ERROR counts as a failure for the notice (new day, new notice)', async () => {
    setNow('2026-10-31T22:10:00Z'); // 03:40 IST on 1 Nov
    const sent: unknown[] = [];
    setNotifyEngine(async (...a) => {
      sent.push(a);
    });
    setReaders({
      units: {
        listActive: async () => {
          throw new Error('setup down');
        },
      },
    });
    const res = await reconcileJob(w.sid);
    expect(res?.checks.find(c => c.id === 'R2')).toMatchObject({ status: 'ERROR', reason: 'SOURCE_ERROR' });
    await new Promise(r => setTimeout(r, 50));
    expect(sent).toHaveLength(1);
    setNow('2026-10-30T04:35:00Z');
  });
});
