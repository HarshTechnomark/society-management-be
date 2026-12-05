import { QueryTypes } from 'sequelize';
import { sequelize } from '../../models';
import { registerPurgeHandler } from '../societies/societies.purge';

/**
 * Module 05 purge handler of module 20 (section 13). Order 200: handlers run from the highest order down, so this runs before modules 19
 * (190), 17 (140, `blacklist_entries`), 09 and 08 whose rows these tables reference. Deletes the society's rows with raw SQL in batches of
 * 1,000, paranoid rows included, children first: `staff_shifts.leaveId` is cleared (cross FK), then `staff_attendance`, `staff_verifications`,
 * `domestic_help_units`, `staff_shifts`, `domestic_helps`, `society_staff`. Files (photos, documents) are not deleted here: `staffFileIdsOf`
 * lists them and `registerStaff()` asks module 01 through `staffPorts().files.deleteForRetention`.
 */
export const PURGE_ORDER = 200;
export const PURGE_TABLES = [
  'staff_attendance',
  'staff_verifications',
  'domestic_help_units',
  'staff_shifts',
  'domestic_helps',
  'society_staff',
];
const BATCH = 1000;

/** References cleared first so a batch never deletes a row another remaining row points to. */
const CLEAR_BEFORE: Record<string, string> = {
  staff_attendance:
    'UPDATE staff_shifts SET leaveId = NULL WHERE societyId = :societyId AND leaveId IS NOT NULL',
};

async function deleteAll(societyId: number, table: string): Promise<number> {
  const clear = CLEAR_BEFORE[table];
  if (clear) await sequelize.query(clear, { replacements: { societyId } });
  let total = 0;
  for (;;) {
    const [, meta] = await sequelize.query(
      `DELETE FROM ${table} WHERE societyId = :societyId ORDER BY id ASC LIMIT ${BATCH}`,
      { replacements: { societyId } },
    );
    const n = Number((meta as { affectedRows?: number })?.affectedRows ?? 0);
    total += n;
    if (n < BATCH) return total;
  }
}

/** File ids held by the society's staff, help and verification rows (photos, documents, back sides), paranoid rows included. */
export async function staffFileIdsOf(societyId: number): Promise<number[]> {
  const rows = await sequelize.query<{ id: number | string }>(
    `SELECT photoFileId AS id FROM society_staff WHERE societyId = :societyId AND photoFileId IS NOT NULL
     UNION SELECT photoFileId FROM domestic_helps WHERE societyId = :societyId AND photoFileId IS NOT NULL
     UNION SELECT documentFileId FROM staff_verifications WHERE societyId = :societyId AND documentFileId IS NOT NULL
     UNION SELECT backFileId FROM staff_verifications WHERE societyId = :societyId AND backFileId IS NOT NULL`,
    { replacements: { societyId }, type: QueryTypes.SELECT },
  );
  return rows.map(r => Number(r.id));
}

export async function purgeStaff(societyId: number): Promise<{ deleted: number; anonymised: number }> {
  let deleted = 0;
  for (const table of PURGE_TABLES) deleted += await deleteAll(societyId, table);
  return { deleted, anonymised: 0 };
}

/** Registers the purge handler (idempotent: the registry is keyed by module). Called by `registerStaff()`. */
export function registerStaffPurge(): void {
  registerPurgeHandler({ module: 'staff', order: PURGE_ORDER, tables: PURGE_TABLES, purge: purgeStaff });
}
