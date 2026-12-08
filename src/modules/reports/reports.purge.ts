import { sequelize } from '../../models';
import { registerPurgeHandler } from '../societies/societies.purge';

/**
 * Module 05 purge handler of module 24 (9.4, T24-58): order 190; deletes `scheduled_reports`, `saved_reports`, `kpi_snapshots` of the society
 * in that order (schedules reference saved reports) and returns `{ deleted, anonymised: 0 }`. Export files go with module 01's file purge.
 */
export const PURGE_ORDER = 190;
export const PURGE_TABLES = ['scheduled_reports', 'saved_reports', 'kpi_snapshots'];

export async function purgeReports(societyId: number): Promise<{ deleted: number; anonymised: number }> {
  return sequelize.transaction(async t => {
    let deleted = 0;
    for (const table of PURGE_TABLES) {
      const [, meta] = await sequelize.query(`DELETE FROM ${table} WHERE societyId = :societyId`, {
        replacements: { societyId },
        transaction: t,
      });
      deleted += Number((meta as { affectedRows?: number })?.affectedRows ?? 0);
    }
    return { deleted, anonymised: 0 };
  });
}

export function registerReportsPurge(): void {
  registerPurgeHandler({ module: 'reports', order: PURGE_ORDER, tables: PURGE_TABLES, purge: purgeReports });
}
