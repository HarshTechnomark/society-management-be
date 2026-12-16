import { QueryTypes } from 'sequelize';
import { sequelize } from '../../models';
import { registerExportProvider, registerPurgeHandler } from '../societies/societies.public';
import type { ExportProvider } from '../societies/societies.exports';
import { EXPORT_MODULE, LIMITS, PURGE_ORDER } from './gate-console.constants';

/**
 * Module 05 contract of module 27 (9.4, 13.4). Export: `offline_sync_batches.csv`, every column except `requestHash`, with `resultSummary`
 * as JSON text (the rows hold ids, types, statuses and codes only, never payloads). Purge: order 141, so the batches go before module 17
 * deletes `guard_devices` (order 140; handlers run from the highest order down).
 */
const BATCH = 200;

export function exportRow(row: Record<string, unknown>): Record<string, unknown> {
  const { requestHash: _drop, resultSummary, ...rest } = row;
  const summary = typeof resultSummary === 'string' ? resultSummary : JSON.stringify(resultSummary ?? null);
  return { ...rest, resultSummary: summary };
}

async function* stream(societyId: number): AsyncGenerator<Record<string, unknown>> {
  let last = 0;
  for (;;) {
    const rows = await sequelize.query<Record<string, unknown> & { id: number }>(
      `SELECT * FROM offline_sync_batches WHERE societyId = :societyId AND id > :last ORDER BY id ASC LIMIT ${BATCH}`,
      { replacements: { societyId, last }, type: QueryTypes.SELECT },
    );
    if (!rows.length) return;
    for (const r of rows) yield exportRow(r);
    last = Number(rows[rows.length - 1]!.id);
  }
}

export const gateConsoleExportProvider: ExportProvider = {
  module: EXPORT_MODULE,
  tables: [{ name: 'offline_sync_batches', file: 'offline_sync_batches.csv', stream }],
};

export async function purgeGateConsole(societyId: number): Promise<{ deleted: number; anonymised: number }> {
  let deleted = 0;
  for (;;) {
    const [, meta] = await sequelize.query(
      `DELETE FROM offline_sync_batches WHERE societyId = :societyId ORDER BY id LIMIT ${LIMITS.purgeBatch}`,
      { replacements: { societyId } },
    );
    const n = Number((meta as { affectedRows?: number })?.affectedRows ?? 0);
    deleted += n;
    if (n < LIMITS.purgeBatch) return { deleted, anonymised: 0 };
  }
}

/** Idempotent (both registries are keyed by module). */
export function registerGateConsoleExports(): void {
  registerExportProvider(gateConsoleExportProvider);
  registerPurgeHandler({
    module: EXPORT_MODULE,
    order: PURGE_ORDER,
    tables: ['offline_sync_batches'],
    purge: purgeGateConsole,
  });
}
