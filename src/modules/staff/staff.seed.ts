import { Society } from '../../models';

/**
 * Section 7.10 demo data, SKELETON. Only `sky-heights` (STANDARD or above) gets staff rows; Green Park is STARTER (every staff route 402) and
 * Tulip Gardens shows the empty states. The parts add their seeders with one line each in `seeders/staff.ts` (`STAFF_SEEDERS`), in this order
 * (later seeders read earlier rows): 20.1 `staff` (8 staff: 3 SECURITY_GUARD as SOCIETY until module 21 exists, 2 HOUSEKEEPING, plumber Ramesh
 * Yadav, electrician Imran Shaikh, a MANAGER), 20.2 `helps` (12 helps linked to 20 flats, one cook linked to 3 flats), 20.3 `roster` (PUBLISHED
 * shifts for the current and next week) and `leave` (one PENDING), 20.1 `verifications` (one expiring in 7 days), 20.4 `visits` (30 days),
 * 20.2 `reviews` (5 PUBLISHED). Development only; every seeder is idempotent and returns what it created or skipped.
 */
export interface StaffSeedReport {
  created: string[];
  skipped: string[];
}

/** The demo society (`sky-heights`) id, or a skip reason (production, missing). */
export async function demoSocietyId(): Promise<{ societyId: number } | { skipped: string }> {
  if (process.env.NODE_ENV === 'production') return { skipped: 'production' };
  const society = await Society.findOne({ where: { slug: 'sky-heights' } });
  return society ? { societyId: society.id! } : { skipped: 'sky-heights missing' };
}
