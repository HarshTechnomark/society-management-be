import { Op, type Transaction } from 'sequelize';
import {
  Asset,
  PurchaseOrder,
  PurchaseOrderLine,
  Society,
  User,
  Vendor,
  VendorBill,
  VendorContract,
} from '../../models';
import type { PoQuotation } from '../../models/purchase-order.model';
import { roundHalfUp } from '../../lib/money';
import type { Ctx } from '../../types/context';
import { publicStatus } from '../approvals/approvals.public';
import { APPROVAL_TYPE, ENTITY, type PoStatus } from './vendors.constants';
import { societyStateCode } from './vendors.gstin';
import { poLineAmounts, poTotals, type LineAmounts } from './vendors.money';
import { vendorsPorts, type VendorsFileOwner } from './vendors.ports';
import { purchaseOrderNotFound } from './vendors.shared';
import type { Warning } from './vendors.types';
import type { PoLineInput, QuotationInput } from './vendors.po.validation';

/**
 * Part 21.2 internals shared by the PO service, the approval hooks, the PDF job and part 21.3 (bills): amounts (BR-21-21/22), quotation facts
 * (BR-21-24), serialisers of the README 3.3 contract, and the PO readers bills need (`poForBilling`,
 * `maybeAutoClosePo`).
 */

export const n = (v: unknown): number => Number(v ?? 0);
export const nn = (v: unknown): number | null => (v === null || v === undefined ? null : Number(v));

/** Files of a PO: quotation copies (VENDOR_DOCUMENT) on `purchase_order`, receipt evidence (WORK_PHOTO) on `purchase_order_receipt`. */
export const PO_FILES: VendorsFileOwner = 'purchase_order';
export const PO_RECEIPT_FILES: VendorsFileOwner = 'purchase_order_receipt';
/** Signed URL lifetime of embedded files and of the PDF (README 3.9, 8.3.7). */
export const URL_TTL_MINUTES = 15;

// ------------------------------------------------------------------ vendor and GST state (BR-21-22)
export const vendorName = (v: { tradeName?: string | null; legalName: string }): string =>
  v.tradeName || v.legalName;
export const vendorRef = (v: Vendor) => ({
  id: n(v.id),
  vendorCode: v.vendorCode,
  legalName: v.legalName,
  tradeName: v.tradeName ?? null,
});
/** The society's GST state code (first two digits of its GSTIN, else the code of its state). */
export async function societyGstState(societyId: number, t?: Transaction): Promise<string | null> {
  const s = await Society.findByPk(societyId, { attributes: ['gstin', 'state'], transaction: t });
  return s ? societyStateCode({ gstin: s.gstin, state: s.state }) : null;
}
/** BR-21-22: different state codes → IGST. An unknown society state counts as intra-state. */
export const interStateOf = (
  vendorStateCode: string | null | undefined,
  societyCode: string | null,
): boolean => !!vendorStateCode && !!societyCode && vendorStateCode !== societyCode;
/** BR-21-22: UNREGISTERED and COMPOSITION vendors cannot charge GST. */
export const gstAllowedFor = (v: { gstRegistrationType?: string | null }): boolean =>
  (v.gstRegistrationType ?? 'REGULAR') === 'REGULAR';

// ------------------------------------------------------------------ amounts (BR-21-21)
export interface ComputedLine extends LineAmounts {
  lineNo: number;
  itemType: PoLineInput['itemType'];
  description: string;
  hsnSac: string | null;
  uom: PoLineInput['uom'];
  quantityMilli: number;
  ratePaise: number;
  gstRatePct: string;
  assetId: number | null;
}
/** Every amount of a PO from its line inputs (server side only; clients never send amounts). */
export function computePo(lines: PoLineInput[], interState: boolean) {
  const computed: ComputedLine[] = lines.map((l, i) => ({
    lineNo: i + 1,
    itemType: l.itemType,
    description: l.description,
    hsnSac: l.hsnSac ?? null,
    uom: l.uom,
    quantityMilli: l.quantityMilli,
    ratePaise: l.ratePaise,
    gstRatePct: l.gstRatePct,
    assetId: l.assetId ?? null,
    ...poLineAmounts(l.quantityMilli, l.ratePaise, l.gstRatePct, interState),
  }));
  return { lines: computed, totals: poTotals(computed) };
}
/** BR-21-29: value of a received quantity (taxable, at the line rate). */
export const receivedValueOf = (receivedQtyMilli: number, ratePaise: number): number =>
  roundHalfUp(BigInt(receivedQtyMilli) * BigInt(ratePaise), 1000n);

// ------------------------------------------------------------------ quotations (BR-21-24)
export interface QuotationFacts {
  count: number;
  /** 1-based number of the first lowest quote, null without quotes. */
  lowestNo: number | null;
  lowestPaise: number | null;
  /** Ties count as lowest; false without quotes or selection. */
  selectedIsLowest: boolean;
}
export function quotationFacts(
  quotes: PoQuotation[] | null | undefined,
  selectedNo: number | null | undefined,
): QuotationFacts {
  const q = quotes ?? [];
  if (!q.length) return { count: 0, lowestNo: null, lowestPaise: null, selectedIsLowest: false };
  const min = Math.min(...q.map(x => n(x.amountPaise)));
  const lowestNo = q.findIndex(x => n(x.amountPaise) === min) + 1;
  const sel = selectedNo ? q[selectedNo - 1] : undefined;
  return {
    count: q.length,
    lowestNo,
    lowestPaise: min,
    selectedIsLowest: !!sel && n(sel.amountPaise) === min,
  };
}
export const toQuotation = (q: QuotationInput): PoQuotation => ({
  vendorId: q.vendorId ?? null,
  vendorName: q.vendorName,
  amountPaise: q.amountPaise,
  validUntil: q.validUntil ?? null,
  fileId: q.fileId ?? null,
  note: q.note ?? null,
});

// ------------------------------------------------------------------ files and users
export type FileRef = {
  id: number;
  name: string;
  contentType: string;
  url: string | null;
  expiresAt: string | null;
};
export async function fileRefs(
  ids: number[],
  disposition: 'inline' | 'attachment' = 'inline',
): Promise<FileRef[]> {
  if (!ids.length) return [];
  const files = vendorsPorts().files;
  const meta = await files.meta(ids);
  const out: FileRef[] = [];
  for (const f of meta) {
    const u = f.status === 'CLEAN' ? await files.downloadUrl(f.id, URL_TTL_MINUTES, disposition) : null;
    out.push({
      id: f.id,
      name: f.name,
      contentType: f.contentType,
      url: u?.url ?? null,
      expiresAt: u ? u.expiresAt.toISOString() : null,
    });
  }
  return out;
}
export async function userRefs(
  ids: (number | null | undefined)[],
): Promise<Map<number, { id: number; name: string }>> {
  const wanted = [...new Set(ids.filter((x): x is number => !!x).map(Number))];
  if (!wanted.length) return new Map();
  const users = await User.findAll({ where: { id: wanted }, attributes: ['id', 'name'] });
  return new Map(users.map(u => [n(u.id), { id: n(u.id), name: u.name ?? '' }]));
}

// ------------------------------------------------------------------ serialisers (README 3.3)
export function poListItem(po: PurchaseOrder, v: Vendor | null) {
  return {
    id: n(po.id),
    poNumber: po.poNumber ?? null,
    title: po.title,
    vendor: v ? vendorRef(v) : null,
    orderType: po.orderType,
    orderDate: po.orderDate ?? null,
    status: po.status,
    totalPaise: n(po.totalPaise),
    receivedValuePaise: n(po.receivedValuePaise),
    billedTaxablePaise: n(po.billedTaxablePaise),
    isInterState: !!po.isInterState,
    pdfReady: po.pdfFileId != null,
    createdAt: po.createdAt,
  };
}
export function lineDto(l: PurchaseOrderLine, asset?: Asset | null) {
  return {
    id: n(l.id),
    lineNo: n(l.lineNo),
    itemType: l.itemType,
    description: l.description,
    hsnSac: l.hsnSac ?? null,
    uom: l.uom,
    quantityMilli: n(l.quantityMilli),
    ratePaise: n(l.ratePaise),
    gstRatePct: String(l.gstRatePct),
    taxableValuePaise: n(l.taxableValuePaise),
    cgstPaise: n(l.cgstPaise),
    sgstPaise: n(l.sgstPaise),
    igstPaise: n(l.igstPaise),
    lineTotalPaise: n(l.lineTotalPaise),
    receivedQtyMilli: n(l.receivedQtyMilli),
    asset: asset ? { id: n(asset.id), assetCode: asset.assetCode, name: asset.name } : null,
  };
}
export const poLines = (societyId: number, purchaseOrderId: number, t?: Transaction) =>
  PurchaseOrderLine.findAll({
    where: { societyId, purchaseOrderId },
    order: [['lineNo', 'ASC']],
    transaction: t,
  });

/** README 3.3 detail (also the body of create / patch with `quotationSummary` and `warnings`). */
export async function poDetail(societyId: number, po: PurchaseOrder, t?: Transaction) {
  const id = n(po.id);
  const [vendor, contract, lines, bills, societyCode] = await Promise.all([
    Vendor.findOne({ where: { id: po.vendorId, societyId }, paranoid: false, transaction: t }),
    po.vendorContractId
      ? VendorContract.findOne({
          where: { id: po.vendorContractId, societyId },
          attributes: ['id', 'title'],
          transaction: t,
        })
      : null,
    poLines(societyId, id, t),
    VendorBill.findAll({
      where: { societyId, purchaseOrderId: id },
      attributes: ['id', 'billNo', 'vendorInvoiceNo', 'status', 'taxableValuePaise'],
      order: [['id', 'ASC']],
      transaction: t,
    }),
    societyGstState(societyId, t),
  ]);
  const assetIds = lines.map(l => l.assetId).filter((x): x is number => !!x);
  const assets = assetIds.length
    ? await Asset.findAll({
        where: { societyId, id: assetIds },
        attributes: ['id', 'assetCode', 'name'],
        paranoid: false,
        transaction: t,
      })
    : [];
  const assetById = new Map(assets.map(a => [n(a.id), a]));
  const quotes = (po.quotations ?? []) as PoQuotation[];
  const qf = quotationFacts(quotes, po.selectedQuotationNo);
  const quoteFiles = await fileRefs(quotes.map(q => q.fileId).filter((x): x is number => !!x));
  const fileById = new Map(quoteFiles.map(f => [f.id, f]));
  const receiptFiles = await fileRefs(vendorsPorts().files.list(PO_RECEIPT_FILES, id));
  const users = await userRefs([po.createdBy]);
  const approval = await publicStatus(societyId, APPROVAL_TYPE.purchaseOrder, id);
  return {
    id,
    poNumber: po.poNumber ?? null,
    title: po.title,
    description: po.description ?? null,
    orderType: po.orderType,
    status: po.status,
    vendor: vendor
      ? { ...vendorRef(vendor), gstin: vendor.gstin ?? null, stateCode: vendor.stateCode }
      : null,
    contract: contract ? { id: n(contract.id), title: contract.title } : null,
    isInterState: !!po.isInterState,
    societyStateCode: societyCode,
    expectedDeliveryDate: po.expectedDeliveryDate ?? null,
    deliveryLocationNodeId: nn(po.deliveryLocationNodeId),
    ledgerAccountCode: po.ledgerAccountCode ?? null,
    terms: po.terms ?? null,
    lines: lines.map(l => lineDto(l, l.assetId ? assetById.get(n(l.assetId)) : null)),
    subtotalPaise: n(po.subtotalPaise),
    cgstPaise: n(po.cgstPaise),
    sgstPaise: n(po.sgstPaise),
    igstPaise: n(po.igstPaise),
    totalPaise: n(po.totalPaise),
    receivedValuePaise: n(po.receivedValuePaise),
    billedTaxablePaise: n(po.billedTaxablePaise),
    quotations: quotes.map((q, i) => ({
      no: i + 1,
      vendorId: nn(q.vendorId),
      vendorName: q.vendorName,
      amountPaise: n(q.amountPaise),
      validUntil: q.validUntil ?? null,
      file: q.fileId ? (fileById.get(n(q.fileId)) ?? null) : null,
      note: q.note ?? null,
      isLowest: qf.lowestPaise !== null && n(q.amountPaise) === qf.lowestPaise,
      isSelected: po.selectedQuotationNo === i + 1,
    })),
    selectedQuotationNo: nn(po.selectedQuotationNo),
    quotationJustification: po.quotationJustification ?? null,
    quotationSummary: { count: qf.count, lowestNo: qf.lowestNo, selectedIsLowest: qf.selectedIsLowest },
    bills: bills.map(b => ({
      id: n(b.id),
      billNo: b.billNo ?? null,
      vendorInvoiceNo: b.vendorInvoiceNo,
      status: b.status,
      taxableValuePaise: n(b.taxableValuePaise),
    })),
    approvalRequestId: nn(po.approvalRequestId),
    approval,
    decisionReason: po.decisionReason ?? null,
    orderDate: po.orderDate ?? null,
    approvedAt: po.approvedAt ?? null,
    issuedAt: po.issuedAt ?? null,
    lastReceivedOn: po.lastReceivedOn ?? null,
    cancelledAt: po.cancelledAt ?? null,
    cancelReason: po.cancelReason ?? null,
    closedAt: po.closedAt ?? null,
    closeReason: po.closeReason ?? null,
    receiptFiles,
    pdfReady: po.pdfFileId != null,
    createdBy: po.createdBy ? (users.get(n(po.createdBy)) ?? null) : null,
    createdAt: po.createdAt,
    updatedAt: po.updatedAt,
    version: n(po.version),
  };
}
export const withWarnings = <T extends object>(o: T, warnings: Warning[]) => ({ ...o, warnings });

// ------------------------------------------------------------------ part 21.3 helpers (bills read and update PO receipt / billing data)
export interface PoLineForBilling {
  id: number;
  lineNo: number;
  itemType: string;
  description: string;
  hsnSac: string | null;
  uom: string;
  quantityMilli: number;
  ratePaise: number;
  gstRatePct: string;
  taxableValuePaise: number;
  receivedQtyMilli: number;
  /** BR-21-29: `roundHalfUp(receivedQtyMilli × ratePaise, 1000)`. */
  receivedValuePaise: number;
  assetId: number | null;
}
export interface PoForBilling {
  id: number;
  poNumber: string | null;
  vendorId: number;
  vendorContractId: number | null;
  status: PoStatus;
  isInterState: boolean;
  ledgerAccountCode: string | null;
  subtotalPaise: number;
  totalPaise: number;
  /** Σ line received values (taxable), BR-21-29. */
  receivedValuePaise: number;
  /** Taxable of the PO's bills in PENDING_APPROVAL, CHANGES_REQUESTED, APPROVED, PARTIALLY_PAID, PAID (stored column). */
  billedTaxablePaise: number;
  version: number;
  lines: PoLineForBilling[];
}
/**
 * For part 21.3 (BR-21-36 three-way match): the PO of this society with its lines and received quantities, or null. With `lock: true` the PO
 * row is locked `FOR UPDATE` in `t` (lock order: vendor → contract → PO → bill).
 */
export async function poForBilling(
  societyId: number,
  purchaseOrderId: number,
  o: { t?: Transaction; lock?: boolean } = {},
): Promise<PoForBilling | null> {
  const po = await PurchaseOrder.findOne({
    where: { id: purchaseOrderId, societyId },
    transaction: o.t,
    ...(o.lock && o.t ? { lock: o.t.LOCK.UPDATE } : {}),
  });
  if (!po) return null;
  const lines = await poLines(societyId, purchaseOrderId, o.t);
  return {
    id: n(po.id),
    poNumber: po.poNumber ?? null,
    vendorId: n(po.vendorId),
    vendorContractId: nn(po.vendorContractId),
    status: po.status,
    isInterState: !!po.isInterState,
    ledgerAccountCode: po.ledgerAccountCode ?? null,
    subtotalPaise: n(po.subtotalPaise),
    totalPaise: n(po.totalPaise),
    receivedValuePaise: n(po.receivedValuePaise),
    billedTaxablePaise: n(po.billedTaxablePaise),
    version: n(po.version),
    lines: lines.map(l => ({
      id: n(l.id),
      lineNo: n(l.lineNo),
      itemType: l.itemType,
      description: l.description,
      hsnSac: l.hsnSac ?? null,
      uom: l.uom,
      quantityMilli: n(l.quantityMilli),
      ratePaise: n(l.ratePaise),
      gstRatePct: String(l.gstRatePct),
      taxableValuePaise: n(l.taxableValuePaise),
      receivedQtyMilli: n(l.receivedQtyMilli),
      receivedValuePaise: receivedValueOf(n(l.receivedQtyMilli), n(l.ratePaise)),
      assetId: nn(l.assetId),
    })),
  };
}
/**
 * For part 21.3 `recordPayment` (BR-21-31): a RECEIVED PO closes itself when billed taxable ≥ received value and every non-cancelled,
 * non-rejected bill of it is PAID. Returns true when it closed. Audit `vendors.purchase_order.closed` is written by the caller's hook
 * through `onAutoClose` (see `vendors.po.service.ts` `autoClosePurchaseOrder`).
 */
export async function poAutoClosable(
  societyId: number,
  purchaseOrderId: number,
  t: Transaction,
): Promise<boolean> {
  const po = await PurchaseOrder.findOne({
    where: { id: purchaseOrderId, societyId },
    transaction: t,
    lock: t.LOCK.UPDATE,
  });
  if (!po || po.status !== 'RECEIVED') return false;
  if (n(po.billedTaxablePaise) < n(po.receivedValuePaise)) return false;
  const open = await VendorBill.count({
    where: { societyId, purchaseOrderId, status: { [Op.notIn]: ['CANCELLED', 'REJECTED', 'PAID'] } },
    transaction: t,
  });
  return open === 0;
}

export async function findPo(societyId: number, id: number, t?: Transaction): Promise<PurchaseOrder> {
  const po = await PurchaseOrder.findOne({ where: { id, societyId }, transaction: t });
  if (!po) throw purchaseOrderNotFound();
  return po;
}
export const poEntity = ENTITY.purchaseOrder;
export type { Ctx };
