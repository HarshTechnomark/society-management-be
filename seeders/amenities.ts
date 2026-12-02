import { seedAmenitiesDemo } from '../src/modules/amenities/amenities.seed';

/**
 * Module 18 seed (7.5). Each part adds ONE entry to `AMENITY_SEEDERS` calling its own function (for more demo data of its area). Every seeder is
 * idempotent and returns what it created or skipped.
 */
export interface AmenitySeedReport {
  created: string[];
  skipped: string[];
}

export const AMENITY_SEEDERS: { name: string; run: () => Promise<AmenitySeedReport> }[] = [
  { name: 'demo', run: seedAmenitiesDemo },
  // parts add their demo seeders here, one line each
];

export async function seedAmenities(): Promise<AmenitySeedReport> {
  const report: AmenitySeedReport = { created: [], skipped: [] };
  for (const s of AMENITY_SEEDERS) {
    const r = await s.run();
    report.created.push(...r.created.map(c => `${s.name}: ${c}`));
    report.skipped.push(...r.skipped.map(c => `${s.name}: ${c}`));
  }
  return report;
}
