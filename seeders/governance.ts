import type { GovernanceSeedReport } from '../src/modules/governance/governance.seed';
import {
  seedConduct,
  seedElections,
  seedPolls,
  seedVoterLogins,
} from '../src/modules/governance/governance.seed';
import { seedMeetings } from '../src/modules/governance/governance.meetings.seed';

/**
 * Module 22 seed (section 16). The foundation seeds the extra owner logins; each part adds ONE entry to `GOVERNANCE_SEEDERS` calling its
 * own function, in the order of `governance.seed.ts`. Every seeder is idempotent.
 */
export const GOVERNANCE_SEEDERS: { name: string; run: () => Promise<GovernanceSeedReport> }[] = [
  { name: 'voterLogins', run: seedVoterLogins }, // foundation
  { name: 'meetings', run: seedMeetings }, // 22.1
  { name: 'conduct', run: seedConduct }, // 22.2
  { name: 'polls', run: seedPolls }, // 22.3
  { name: 'elections', run: seedElections }, // 22.4
];

export async function seedGovernance(): Promise<GovernanceSeedReport> {
  const report: GovernanceSeedReport = { created: [], skipped: [] };
  for (const s of GOVERNANCE_SEEDERS) {
    const r = await s.run();
    report.created.push(...r.created.map(c => `${s.name}: ${c}`));
    report.skipped.push(...r.skipped.map(c => `${s.name}: ${c}`));
  }
  return report;
}
