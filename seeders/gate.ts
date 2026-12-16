import { seedGateDemo } from '../src/modules/gate/gate.seed';
import { seedDevicesShiftsPatrol } from '../src/modules/gate/gate.patrol.seed';
import { seedSyncBatches } from '../src/modules/gate-console/gate-console.seed';

/**
 * Module 17 seed (7.16). Each part adds ONE entry to `GATE_SEEDERS` calling its own function (for more demo data of its area). Every seeder is
 * idempotent and returns what it created or skipped. Device tokens are printed in development only (`npm run seed`).
 */
export interface GateSeedReport {
  created: string[];
  skipped: string[];
  deviceTokens?: Record<string, string>;
}

export const GATE_SEEDERS: { name: string; run: () => Promise<GateSeedReport> }[] = [
  { name: 'demo', run: seedGateDemo },
  // parts add their demo seeders here, one line each
  { name: 'devices-shifts-patrol', run: seedDevicesShiftsPatrol }, // 17.1: roster of the next 3 days, rounds of the next 24 hours
  { name: 'sync-batches', run: seedSyncBatches }, // 27.1: three sample offline sync batches on the Sky Heights main gate tablet (7.4)
];

export async function seedGate(): Promise<Required<GateSeedReport>> {
  const report: Required<GateSeedReport> = { created: [], skipped: [], deviceTokens: {} };
  for (const s of GATE_SEEDERS) {
    const r = await s.run();
    report.created.push(...r.created.map(c => `${s.name}: ${c}`));
    report.skipped.push(...r.skipped.map(c => `${s.name}: ${c}`));
    Object.assign(report.deviceTokens, r.deviceTokens ?? {});
  }
  return report;
}
