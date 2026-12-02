import type { Transaction } from 'sequelize';
import type { Booking } from '../../models';
import { now } from '../../lib/clock';
import { ConflictError } from '../../utils/errors';
import type { Ctx } from '../../types/context';
import { cancel as approvalCancel, lockOpenForEntity } from '../approvals/approvals.public';
import { ACTIVE_STATUSES, APPROVAL_TYPE, AUDIT, ENTITY, ERR, NOTIFY } from './amenities.constants';
import type { CancelInput, CancelResult } from './amenities.lifecycle';
import {
  afterBookingWrite,
  cancelMoney,
  confirmBooking,
  enqueuePromotionAfterCommit,
  factsOf,
  invoicesPaidNow,
  isFinal,
  lockUnitThenBooking,
  notifyBooking,
  saveBooking,
} from './amenities.lifecycle.core';
import { amenityPorts } from './amenities.ports';
import { cancelPlan } from './amenities.rules';
import { auditAmenities, snapshot, societyIdOf } from './amenities.shared';
import { DEFAULT_TIERS } from './amenities.constants';

/** Bodies of the lifecycle seam (`amenities.lifecycle.ts`), with the options the hooks need. */

/** The order that was just captured (module 12 `onPaid`): its invoices are paid inside the capture transaction. */
export interface PaidOrder {
  id: number;
  basePaise?: number | string;
  items?: { itemType: string; itemId: number | null }[] | null;
}
/** Whether the captured order covers every non-null invoice of the booking (they are paid in the caller's transaction). */
function orderCovers(order: PaidOrder | undefined, b: Booking): boolean {
  if (!order) return false;
  const want = [b.chargeInvoiceId, b.depositInvoiceId].filter((x): x is number => !!x).map(Number);
  if (!want.length) return false;
  const have = new Set(
    (order.items ?? []).filter(i => i.itemType === 'INVOICE' && i.itemId).map(i => Number(i.itemId)),
  );
  return want.every(id => have.has(id));
}

/** BR-18-28 (see `lifecycle.syncPayment`). `paidOrder` is set by the module 12 `onPaid` hook. */
export async function syncPaymentCore(
  ctx: Ctx,
  bookingId: number,
  t: Transaction,
  o: { paidOrder?: PaidOrder } = {},
): Promise<Booking> {
  const societyId = societyIdOf(ctx);
  const b = await lockUnitThenBooking(societyId, bookingId, t);
  if (b.status === 'HELD' && b.holdReason === 'PAYMENT') {
    const paid = orderCovers(o.paidOrder, b) || (await invoicesPaidNow(b));
    if (paid) await confirmBooking(ctx, b, t, { paid: true });
    return b;
  }
  if (o.paidOrder && isFinal(b.status)) {
    // BR-18-28: the invoices were credited, so module 11/12 keep the money as the flat's advance; we only record and tell the booker.
    await auditAmenities(ctx, t, {
      action: AUDIT.latePayment,
      entityType: ENTITY.booking,
      entityId: b.id,
      entityLabel: b.bookingNo,
      after: { status: b.status, paymentOrderId: o.paidOrder.id },
      reason: 'Payment received after the booking ended',
    });
    notifyBooking(t, NOTIFY.latePayment, b, await factsOf(b, t), {
      extra: { amountPaise: Number(o.paidOrder.basePaise ?? 0) || undefined },
    });
  }
  return b;
}

/** BR-18-32 … BR-18-35 (see `lifecycle.cancelBooking`). `approvalClosed` is set by module 14 `onCancelled` (the request is already closed). */
export async function cancelBookingCore(
  ctx: Ctx,
  bookingId: number,
  input: CancelInput,
  t: Transaction,
  o: { approvalClosed?: boolean } = {},
): Promise<CancelResult> {
  const societyId = societyIdOf(ctx);
  const b = await lockUnitThenBooking(societyId, bookingId, t, input.version);
  const snap = b.priceSnapshot ?? null;
  const plan = cancelPlan({
    status: b.status,
    source: input.source,
    refundMode: input.refundMode,
    tiers: snap?.cancellationTiers ?? DEFAULT_TIERS.map(x => ({ ...x })),
    cancelCutoffMinutes: Number(snap?.cancelCutoffMinutes ?? 0),
    startAt: b.startAt,
    endAt: b.endAt,
    now: now(),
  });
  const wasActive = ACTIVE_STATUSES.includes(b.status);
  const reason = input.reason ?? (input.source === 'RESIDENT' ? 'Cancelled by the resident' : 'Cancelled');
  if (b.status === 'PENDING_APPROVAL' && !o.approvalClosed) {
    const open = await lockOpenForEntity(societyId, APPROVAL_TYPE, b.id, t);
    if (open) await approvalCancel(ctx, Number(open.id), reason, t);
  }
  const before = snapshot(b);
  const money = await cancelMoney(ctx, b, plan.refundPct, reason, t);
  await saveBooking(
    ctx,
    b,
    {
      status: 'CANCELLED',
      cancelledAt: now(),
      cancelledByUserId:
        input.source === 'RESIDENT' || input.source === 'ADMIN' ? (ctx.user?.id ?? null) : null,
      cancelSource: input.source,
      cancelReason: reason.slice(0, 500),
      blackoutId: input.blackoutId ?? b.blackoutId ?? null,
      refundPct: plan.refundPct,
      creditedPaise: Number(b.creditedPaise) + money.creditedPaise,
      depositStatus: money.depositStatus,
      checkInToken: null,
      holdReason: null,
      holdExpiresAt: null,
    },
    t,
  );
  await auditAmenities(ctx, t, {
    action: AUDIT.bookingCancelled,
    entityType: ENTITY.booking,
    entityId: b.id,
    entityLabel: b.bookingNo,
    before,
    after: snapshot(b),
    reason,
  });
  notifyBooking(t, NOTIFY.bookingCancelled, b, await factsOf(b, t), {
    unit: true,
    // Section 10: WhatsApp only when the society cancelled (blackout or admin); the inbox item always goes (BR-16-21).
    channels: input.source === 'BLACKOUT' || input.source === 'ADMIN' ? undefined : ['PUSH'],
    extra: {
      source: input.source,
      reason: reason.slice(0, 500),
      creditedPaise: money.creditedPaise,
    },
  });
  afterBookingWrite(ctx, t, b, wasActive);
  if (wasActive) enqueuePromotionAfterCommit(t, b.societyId, b.amenityId);
  return {
    booking: b,
    refundPct: plan.refundPct,
    creditedPaise: Number(b.creditedPaise),
    depositNote: money.depositNote,
  };
}

/** BR-18-39 / BR-18-40 (see `lifecycle.settleDeposit`). Re-reads the row under its lock in `t`. */
export async function settleDepositCore(
  ctx: Ctx,
  booking: Booking,
  input: { deductionPaise: number; reason: string },
  t: Transaction,
): Promise<Booking> {
  await booking.reload({ transaction: t, lock: t.LOCK.UPDATE } as never);
  if (!booking.depositId || booking.depositStatus !== 'HELD' || booking.depositSettleRequestedAt)
    throw new ConflictError(ERR.depositNotHeld, 'The deposit is not held, or is already being settled');
  await amenityPorts().money.requestDepositRefund(
    ctx,
    Number(booking.depositId),
    { deductionPaise: input.deductionPaise, reason: input.reason.slice(0, 300) },
    t,
  );
  // an auto-approved refund may already have called `onDepositRefunded` in this transaction (REFUNDED / FORFEITED): keep that status
  await booking.reload({ transaction: t });
  await saveBooking(
    ctx,
    booking,
    {
      depositSettleRequestedAt: now(),
      depositStatus: booking.depositStatus === 'HELD' ? 'SETTLING' : booking.depositStatus,
    },
    t,
  );
  return booking;
}
