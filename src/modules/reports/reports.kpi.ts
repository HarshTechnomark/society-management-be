import { Op } from 'sequelize';
import { logger } from '../../lib/logger';
import { now } from '../../lib/clock';
import { Society } from '../../models';
import { buildings } from '../society-setup/society-setup.public';
import { LIMITS } from './reports.constants';
import { addDaysTo, monthOf, societyToday } from './reports.dates';
import { read, readers, readOpts, type ReadOpts } from './reports.readers';
import { KPI_META, kpiMeta } from './reports.registry';
import type { SnapshotRow } from './reports.snapshots-store';

/**
 * Part 24.1: the KPI computations of section 5.5 (BR-24-39, 40). One function per reader call; each returns the KPI values it feeds, so a
 * failing reader skips only its own KPIs (the others still write). Every figure comes from `readers()` (BR-24-3).
 */

export type KpiValues = Record<string, number | null>;
/** Per-building values: kpiKey → buildingId → value. */
export type BuildingValues = Record<string, Map<number, number>>;

interface Source {
  name: string;
  run(societyId: number, date: string, o: ReadOpts): Promise<{ all: KpiValues; byBuilding?: BuildingValues }>;
}

const bpOf = (pct: string | null): number | null => (pct === null ? null : Math.round(Number(pct) * 100));

/** The society KPI sources (5.5); `risk.*` is written by 24.5, `platform.*` by the platform job. */
const SOURCES: Source[] = [
  {
    name: 'payments',
    async run(sid, date, o) {
      const s = await read(() => readers().paymentsReports.summary(sid, date, date, o), o.deadlineMs);
      return { all: { 'collection.today_paise': s.receivedPaise } };
    },
  },
  {
    name: 'billing',
    async run(sid, date, o) {
      const s = await read(() => readers().billingReports.summary(sid, monthOf(date), o), o.deadlineMs);
      const blds = await read(() => buildings.list(sid), o.deadlineMs);
      const byBuilding = new Map<number, number>();
      for (const b of blds) {
        const r = await read(
          () =>
            readers().billingReports.ageingByUnit(
              sid,
              date,
              { page: 1, limit: 1, sortDir: 'asc', sortBy: 'unitLabel', buildingIds: [b.id] },
              o,
            ),
          o.deadlineMs,
        );
        byBuilding.set(b.id, r.totals.totalPaise);
      }
      return {
        all: {
          'collection.month_billed_paise': s.billedPaise,
          'collection.month_collected_paise': s.collectedPaise,
          'collection.month_efficiency_bp': bpOf(s.efficiencyPct),
          'dues.outstanding_paise': s.outstandingPaise,
          'dues.overdue_flats': s.overdueFlats,
        },
        byBuilding: { 'dues.outstanding_paise': byBuilding },
      };
    },
  },
  {
    name: 'balance',
    async run(sid, _date, o) {
      const b = await read(() => readers().balance.get(sid), o.deadlineMs);
      return { all: { 'balance.total_paise': b.totalPaise, 'balance.in_bank_paise': b.inBankPaise } };
    },
  },
  {
    name: 'helpdesk',
    async run(sid, _date, o) {
      const c = await read(() => readers().helpdeskReports.openCounts(sid), o.deadlineMs);
      const open = await read(() => readers().helpdeskReports.openByBuilding(sid), o.deadlineMs);
      const blds = await read(() => buildings.list(sid), o.deadlineMs);
      const byBuilding = new Map(blds.map(b => [b.id, open.get(b.id) ?? 0]));
      return {
        all: { 'issues.open': c.open, 'issues.p1_open': c.p1, 'issues.breached_open': c.breached },
        byBuilding: { 'issues.open': byBuilding },
      };
    },
  },
  {
    name: 'gate',
    async run(sid, date, o) {
      const rows = await read(() => readers().gateStats.daily(sid, date, date), o.deadlineMs);
      return {
        all: { 'visitors.entries': rows.find(r => r.date === date)?.entries ?? rows[0]?.entries ?? 0 },
      };
    },
  },
  {
    name: 'staff',
    async run(sid, date, o) {
      const s = await read(() => readers().staffStats.today(sid, date), o.deadlineMs);
      return { all: { 'staff.present': s.staffPresent } };
    },
  },
  {
    name: 'compliance',
    async run(sid, _date, o) {
      const c = await read(
        () => readers().complianceReports.expiringCount(sid, LIMITS.dueSoonDays),
        o.deadlineMs,
      );
      return { all: { 'compliance.expiring': c.expiring, 'compliance.overdue': c.overdue } };
    },
  },
  {
    name: 'units',
    async run(sid, _date, o) {
      const total = await read(() => readers().units.count(sid), o.deadlineMs);
      const list = await read(() => readers().units.listActive(sid), o.deadlineMs);
      const occ = list.length
        ? await read(
            () =>
              readers().residents.occupancyOf(
                sid,
                list.map(u => u.id),
              ),
            o.deadlineMs,
          )
        : new Map<number, string>();
      let vacant = 0;
      let rented = 0;
      const vacantBy = new Map<number, number>();
      for (const u of list) {
        const state = occ.get(u.id);
        if (!vacantBy.has(u.buildingId)) vacantBy.set(u.buildingId, 0);
        if (state === 'VACANT') {
          vacant += 1;
          vacantBy.set(u.buildingId, vacantBy.get(u.buildingId)! + 1);
        } else if (state === 'RENTED') rented += 1;
      }
      return {
        all: {
          'units.total': Number(total),
          'occupancy.vacant_units': vacant,
          'occupancy.rented_units': rented,
        },
        byBuilding: { 'occupancy.vacant_units': vacantBy },
      };
    },
  },
];

/** Names of the sources, for tests (`skipped` lists them). */
export const KPI_SOURCE_NAMES = SOURCES.map(s => s.name);

export interface SocietyKpiResult {
  rows: SnapshotRow[];
  /** Sources whose reader failed (logged; their KPIs are not written). */
  skipped: string[];
}

/**
 * BR-24-39: computes every society KPI of 5.5 for `date` (society-local). A null value (efficiency with nothing billed) is not stored.
 * Per-building rows for `dues.outstanding_paise`, `issues.open`, `occupancy.vacant_units`.
 */
export async function computeSocietyKpis(societyId: number, date: string): Promise<SocietyKpiResult> {
  const o = readOpts('job');
  const rows: SnapshotRow[] = [];
  const skipped: string[] = [];
  const results = await Promise.allSettled(SOURCES.map(s => s.run(societyId, date, o)));
  results.forEach((r, i) => {
    const source = SOURCES[i]!;
    if (r.status === 'rejected') {
      skipped.push(source.name);
      logger.warn(
        { err: r.reason, societyId, source: source.name },
        'kpi snapshot: source failed, its KPIs skipped',
      );
      return;
    }
    for (const [kpiKey, value] of Object.entries(r.value.all)) {
      const meta = kpiMeta(kpiKey);
      if (!meta || value === null || !Number.isFinite(value)) continue;
      rows.push({ societyId, snapshotDate: date, kpiKey, valueInt: value, unit: meta.unit });
    }
    for (const [kpiKey, map] of Object.entries(r.value.byBuilding ?? {})) {
      const meta = kpiMeta(kpiKey)!;
      for (const [buildingId, value] of map)
        rows.push({
          societyId,
          snapshotDate: date,
          kpiKey,
          dimensionKey: `building:${buildingId}`,
          valueInt: value,
          unit: meta.unit,
        });
    }
  });
  return { rows, skipped };
}

/** The society-local date a snapshot run writes (the job runs at 23:50 local, D7). */
export async function snapshotDateOf(societyId: number, at: Date = now()): Promise<string> {
  const s = await Society.findByPk(societyId, { attributes: ['timezone'] });
  return societyToday(s?.timezone || 'Asia/Kolkata', at);
}

/**
 * BR-24-40: platform KPIs for the previous Asia/Kolkata day (the job runs at 00:30). Platform readers only; no society data leaves.
 * `platform.active_societies` counts societies ACTIVE or PAST_DUE; `platform.mrr_paise` is the current MRR of module 06.
 */
export async function computePlatformKpis(
  at: Date = now(),
): Promise<{ rows: SnapshotRow[]; skipped: string[] }> {
  const date = addDaysTo(societyToday('Asia/Kolkata', at), -1);
  const o = readOpts('job');
  const rows: SnapshotRow[] = [];
  const skipped: string[] = [];
  try {
    const n = await read(
      () => Society.count({ where: { status: { [Op.in]: ['ACTIVE', 'PAST_DUE'] } } }),
      o.deadlineMs,
    );
    rows.push({
      societyId: null,
      snapshotDate: date,
      kpiKey: 'platform.active_societies',
      valueInt: n,
      unit: 'COUNT',
    });
  } catch (err) {
    skipped.push('platform.active_societies');
    logger.warn({ err }, 'platform kpi snapshot: active societies failed');
  }
  try {
    const m = await read(
      () => readers().platformBilling.getMrrSummary({ asOf: at, comparedTo: at }),
      o.deadlineMs,
    );
    rows.push({
      societyId: null,
      snapshotDate: date,
      kpiKey: 'platform.mrr_paise',
      valueInt: m.mrrPaise,
      unit: 'PAISE',
    });
  } catch (err) {
    skipped.push('platform.mrr_paise');
    logger.warn({ err }, 'platform kpi snapshot: MRR failed');
  }
  return { rows, skipped };
}

/** Society KPI keys a snapshot run may write (5.5 minus `risk.*` and `platform.*`). */
export const SOCIETY_SNAPSHOT_KEYS = KPI_META.filter(
  k => k.scope === 'SOCIETY' && !k.key.startsWith('risk.'),
).map(k => k.key);
