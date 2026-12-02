import { QueryTypes } from 'sequelize';
import { sequelize } from '../../models';
import type { ExportProvider } from '../societies/societies.exports';

/**
 * Module 05 export provider of module 18 (section 13): the four tables in `id` order, 200 rows at a time. `bookings` leaves out `checkInToken` and
 * the generated `exclusiveSlotKey`; `amenities` leaves out the generated `activeNameKey`.
 */
const BATCH = 200;

export const AMENITY_TABLES = ['amenities', 'amenity_rules', 'amenity_blackouts', 'bookings'] as const;
type AmenityTable = (typeof AMENITY_TABLES)[number];

/** Columns never exported (the token and generated keys). */
export const EXPORT_DROP: Partial<Record<AmenityTable, string[]>> = {
  amenities: ['activeNameKey'],
  bookings: ['checkInToken', 'exclusiveSlotKey'],
};

export function exportRow(table: AmenityTable, row: Record<string, unknown>): Record<string, unknown> {
  const out = { ...row };
  for (const c of EXPORT_DROP[table] ?? []) delete out[c];
  return out;
}

function streamTable(table: AmenityTable) {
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

export const amenitiesExportProvider: ExportProvider = {
  module: 'amenities',
  tables: AMENITY_TABLES.map(name => ({ name, file: `${name}.csv`, stream: streamTable(name) })),
};
