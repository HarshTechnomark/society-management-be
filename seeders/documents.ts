import type { DocumentsSeedReport } from '../src/modules/documents/documents.seed';
import {
  seedCertificates,
  seedCompliance,
  seedLibrary,
  seedRegisters,
  seedRulebook,
} from '../src/modules/documents/documents.seed';

/**
 * Module 23 seed (section 16). Each part replaces its stub in `documents.seed.ts`; the order here is the merge order (README section 6).
 * Every seeder is idempotent.
 */
export const DOCUMENTS_SEEDERS: { name: string; run: () => Promise<DocumentsSeedReport> }[] = [
  { name: 'library', run: seedLibrary }, // 23.1
  { name: 'registers', run: seedRegisters }, // 23.3
  { name: 'certificates', run: seedCertificates }, // 23.2
  { name: 'rulebook', run: seedRulebook }, // 23.4
  { name: 'compliance', run: seedCompliance }, // 23.5
];

export async function seedDocuments(): Promise<DocumentsSeedReport> {
  const report: DocumentsSeedReport = { created: [], skipped: [] };
  for (const s of DOCUMENTS_SEEDERS) {
    const r = await s.run();
    report.created.push(...r.created.map(c => `${s.name}: ${c}`));
    report.skipped.push(...r.skipped.map(c => `${s.name}: ${c}`));
  }
  return report;
}
