import { now } from '../../lib/clock';
import { AppError } from '../../utils/errors';
import { getEntitlements, featureAllowed } from '../subscriptions/entitlements.service';
import {
  ANOMALY_REPORT_DAYS,
  ERR,
  LIMITS,
  PACK_SECTIONS,
  RISK_BANDS,
  type RiskBand,
} from './reports.constants';
import { anomalyOf, anomalyStats } from './reports.anomaly';
import { addDaysTo, societyToday } from './reports.dates';
import { pageRows, stableSort } from './reports.paging';
import { renderCommitteePack } from './reports.pack';
import { setReportsSeams } from './reports.ports';
import { read, readers } from './reports.readers';
import { KPI_META, registerReport, type ReadInput, type ReadResult } from './reports.registry';
import { bandOf, computeRisk, latestRiskRows } from './reports.risk';
import { snapshotSeries } from './reports.snapshots-store';

/**
 * Part 24.5 definitions (README D8) of the three "A" reports `advanced.default_risk`, `advanced.kpi_anomalies` and
 * `advanced.committee_pack` (5.3.1), plus the two seams this part owns (`anomalyOf`, `renderCommitteePack`). Imported once by
 * `reports.definitions.ts`; tests that reset the seams call `installAdvancedSeams()`.
 */
export function installAdvancedSeams(): void {
  setReportsSeams({ anomalyOf, renderCommitteePack });
}
installAdvancedSeams();

const todayOf = (input: ReadInput) => societyToday(input.ctx.society?.timezone || 'Asia/Kolkata', now());

// ------------------------------------------------------------------ advanced.default_risk (BR-24-44, BR-24-45)
async function readRisk(input: ReadInput): Promise<ReadResult> {
  const { societyId, deadlineMs } = input;
  const latest = await latestRiskRows(societyId);
  if (!latest.date || !latest.scores.size) return { rows: [], total: 0, totals: { flats: 0, high: 0 } };
  const units = await read(() => readers().units.listActive(societyId), deadlineMs);
  const scope = input.buildingIds ? new Set(input.buildingIds) : null;
  const label = new Map(
    units.filter(u => !scope || scope.has(Number(u.buildingId))).map(u => [Number(u.id), String(u.label)]),
  );
  // reasons are recomputed from the same payment behaviour at the snapshot date (the snapshot stores only the score)
  const reasons = new Map(
    (await computeRisk(societyId, latest.date, deadlineMs)).map(r => [r.unitId, r.reasons]),
  );
  const ageing = await read(
    () =>
      readers().billingReports.ageingByUnit(
        societyId,
        todayOf(input),
        { page: 1, limit: 100_000, sortDir: 'asc', sortBy: 'unitLabel' },
        { deadlineMs },
      ),
    deadlineMs,
  );
  const dues = new Map(ageing.rows.map(r => [r.unitId, r]));
  // flats with no open invoice have no ageing row: their owner comes from module 11's owner lookup (LOW #22)
  const noOwner = [...latest.scores.keys()].filter(id => label.has(id) && !dues.get(id)?.ownerName);
  const owners = noOwner.length
    ? await read(() => readers().billingReports.ownerNames(societyId, noOwner, todayOf(input)), deadlineMs)
    : new Map<number, string>();
  const band = input.params.band as RiskBand | undefined;
  const all = [...latest.scores]
    .filter(([unitId]) => label.has(unitId))
    .map(([unitId, score]) => {
      const why = reasons.get(unitId) ?? [];
      const d = dues.get(unitId);
      return {
        unitId,
        unitLabel: label.get(unitId)!,
        ownerName: d?.ownerName || owners.get(unitId) || null,
        score,
        band: bandOf(score),
        overduePaise: d ? d.totalPaise - d.notDuePaise : 0,
        reason1: why[0] ?? null,
        reason2: why[1] ?? null,
        reason3: why[2] ?? null,
      };
    })
    .filter(r => !band || r.band === band);
  const sorted = stableSort(all, input.sortBy ?? 'score', input.sortDir, 'unitId');
  return {
    rows: pageRows(sorted, input.page, input.limit),
    total: all.length,
    totals: { flats: all.length, high: all.filter(r => r.band === 'HIGH').length },
    extras: { asOf: latest.date, advisory: true },
  };
}

registerReport({
  key: 'advanced.default_risk',
  version: 1,
  columns: [
    { key: 'unitLabel', label: 'Flat', type: 'TEXT', sortable: true, defaultVisible: true },
    { key: 'ownerName', label: 'Owner', type: 'TEXT', defaultVisible: true },
    { key: 'score', label: 'Risk score', type: 'INT', sortable: true, defaultVisible: true },
    { key: 'band', label: 'Band', type: 'ENUM', defaultVisible: true },
    { key: 'overduePaise', label: 'Overdue', type: 'MONEY', sortable: true, defaultVisible: true },
    { key: 'reason1', label: 'Main reason', type: 'TEXT', defaultVisible: true },
    { key: 'reason2', label: 'Second reason', type: 'TEXT', defaultVisible: true },
    { key: 'reason3', label: 'Third reason', type: 'TEXT', defaultVisible: false },
  ],
  filters: [{ name: 'band', type: 'ENUM', enum: RISK_BANDS }],
  sortWhitelist: ['score', 'unitLabel', 'overduePaise'],
  defaultSort: { sortBy: 'score', sortDir: 'DESC' },
  rowKey: 'unitId',
  drill: [{ column: 'unitLabel', reportKey: 'finance.ageing_by_unit', params: ['unitId'] }],
  read: readRisk,
  rowDrill: row => ({ reportKey: 'finance.ageing_by_unit', params: { unitId: row.unitId } }),
});

// ------------------------------------------------------------------ advanced.kpi_anomalies (BR-24-42)
async function readAnomalies(input: ReadInput): Promise<ReadResult> {
  const { ctx, societyId } = input;
  const today = todayOf(input);
  const ent = await getEntitlements(societyId);
  const kpis = KPI_META.filter(
    k =>
      k.anomaly &&
      k.scope === 'SOCIETY' &&
      (!k.permission || ctx.permissions?.has(k.permission)) &&
      (!k.feature || featureAllowed(ent, k.feature, 'read')),
  );
  const rows = [];
  for (const k of kpis) {
    const series = await snapshotSeries(societyId, k.key, LIMITS.anomalyWindowDays + ANOMALY_REPORT_DAYS, {
      endDate: today,
    });
    // the most recent day of the last 7 on which the KPI was flagged
    for (let back = 0; back < ANOMALY_REPORT_DAYS; back++) {
      const day = addDaysTo(today, -back);
      const upTo = series.filter(p => p.date <= day);
      if (upTo[upTo.length - 1]?.date !== day) continue;
      const s = anomalyStats(upTo);
      if (!s || Math.abs(s.z) < LIMITS.anomalySigma) continue;
      rows.push({
        kpiKey: k.key,
        label: k.label,
        latestValue: s.latest,
        meanValue: Math.round(s.mean),
        zScore: s.z.toFixed(2),
        direction: s.z > 0 ? 'UP' : 'DOWN',
      });
      break;
    }
  }
  const sorted = stableSort(rows, input.sortBy ?? 'kpiKey', input.sortDir, 'kpiKey');
  return {
    rows: pageRows(sorted, input.page, input.limit),
    total: rows.length,
    totals: { flagged: rows.length },
  };
}

registerReport({
  key: 'advanced.kpi_anomalies',
  version: 1,
  columns: [
    { key: 'kpiKey', label: 'KPI key', type: 'TEXT', sortable: true, defaultVisible: false },
    { key: 'label', label: 'KPI', type: 'TEXT', defaultVisible: true },
    { key: 'latestValue', label: 'Latest value', type: 'INT', defaultVisible: true },
    { key: 'meanValue', label: '6-month average', type: 'INT', defaultVisible: true },
    { key: 'zScore', label: 'Standard deviations', type: 'TEXT', defaultVisible: true },
    { key: 'direction', label: 'Direction', type: 'ENUM', defaultVisible: true },
  ],
  filters: [],
  sortWhitelist: ['kpiKey'],
  defaultSort: { sortBy: 'kpiKey', sortDir: 'ASC' },
  rowKey: 'kpiKey',
  drill: [],
  read: readAnomalies,
});

// ------------------------------------------------------------------ advanced.committee_pack (PDF only, runnable: false)
registerReport({
  key: 'advanced.committee_pack',
  version: 1,
  columns: [],
  filters: [
    {
      name: 'sections',
      type: 'ENUM_LIST',
      enum: PACK_SECTIONS,
    },
  ],
  sortWhitelist: [],
  defaultSort: null,
  rowKey: 'section',
  drill: [],
  read: async () => {
    throw new AppError(422, ERR.reportNotRunnable, 'The committee pack is a PDF: export it instead');
  },
});
