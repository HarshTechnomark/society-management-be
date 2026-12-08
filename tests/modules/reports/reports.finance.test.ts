import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { closeDb, sequelize } from '../../../src/models';
import { setKv } from '../../../src/lib/kv';
import { drainQueues } from '../../../src/lib/queue';
import { resetRateLimits } from '../../../src/middlewares/rateLimit.middleware';
import { ensureBooks } from '../../../src/modules/accounts/accounts.chart';
import {
  accountReports,
  expenseReports,
  registerAccounts,
} from '../../../src/modules/accounts/accounts.public';
import { registerReports } from '../../../src/modules/reports/reports.public';
import { resetReaders, setReaders } from '../../../src/modules/reports/reports.readers';
import { resetReportsSeams } from '../../../src/modules/reports/reports.ports';
import { ctxOf, fundIdByType } from '../../helpers/accounts';
import { ledgerId, reportBooks } from '../../helpers/accounts.reports';
import { duesWorld, makeInvoice, resetDues, type DuesWorld } from '../../helpers/billing-dues';

/**
 * Part 24.2 finance definitions (5.3.1): mapping of each reader, totals over every page, drills and the delegated module 13 reports.
 * Clock 2026-11-04 10:00 IST. T24-11 (ageing edges) and the finance halves of R5 / R7 / R8 invariants on module 13's test books.
 */
afterAll(async () => {
  await drainQueues();
  await closeDb();
});
beforeAll(() => registerAccounts());
beforeEach(async () => {
  await resetDues();
  setKv(undefined);
  await resetRateLimits();
  resetReaders();
  resetReportsSeams();
  registerReports();
});

type Client = DuesWorld['c'];
const run = async (c: Client, key: string, qs = '') => {
  const r = await c('get', `/reports/${key}/run${qs ? `?${qs}` : ''}`);
  if (r.status !== 200) throw new Error(`${key} ${qs}: ${r.status} ${JSON.stringify(r.body)}`);
  return r.body.data;
};
const unitsOf = (w: DuesWorld) =>
  w.units as [DuesWorld['units'][0], DuesWorld['units'][0], DuesWorld['units'][0]];

describe('billing reports', () => {
  it('T24-11: ageing bucket edges 1, 30, 31, 60, 61, 90, 91 days and not yet due; disputed repeated; totals per bucket', async () => {
    const w = await duesWorld(3);
    const [u1, u2] = unitsOf(w);
    const o = (u: { label: string }) => w.owners[u.label]!;
    // today 2026-11-04; amounts are powers of two so every bucket sum is unique
    const due = (days: number) =>
      new Date(Date.UTC(2026, 10, 4) - days * 86_400_000).toISOString().slice(0, 10);
    const cases: [number, number][] = [
      [1, 1_000],
      [30, 2_000],
      [31, 4_000],
      [60, 8_000],
      [61, 16_000],
      [90, 32_000],
      [91, 64_000],
      [-6, 128_000],
    ];
    for (const [days, amt] of cases)
      await makeInvoice(w, {
        unit: u1,
        billTo: o(u1),
        totalPaise: amt,
        dueDate: due(days),
        periodStart: '2026-07-01',
        invoiceDate: '2026-07-01',
      });
    await makeInvoice(w, {
      unit: u2,
      billTo: o(u2),
      totalPaise: 50_000,
      dueDate: due(10),
      periodStart: '2026-07-01',
      isDisputed: true,
    });
    const d = await run(w.c, 'finance.ageing_by_unit');
    expect(d.asOf).toBe('2026-11-04');
    expect(d.params).toEqual({ buildingId: null, unitId: null, asOf: 'TODAY' });
    const a = d.rows.find((r: any) => r.unitLabel === u1.label);
    expect(a).toMatchObject({
      d1_30Paise: 3_000,
      d31_60Paise: 12_000,
      d61_90Paise: 48_000,
      d91PlusPaise: 64_000,
      notDuePaise: 128_000,
      totalPaise: 255_000,
      disputedPaise: 0,
      ownerName: o(u1).name,
    });
    expect(d.rows.find((r: any) => r.unitLabel === u2.label)).toMatchObject({
      d1_30Paise: 50_000,
      disputedPaise: 50_000,
    });
    expect(d.totals).toEqual({
      notDuePaise: 128_000,
      d1_30Paise: 53_000,
      d31_60Paise: 12_000,
      d61_90Paise: 48_000,
      d91PlusPaise: 64_000,
      totalPaise: 305_000,
      disputedPaise: 50_000,
    });
    expect(d.rows[0].unitLabel).toBe(u1.label); // totalPaise DESC
    const one = await run(w.c, 'finance.ageing_by_unit', `unitId=${u2.id}&sortBy=unitLabel`);
    expect(one.rows.map((r: any) => r.unitLabel)).toEqual([u2.label]);
  });

  it('collection summary: billed / collected / efficiency per month, received by method, drills; chargeHead and building groups', async () => {
    const w = await duesWorld(3);
    const [u1, u2] = unitsOf(w);
    const o = (u: { label: string }) => w.owners[u.label]!;
    await makeInvoice(w, {
      unit: u1,
      billTo: o(u1),
      totalPaise: 600_000,
      paidPaise: 600_000,
      periodStart: '2026-09-01',
      dueDate: '2026-09-10',
      settledOn: '2026-09-05',
    });
    await makeInvoice(w, {
      unit: u2,
      billTo: o(u2),
      totalPaise: 400_000,
      paidPaise: 100_000,
      periodStart: '2026-09-01',
      dueDate: '2026-09-10',
    });
    await makeInvoice(w, {
      unit: u1,
      billTo: o(u1),
      totalPaise: 300_000,
      periodStart: '2026-10-01',
      invoiceDate: '2026-10-01',
      dueDate: '2026-10-10',
    });
    const sums: Record<string, { receivedPaise: number; byMethod: Record<string, number> }> = {
      '2026-09-01': { receivedPaise: 700_000, byMethod: { UPI: 500_000, CHEQUE: 200_000 } },
      '2026-10-01': { receivedPaise: 0, byMethod: {} },
    };
    const calls: string[] = [];
    setReaders({
      paymentsReports: {
        summary: async (_sid: number, from: string, to: string) => {
          calls.push(`${from}..${to}`);
          return { ...sums[from]!, paymentCount: 0 } as never;
        },
      },
    } as never);
    const d = await run(w.c, 'finance.collection_summary');
    expect([d.from, d.to, d.params]).toEqual([
      '2026-04-01',
      '2026-11-04',
      { groupBy: 'month', buildingId: null, preset: 'THIS_FY' },
    ]);
    expect(d.rows.map((r: any) => r.group)).toEqual(['2026-10', '2026-09']); // group DESC
    expect(d.rows[1]).toMatchObject({
      group: '2026-09',
      billedPaise: 1_000_000,
      collectedPaise: 700_000,
      efficiencyPct: '70.0',
      outstandingPaise: 300_000,
      receivedPaise: 700_000,
      onlinePaise: 500_000,
      offlinePaise: 200_000,
      drill: {
        reportKey: 'finance.payments_register',
        params: { preset: 'CUSTOM', from: '2026-09-01', to: '2026-09-30' },
      },
    });
    expect(d.rows[0].drill.params).toEqual({ preset: 'CUSTOM', from: '2026-10-01', to: '2026-10-31' });
    expect(d.totals).toEqual({
      billedPaise: 1_300_000,
      collectedPaise: 700_000,
      efficiencyPct: '53.8',
      outstandingPaise: 600_000,
      receivedPaise: 700_000,
      onlinePaise: 500_000,
      offlinePaise: 200_000,
    });
    expect(calls.sort()).toEqual(['2026-09-01..2026-09-30', '2026-10-01..2026-10-31']);
    const asc = await run(w.c, 'finance.collection_summary', 'sortBy=billedPaise&sortDir=ASC&limit=1');
    expect(asc.rows.map((r: any) => r.group)).toEqual(['2026-10']);
    expect(asc.totals.billedPaise).toBe(1_300_000);

    const heads = await run(w.c, 'finance.collection_summary', 'groupBy=chargeHead');
    expect(heads.rows).toHaveLength(1);
    expect(heads.rows[0]).toMatchObject({
      group: 'MAINTENANCE',
      billedPaise: 1_300_000,
      receivedPaise: null,
    });
    expect(heads.rows[0].drill).toEqual({ reportKey: 'finance.ageing_by_unit', params: {} });
    const b = await run(w.c, 'finance.collection_summary', `groupBy=building&buildingId=${w.buildingId}`);
    expect(b.rows[0]).toMatchObject({ group: 'A', billedPaise: 1_300_000, receivedPaise: null });
    expect(b.rows[0].drill).toBeUndefined();
    expect(b.totals.receivedPaise).toBeNull();
  });
});

describe('module 12 readers (fake readers: mapping and totals)', () => {
  it('payments register: paidAt from paymentDate, payerMobile null, effective totals; unitLabel sort reads every page', async () => {
    const w = await duesWorld(1);
    const regCalls: any[] = [];
    const row = (id: number, unitLabel: string, amountPaise: number, status = 'CONFIRMED') => ({
      id,
      receiptNo: `RCP/${id}`,
      paymentDate: '2026-10-0' + id,
      unitLabel,
      payerName: 'R*** M****',
      method: 'UPI',
      status,
      referenceNo: null,
      amountPaise,
    });
    const all = [row(1, 'B-1', 100), row(2, 'A-1', 200), row(3, 'A-1', 300, 'REVERSED')];
    setReaders({
      paymentsReports: {
        register: async (_sid: number, q: any) => {
          regCalls.push(q);
          const effOnly = q.status?.includes('CONFIRMED');
          const rows = all.filter(r => !q.status || q.status.includes(r.status));
          return {
            rows: rows.slice((q.page - 1) * q.limit, q.page * q.limit),
            total: rows.length,
            totals: {
              amountPaise: rows.reduce((a, r) => a + r.amountPaise, 0) * (effOnly ? 1 : 1),
              refundedPaise: 0,
            },
          };
        },
      },
    } as never);
    const d = await run(w.c, 'finance.payments_register', 'status=ALL&sortBy=unitLabel&limit=2');
    expect(d.rows.map((r: any) => [r.id, r.unitLabel])).toEqual([
      [2, 'A-1'],
      [3, 'A-1'],
    ]);
    expect(d.rows[0]).toMatchObject({
      paidAt: '2026-10-02',
      payerMobile: null,
      receiptNo: 'RCP/2',
      amountPaise: 200,
    });
    expect(d.totals).toEqual({ count: 3, amountPaise: 300 }); // effective only
    expect(d.columns.map((c: any) => c.key)).not.toContain('payerMobile'); // hidden by default (always null today)
    expect(regCalls[0]).toMatchObject({
      from: '2026-11-01',
      to: '2026-11-04',
      piiClass: 'unmasked',
      page: 1,
      limit: 1000,
    });
    const eff = await run(w.c, 'finance.payments_register', 'method=UPI');
    expect(regCalls.at(-1)).toMatchObject({
      method: ['UPI'],
      status: ['CAPTURED', 'CONFIRMED', 'RECEIVED', 'DEPOSITED', 'CLEARED'],
      sortBy: 'paymentDate',
      sortDir: 'desc',
    });
    expect(eff.totals).toEqual({ count: 2, amountPaise: 300 });
    const rev = await run(w.c, 'finance.payments_register', 'status=REVERSED');
    expect(regCalls.at(-1).status).toEqual(['REVERSED', 'BOUNCED', 'RETURNED']);
    expect(rev.totals).toEqual({ count: 1, amountPaise: 0 });
  });

  it('festival collections: pct, Yes/No, flats, spent from module 13 expenses of the collection', async () => {
    const w = await duesWorld(1);
    const byHeadCalls: any[] = [];
    setReaders({
      paymentsReports: {
        collectionProgress: async (_sid: number, q: any) => ({
          rows: [
            {
              id: 7,
              title: 'Diwali',
              kind: 'FESTIVAL',
              isMandatory: false,
              targetPaise: 300_000,
              collectedPaise: 100_000,
              paidCount: 2,
              requestCount: 9,
            },
          ],
          total: 1,
          totals: { targetPaise: 300_000, collectedPaise: 100_000 },
          _q: q,
        }),
      },
      expenseReports: {
        byHead: async (_sid: number, q: any) => {
          byHeadCalls.push(q);
          return { rows: [], total: 0, totals: { count: 1, amountPaise: 40_000 } };
        },
      },
    } as never);
    const d = await run(w.c, 'finance.collections_progress', 'sortBy=pct&sortDir=DESC');
    expect(d.rows[0]).toMatchObject({
      title: 'Diwali',
      mandatory: 'No',
      pct: '33.3',
      flatsPaid: 2,
      flatsTotal: 9,
      spentPaise: 40_000,
    });
    expect(d.totals).toEqual({ targetPaise: 300_000, collectedPaise: 100_000, pct: '33.3' });
    expect(byHeadCalls[0]).toMatchObject({ collectionId: 7 });
    expect(d.params).toEqual({ status: 'PUBLISHED' });
  });
});

describe('vendor payments and TDS (fake module 21 reader)', () => {
  it('PAN shows the last four only, GST = billed − taxable, outstanding = billed − TDS − paid, totals over every page', async () => {
    const w = await duesWorld(1);
    const calls: any[] = [];
    const v = (
      id: number,
      name: string,
      section: string,
      billed: number,
      taxable: number,
      tds: number,
      paid: number,
    ) => ({
      vendorId: id,
      vendorCode: `V${id}`,
      vendorName: name,
      pan: 'ABCDE1234F',
      tdsSection: section,
      billCount: 1,
      taxableValuePaise: taxable,
      billedPaise: billed,
      paidPaise: paid,
      tdsDeductedPaise: tds,
    });
    const rows = [
      v(1, 'Zed Lifts', '194C', 118_000, 100_000, 2_000, 50_000),
      v(2, 'Alpha CA', '194J', 59_000, 50_000, 5_000, 54_000),
    ];
    setReaders({
      vendorReports: {
        paymentsAndTds: async (_sid: number, q: any) => {
          calls.push(q);
          return {
            rows: rows.slice((q.page - 1) * q.limit, q.page * q.limit),
            total: rows.length,
            totals: {},
            depositsBySection: [],
          };
        },
      },
    } as never);
    const d = await run(w.c, 'finance.vendor_payments_tds', 'financialYear=2026-27&limit=1');
    expect([d.from, d.to]).toEqual(['2026-04-01', '2027-03-31']);
    expect(d.rows).toHaveLength(1);
    expect(d.rows[0]).toMatchObject({
      vendorName: 'Alpha CA',
      panMasked: 'XXXXXX234F',
      section: '194J',
      gstPaise: 9_000,
      outstandingPaise: 0,
    });
    expect(d.rows[0].pan).toBeUndefined();
    expect(d.totals).toMatchObject({
      billedPaise: 177_000,
      gstPaise: 27_000,
      tdsDeductedPaise: 7_000,
      paidPaise: 104_000,
      outstandingPaise: 66_000,
    });
    expect(d.pagination.total).toBe(2);
    const s = await run(
      w.c,
      'finance.vendor_payments_tds',
      'section=194C&sortBy=tdsDeductedPaise&sortDir=DESC',
    );
    expect(calls.at(-1)).toMatchObject({ tdsSection: '194C', from: '2026-04-01', to: '2027-03-31' });
    expect(s.params).toEqual({ vendorId: null, section: '194C', financialYear: null });
  });
});

describe('module 13 reports on the module 13 test books', () => {
  async function books() {
    const w = await duesWorld(1);
    const sid = w.society.id!;
    await sequelize.transaction(t => ensureBooks(t, sid));
    const acc = {
      society: w.society,
      sid,
      user: ctxOf(w.society, w.user.id),
      userId: w.user.id,
      other: ctxOf(w.society, w.user.id),
      sys: ctxOf(w.society, null),
    };
    const b = await reportBooks(acc as never);
    return { w, sid, ...b };
  }

  it('cash book money in vs out: opening + net = closing every month; expense by head equals module 13; fund statement', async () => {
    const { w, sid, sinking } = await books();
    const ie = await run(w.c, 'finance.income_vs_expense');
    expect(ie.rows.map((r: any) => r.month)).toEqual([
      '2026-04',
      '2026-05',
      '2026-06',
      '2026-07',
      '2026-08',
      '2026-09',
      '2026-10',
      '2026-11',
    ]);
    for (const r of ie.rows) {
      expect(r.closingPaise).toBe(r.openingPaise + r.netPaise);
      expect(r.netPaise).toBe(r.moneyInPaise - r.moneyOutPaise);
    }
    for (let i = 1; i < ie.rows.length; i++)
      expect(ie.rows[i].openingPaise).toBe(ie.rows[i - 1].closingPaise);
    expect(ie.totals.closingPaise).toBe(ie.rows.at(-1).closingPaise);
    expect(ie.totals.netPaise).toBe(ie.totals.closingPaise - ie.totals.openingPaise);
    expect(ie.rows[1].drill).toEqual({
      reportKey: 'finance.expense_by_head',
      params: { preset: 'CUSTOM', from: '2026-05-01', to: '2026-05-31' },
    });

    const eh = await run(w.c, 'finance.expense_by_head');
    const m13 = await expenseReports.byHead(
      sid,
      { from: '2026-04-01', to: '2026-11-04' },
      { deadlineMs: 10_000 },
    );
    expect(eh.totals).toEqual({ expenseCount: m13.totals.count, amountPaise: m13.totals.amountPaise });
    expect(eh.rows.reduce((a: number, r: any) => a + r.amountPaise, 0)).toBe(m13.totals.amountPaise);
    expect(eh.rows[0]).toMatchObject({ headCode: expect.any(String), sharePct: expect.any(String) });

    const missing = await w.c('get', '/reports/finance.fund_statement/run');
    expect([missing.status, missing.body.code]).toEqual([400, 'VALIDATION_FAILED']);
    const fs = await run(w.c, 'finance.fund_statement', `fundId=${sinking}`);
    const ref = await accountReports.fundStatement(sid, sinking, '2026-04-01', '2026-11-04', {
      deadlineMs: 10_000,
    });
    expect(fs.rows.map((r: any) => [r.entryDate, r.inPaise, r.outPaise, r.balancePaise])).toEqual(
      ref.rows.map(r => [r.date, r.inPaise, r.outPaise, r.runningPaise]),
    );
    expect(fs.totals).toMatchObject({
      openingPaise: ref.totals.openingPaise,
      closingPaise: ref.totals.closingPaise,
    });
  });

  it('delegated reports keep module 13 rows and totals; general ledger pages through module 13 and needs ledgerAccountId', async () => {
    const { w, sid } = await books();
    const tb = await run(w.c, 'finance.trial_balance', 'asOf=2026-10-31&limit=100');
    const ref = await accountReports.run(
      sid,
      'trial-balance',
      { asOf: '2026-10-31' },
      { deadlineMs: 10_000 },
    );
    expect(tb.rows.map((r: any) => [r.code, r.debitPaise, r.creditPaise])).toEqual(
      ref.rows.slice(0, 100).map(r => [r.code, r.debitPaise, r.creditPaise]),
    );
    expect(tb.totals).toEqual(ref.totals);
    expect(tb.totals.debitPaise).toBe(tb.totals.creditPaise);
    const ie = await run(w.c, 'finance.income_expenditure');
    expect(ie.from).toBe('2026-04-01');
    expect(ie.rows.every((r: any) => ['INCOME', 'EXPENDITURE'].includes(r.section))).toBe(true);
    const gst = await run(w.c, 'finance.gst_summary');
    expect(gst.rows.find((r: any) => r.month === '2026-07')).toMatchObject({
      outputCgstPaise: 9_000,
      outputSgstPaise: 9_000,
    });
    const tds = await run(w.c, 'finance.tds_register', 'financialYear=2026-27');
    expect(tds.rows.map((r: any) => r.deductedPaise + r.depositedPaise)).toContain(20_000);
    for (const k of ['finance.balance_sheet', 'finance.receipts_payments'])
      expect((await run(w.c, k)).rows.length).toBeGreaterThan(0);

    const noAcc = await w.c('get', '/reports/finance.general_ledger/run');
    expect([noAcc.status, noAcc.body.code]).toEqual([400, 'VALIDATION_FAILED']);
    const bank = await ledgerId(sid, '1110-001');
    const gl = await run(
      w.c,
      'finance.general_ledger',
      `ledgerAccountId=${bank}&preset=THIS_FY&limit=2&page=2`,
    );
    const glRef = await accountReports.run(
      sid,
      'general-ledger',
      { ledgerAccountId: bank, from: '2026-04-01', to: '2026-11-04', page: 2, limit: 2 },
      { deadlineMs: 10_000 },
    );
    expect(gl.rows.map((r: any) => r.entryId)).toEqual(glRef.rows.map(r => r.entryId));
    expect(gl.pagination).toEqual({
      page: 2,
      limit: 2,
      total: glRef.total,
      totalPages: Math.ceil(glRef.total / 2),
    });
    expect(gl.totals).toEqual(glRef.totals);
    const sinking = await fundIdByType(sid, 'SINKING');
    expect(
      (await run(w.c, 'finance.trial_balance', `fundId=${sinking}&level=2&includeZero=true`)).rows.length,
    ).toBeGreaterThan(0);
  });
});
