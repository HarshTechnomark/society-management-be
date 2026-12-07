import { Asset, MaintenanceSchedule, Vendor, VendorContract, WorkOrder } from '../../models';
import { addHours, now } from '../../lib/clock';
import { ymdOf } from './vendors.assets.helpers';
import { createAsset } from './vendors.assets.service';
import * as v from './vendors.assets.validation';
import { createSchedule, generateCalendarOccurrence } from './vendors.schedules.service';
import { demoSocietyId, type VendorsSeedReport } from './vendors.seed';
import { societyCtx } from './vendors.shared';
import { addDaysYmd, todayIn } from './vendors.time';
import { createWorkOrder } from './vendors.workorders.service';

/**
 * Part 21.4 demo data (7.11) for `sky-heights`, through the services (codes, QR tokens, compliance sync and audits as in production). Idempotent:
 * an asset is matched by name, the schedule and the work order by title.
 */
const ASSETS: Record<string, unknown>[] = [
  {
    category: 'LIFT',
    name: 'Tower A lift 1',
    locationText: 'Tower A lobby',
    make: 'Otis',
    capacityText: '8 persons',
  },
  {
    category: 'LIFT',
    name: 'Tower A lift 2',
    locationText: 'Tower A lobby',
    make: 'Otis',
    capacityText: '8 persons',
  },
  {
    category: 'LIFT',
    name: 'Tower B lift 1',
    locationText: 'Tower B lobby',
    make: 'Schindler',
    capacityText: '10 persons',
  },
  {
    category: 'DG_SET',
    name: 'DG set 250 kVA',
    locationText: 'DG yard',
    make: 'Kirloskar',
    capacityText: '250 kVA',
  },
  { category: 'PUMP', name: 'Domestic water pump', locationText: 'Pump room', capacityText: '7.5 HP' },
  {
    category: 'FIRE_SYSTEM',
    name: 'Fire hydrant system',
    locationText: 'Basement',
    statutoryType: 'FIRE_NOC',
    statutoryCertificateNo: 'FNOC/2025/0418',
    statutoryAuthority: 'Fire Department',
    statutoryValidUntil: '2026-12-31',
  },
];

async function society(): Promise<{ societyId: number } | VendorsSeedReport> {
  const d = await demoSocietyId();
  return 'skipped' in d ? { created: [], skipped: [d.skipped] } : d;
}

const findAsset = (societyId: number, name: string) => Asset.findOne({ where: { societyId, name } });

export async function seedAssets(): Promise<VendorsSeedReport> {
  const s = await society();
  if (!('societyId' in s)) return s;
  const report: VendorsSeedReport = { created: [], skipped: [] };
  const ctx = await societyCtx(s.societyId, 'seed');
  // 7.11: the three lifts are covered by 21.1's "Lift AMC 2026-27"
  const amc = await VendorContract.findOne({ where: { societyId: s.societyId, title: 'Lift AMC 2026-27' } });
  for (const a of ASSETS) {
    const name = String(a.name);
    if (await findAsset(s.societyId, name)) {
      report.skipped.push(name);
      continue;
    }
    const input = a.category === 'LIFT' && amc ? { ...a, amcContractId: amc.id } : a;
    const out = (await createAsset(ctx, v.assetCreate.parse(input))) as { assetCode: string };
    report.created.push(`${out.assetCode} ${name}`);
  }
  return report;
}

/** The lift vendor of 21.1's seed when it is ACTIVE, else the work stays unassigned. */
async function liftVendor(societyId: number): Promise<number | null> {
  const vendor = await Vendor.findOne({ where: { societyId, vendorCode: 'VEN-0001', status: 'ACTIVE' } });
  return vendor?.id ?? null;
}

/**
 * 7.11 "monthly lift schedule on day 5": the schedule's first PM work order, through the calendar generator. The generator only looks
 * `leadDays` ahead, so the seed runs it as of `nextDueDate − leadDays` when that is later than today (the occurrence keeps its own due
 * date). Idempotent: nothing when the schedule already has a work order.
 */
async function seedFirstPmWorkOrder(societyId: number, title: string): Promise<VendorsSeedReport> {
  const label = `${title}: first PM work order`;
  const sch = await MaintenanceSchedule.findOne({ where: { societyId, title } });
  if (!sch?.nextDueDate || (await WorkOrder.findOne({ where: { societyId, scheduleId: sch.id } })))
    return { created: [], skipped: [label] };
  const ctx = await societyCtx(societyId, 'seed');
  const today = todayIn(now(), ctx.society?.timezone);
  const runAs = addDaysYmd(ymdOf(sch.nextDueDate)!, -sch.leadDays);
  const id = await generateCalendarOccurrence(ctx, sch.id, runAs > today ? runAs : today);
  if (!id) return { created: [], skipped: [label] };
  const wo = await WorkOrder.findByPk(id, { attributes: ['workOrderNo'] });
  return { created: [`${wo?.workOrderNo ?? id} ${title}`], skipped: [] };
}

export async function seedSchedules(): Promise<VendorsSeedReport> {
  const s = await society();
  if (!('societyId' in s)) return s;
  const title = 'Lift monthly service';
  if (await MaintenanceSchedule.findOne({ where: { societyId: s.societyId, title } })) {
    const pm = await seedFirstPmWorkOrder(s.societyId, title);
    return { created: pm.created, skipped: [title, ...pm.skipped] };
  }
  const lift = await findAsset(s.societyId, 'Tower A lift 1');
  if (!lift) return { created: [], skipped: [`${title}: run the assets seeder first`] };
  const ctx = await societyCtx(s.societyId, 'seed');
  const base = {
    title,
    assetId: lift.id,
    triggerType: 'CALENDAR',
    frequency: 'MONTHLY',
    dayOfMonth: 5,
    startDate: todayIn(now(), ctx.society?.timezone),
  };
  const vendorId = await liftVendor(s.societyId);
  try {
    await createSchedule(
      ctx,
      v.scheduleCreate.parse(
        vendorId ? { ...base, assigneeType: 'VENDOR', assigneeVendorId: vendorId } : base,
      ),
    );
  } catch {
    // the vendor cannot take the work (contract or status): seed the schedule unassigned
    await createSchedule(ctx, v.scheduleCreate.parse(base));
  }
  const pm = await seedFirstPmWorkOrder(s.societyId, title);
  return { created: [title, ...pm.created], skipped: pm.skipped };
}

/** "Lift 2 stopped" as an ad hoc BREAKDOWN work order (module 15 seeds no demo tickets, so there is no P1 ticket to link). */
export async function seedWorkOrders(): Promise<VendorsSeedReport> {
  const s = await society();
  if (!('societyId' in s)) return s;
  const title = 'Lift 2 stopped';
  if (await WorkOrder.findOne({ where: { societyId: s.societyId, title } }))
    return { created: [], skipped: [title] };
  const lift = await findAsset(s.societyId, 'Tower A lift 2');
  if (!lift) return { created: [], skipped: [`${title}: run the assets seeder first`] };
  const ctx = await societyCtx(s.societyId, 'seed');
  const base = {
    title,
    description: 'Lift stuck between the 4th and 5th floor; residents rescued, lift switched off',
    workType: 'BREAKDOWN',
    priority: 'P1',
    assetId: lift.id,
    dueAt: addHours(now(), 4).toISOString(),
    photoRequired: true,
  };
  const vendorId = await liftVendor(s.societyId);
  try {
    await createWorkOrder(
      ctx,
      v.workOrderCreate.parse(
        vendorId ? { ...base, assigneeType: 'VENDOR', assigneeVendorId: vendorId } : base,
      ),
    );
  } catch {
    await createWorkOrder(ctx, v.workOrderCreate.parse(base));
  }
  return { created: [title], skipped: [] };
}
