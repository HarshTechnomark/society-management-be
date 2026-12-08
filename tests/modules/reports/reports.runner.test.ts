import request from 'supertest';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { SavedReport, closeDb } from '../../../src/models';
import { setNow } from '../../../src/lib/clock';
import { setKv } from '../../../src/lib/kv';
import { drainQueues } from '../../../src/lib/queue';
import { resetRateLimits } from '../../../src/middlewares/rateLimit.middleware';
import { ReadTimeoutError } from '../../../src/modules/billing/billing.public';
import { reportsCache, registerReports } from '../../../src/modules/reports/reports.public';
import { resetReaders, setReaders } from '../../../src/modules/reports/reports.readers';
import { reportsSeams, resetReportsSeams } from '../../../src/modules/reports/reports.ports';
import { REPORT_META, registeredReportKeys } from '../../../src/modules/reports/reports.registry';
import { validateParams } from '../../../src/modules/reports/reports.runner.service';
import { FINANCE_DEFINITIONS } from '../../../src/modules/reports/reports.finance.definitions';
import { app } from '../../helpers/auth';
import { memberOf } from '../../helpers/society-setup';
import { duesWorld, makeInvoice, resetDues, type DuesWorld } from '../../helpers/billing-dues';
import { makeSavedReport, reportsWorld, sctx } from '../../helpers/reports';

/**
 * Part 24.2: catalogue, definition and run pipeline (6.1, 8.3, 8.4) and the validateParams / readPage / readAll seams.
 * Clock 2026-11-04 10:00 IST (module 11 dues fixtures). Spec cases T24-09 … 17, 29, 54, 61 (run side).
 */
afterAll(async () => {
  await drainQueues();
  await closeDb();
});
beforeEach(async () => {
  await resetDues();
  setKv(undefined);
  await resetRateLimits();
  resetReaders();
  resetReportsSeams();
  registerReports();
});

type Client = DuesWorld['c'];
interface World extends DuesWorld {
  committee: Client;
  fm: Client;
}
async function world(): Promise<World> {
  const w = await duesWorld(3);
  return {
    ...w,
    committee: (await memberOf(w.society, 'committee_member')).c,
    fm: (await memberOf(w.society, 'facility_manager')).c,
  };
}
/** Three overdue flats: A-101 ₹12,000 120 days, A-102 ₹6,500 95 days, A-103 ₹4,000 100 days (below ₹5,000). */
async function defaulterData(w: DuesWorld) {
  const [u1, u2, u3] = w.units as [DuesWorld['units'][0], DuesWorld['units'][0], DuesWorld['units'][0]];
  const o = (u: { label: string }) => w.owners[u.label]!;
  await makeInvoice(w, {
    unit: u1,
    billTo: o(u1),
    totalPaise: 1_200_000,
    dueDate: '2026-07-07',
    periodStart: '2026-07-01',
  });
  await makeInvoice(w, {
    unit: u2,
    billTo: o(u2),
    totalPaise: 650_000,
    dueDate: '2026-08-01',
    periodStart: '2026-07-01',
  });
  await makeInvoice(w, {
    unit: u3,
    billTo: o(u3),
    totalPaise: 400_000,
    dueDate: '2026-07-27',
    periodStart: '2026-07-01',
  });
}
const run = (c: Client, key: string, qs = '') => c('get', `/reports/${key}/run${qs ? `?${qs}` : ''}`);
const tick = () => new Promise(r => setTimeout(r, 20));

describe('catalogue and definition (8.3)', () => {
  it('every 24.2 key has a definition; the chairman sees all groups; plan, version and formats come from the registry', async () => {
    expect(FINANCE_DEFINITIONS.map(d => d.key).sort()).toEqual(
      REPORT_META.filter(m => m.part === '24.2')
        .map(m => m.key)
        .sort(),
    );
    expect(registeredReportKeys()).toEqual(expect.arrayContaining(FINANCE_DEFINITIONS.map(d => d.key)));
    const w = await world();
    const r = await w.c('get', '/reports/catalogue');
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    const groups = r.body.data.groups as { group: string; label: string; reports: any[] }[];
    expect(groups.map(g => g.group)).toEqual(['finance', 'operations', 'security', 'advanced']);
    const fin = groups[0]!;
    expect(fin.label).toBe('Finance');
    expect(fin.reports).toHaveLength(16);
    expect(fin.reports.every(x => x.available && x.lockedReason === null)).toBe(true);
    const tb = fin.reports.find(x => x.key === 'finance.trial_balance');
    expect(tb).toMatchObject({
      set: 'A',
      plan: 'PREMIUM',
      delegated: true,
      runnable: true,
      exportFormats: ['CSV', 'XLSX', 'PDF'],
    });
    const pack = groups[3]!.reports.find(x => x.key === 'advanced.committee_pack');
    expect(pack).toMatchObject({ runnable: false, exportFormats: ['PDF'] });
  });

  it('T24-29: the Facility Manager sees operations reports and no billing, payments or accounts report', async () => {
    const w = await world();
    const r = await w.fm('get', '/reports/catalogue');
    expect(r.status).toBe(200);
    const groups = r.body.data.groups as { group: string; reports: { key: string }[] }[];
    // ROLES 3.3 gives the Facility Manager finance.expenses V and vendors V only: the expense and vendor reports stay (domain rule of 2.1)
    expect(groups.find(g => g.group === 'finance')?.reports.map(x => x.key)).toEqual([
      'finance.income_vs_expense',
      'finance.expense_by_head',
      'finance.vendor_payments_tds',
    ]);
    expect(groups.find(g => g.group === 'operations')?.reports.length).toBeGreaterThan(0);
  });

  it('plan-locked reports: available false for settings.subscription.view holders, omitted for everyone else', async () => {
    const s = await reportsWorld('STARTER', 'Starter CHS', ['chairman', 'committee_member']);
    const chair = await s.m.chairman.c('get', '/reports/catalogue');
    const all = (chair.body.data.groups as { reports: any[] }[]).flatMap(g => g.reports);
    expect(all.find(x => x.key === 'finance.defaulters')).toMatchObject({
      available: true,
      lockedReason: null,
    });
    expect(all.find(x => x.key === 'security.visitor_log')).toMatchObject({
      available: false,
      lockedReason: 'FEATURE_NOT_IN_PLAN',
    });
    expect(all.find(x => x.key === 'finance.trial_balance')?.available).toBe(false);
    const cm = await s.m.committee_member.c('get', '/reports/catalogue');
    const cmKeys = (cm.body.data.groups as { reports: any[] }[]).flatMap(g => g.reports);
    expect(cmKeys.some(x => x.key === 'security.visitor_log' || x.key === 'finance.trial_balance')).toBe(
      false,
    );
    expect(cmKeys.every(x => x.available)).toBe(true);
    // 402 on a direct call
    const tds = await s.m.chairman.c('get', '/reports/finance.vendor_payments_tds/run');
    expect([tds.status, tds.body.code]).toEqual([402, 'FEATURE_NOT_IN_PLAN']);
  });

  it('GET /reports/:reportKey returns the definition (filters, columns with pii, sort, row limits)', async () => {
    const w = await world();
    const r = await w.c('get', '/reports/finance.defaulters');
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    const d = r.body.data;
    expect(d).toMatchObject({
      key: 'finance.defaulters',
      name: 'Defaulters',
      version: 1,
      dateMode: 'NONE',
      presets: [],
      sortWhitelist: ['overduePaise', 'daysOverdue', 'unitLabel'],
      defaultSort: { sortBy: 'overduePaise', sortDir: 'DESC' },
      rowLimits: { CSV: 200000, XLSX: 100000, PDF: 5000 },
      exportFormats: ['CSV', 'XLSX', 'PDF'],
    });
    expect(d.filters).toEqual([
      { name: 'minDaysOverdue', type: 'INT', required: false, min: 1, max: 3650, default: 90 },
      { name: 'minAmountPaise', type: 'MONEY', required: false, min: 0, max: 1000000000, default: 500000 },
      { name: 'buildingId', type: 'ID', required: false },
    ]);
    expect(d.columns.find((c: any) => c.key === 'ownerMobile')).toEqual({
      key: 'ownerMobile',
      label: 'Mobile',
      type: 'PHONE',
      sortable: false,
      defaultVisible: true,
      pii: true,
    });
    const fs = await w.c('get', '/reports/finance.collection_summary');
    expect(fs.body.data).toMatchObject({ dateMode: 'RANGE', defaultPreset: 'THIS_FY', maxRangeDays: 731 });
    expect(fs.body.data.presets).toContain('CUSTOM');
    const nf = await w.c('get', '/reports/finance.nothing');
    expect([nf.status, nf.body.code]).toEqual([404, 'REPORT_NOT_FOUND']);
  });
});

describe('run pipeline (6.1, 8.4)', () => {
  it('T24-09: finance.defaulters equals GET /billing/defaulters for the same filters; row drill to ageing', async () => {
    const w = await world();
    await defaulterData(w);
    const rep = await run(
      w.c,
      'finance.defaulters',
      'minDaysOverdue=90&minAmountPaise=500000&sortBy=overduePaise',
    );
    expect(rep.status, JSON.stringify(rep.body)).toBe(200);
    const bill = await w.c('get', '/billing/defaulters?minDaysOverdue=90&minAmountPaise=500000');
    expect(bill.status).toBe(200);
    const d = rep.body.data;
    expect(d.rows.map((r: any) => [r.unitLabel, r.overduePaise])).toEqual(
      bill.body.data.items.map((r: any) => [r.unitLabel, r.overduePaise]),
    );
    expect(d.rows.map((r: any) => r.unitLabel)).toEqual(['A-101', 'A-102']);
    expect(d.totals).toEqual(bill.body.data.totals);
    expect(d.totals).toEqual({ flats: 2, overduePaise: 1_850_000 });
    expect(d).toMatchObject({
      reportKey: 'finance.defaulters',
      title: 'Defaulters',
      version: 1,
      asOf: '2026-11-04',
      from: null,
      to: null,
      timezone: 'Asia/Kolkata',
      params: { minDaysOverdue: 90, minAmountPaise: 500000, buildingId: null },
      freshness: { mode: 'LIVE', cachedAt: null, lagSeconds: null },
      warnings: [],
      pagination: { page: 1, limit: 20, total: 2, totalPages: 1 },
    });
    expect(d.rows[0]).toMatchObject({ daysOverdue: 120, invoiceCount: 1, oldestDueDate: '2026-07-07' });
    expect(d.rows[0].drill).toEqual({
      reportKey: 'finance.ageing_by_unit',
      params: { unitId: w.units[0]!.id },
    });
    expect(d.columns.map((c: any) => c.key)).toEqual([
      'unitLabel',
      'ownerName',
      'billToNames',
      'ownerMobile',
      'overduePaise',
      'oldestDueDate',
      'daysOverdue',
      'invoiceCount',
    ]);
    // columns= narrows the visible set; rows keep every key
    const narrow = await run(w.c, 'finance.defaulters', 'columns=unitLabel,overduePaise&minAmountPaise=0');
    expect(narrow.body.data.columns).toEqual([
      { key: 'unitLabel', label: 'Flat', type: 'TEXT' },
      { key: 'overduePaise', label: 'Overdue', type: 'MONEY' },
    ]);
    expect(Object.keys(narrow.body.data.rows[0])).toEqual(
      expect.arrayContaining(['ownerName', 'daysOverdue']),
    );
    // totals cover every page (8.4)
    const p2 = await run(
      w.c,
      'finance.defaulters',
      'minAmountPaise=0&limit=1&page=2&sortBy=unitLabel&sortDir=ASC',
    );
    expect(p2.body.data.rows.map((r: any) => r.unitLabel)).toEqual(['A-102']);
    expect(p2.body.data.totals).toEqual({ flats: 3, overduePaise: 2_250_000 });
    expect(p2.body.data.pagination).toEqual({ page: 2, limit: 1, total: 3, totalPages: 3 });
  });

  it('T24-10: defaulter boundary — exactly 90 days and exactly ₹5,000 included; 89 days or 499,999 paise excluded', async () => {
    const w = await world();
    const [u1, u2, u3] = w.units as [DuesWorld['units'][0], DuesWorld['units'][0], DuesWorld['units'][0]];
    const o = (u: { label: string }) => w.owners[u.label]!;
    // today 2026-11-04: 2026-08-06 is 90 days ago
    await makeInvoice(w, {
      unit: u1,
      billTo: o(u1),
      totalPaise: 500_000,
      dueDate: '2026-08-06',
      periodStart: '2026-08-01',
    });
    await makeInvoice(w, {
      unit: u2,
      billTo: o(u2),
      totalPaise: 500_000,
      dueDate: '2026-08-07',
      periodStart: '2026-08-01',
    });
    await makeInvoice(w, {
      unit: u3,
      billTo: o(u3),
      totalPaise: 499_999,
      dueDate: '2026-08-06',
      periodStart: '2026-08-01',
    });
    const r = await run(w.c, 'finance.defaulters');
    expect(r.body.data.rows.map((x: any) => [x.unitLabel, x.daysOverdue])).toEqual([['A-101', 90]]);
  });

  it('T24-17 / T24-61: phones unmasked only with residents.contacts.view; the cache never serves the unmasked entry; readers get piiClass masked', async () => {
    const w = await world();
    await defaulterData(w);
    const chair = await run(w.c, 'finance.defaulters');
    const full = chair.body.data.rows[0].ownerMobile as string;
    expect(full).toMatch(/^96\d{8}$/);
    const cm = await run(w.committee, 'finance.defaulters');
    expect(cm.status).toBe(200);
    expect(cm.body.data.freshness.mode).toBe('LIVE'); // different PII class → different cache entry
    expect(cm.body.data.rows[0].ownerMobile).toBe(`${full.slice(0, 2)}XXXXX${full.slice(-3)}`);
    const seen: string[] = [];
    setReaders({
      paymentsReports: {
        register: async (_sid: number, q: any) => {
          seen.push(q.piiClass);
          return { rows: [], total: 0, totals: { amountPaise: 0, refundedPaise: 0 } };
        },
      },
    } as never);
    expect((await run(w.committee, 'finance.payments_register')).status).toBe(200);
    expect(seen).toEqual(['masked']);
    const bad = await run(w.committee, 'finance.payments_register', 'piiClass=unmasked');
    expect([bad.status, bad.body.code]).toEqual([400, 'VALIDATION_FAILED']);
  });

  it('T24-54: second run is a cache hit; reportsCache.touch(dues) makes the next run miss and show new data; fresh=true bypasses', async () => {
    const w = await world();
    await defaulterData(w);
    const a = await run(w.c, 'finance.defaulters', 'minAmountPaise=0');
    expect(a.body.data.freshness.mode).toBe('LIVE');
    const b = await run(w.c, 'finance.defaulters', 'minAmountPaise=0');
    expect(b.body.data.freshness.mode).toBe('CACHED');
    expect(b.body.data.freshness.cachedAt).toBe(a.body.data.generatedAt);
    expect(b.body.data.totals.flats).toBe(3);
    // a new overdue invoice written without the owner's touch: the cache still answers
    const u = w.units[0]!;
    await makeInvoice(w, {
      unit: u,
      billTo: w.owners[u.label]!,
      totalPaise: 100_000,
      dueDate: '2026-07-01',
      periodStart: '2026-06-01',
    });
    expect((await run(w.c, 'finance.defaulters', 'minAmountPaise=0')).body.data.totals.overduePaise).toBe(
      2_250_000,
    );
    const f = await run(w.c, 'finance.defaulters', 'minAmountPaise=0&fresh=true');
    expect(f.body.data.freshness.mode).toBe('LIVE');
    expect(f.body.data.totals.overduePaise).toBe(2_350_000);
    reportsCache.touch(w.society.id!, 'dues');
    await tick();
    const c = await run(w.c, 'finance.defaulters', 'minAmountPaise=0');
    expect(c.body.data.freshness.mode).toBe('LIVE');
    expect(c.body.data.totals.overduePaise).toBe(2_350_000);
  });

  it('T24-12 … 16: presets in the society time zone, range limits and validation', async () => {
    const w = await world();
    setNow('2026-10-30T19:30:00Z'); // 31 Oct 01:00 IST
    const today = await run(w.c, 'finance.payments_register', 'preset=TODAY');
    expect(today.status, JSON.stringify(today.body)).toBe(200);
    expect([today.body.data.from, today.body.data.to]).toEqual(['2026-10-31', '2026-10-31']);
    const month = await run(w.c, 'finance.payments_register');
    expect([month.body.data.from, month.body.data.to, month.body.data.params.preset]).toEqual([
      '2026-10-01',
      '2026-10-31',
      'THIS_MONTH',
    ]);
    // T24-13
    const ctx = sctx(w.society, w.user.id);
    for (const at of ['2026-10-15T06:00:00Z', '2027-02-15T06:00:00Z']) {
      setNow(at);
      const v = await validateParams(
        ctx,
        'finance.collection_summary',
        { params: { preset: 'THIS_FY' } },
        'run',
      );
      expect(v.dates.from).toBe('2026-04-01');
      const l = await validateParams(
        ctx,
        'finance.collection_summary',
        { params: { preset: 'LAST_FY' } },
        'run',
      );
      expect([l.dates.from, l.dates.to]).toEqual(['2025-04-01', '2026-03-31']);
    }
    setNow('2026-11-04T04:30:00Z');
    // T24-14: 366 days pass, 367 days are 422
    const ok = await run(w.c, 'finance.payments_register', 'preset=CUSTOM&from=2025-11-04&to=2026-11-04');
    expect(ok.status).toBe(200);
    expect(ok.body.data.params).toMatchObject({ preset: 'CUSTOM', from: '2025-11-04', to: '2026-11-04' });
    const big = await run(w.c, 'finance.payments_register', 'from=2025-11-03&to=2026-11-04');
    expect([big.status, big.body.code]).toEqual([422, 'REPORT_RANGE_TOO_LARGE']);
    // T24-15
    for (const qs of [
      'from=2026-11-01&to=2026-11-05',
      'from=2026-10-10&to=2026-10-01',
      'from=1999-12-31&to=2000-01-02',
    ]) {
      const r = await run(w.c, 'finance.payments_register', qs);
      expect([qs, r.status, r.body.code]).toEqual([qs, 400, 'VALIDATION_FAILED']);
    }
    // T24-16 and friends
    for (const qs of [
      'sortBy=ownerMobile',
      'limit=101',
      'foo=1',
      'asOf=2026-10-01',
      'preset=LAST_MONTH_END',
      'preset=THIS_MONTH&from=2026-10-01',
      'method=BITCOIN',
      'columns=receiptNo,nope',
    ]) {
      const r = await run(w.c, 'finance.payments_register', qs);
      expect([qs, r.status, r.body.code]).toEqual([qs, 400, 'VALIDATION_FAILED']);
    }
    for (const qs of ['minDaysOverdue=0', 'minDaysOverdue=abc', 'minAmountPaise=-1', 'buildingId=0']) {
      const r = await run(w.c, 'finance.defaulters', qs);
      expect([qs, r.status, r.body.code]).toEqual([qs, 400, 'VALIDATION_FAILED']);
    }
    const asOf = await run(w.c, 'finance.ageing_by_unit', 'asOf=2026-11-05');
    expect([asOf.status, asOf.body.code]).toEqual([400, 'VALIDATION_FAILED']);
    const lme = await run(w.c, 'finance.ageing_by_unit', 'preset=LAST_MONTH_END');
    expect([lme.status, lme.body.data.asOf, lme.body.data.params.asOf]).toEqual([
      200,
      '2026-10-31',
      'LAST_MONTH_END',
    ]);
    const fy = await run(w.c, 'finance.tds_register', 'financialYear=2027-28');
    expect([fy.status, fy.body.code]).toEqual([400, 'VALIDATION_FAILED']);
    const fyOk = await run(w.c, 'finance.tds_register', 'financialYear=2025-26');
    expect([fyOk.status, fyOk.body.data.from, fyOk.body.data.to]).toEqual([200, '2025-04-01', '2026-03-31']);
  });

  it('401, 403, 404 (other society ids), 422 not runnable, 504 timeout', async () => {
    const w = await world();
    const other = await duesWorld(1);
    const r401 = await request(app).get('/api/v1/reports/finance.defaulters/run');
    expect(r401.status).toBe(401);
    const fm = await run(w.fm, 'finance.defaulters');
    expect([fm.status, fm.body.code]).toEqual([403, 'PERMISSION_DENIED']);
    for (const qs of [`buildingId=${other.buildingId}`, `unitId=${other.units[0]!.id}`])
      expect(
        (await run(w.c, qs.startsWith('b') ? 'finance.defaulters' : 'finance.ageing_by_unit', qs)).body.code,
      ).toBe('NOT_FOUND');
    const pack = await run(w.c, 'advanced.committee_pack');
    expect([pack.status, pack.body.code]).toEqual([422, 'REPORT_NOT_RUNNABLE']);
    setReaders({
      billingReports: {
        defaulters: async () => {
          throw new ReadTimeoutError();
        },
      },
    } as never);
    const slow = await run(w.c, 'finance.defaulters');
    expect([slow.status, slow.body.code]).toEqual([504, 'REPORT_TIMEOUT']);
  });

  it('savedReportId: own or shared-with-role setup, explicit params override, stale filters dropped with a warning, lastRunAt set', async () => {
    const w = await world();
    await defaulterData(w);
    const saved = await makeSavedReport(w.society.id!, w.user.id, {
      name: 'Small defaulters',
      params: { minDaysOverdue: 30, minAmountPaise: 0, oldFilter: 'x' },
      columns: ['unitLabel', 'overduePaise', 'gone'],
    });
    const r = await run(w.c, 'finance.defaulters', `savedReportId=${saved.id}`);
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body.data.params).toMatchObject({ minDaysOverdue: 30, minAmountPaise: 0 });
    expect(r.body.data.totals.flats).toBe(3);
    expect(r.body.data.columns.map((c: any) => c.key)).toEqual(['unitLabel', 'overduePaise']);
    expect(r.body.data.warnings).toEqual([
      "Filter 'oldFilter' is no longer available",
      "Column 'gone' is no longer available",
    ]);
    expect((await SavedReport.findByPk(saved.id))!.lastRunAt).not.toBeNull();
    const over = await run(w.c, 'finance.defaulters', `savedReportId=${saved.id}&minAmountPaise=1000000`);
    expect(over.body.data.totals.flats).toBe(1);
    // not mine, not shared with my role; wrong report key
    expect((await run(w.committee, 'finance.defaulters', `savedReportId=${saved.id}`)).status).toBe(404);
    expect((await run(w.c, 'finance.ageing_by_unit', `savedReportId=${saved.id}`)).status).toBe(404);
    const shared = await makeSavedReport(w.society.id!, w.user.id, {
      name: 'Shared',
      visibility: 'SHARED',
      sharedRoleKeys: ['committee_member'],
      params: { minAmountPaise: 0 },
    });
    expect((await run(w.committee, 'finance.defaulters', `savedReportId=${shared.id}`)).status).toBe(200);
  });
});

describe('seams for 24.4 / 24.5', () => {
  it('validateParams modes; readPage masks; readAll reads every page and enforces maxRows', async () => {
    const w = await world();
    await defaulterData(w);
    const masked = sctx(w.society, w.user.id, { permissions: ['reports.reports.view'] });
    const s = reportsSeams();
    await expect(
      s.validateParams(
        masked,
        'finance.payments_register',
        { params: { preset: 'CUSTOM', from: '2026-10-01', to: '2026-10-31' } },
        'schedule',
      ),
    ).rejects.toMatchObject({
      status: 422,
      code: 'SCHEDULE_INVALID',
    });
    const sched = await s.validateParams(
      masked,
      'finance.payments_register',
      { params: { preset: 'LAST_7_DAYS' } },
      'schedule',
    );
    expect(sched.params).toEqual({
      method: null,
      status: 'EFFECTIVE',
      unitId: null,
      buildingId: null,
      preset: 'LAST_7_DAYS',
    });
    expect(sched.dates).toEqual({ from: '2026-10-29', to: '2026-11-04', asOf: null });
    await expect(s.validateParams(masked, 'advanced.committee_pack', {}, 'run')).rejects.toMatchObject({
      status: 422,
    });
    await expect(s.validateParams(masked, 'nope.x', {}, 'export')).rejects.toMatchObject({
      status: 404,
      code: 'REPORT_NOT_FOUND',
    });
    await expect(
      s.validateParams(
        masked,
        'finance.defaulters',
        { params: { minAmountPaise: 0 }, sortBy: 'ownerMobile' },
        'export',
      ),
    ).rejects.toMatchObject({ status: 400 });

    const v = await s.validateParams(
      masked,
      'finance.defaulters',
      { params: { minAmountPaise: 0 }, columns: ['unitLabel'] },
      'export',
    );
    expect([v.sortBy, v.sortDir, v.columns]).toEqual(['overduePaise', 'DESC', ['unitLabel']]);
    const page = await s.readPage(
      masked,
      'finance.defaulters',
      v,
      { page: 1, limit: 2 },
      { piiClass: 'masked', deadlineMs: 5000 },
    );
    expect(page.rows).toHaveLength(2);
    expect(page.total).toBe(3);
    expect(String(page.rows[0]!.ownerMobile)).toMatch(/^96XXXXX\d{3}$/);
    expect(page.rows[0]!.drill).toBeUndefined();
    const all = await s.readAll(masked, 'finance.defaulters', v, {
      piiClass: 'masked',
      deadlineMs: 5000,
      maxRows: 3,
    });
    expect(all.rows.map(r => r.unitLabel)).toEqual(['A-101', 'A-102', 'A-103']);
    expect(all.totals).toEqual({ flats: 3, overduePaise: 2_250_000 });
    await expect(
      s.readAll(masked, 'finance.defaulters', v, { piiClass: 'masked', deadlineMs: 5000, maxRows: 2 }),
    ).rejects.toMatchObject({
      status: 422,
      code: 'EXPORT_TOO_LARGE',
      errors: [
        { field: 'format', format: 'CSV' },
        { field: 'format', format: 'XLSX' },
        { field: 'format', format: 'PDF' },
      ],
    });
  });
});
