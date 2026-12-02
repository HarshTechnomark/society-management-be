import type { Transaction } from 'sequelize';
import { now } from '../../lib/clock';
import { logger } from '../../lib/logger';
import type { Ctx } from '../../types/context';
import type { ApprovalCtx } from '../approvals/approvals.public';
import { AUDIT, ENTITY, NOTIFY } from './amenities.constants';
import {
  afterBookingWrite,
  chargeFeeToUnit,
  confirmBooking,
  enqueuePromotionAfterCommit,
  expireBooking,
  factsOf,
  invoicesPaidNow,
  lockUnitThenBooking,
  notifyBooking,
  saveBooking,
} from './amenities.lifecycle.core';
import { cancelBookingCore, syncPaymentCore, type PaidOrder } from './amenities.lifecycle.ops';
import { amenityPorts } from './amenities.ports';
import { approvalTarget, approvedHoldUntil, holdSweepDecision, waitlistStale } from './amenities.rules';
import { amenitySettings, auditAmenities, snapshot, societyCtx, societyIdOf } from './amenities.shared';
import { AmenityRule, Booking } from '../../models';
import { depositAfterCallback } from './amenities.state';

/**
 * Bodies of the hooks other modules call back into (9.2), plugged into the exported names of `amenities.hooks.ts`. Each runs in the caller's
 * transaction, locks unit → booking (BR-18-24), re-checks the state under the lock (idempotent) and leaves notifications, realtime and jobs to
 * after commit.
 */

/** A context that carries the society (hooks of modules 12 and 13 may pass a context without one). */
async function withSociety(ctx: Ctx, societyId: number): Promise<Ctx> {
  if (ctx.society?.id === societyId) return ctx;
  const s = await societyCtx(societyId, ctx.requestId || 'amenities-hook');
  return { ...s, ...ctx, society: s.society };
}

// ------------------------------------------------------------------ module 14 BOOKING (BR-18-30)
export async function onBookingApproved(
  ctx: ApprovalCtx,
  req: { entityId: number; societyId: number },
  t: Transaction,
) {
  const b = await lockUnitThenBooking(req.societyId, req.entityId, t);
  if (b.status !== 'PENDING_APPROVAL') return;
  const s = await amenitySettings(b.societyId);
  const before = snapshot(b);
  const at = now();
  const decided = { decidedAt: at, decidedByUserId: ctx.approval?.actorUserId ?? ctx.user?.id ?? null };
  const target = approvalTarget(b.paymentMode, Number(b.feePaise), Number(b.depositPaise));
  if (target === 'HELD') {
    // the invoices and the order are created when the resident opens Pay (the payer must be the resident)
    await saveBooking(
      ctx,
      b,
      {
        ...decided,
        status: 'HELD',
        holdReason: 'PAYMENT',
        holdExpiresAt: approvedHoldUntil(at, s.approvedPaymentHoldHours, b.startAt),
      },
      t,
    );
  } else await saveBooking(ctx, b, decided, t);
  await auditAmenities(ctx, t, {
    action: AUDIT.bookingApproved,
    entityType: ENTITY.booking,
    entityId: b.id,
    entityLabel: b.bookingNo,
    before,
    after: snapshot(b),
    reason: ctx.approval?.reason ?? null,
  });
  const f = await factsOf(b, t);
  if (target === 'HELD') {
    notifyBooking(t, NOTIFY.payNow, b, f, {
      extra: {
        amountPaise: Number(b.feePaise) + Number(b.depositPaise),
        holdExpiresAt: b.holdExpiresAt?.toISOString(),
      },
    });
    afterBookingWrite(ctx, t, b, true);
    return;
  }
  if (b.paymentMode === 'CHARGE_TO_UNIT') await chargeFeeToUnit(ctx, b, s, t);
  await confirmBooking(ctx, b, t, { paid: false });
}

export async function onBookingRejected(
  ctx: ApprovalCtx,
  req: { entityId: number; societyId: number },
  t: Transaction,
) {
  const b = await lockUnitThenBooking(req.societyId, req.entityId, t);
  if (b.status !== 'PENDING_APPROVAL') return;
  const before = snapshot(b);
  const reason = ctx.approval?.reason ?? null;
  await saveBooking(
    ctx,
    b,
    {
      status: 'REJECTED',
      decidedAt: now(),
      decidedByUserId: ctx.approval?.actorUserId ?? ctx.user?.id ?? null,
      decisionNote: reason ? reason.slice(0, 500) : null,
    },
    t,
  );
  await auditAmenities(ctx, t, {
    action: AUDIT.bookingRejected,
    entityType: ENTITY.booking,
    entityId: b.id,
    entityLabel: b.bookingNo,
    before,
    after: snapshot(b),
    reason,
  });
  notifyBooking(t, NOTIFY.bookingRejected, b, await factsOf(b, t), {
    extra: { reason: reason ? reason.slice(0, 500) : undefined },
  });
  afterBookingWrite(ctx, t, b, true);
  enqueuePromotionAfterCommit(t, b.societyId, b.amenityId);
}

export async function onBookingApprovalExpired(
  ctx: ApprovalCtx,
  req: { entityId: number; societyId: number },
  t: Transaction,
) {
  const b = await lockUnitThenBooking(req.societyId, req.entityId, t);
  if (b.status !== 'PENDING_APPROVAL') return;
  await expireBooking(ctx, b, t, 'The approval request expired');
}

export async function onBookingApprovalCancelled(
  ctx: ApprovalCtx,
  req: { entityId: number; societyId: number },
  t: Transaction,
) {
  const b = await Booking.findOne({ where: { id: req.entityId, societyId: req.societyId }, transaction: t });
  if (!b || b.status !== 'PENDING_APPROVAL') return;
  await cancelBookingCore(
    ctx,
    b.id,
    { source: 'RESIDENT', reason: ctx.approval?.reason ?? 'Request withdrawn' },
    t,
    { approvalClosed: true },
  );
}

// ------------------------------------------------------------------ module 12 order hook `booking` (BR-18-28, BR-18-29)
export async function onBookingOrderPaid(
  ctx: Ctx,
  order: {
    id: number;
    societyId: number;
    refId: number | null;
    basePaise?: number | string;
    items?: unknown;
  },
  t: Transaction,
): Promise<void> {
  if (!order.refId) return;
  const sctx = await withSociety(ctx, Number(order.societyId));
  await syncPaymentCore(sctx, Number(order.refId), t, {
    paidOrder: {
      id: Number(order.id),
      basePaise: order.basePaise,
      items: (order.items ?? []) as PaidOrder['items'],
    },
  });
}

/**
 * BR-18-29 for one booking (the hold sweep, and module 12 `onExpired` with `orderExpired`): OFFER past its hold → EXPIRED; PAYMENT → paid →
 * CONFIRMED, a dead or missing order → EXPIRED, a live order → wait (warn after 60 minutes). WAITLISTED past `startAt − minNotice` → EXPIRED.
 * The caller's transaction; returns what happened.
 */
export async function sweepBooking(
  ctx: Ctx,
  bookingId: number,
  t: Transaction,
  o: { orderExpired?: number } = {},
): Promise<'EXPIRED' | 'CONFIRMED' | 'WAIT' | 'NONE'> {
  const societyId = societyIdOf(ctx);
  const b = await lockUnitThenBooking(societyId, bookingId, t);
  const at = now();
  if (b.status === 'WAITLISTED') {
    const r = await AmenityRule.findOne({ where: { amenityId: b.amenityId, societyId }, transaction: t });
    if (!waitlistStale(b.startAt, Number(r?.minNoticeMinutes ?? 0), at)) return 'NONE';
    await expireBooking(ctx, b, t, 'The slot start passed while on the waitlist');
    return 'EXPIRED';
  }
  if (b.status !== 'HELD' || !b.holdReason || !b.holdExpiresAt) return 'NONE';
  if (o.orderExpired !== undefined) {
    // module 12 expired our order: the booking cannot be paid through it any more
    if (b.holdReason !== 'PAYMENT' || Number(b.paymentOrderId) !== o.orderExpired) return 'NONE';
    if (await invoicesPaidNow(b)) {
      await confirmBooking(ctx, b, t, { paid: true });
      return 'CONFIRMED';
    }
    await expireBooking(ctx, b, t, 'The payment order expired');
    return 'EXPIRED';
  }
  const paid = b.holdReason === 'PAYMENT' ? await invoicesPaidNow(b) : false;
  let orderStatus: string | null = null;
  if (b.holdReason === 'PAYMENT' && !paid && b.paymentOrderId) {
    const order = await amenityPorts().money.getOrder(societyId, Number(b.paymentOrderId));
    orderStatus = order?.status ?? null;
  }
  const d = holdSweepDecision({
    holdReason: b.holdReason,
    holdExpiresAt: b.holdExpiresAt,
    paid,
    orderStatus,
    now: at,
  });
  if (d === 'CONFIRM') {
    await confirmBooking(ctx, b, t, { paid: true });
    return 'CONFIRMED';
  }
  if (d === 'EXPIRE') {
    await expireBooking(
      ctx,
      b,
      t,
      b.holdReason === 'OFFER'
        ? 'The waitlist offer was not accepted in time'
        : 'The payment was not completed in time',
    );
    return 'EXPIRED';
  }
  if (d === 'WAIT_WARN')
    logger.warn(
      { bookingId: b.id, orderId: b.paymentOrderId },
      'amenities hold waits on a live payment order',
    );
  return d === 'NONE' ? 'NONE' : 'WAIT';
}

export async function onBookingOrderExpired(
  ctx: Ctx,
  order: { id: number; societyId: number; refId: number | null },
  t: Transaction,
): Promise<void> {
  if (!order.refId) return;
  const sctx = await withSociety(ctx, Number(order.societyId));
  await sweepBooking(sctx, Number(order.refId), t, { orderExpired: Number(order.id) });
}

// ------------------------------------------------------------------ module 13 deposit owner `booking` (BR-18-41)
async function depositCallback(
  ctx: Ctx,
  input: { refId: number; depositId: number; refundedPaise?: number },
  event: 'PAID' | 'REFUNDED',
  t: Transaction,
): Promise<void> {
  const pre = await Booking.findOne({
    where: { id: input.refId },
    attributes: ['id', 'societyId'],
    transaction: t,
  });
  if (!pre) return;
  const sctx = await withSociety(ctx, Number(pre.societyId));
  const b = await lockUnitThenBooking(Number(pre.societyId), pre.id, t);
  if (Number(b.depositId) !== Number(input.depositId)) return;
  const next = depositAfterCallback(b.depositStatus, event, {
    refundedPaise: input.refundedPaise,
    depositPaise: Number(b.depositPaise),
  });
  if (!next) return;
  const before = snapshot(b);
  await saveBooking(
    sctx,
    b,
    {
      depositStatus: next,
      ...(event === 'REFUNDED' ? { depositRefundedPaise: Number(input.refundedPaise ?? 0) } : {}),
    },
    t,
  );
  await auditAmenities(sctx, t, {
    action: AUDIT.depositUpdated,
    entityType: ENTITY.booking,
    entityId: b.id,
    entityLabel: b.bookingNo,
    before: { depositStatus: before?.depositStatus, depositRefundedPaise: before?.depositRefundedPaise },
    after: { depositStatus: b.depositStatus, depositRefundedPaise: b.depositRefundedPaise },
  });
  afterBookingWrite(sctx, t, b, false);
}
export const onBookingDepositPaid = (
  ctx: Ctx,
  input: { refId: number; depositId: number },
  t: Transaction,
): Promise<void> => depositCallback(ctx, input, 'PAID', t);
export const onBookingDepositRefunded = (
  ctx: Ctx,
  input: { refId: number; depositId: number; refundedPaise: number },
  t: Transaction,
): Promise<void> => depositCallback(ctx, input, 'REFUNDED', t);
