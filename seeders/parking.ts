import { seedParkingDemo, type ParkingSeedReport } from '../src/modules/parking/parking.seed';
import { seedAllotmentsDemo } from '../src/modules/parking/parking.allotments.seed';
import { seedParkingVehicles } from '../src/modules/parking/parking.vehicles.seed';
import { seedWaitlistDemo } from '../src/modules/parking/parking.waitlist.seed';
import { seedParkingViolationsDemo } from '../src/modules/parking/parking.violations.seed';

/**
 * Module 19 seed (7.8). The foundation seeds the slot register; each part adds ONE entry to `PARKING_SEEDERS` calling its own function (19.1
 * allotments, 19.2 vehicles and stickers, 19.3 violations and the guest session, 19.4 waitlist), in that order (later seeders read earlier rows).
 * Every seeder is idempotent and returns what it created or skipped.
 */
export const PARKING_SEEDERS: { name: string; run: () => Promise<ParkingSeedReport> }[] = [
  { name: 'slots', run: seedParkingDemo },
  { name: 'allotments', run: seedAllotmentsDemo },
  // parts add their demo seeders here, one line each
  { name: 'vehicles', run: seedParkingVehicles },
  { name: 'violations', run: seedParkingViolationsDemo }, // 19.3: 5 violations, 1 active guest session
  { name: 'waitlist', run: seedWaitlistDemo }, // 19.4 (keep last: reads the allotments of 19.1)
];

export async function seedParking(): Promise<ParkingSeedReport> {
  const report: ParkingSeedReport = { created: [], skipped: [] };
  for (const s of PARKING_SEEDERS) {
    const r = await s.run();
    report.created.push(...r.created.map(c => `${s.name}: ${c}`));
    report.skipped.push(...r.skipped.map(c => `${s.name}: ${c}`));
  }
  return report;
}
