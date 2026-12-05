import { seedHelps, seedReviews } from '../src/modules/staff/staff.helps.seed';
import { seedVisits } from '../src/modules/staff/staff.presence.seed';
import type { StaffSeedReport } from '../src/modules/staff/staff.seed';
import { seedLeaveDemo, seedRosterDemo } from '../src/modules/staff/staff.roster.seed';
import { seedStaffPeople } from '../src/modules/staff/staff.people.seed';
import { seedStaffVerifications } from '../src/modules/staff/staff.verifications.seed';

/**
 * Module 20 seed (7.10). The foundation seeds nothing itself; each part adds ONE entry to `STAFF_SEEDERS` calling its own function, in the order
 * staff, helps, reviews, roster, leave, verifications, visits (later seeders read earlier rows). Every seeder is idempotent.
 */
export const STAFF_SEEDERS: { name: string; run: () => Promise<StaffSeedReport> }[] = [
  { name: 'staff', run: seedStaffPeople }, // 20.1: 8 society staff (keep first)
  // parts add their demo seeders here, one line each
  { name: 'helps', run: seedHelps }, // 20.2
  { name: 'reviews', run: seedReviews }, // 20.2 (needs only the help links)
  { name: 'roster', run: seedRosterDemo }, // 20.3
  { name: 'leave', run: seedLeaveDemo }, // 20.3
  { name: 'verifications', run: seedStaffVerifications }, // 20.1: one expiring in 7 days (after helps, roster and leave)
  { name: 'visits', run: seedVisits }, // 20.4 (after staff, helps, roster)
];

export async function seedStaff(): Promise<StaffSeedReport> {
  const report: StaffSeedReport = { created: [], skipped: [] };
  for (const s of STAFF_SEEDERS) {
    const r = await s.run();
    report.created.push(...r.created.map(c => `${s.name}: ${c}`));
    report.skipped.push(...r.skipped.map(c => `${s.name}: ${c}`));
  }
  return report;
}
