import { sequelize } from '../../models';

/**
 * Module 05 purge handler of module 18 (section 13, order 180; handlers run from the highest order down, so this runs before modules 17 (140),
 * 14, 13, 12 and 11, whose rows `bookings` references). Deletes `bookings`, then `amenity_blackouts`, `amenity_rules`, `amenities` of the
 * society with raw SQL in batches of 1,000 (the `Booking` model refuses `destroy`). Returns `{ deleted, anonymised: 0 }`.
 */
export const PURGE_ORDER = 180;
export const PURGE_TABLES = ['bookings', 'amenity_blackouts', 'amenity_rules', 'amenities'];
const BATCH = 1000;

async function deleteAll(societyId: number, table: string): Promise<number> {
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

export async function purgeAmenities(societyId: number): Promise<{ deleted: number; anonymised: number }> {
  let deleted = 0;
  for (const table of PURGE_TABLES) deleted += await deleteAll(societyId, table);
  return { deleted, anonymised: 0 };
}
