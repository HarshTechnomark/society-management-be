import { describe, expect, it } from 'vitest';
import {
  ACTIVE_STATUSES,
  BOOKING_STATUSES,
  FINAL_STATUSES,
  type BookingStatus,
} from '../../../src/modules/amenities/amenities.constants';
import {
  assertBooking,
  bookingMachine,
  damageMachine,
  depositAfterCallback,
  depositMachine,
  BOOKING_MACHINE_ACTIONS,
} from '../../../src/modules/amenities/amenities.state';

const code = (fn: () => unknown): string | undefined => {
  try {
    fn();
  } catch (e) {
    return (e as { code?: string }).code;
  }
  return undefined;
};

describe('6.1 booking machine', () => {
  it('final statuses allow no action (409 INVALID_STATE)', () => {
    for (const s of FINAL_STATUSES) {
      expect(bookingMachine.actionsFrom(s)).toEqual([]);
      for (const a of BOOKING_MACHINE_ACTIONS)
        expect(code(() => bookingMachine.assert(s, a))).toBe('INVALID_STATE');
    }
  });

  it('follows the 6.1 table', () => {
    expect(bookingMachine.assert('WAITLISTED', 'OFFER')).toBe('HELD');
    expect(bookingMachine.assert('WAITLISTED', 'EXPIRE_WAITLIST')).toBe('EXPIRED');
    expect(bookingMachine.assert('PENDING_APPROVAL', 'APPROVE')).toBe('BY_RULE');
    expect(bookingMachine.assert('PENDING_APPROVAL', 'REJECT')).toBe('REJECTED');
    expect(bookingMachine.assert('PENDING_APPROVAL', 'EXPIRE_APPROVAL')).toBe('EXPIRED');
    expect(bookingMachine.assert('HELD', 'EXPIRE_HOLD')).toBe('EXPIRED');
    expect(bookingMachine.assert('CONFIRMED', 'CHECK_IN')).toBe('CHECKED_IN');
    expect(bookingMachine.assert('CONFIRMED', 'NO_SHOW')).toBe('NO_SHOW');
    expect(bookingMachine.assert('CONFIRMED', 'COMPLETE')).toBe('COMPLETED');
    expect(bookingMachine.assert('CHECKED_IN', 'COMPLETE')).toBe('COMPLETED');
    expect(bookingMachine.assert('CHECKED_IN', 'CHECK_OUT')).toBe('COMPLETED');
    for (const s of ['WAITLISTED', 'PENDING_APPROVAL', 'HELD', 'CONFIRMED'] as BookingStatus[])
      expect(bookingMachine.assert(s, 'CANCEL')).toBe('CANCELLED');
  });

  it('T18-31: check-in of a CANCELLED booking and cancel of a COMPLETED or CHECKED_IN one are 409 INVALID_STATE', () => {
    expect(code(() => bookingMachine.assert('CANCELLED', 'CHECK_IN'))).toBe('INVALID_STATE');
    expect(code(() => bookingMachine.assert('COMPLETED', 'CANCEL'))).toBe('INVALID_STATE');
    expect(code(() => bookingMachine.assert('CHECKED_IN', 'CANCEL'))).toBe('INVALID_STATE');
    expect(code(() => bookingMachine.assert('NO_SHOW', 'CHECK_IN'))).toBe('INVALID_STATE');
  });

  it('checks the hold reason of HELD (OFFER vs PAYMENT)', () => {
    expect(assertBooking('HELD', 'PAY', 'PAYMENT')).toBe('CONFIRMED');
    expect(code(() => assertBooking('HELD', 'PAY', 'OFFER'))).toBe('INVALID_STATE');
    expect(assertBooking('HELD', 'ACCEPT_OFFER', 'OFFER')).toBe('BY_RULE');
    expect(code(() => assertBooking('HELD', 'ACCEPT_OFFER', 'PAYMENT'))).toBe('INVALID_STATE');
    expect(assertBooking('HELD', 'CANCEL', 'OFFER')).toBe('CANCELLED');
  });

  it('active (slot-blocking) statuses are the 6.1 list and every status is known', () => {
    expect([...ACTIVE_STATUSES]).toEqual(['PENDING_APPROVAL', 'HELD', 'CONFIRMED', 'CHECKED_IN']);
    expect(BOOKING_STATUSES).toHaveLength(10);
    for (const s of BOOKING_STATUSES) expect(Array.isArray(bookingMachine.actionsFrom(s))).toBe(true);
  });
});

describe('6.2 deposit mirror and 6.3 damage', () => {
  it('deposit machine', () => {
    expect(depositMachine.assert('NONE', 'REQUEST')).toBe('AWAITING_PAYMENT');
    expect(depositMachine.assert('AWAITING_PAYMENT', 'PAID')).toBe('HELD');
    expect(depositMachine.assert('AWAITING_PAYMENT', 'CANCEL')).toBe('CANCELLED');
    expect(depositMachine.assert('HELD', 'SETTLE')).toBe('SETTLING');
    expect(code(() => depositMachine.assert('REFUNDED', 'SETTLE'))).toBe('INVALID_STATE');
    expect(code(() => depositMachine.assert('NONE', 'PAID'))).toBe('INVALID_STATE');
  });

  it('BR-18-41 callbacks are idempotent and pick REFUNDED or FORFEITED', () => {
    expect(depositAfterCallback('AWAITING_PAYMENT', 'PAID')).toBe('HELD');
    expect(depositAfterCallback('HELD', 'PAID')).toBeNull();
    expect(
      depositAfterCallback('SETTLING', 'REFUNDED', { refundedPaise: 380_000, depositPaise: 500_000 }),
    ).toBe('REFUNDED');
    expect(depositAfterCallback('SETTLING', 'REFUNDED', { refundedPaise: 0, depositPaise: 500_000 })).toBe(
      'FORFEITED',
    );
    expect(depositAfterCallback('HELD', 'REFUNDED', { refundedPaise: 500_000, depositPaise: 500_000 })).toBe(
      'REFUNDED',
    );
    expect(depositAfterCallback('REFUNDED', 'REFUNDED', { refundedPaise: 1 })).toBeNull();
    expect(depositAfterCallback('CANCELLED', 'REFUNDED', { refundedPaise: 1 })).toBeNull();
  });

  it('damage machine: recorded once, decided once', () => {
    expect(damageMachine.assert('NONE', 'RECORD')).toBe('PROPOSED');
    expect(damageMachine.assert('PROPOSED', 'CHARGE')).toBe('CHARGED');
    expect(damageMachine.assert('PROPOSED', 'WAIVE')).toBe('WAIVED');
    expect(code(() => damageMachine.assert('PROPOSED', 'RECORD'))).toBe('INVALID_STATE');
    expect(code(() => damageMachine.assert('CHARGED', 'WAIVE'))).toBe('INVALID_STATE');
  });
});
