import { Society } from '../../models';

/**
 * Section 7.11 demo data, SKELETON. Only `sky-heights` (PREMIUM) gets vendor rows: Green Park is STARTER (every `procurement.*` / `assets.*` route
 * answers 402, so the spec's "two vendors, one asset" would never be visible; README deviation) and Tulip Gardens shows the empty states. Parts add
 * their seeders with one line each in `seeders/vendors.ts` (`VENDORS_SEEDERS`), in this order (later seeders read earlier rows): 21.1 `vendors`
 * (VEN-0001 … 0003, bank VERIFIED on 0001) and `contracts` (Lift AMC 2026-27), 21.4 `assets` (LIFT-001 … 003, DG-001, PUMP-001, FIRE-001),
 * 21.5 `meters` (DG-HRS-001, 12 Tower A water meters, 3 months of APPROVED readings), 21.4 `schedules` (monthly lift on day 5, DG 250 h) and
 * `workOrders` ("Lift 2 stopped" on the P1 ticket), 21.2 `purchaseOrders` (one ISSUED), 21.3 `bills` (one APPROVED, unpaid). Development only;
 * every seeder is idempotent and returns what it created or skipped.
 */
export interface VendorsSeedReport {
  created: string[];
  skipped: string[];
}

/** The demo society (`sky-heights`) id, or a skip reason (production, missing). */
export async function demoSocietyId(): Promise<{ societyId: number } | { skipped: string }> {
  if (process.env.NODE_ENV === 'production') return { skipped: 'production' };
  const society = await Society.findOne({ where: { slug: 'sky-heights' } });
  return society ? { societyId: society.id! } : { skipped: 'sky-heights missing' };
}
