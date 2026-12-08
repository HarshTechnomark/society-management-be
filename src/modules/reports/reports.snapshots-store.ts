import { Op, type Transaction } from 'sequelize';
import { KpiSnapshot } from '../../models';
import { now } from '../../lib/clock';
import { addDaysTo, societyToday } from './reports.dates';
import type { KpiUnit } from './reports.constants';

/**
 * `kpi_snapshots` access shared by 24.1 (snapshot jobs, trends), 24.5 (risk score, anomalies) and module 07 (platform series).
 * Inserts name their columns explicitly so the generated `scopeSocietyId` is never written (7.3 Sequelize note).
 */
export interface SnapshotRow {
  societyId: number | null;
  snapshotDate: string;
  kpiKey: string;
  dimensionKey?: string;
  valueInt: number;
  unit: KpiUnit;
}
const FIELDS = [
  'scope',
  'societyId',
  'snapshotDate',
  'kpiKey',
  'dimensionKey',
  'valueInt',
  'unit',
  'computedAt',
  'createdAt',
  'updatedAt',
] as const;

/** Upsert on `uq_kpi_snapshots_key` (BR-24-39: a re-run on the same local date overwrites). */
export async function upsertKpiSnapshots(rows: SnapshotRow[], t?: Transaction): Promise<number> {
  if (!rows.length) return 0;
  const at = now();
  await KpiSnapshot.bulkCreate(
    rows.map(r => ({
      scope: r.societyId === null ? ('PLATFORM' as const) : ('SOCIETY' as const),
      societyId: r.societyId,
      snapshotDate: r.snapshotDate,
      kpiKey: r.kpiKey,
      dimensionKey: r.dimensionKey ?? 'ALL',
      valueInt: Math.trunc(r.valueInt),
      unit: r.unit,
      computedAt: at,
      createdAt: at,
      updatedAt: at,
    })),
    {
      fields: [...FIELDS],
      updateOnDuplicate: ['valueInt', 'unit', 'computedAt', 'updatedAt'],
      transaction: t,
    },
  );
  return rows.length;
}

/**
 * Daily series ascending by date for the last `days` days ending `endDate` (inclusive); missing days are not filled (BR-24-43).
 * `societyId` null reads the platform scope.
 */
export async function snapshotSeries(
  societyId: number | null,
  kpiKey: string,
  days: number,
  opts: { dimensionKey?: string; endDate?: string } = {},
): Promise<{ date: string; value: number }[]> {
  const end = opts.endDate ?? societyToday('Asia/Kolkata', now());
  const from = addDaysTo(end, -(Math.min(days, 366) - 1));
  const rows = await KpiSnapshot.findAll({
    attributes: ['snapshotDate', 'valueInt'],
    where: {
      scope: societyId === null ? 'PLATFORM' : 'SOCIETY',
      societyId: societyId ?? { [Op.is]: null },
      kpiKey,
      dimensionKey: opts.dimensionKey ?? 'ALL',
      snapshotDate: { [Op.between]: [from, end] },
    },
    order: [['snapshotDate', 'ASC']],
  });
  return rows.map(r => ({ date: String(r.snapshotDate), value: Number(r.valueInt) }));
}

/** Module 07 (17 cross-module): platform series for its charts. */
export const kpiSnapshots = {
  series: (kpiKey: string, days: number) => snapshotSeries(null, kpiKey, days),
};
