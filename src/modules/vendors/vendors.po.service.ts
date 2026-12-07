import { Op, type Transaction, type WhereOptions } from 'sequelize';
import {
  Asset,
  LocationNode,
  PurchaseOrder,
  PurchaseOrderLine,
  Vendor,
  VendorBill,
  VendorContract,
} from '../../models';
import type { PoQuotation } from '../../models/purchase-order.model';
import { now } from '../../lib/clock';
import { enqueueAfterCommit } from '../../lib/queue';
import type { Ctx } from '../../types/context';
import { ConflictError, ValidationError } from '../../utils/errors';
import * as approvals from '../approvals/approvals.public';
import { ledgerAccounts } from '../accounts/accounts.public';
import { entitlements } from '../subscriptions/subscriptions.public';
import {
  APPROVAL_TYPE,
  AUDIT,
  ENT,
  ENTITY,
  ERR,
  FILE_PURPOSE,
  FIXED_ASSET_LEDGERS,
  JOBS,
  NOTIFY,
  PO_EDITABLE,
  RT,
  VENDORS_QUEUE,
  jobIdPoPdf,
  roomAdmin,
  type PoStatus,
} from './vendors.constants';
import {
  PO_FILES,
  PO_RECEIPT_FILES,
  URL_TTL_MINUTES,
  computePo,
  findPo,
  gstAllowedFor,
  interStateOf,
  n,
  poAutoClosable,
  poDetail,
  poListItem,
  poLines,
  quotationFacts,
  receivedValueOf,
  societyGstState,
  toQuotation,
  vendorName,
  withWarnings,
} from './vendors.po.core';
import { assertVendorActive, kycExpiryCheck } from './vendors.vendors.service';
import { vendorsPorts } from './vendors.ports';
import {
  assetNotFound,
  auditVendors,
  checkVersion,
  contractNotFound,
  emitAfterCommit,
  invalidState,
  locationNotFound,
  notifyAfterCommit,
  purchaseOrderNotFound,
  selectRows,
  snapshot,
  societyIdOf,
  todayOf,
  touchReports,
  unprocessable,
  userIdOf,
  vendorNotFound,
  vendorsSettings,
  vendorsTx,
} from './vendors.shared';
import { assertTransition } from './vendors.state';
import type { Paged, Warning } from './vendors.types';
import type * as v from './vendors.po.validation';

/**
 * Part 21.2: purchase orders (8.3, BR-21-21 … BR-21-31). Response shapes: README "Response contract" 3.3. Every write: `vendorsTx` → module 14
 * open request lock (BR-21-27, BR-14-14) → PO row lock → `checkVersion` → write → audit → after-commit realtime / notify / jobs / reports touch.
 */

// ------------------------------------------------------------------ helpers
const bump = (po: PurchaseOrder) => n(po.version) + 1;
/** BR-21-27 / BR-14-14: the open module 14 request of the PO first, then the PO row (with version). */
async function lockPo(ctx: Ctx, id: number, t: Transaction, version?: number): Promise<PurchaseOrder> {
  const societyId = societyIdOf(ctx);
  await approvals.lockOpenForEntity(societyId, APPROVAL_TYPE.purchaseOrder, id, t);
  const po = await PurchaseOrder.findOne({ where: { id, societyId }, transaction: t, lock: t.LOCK.UPDATE });
  if (!po) throw purchaseOrderNotFound();
  if (version !== undefined) checkVersion(po, version);
  return po;
}
/** After commit: realtime `vendors.purchase_order.changed` (ids and status only) and the module 24 cache touch. */
export function poChanged(t: Transaction, societyId: number, po: { id: number; status: string }): void {
  emitAfterCommit(t, roomAdmin(societyId), RT.purchaseOrderChanged, { id: po.id, status: po.status });
  touchReports(t, societyId);
}
export async function auditPo(
  ctx: Ctx,
  t: Transaction,
  action: string,
  po: PurchaseOrder,
  before: Record<string, unknown> | null,
  reason?: string | null,
): Promise<void> {
  await auditVendors(ctx, t, {
    action,
    entityType: ENTITY.purchaseOrder,
    entityId: n(po.id),
    entityLabel: po.poNumber ?? po.title,
    before,
    after: action === AUDIT.poDeleted ? null : snapshot(po),
    reason: reason ?? null,
  });
}

async function loadVendor(societyId: number, vendorId: number, t?: Transaction): Promise<Vendor> {
  const vendor = await Vendor.findOne({ where: { id: vendorId, societyId }, transaction: t });
  if (!vendor) throw vendorNotFound();
  return vendor;
}
/** 8.3.2: the contract (when given) is this vendor's and ACTIVE. */
async function checkContract(
  societyId: number,
  contractId: number | null | undefined,
  vendorId: number,
  t?: Transaction,
) {
  if (!contractId) return;
  const c = await VendorContract.findOne({ where: { id: contractId, societyId }, transaction: t });
  if (!c) throw contractNotFound();
  if (n(c.vendorId) !== vendorId || c.status !== 'ACTIVE')
    throw unprocessable(
      ERR.contractNotActive,
      'The contract is not active for this vendor',
      'vendorContractId',
    );
}
/** BR-21-35: an expense leaf (code `5…`) or a fixed-asset leaf of module 13's chart. Checked before the transaction (module 13 may seed books). */
async function checkLedger(societyId: number, code: string | null | undefined): Promise<void> {
  if (!code) return;
  const allowed = code.startsWith('5') || (FIXED_ASSET_LEDGERS as readonly string[]).includes(code);
  if (!allowed || !(await ledgerAccounts.exists(societyId, code)))
    throw unprocessable(
      ERR.invalidLedgerAccount,
      'Choose an expense or fixed-asset ledger head',
      'ledgerAccountCode',
    );
}
async function checkLocation(
  societyId: number,
  nodeId: number | null | undefined,
  t?: Transaction,
): Promise<void> {
  if (!nodeId) return;
  const node = await LocationNode.findOne({
    where: { id: nodeId, societyId, status: 'ACTIVE' },
    attributes: ['id'],
    transaction: t,
  });
  if (!node) throw locationNotFound();
}
async function checkAssets(societyId: number, lines: v.PoLineInput[], t?: Transaction): Promise<void> {
  const ids = [...new Set(lines.map(l => l.assetId).filter((x): x is number => !!x))];
  if (!ids.length) return;
  const found = await Asset.count({ where: { societyId, id: ids }, transaction: t });
  if (found !== ids.length) throw assetNotFound();
}
/** BR-21-22: UNREGISTERED / COMPOSITION vendors → every line at 0 %. */
function checkGst(vendor: Vendor, lines: { gstRatePct: string }[]): void {
  if (gstAllowedFor(vendor)) return;
  if (lines.some(l => Number(l.gstRatePct) !== 0))
    throw unprocessable(ERR.gstNotAllowed, 'This vendor cannot charge GST: set every line to 0 %', 'lines');
}
function checkDelivery(ctx: Ctx, date: string | null | undefined): void {
  if (date && date < todayOf(ctx))
    throw new ValidationError([{ field: 'expectedDeliveryDate', message: 'Must be today or later' }]);
}
/** BR-21-24: selection required with quotes, within range, and the selected quote's vendor (when given) is the PO vendor. */
function checkQuotations(quotes: PoQuotation[], selectedNo: number | null, vendorId: number): void {
  if (quotes.length && !selectedNo)
    throw new ValidationError([{ field: 'selectedQuotationNo', message: 'Select one of the quotations' }]);
  if (selectedNo && selectedNo > quotes.length)
    throw new ValidationError([{ field: 'selectedQuotationNo', message: 'No such quotation' }]);
  const sel = selectedNo ? quotes[selectedNo - 1] : undefined;
  if (sel?.vendorId && n(sel.vendorId) !== vendorId)
    throw unprocessable(
      ERR.quotationVendorMismatch,
      'The selected quotation is from another vendor',
      'selectedQuotationNo',
    );
}
const quoteFileIds = (q: PoQuotation[]) => [
  ...new Set(
    q
      .map(x => x.fileId)
      .filter((x): x is number => !!x)
      .map(Number),
  ),
];

/** Replace the PO lines (BR-21-23: every edit replaces all lines). */
async function writeLines(
  ctx: Ctx,
  po: PurchaseOrder,
  lines: ReturnType<typeof computePo>['lines'],
  t: Transaction,
): Promise<void> {
  const societyId = societyIdOf(ctx);
  const userId = userIdOf(ctx);
  await PurchaseOrderLine.destroy({ where: { societyId, purchaseOrderId: po.id }, transaction: t });
  await PurchaseOrderLine.bulkCreate(
    lines.map(l => ({
      societyId,
      purchaseOrderId: n(po.id),
      lineNo: l.lineNo,
      itemType: l.itemType,
      description: l.description,
      hsnSac: l.hsnSac,
      uom: l.uom,
      quantityMilli: l.quantityMilli,
      ratePaise: l.ratePaise,
      gstRatePct: l.gstRatePct,
      taxableValuePaise: l.taxableValuePaise,
      cgstPaise: l.cgstPaise,
      sgstPaise: l.sgstPaise,
      igstPaise: l.igstPaise,
      lineTotalPaise: l.lineTotalPaise,
      receivedQtyMilli: 0,
      assetId: l.assetId,
      createdBy: userId,
      updatedBy: userId,
    })),
    { transaction: t },
  );
}
/** Quotation copies: link new `VENDOR_DOCUMENT` files to the PO, drop links no longer used (after commit). */
async function syncQuoteFiles(
  ctx: Ctx,
  poId: number,
  before: PoQuotation[],
  after: PoQuotation[],
  t: Transaction,
) {
  const files = vendorsPorts().files;
  const want = quoteFileIds(after);
  const had = quoteFileIds(before);
  const add = want.filter(id => !had.includes(id));
  if (add.length) await files.link(ctx, add, PO_FILES, poId, FILE_PURPOSE.vendorDocument, t, 'quotations');
  const drop = had.filter(id => !want.includes(id));
  if (drop.length) t.afterCommit(() => files.unlink(PO_FILES, poId, drop));
}

// ------------------------------------------------------------------ 8.3.1 list and detail
const SORT: Record<string, string> = {
  createdAt: 'po.createdAt',
  orderDate: 'po.orderDate',
  totalPaise: 'po.totalPaise',
  poNumber: 'po.poNumber',
};
const AWAITING_BILL =
  "(po.status IN ('ISSUED','PARTIALLY_RECEIVED','RECEIVED') AND po.receivedValuePaise > po.billedTaxablePaise)";
export async function listPurchaseOrders(ctx: Ctx, q: v.PoListQuery): Promise<Paged<unknown>> {
  const societyId = societyIdOf(ctx);
  const where: string[] = ['po.societyId = :societyId'];
  const r: Record<string, unknown> = { societyId };
  if (q.status?.length) {
    where.push('po.status IN (:status)');
    r.status = q.status;
  }
  if (q.vendorId) {
    where.push('po.vendorId = :vendorId');
    r.vendorId = q.vendorId;
  }
  // `from` / `to` on orderDate, else the society-local (IST) creation date
  const day = "COALESCE(po.orderDate, DATE(CONVERT_TZ(po.createdAt, '+00:00', '+05:30')))";
  if (q.from) {
    where.push(`${day} >= :from`);
    r.from = q.from;
  }
  if (q.to) {
    where.push(`${day} <= :to`);
    r.to = q.to;
  }
  if (q.q) {
    where.push('(po.poNumber LIKE :q OR po.title LIKE :q)');
    r.q = `%${q.q.replace(/[%_\\]/g, m => `\\${m}`)}%`;
  }
  if (q.awaitingBill !== undefined) where.push(q.awaitingBill ? AWAITING_BILL : `NOT ${AWAITING_BILL}`);
  const sql = where.join(' AND ');
  const counted = await selectRows<{ total: number }>(
    `SELECT COUNT(*) AS total FROM purchase_orders po WHERE ${sql}`,
    r,
  );
  const total = n(counted[0]?.total);
  const dir = q.sortOrder === 'asc' ? 'ASC' : 'DESC';
  const col = SORT[q.sortBy ?? 'createdAt'];
  const idRows = await selectRows<{ id: number }>(
    `SELECT po.id FROM purchase_orders po WHERE ${sql} ORDER BY ${col} ${dir}, po.id ${dir} LIMIT :limit OFFSET :offset`,
    { ...r, limit: q.limit, offset: (q.page - 1) * q.limit },
  );
  const ids = idRows.map(x => n(x.id));
  const rows = ids.length ? await PurchaseOrder.findAll({ where: { id: ids, societyId } }) : [];
  const vendorIds = [...new Set(rows.map(p => n(p.vendorId)))];
  const vendors = vendorIds.length
    ? await Vendor.findAll({ where: { societyId, id: vendorIds }, paranoid: false })
    : [];
  const vById = new Map(vendors.map(x => [n(x.id), x]));
  const byId = new Map(rows.map(p => [n(p.id), p]));
  const data = ids
    .map(id => byId.get(id))
    .filter((p): p is PurchaseOrder => !!p)
    .map(p => poListItem(p, vById.get(n(p.vendorId)) ?? null));
  return {
    data,
    pagination: { page: q.page, limit: q.limit, total, totalPages: Math.ceil(total / q.limit) },
  };
}

export async function purchaseOrderDetail(ctx: Ctx, id: number): Promise<unknown> {
  const societyId = societyIdOf(ctx);
  return poDetail(societyId, await findPo(societyId, id));
}

// ------------------------------------------------------------------ 8.3.2 create and patch
export async function createPurchaseOrder(ctx: Ctx, input: v.PoCreateInput): Promise<unknown> {
  const societyId = societyIdOf(ctx);
  const userId = userIdOf(ctx);
  checkDelivery(ctx, input.expectedDeliveryDate);
  await checkLedger(societyId, input.ledgerAccountCode);
  const quotes = (input.quotations ?? []).map(toQuotation);
  const selected = quotes.length ? (input.selectedQuotationNo ?? null) : null;
  checkQuotations(quotes, selected, input.vendorId);
  return vendorsTx(async t => {
    const vendor = await loadVendor(societyId, input.vendorId, t);
    assertVendorActive(vendor);
    await checkContract(societyId, input.vendorContractId, n(vendor.id), t);
    await checkLocation(societyId, input.deliveryLocationNodeId, t);
    await checkAssets(societyId, input.lines, t);
    checkGst(vendor, input.lines);
    const interState = interStateOf(vendor.stateCode, await societyGstState(societyId, t));
    const { lines, totals } = computePo(input.lines, interState);
    const po = await PurchaseOrder.create(
      {
        societyId,
        vendorId: n(vendor.id),
        vendorContractId: input.vendorContractId ?? null,
        title: input.title,
        description: input.description ?? null,
        orderType: input.orderType,
        isInterState: interState,
        expectedDeliveryDate: input.expectedDeliveryDate ?? null,
        deliveryLocationNodeId: input.deliveryLocationNodeId ?? null,
        ledgerAccountCode: input.ledgerAccountCode ?? null,
        terms: input.terms ?? null,
        ...totals,
        quotations: quotes.length ? quotes : null,
        selectedQuotationNo: selected,
        quotationJustification: input.quotationJustification ?? null,
        status: 'DRAFT',
        createdBy: userId,
        updatedBy: userId,
      },
      { transaction: t },
    );
    await writeLines(ctx, po, lines, t);
    await syncQuoteFiles(ctx, n(po.id), [], quotes, t);
    await auditPo(ctx, t, AUDIT.poCreated, po, null);
    touchReports(t, societyId);
    return withWarnings(await poDetail(societyId, po, t), []);
  });
}

const storedLineInputs = async (societyId: number, id: number, t: Transaction): Promise<v.PoLineInput[]> =>
  (await poLines(societyId, id, t)).map(l => ({
    itemType: l.itemType,
    description: l.description,
    hsnSac: l.hsnSac ?? null,
    uom: l.uom,
    quantityMilli: n(l.quantityMilli),
    ratePaise: n(l.ratePaise),
    gstRatePct: Number(l.gstRatePct).toFixed(4) as v.PoLineInput['gstRatePct'],
    assetId: l.assetId ? n(l.assetId) : null,
  }));

export async function patchPurchaseOrder(ctx: Ctx, id: number, input: v.PoPatchInput): Promise<unknown> {
  const societyId = societyIdOf(ctx);
  const userId = userIdOf(ctx);
  if (input.expectedDeliveryDate !== undefined) checkDelivery(ctx, input.expectedDeliveryDate);
  if (input.ledgerAccountCode !== undefined) await checkLedger(societyId, input.ledgerAccountCode);
  return vendorsTx(async t => {
    const po = await lockPo(ctx, id, t, input.version);
    if (!(PO_EDITABLE as readonly PoStatus[]).includes(po.status))
      throw invalidState('Only a draft, rejected or returned purchase order can be edited');
    const before = snapshot(po);
    const vendorId = input.vendorId ?? n(po.vendorId);
    const vendor = await loadVendor(societyId, vendorId, t);
    assertVendorActive(vendor);
    const contractId = input.vendorContractId !== undefined ? input.vendorContractId : po.vendorContractId;
    await checkContract(societyId, contractId, vendorId, t);
    if (input.deliveryLocationNodeId !== undefined)
      await checkLocation(societyId, input.deliveryLocationNodeId, t);
    const lineInputs = input.lines ?? (await storedLineInputs(societyId, id, t));
    if (input.lines) await checkAssets(societyId, input.lines, t);
    checkGst(vendor, lineInputs);
    const oldQuotes = (po.quotations ?? []) as PoQuotation[];
    const quotes = input.quotations ? input.quotations.map(toQuotation) : oldQuotes;
    let selected =
      input.selectedQuotationNo !== undefined ? input.selectedQuotationNo : (po.selectedQuotationNo ?? null);
    if (!quotes.length) selected = null;
    checkQuotations(quotes, selected, vendorId);
    const interState = interStateOf(vendor.stateCode, await societyGstState(societyId, t));
    const { lines, totals } = computePo(lineInputs, interState);
    const has = (k: keyof v.PoPatchInput) => input[k] !== undefined;
    await po.update(
      {
        vendorId,
        vendorContractId: contractId ?? null,
        ...(has('title') ? { title: input.title! } : {}),
        ...(has('description') ? { description: input.description ?? null } : {}),
        ...(has('orderType') ? { orderType: input.orderType! } : {}),
        ...(has('expectedDeliveryDate') ? { expectedDeliveryDate: input.expectedDeliveryDate ?? null } : {}),
        ...(has('deliveryLocationNodeId')
          ? { deliveryLocationNodeId: input.deliveryLocationNodeId ?? null }
          : {}),
        ...(has('ledgerAccountCode') ? { ledgerAccountCode: input.ledgerAccountCode ?? null } : {}),
        ...(has('terms') ? { terms: input.terms ?? null } : {}),
        ...(has('quotationJustification')
          ? { quotationJustification: input.quotationJustification ?? null }
          : {}),
        isInterState: interState,
        ...totals,
        quotations: quotes.length ? quotes : null,
        selectedQuotationNo: selected,
        // BR-21-23: editing a REJECTED PO moves it back to DRAFT
        status: po.status === 'REJECTED' ? 'DRAFT' : po.status,
        version: bump(po),
        updatedBy: userId,
      },
      { transaction: t },
    );
    await writeLines(ctx, po, lines, t);
    await syncQuoteFiles(ctx, id, oldQuotes, quotes, t);
    await auditPo(ctx, t, AUDIT.poUpdated, po, before);
    if (before?.status !== po.status) poChanged(t, societyId, { id, status: po.status });
    else touchReports(t, societyId);
    return withWarnings(await poDetail(societyId, po, t), []);
  });
}

// ------------------------------------------------------------------ 8.3.3 delete
export async function deletePurchaseOrder(ctx: Ctx, id: number, version: number): Promise<void> {
  const societyId = societyIdOf(ctx);
  await vendorsTx(async t => {
    const po = await lockPo(ctx, id, t, version);
    if (!['DRAFT', 'REJECTED'].includes(po.status) || po.poNumber)
      throw invalidState('Only a draft or rejected purchase order without a number can be deleted');
    const before = snapshot(po);
    const hadFiles = quoteFileIds((po.quotations ?? []) as PoQuotation[]).length > 0;
    await PurchaseOrderLine.destroy({ where: { societyId, purchaseOrderId: id }, transaction: t });
    await po.destroy({ transaction: t });
    await auditPo(ctx, t, AUDIT.poDeleted, po, before);
    touchReports(t, societyId);
    if (hadFiles) t.afterCommit(() => vendorsPorts().files.unlink(PO_FILES, id));
  });
}

// ------------------------------------------------------------------ 8.3.4 submit
export async function submitPurchaseOrder(ctx: Ctx, id: number, version: number): Promise<unknown> {
  const societyId = societyIdOf(ctx);
  const settings = await vendorsSettings(societyId);
  return vendorsTx(async t => {
    const po = await lockPo(ctx, id, t, version);
    if (po.status !== 'DRAFT' && po.status !== 'CHANGES_REQUESTED')
      throw invalidState('Only a draft or returned purchase order can be submitted');
    const from = po.status;
    const vendor = await loadVendor(societyId, n(po.vendorId), t);
    assertVendorActive(vendor);
    const warnings: Warning[] = await kycExpiryCheck(ctx, vendor);
    await checkContract(societyId, po.vendorContractId, n(vendor.id), t);
    const lines = await poLines(societyId, id, t);
    checkGst(vendor, lines);
    // BR-21-24
    const qf = quotationFacts((po.quotations ?? []) as PoQuotation[], po.selectedQuotationNo);
    const justified = !!po.quotationJustification?.trim();
    if (
      n(po.totalPaise) >= settings.quotationsRequiredAbovePaise &&
      settings.minQuotations > 0 &&
      qf.count < settings.minQuotations &&
      !justified
    )
      throw unprocessable(
        ERR.quotationsRequired,
        `At least ${settings.minQuotations} quotations are needed for this amount, or a justification`,
        'quotations',
      );
    if (qf.count > 0 && !qf.selectedIsLowest && !justified)
      throw unprocessable(
        ERR.quotationJustificationRequired,
        'Explain why a quotation other than the lowest was selected',
        'quotationJustification',
      );
    assertTransition('purchaseOrder', from, 'PENDING_APPROVAL');
    await po.update(
      { status: 'PENDING_APPROVAL', decisionReason: null, version: bump(po), updatedBy: userIdOf(ctx) },
      { transaction: t },
    );
    await auditPo(ctx, t, AUDIT.poSubmitted, po, { status: from });
    const payload = {
      vendorId: n(vendor.id),
      lineCount: lines.length,
      quotationCount: qf.count,
      isLowestSelected: qf.selectedIsLowest,
    };
    const title = `${vendorName(vendor)} · ${po.title}`.slice(0, 200);
    if (from === 'CHANGES_REQUESTED' && po.approvalRequestId)
      await approvals.resubmit(
        ctx,
        n(po.approvalRequestId),
        { title, amountPaise: n(po.totalPaise), payload },
        t,
      );
    else {
      const req = await approvals.request(
        ctx,
        {
          type: APPROVAL_TYPE.purchaseOrder,
          entityType: ENTITY.purchaseOrder,
          entityId: id,
          title,
          amountPaise: n(po.totalPaise),
          payload,
        },
        t,
      );
      await PurchaseOrder.update(
        { approvalRequestId: n(req.id) },
        { where: { id, societyId }, transaction: t },
      );
    }
    // module 14 may have approved in this transaction (an auto-approval runs `onApproved` here)
    await po.reload({ transaction: t });
    poChanged(t, societyId, { id, status: po.status });
    return {
      id,
      status: po.status,
      poNumber: po.poNumber ?? null,
      approvalRequestId: po.approvalRequestId ? n(po.approvalRequestId) : null,
      version: n(po.version),
      warnings,
    };
  });
}

// ------------------------------------------------------------------ 8.3.5 withdraw, issue, cancel, close
export async function withdrawPurchaseOrder(ctx: Ctx, id: number, input: v.PoReasonInput): Promise<unknown> {
  const societyId = societyIdOf(ctx);
  return vendorsTx(async t => {
    const po = await lockPo(ctx, id, t, input.version);
    if (po.status !== 'PENDING_APPROVAL' && po.status !== 'CHANGES_REQUESTED')
      throw invalidState('Only a purchase order waiting for approval can be withdrawn');
    const before = snapshot(po);
    const open = await approvals.lockOpenForEntity(societyId, APPROVAL_TYPE.purchaseOrder, id, t);
    if (open) await approvals.cancel(ctx, n(open.id), input.reason, t);
    await po.update({ status: 'DRAFT', version: bump(po), updatedBy: userIdOf(ctx) }, { transaction: t });
    await auditPo(ctx, t, AUDIT.poWithdrawn, po, before, input.reason);
    poChanged(t, societyId, { id, status: po.status });
    return { id, status: po.status, version: n(po.version) };
  });
}

export async function issuePurchaseOrder(ctx: Ctx, id: number, version: number): Promise<unknown> {
  const societyId = societyIdOf(ctx);
  return vendorsTx(async t => {
    const po = await lockPo(ctx, id, t, version);
    if (po.status !== 'APPROVED') throw invalidState('Only an approved purchase order can be issued');
    const before = snapshot(po);
    const userId = userIdOf(ctx);
    await po.update(
      { status: 'ISSUED', issuedAt: now(), issuedBy: userId, version: bump(po), updatedBy: userId },
      { transaction: t },
    );
    await auditPo(ctx, t, AUDIT.poIssued, po, before);
    enqueueAfterCommit(
      t,
      VENDORS_QUEUE,
      JOBS.renderPoPdf,
      { societyId, purchaseOrderId: id, requestId: ctx.requestId },
      { jobId: jobIdPoPdf(id) },
    );
    const vendor = await Vendor.findOne({
      where: { id: po.vendorId, societyId },
      paranoid: false,
      transaction: t,
    });
    if (vendor?.portalUserId && vendor.portalStatus === 'ENABLED')
      notifyAfterCommit(
        t,
        NOTIFY.poIssued,
        [{ userId: n(vendor.portalUserId) }],
        { purchaseOrderId: id, poNumber: po.poNumber, title: po.title, totalPaise: n(po.totalPaise) },
        ctx,
      );
    poChanged(t, societyId, { id, status: po.status });
    return {
      id,
      status: po.status,
      poNumber: po.poNumber,
      version: n(po.version),
      warnings: [] as Warning[],
    };
  });
}

/** Bills that block a cancel (BR-21-30): any not CANCELLED or REJECTED. */
const LIVE_BILLS = { [Op.notIn]: ['CANCELLED', 'REJECTED'] };
export async function cancelPurchaseOrder(ctx: Ctx, id: number, input: v.PoReasonInput): Promise<unknown> {
  const societyId = societyIdOf(ctx);
  return vendorsTx(async t => {
    const po = await lockPo(ctx, id, t, input.version);
    if (po.status !== 'APPROVED' && po.status !== 'ISSUED')
      throw invalidState('Only an approved or issued purchase order can be cancelled');
    const bills = await VendorBill.count({
      where: { societyId, purchaseOrderId: id, status: LIVE_BILLS },
      transaction: t,
    });
    if (n(po.receivedValuePaise) > 0 || bills > 0)
      throw new ConflictError(
        ERR.poHasActivity,
        'This purchase order has receipts or bills and cannot be cancelled',
      );
    const before = snapshot(po);
    await po.update(
      {
        status: 'CANCELLED',
        cancelledAt: now(),
        cancelReason: input.reason,
        version: bump(po),
        updatedBy: userIdOf(ctx),
      },
      { transaction: t },
    );
    await auditPo(ctx, t, AUDIT.poCancelled, po, before, input.reason);
    poChanged(t, societyId, { id, status: po.status });
    return { id, status: po.status, version: n(po.version) };
  });
}

/** Close (BR-21-31) inside `t`; shared by the route and `autoClosePurchaseOrder`. */
async function closeIn(ctx: Ctx, po: PurchaseOrder, reason: string, t: Transaction): Promise<void> {
  const before = snapshot(po);
  await po.update(
    { status: 'CLOSED', closedAt: now(), closeReason: reason, version: bump(po), updatedBy: userIdOf(ctx) },
    { transaction: t },
  );
  await auditPo(ctx, t, AUDIT.poClosed, po, before, reason);
  poChanged(t, societyIdOf(ctx), { id: n(po.id), status: po.status });
}
export async function closePurchaseOrder(ctx: Ctx, id: number, input: v.PoReasonInput): Promise<unknown> {
  const societyId = societyIdOf(ctx);
  return vendorsTx(async t => {
    const po = await lockPo(ctx, id, t, input.version);
    if (po.status !== 'PARTIALLY_RECEIVED' && po.status !== 'RECEIVED')
      throw invalidState('Only a partly or fully received purchase order can be closed');
    const pending = await VendorBill.count({
      where: { societyId, purchaseOrderId: id, status: ['DRAFT', 'PENDING_APPROVAL', 'CHANGES_REQUESTED'] },
      transaction: t,
    });
    if (pending > 0)
      throw new ConflictError(ERR.poHasActivity, 'Bills of this purchase order are still being processed');
    await closeIn(ctx, po, input.reason, t);
    return { id, status: po.status, version: n(po.version) };
  });
}
/**
 * For part 21.3 `vendorBills.recordPayment` (BR-21-31), inside its transaction `t` after the bill is PAID and the PO's `billedTaxablePaise`
 * is current: closes a RECEIVED PO whose billed taxable ≥ received value and whose live bills are all PAID. Returns true when it closed.
 */
export async function autoClosePurchaseOrder(
  ctx: Ctx,
  purchaseOrderId: number,
  t: Transaction,
): Promise<boolean> {
  const societyId = societyIdOf(ctx);
  if (!(await poAutoClosable(societyId, purchaseOrderId, t))) return false;
  const po = await PurchaseOrder.findOne({
    where: { id: purchaseOrderId, societyId },
    transaction: t,
    lock: t.LOCK.UPDATE,
  });
  if (!po) return false;
  await closeIn(ctx, po, 'Closed automatically: fully billed and paid', t);
  return true;
}

// ------------------------------------------------------------------ 8.3.6 receipts
export async function recordReceipt(ctx: Ctx, id: number, input: v.PoReceiptInput): Promise<unknown> {
  const societyId = societyIdOf(ctx);
  if (input.receivedOn > todayOf(ctx))
    throw new ValidationError([{ field: 'receivedOn', message: 'Cannot be in the future' }]);
  return vendorsTx(async t => {
    const po = await lockPo(ctx, id, t, input.version);
    if (!['ISSUED', 'PARTIALLY_RECEIVED', 'RECEIVED'].includes(po.status))
      throw invalidState('Receipts can be recorded only on an issued purchase order');
    if (po.orderDate && input.receivedOn < po.orderDate)
      throw new ValidationError([{ field: 'receivedOn', message: 'Cannot be before the order date' }]);
    const lines = await poLines(societyId, id, t);
    const byId = new Map(lines.map(l => [n(l.id), l]));
    let increased = false;
    let decreased = false;
    for (const [i, x] of input.lines.entries()) {
      const l = byId.get(x.lineId);
      if (!l)
        throw new ValidationError([
          { field: `lines.${i}.lineId`, message: 'Not a line of this purchase order' },
        ]);
      if (x.receivedQtyMilli > n(l.quantityMilli))
        throw unprocessable(
          ERR.receiptExceedsOrder,
          'Received quantity is more than ordered',
          `lines.${i}.receivedQtyMilli`,
        );
      if (x.receivedQtyMilli > n(l.receivedQtyMilli)) increased = true;
      if (x.receivedQtyMilli < n(l.receivedQtyMilli)) decreased = true;
    }
    if (decreased && !input.reason)
      throw new ValidationError([
        { field: 'reason', message: 'Give a reason for reducing a received quantity' },
      ]);
    const qty = new Map(lines.map(l => [n(l.id), n(l.receivedQtyMilli)]));
    for (const x of input.lines) qty.set(x.lineId, x.receivedQtyMilli);
    const qtyOf = (l: PurchaseOrderLine) => qty.get(n(l.id)) ?? 0;
    const receivedValue = lines.reduce((a, l) => a + receivedValueOf(qtyOf(l), n(l.ratePaise)), 0);
    if (decreased && receivedValue < n(po.billedTaxablePaise))
      throw unprocessable(
        ERR.receiptBelowBilled,
        'Received value cannot go below what is already billed',
        'lines',
      );
    const fileIds = input.fileIds ?? [];
    if (increased && po.orderType !== 'GOODS' && !fileIds.length)
      throw unprocessable(
        ERR.completionEvidenceRequired,
        'Attach at least one photo of the completed work',
        'fileIds',
      );
    if (fileIds.length)
      await vendorsPorts().files.link(
        ctx,
        fileIds,
        PO_RECEIPT_FILES,
        id,
        FILE_PURPOSE.workPhoto,
        t,
        'fileIds',
      );
    const userId = userIdOf(ctx);
    const beforeLines = lines.map(l => ({ lineId: n(l.id), receivedQtyMilli: n(l.receivedQtyMilli) }));
    for (const x of input.lines) {
      const l = byId.get(x.lineId)!;
      if (n(l.receivedQtyMilli) !== x.receivedQtyMilli)
        await l.update({ receivedQtyMilli: x.receivedQtyMilli, updatedBy: userId }, { transaction: t });
    }
    const full = lines.every(l => qtyOf(l) >= n(l.quantityMilli));
    const some = lines.some(l => qtyOf(l) > 0);
    const status: PoStatus = full ? 'RECEIVED' : some ? 'PARTIALLY_RECEIVED' : 'ISSUED';
    const before = snapshot(po);
    await po.update(
      {
        status,
        receivedValuePaise: receivedValue,
        lastReceivedOn: input.receivedOn,
        version: bump(po),
        updatedBy: userId,
      },
      { transaction: t },
    );
    const afterLines = lines.map(l => ({ lineId: n(l.id), receivedQtyMilli: qtyOf(l) }));
    await auditVendors(ctx, t, {
      action: AUDIT.poReceived,
      entityType: ENTITY.purchaseOrder,
      entityId: id,
      entityLabel: po.poNumber ?? po.title,
      before: { ...before, lines: beforeLines },
      after: {
        ...snapshot(po),
        lines: afterLines,
        receivedOn: input.receivedOn,
        fileIds,
        note: input.note ?? null,
      },
      reason: input.reason ?? null,
    });
    if (before?.status !== status) poChanged(t, societyId, { id, status });
    else touchReports(t, societyId);
    return { id, status, receivedValuePaise: receivedValue, lines: afterLines, version: n(po.version) };
  });
}

// ------------------------------------------------------------------ 8.3.7 PDF
export async function purchaseOrderPdfUrl(ctx: Ctx, id: number): Promise<{ url: string; expiresAt: Date }> {
  const po = await findPo(societyIdOf(ctx), id);
  const notReady = () =>
    new ConflictError(ERR.pdfNotReady, 'The PDF is being prepared. Try again in a few seconds.');
  if (!po.pdfFileId) throw notReady();
  const u = await vendorsPorts().files.downloadUrl(n(po.pdfFileId), URL_TTL_MINUTES, 'attachment');
  if (!u) throw notReady();
  return u;
}

// ------------------------------------------------------------------ 8.11 vendor portal (module 28)
/** The vendor whose portal user is the caller (ACTIVE or SUSPENDED) with `procurement.vendor_portal` on, else null. */
async function portalVendorOf(ctx: Ctx): Promise<Vendor | null> {
  const societyId = societyIdOf(ctx);
  const userId = userIdOf(ctx);
  if (!userId) return null;
  const vendor = await Vendor.findOne({
    where: { societyId, portalUserId: userId, portalStatus: 'ENABLED', status: ['ACTIVE', 'SUSPENDED'] },
  });
  if (!vendor) return null;
  return (await entitlements.isFeatureOn(societyId, ENT.vendorPortal as never)) ? vendor : null;
}
/** What a vendor sees: issued POs (a cancelled PO only when it had been issued). */
const VENDOR_VISIBLE: PoStatus[] = ['ISSUED', 'PARTIALLY_RECEIVED', 'RECEIVED', 'CLOSED', 'CANCELLED'];
const vendorWhere = (societyId: number, vendorId: number, extra: Record<string, unknown> = {}) =>
  ({
    societyId,
    vendorId,
    status: VENDOR_VISIBLE,
    issuedAt: { [Op.ne]: null },
    ...extra,
  }) as unknown as WhereOptions<PurchaseOrder>;
/** `purchaseOrders.listForVendor` (8.11): ISSUED and later, own vendor only. */
export async function listPurchaseOrdersForVendor(
  ctx: Ctx,
  f: { page: number; limit: number },
): Promise<
  Paged<{
    id: number;
    poNumber: string;
    title: string;
    status: PoStatus;
    totalPaise: number;
    orderDate: string;
  }>
> {
  const vendor = await portalVendorOf(ctx);
  const page = Math.max(1, Math.trunc(f.page) || 1);
  const limit = Math.min(100, Math.max(1, Math.trunc(f.limit) || 20));
  if (!vendor) return { data: [], pagination: { page, limit, total: 0, totalPages: 0 } };
  const { rows, count } = await PurchaseOrder.findAndCountAll({
    where: vendorWhere(societyIdOf(ctx), n(vendor.id)),
    order: [
      ['issuedAt', 'DESC'],
      ['id', 'DESC'],
    ],
    limit,
    offset: (page - 1) * limit,
  });
  return {
    data: rows.map(p => ({
      id: n(p.id),
      poNumber: p.poNumber ?? '',
      title: p.title,
      status: p.status,
      totalPaise: n(p.totalPaise),
      orderDate: p.orderDate ?? '',
    })),
    pagination: { page, limit, total: count, totalPages: Math.ceil(count / limit) },
  };
}
const qtyText = (milli: number) => (milli / 1000).toFixed(3).replace(/\.?0+$/, '');
/** `purchaseOrders.getForVendor` (8.11): own vendor, ISSUED and later; never bank details or other vendors' data. */
export async function getPurchaseOrderForVendor(ctx: Ctx, id: number) {
  const societyId = societyIdOf(ctx);
  const vendor = await portalVendorOf(ctx);
  const po = vendor
    ? await PurchaseOrder.findOne({ where: vendorWhere(societyId, n(vendor.id), { id }) })
    : null;
  if (!po) throw purchaseOrderNotFound();
  const lines = await poLines(societyId, id);
  return {
    id: n(po.id),
    poNumber: po.poNumber ?? '',
    title: po.title,
    status: po.status,
    orderDate: po.orderDate ?? '',
    lines: lines.map(l => ({
      description: l.description,
      quantity: qtyText(n(l.quantityMilli)),
      unit: l.uom,
      ratePaise: n(l.ratePaise),
      gstPercent: String(l.gstRatePct),
      amountPaise: n(l.lineTotalPaise),
    })),
    subtotalPaise: n(po.subtotalPaise),
    gstPaise: n(po.cgstPaise) + n(po.sgstPaise) + n(po.igstPaise),
    totalPaise: n(po.totalPaise),
    terms: po.terms ?? null,
  };
}
