import { now } from '../../lib/clock';
import { addDaysTo } from './reports.dates';
import { computeSocietyKpis, snapshotDateOf } from './reports.kpi';
import { upsertKpiSnapshots, type SnapshotRow } from './reports.snapshots-store';

/**
 * Part 24.1 seed (section 16): 90 days of society KPI snapshots ending today. Today's row is the real computation of the job; the 89
 * earlier days are a deterministic, gentle wave around it (±6 %, weekly and monthly cycles), so trends are non-empty and the latest value
 * is never more than 2σ away (no anomaly rows, README section 7). Idempotent: the upsert overwrites the same keys.
 */
export const SEED_DAYS = 90;

/** Deterministic history value `daysAgo` days before `latest` (integers; a non-negative value stays non-negative). */
export function historyValue(latest: number, daysAgo: number, kpiKey: string): number {
  if (daysAgo === 0 || latest === 0) return latest;
  if (kpiKey === 'units.total') return latest;
  const wave = 0.04 * Math.sin(daysAgo / 7) + 0.02 * Math.cos(daysAgo / 30);
  return Math.round(latest * (1 + wave));
}

export async function seedSocietySnapshots(societyId: number, at: Date = now()): Promise<number> {
  const date = await snapshotDateOf(societyId, at);
  const { rows } = await computeSocietyKpis(societyId, date);
  const all: SnapshotRow[] = [];
  for (let d = SEED_DAYS - 1; d >= 0; d -= 1)
    for (const r of rows)
      all.push({ ...r, snapshotDate: addDaysTo(date, -d), valueInt: historyValue(r.valueInt, d, r.kpiKey) });
  for (let i = 0; i < all.length; i += 1000) await upsertKpiSnapshots(all.slice(i, i + 1000));
  return all.length;
}
