import type { Transaction } from 'sequelize';
import { Society } from '../../models';
import { allSocietyIds, seedLibraryFor } from './documents.library.seed';
import { seedRegistersFor } from './documents.registers.seed';
import { allRuleSocietyIds, seedRulebookFor } from './documents.rulebook.seed';
import { seedComplianceFor } from './documents.compliance.seed';

/**
 * Section 16 demo data and the per-society seed (7.15), SKELETON. Parts fill their own function and add ONE line to `DOCUMENTS_SEEDERS` in
 * `seeders/documents.ts`, in merge order: 23.1 `seedLibrary` (system folders for every society through `ensureSeeded`, 6 demo documents),
 * 23.3 `seedRegisters`, 23.2 `seedCertificates`, 23.4 `seedRulebook` (seeded rules for every society, NOISE published, one violation),
 * 23.5 `seedCompliance`. Sky Heights (PREMIUM) gets the demo rows; Green Park (STARTER) only the per-society seed. Development only;
 * every seeder is idempotent and never throws `501` (foundation stubs report `skipped`).
 */
export interface DocumentsSeedReport {
  created: string[];
  skipped: string[];
}

export async function demoSocietyId(): Promise<{ societyId: number } | { skipped: string }> {
  if (process.env.NODE_ENV === 'production') return { skipped: 'production' };
  const society = await Society.findOne({ where: { slug: 'sky-heights' } });
  return society ? { societyId: society.id! } : { skipped: 'sky-heights missing' };
}

// ------------------------------------------------------------------ per-society seed (module 08 onboarding check `DOCUMENTS`)
/** One society's seed in `t`: system folders (23.1) and seeded rules (23.4). Each part adds its call; the foundation does nothing. */
export type EnsureSeededStep = (societyId: number, t: Transaction | null) => Promise<void>;
const ensureSteps = new Map<string, EnsureSeededStep>();
/** 23.1 registers `folders`, 23.4 registers `rules` (from their own files, at start-up). */
export function setEnsureSeededStep(name: 'folders' | 'rules', step: EnsureSeededStep): void {
  ensureSteps.set(name, step);
}
/** `documents.ensureSeeded` (9.2): idempotent, runs every registered step in name order (folders before rules). */
export async function ensureSeeded(societyId: number, t: Transaction | null = null): Promise<string[]> {
  const ran: string[] = [];
  for (const [name, step] of [...ensureSteps.entries()].sort(([a], [b]) => a.localeCompare(b))) {
    await step(societyId, t);
    ran.push(name);
  }
  return ran;
}

// ------------------------------------------------------------------ demo seeders (one per part)
/** 23.1: system folders for every society, 6 demo documents for Sky Heights. */
export async function seedLibrary(): Promise<DocumentsSeedReport> {
  const demo = await demoSocietyId();
  if ('skipped' in demo && demo.skipped === 'production') return { created: [], skipped: [demo.skipped] };
  const r = await seedLibraryFor(await allSocietyIds(), 'societyId' in demo ? demo.societyId : null);
  return 'skipped' in demo ? { created: r.created, skipped: [...r.skipped, demo.skipped] } : r;
}
/** 23.3: register entries for the owners of Sky Heights, one ISSUED share certificate, one nomination set. */
export async function seedRegisters(): Promise<DocumentsSeedReport> {
  const demo = await demoSocietyId();
  if ('skipped' in demo) return { created: [], skipped: [demo.skipped] };
  return seedRegistersFor(demo.societyId);
}
export { seedCertificates } from './documents.certificates.seed'; // 23.2
/** 23.4: seeded rules (7.15) for every society; NOISE published and one NOTICE_SENT violation for Sky Heights. */
export async function seedRulebook(): Promise<DocumentsSeedReport> {
  const demo = await demoSocietyId();
  if ('skipped' in demo && demo.skipped === 'production') return { created: [], skipped: [demo.skipped] };
  const r = await seedRulebookFor(await allRuleSocietyIds(), 'societyId' in demo ? demo.societyId : null);
  return 'skipped' in demo ? { created: r.created, skipped: [...r.skipped, demo.skipped] } : r;
}
/** 23.5: AGM, statutory audit, fire NOC and lift licence items for the demo society (plan with the compliance calendar). */
export async function seedCompliance(): Promise<DocumentsSeedReport> {
  const demo = await demoSocietyId();
  if ('skipped' in demo) return { created: [], skipped: [demo.skipped] };
  return seedComplianceFor(demo.societyId);
}
