import type { Transaction } from 'sequelize';
import { formatRupees } from '../../lib/money';
import { Vendor, VendorBill } from '../../models';
import type {
  ApprovalCtx,
  ApprovalDescription,
  ApprovalRequestView,
  TypeHandlers,
} from '../approvals/approvals.types';
import * as po from './vendors.po.approval';
import {
  approveBill,
  billApprovalCancelled,
  billChangesRequested,
  rejectBill,
} from './vendors.bills.lifecycle';

/**
 * Module 14 handlers of `PURCHASE_ORDER` and `VENDOR_BILL` (8.12), registered by `registerVendors()`. The handler objects are fixed; each
 * transition calls a SEAM below whose body belongs to a part (21.2 for POs, 21.3 for bills) and throws `501 NOT_IMPLEMENTED` until then.
 * `describe` is real (read only) so the approval inbox can always render a request.
 */

// ------------------------------------------------------------------ seams (parts replace the bodies, keep the signatures)
/** 21.2, BR-21-26: number, APPROVED, audit; `t` is the approver's transaction. */
export async function onPoApproved(
  ctx: ApprovalCtx,
  _poId: number,
  req: ApprovalRequestView,
  t: Transaction,
): Promise<void> {
  await po.approvePo(ctx, req, t);
}
export async function onPoRejected(
  ctx: ApprovalCtx,
  _poId: number,
  req: ApprovalRequestView,
  t: Transaction,
): Promise<void> {
  await po.rejectPo(ctx, req, t);
}
export async function onPoChangesRequested(
  ctx: ApprovalCtx,
  _poId: number,
  req: ApprovalRequestView,
  t: Transaction,
): Promise<void> {
  await po.returnPo(ctx, req, t);
}
export async function onPoCancelled(
  ctx: ApprovalCtx,
  _poId: number,
  req: ApprovalRequestView,
  t: Transaction,
): Promise<void> {
  await po.cancelledPo(ctx, req, t);
}
/** 21.3, BR-21-41: number, journal, APPROVED, PO billed amount (bodies in `vendors.bills.lifecycle.ts`). */
export async function onBillApproved(
  ctx: ApprovalCtx,
  billId: number,
  req: ApprovalRequestView,
  t: Transaction,
): Promise<void> {
  return approveBill(ctx, billId, req, t);
}
export async function onBillRejected(
  ctx: ApprovalCtx,
  billId: number,
  req: ApprovalRequestView,
  t: Transaction,
): Promise<void> {
  return rejectBill(ctx, billId, req, t);
}
export async function onBillChangesRequested(
  ctx: ApprovalCtx,
  billId: number,
  req: ApprovalRequestView,
  t: Transaction,
): Promise<void> {
  return billChangesRequested(ctx, billId, req, t);
}
export async function onBillCancelled(
  ctx: ApprovalCtx,
  billId: number,
  req: ApprovalRequestView,
  t: Transaction,
): Promise<void> {
  return billApprovalCancelled(ctx, billId, req, t);
}

// ------------------------------------------------------------------ describe (real)
const vendorName = (v: Vendor | null) => (v ? (v.tradeName ?? v.legalName) : '—');
/** 21.2 (`vendors.po.approval.ts`): 8.12 facts including "below minimum" quotations. */
const describePo = (req: ApprovalRequestView): Promise<ApprovalDescription> => po.describePurchaseOrder(req);
async function describeBill(req: ApprovalRequestView): Promise<ApprovalDescription> {
  const b = await VendorBill.findOne({ where: { id: req.entityId, societyId: req.societyId } });
  if (!b) return { facts: [], link: null };
  const vendor = await Vendor.unscoped().findByPk(b.vendorId, {
    paranoid: false,
    attributes: ['legalName', 'tradeName'],
  });
  const variance = b.billableTaxablePaise == null ? 0 : b.taxableValuePaise - b.billableTaxablePaise;
  return {
    facts: [
      { label: 'Vendor', value: vendorName(vendor), kind: 'text' },
      { label: 'Invoice no', value: b.vendorInvoiceNo, kind: 'text' },
      { label: 'Bill date', value: b.billDate, kind: 'date' },
      { label: 'Total', value: String(b.totalPaise), kind: 'money' },
      { label: `TDS (${b.tdsSection})`, value: String(b.tdsPaise), kind: 'money' },
      { label: 'Net payable', value: String(b.netPayablePaise), kind: 'money' },
      {
        label: 'Match',
        value:
          b.matchStatus === 'VARIANCE'
            ? `Variance ${formatRupees(variance)}: ${b.varianceReason ?? ''}`.trim()
            : b.matchStatus === 'MATCHED'
              ? 'Matched'
              : 'No purchase order',
        kind: 'text',
      },
    ],
    link: `/vendors/bills/${b.id}`,
  };
}

export const purchaseOrderApprovalHandlers: TypeHandlers = {
  onApproved: (ctx, req, t) => onPoApproved(ctx, req.entityId, req, t),
  onRejected: (ctx, req, t) => onPoRejected(ctx, req.entityId, req, t),
  onChangesRequested: (ctx, req, t) => onPoChangesRequested(ctx, req.entityId, req, t),
  onCancelled: (ctx, req, t) => onPoCancelled(ctx, req.entityId, req, t),
  describe: req => describePo(req),
};
export const vendorBillApprovalHandlers: TypeHandlers = {
  onApproved: (ctx, req, t) => onBillApproved(ctx, req.entityId, req, t),
  onRejected: (ctx, req, t) => onBillRejected(ctx, req.entityId, req, t),
  onChangesRequested: (ctx, req, t) => onBillChangesRequested(ctx, req.entityId, req, t),
  onCancelled: (ctx, req, t) => onBillCancelled(ctx, req.entityId, req, t),
  describe: req => describeBill(req),
};
