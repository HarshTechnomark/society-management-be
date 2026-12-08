import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { closeDb, KpiSnapshot } from '../../../src/models';
import { JOBS, PACK_SECTIONS } from '../../../src/modules/reports/reports.constants';
import { anomalyOf, anomalyStats, anomalyText } from '../../../src/modules/reports/reports.anomaly';
import { bandOf, inputsOf, riskScore, writeRiskScores } from '../../../src/modules/reports/reports.risk';
import { DATA_UNAVAILABLE, renderCommitteePack } from '../../../src/modules/reports/reports.pack';
import { installAdvancedSeams } from '../../../src/modules/reports/reports.advanced.definitions';
import { reportsSeams } from '../../../src/modules/reports/reports.ports';
import { reportDefinition, reportMeta, type ReadInput } from '../../../src/modules/reports/reports.registry';
import { resetReaders, setReaders } from '../../../src/modules/reports/reports.readers';
import { runReportsJob } from '../../../src/modules/reports/reports.jobs';
import { addDaysTo } from '../../../src/modules/reports/reports.dates';
import { makeSnapshots, reportsWorld, resetReports, type ReportsWorld } from '../../helpers/reports';

/** Part 24.5: anomaly math (T24-51), risk score (T24-52), the three "A" definitions and the committee pack (T24-53). */
afterAll(closeDb);

/** `n` daily points ending 2026-10-30, values from `f(i)` (i = 0 oldest). */
const series = (n: number, f: (i: number) => number) =>
  Array.from({ length: n }, (_, i) => ({ date: addDaysTo('2026-10-30', i - n + 1), value: f(i) }));
/** 99 points of mean 100 and population σ 10 (alternating 90 / 110, 98 of them, plus one 100), then `last`. */
const baseline = (last: number) => {
  const pts = series(99, i => (i === 98 ? 100 : i % 2 ? 110 : 90));
  return [...pts.map(p => ({ ...p, date: addDaysTo(p.date, -1) })), { date: '2026-10-30', value: last }];
};

describe('anomaly flags (BR-24-42, T24-51)', () => {
  it('100 points, μ 100, σ 10: latest 125 flagged (z 2.5), latest 119 not (z 1.9); 59 points: no flag', () => {
    const s = anomalyStats(baseline(125))!;
    expect(s.mean).toBeCloseTo(100, 9);
    expect(s.sigma).toBeCloseTo(Math.sqrt(9800 / 99), 9);
    const hi = anomalyOf('dues.outstanding_paise', baseline(125) as never)!;
    const z = (125 - 100) / Math.sqrt(9800 / 99);
    expect(hi.flagged).toBe(true);
    expect(hi.zScore).toBe(z.toFixed(2));
    // exact σ 10: 50 × 90 and 50 × 110 history
    const exact = [
      ...series(100, i => (i % 2 ? 110 : 90)).map(p => ({ ...p, date: addDaysTo(p.date, -1) })),
      { date: '2026-10-30', value: 125 },
    ];
    expect(anomalyOf('dues.outstanding_paise', exact)!).toMatchObject({ flagged: true, zScore: '2.50' });
    const lo = [...exact.slice(0, -1), { date: '2026-10-30', value: 119 }];
    expect(anomalyOf('dues.outstanding_paise', lo)!).toMatchObject({
      flagged: false,
      zScore: '1.90',
      text: '',
    });
    expect(anomalyOf('dues.outstanding_paise', exact.slice(-59))).toBeNull();
  });

  it('σ = 0, KPIs without anomaly flags and points older than 180 days give no flag', () => {
    expect(
      anomalyOf(
        'issues.open',
        series(90, () => 5),
      ),
    ).toBeNull();
    expect(anomalyOf('balance.total_paise', baseline(500))).toBeNull();
    const old = [
      ...series(100, i => (i % 2 ? 110 : 90)).map(p => ({ ...p, date: addDaysTo(p.date, -200) })),
      { date: '2026-10-30', value: 125 },
    ];
    expect(anomalyOf('issues.open', old)).toBeNull();
  });

  it('text: money in lakh, counts, above / below', () => {
    expect(anomalyText('dues.outstanding_paise', 60_000_000, 18_000_000)).toBe(
      'Outstanding dues is ₹4.2 L above its 6-month average',
    );
    expect(anomalyText('issues.open', 3, 15)).toBe('Open issues is 12 below its 6-month average');
  });

  it('the seam is installed by the definitions file', () => {
    installAdvancedSeams();
    expect(reportsSeams().anomalyOf).toBe(anomalyOf);
    expect(reportsSeams().renderCommitteePack).toBe(renderCommitteePack);
  });
});

describe('default risk score (BR-24-44, T24-52)', () => {
  it('lateCount 4, avgDaysLate 20, overdueNow 1, partial 2, cheque 1 → 76.67 → 77, HIGH, three reasons', () => {
    const r = riskScore({
      invoices: 6,
      lateCount: 4,
      avgDaysLate: 20,
      overdueNow: 1,
      partialPayments: 2,
      chequeReturns: 1,
    })!;
    expect(r.score).toBe(77);
    expect(r.band).toBe('HIGH');
    expect(r.reasons).toEqual([
      'Paid late in 4 of last 6 bills',
      'Paid 20 days late on average',
      'Has an overdue bill now',
    ]);
  });

  it('a flat with 1 invoice has no score; caps; bands', () => {
    expect(
      riskScore({
        invoices: 1,
        lateCount: 1,
        avgDaysLate: 90,
        overdueNow: 1,
        partialPayments: 0,
        chequeReturns: 0,
      }),
    ).toBeNull();
    const max = riskScore({
      invoices: 6,
      lateCount: 9,
      avgDaysLate: 90,
      overdueNow: 1,
      partialPayments: 5,
      chequeReturns: 4,
    })!;
    expect(max.score).toBe(100);
    expect(
      riskScore({
        invoices: 2,
        lateCount: 0,
        avgDaysLate: 0,
        overdueNow: 0,
        partialPayments: 0,
        chequeReturns: 0,
      }),
    ).toEqual({
      score: 0,
      band: 'LOW',
      reasons: [],
    });
    expect([bandOf(70), bandOf(69), bandOf(40), bandOf(39)]).toEqual(['HIGH', 'MEDIUM', 'MEDIUM', 'LOW']);
  });

  it('inputs from payment behaviour: paid late, overdue to asOf, capped at 90, partial payments', () => {
    const i = inputsOf(
      {
        unitId: 1,
        chequeReturns12m: 2,
        invoices: [
          { invoiceId: 1, dueDate: '2026-10-10', settledOn: null, outstandingPaise: 100, paymentCount: 0 }, // 20 days overdue
          {
            invoiceId: 2,
            dueDate: '2026-09-10',
            settledOn: '2026-09-20',
            outstandingPaise: 0,
            paymentCount: 2,
          }, // 10 late
          {
            invoiceId: 3,
            dueDate: '2026-01-10',
            settledOn: '2026-08-10',
            outstandingPaise: 0,
            paymentCount: 1,
          }, // 212 → 90
          {
            invoiceId: 4,
            dueDate: '2026-07-10',
            settledOn: '2026-07-01',
            outstandingPaise: 0,
            paymentCount: 1,
          }, // on time
        ],
      } as never,
      '2026-10-30',
    );
    expect(i).toEqual({
      invoices: 4,
      lateCount: 3,
      avgDaysLate: 30,
      overdueNow: 1,
      partialPayments: 1,
      chequeReturns: 2,
    });
  });
});

describe('advanced reports, risk job and committee pack', () => {
  let w: ReportsWorld;
  beforeAll(async () => {
    await resetReports();
    w = await reportsWorld('PREMIUM', 'Advanced CHS', ['chairman', 'treasurer']);
  }, 180_000);
  beforeEach(() => resetReaders());

  const input = (o: Partial<ReadInput> = {}): ReadInput => ({
    ctx: w.m.treasurer.ctx,
    societyId: w.sid,
    params: {},
    dates: { from: null, to: null, asOf: null },
    page: 1,
    limit: 20,
    sortBy: null,
    sortDir: 'DESC',
    piiClass: 'masked',
    deadlineMs: 10_000,
    ...o,
  });

  const behaviour = (unitIds: number[]) => ({
    rows: [
      {
        unitId: unitIds[0],
        chequeReturns12m: 1,
        invoices: [
          { invoiceId: 1, dueDate: '2026-10-10', settledOn: null, outstandingPaise: 500, paymentCount: 0 },
          {
            invoiceId: 2,
            dueDate: '2026-09-10',
            settledOn: '2026-10-05',
            outstandingPaise: 0,
            paymentCount: 2,
          },
          {
            invoiceId: 3,
            dueDate: '2026-08-10',
            settledOn: '2026-09-01',
            outstandingPaise: 0,
            paymentCount: 2,
          },
          {
            invoiceId: 4,
            dueDate: '2026-07-10',
            settledOn: '2026-08-10',
            outstandingPaise: 0,
            paymentCount: 1,
          },
        ],
      },
      {
        unitId: unitIds[1],
        chequeReturns12m: 0,
        invoices: [
          {
            invoiceId: 5,
            dueDate: '2026-10-10',
            settledOn: '2026-10-01',
            outstandingPaise: 0,
            paymentCount: 1,
          },
          {
            invoiceId: 6,
            dueDate: '2026-09-10',
            settledOn: '2026-09-01',
            outstandingPaise: 0,
            paymentCount: 1,
          },
        ],
      },
      {
        unitId: unitIds[2],
        chequeReturns12m: 0,
        invoices: [
          {
            invoiceId: 7,
            dueDate: '2026-10-10',
            settledOn: '2026-10-01',
            outstandingPaise: 0,
            paymentCount: 1,
          },
        ],
      },
    ],
    total: 3,
  });

  it('reports:risk-score upserts one unit row per scored flat (re-run overwrites); advanced.default_risk reads them', async () => {
    setReaders({ billingReports: { paymentBehaviour: async () => behaviour(w.unitIds) as never } });
    expect(await runReportsJob(JOBS.riskScore, { societyId: w.sid })).toEqual([w.sid]);
    await runReportsJob(JOBS.riskScore, { societyId: w.sid });
    const rows = await KpiSnapshot.findAll({
      where: { societyId: w.sid, kpiKey: 'risk.default_score' },
      order: [['dimensionKey', 'ASC']],
    });
    expect(rows.map(r => [r.dimensionKey, r.snapshotDate, r.unit])).toEqual(
      [`unit:${w.unitIds[0]}`, `unit:${w.unitIds[1]}`].sort().map(d => [d, '2026-10-30', 'COUNT']),
    );
    // flats without an open invoice (no ageing row) still show their owner (LOW #22)
    setReaders({
      billingReports: {
        ownerNames: async (_sid: number, ids: number[]) =>
          new Map(ids.filter(id => id === w.unitIds[1]).map(id => [id, 'Arjun Rao'])),
      },
    });
    const res = await reportDefinition('advanced.default_risk')!.read(input());
    expect(res.total).toBe(2);
    const top = res.rows[0]!;
    // late 4/6 × 40 = 26.67 + avg min((20+25+22+31)/4 = 24.5, 30) + 20 + 2 × 2.5 + 5 = 81.17 → 81
    expect(top).toMatchObject({
      unitId: w.unitIds[0],
      unitLabel: 'A-101',
      score: 81,
      band: 'HIGH',
      reason1: 'Paid late in 4 of last 4 bills',
    });
    expect(res.rows[1]).toMatchObject({
      unitId: w.unitIds[1],
      score: 0,
      band: 'LOW',
      reason1: null,
      ownerName: 'Arjun Rao',
    });
    const band = await reportDefinition('advanced.default_risk')!.read(input({ params: { band: 'LOW' } }));
    expect(band.rows.map(r => r.unitId)).toEqual([w.unitIds[1]]);
    const scoped = await reportDefinition('advanced.default_risk')!.read(
      input({ buildingIds: [w.buildingIds.B] }),
    );
    expect(scoped.total).toBe(0);
  });

  it('a failing payment behaviour reader skips the night (no rows, no error)', async () => {
    setReaders({
      billingReports: {
        paymentBehaviour: async () => {
          throw new Error('down');
        },
      },
    });
    expect(await writeRiskScores(w.sid)).toBe(0);
  });

  it('advanced.kpi_anomalies lists KPIs flagged in the last 7 days the viewer may see', async () => {
    const hist = (last: number, endBack = 0) => [
      ...series(100, i => (i % 2 ? 110 : 90)).map(p => ({ ...p, date: addDaysTo(p.date, -1 - endBack) })),
      { date: addDaysTo('2026-10-30', -endBack), value: last },
    ];
    await makeSnapshots(w.sid, 'issues.open', hist(130, 3)); // flagged 3 days ago
    await makeSnapshots(w.sid, 'dues.overdue_flats', hist(105));
    const ctx = {
      ...w.m.treasurer.ctx,
      permissions: new Set(['helpdesk.tickets.view', 'finance.billing.view']),
    };
    const res = await reportDefinition('advanced.kpi_anomalies')!.read(
      input({ ctx, sortBy: 'kpiKey', sortDir: 'ASC' }),
    );
    // without the KPI's permission the row is not listed
    const blind = { ...w.m.treasurer.ctx, permissions: new Set(['finance.billing.view']) };
    expect((await reportDefinition('advanced.kpi_anomalies')!.read(input({ ctx: blind }))).rows).toEqual([]);
    expect(res.rows).toEqual([
      {
        kpiKey: 'issues.open',
        label: 'Open issues',
        latestValue: 130,
        meanValue: 100,
        zScore: '3.00',
        direction: 'UP',
      },
    ]);
  });

  it('committee pack is PDF only: run answers 422 REPORT_NOT_RUNNABLE; the meta says runnable false', async () => {
    expect(reportMeta('advanced.committee_pack')).toMatchObject({ runnable: false, exportFormats: ['PDF'] });
    await expect(reportDefinition('advanced.committee_pack')!.read(input())).rejects.toMatchObject({
      status: 422,
      code: 'REPORT_NOT_RUNNABLE',
    });
    await expect(
      renderCommitteePack(w.m.chairman.ctx, w.sid, { month: '2026-10', sections: [], format: 'CSV' }),
    ).rejects.toMatchObject({ code: 'REPORT_FORMAT_NOT_SUPPORTED' });
    await expect(
      renderCommitteePack(w.m.chairman.ctx, w.sid, { month: '2026-11', sections: [], format: 'PDF' }),
    ).rejects.toMatchObject({ status: 422 });
  });

  it('T24-53: the compliance reader throwing → PDF still produced, "Data unavailable", failedSections = ["compliance"]', async () => {
    setReaders({
      complianceReports: {
        expiringCount: async () => {
          throw new Error('compliance down');
        },
      },
    });
    const ctx = {
      ...w.m.chairman.ctx,
      permissions: new Set([
        'finance.accounts.view',
        'finance.billing.view',
        'finance.expenses.view',
        'helpdesk.tickets.view',
        'security.visitors.view',
        'documents.compliance.view',
      ]),
    };
    const out = await renderCommitteePack(ctx, w.sid, {
      month: '2026-10',
      sections: [...PACK_SECTIONS],
      format: 'PDF',
    });
    expect(out.failedSections).toEqual(['compliance']);
    const pdf = out.content.toString('latin1');
    expect(pdf.startsWith('%PDF-1.4')).toBe(true);
    expect(pdf).toContain(DATA_UNAVAILABLE);
    expect(pdf).toContain('Monthly committee pack - October 2026');
    expect(pdf).toContain('Society balance');
    // the header is in society time, not UTC (LOW #17)
    expect(pdf).toContain('Asia/Kolkata');
    expect(pdf).not.toContain(' UTC.');
  });

  it('sections the requester may not see are left out (not failed)', async () => {
    const ctx = { ...w.m.chairman.ctx, permissions: new Set(['finance.accounts.view']) };
    const out = await renderCommitteePack(ctx, w.sid, {
      month: '2026-09',
      sections: ['balance', 'helpdesk'],
      format: 'PDF',
    });
    expect(out.failedSections).toEqual([]);
    const pdf = out.content.toString('latin1');
    expect(pdf).toContain('Society balance');
    expect(pdf).not.toContain('Helpdesk');
  });
});
