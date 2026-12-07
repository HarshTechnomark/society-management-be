import { seedBills } from '../src/modules/vendors/vendors.bills.seed';
import { seedMeters } from '../src/modules/vendors/vendors.meters.seed';
import type { VendorsSeedReport } from '../src/modules/vendors/vendors.seed';
import { seedContracts, seedVendorMaster } from '../src/modules/vendors/vendors.vendors.seed';
import { seedPurchaseOrders } from '../src/modules/vendors/vendors.po.seed';
import { seedAssets, seedSchedules, seedWorkOrders } from '../src/modules/vendors/vendors.assets.seed';

/**
 * Module 21 seed (7.11). The foundation seeds nothing itself; each part adds ONE entry to `VENDORS_SEEDERS` calling its own function, in the
 * order of `vendors.seed.ts` (later seeders read earlier rows). Every seeder is idempotent.
 */
export const VENDORS_SEEDERS: { name: string; run: () => Promise<VendorsSeedReport> }[] = [
  { name: 'vendors', run: seedVendorMaster }, // 21.1
  { name: 'contracts', run: seedContracts }, // 21.1
  { name: 'assets', run: seedAssets }, // 21.4
  { name: 'meters', run: seedMeters }, // 21.5
  { name: 'schedules', run: seedSchedules }, // 21.4
  { name: 'workOrders', run: seedWorkOrders }, // 21.4
  { name: 'purchaseOrders', run: seedPurchaseOrders }, // 21.2
  { name: 'bills', run: seedBills }, // 21.3
];

export async function seedVendors(): Promise<VendorsSeedReport> {
  const report: VendorsSeedReport = { created: [], skipped: [] };
  for (const s of VENDORS_SEEDERS) {
    const r = await s.run();
    report.created.push(...r.created.map(c => `${s.name}: ${c}`));
    report.skipped.push(...r.skipped.map(c => `${s.name}: ${c}`));
  }
  return report;
}
