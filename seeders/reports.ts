import type { ReportsSeedReport } from '../src/modules/reports/reports.seed';
import { seedKpiSnapshots, seedRiskScores, seedSavedAndSchedules } from '../src/modules/reports/reports.seed';

/** Module 24 seed (section 16). Each part replaces its stub in `reports.seed.ts`; every seeder is idempotent. */
export const REPORTS_SEEDERS: { name: string; run: () => Promise<ReportsSeedReport> }[] = [
  { name: 'kpi', run: seedKpiSnapshots }, // 24.1
  { name: 'saved', run: seedSavedAndSchedules }, // 24.4
  { name: 'risk', run: seedRiskScores }, // 24.5
];

export async function seedReports(): Promise<ReportsSeedReport> {
  const report: ReportsSeedReport = { created: [], skipped: [] };
  for (const s of REPORTS_SEEDERS) {
    const r = await s.run();
    report.created.push(...r.created.map(c => `${s.name}: ${c}`));
    report.skipped.push(...r.skipped.map(c => `${s.name}: ${c}`));
  }
  return report;
}
