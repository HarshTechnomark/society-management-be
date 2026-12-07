import { registerResidents } from '../../src/modules/residents/residents.public';
import { randomInt } from 'node:crypto';
import {
  Asset,
  MaintenanceSchedule,
  NotificationTemplate,
  PurchaseOrder,
  PurchaseOrderLine,
  Society,
  UtilityMeter,
  UtilityReading,
  Vendor,
  VendorBill,
  VendorContract,
  WorkOrder,
} from '../../src/models';
import { setNow } from '../../src/lib/clock';
import { setAccountsPorts } from '../../src/modules/accounts/accounts.ports';
import { dropTemplateCache } from '../../src/modules/communication/communication.templates';
import { setHelpdeskPorts } from '../../src/modules/helpdesk/helpdesk.ports';
import { placeholderFiles } from '../../src/modules/societies/societies.ports';
import { putPlaceholderFile } from '../../src/modules/society-setup/society-setup.ports';
import { setStaffPorts } from '../../src/modules/staff/staff.ports';
import {
  ASSET_CATEGORY_PREFIX,
  NOTIFY,
  UOM_BY_METER_TYPE,
  type AssetCategory,
  type AssetStatus,
  type BillStatus,
  type ContractStatus,
  type MeterScope,
  type MeterType,
  type PoStatus,
  type ReadingStatus,
  type VendorStatus,
  type WorkOrderStatus,
} from '../../src/modules/vendors/vendors.constants';
import { poLineAmounts, poTotals } from '../../src/modules/vendors/vendors.money';
import { setVendorsPorts } from '../../src/modules/vendors/vendors.ports';
import { registerVendors } from '../../src/modules/vendors/vendors.public';
import { financialYearOf } from '../../src/modules/vendors/vendors.tds';
import type { Ctx } from '../../src/types/context';
import { as, login, memberUser } from './access';
import { residentUser } from './residents';
import { makeBuilding, makeUnit, resetSetup, setupSociety } from './society-setup';
import { sctx } from './staff';

export { sctx };

/**
 * Module 21 test helpers. `resetVendors()` in `beforeEach`; `vendorsWorld(plan)` builds a society with tower A (3 flats, an owner on A-101), the
 * chairman (HTTP + Ctx), a treasurer, a secretary, an accountant, a facility manager and a committee member who can sign in. The clock is frozen at
 * 2026-11-16 10:00 IST (a Monday). Factories insert rows directly (no HTTP) with values that pass every CHECK.
 */
export async function resetVendors(): Promise<void> {
  await resetSetup();
  setVendorsPorts();
  setStaffPorts();
  setHelpdeskPorts();
  setAccountsPorts();
  registerResidents(); // resident routes read the unit links through module 09 (ctx.unitIds)
  registerVendors();
  placeholderFiles.clear();
  // resetAll() keeps notification_templates (a platform seed): drop module 21 rows so the lazy path re-creates them from the current definitions
  await NotificationTemplate.destroy({ where: { templateKey: Object.values(NOTIFY) } });
  dropTemplateCache();
  setNow('2026-11-16T04:30:00Z');
}

type Client = ReturnType<typeof as>;
export interface Member {
  userId: number;
  c: Client;
}
export interface VendorsWorld {
  society: Society;
  sid: number;
  admin: Ctx;
  adminId: number;
  /** The chairman. */
  c: Client;
  treasurer: Member;
  secretary: Member;
  accountant: Member;
  facilityManager: Member;
  committee: Member;
  units: { id: number; label: string }[];
  owner: { userId: number; c: Client; unitId: number };
}

export async function vendorsWorld(
  plan: 'STARTER' | 'STANDARD' | 'PREMIUM' = 'PREMIUM',
): Promise<VendorsWorld> {
  const { society, c, user } = await setupSociety({ plan, name: 'Vendors CHS' });
  const sid = society.id!;
  const a = await makeBuilding(c, { code: 'A' });
  const units = [
    await makeUnit(c, a.id, '101', 1),
    await makeUnit(c, a.id, '102', 1),
    await makeUnit(c, a.id, '201', 2),
  ];
  const member = async (roleKey: string, name: string): Promise<Member> => {
    const u = await memberUser(society, roleKey, { name });
    return { userId: u.id, c: as(await login(u)) };
  };
  const treasurer = await member('treasurer', 'Treasurer');
  const secretary = await member('secretary', 'Secretary');
  const accountant = await member('accountant', 'Accountant');
  const facilityManager = await member('facility_manager', 'Facility Manager');
  const committee = await member('committee_member', 'Committee Member');
  const r = await residentUser(society, units[0]!.id, { name: 'Owner One' });
  return {
    society,
    sid,
    admin: sctx(society, user.id, { name: 'Chair' }),
    adminId: user.id,
    c,
    treasurer,
    secretary,
    accountant,
    facilityManager,
    committee,
    units: units.map(u => ({ id: u.id, label: u.label })),
    owner: { userId: r.user.id, c: r.c, unitId: units[0]!.id },
  };
}

// ------------------------------------------------------------------ factories (direct inserts)
let seq = 0;
const next = () => ++seq;
/** A fresh valid mobile (`8 + 9 digits`). */
export const vendorMobile = (): string => `8${String(700_000_000 + next()).padStart(9, '0')}`;
const QR = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789';
export const qrToken = (): string => Array.from({ length: 16 }, () => QR[randomInt(QR.length)]).join('');
/** BR-21-2 test vector (valid GSTIN, PAN AAPFU0939F, state 27). */
export const VALID_GSTIN = '27AAPFU0939F1ZV';

export async function makeVendor(
  societyId: number,
  o: Partial<{
    legalName: string;
    status: VendorStatus;
    gstin: string | null;
    pan: string | null;
    stateCode: string;
    primaryCategory: string;
    defaultTdsSection: 'NONE' | '194C' | '194J';
    portalUserId: number | null;
    portalStatus: 'NONE' | 'ENABLED' | 'REVOKED';
    bankVerified: boolean;
  }> = {},
): Promise<Vendor> {
  const codeSeq =
    (((await Vendor.unscoped().max('codeSeq', { where: { societyId }, paranoid: false })) as number | null) ??
      0) + 1;
  const gstin = o.gstin === undefined ? null : o.gstin;
  return Vendor.create({
    societyId,
    codeSeq,
    vendorCode: `VEN-${String(codeSeq).padStart(4, '0')}`,
    legalName: o.legalName ?? `Vendor ${codeSeq}`,
    entityType: 'PROPRIETORSHIP',
    primaryCategory: (o.primaryCategory ?? 'PLUMBING') as never,
    gstRegistrationType: gstin ? 'REGULAR' : 'UNREGISTERED',
    gstin,
    pan: o.pan === undefined ? (gstin ? gstin.slice(2, 12) : null) : o.pan,
    contactName: 'Contact Person',
    mobile: vendorMobile(),
    stateCode: o.stateCode ?? (gstin ? gstin.slice(0, 2) : '27'),
    defaultTdsSection: o.defaultTdsSection ?? 'NONE',
    status: o.status ?? 'ACTIVE',
    portalUserId: o.portalUserId ?? null,
    portalStatus: o.portalStatus ?? 'NONE',
    ...(o.bankVerified
      ? {
          bankStatus: 'VERIFIED',
          bankAccountHolder: 'Holder',
          bankIfsc: 'HDFC0001234',
          bankAccountLast4: '4821',
        }
      : {}),
    createdBy: null,
    updatedBy: null,
  } as never);
}

export async function makeContract(
  societyId: number,
  vendorId: number,
  o: Partial<{
    status: ContractStatus;
    startDate: string;
    endDate: string;
    valuePaise: number;
    title: string;
  }> = {},
): Promise<VendorContract> {
  return VendorContract.create({
    societyId,
    vendorId,
    title: o.title ?? 'Annual maintenance',
    contractType: 'AMC',
    startDate: o.startDate ?? '2026-04-01',
    endDate: o.endDate ?? '2027-03-31',
    valuePaise: o.valuePaise ?? 6_400_000,
    billingCycle: 'QUARTERLY',
    reminderDays: '60,30,7',
    status: o.status ?? 'ACTIVE',
    createdBy: null,
    updatedBy: null,
  } as never);
}

export async function makeAsset(
  societyId: number,
  o: Partial<{
    category: AssetCategory;
    name: string;
    status: AssetStatus;
    locationText: string;
    isCritical: boolean;
  }> = {},
): Promise<Asset> {
  const category = o.category ?? 'PUMP';
  const codeSeq =
    (((await Asset.unscoped().max('codeSeq', { where: { societyId, category }, paranoid: false })) as
      number | null) ?? 0) + 1;
  return Asset.create({
    societyId,
    category,
    codeSeq,
    assetCode: `${ASSET_CATEGORY_PREFIX[category]}-${String(codeSeq).padStart(3, '0')}`,
    name: o.name ?? `Asset ${codeSeq}`,
    locationText: o.locationText ?? 'Pump room',
    status: o.status ?? 'ACTIVE',
    breakdownSince: o.status === 'BREAKDOWN' ? new Date() : null,
    isCritical: o.isCritical ?? false,
    qrToken: qrToken(),
    createdBy: null,
    updatedBy: null,
  } as never);
}

/** A PO with lines whose amounts follow BR-21-21. Non-draft statuses get a `poNumber`. */
export async function makePurchaseOrder(
  societyId: number,
  vendorId: number,
  o: Partial<{
    status: PoStatus;
    interState: boolean;
    lines: { quantityMilli: number; ratePaise: number; gstRatePct: string; receivedQtyMilli?: number }[];
  }> = {},
): Promise<{ po: PurchaseOrder; lines: PurchaseOrderLine[] }> {
  const inter = o.interState ?? false;
  const spec = o.lines ?? [{ quantityMilli: 4000, ratePaise: 450_000, gstRatePct: '18.0000' }];
  const amounts = spec.map(l => poLineAmounts(l.quantityMilli, l.ratePaise, l.gstRatePct, inter));
  const totals = poTotals(amounts);
  const status = o.status ?? 'DRAFT';
  const numbered = !['DRAFT', 'PENDING_APPROVAL', 'CHANGES_REQUESTED', 'REJECTED'].includes(status);
  const received = spec.reduce(
    (a, l) =>
      a +
      (l.receivedQtyMilli
        ? poLineAmounts(l.receivedQtyMilli, l.ratePaise, l.gstRatePct, inter).taxableValuePaise
        : 0),
    0,
  );
  const po = await PurchaseOrder.create({
    societyId,
    vendorId,
    poNumber: numbered ? `PO/2026-27/${String(next()).padStart(6, '0')}` : null,
    title: 'Pump seal replacement',
    orderType: 'GOODS',
    orderDate: numbered ? '2026-11-10' : null,
    isInterState: inter,
    ...totals,
    receivedValuePaise: received,
    status,
    createdBy: null,
    updatedBy: null,
  } as never);
  const lines: PurchaseOrderLine[] = [];
  for (const [i, l] of spec.entries())
    lines.push(
      await PurchaseOrderLine.create({
        societyId,
        purchaseOrderId: po.id,
        lineNo: i + 1,
        itemType: 'GOODS',
        description: `Line ${i + 1}`,
        uom: 'NOS',
        quantityMilli: l.quantityMilli,
        ratePaise: l.ratePaise,
        gstRatePct: l.gstRatePct,
        receivedQtyMilli: l.receivedQtyMilli ?? 0,
        ...amounts[i]!,
      } as never),
    );
  return { po, lines };
}

export async function makeBill(
  societyId: number,
  vendorId: number,
  o: Partial<{
    status: BillStatus;
    taxableValuePaise: number;
    cgstPaise: number;
    sgstPaise: number;
    tdsPaise: number;
    paidPaise: number;
    billDate: string;
    purchaseOrderId: number | null;
    vendorInvoiceNo: string;
  }> = {},
): Promise<VendorBill> {
  const taxable = o.taxableValuePaise ?? 1_600_000;
  const cgst = o.cgstPaise ?? 144_000;
  const sgst = o.sgstPaise ?? cgst;
  const total = taxable + cgst + sgst;
  const tds = o.tdsPaise ?? 0;
  const status = o.status ?? 'DRAFT';
  const billDate = o.billDate ?? '2026-11-10';
  const numbered = !['DRAFT', 'PENDING_APPROVAL', 'CHANGES_REQUESTED', 'REJECTED'].includes(status);
  return VendorBill.create({
    societyId,
    vendorId,
    billNo: numbered ? `VB/2026-27/${String(next()).padStart(6, '0')}` : null,
    purchaseOrderId: o.purchaseOrderId ?? null,
    vendorInvoiceNo: o.vendorInvoiceNo ?? `INV/${next()}`,
    billDate,
    financialYear: financialYearOf(billDate),
    dueDate: '2026-12-10',
    ledgerAccountCode: '5320',
    taxableValuePaise: taxable,
    cgstPaise: cgst,
    sgstPaise: sgst,
    totalPaise: total,
    tdsPaise: tds,
    netPayablePaise: total - tds,
    paidPaise: o.paidPaise ?? 0,
    status,
    createdBy: null,
    updatedBy: null,
  } as never);
}

export async function makeMeter(
  societyId: number,
  o: Partial<{
    meterCode: string;
    meterType: MeterType;
    scope: MeterScope;
    unitId: number | null;
    assetId: number | null;
    isBillable: boolean;
    status: 'ACTIVE' | 'FAULTY' | 'REPLACED' | 'REMOVED';
  }> = {},
): Promise<UtilityMeter> {
  const meterType = o.meterType ?? 'WATER';
  const scope = o.scope ?? (o.unitId ? 'UNIT' : o.assetId ? 'ASSET' : 'COMMON');
  return UtilityMeter.create({
    societyId,
    meterCode: o.meterCode ?? `WM-${next()}`,
    meterType,
    scope,
    unitId: o.unitId ?? null,
    assetId: o.assetId ?? null,
    uom: UOM_BY_METER_TYPE[meterType],
    isBillable: o.isBillable ?? false,
    status: o.status ?? 'ACTIVE',
    createdBy: null,
    updatedBy: null,
  } as never);
}

export async function makeReading(
  societyId: number,
  meterId: number,
  o: Partial<{
    readingDate: string;
    readingMilli: number;
    consumptionMilli: number;
    status: ReadingStatus;
    previousReadingId: number | null;
  }> = {},
): Promise<UtilityReading> {
  const readingDate = o.readingDate ?? '2026-11-15';
  return UtilityReading.create({
    societyId,
    meterId,
    readingDate,
    readAt: new Date(`${readingDate}T05:00:00Z`),
    readingMilli: o.readingMilli ?? 10_000,
    consumptionMilli: o.consumptionMilli ?? 0,
    previousReadingId: o.previousReadingId ?? null,
    status: o.status ?? 'RECORDED',
    createdBy: null,
    updatedBy: null,
  } as never);
}

export async function makeSchedule(
  societyId: number,
  o: Partial<{
    assetId: number;
    title: string;
    dayOfMonth: number;
    status: 'ACTIVE' | 'PAUSED' | 'ARCHIVED';
    nextDueDate: string;
  }> = {},
): Promise<MaintenanceSchedule> {
  const assetId = o.assetId ?? (await makeAsset(societyId)).id;
  return MaintenanceSchedule.create({
    societyId,
    title: o.title ?? 'Monthly service',
    assetId,
    triggerType: 'CALENDAR',
    frequency: 'MONTHLY',
    dayOfMonth: o.dayOfMonth ?? 5,
    startDate: '2026-04-01',
    nextDueDate: o.nextDueDate ?? '2026-12-05',
    status: o.status ?? 'ACTIVE',
    createdBy: null,
    updatedBy: null,
  } as never);
}

export async function makeWorkOrder(
  societyId: number,
  o: Partial<{
    title: string;
    status: WorkOrderStatus;
    assetId: number | null;
    assigneeVendorId: number | null;
    assigneeUserId: number | null;
    ticketId: number | null;
    dueAt: Date;
  }> = {},
): Promise<WorkOrder> {
  const vendor = o.assigneeVendorId ?? null;
  return WorkOrder.create({
    societyId,
    workOrderNo: `WO/2026-27/${String(next()).padStart(6, '0')}`,
    source: o.ticketId ? 'TICKET' : 'ADHOC',
    ticketId: o.ticketId ?? null,
    assetId: o.assetId ?? null,
    title: o.title ?? 'Leak in pump room',
    workType: 'CORRECTIVE',
    assigneeType: vendor ? 'VENDOR' : 'UNASSIGNED',
    assigneeVendorId: vendor,
    assigneeUserId: o.assigneeUserId ?? null,
    dueAt: o.dueAt ?? new Date('2026-11-20T12:30:00Z'),
    status: o.status ?? (vendor ? 'ASSIGNED' : 'OPEN'),
    createdBy: null,
    updatedBy: null,
  } as never);
}

/** A CLEAN placeholder file of a module 21 purpose owned by `ownerUserId` (upload-first pattern). */
export function vendorFile(
  societyId: number,
  ownerUserId: number,
  purpose: 'VENDOR_DOCUMENT' | 'VENDOR_INVOICE' | 'ASSET_MEDIA' | 'WORK_PHOTO' | 'IMPORT_FILE',
  o: { contentType?: string; content?: Buffer; name?: string } = {},
): number {
  return putPlaceholderFile({
    societyId,
    ownerUserId,
    purpose,
    name: o.name ?? 'file.pdf',
    contentType:
      o.contentType ??
      (purpose === 'WORK_PHOTO' ? 'image/jpeg' : purpose === 'IMPORT_FILE' ? 'text/csv' : 'application/pdf'),
    content: o.content ?? Buffer.from('%PDF-1.4 test'),
  });
}
