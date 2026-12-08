import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { closeDb } from '../../../src/models';
import { setKv } from '../../../src/lib/kv';
import { isKnownKey } from '../../../src/modules/access-control/access-control.permissions';
import { FEATURE_BY_KEY } from '../../../src/modules/subscriptions/subscriptions.catalogue';
import { ENT } from '../../../src/modules/reports/reports.constants';
import {
  checkAsOf,
  checkRange,
  daysBetween,
  fyLabel,
  fyOf,
  localToUtc,
  parseFinancialYear,
  resolveAsOf,
  resolveRange,
  societyToday,
} from '../../../src/modules/reports/reports.dates';
import {
  maskEmail,
  maskPan,
  maskPhone,
  maskRows,
  piiClassFor,
} from '../../../src/modules/reports/reports.mask';
import {
  assertSort,
  basisPoints,
  pageRows,
  paiseToDecimal,
  pctString,
  stableSort,
} from '../../../src/modules/reports/reports.paging';
import {
  cachedRun,
  domainVersions,
  reportsCache,
  resultKey,
} from '../../../src/modules/reports/reports.cache';
import {
  isReadTimeout,
  read,
  readers,
  ReportsTimeoutError,
  resetReaders,
  setReaders,
  withDeadline,
} from '../../../src/modules/reports/reports.readers';
import {
  KPI_KEY_RE,
  KPI_META,
  kpiMeta,
  REPORT_KEY_RE,
  REPORT_META,
  reportMeta,
} from '../../../src/modules/reports/reports.registry';
import type { Ctx } from '../../../src/types/context';

afterAll(closeDb);

const AT = new Date('2026-10-30T19:30:00Z'); // 01:00 IST on Saturday 2026-10-31
const errOf = (fn: () => unknown): { status?: number; code?: string } => {
  try {
    fn();
  } catch (e) {
    return e as { status: number; code: string };
  }
  return {};
};
const tick = () => new Promise(r => setTimeout(r, 20));

describe('module 24 helpers', () => {
  beforeEach(() => {
    setKv(undefined);
    resetReaders();
  });

  it('T24-12 / 13: presets resolve on the society-local day, financial years start in April', () => {
    expect(societyToday('Asia/Kolkata', AT)).toBe('2026-10-31');
    const r = (p: Parameters<typeof resolveRange>[0]) => resolveRange(p, undefined, {}, AT);
    expect(r('TODAY')).toEqual({ from: '2026-10-31', to: '2026-10-31' });
    expect(r('YESTERDAY')).toEqual({ from: '2026-10-30', to: '2026-10-30' });
    expect(r('THIS_WEEK')).toEqual({ from: '2026-10-26', to: '2026-10-31' });
    expect(r('LAST_7_DAYS')).toEqual({ from: '2026-10-25', to: '2026-10-31' });
    expect(r('LAST_30_DAYS')).toEqual({ from: '2026-10-02', to: '2026-10-31' });
    expect(r('THIS_MONTH')).toEqual({ from: '2026-10-01', to: '2026-10-31' });
    expect(r('LAST_MONTH')).toEqual({ from: '2026-09-01', to: '2026-09-30' });
    expect(r('THIS_QUARTER')).toEqual({ from: '2026-10-01', to: '2026-10-31' });
    expect(r('LAST_QUARTER')).toEqual({ from: '2026-07-01', to: '2026-09-30' });
    expect(r('THIS_FY')).toEqual({ from: '2026-04-01', to: '2026-10-31' });
    expect(r('LAST_FY')).toEqual({ from: '2025-04-01', to: '2026-03-31' });
    expect(resolveRange('CUSTOM', undefined, { from: '2026-01-01', to: '2026-01-31' }, AT)).toEqual({
      from: '2026-01-01',
      to: '2026-01-31',
    });
    expect(errOf(() => resolveRange('CUSTOM', undefined, { from: '2026-01-01' }, AT)).status).toBe(400);
    expect(resolveAsOf('TODAY', undefined, AT)).toBe('2026-10-31');
    expect(resolveAsOf('LAST_MONTH_END', undefined, AT)).toBe('2026-09-30');
    expect(resolveAsOf('LAST_FY_END', undefined, AT)).toBe('2026-03-31');
    // a January date belongs to the financial year that started the April before
    expect(resolveRange('THIS_FY', undefined, {}, new Date('2027-01-15T06:00:00Z'))).toEqual({
      from: '2026-04-01',
      to: '2027-01-15',
    });
    expect([fyLabel(2026), parseFinancialYear('2026-27'), parseFinancialYear('2026-28')]).toEqual([
      '2026-27',
      2026,
      null,
    ]);
    expect(fyOf('2027-03-31')).toMatchObject({ label: '2026-27' });
    // a schedule at 09:00 IST is 03:30 UTC
    expect(localToUtc('2026-11-02', '09:00').toISOString()).toBe('2026-11-02T03:30:00.000Z');
  });

  it('T24-14 / 15: range checks (400 for bad dates, 422 REPORT_RANGE_TOO_LARGE beyond the report maximum)', () => {
    const today = '2026-10-31';
    expect(daysBetween('2024-11-01', '2026-10-31')).toBe(730);
    expect(errOf(() => checkRange({ from: '2024-11-01', to: '2026-10-31' }, 731, today))).toEqual({});
    const big = errOf(() => checkRange({ from: '2024-10-30', to: '2026-10-31' }, 731, today));
    expect([big.status, big.code]).toEqual([422, 'REPORT_RANGE_TOO_LARGE']);
    for (const bad of [
      { from: '2026-10-10', to: '2026-10-01' },
      { from: '2026-10-01', to: '2026-11-01' },
      { from: '1999-12-31', to: '2000-01-05' },
      { from: '2026-02-30', to: '2026-03-01' },
    ])
      expect([JSON.stringify(bad), errOf(() => checkRange(bad, 3650, today)).status]).toEqual([
        JSON.stringify(bad),
        400,
      ]);
    expect(errOf(() => checkAsOf('2026-11-01', today)).status).toBe(400);
    expect(errOf(() => checkAsOf('2026-10-31', today))).toEqual({});
  });

  it('T24-26: percentages half-up with one decimal, basis points, paise without floats', () => {
    expect(pctString(845, 1000)).toBe('84.5');
    expect(pctString(1, 3)).toBe('33.3');
    expect(pctString(2, 3)).toBe('66.7');
    expect(pctString(1, 16)).toBe('6.3'); // 6.25 half-up
    expect(pctString(-1, 3)).toBe('-33.3');
    expect(pctString(0, 5)).toBe('0.0');
    expect(pctString(5, 0)).toBeNull();
    expect(basisPoints(845, 1000)).toBe(8450);
    expect(basisPoints(2, 3)).toBe(6667);
    expect(basisPoints(-2, 3)).toBe(-6667);
    expect(basisPoints(1, 0)).toBeNull();
    expect(paiseToDecimal(1234567)).toBe('12345.67');
    expect(paiseToDecimal(5)).toBe('0.05');
    expect(paiseToDecimal(-150)).toBe('-1.50');
    expect(paiseToDecimal(900719925474099)).toBe('9007199254740.99');
  });

  it('BR-24-14 / 15: masking and the derived PII class', () => {
    expect(maskPhone('9876543111')).toBe('98XXXXX111');
    expect(maskPhone('+91 98765 43111')).toBe('98XXXXX111');
    // already masked by the owner reader: unchanged, never "XXXXX" (MED #4)
    expect(maskPhone('98XXXXX691')).toBe('98XXXXX691');
    expect(maskEmail('a***@gmail.com')).toBe('a***@gmail.com');
    expect(maskEmail('asha@gmail.com')).toBe('a***@gmail.com');
    expect(maskPan('ABCDE1234F')).toBe('XXXXXX234F');
    const cols = [
      { key: 'mobile', label: 'Mobile', type: 'PHONE' as const },
      { key: 'email', label: 'E-mail', type: 'EMAIL' as const },
      { key: 'name', label: 'Name', type: 'TEXT' as const },
    ];
    const rows = [{ mobile: '9876543111', email: 'ravi@x.in', name: 'Ravi' }];
    expect(maskRows(rows, cols, 'masked')).toEqual([
      { mobile: '98XXXXX111', email: 'r***@x.in', name: 'Ravi' },
    ]);
    expect(maskRows(rows, cols, 'unmasked')).toBe(rows);
    const ctx = (perms: string[]) => ({ permissions: new Set(perms) }) as unknown as Ctx;
    expect(piiClassFor(ctx([]))).toBe('masked');
    expect(piiClassFor(ctx(['residents.contacts.view']))).toBe('unmasked');
    expect(piiClassFor(ctx(['residents.contacts.view']), { export: true })).toBe('masked');
    expect(piiClassFor(ctx(['residents.contacts.view']), { export: true, unmasked: true })).toBe('unmasked');
    expect(piiClassFor(ctx(['residents.contacts.view']), { system: true })).toBe('masked');
  });

  it('BR-24-8: sort whitelist and stable order with the row key as tie-break', () => {
    expect(errOf(() => assertSort(['amount'], 'name')).status).toBe(400);
    expect(errOf(() => assertSort(['amount'], null))).toEqual({});
    const rows = [
      { id: 3, amount: 10 },
      { id: 1, amount: 10 },
      { id: 2, amount: null },
      { id: 4, amount: 20 },
    ];
    expect(stableSort(rows, 'amount', 'ASC', 'id').map(r => r.id)).toEqual([2, 1, 3, 4]);
    expect(stableSort(rows, 'amount', 'DESC', 'id').map(r => r.id)).toEqual([4, 1, 3, 2]);
    expect(stableSort(rows, null, 'ASC', 'id').map(r => r.id)).toEqual([1, 2, 3, 4]);
    expect(pageRows([1, 2, 3, 4, 5], 2, 2)).toEqual([3, 4]);
  });

  it('BR-24-35: cachedRun stores and serves; touch invalidates through the domain counters', async () => {
    let calls = 0;
    const fn = async () => ++calls;
    const key = async () =>
      resultKey(
        7,
        'finance.defaulters',
        { b: 1, a: 2 },
        { piiClass: 'masked' },
        await domainVersions(7, ['dues', 'finance']),
      );
    expect(await domainVersions(7, ['finance', 'dues'])).toBe('dues=0,finance=0');
    expect(resultKey(7, 'x.y', { a: 2, b: 1 }, { piiClass: 'masked' }, 'v')).toBe(
      resultKey(7, 'x.y', { b: 1, a: 2 }, { piiClass: 'masked' }, 'v'),
    );
    expect(resultKey(7, 'x.y', {}, { piiClass: 'masked' }, 'v')).not.toBe(
      resultKey(7, 'x.y', {}, { piiClass: 'unmasked' }, 'v'),
    );
    const first = await cachedRun(await key(), 60, fn);
    expect([first.value, first.freshness.mode]).toEqual([1, 'LIVE']);
    const second = await cachedRun(await key(), 60, fn);
    expect([second.value, second.freshness.mode]).toEqual([1, 'CACHED']);
    expect((await cachedRun(await key(), 60, fn, { bypass: true })).value).toBe(2);
    reportsCache.touch(7, 'dues');
    reportsCache.touch(7, 'not-a-domain'); // ignored, never throws
    reportsCache.touch(0, 'dues');
    await tick();
    expect(await domainVersions(7, ['dues'])).toBe('dues=1');
    const third = await cachedRun(await key(), 60, fn);
    expect([third.value, third.freshness.mode]).toEqual([3, 'LIVE']);
  });

  it('README D9: reader deadlines become 504 REPORT_TIMEOUT; readers can be swapped in tests', async () => {
    expect(isReadTimeout(new ReportsTimeoutError(5))).toBe(true);
    expect(isReadTimeout(new Error('statement deadline exceeded'))).toBe(true);
    expect(isReadTimeout(new Error('boom'))).toBe(false);
    const slow = () => new Promise(r => setTimeout(() => r('late'), 200));
    await expect(withDeadline(slow(), 10)).rejects.toBeInstanceOf(ReportsTimeoutError);
    await expect(read(slow, 10)).rejects.toMatchObject({ status: 504, code: 'REPORT_TIMEOUT' });
    await expect(read(async () => 'ok', 100)).resolves.toBe('ok');
    await expect(read(async () => Promise.reject(new Error('boom')), 100)).rejects.toThrow('boom');
    const real = readers().approvals.countForUser;
    const fake = async () => 4;
    setReaders({ approvals: { countForUser: fake as never } });
    expect(readers().approvals.countForUser).toBe(fake);
    resetReaders();
    expect(readers().approvals.countForUser).toBe(real);
  });

  it('5.3 / 6.2 registry integrity: 30 reports, 21 KPIs; every permission, feature and drill target exists', () => {
    expect(REPORT_META).toHaveLength(30);
    expect(new Set(REPORT_META.map(m => m.key)).size).toBe(30);
    for (const m of REPORT_META) {
      expect(m.key, m.key).toMatch(REPORT_KEY_RE);
      for (const p of m.requires) expect(isKnownKey(p), `${m.key} ${p}`).toBe(true);
      for (const f of [m.setKey, ...m.sourceFeatures])
        expect(FEATURE_BY_KEY.has(f), `${m.key} ${f}`).toBe(true);
      expect(m.maxRangeDays, m.key).toBeGreaterThan(0);
    }
    expect(reportMeta('finance.collection_summary')?.maxRangeDays).toBe(731);
    expect(reportMeta('advanced.committee_pack')).toMatchObject({ runnable: false, exportFormats: ['PDF'] });
    for (const f of Object.values(ENT)) expect(FEATURE_BY_KEY.has(f), f).toBe(true);
    expect(KPI_META).toHaveLength(21);
    for (const k of KPI_META) {
      expect(k.key, k.key).toMatch(KPI_KEY_RE);
      if (k.permission) expect(isKnownKey(k.permission), k.key).toBe(true);
      if (k.feature) expect(FEATURE_BY_KEY.has(k.feature), k.key).toBe(true);
      if (k.drill?.type === 'REPORT') expect(reportMeta(k.drill.reportKey), k.key).toBeTruthy();
    }
    expect(KPI_META.filter(k => k.listed)).toHaveLength(18);
    expect(kpiMeta('platform.mrr_paise')).toMatchObject({ scope: 'PLATFORM', listed: false });
  });
});
