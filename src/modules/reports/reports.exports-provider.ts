import { QueryTypes } from 'sequelize';
import { sequelize } from '../../models';
import { registerExportProvider, type ExportProvider } from '../societies/societies.exports';

/**
 * Module 05 export provider of module 24 (9.4): the three tables in `id` order, 200 rows at a time. The generated `scopeSocietyId` is left
 * out. `scheduled_reports.recipientsJson` holds only user ids and role keys.
 */
const BATCH = 200;
export const REPORTS_TABLES = ['saved_reports', 'scheduled_reports', 'kpi_snapshots'] as const;
export type ReportsTable = (typeof REPORTS_TABLES)[number];
const DROP: Partial<Record<ReportsTable, string[]>> = { kpi_snapshots: ['scopeSocietyId'] };

function streamTable(table: ReportsTable) {
  return async function* (societyId: number): AsyncGenerator<Record<string, unknown>> {
    let last = 0;
    for (;;) {
      const rows = await sequelize.query<Record<string, unknown> & { id: number }>(
        `SELECT * FROM ${table} WHERE societyId = :societyId AND id > :last ORDER BY id ASC LIMIT ${BATCH}`,
        { replacements: { societyId, last }, type: QueryTypes.SELECT },
      );
      if (!rows.length) return;
      for (const r of rows) {
        const out = { ...r };
        for (const c of DROP[table] ?? []) delete out[c];
        yield out;
      }
      last = rows[rows.length - 1]!.id;
    }
  };
}

export const reportsExportProvider: ExportProvider = {
  module: 'reports',
  tables: REPORTS_TABLES.map(name => ({ name, file: `${name}.csv`, stream: streamTable(name) })),
};

/** Idempotent (keyed by module). Called by `registerReports()`. */
export function registerReportsExports(): void {
  registerExportProvider(reportsExportProvider);
}
