import { Op, QueryTypes, type Transaction } from 'sequelize';
import { Invitation, User, Vendor, sequelize } from '../../models';
import type { KycDocument } from '../../models/vendor.model';
import { members } from '../access-control/access-control.public';
import { VENDOR_ROLE_KEY, WORK_ORDER_OPEN, type PortalMembership } from './vendors.constants';
import { vendorsPorts, type VendorsFileOwner } from './vendors.ports';
import { maskAccount, snapshot } from './vendors.shared';
import { addDaysYmd } from './vendors.time';

/**
 * Part 21.1 response builders (README 3.1 / 3.2) and small helpers shared by the vendor and contract services. Bank numbers never leave this
 * file except through `revealBankDetails`; hashes and ciphertexts are never part of a DTO.
 */

// ------------------------------------------------------------------ shared refs
export interface UserRef {
  id: number;
  name: string;
}
export interface FileRef {
  id: number;
  name: string;
  contentType: string;
  url: string | null;
  expiresAt: string | null;
}
export interface VendorRef {
  id: number;
  vendorCode: string;
  legalName: string;
  tradeName: string | null;
}
export const vendorRef = (v: Pick<Vendor, 'id' | 'vendorCode' | 'legalName' | 'tradeName'>): VendorRef => ({
  id: v.id,
  vendorCode: v.vendorCode,
  legalName: v.legalName,
  tradeName: v.tradeName ?? null,
});

/** `{ id, name }` of users (null ids dropped). */
export async function userRefs(
  ids: (number | null | undefined)[],
  t?: Transaction,
): Promise<Map<number, UserRef>> {
  const want = [...new Set(ids.filter((x): x is number => !!x))];
  if (!want.length) return new Map();
  const rows = await User.findAll({
    where: { id: { [Op.in]: want } },
    attributes: ['id', 'name'],
    transaction: t,
  });
  return new Map(rows.map(u => [u.id!, { id: u.id!, name: u.name ?? '' }]));
}
export const refOf = (m: Map<number, UserRef>, id: number | null | undefined): UserRef | null =>
  id ? (m.get(id) ?? { id, name: '' }) : null;

/** README 3.9: metadata plus a 15-minute signed inline URL (null when the file is not CLEAN). */
export async function fileRefs(fileIds: number[]): Promise<FileRef[]> {
  if (!fileIds.length) return [];
  const files = vendorsPorts().files;
  const meta = await files.meta(fileIds);
  const out: FileRef[] = [];
  for (const id of fileIds) {
    const m = meta.find(x => x.id === id);
    if (!m) continue;
    const u = m.status === 'CLEAN' ? await files.downloadUrl(id, 15, 'inline') : null;
    out.push({
      id,
      name: m.name,
      contentType: m.contentType,
      url: u?.url ?? null,
      expiresAt: u ? u.expiresAt.toISOString() : null,
    });
  }
  return out;
}
/** Replace the file links of an owner with `next` (links new ids in `t`, unlinks dropped ids after commit). */
export async function relinkFiles(
  ctx: Parameters<ReturnType<typeof vendorsPorts>['files']['link']>[0],
  owner: VendorsFileOwner,
  ownerId: number,
  current: number[],
  next: number[],
  t: Transaction,
  field: string,
): Promise<void> {
  const files = vendorsPorts().files;
  const added = next.filter(id => !current.includes(id));
  const dropped = current.filter(id => !next.includes(id));
  if (added.length) await files.link(ctx, added, owner, ownerId, 'VENDOR_DOCUMENT', t, field);
  if (dropped.length) t.afterCommit(() => files.unlink(owner, ownerId, dropped));
}

// ------------------------------------------------------------------ KYC (BR-21-11)
export function kycFlags(
  docs: KycDocument[],
  today: string,
): { kycNextExpiryOn: string | null; kycHasExpired: boolean } {
  const dates = docs.map(d => d.validUntil).filter((d): d is string => !!d);
  const upcoming = dates.filter(d => d >= today).sort();
  return { kycNextExpiryOn: upcoming[0] ?? null, kycHasExpired: dates.some(d => d < today) };
}
export const kycFileIds = (docs: KycDocument[] | null | undefined): number[] => [
  ...new Set((docs ?? []).map(d => d.fileId)),
];

// ------------------------------------------------------------------ audit
/** Audit snapshot of a vendor (the shared `snapshot()` drops ciphertexts and hashes and masks phones). */
export const vsnap = (row: Parameters<typeof snapshot>[0]): Record<string, unknown> | null => snapshot(row);
/** Masked bank state for the bank audit rows (8.1.6: masked before and after only). */
export const bankAudit = (v: Vendor) => ({
  bankStatus: v.bankStatus,
  bankMasked: maskAccount(v.bankAccountLast4),
  bankIfsc: v.bankIfsc ?? null,
  bankAccountHolder: v.bankAccountHolder ?? null,
  pendingMasked: maskAccount(v.pendingBankAccountLast4),
  pendingIfsc: v.pendingBankIfsc ?? null,
  pendingHolder: v.pendingBankAccountHolder ?? null,
});

// ------------------------------------------------------------------ vendor DTOs
const ratingOf = (r: string | null | undefined): string | null => (r == null ? null : Number(r).toFixed(2));

export function vendorListItem(v: Vendor, today: string) {
  const flags = kycFlags(v.kycDocuments ?? [], today);
  return {
    id: v.id,
    vendorCode: v.vendorCode,
    legalName: v.legalName,
    tradeName: v.tradeName ?? null,
    primaryCategory: v.primaryCategory,
    otherCategories: v.otherCategories ?? [],
    entityType: v.entityType,
    status: v.status,
    gstRegistrationType: v.gstRegistrationType,
    gstin: v.gstin ?? null,
    pan: v.pan ?? null,
    stateCode: v.stateCode,
    mobile: v.mobile,
    bankStatus: v.bankStatus,
    bankMasked: maskAccount(v.bankAccountLast4),
    kycHasExpired: flags.kycHasExpired,
    kycNextExpiryOn: flags.kycNextExpiryOn,
    ratingAvg: ratingOf(v.ratingAvg),
    ratingCount: v.ratingCount ?? 0,
    portalStatus: v.portalStatus,
  };
}

/** Another live vendor of the society with this account hash (BR-21-8), or null. */
export async function sharedVendorCode(
  societyId: number,
  vendorId: number,
  hash: string | null | undefined,
  t?: Transaction,
): Promise<string | null> {
  if (!hash) return null;
  const other = await Vendor.findOne({
    where: {
      societyId,
      id: { [Op.ne]: vendorId },
      [Op.or]: [{ bankAccountHash: hash }, { pendingBankAccountHash: hash }],
    },
    attributes: ['vendorCode'],
    order: [['id', 'ASC']],
    transaction: t,
  });
  return other?.vendorCode ?? null;
}

/** 8.1.1 `portalMembership` from module 03 (INVITED while the invitation is pending). */
async function portalMembershipOf(v: Vendor): Promise<PortalMembership | null> {
  if (v.portalInvitationId) {
    const inv = await Invitation.findByPk(v.portalInvitationId, { attributes: ['status'] });
    if (inv?.status === 'PENDING') return 'INVITED';
  }
  if (!v.portalUserId) return null;
  const rows = (
    await members.listForSociety(v.societyId, {
      userIds: [v.portalUserId],
      statuses: ['ACTIVE', 'SUSPENDED', 'ENDED'],
    })
  ).filter(m => m.roleKey === VENDOR_ROLE_KEY);
  const live = rows.find(m => m.status !== 'ENDED') ?? rows[rows.length - 1];
  return (live?.status as PortalMembership | undefined) ?? null;
}

const count = async (
  sql: string,
  replacements: Record<string, unknown>,
  t?: Transaction,
): Promise<number> => {
  const [r] = await sequelize.query<{ n: number | string | null }>(sql, {
    replacements,
    type: QueryTypes.SELECT,
    transaction: t,
  });
  return Number(r?.n ?? 0);
};
const placeholders = (a: readonly string[]) => a.map(s => `'${s}'`).join(',');
/** PO statuses that still need the vendor (BR-21-12 "non-terminal"). */
export const PO_LIVE = [
  'DRAFT',
  'PENDING_APPROVAL',
  'CHANGES_REQUESTED',
  'REJECTED',
  'APPROVED',
  'ISSUED',
  'PARTIALLY_RECEIVED',
  'RECEIVED',
] as const;
/** PO statuses shown as "open" (counts and `openItems`). */
export const PO_OPEN = [
  'DRAFT',
  'PENDING_APPROVAL',
  'CHANGES_REQUESTED',
  'APPROVED',
  'ISSUED',
  'PARTIALLY_RECEIVED',
  'RECEIVED',
] as const;
export const BILL_LIVE = [
  'DRAFT',
  'PENDING_APPROVAL',
  'CHANGES_REQUESTED',
  'REJECTED',
  'APPROVED',
  'PARTIALLY_PAID',
] as const;
export const BILL_UNPAID = ['APPROVED', 'PARTIALLY_PAID'] as const;

/** Detail `counts` (8.1.1). */
export async function vendorCounts(societyId: number, vendorId: number, t?: Transaction) {
  const r = { s: societyId, v: vendorId };
  const [bills] = await sequelize.query<{ n: number | string; o: number | string | null }>(
    `SELECT COUNT(*) AS n, SUM(netPayablePaise - paidPaise) AS o FROM vendor_bills
      WHERE societyId = :s AND vendorId = :v AND status IN (${placeholders(BILL_UNPAID)})`,
    { replacements: r, type: QueryTypes.SELECT, transaction: t },
  );
  return {
    openPurchaseOrders: await count(
      `SELECT COUNT(*) AS n FROM purchase_orders WHERE societyId = :s AND vendorId = :v AND status IN (${placeholders(PO_OPEN)})`,
      r,
      t,
    ),
    unpaidBills: Number(bills?.n ?? 0),
    outstandingPaise: Number(bills?.o ?? 0),
    activeContracts: await count(
      `SELECT COUNT(*) AS n FROM vendor_contracts WHERE societyId = :s AND vendorId = :v AND status = 'ACTIVE'`,
      r,
      t,
    ),
    openWorkOrders: await count(
      `SELECT COUNT(*) AS n FROM work_orders WHERE societyId = :s AND assigneeVendorId = :v AND status IN (${placeholders(WORK_ORDER_OPEN)})`,
      r,
      t,
    ),
    assetsSupplied: await count(
      `SELECT COUNT(*) AS n FROM assets WHERE societyId = :s AND supplierVendorId = :v AND deletedAt IS NULL`,
      r,
      t,
    ),
  };
}

/** BR-21-12 blocking records (`errors[]` of `409 VENDOR_IN_USE`). */
export async function vendorBlockers(societyId: number, vendorId: number, t: Transaction) {
  const r = { s: societyId, v: vendorId };
  const q = (sql: string) => count(sql, r, t);
  const out = {
    purchaseOrders: await q(
      `SELECT COUNT(*) AS n FROM purchase_orders WHERE societyId = :s AND vendorId = :v AND status IN (${placeholders(PO_LIVE)})`,
    ),
    bills: await q(
      `SELECT COUNT(*) AS n FROM vendor_bills WHERE societyId = :s AND vendorId = :v AND status IN (${placeholders(BILL_LIVE)})`,
    ),
    contracts: await q(
      `SELECT COUNT(*) AS n FROM vendor_contracts WHERE societyId = :s AND vendorId = :v AND status IN ('DRAFT','ACTIVE')`,
    ),
    workOrders: await q(
      `SELECT COUNT(*) AS n FROM work_orders WHERE societyId = :s AND assigneeVendorId = :v AND status IN (${placeholders(WORK_ORDER_OPEN)})`,
    ),
    assets: await q(
      `SELECT COUNT(*) AS n FROM assets WHERE societyId = :s AND supplierVendorId = :v AND deletedAt IS NULL`,
    ),
    schedules: await q(
      `SELECT COUNT(*) AS n FROM maintenance_schedules WHERE societyId = :s AND assigneeVendorId = :v AND status <> 'ARCHIVED'`,
    ),
    staff: await q(
      `SELECT COUNT(*) AS n FROM society_staff WHERE societyId = :s AND vendorId = :v AND status <> 'EXITED'`,
    ),
  };
  return Object.entries(out)
    .filter(([, n]) => n > 0)
    .map(([field, n]) => ({ field, message: `${n} open record(s) use this vendor`, count: n }));
}

/** 8.1.5 `openItems`. */
export async function openItems(societyId: number, vendorId: number, t: Transaction) {
  const r = { s: societyId, v: vendorId };
  const sel = <T extends object>(sql: string) =>
    sequelize.query<T>(sql, { replacements: r, type: QueryTypes.SELECT, transaction: t });
  const pos = await sel<{ id: number; poNumber: string | null; status: string }>(
    `SELECT id, poNumber, status FROM purchase_orders WHERE societyId = :s AND vendorId = :v AND status IN (${placeholders(PO_OPEN)}) ORDER BY id`,
  );
  const wos = await sel<{ id: number; workOrderNo: string; status: string }>(
    `SELECT id, workOrderNo, status FROM work_orders WHERE societyId = :s AND assigneeVendorId = :v AND status IN (${placeholders(WORK_ORDER_OPEN)}) ORDER BY id`,
  );
  const cs = await sel<{ id: number; title: string; status: string }>(
    `SELECT id, title, status FROM vendor_contracts WHERE societyId = :s AND vendorId = :v AND status IN ('DRAFT','ACTIVE') ORDER BY id`,
  );
  return {
    purchaseOrders: pos.map(p => ({ id: Number(p.id), poNumber: p.poNumber, status: p.status })),
    workOrders: wos.map(w => ({ id: Number(w.id), workOrderNo: w.workOrderNo, status: w.status })),
    contracts: cs.map(c => ({ id: Number(c.id), title: c.title, status: c.status })),
  };
}

/** README 3.1 detail. */
export async function vendorDetailDto(v: Vendor, today: string, t?: Transaction) {
  const users = await userRefs([v.bankVerifiedBy, v.pendingBankRequestedBy, v.createdBy], t);
  const docs = v.kycDocuments ?? [];
  const files = await fileRefs(kycFileIds(docs));
  const pending = v.pendingBankIfsc
    ? {
        holder: v.pendingBankAccountHolder ?? '',
        ifsc: v.pendingBankIfsc,
        masked: maskAccount(v.pendingBankAccountLast4),
        requestedBy: refOf(users, v.pendingBankRequestedBy),
        requestedAt: v.pendingBankRequestedAt ? v.pendingBankRequestedAt.toISOString() : null,
        sharedWithVendorCode: await sharedVendorCode(v.societyId, v.id, v.pendingBankAccountHash, t),
      }
    : null;
  return {
    ...vendorListItem(v, today),
    msmeUdyamNo: v.msmeUdyamNo ?? null,
    contactName: v.contactName,
    altMobile: v.altMobile ?? null,
    email: v.email ?? null,
    addressLine1: v.addressLine1 ?? null,
    addressLine2: v.addressLine2 ?? null,
    city: v.city ?? null,
    pincode: v.pincode ?? null,
    defaultTdsSection: v.defaultTdsSection,
    defaultTdsRatePct: v.defaultTdsRatePct ?? null,
    paymentTermsDays: v.paymentTermsDays,
    statusReason: v.statusReason ?? null,
    statusChangedAt: v.statusChangedAt ? v.statusChangedAt.toISOString() : null,
    blacklistedUntil: v.blacklistedUntil ?? null,
    notes: v.notes ?? null,
    bankIfsc: v.bankIfsc ?? null,
    bankAccountHolder: v.bankAccountHolder ?? null,
    bankVerifiedBy: refOf(users, v.bankVerifiedBy),
    bankVerifiedAt: v.bankVerifiedAt ? v.bankVerifiedAt.toISOString() : null,
    pendingBank: pending,
    kycDocuments: docs.map(d => ({
      docType: d.docType,
      validUntil: d.validUntil ?? null,
      file: files.find(f => f.id === d.fileId) ?? {
        id: d.fileId,
        name: '',
        contentType: '',
        url: null,
        expiresAt: null,
      },
    })),
    portalUserId: v.portalUserId ?? null,
    portalMembership: await portalMembershipOf(v),
    counts: await vendorCounts(v.societyId, v.id, t),
    createdBy: refOf(users, v.createdBy),
    createdAt: v.createdAt.toISOString(),
    updatedAt: v.updatedAt.toISOString(),
    version: v.version,
  };
}

export const daysAhead = (today: string, n: number): string => addDaysYmd(today, n);
