import { describe, expect, it } from 'vitest';
import {
  helpMachine,
  leaveMachine,
  linkMachine,
  reviewMachine,
  shiftMachine,
  staffMachine,
  verificationMachine,
  visitMachine,
  visitStateOf,
} from '../../../src/modules/staff/staff.state';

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

describe('module 20 state machines (section 6)', () => {
  it('6.1 staff: suspend, reactivate, blacklist, unblacklist, exit final', () => {
    expect(staffMachine.assert('ACTIVE', 'SUSPEND')).toBe('SUSPENDED');
    expect(staffMachine.assert('SUSPENDED', 'REACTIVATE')).toBe('ACTIVE');
    expect(staffMachine.assert('ACTIVE', 'BLACKLIST')).toBe('BLACKLISTED');
    expect(staffMachine.assert('SUSPENDED', 'BLACKLIST')).toBe('BLACKLISTED');
    expect(staffMachine.assert('BLACKLISTED', 'UNBLACKLIST')).toBe('SUSPENDED');
    for (const s of ['ACTIVE', 'SUSPENDED', 'BLACKLISTED'] as const)
      expect(staffMachine.assert(s, 'EXIT')).toBe('EXITED');
    expect(invalid(() => staffMachine.assert('EXITED', 'EXIT'))).toBe(true);
    expect(invalid(() => staffMachine.assert('EXITED', 'EDIT'))).toBe(true);
    expect(invalid(() => staffMachine.assert('ACTIVE', 'REACTIVATE'))).toBe(true);
    expect(invalid(() => staffMachine.assert('BLACKLISTED', 'BLACKLIST'))).toBe(true);
    expect(invalid(() => staffMachine.assert('SUSPENDED', 'INVITE'))).toBe(true);
    expect(invalid(() => staffMachine.assert('SUSPENDED', 'ROSTER'))).toBe(true);
    expect(invalid(() => staffMachine.assert('BLACKLISTED', 'ENTER'))).toBe(true);
    expect(staffMachine.assert('ACTIVE', 'EDIT')).toBe('ACTIVE');
    expect(staffMachine.can('ACTIVE', 'INVITE')).toBe(true);
  });

  it('6.2 help: approve/reject from pending only (T20-33), reactivate and new link are data targets', () => {
    expect(helpMachine.assert('PENDING_APPROVAL', 'APPROVE')).toBe('ACTIVE');
    expect(helpMachine.assert('PENDING_APPROVAL', 'REJECT')).toBe('REJECTED');
    expect(invalid(() => helpMachine.assert('ACTIVE', 'APPROVE'))).toBe(true);
    expect(invalid(() => helpMachine.assert('REJECTED', 'EDIT'))).toBe(true);
    expect(helpMachine.assert('INACTIVE', 'SUSPEND')).toBe('SUSPENDED');
    expect(invalid(() => helpMachine.assert('PENDING_APPROVAL', 'SUSPEND'))).toBe(true);
    expect(helpMachine.assert('SUSPENDED', 'REACTIVATE')).toBe('SUSPENDED'); // DATA: caller picks ACTIVE / INACTIVE
    expect(helpMachine.assert('PENDING_APPROVAL', 'BLACKLIST')).toBe('BLACKLISTED');
    expect(helpMachine.assert('BLACKLISTED', 'UNBLACKLIST')).toBe('SUSPENDED');
    expect(helpMachine.assert('ACTIVE', 'LAST_LINK_ENDED')).toBe('INACTIVE');
    expect(invalid(() => helpMachine.assert('SUSPENDED', 'NEW_LINK'))).toBe(true);
    expect(invalid(() => helpMachine.assert('INACTIVE', 'ENTER'))).toBe(true);
    expect(helpMachine.assert('ACTIVE', 'ENTER')).toBe('ACTIVE');
  });

  it('6.3 link', () => {
    expect(linkMachine.assert('PENDING_APPROVAL', 'APPROVE')).toBe('ACTIVE');
    expect(linkMachine.assert('PENDING_APPROVAL', 'REJECT')).toBe('REJECTED');
    expect(linkMachine.assert('ACTIVE', 'END')).toBe('ENDED');
    expect(linkMachine.assert('PENDING_APPROVAL', 'END')).toBe('ENDED');
    expect(invalid(() => linkMachine.assert('ENDED', 'EDIT'))).toBe(true);
    expect(invalid(() => linkMachine.assert('REJECTED', 'END'))).toBe(true);
  });

  it('6.4 shift', () => {
    expect(shiftMachine.assert('DRAFT', 'PUBLISH')).toBe('PUBLISHED');
    expect(invalid(() => shiftMachine.assert('CANCELLED', 'PUBLISH'))).toBe(true);
    expect(shiftMachine.assert('PUBLISHED', 'CANCEL')).toBe('CANCELLED');
    expect(shiftMachine.assert('DRAFT', 'LEAVE_APPROVED')).toBe('ON_LEAVE');
    expect(shiftMachine.assert('ON_LEAVE', 'LEAVE_CANCELLED')).toBe('ON_LEAVE');
    expect(invalid(() => shiftMachine.assert('ON_LEAVE', 'EDIT'))).toBe(true);
    expect(invalid(() => shiftMachine.assert('CANCELLED', 'CANCEL'))).toBe(true);
  });

  it('6.5 leave: approve an APPROVED leave → 409 (T20-33)', () => {
    expect(leaveMachine.assert('PENDING', 'APPROVE')).toBe('APPROVED');
    expect(leaveMachine.assert('PENDING', 'REJECT')).toBe('REJECTED');
    expect(leaveMachine.assert('APPROVED', 'CANCEL')).toBe('CANCELLED');
    expect(invalid(() => leaveMachine.assert('APPROVED', 'APPROVE'))).toBe(true);
    expect(invalid(() => leaveMachine.assert('REJECTED', 'CANCEL'))).toBe(true);
  });

  it('6.6 visit', () => {
    const d = new Date();
    expect(visitStateOf({ outAt: null, voidedAt: null })).toBe('OPEN');
    expect(visitStateOf({ outAt: d, voidedAt: null })).toBe('CLOSED');
    expect(visitStateOf({ outAt: d, voidedAt: d })).toBe('VOID');
    expect(visitMachine.assert('OPEN', 'OUT')).toBe('CLOSED');
    expect(visitMachine.assert('CLOSED', 'CORRECT')).toBe('CLOSED');
    expect(visitMachine.assert('OPEN', 'VOID')).toBe('VOID');
    expect(invalid(() => visitMachine.assert('VOID', 'CORRECT'))).toBe(true);
    expect(invalid(() => visitMachine.assert('CLOSED', 'OUT'))).toBe(true);
  });

  it('6.7 verification and 6.8 review', () => {
    expect(verificationMachine.assert('SUBMITTED', 'VERIFY')).toBe('VERIFIED');
    expect(verificationMachine.assert('SUBMITTED', 'REJECT')).toBe('REJECTED');
    expect(verificationMachine.assert('VERIFIED', 'EXPIRE')).toBe('EXPIRED');
    expect(invalid(() => verificationMachine.assert('VERIFIED', 'VERIFY'))).toBe(true);
    expect(invalid(() => verificationMachine.assert('EXPIRED', 'EDIT'))).toBe(true);
    expect(reviewMachine.assert('PENDING', 'PUBLISH')).toBe('PUBLISHED');
    expect(reviewMachine.assert('HIDDEN', 'PUBLISH')).toBe('PUBLISHED');
    expect(reviewMachine.assert('PUBLISHED', 'HIDE')).toBe('HIDDEN');
    expect(invalid(() => reviewMachine.assert('PUBLISHED', 'PUBLISH'))).toBe(true);
    expect(invalid(() => reviewMachine.assert('HIDDEN', 'HIDE'))).toBe(true);
  });
});
