import { Op } from 'sequelize';
import { KpiSnapshot, Society } from '../../models';
import { now } from '../../lib/clock';
import { logger } from '../../lib/logger';
import { LIMITS, RISK_BAND_MIN, RISK_KPI, type RiskBand } from './reports.constants';
import { daysBetween, societyToday } from './reports.dates';
import { read, readers, readOpts } from './reports.readers';
import { upsertKpiSnapshots } from './reports.snapshots-store';

/**
 * Part 24.5: default risk score (BR-24-44, BR-24-45, T24-52). Advisory only: it is written to `kpi_snapshots` (`risk.default_score`,
 * dimension `unit:<id>`) by the nightly `reports:risk-score` job and read by `advanced.default_risk`. It never triggers any action and
 * its only inputs are payment behaviour (`billingReports.paymentBehaviour`); no personal attribute is read.
 */
export interface RiskInputs {
  /** Invoices considered (the last 6 paid or overdue); fewer than 2 means no score. */
  invoices: number;
  lateCount: number;
  avgDaysLate: number;
  overdueNow: 0 | 1;
  partialPayments: number;
  chequeReturns: number;
}
export interface RiskScore {
  score: number;
  band: RiskBand;
  /** The three largest weighted parts in plain words (fewer when fewer parts are above zero). */
  reasons: string[];
}

const round2 = (x: number) => Math.round(x * 1e9) / 1e9;

/** The weighted parts of BR-24-44 (maximum 40 + 30 + 20 + 5 + 5 = 100). */
function parts(i: RiskInputs): { weight: number; text: string }[] {
  const late = Math.min(i.lateCount, LIMITS.riskInvoices);
  const avg = Math.min(i.avgDaysLate, 30);
  const partial = Math.min(i.partialPayments, 2);
  const cheque = Math.min(i.chequeReturns, 1);
  const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;
  return [
    { weight: (late / LIMITS.riskInvoices) * 40, text: `Paid late in ${late} of last ${i.invoices} bills` },
    { weight: avg, text: `Paid ${Math.round(i.avgDaysLate)} days late on average` },
    { weight: i.overdueNow * 20, text: 'Has an overdue bill now' },
    { weight: partial * 2.5, text: `Paid ${plural(i.partialPayments, 'bill', 'bills')} in parts` },
    {
      weight: cheque * 5,
      text: `${plural(i.chequeReturns, 'cheque', 'cheques')} returned in the last 12 months`,
    },
  ];
}

export const bandOf = (score: number): RiskBand =>
  score >= RISK_BAND_MIN.HIGH ? 'HIGH' : score >= RISK_BAND_MIN.MEDIUM ? 'MEDIUM' : 'LOW';

/** BR-24-44 score, band and reasons; null when fewer than 2 invoices. */
export function riskScore(i: RiskInputs): RiskScore | null {
  if (i.invoices < 2) return null;
  const p = parts(i);
  const raw = round2(p.reduce((s, x) => s + x.weight, 0));
  const score = Math.min(100, Math.floor(raw + 0.5));
  const reasons = p
    .map((x, idx) => ({ ...x, idx }))
    .filter(x => x.weight > 0)
    .sort((a, b) => b.weight - a.weight || a.idx - b.idx)
    .slice(0, 3)
    .map(x => x.text);
  return { score, band: bandOf(score), reasons };
}

type Behaviour = Awaited<
  ReturnType<ReturnType<typeof readers>['billingReports']['paymentBehaviour']>
>['rows'][number];

/** BR-24-44 inputs of one flat at `asOf` (days late of overdue invoices counted to `asOf`, each capped at 90). */
export function inputsOf(row: Behaviour, asOf: string): RiskInputs {
  const late = (from: string, to: string) => Math.max(0, daysBetween(from, to) - 1);
  let lateCount = 0;
  let daysLate = 0;
  let overdueNow: 0 | 1 = 0;
  let partialPayments = 0;
  for (const inv of row.invoices) {
    const overdue = inv.outstandingPaise > 0 && inv.dueDate < asOf;
    const d = overdue ? late(inv.dueDate, asOf) : inv.settledOn ? late(inv.dueDate, inv.settledOn) : 0;
    if (overdue) overdueNow = 1;
    if (d > 0) lateCount++;
    daysLate += Math.min(d, 90);
    if (inv.paymentCount > 1) partialPayments++;
  }
  const n = row.invoices.length;
  return {
    invoices: n,
    lateCount,
    // mean over the invoices considered (on-time ones count 0 days)
    avgDaysLate: n ? daysLate / n : 0,
    overdueNow,
    partialPayments,
    chequeReturns: row.chequeReturns12m,
  };
}

export interface UnitRisk extends RiskScore {
  unitId: number;
  inputs: RiskInputs;
}

/** Scores of every flat with a score at `asOf` (job deadlines). */
export async function computeRisk(
  societyId: number,
  asOf: string,
  deadlineMs = readOpts('job').deadlineMs,
): Promise<UnitRisk[]> {
  const b = await read(
    () => readers().billingReports.paymentBehaviour(societyId, asOf, { deadlineMs }),
    deadlineMs,
  );
  const out: UnitRisk[] = [];
  for (const row of b.rows) {
    const inputs = inputsOf(row, asOf);
    const s = riskScore(inputs);
    if (s) out.push({ unitId: Number(row.unitId), inputs, ...s });
  }
  return out;
}

async function timezoneOf(societyId: number): Promise<string> {
  const s = await Society.findByPk(societyId, { attributes: ['timezone'] });
  return (s?.timezone as string | undefined) || 'Asia/Kolkata';
}

/** Job body of `reports:risk-score` (Premium societies: the job's plan gate). Upserts one row per scored flat; returns the count. */
export async function writeRiskScores(societyId: number): Promise<number> {
  const date = societyToday(await timezoneOf(societyId), now());
  let scores: UnitRisk[];
  try {
    scores = await computeRisk(societyId, date);
  } catch (err) {
    // 9.1: skip when the reader fails; the next night tries again
    logger.warn({ err, societyId }, 'reports risk score skipped: payment behaviour unavailable');
    return 0;
  }
  return upsertKpiSnapshots(
    scores.map(s => ({
      societyId,
      snapshotDate: date,
      kpiKey: RISK_KPI,
      dimensionKey: `unit:${s.unitId}`,
      valueInt: s.score,
      unit: 'COUNT' as const,
    })),
  );
}

/** Latest `risk.default_score` rows of a society: `{ date, scores: Map<unitId, score> }` (empty when the job never ran). */
export async function latestRiskRows(
  societyId: number,
): Promise<{ date: string | null; scores: Map<number, number> }> {
  const last = await KpiSnapshot.max<string, KpiSnapshot>('snapshotDate', {
    where: { scope: 'SOCIETY', societyId, kpiKey: RISK_KPI, dimensionKey: { [Op.like]: 'unit:%' } },
  });
  if (!last) return { date: null, scores: new Map() };
  const date = String(last).slice(0, 10);
  const rows = await KpiSnapshot.findAll({
    attributes: ['dimensionKey', 'valueInt'],
    where: {
      scope: 'SOCIETY',
      societyId,
      kpiKey: RISK_KPI,
      snapshotDate: date,
      dimensionKey: { [Op.like]: 'unit:%' },
    },
  });
  return {
    date,
    scores: new Map(rows.map(r => [Number(String(r.dimensionKey).slice(5)), Number(r.valueInt)])),
  };
}
