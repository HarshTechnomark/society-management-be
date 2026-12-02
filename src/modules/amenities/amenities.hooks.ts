import { Op, type Transaction } from 'sequelize';
import { Booking } from '../../models';
import { formatRupees } from '../../lib/money';
import type { DepositOwnerHooks } from '../accounts/accounts.public';
import type { ApprovalDescription, TypeHandlers } from '../approvals/approvals.public';
import type { OrderHook } from '../payments/payments.settle';
import { ACTIVE_STATUSES, ERR } from './amenities.constants';
import {
  onBookingApprovalCancelled,
  onBookingApprovalExpired,
  onBookingApproved,
  onBookingDepositPaid,
  onBookingDepositRefunded,
  onBookingOrderExpired,
  onBookingOrderPaid,
  onBookingRejected,
} from './amenities.lifecycle.hooks';

/**
 * Registrations other modules call back into (8.22 "registrations at boot", 9.2 hooks). The foundation registers them so the wiring is fixed;
 * the hook BODIES that move a booking belong to part 18.2 (booking lifecycle), which replaces the stub bodies below and keeps the
 * exported names. `describe` and the unit guard are real.
 *
 * Rules for the bodies (9.2): run inside the caller's transaction `t`; lock the unit (`units.lockActive`) then the booking (BR-18-24);
 * be idempotent (re-check the state under the lock); never notify or emit directly (`notifyAfterCommit`, `emitAfterCommit`).
 */

// ------------------------------------------------------------------ module 14 approval type BOOKING (BR-18-25, BR-18-30)
/** Payload stored on the approval request by `approvals.request` (BR-18-25), read by `describe`. */
export interface BookingApprovalPayload {
  amenityName: string;
  unitLabel: string;
  ownerName?: string | null;
  localDate: string;
  slotLabel: string;
  purpose: string | null;
  feePaise: number;
}

/** 8.22 `describe(req)`: the facts of the prototype's approval card (Amenity, Unit with owner, Date and slot, Purpose, Charge). */
export function describeBooking(req: {
  entityId: number;
  payload: Record<string, unknown>;
}): ApprovalDescription {
  const p = req.payload as Partial<BookingApprovalPayload>;
  const unit = p.ownerName ? `${p.unitLabel ?? ''} (${p.ownerName})` : String(p.unitLabel ?? '');
  return {
    facts: [
      { label: 'Amenity', value: String(p.amenityName ?? ''), kind: 'text' },
      { label: 'Unit', value: unit, kind: 'unit' },
      { label: 'Date and slot', value: `${p.localDate ?? ''} · ${p.slotLabel ?? ''}`, kind: 'text' },
      { label: 'Purpose', value: String(p.purpose ?? '—'), kind: 'text' },
      { label: 'Charge', value: formatRupees(Number(p.feePaise ?? 0)), kind: 'money' },
    ],
    link: `/amenities/bookings/${req.entityId}`,
  };
}

/** BR-18-30 (part 18.2): onApproved → HELD/PAYMENT or CONFIRMED; onRejected → REJECTED; onExpired → EXPIRED; onCancelled → CANCELLED (RESIDENT). */
export const bookingApprovalHandlers: TypeHandlers = {
  onApproved: (ctx, req, t) => onBookingApproved(ctx, req, t),
  onRejected: (ctx, req, t) => onBookingRejected(ctx, req, t),
  onExpired: (ctx, req, t) => onBookingApprovalExpired(ctx, req, t),
  onCancelled: (ctx, req, t) => onBookingApprovalCancelled(ctx, req, t),
  describe: req => describeBooking(req),
};

// ------------------------------------------------------------------ module 12 order hook `booking` (BR-18-28, BR-18-29)
/** Part 18.2: onPaid → lock booking, `syncPayment` (HELD → CONFIRMED + token; final → late_payment, never throws); onExpired → hold sweep logic. */
export const bookingOrderHook: OrderHook = {
  onPaid: (ctx, order, _payment, t) => onBookingOrderPaid(ctx as never, order as never, t),
  onExpired: (ctx, order, t) => onBookingOrderExpired(ctx as never, order as never, t),
};

// ------------------------------------------------------------------ module 13 deposit owner `booking` (BR-18-41)
/** Part 18.2: onDepositPaid → `depositStatus HELD`; onDepositRefunded → REFUNDED / FORFEITED (`depositAfterCallback`); both idempotent. */
export const bookingDepositHooks: DepositOwnerHooks = {
  onDepositPaid: (ctx, input, t) => onBookingDepositPaid(ctx, input, t),
  onDepositRefunded: (ctx, input, t) => onBookingDepositRefunded(ctx, input, t),
};

// ------------------------------------------------------------------ module 08 unit guard (section 13)
/** A unit with active bookings (PENDING_APPROVAL, HELD, CONFIRMED, CHECKED_IN, or WAITLISTED) cannot be archived. */
export async function unitHasActiveBookings(
  societyId: number,
  unitId: number,
  t?: Transaction,
): Promise<string | null> {
  const n = await Booking.count({
    where: { societyId, unitId, status: { [Op.in]: [...ACTIVE_STATUSES, 'WAITLISTED'] } },
    transaction: t,
  });
  return n ? ERR.unitHasActiveBookings : null;
}
