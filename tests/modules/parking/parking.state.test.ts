import { describe, expect, it } from 'vitest';
import {
  allotmentMachine,
  drawMachine,
  guestCheckOutTarget,
  replacedStickerStatus,
  slotMachine,
  slotStatusPatch,
  statusAfterMatch,
  stickerMachine,
  vehicleMachine,
  violationMachine,
  waitlistMachine,
} from '../../../src/modules/parking/parking.state';

const invalid = (fn: () => unknown) => {
  try {
    fn();
  } catch (e) {
    return (
      (e as { status: number; code: string }).status === 409 &&
      (e as { code: string }).code === 'INVALID_STATE'
    );
  }
  return false;
};

describe('module 19 state machines (section 6)', () => {
  it('6.1 slot: out of service and back, archive from both, restore only from ARCHIVED', () => {
    expect(slotStatusPatch('ACTIVE', 'OUT_OF_SERVICE')).toBe('OUT_OF_SERVICE');
    expect(slotStatusPatch('OUT_OF_SERVICE', 'ACTIVE')).toBe('ACTIVE');
    expect(slotStatusPatch('ACTIVE', 'ACTIVE')).toBe('ACTIVE');
    expect(slotMachine.assert('OUT_OF_SERVICE', 'ARCHIVE')).toBe('ARCHIVED');
    expect(slotMachine.assert('ARCHIVED', 'RESTORE')).toBe('ACTIVE');
    expect(invalid(() => slotMachine.assert('ARCHIVED', 'ARCHIVE'))).toBe(true);
    expect(invalid(() => slotMachine.assert('ACTIVE', 'RESTORE'))).toBe(true);
    expect(invalid(() => slotStatusPatch('ARCHIVED', 'ACTIVE'))).toBe(true);
  });

  it('6.2 allotment: activation, end, cancel only SCHEDULED, finals never move; guest check-out repeat is a no-op', () => {
    expect(allotmentMachine.assert('SCHEDULED', 'ACTIVATE')).toBe('ACTIVE');
    expect(allotmentMachine.assert('ACTIVE', 'END')).toBe('ENDED');
    expect(allotmentMachine.assert('ACTIVE', 'SET_END')).toBe('ACTIVE');
    expect(allotmentMachine.assert('SCHEDULED', 'CANCEL')).toBe('CANCELLED');
    expect(invalid(() => allotmentMachine.assert('ACTIVE', 'CANCEL'))).toBe(true);
    for (const f of ['ENDED', 'CANCELLED'] as const) expect(allotmentMachine.actionsFrom(f)).toEqual([]);
    expect(guestCheckOutTarget('ACTIVE')).toBe('ENDED');
    expect(guestCheckOutTarget('ENDED')).toBeNull();
    expect(invalid(() => guestCheckOutTarget('SCHEDULED'))).toBe(true);
    expect(invalid(() => guestCheckOutTarget('CANCELLED'))).toBe(true);
  });

  it('6.3 vehicle: verify, block, deactivate from the three registered statuses; REJECTED and INACTIVE are final', () => {
    expect(vehicleMachine.assert('PENDING_VERIFICATION', 'APPROVE')).toBe('ACTIVE');
    expect(vehicleMachine.assert('PENDING_VERIFICATION', 'REJECT')).toBe('REJECTED');
    expect(vehicleMachine.assert('ACTIVE', 'BLOCK')).toBe('BLOCKED');
    expect(vehicleMachine.assert('BLOCKED', 'UNBLOCK')).toBe('ACTIVE');
    expect(vehicleMachine.assert('ACTIVE', 'REVERIFY')).toBe('PENDING_VERIFICATION');
    for (const s of ['PENDING_VERIFICATION', 'ACTIVE', 'BLOCKED'] as const)
      expect(vehicleMachine.assert(s, 'DEACTIVATE')).toBe('INACTIVE');
    expect(invalid(() => vehicleMachine.assert('ACTIVE', 'APPROVE'))).toBe(true); // T19-37 verify an ACTIVE vehicle
    expect(vehicleMachine.actionsFrom('REJECTED')).toEqual([]);
    expect(vehicleMachine.actionsFrom('INACTIVE')).toEqual([]);
  });

  it('6.4 sticker: only ISSUED moves; renew keeps ISSUED; a lost replacement becomes LOST', () => {
    expect(stickerMachine.assert('ISSUED', 'RENEW')).toBe('ISSUED');
    expect(stickerMachine.assert('ISSUED', 'EXPIRE')).toBe('EXPIRED');
    expect(replacedStickerStatus('LOST')).toBe('LOST');
    expect(replacedStickerStatus('DAMAGED')).toBe('REPLACED');
    for (const f of ['RETURNED', 'LOST', 'REVOKED', 'EXPIRED', 'REPLACED'] as const)
      expect(stickerMachine.actionsFrom(f)).toEqual([]);
    expect(invalid(() => stickerMachine.assert('RETURNED', 'RENEW'))).toBe(true); // T19-37
  });

  it('6.5 violation: identify, acknowledge, escalate once, resolve or dismiss from any non-final state, fine only RESOLVED', () => {
    expect(statusAfterMatch(true)).toBe('OWNER_NOTIFIED');
    expect(statusAfterMatch(false)).toBe('OPEN');
    expect(violationMachine.assert('ESCALATED', 'IDENTIFY')).toBe('OWNER_NOTIFIED');
    expect(violationMachine.assert('ESCALATED', 'ACKNOWLEDGE')).toBe('ACKNOWLEDGED');
    expect(invalid(() => violationMachine.assert('OPEN', 'ACKNOWLEDGE'))).toBe(true);
    expect(invalid(() => violationMachine.assert('ESCALATED', 'ESCALATE'))).toBe(true);
    for (const s of ['OPEN', 'OWNER_NOTIFIED', 'ACKNOWLEDGED', 'ESCALATED'] as const) {
      expect(violationMachine.assert(s, 'RESOLVE')).toBe('RESOLVED');
      expect(violationMachine.assert(s, 'DISMISS')).toBe('DISMISSED');
    }
    expect(violationMachine.assert('RESOLVED', 'FINE')).toBe('RESOLVED');
    expect(invalid(() => violationMachine.assert('DISMISSED', 'RESOLVE'))).toBe(true); // T19-37
    expect(violationMachine.actionsFrom('DISMISSED')).toEqual([]);
  });

  it('6.6 waitlist and draw: offer from WAITING, accept or decline from OFFERED, withdraw from both; a decided draw never changes', () => {
    expect(waitlistMachine.assert('WAITING', 'OFFER')).toBe('OFFERED');
    expect(waitlistMachine.assert('OFFERED', 'ACCEPT')).toBe('ALLOTTED');
    expect(waitlistMachine.assert('OFFERED', 'EXPIRE')).toBe('EXPIRED');
    expect(waitlistMachine.assert('WAITING', 'WITHDRAW')).toBe('WITHDRAWN');
    expect(invalid(() => waitlistMachine.assert('EXPIRED', 'ACCEPT'))).toBe(true); // T19-37
    for (const f of ['ALLOTTED', 'DECLINED', 'EXPIRED', 'WITHDRAWN'] as const)
      expect(waitlistMachine.actionsFrom(f)).toEqual([]);
    expect(drawMachine.assert('PENDING', 'CONFIRM')).toBe('CONFIRMED');
    expect(invalid(() => drawMachine.assert('CONFIRMED', 'REJECT'))).toBe(true);
    expect(invalid(() => drawMachine.assert('REJECTED', 'CONFIRM'))).toBe(true);
  });
});
