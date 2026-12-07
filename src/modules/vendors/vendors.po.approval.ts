import type { Transaction } from 'sequelize';
import { PurchaseOrder, Vendor } from '../../models';
import type { PoQuotation } from '../../models/purchase-order.model';
import { now } from '../../lib/clock';
import { nextNumber } from '../../utils/numberSequences';
import type { ApprovalCtx, ApprovalDescription, ApprovalRequestView } from '../approvals/approvals.types';
import { AUDIT, SERIES, type PoStatus } from './vendors.constants';
import { n, poLines, quotationFacts, vendorName } from './vendors.po.core';
import { assertVendorActive } from './vendors.vendors.service';
import { auditPo, poChanged } from './vendors.po.service';
import { snapshot, todayOf, vendorsSettings } from './vendors.shared';

/**
 * Part 21.2: module 14 hooks of approval type `PURCHASE_ORDER` (8.12, BR-21-26), called by the `vendors.lifecycle.ts` seams. They run in the decider's transaction `t` (or in the submit
 * transaction when module 14 auto-approves). A hook on a PO that is no longer waiting is a no-op (idempotent).
 */
type View = ApprovalRequestView;

const WAITING: readonly PoStatus[] = ['PENDING_APPROVAL', 'CHANGES_REQUESTED', 'DRAFT'];
async function lockForHook(req: View, t: Transaction): Promise<PurchaseOrder | null> {
  const po = await PurchaseOrder.findOne({
    where: { id: req.entityId, societyId: req.societyId },
    transaction: t,
    lock: t.LOCK.UPDATE,
  });
  return po && WAITING.includes(po.status) ? po : null;
}
const actor = (ctx: ApprovalCtx) => ctx.approval.actorUserId ?? ctx.user?.id ?? null;

/** BR-21-26: re-check vendor ACTIVE, take the PO number (never released), order date today (society local), APPROVED. */
export async function approvePo(ctx: ApprovalCtx, req: View, t: Transaction): Promise<void> {
  const po = await lockForHook(req, t);
  if (!po) return;
  const vendor = await Vendor.findOne({
    where: { id: po.vendorId, societyId: req.societyId },
    transaction: t,
  });
  if (!vendor) throw new Error(`vendor ${po.vendorId} of PO ${po.id} missing`);
  assertVendorActive(vendor);
  const before = snapshot(po);
  const poNumber =
    po.poNumber ??
    (await nextNumber(req.societyId, SERIES.purchaseOrder as never, { date: now(), transaction: t }));
  await po.update(
    {
      poNumber,
      orderDate: todayOf(ctx),
      status: 'APPROVED',
      approvedAt: now(),
      approvalRequestId: req.id,
      decisionReason: null,
      version: n(po.version) + 1,
      updatedBy: actor(ctx),
    },
    { transaction: t },
  );
  await auditPo(ctx, t, AUDIT.poApproved, po, before);
  poChanged(t, req.societyId, { id: n(po.id), status: po.status });
}

async function moveTo(
  ctx: ApprovalCtx,
  req: View,
  t: Transaction,
  status: PoStatus,
  action: string,
  keepReason: boolean,
): Promise<void> {
  const po = await lockForHook(req, t);
  if (!po) return;
  const before = snapshot(po);
  const reason = ctx.approval.reason ?? null;
  await po.update(
    {
      status,
      approvalRequestId: req.id,
      decisionReason: keepReason ? (reason?.slice(0, 500) ?? null) : po.decisionReason,
      version: n(po.version) + 1,
      updatedBy: actor(ctx),
    },
    { transaction: t },
  );
  if (action) await auditPo(ctx, t, action, po, before, reason);
  poChanged(t, req.societyId, { id: n(po.id), status: po.status });
}
/** REJECTED with the decision reason (BR-21-26). */
export const rejectPo = (ctx: ApprovalCtx, req: View, t: Transaction) =>
  moveTo(ctx, req, t, 'REJECTED', AUDIT.poRejected, true);
/** CHANGES_REQUESTED with the decision reason (BR-21-26). */
export const returnPo = (ctx: ApprovalCtx, req: View, t: Transaction) =>
  moveTo(ctx, req, t, 'CHANGES_REQUESTED', AUDIT.poChangesRequested, true);
/** The requester cancelled in module 14 → DRAFT (BR-21-26; audit as a withdrawal). */
export const cancelledPo = (ctx: ApprovalCtx, req: View, t: Transaction) =>
  moveTo(ctx, req, t, 'DRAFT', AUDIT.poWithdrawn, false);

/** 8.12 facts: Vendor, PO total, Lines, Quotations, Delivery; link to the PO screen. */
export async function describePurchaseOrder(req: View): Promise<ApprovalDescription> {
  const po = await PurchaseOrder.findOne({ where: { id: req.entityId, societyId: req.societyId } });
  const link = `/vendors/purchase-orders/${req.entityId}`;
  if (!po) return { facts: [{ label: 'Purchase order', value: 'Deleted', kind: 'text' }], link };
  const vendor = await Vendor.findOne({
    where: { id: po.vendorId, societyId: req.societyId },
    paranoid: false,
  });
  const lineCount = (await poLines(req.societyId, n(po.id))).length;
  const qf = quotationFacts((po.quotations ?? []) as PoQuotation[], po.selectedQuotationNo);
  const just = po.quotationJustification?.trim();
  const settings = await vendorsSettings(req.societyId);
  const belowMinimum =
    n(po.totalPaise) >= settings.quotationsRequiredAbovePaise &&
    settings.minQuotations > 0 &&
    qf.count < settings.minQuotations;
  const parts = [String(qf.count)];
  if (belowMinimum) parts.push('below minimum');
  if (qf.count && qf.selectedIsLowest) parts.push('lowest selected');
  if (qf.count && !qf.selectedIsLowest) parts.push('not the lowest');
  const quotes = parts.join(', ') + (just && (belowMinimum || !qf.selectedIsLowest) ? `: ${just}` : '');
  const facts: ApprovalDescription['facts'] = [
    { label: 'Vendor', value: vendor ? vendorName(vendor) : '', kind: 'text' },
    { label: 'PO total', value: String(n(po.totalPaise)), kind: 'money' },
    { label: 'Lines', value: `${lineCount} ${lineCount === 1 ? 'line' : 'lines'}`, kind: 'text' },
    { label: 'Quotations', value: quotes, kind: 'text' },
  ];
  if (po.expectedDeliveryDate)
    facts.push({ label: 'Delivery', value: po.expectedDeliveryDate, kind: 'date' });
  return { facts, link };
}
