import { sequelize } from '../../models';

/**
 * Module 05 purge handler of module 19 (section 13). Handlers run from the highest order down, so order 190 runs before modules 18 (180),
 * 17 (140, `visitor_entries`), 11 (110, `invoices`), 09 and 08 whose rows these tables reference. Deletes, in batches of 1,000 with raw SQL (the
 * `SlotAllotment` model refuses `destroy`): `parking_violations`, `vehicle_stickers` (after clearing `replacedById`), `parking_waitlist`,
 * `slot_allotments` (after clearing `parentAllotmentId` and `previousAllotmentId`), `vehicles`, `parking_slots`. Returns the counts.
 * Spec section 13 says "order 19"; the registry orders by module number × 10 since module 11, hence 190.
 */
export const PURGE_ORDER = 190;
export const PURGE_TABLES = [
  'parking_violations',
  'vehicle_stickers',
  'parking_waitlist',
  'slot_allotments',
  'vehicles',
  'parking_slots',
];
const BATCH = 1000;

/** Self references cleared first so a batch never deletes a row another remaining row points to. */
const CLEAR_BEFORE: Record<string, string> = {
  vehicle_stickers:
    'UPDATE vehicle_stickers SET replacedById = NULL WHERE societyId = :societyId AND replacedById IS NOT NULL',
  slot_allotments:
    "UPDATE slot_allotments SET parentAllotmentId = NULL, previousAllotmentId = NULL, tenure = IF(tenure = 'RENTED', 'SOCIETY_ALLOTTED', tenure) WHERE societyId = :societyId AND (parentAllotmentId IS NOT NULL OR previousAllotmentId IS NOT NULL)",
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

export async function purgeParking(societyId: number): Promise<{ deleted: number; anonymised: number }> {
  let deleted = 0;
  for (const table of PURGE_TABLES) deleted += await deleteAll(societyId, table);
  return { deleted, anonymised: 0 };
}
