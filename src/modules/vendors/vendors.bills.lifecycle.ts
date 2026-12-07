import type { Transaction } from 'sequelize';
import { now } from '../../lib/clock';
import { PurchaseOrder, Society, Vendor, VendorBill } from '../../models';
import type { Ctx } from '../../types/context';
import { nextNumber } from '../../utils/numberSequences';
import { UnprocessableError } from '../../utils/errors';
import { accounts, journal } from '../accounts/accounts.public';
import type { ApprovalCtx, ApprovalRequestView } from '../approvals/approvals.types';
import { entitlements } from '../subscriptions/subscriptions.public';
import {
  AUDIT,
  ENT,
  ENTITY,
  ERR,
  NOTIFY,
  SERIES,
  type BillStatus,
  type NotPayableReason,
} from './vendors.constants';
import { afterBillWrite, backToDraft } from './vendors.bills.service';
import { refreshPoBilled } from './vendors.bills.rules';
import { billJournalLines } from './vendors.money';
import { autoClosePurchaseOrder } from './vendors.po.service';
import {
  auditVendors,
  billNotFound,
  invalidState,
  notifyAfterCommit,
  snapshot,
  societyIdOf,
  todayOf,
  vendorsSettings,
} from './vendors.shared';
import type { BillPaymentResult } from './vendors.types';

/**
 * Part 21.3: module 14 transitions of a `VENDOR_BILL` (BR-21-41, 6.5) and the module 13 payment hand-off (BR-21-42, BR-21-43). Every function runs
 * in the caller's transaction (the approver's, or module 13's posting). Lock order: PO → bill (module 14 already holds the request row).
 */
const n = (x: unknown): number => Number(x ?? 0);
const nn = (x: unknown): number | null => (x === null || x === undefined ? null : Number(x));

async function lockForTransition(
  societyId: number,
  billId: number,
  t: Transaction,
): Promise<{ bill: VendorBill; po: PurchaseOrder | null }> {
  const peek = await VendorBill.findOne({
    where: { id: billId, societyId },
    attributes: ['purchaseOrderId'],
    transaction: t,
  });
  if (!peek) throw billNotFound();
  const po = peek.purchaseOrderId
    ? await PurchaseOrder.findOne({
        where: { id: peek.purchaseOrderId, societyId },
        transaction: t,
        lock: t.LOCK.UPDATE,
      })
    : null;
  const bill = await VendorBill.findOne({
    where: { id: billId, societyId },
    transaction: t,
    lock: t.LOCK.UPDATE,
  });
  if (!bill) throw billNotFound();
  return { bill, po };
}

// ------------------------------------------------------------------ module 14 handlers (BR-21-41)
/** Posts the bill: number, journal (Dr expense / GST input, Cr 2110 / 2140), APPROVED, PO billed amount. Idempotent on APPROVED. */
export async function approveBill(
  ctx: ApprovalCtx,
  billId: number,
  _req: ApprovalRequestView,
  t: Transaction,
): Promise<void> {
  const societyId = societyIdOf(ctx);
  const { bill } = await lockForTransition(societyId, billId, t);
  if (['APPROVED', 'PARTIALLY_PAID', 'PAID'].includes(bill.status)) return;
  if (bill.status !== 'PENDING_APPROVAL') throw invalidState('This bill is not waiting for approval');
  const before = snapshot(bill);
  const today = todayOf(ctx);
  // BR-21-41 / edge case: a period locked after submit posts today
  const postedOn = (await accounts.isDateLocked(societyId, bill.billDate, t)) ? today : bill.billDate;
  const billNo = await nextNumber(societyId, SERIES.bill as never, { date: postedOn, transaction: t });
  const vendor = await Vendor.findByPk(bill.vendorId, { paranoid: false, transaction: t });
  const st = await vendorsSettings(societyId);
  const gst = n(bill.cgstPaise) + n(bill.sgstPaise) + n(bill.igstPaise);
  const claimedGstPaise =
    st.gstInputClaimable && bill.itcEligible && vendor?.gstRegistrationType === 'REGULAR' ? gst : 0;
  const lines = billJournalLines({
    ledgerAccountCode: bill.ledgerAccountCode,
    totalPaise: n(bill.totalPaise),
    claimedGstPaise,
    netPayablePaise: n(bill.netPayablePaise),
    tdsPaise: n(bill.tdsPaise),
  }).map(l => ({ ledgerAccountCode: l.accountCode, debitPaise: l.debitPaise, creditPaise: l.creditPaise }));
  const vName = vendor ? (vendor.tradeName ?? vendor.legalName) : '';
  const posted = await journal.post(
    ctx,
    {
      date: postedOn,
      voucherType: 'JOURNAL',
      refType: ENTITY.bill,
      refId: bill.id,
      narration: `Bill ${bill.vendorInvoiceNo} · ${vName}`.slice(0, 500),
      lines,
      label: `Vendor bill ${billNo}`,
    },
    t,
  );
  await bill.update(
    {
      status: 'APPROVED',
      billNo,
      postedOn,
      claimedGstPaise,
      journalEntryId: posted.id,
      approvedAt: now(),
      decisionReason: null,
      version: bill.version + 1,
    },
    { transaction: t },
  );
  await refreshPoBilled(societyId, nn(bill.purchaseOrderId), t);
  await auditVendors(ctx, t, {
    action: AUDIT.billApproved,
    entityType: ENTITY.bill,
    entityId: bill.id,
    entityLabel: billNo,
    before,
    after: snapshot(bill),
  });
  afterBillWrite(t, societyId, bill);
}

async function decided(
  ctx: ApprovalCtx,
  billId: number,
  to: BillStatus,
  action: string,
  t: Transaction,
): Promise<void> {
  const societyId = societyIdOf(ctx);
  const { bill } = await lockForTransition(societyId, billId, t);
  if (bill.status === to) return;
  if (bill.status !== 'PENDING_APPROVAL') throw invalidState('This bill is not waiting for approval');
  const before = snapshot(bill);
  const reason = ctx.approval?.reason ?? null;
  await bill.update(
    { status: to, decisionReason: reason ? reason.slice(0, 500) : null, version: bill.version + 1 },
    { transaction: t },
  );
  // REJECTED releases the PO billed amount; CHANGES_REQUESTED still counts (BILL_COUNTED)
  await refreshPoBilled(societyId, nn(bill.purchaseOrderId), t);
  await auditVendors(ctx, t, {
    action,
    entityType: ENTITY.bill,
    entityId: bill.id,
    entityLabel: bill.vendorInvoiceNo,
    before,
    after: snapshot(bill),
    reason,
  });
  afterBillWrite(t, societyId, bill);
}
export const rejectBill = (ctx: ApprovalCtx, billId: number, _req: ApprovalRequestView, t: Transaction) =>
  decided(ctx, billId, 'REJECTED', AUDIT.billRejected, t);
export const billChangesRequested = (
  ctx: ApprovalCtx,
  billId: number,
  _req: ApprovalRequestView,
  t: Transaction,
) => decided(ctx, billId, 'CHANGES_REQUESTED', AUDIT.billChangesRequested, t);
/** Module 14 cancel (requester cancelled in the inbox, or the withdraw route): PENDING_APPROVAL / CHANGES_REQUESTED → DRAFT. */
export async function billApprovalCancelled(
  ctx: ApprovalCtx,
  billId: number,
  _req: ApprovalRequestView,
  t: Transaction,
): Promise<void> {
  const { bill } = await lockForTransition(societyIdOf(ctx), billId, t);
  await backToDraft(ctx, bill, AUDIT.billWithdrawn, ctx.approval?.reason ?? null, t);
}

// ------------------------------------------------------------------ module 13 hand-off (BR-21-42, BR-21-43)
const notPayable = (reason: NotPayableReason, message: string) =>
  new UnprocessableError(ERR.billNotPayable, message, [{ field: 'vendorBillId', message, reason }]);
const result = (b: VendorBill): BillPaymentResult => ({
  status: b.status,
  paidPaise: n(b.paidPaise),
  outstandingPaise: n(b.netPayablePaise) - n(b.paidPaise),
});

/**
 * BR-21-42 with BR-21-7: money goes only to verified bank details. NONE (never verified) is refused like
 * PENDING_VERIFICATION, as the Bank tab tells the user (`422 VENDOR_BILL_NOT_PAYABLE`, reason `VENDOR_BANK_NOT_VERIFIED`).
 */
export function assertVendorBankPayable(vendor: Pick<Vendor, 'bankStatus'> | null): void {
  if (vendor?.bankStatus === 'VERIFIED') return;
  throw notPayable(
    'VENDOR_BANK_NOT_VERIFIED',
    vendor?.bankStatus === 'PENDING_VERIFICATION'
      ? "The vendor's new bank details are waiting for verification"
      : 'The vendor has no verified bank details',
  );
}

/** `vendorBills.recordPayment` (8.10): module 13 posts a `VENDOR_BILL` expense in `t`. */
export async function recordBillPayment(
  ctx: Ctx,
  vendorBillId: number,
  input: { expenseId: number; amountPaise: number },
  t: Transaction,
): Promise<BillPaymentResult> {
  const societyId = societyIdOf(ctx);
  const { bill, po } = await lockForTransition(societyId, vendorBillId, t);
  if (!(await entitlements.isFeatureOn(societyId, ENT.paymentHandoff as never)))
    throw notPayable('FEATURE_NOT_IN_PLAN', 'Vendor payment hand-off is not in this plan');
  if (!['APPROVED', 'PARTIALLY_PAID'].includes(bill.status))
    throw notPayable('BILL_NOT_APPROVED', 'This bill is not approved for payment');
  const vendor = await Vendor.findByPk(bill.vendorId, { paranoid: false, transaction: t });
  assertVendorBankPayable(vendor);
  const payments = [...(bill.payments ?? [])];
  if (payments.some(p => n(p.expenseId) === input.expenseId))
    throw notPayable('PAYMENT_ALREADY_RECORDED', 'This payment is already recorded on the bill');
  const outstanding = n(bill.netPayablePaise) - n(bill.paidPaise);
  if (input.amountPaise < 1 || input.amountPaise > outstanding)
    throw notPayable(
      'PAYMENT_EXCEEDS_OUTSTANDING',
      'The payment is more than the outstanding amount of the bill',
    );
  const before = snapshot(bill);
  payments.push({ expenseId: input.expenseId, amountPaise: input.amountPaise, at: now().toISOString() });
  const paidPaise = n(bill.paidPaise) + input.amountPaise;
  await bill.update(
    {
      paidPaise,
      payments,
      status: paidPaise >= n(bill.netPayablePaise) ? 'PAID' : 'PARTIALLY_PAID',
      version: bill.version + 1,
    },
    { transaction: t },
  );
  await auditVendors(ctx, t, {
    action: AUDIT.billPaymentRecorded,
    entityType: ENTITY.bill,
    entityId: bill.id,
    entityLabel: bill.billNo,
    before,
    after: { ...snapshot(bill), expenseId: input.expenseId, amountPaise: input.amountPaise },
  });
  // BR-21-31: the PO part closes a RECEIVED PO that is fully billed and paid (vendors.po.service.ts)
  if (po) await autoClosePurchaseOrder(ctx, po.id, t);
  if (vendor?.portalUserId && vendor.portalStatus === 'ENABLED') {
    const s = await Society.findByPk(societyId, { attributes: ['name'], transaction: t });
    notifyAfterCommit(
      t,
      NOTIFY.billPaymentRecorded,
      [{ userId: vendor.portalUserId }],
      { societyName: s?.name ?? '', vendorInvoiceNo: bill.vendorInvoiceNo, amountPaise: input.amountPaise },
      ctx,
    );
  }
  afterBillWrite(t, societyId, bill);
  return result(bill);
}

/** `vendorBills.reversePayment` (8.10): module 13 reversed the expense in `t`. A CLOSED PO stays CLOSED. */
export async function reverseBillPayment(
  ctx: Ctx,
  vendorBillId: number,
  expenseId: number,
  t: Transaction,
): Promise<BillPaymentResult> {
  const societyId = societyIdOf(ctx);
  const { bill } = await lockForTransition(societyId, vendorBillId, t);
  const payments = [...(bill.payments ?? [])];
  const i = payments.findIndex(p => n(p.expenseId) === expenseId);
  if (i < 0)
    throw new UnprocessableError(
      ERR.billPaymentNotFound,
      'No payment of this expense is recorded on the bill',
      [{ field: 'expenseId', message: 'Not on this bill' }],
    );
  const before = snapshot(bill);
  const [gone] = payments.splice(i, 1);
  const paidPaise = Math.max(0, n(bill.paidPaise) - n(gone!.amountPaise));
  await bill.update(
    {
      paidPaise,
      payments,
      status: paidPaise === 0 ? 'APPROVED' : 'PARTIALLY_PAID',
      version: bill.version + 1,
    },
    { transaction: t },
  );
  await auditVendors(ctx, t, {
    action: AUDIT.billPaymentReversed,
    entityType: ENTITY.bill,
    entityId: bill.id,
    entityLabel: bill.billNo,
    before,
    after: { ...snapshot(bill), expenseId, amountPaise: n(gone!.amountPaise) },
  });
  afterBillWrite(t, societyId, bill);
  return result(bill);
}
