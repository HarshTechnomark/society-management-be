import { describe, expect, it } from 'vitest';
import {
  assertSosAcknowledge,
  cardMachine,
  deliveryMachine,
  deviceMachine,
  entryMachine,
  exitDecision,
  incidentActionFor,
  incidentMachine,
  initialCardStatus,
  initialEntryStatus,
  keyMachine,
  nextDepositStatus,
  passMachine,
  roundMachine,
  shiftMachine,
  sosMachine,
} from '../../../src/modules/gate/gate.state';
import { ENTRY_STATUSES } from '../../../src/modules/gate/gate.constants';

/** Section 6: the PURE state machines (no database). */
const code = (fn: () => unknown): string | undefined => {
  try {
    fn();
    return undefined;
  } catch (e) {
    return (e as { code?: string }).code;
  }
};

describe('6.1 visitor entry', () => {
  it('walk-in starts WAITING or INSIDE', () => {
    expect(initialEntryStatus('REQUEST_APPROVAL')).toBe('WAITING');
    expect(initialEntryStatus('GUARD_DISCRETION')).toBe('INSIDE');
    expect(initialEntryStatus('PHONE_APPROVED')).toBe('INSIDE');
    expect(initialEntryStatus('PASS')).toBe('INSIDE');
  });
  it('allowed rows of the table', () => {
    expect(entryMachine.assert('WAITING', 'APPROVE')).toBe('APPROVED');
    expect(entryMachine.assert('WAITING', 'RESIDENT_DENY')).toBe('DENIED');
    expect(entryMachine.assert('TIMED_OUT', 'GUARD_DENY')).toBe('DENIED');
    expect(entryMachine.assert('WAITING', 'TIME_OUT')).toBe('TIMED_OUT');
    expect(entryMachine.assert('TIMED_OUT', 'RESEND')).toBe('WAITING');
    expect(entryMachine.assert('TIMED_OUT', 'PHONE_APPROVE')).toBe('INSIDE');
    expect(entryMachine.assert('APPROVED', 'CANCEL')).toBe('CANCELLED');
    expect(entryMachine.assert('APPROVED', 'NOT_ARRIVED')).toBe('CANCELLED');
    expect(entryMachine.assert('APPROVED', 'CHECK_IN')).toBe('INSIDE');
    expect(entryMachine.assert('INSIDE', 'EXIT')).toBe('EXITED');
    expect(entryMachine.assert('INSIDE', 'AUTO_EXIT')).toBe('AUTO_EXITED');
  });
  it('a resident cannot deny a TIMED_OUT entry; terminal statuses refuse everything (T17-28)', () => {
    expect(code(() => entryMachine.assert('TIMED_OUT', 'RESIDENT_DENY'))).toBe('INVALID_STATE');
    for (const s of ['DENIED', 'CANCELLED', 'EXITED', 'AUTO_EXITED'] as const)
      expect(entryMachine.actionsFrom(s)).toEqual([]);
    expect(code(() => entryMachine.assert('EXITED', 'CHECK_IN'))).toBe('INVALID_STATE');
  });
  it('every status appears in the table', () => {
    const used = new Set(Object.values(entryMachine.table).flatMap(r => [...r.from, r.to]));
    for (const s of ENTRY_STATUSES) expect(used.has(s)).toBe(true);
  });
  it('BR-17-23 exit is idempotent and keeps the earliest time', () => {
    const t0 = new Date('2026-11-01T10:00:00Z');
    expect(exitDecision('INSIDE', null, t0)).toEqual({ kind: 'apply' });
    expect(exitDecision('EXITED', t0, new Date('2026-11-01T11:00:00Z'))).toEqual({ kind: 'keep' });
    expect(exitDecision('AUTO_EXITED', t0, new Date('2026-11-01T09:00:00Z'))).toEqual({
      kind: 'replace',
      checkedOutAt: new Date('2026-11-01T09:00:00Z'),
    });
    expect(code(() => exitDecision('WAITING', null, t0))).toBe('INVALID_STATE');
  });
});

describe('6.2 to 6.4', () => {
  it('pass', () => {
    expect(passMachine.assert('ACTIVE', 'USE_UP')).toBe('USED');
    expect(passMachine.assert('ACTIVE', 'EXPIRE')).toBe('EXPIRED');
    expect(passMachine.assert('ACTIVE', 'REGENERATE')).toBe('ACTIVE');
    expect(code(() => passMachine.assert('USED', 'CANCEL'))).toBe('INVALID_STATE');
  });
  it('delivery', () => {
    expect(deliveryMachine.assert('AT_GATE', 'COLLECT')).toBe('COLLECTED');
    expect(deliveryMachine.assert('AT_GATE', 'RETURN')).toBe('RETURNED');
    expect(code(() => deliveryMachine.assert('COLLECTED', 'RETURN'))).toBe('INVALID_STATE');
  });
  it('device', () => {
    expect(deviceMachine.assert('PENDING_PAIRING', 'PAIR')).toBe('ACTIVE');
    expect(deviceMachine.assert('ACTIVE', 'PAIR')).toBe('ACTIVE');
    expect(deviceMachine.assert('ACTIVE', 'EDIT')).toBe('ACTIVE');
    expect(deviceMachine.assert('PENDING_PAIRING', 'REVOKE')).toBe('REVOKED');
    expect(code(() => deviceMachine.assert('REVOKED', 'PAIR'))).toBe('INVALID_STATE');
  });
});

describe('6.5 to 6.7', () => {
  it('shift', () => {
    expect(shiftMachine.assert('SCHEDULED', 'START')).toBe('ON_DUTY');
    expect(shiftMachine.assert('ON_DUTY', 'END')).toBe('ENDED');
    expect(shiftMachine.assert('SCHEDULED', 'MISS')).toBe('MISSED');
    expect(shiftMachine.assert('ENDED', 'ACK_HANDOVER')).toBe('ENDED');
    expect(code(() => shiftMachine.assert('MISSED', 'START'))).toBe('INVALID_STATE');
  });
  it('round: closed rounds answer ROUND_CLOSED', () => {
    expect(roundMachine.assert('SCHEDULED', 'SCAN')).toBe('IN_PROGRESS');
    expect(roundMachine.assert('IN_PROGRESS', 'COMPLETE')).toBe('COMPLETED');
    expect(code(() => roundMachine.assert('PARTIAL', 'SCAN'))).toBe('ROUND_CLOSED');
  });
  it('SOS (T17-26, T17-28)', () => {
    expect(assertSosAcknowledge('RAISED')).toBe('ACKNOWLEDGED');
    expect(code(() => assertSosAcknowledge('ACKNOWLEDGED'))).toBe('SOS_ALREADY_ACKNOWLEDGED');
    expect(code(() => assertSosAcknowledge('RESOLVED'))).toBe('INVALID_STATE');
    expect(sosMachine.assert('RAISED', 'FALSE_ALARM')).toBe('FALSE_ALARM');
    expect(code(() => sosMachine.assert('ACKNOWLEDGED', 'CANCEL'))).toBe('INVALID_STATE');
    expect(code(() => sosMachine.assert('RESOLVED', 'RESOLVE'))).toBe('INVALID_STATE');
  });
});

describe('6.8 and 6.9', () => {
  it('incident status mapping and reopen', () => {
    expect(incidentActionFor('CLOSED', 'UNDER_REVIEW')).toBe('REOPEN');
    expect(incidentActionFor('OPEN', 'UNDER_REVIEW')).toBe('REVIEW');
    expect(incidentMachine.assert('UNDER_REVIEW', 'TAKE_ACTION')).toBe('ACTION_TAKEN');
    expect(code(() => incidentMachine.assert('ACTION_TAKEN', 'REVIEW'))).toBe('INVALID_STATE');
  });
  it('cards and keys', () => {
    expect(initialCardStatus(50000)).toBe('PENDING_DEPOSIT');
    expect(initialCardStatus(0)).toBe('ISSUED');
    expect(cardMachine.assert('PENDING_DEPOSIT', 'DEPOSIT_PAID')).toBe('ISSUED');
    expect(cardMachine.assert('BLOCKED', 'RETURN')).toBe('RETURNED');
    expect(code(() => cardMachine.assert('ISSUED', 'CANCEL'))).toBe('INVALID_STATE');
    expect(keyMachine.assert('OUT', 'LOSE')).toBe('LOST');
    expect(code(() => keyMachine.assert('RETURNED', 'RETURN'))).toBe('INVALID_STATE');
  });
  it('deposit status', () => {
    expect(nextDepositStatus('NONE', 'REQUESTED')).toBe('AWAITING');
    expect(nextDepositStatus('AWAITING', 'PAID')).toBe('HELD');
    expect(nextDepositStatus('AWAITING', 'REFUND_REQUESTED')).toBe('NONE');
    expect(nextDepositStatus('HELD', 'REFUND_REQUESTED')).toBe('REFUND_REQUESTED');
    expect(nextDepositStatus('REFUND_REQUESTED', 'REFUNDED')).toBe('REFUNDED');
    expect(nextDepositStatus('REFUNDED', 'PAID')).toBeNull();
  });
});
