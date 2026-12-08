import { Op, QueryTypes } from 'sequelize';
import { logger } from '../../lib/logger';
import { now } from '../../lib/clock';
import { KpiSnapshot, sequelize } from '../../models';
import { JOBS, LIMITS } from './reports.constants';
import { addDaysTo, societyToday } from './reports.dates';
import { setJobSlot } from './reports.jobs';
import { computePlatformKpis, computeSocietyKpis, snapshotDateOf } from './reports.kpi';
import { upsertKpiSnapshots } from './reports.snapshots-store';

/**
 * Part 24.1 jobs (9.1): `reports:kpi-snapshot` (per society, 23:50 local, BR-24-39), `reports:kpi-snapshot-platform` (00:30 IST,
 * BR-24-40) and `reports:kpi-retention` (Sundays, BR-24-41). The foundation's runner walks the societies and applies the state and plan
 * gates; these slots only compute and write.
 */

/** BR-24-39: one society's rows for its local date; upsert (a re-run overwrites). Returns the counts for tests and logs. */
export async function snapshotSociety(
  societyId: number,
  at: Date = now(),
): Promise<{ written: number; skipped: string[] }> {
  const date = await snapshotDateOf(societyId, at);
  const { rows, skipped } = await computeSocietyKpis(societyId, date);
  const written = await upsertKpiSnapshots(rows);
  logger.info({ societyId, date, written, skipped }, 'kpi snapshot written');
  return { written, skipped };
}

export async function snapshotPlatform(at: Date = now()): Promise<{ written: number; skipped: string[] }> {
  const { rows, skipped } = await computePlatformKpis(at);
  return { written: await upsertKpiSnapshots(rows), skipped };
}

/**
 * BR-24-41: deletes `ALL` and building rows older than 400 days and `unit:<id>` rows older than 35 days, in batches of 5,000. Runs only
 * on Sundays (Asia/Kolkata, README D7) unless `force`. Returns the rows deleted.
 */
export async function purgeOldSnapshots(at: Date = now(), opts: { force?: boolean } = {}): Promise<number> {
  const today = societyToday('Asia/Kolkata', at);
  if (!opts.force && new Date(`${today}T00:00:00Z`).getUTCDay() !== 0) return 0;
  const cutAll = addDaysTo(today, -LIMITS.retentionDaysAll);
  const cutUnit = addDaysTo(today, -LIMITS.retentionDaysUnit);
  let total = 0;
  const batch = async (where: string, cut: string): Promise<number> => {
    let deleted = 0;
    for (;;) {
      const [res] = await sequelize.query(
        `DELETE FROM kpi_snapshots WHERE snapshotDate < :cut AND ${where} ORDER BY id LIMIT ${LIMITS.retentionBatch}`,
        { replacements: { cut }, type: QueryTypes.RAW },
      );
      const n = Number((res as { affectedRows?: number }).affectedRows ?? 0);
      deleted += n;
      if (n < LIMITS.retentionBatch) return deleted;
    }
  };
  total += await batch("dimensionKey NOT LIKE 'unit:%'", cutAll);
  total += await batch("dimensionKey LIKE 'unit:%'", cutUnit);
  logger.info({ total, cutAll, cutUnit }, 'kpi retention done');
  return total;
}

/** Snapshot count for a society (tests and the seed). */
export const countSnapshots = (societyId: number | null): Promise<number> =>
  KpiSnapshot.count({ where: { societyId: societyId ?? { [Op.is]: null } } });

/** Fills the three slots (called from `registerReportsJobs`; idempotent). */
export function registerDashboardJobs(): void {
  setJobSlot(JOBS.kpiSnapshot, async societyId => {
    await snapshotSociety(societyId);
  });
  setJobSlot(JOBS.kpiSnapshotPlatform, async () => {
    await snapshotPlatform();
  });
  setJobSlot(JOBS.kpiRetention, async () => {
    await purgeOldSnapshots();
  });
}
