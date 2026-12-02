import type { Transaction } from 'sequelize';
import type { Booking } from '../../models';
import type { Ctx } from '../../types/context';
import type { CancelSource, RefundMode } from './amenities.constants';
import { cancelBookingCore, settleDepositCore, syncPaymentCore } from './amenities.lifecycle.ops';

/**
 * The booking-lifecycle seam shared by the parts. Part 18.2 OWNS these bodies (replace each stub body, keep the signature, do not move the
 * functions); parts 18.1 and 18.3 CALL them, so the three parts compile and test in parallel worktrees (their tests stub what they need with
 * `vi.spyOn(lifecycle, 'x')` until 18.2 is merged). Every function runs in the caller's transaction `t`, takes the locks of BR-18-24 itself
 * (unit → booking; the caller must not hold the booking lock first), writes the 9.3 audit row in `t` and queues notifications, realtime,
 * `reportsCache.touch` and jobs after commit.
 */
export interface CancelInput {
  source: CancelSource;
  /** Resident: optional; admin: 5–500 (8.14); blackout: the blackout title; system: e.g. `BOOKER_LEFT_UNIT`. */
  reason: string | null;
  /** Admin only (BR-18-33): `FULL` (default) or `POLICY`. */
  refundMode?: RefundMode;
  /** The booking version from the request body (8.14); omitted by jobs. */
  version?: number;
  /** Blackout cancellations (`amenities:blackout-cancel`) store the blackout id. */
  blackoutId?: number;
}
export interface CancelResult {
  booking: Booking;
  refundPct: string;
  creditedPaise: number;
  depositNote: string | null;
}

export const lifecycle = {
  /**
   * BR-18-28: when every non-null invoice of a HELD/PAYMENT booking is paid, set CONFIRMED, `paidAt`, a fresh `checkInToken`, audit
   * `amenities.booking.confirmed`, notify `amenities.booking_confirmed`. A paid final booking only audits `late_payment` (never throws).
   * Called by the module 12 `onPaid` hook, the hold sweep and every read of a HELD/PAYMENT booking (8.10, 8.11). Returns the booking row.
   */
  async syncPayment(ctx: Ctx, bookingId: number, t: Transaction): Promise<Booking> {
    return syncPaymentCore(ctx, bookingId, t);
  },
  /**
   * BR-18-32 … BR-18-35 and 8.14: `cancelPlan` → withdraw an open approval (`approvals.cancel`) → money (`cancelMoneyPlan`: credit the fee
   * invoice by `refundPct`, cancel an unpaid deposit) → CANCELLED with the cancel columns, `checkInToken` cleared → audit
   * `amenities.booking.cancelled` → after commit: `amenities.booking_cancelled`, realtime, `promote-waitlist` job.
   */
  async cancelBooking(
    ctx: Ctx,
    bookingId: number,
    input: CancelInput,
    t: Transaction,
  ): Promise<CancelResult> {
    return cancelBookingCore(ctx, bookingId, input, t);
  },
  /**
   * BR-18-39 / BR-18-40: `deposits.requestRefund(ctx, depositId, { deductionPaise, reason }, t)` for a HELD deposit not yet settled, then
   * `depositSettleRequestedAt = now`, `depositStatus = 'SETTLING'`, version + 1 (no audit: the caller audits its own action). Used by the
   * settlement job (18.2), "release deposit now" and the damage decision (18.3). `409 BOOKING_DEPOSIT_NOT_HELD` otherwise.
   */
  async settleDeposit(
    ctx: Ctx,
    booking: Booking,
    input: { deductionPaise: number; reason: string },
    t: Transaction,
  ): Promise<Booking> {
    return settleDepositCore(ctx, booking, input, t);
  },
};
