import { ConflictError } from '../../utils/errors';
import {
  ERR,
  type BookingDepositStatus,
  type BookingStatus,
  type DamageStatus,
  type HoldReason,
} from './amenities.constants';

/**
 * PURE state machines of section 6 (6.1 booking, 6.2 deposit mirror, 6.3 damage). Services never compare status strings themselves: they call
 * `assert` with the current status and the action and write the returned status. A transition outside the table is `409 INVALID_STATE`.
 * Time guards of each row (hold expiry, cut-off, check-in window, no-show time, ...) are pure helpers in `amenities.rules.ts`.
 */
export interface Transition<S extends string> {
  from: readonly S[];
  /** `'BY_RULE'`: the target is chosen by a rule (activation BR-18-25, approval outcome BR-18-30). */
  to: S | 'BY_RULE';
}
export type Table<A extends string, S extends string> = Record<A, Transition<S>>;

export function invalidState(entity: string, from: string, action: string): ConflictError {
  return new ConflictError(ERR.invalidState, `This ${entity} cannot be changed (${from} → ${action})`);
}

function machine<A extends string, S extends string>(entity: string, table: Table<A, S>) {
  return {
    table,
    actionsFrom: (from: S): A[] => (Object.keys(table) as A[]).filter(a => table[a].from.includes(from)),
    can: (from: S, action: A): boolean => table[action].from.includes(from),
    /** Returns the fixed target status (or `'BY_RULE'`) or throws `409 INVALID_STATE`. */
    assert(from: S, action: A): S | 'BY_RULE' {
      if (!table[action].from.includes(from)) throw invalidState(entity, from, action);
      return table[action].to;
    },
  };
}

// ------------------------------------------------------------------ 6.1 booking
export const BOOKING_MACHINE_ACTIONS = [
  'OFFER', // WAITLISTED → HELD(OFFER), promote-waitlist (BR-18-43)
  'EXPIRE_WAITLIST', // WAITLISTED → EXPIRED (rule fails, start passed)
  'ACCEPT_OFFER', // HELD(OFFER) → activation (BR-18-44)
  'EXPIRE_HOLD', // HELD → EXPIRED (sweep, module 12 onExpired) (BR-18-29)
  'APPROVE', // PENDING_APPROVAL → HELD(PAYMENT) / CONFIRMED (BR-18-30)
  'REJECT', // PENDING_APPROVAL → REJECTED
  'EXPIRE_APPROVAL', // PENDING_APPROVAL → EXPIRED (module 14 onExpired)
  'PAY', // HELD(PAYMENT) → CONFIRMED (syncPayment, BR-18-28)
  'CANCEL', // WAITLISTED, PENDING_APPROVAL, HELD, CONFIRMED → CANCELLED
  'CHECK_IN', // CONFIRMED → CHECKED_IN (BR-18-36)
  'NO_SHOW', // CONFIRMED → NO_SHOW (BR-18-37)
  'COMPLETE', // CONFIRMED (no check-in required) / CHECKED_IN → COMPLETED (BR-18-38)
  'CHECK_OUT', // CHECKED_IN → COMPLETED (staff)
] as const;
export type BookingMachineAction = (typeof BOOKING_MACHINE_ACTIONS)[number];

export const bookingMachine = machine<BookingMachineAction, BookingStatus>('booking', {
  OFFER: { from: ['WAITLISTED'], to: 'HELD' },
  EXPIRE_WAITLIST: { from: ['WAITLISTED'], to: 'EXPIRED' },
  ACCEPT_OFFER: { from: ['HELD'], to: 'BY_RULE' },
  EXPIRE_HOLD: { from: ['HELD'], to: 'EXPIRED' },
  APPROVE: { from: ['PENDING_APPROVAL'], to: 'BY_RULE' },
  REJECT: { from: ['PENDING_APPROVAL'], to: 'REJECTED' },
  EXPIRE_APPROVAL: { from: ['PENDING_APPROVAL'], to: 'EXPIRED' },
  PAY: { from: ['HELD'], to: 'CONFIRMED' },
  CANCEL: { from: ['WAITLISTED', 'PENDING_APPROVAL', 'HELD', 'CONFIRMED'], to: 'CANCELLED' },
  CHECK_IN: { from: ['CONFIRMED'], to: 'CHECKED_IN' },
  NO_SHOW: { from: ['CONFIRMED'], to: 'NO_SHOW' },
  COMPLETE: { from: ['CONFIRMED', 'CHECKED_IN'], to: 'COMPLETED' },
  CHECK_OUT: { from: ['CHECKED_IN'], to: 'COMPLETED' },
});

/** Actions that need a particular hold reason (6.1: `HELD (OFFER)`, `HELD (PAYMENT)`). */
const HOLD_REASON_OF: Partial<Record<BookingMachineAction, HoldReason>> = {
  ACCEPT_OFFER: 'OFFER',
  PAY: 'PAYMENT',
};
/**
 * 6.1 with the hold reason: `assertBooking('HELD', 'PAY', 'OFFER')` is `409 INVALID_STATE`. Returns the fixed target status or `'BY_RULE'`
 * (then call `activationTarget` / `approvalTarget` in `amenities.rules.ts`).
 */
export function assertBooking(
  from: BookingStatus,
  action: BookingMachineAction,
  holdReason: HoldReason | null = null,
): BookingStatus | 'BY_RULE' {
  const to = bookingMachine.assert(from, action);
  const need = HOLD_REASON_OF[action];
  if (need && holdReason !== need) throw invalidState('booking', `${from}(${holdReason ?? '-'})`, action);
  return to;
}

// ------------------------------------------------------------------ 6.2 deposit mirror
export const DEPOSIT_ACTIONS = ['REQUEST', 'PAID', 'CANCEL', 'SETTLE', 'REFUNDED'] as const;
export type DepositAction = (typeof DEPOSIT_ACTIONS)[number];
export const depositMachine = machine<DepositAction, BookingDepositStatus>('booking deposit', {
  REQUEST: { from: ['NONE'], to: 'AWAITING_PAYMENT' },
  PAID: { from: ['AWAITING_PAYMENT'], to: 'HELD' },
  CANCEL: { from: ['AWAITING_PAYMENT'], to: 'CANCELLED' },
  SETTLE: { from: ['HELD'], to: 'SETTLING' },
  /** REFUNDED or FORFEITED: `depositRefundOutcome`. */
  REFUNDED: { from: ['SETTLING', 'HELD'], to: 'BY_RULE' },
});
/**
 * BR-18-41 module 13 callbacks are idempotent: a repeated `onDepositPaid` on `HELD` (or later) and a repeated `onDepositRefunded` on
 * `REFUNDED`/`FORFEITED` change nothing (`null`). `REFUNDED` from `HELD` covers a refund raised by the damage decision before our mirror moved.
 */
export function depositAfterCallback(
  from: BookingDepositStatus,
  event: 'PAID' | 'REFUNDED',
  o: { refundedPaise?: number; depositPaise?: number } = {},
): BookingDepositStatus | null {
  if (event === 'PAID') {
    if (from === 'AWAITING_PAYMENT') return 'HELD';
    return null;
  }
  if (from === 'REFUNDED' || from === 'FORFEITED') return null;
  if (from !== 'SETTLING' && from !== 'HELD') return null;
  return (o.refundedPaise ?? 0) === 0 && (o.depositPaise ?? 0) > 0 ? 'FORFEITED' : 'REFUNDED';
}

// ------------------------------------------------------------------ 6.3 damage
export const DAMAGE_ACTIONS = ['RECORD', 'CHARGE', 'WAIVE'] as const;
export type DamageAction = (typeof DAMAGE_ACTIONS)[number];
export const damageMachine = machine<DamageAction, DamageStatus>('damage record', {
  RECORD: { from: ['NONE'], to: 'PROPOSED' },
  CHARGE: { from: ['PROPOSED'], to: 'CHARGED' },
  WAIVE: { from: ['PROPOSED'], to: 'WAIVED' },
});
/** Booking statuses on which damage can be recorded (BR-18-39). */
export const DAMAGE_BOOKING_STATUSES: readonly BookingStatus[] = ['CHECKED_IN', 'COMPLETED'];
