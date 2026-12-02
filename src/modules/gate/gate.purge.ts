import { sequelize } from '../../models';

/**
 * Module 05 purge handler of module 17 (order 140; handlers run from the highest order down: before modules 13 (130, deposits), 12, 11, 09 and 08
 * (8), whose rows these tables reference; `helpdeskTicketId` and module 16's `emergency_broadcasts.sosAlertId` are SET NULL). Deletes in the section 13 order: patrol_scans, patrol_rounds, patrol_checkpoints, key_register_entries, access_cards, sos_alerts
 * (after clearing the incident links both ways and module 16's `emergency_broadcasts.sosAlertId`), security_incidents, deliveries, visitor_entries,
 * visitor_passes, blacklist_entries, visitors, guard_shifts, guard_devices. Returns the deleted count.
 */
export const PURGE_ORDER = 140;
export const PURGE_TABLES = [
  'patrol_scans',
  'patrol_rounds',
  'patrol_checkpoints',
  'key_register_entries',
  'access_cards',
  'sos_alerts',
  'security_incidents',
  'deliveries',
  'visitor_entries',
  'visitor_passes',
  'blacklist_entries',
  'visitors',
  'guard_shifts',
  'guard_devices',
];

const BATCH = 1000;

async function deleteAll(societyId: number, table: string, order = 'id ASC'): Promise<number> {
  let total = 0;
  for (;;) {
    const [, meta] = await sequelize.query(
      `DELETE FROM ${table} WHERE societyId = :societyId ORDER BY ${order} LIMIT ${BATCH}`,
      { replacements: { societyId } },
    );
    const n = Number((meta as { affectedRows?: number })?.affectedRows ?? 0);
    total += n;
    if (n < BATCH) return total;
  }
}

export async function purgeGate(societyId: number): Promise<{ deleted: number; anonymised: number }> {
  let deleted = 0;
  deleted += await deleteAll(societyId, 'patrol_scans');
  deleted += await deleteAll(societyId, 'patrol_rounds');
  deleted += await deleteAll(societyId, 'patrol_checkpoints');
  deleted += await deleteAll(societyId, 'key_register_entries');
  // replacement chains first (newest card references the lost one)
  await sequelize.query('UPDATE access_cards SET replacesCardId = NULL WHERE societyId = :societyId', {
    replacements: { societyId },
  });
  deleted += await deleteAll(societyId, 'access_cards');
  await sequelize.query('UPDATE sos_alerts SET incidentId = NULL WHERE societyId = :societyId', {
    replacements: { societyId },
  });
  await sequelize.query('UPDATE security_incidents SET sosAlertId = NULL WHERE societyId = :societyId', {
    replacements: { societyId },
  });
  await sequelize.query('UPDATE emergency_broadcasts SET sosAlertId = NULL WHERE societyId = :societyId', {
    replacements: { societyId },
  });
  deleted += await deleteAll(societyId, 'sos_alerts');
  deleted += await deleteAll(societyId, 'security_incidents');
  deleted += await deleteAll(societyId, 'deliveries');
  deleted += await deleteAll(societyId, 'visitor_entries');
  deleted += await deleteAll(societyId, 'visitor_passes');
  deleted += await deleteAll(societyId, 'blacklist_entries');
  deleted += await deleteAll(societyId, 'visitors');
  deleted += await deleteAll(societyId, 'guard_shifts');
  deleted += await deleteAll(societyId, 'guard_devices');
  return { deleted, anonymised: 0 };
}
