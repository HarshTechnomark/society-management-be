import { QueryTypes } from 'sequelize';
import { sequelize } from '../../models';
import type { ExportProvider } from '../societies/societies.exports';

/**
 * Module 05 export provider of module 19 (section 13): the six tables in `id` order, 200 rows at a time. Generated keys are left out; vehicles carry
 * file ids only (no file contents), violations photo ids only. Reporter columns stay in the export: the society export is for the committee.
 */
const BATCH = 200;

export const PARKING_TABLES = [
  'parking_slots',
  'slot_allotments',
  'vehicles',
  'vehicle_stickers',
  'parking_violations',
  'parking_waitlist',
] as const;
type ParkingTable = (typeof PARKING_TABLES)[number];

/** Generated columns never exported. */
export const EXPORT_DROP: Partial<Record<ParkingTable, string[]>> = {
  parking_slots: ['activeCodeKey', 'activeUnitKey', 'activeMeterKey'],
  slot_allotments: ['activeVisitorKey'],
  vehicles: ['activeRegKey'],
  vehicle_stickers: ['activeVehicleTagKey', 'activeFastagKey'],
  parking_waitlist: ['activeUnitClassKey'],
};

export function exportRow(table: ParkingTable, row: Record<string, unknown>): Record<string, unknown> {
  const out = { ...row };
  for (const c of EXPORT_DROP[table] ?? []) delete out[c];
  return out;
}

function streamTable(table: ParkingTable) {
  return async function* (societyId: number): AsyncGenerator<Record<string, unknown>> {
    let last = 0;
    for (;;) {
      const rows = await sequelize.query<Record<string, unknown> & { id: number }>(
        `SELECT * FROM ${table} WHERE societyId = :societyId AND id > :last ORDER BY id ASC LIMIT ${BATCH}`,
        { replacements: { societyId, last }, type: QueryTypes.SELECT },
      );
      if (!rows.length) return;
      for (const r of rows) yield exportRow(table, r);
      last = rows[rows.length - 1]!.id;
    }
  };
}

export const parkingExportProvider: ExportProvider = {
  module: 'parking',
  tables: PARKING_TABLES.map(name => ({ name, file: `${name}.csv`, stream: streamTable(name) })),
};
