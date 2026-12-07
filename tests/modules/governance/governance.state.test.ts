import { describe, expect, it } from 'vitest';
import {
  assertTransition,
  canTransition,
  electionFinished,
  MACHINES,
} from '../../../src/modules/governance/governance.state';

describe('state machines (section 6)', () => {
  it('6.1 meeting', () => {
    expect(canTransition('meeting', 'DRAFT', 'PUBLISHED')).toBe(true);
    expect(canTransition('meeting', 'PUBLISHED', 'IN_PROGRESS')).toBe(true);
    expect(canTransition('meeting', 'IN_PROGRESS', 'ADJOURNED')).toBe(true);
    expect(canTransition('meeting', 'DRAFT', 'IN_PROGRESS')).toBe(false);
    expect(canTransition('meeting', 'IN_PROGRESS', 'CANCELLED')).toBe(false);
    expect(canTransition('meeting', 'CLOSED', 'IN_PROGRESS')).toBe(false);
  });
  it('6.2 minutes, 6.3 proxy, 6.4 action', () => {
    expect(canTransition('minutes', 'IN_APPROVAL', 'DRAFT')).toBe(true);
    expect(canTransition('minutes', 'APPROVED', 'DRAFT')).toBe(false);
    expect(canTransition('proxy', 'REJECTED', 'PENDING_VERIFICATION')).toBe(true);
    expect(canTransition('proxy', 'VERIFIED', 'REJECTED')).toBe(false);
    expect(canTransition('action', 'DONE', 'OPEN')).toBe(true);
    expect(canTransition('action', 'CANCELLED', 'OPEN')).toBe(false);
  });
  it('6.5 poll, 6.6 election, 6.7 nomination', () => {
    expect(canTransition('poll', 'DRAFT', 'OPEN')).toBe(true);
    expect(canTransition('poll', 'OPEN', 'DRAFT')).toBe(false);
    expect(canTransition('poll', 'CLOSED', 'OPEN')).toBe(false);
    expect(canTransition('election', 'WITHDRAWAL', 'COUNTING')).toBe(true); // all categories unopposed
    expect(canTransition('election', 'POLLING', 'SCRUTINY')).toBe(false);
    expect(canTransition('election', 'RESULTS_DECLARED', 'CANCELLED')).toBe(false);
    expect(canTransition('nomination', 'ACCEPTED', 'WITHDRAWN')).toBe(true);
    expect(canTransition('nomination', 'WITHDRAWN', 'SUBMITTED')).toBe(false);
    expect(electionFinished('CANCELLED')).toBe(true);
    expect(electionFinished('POLLING')).toBe(false);
  });
  it('every target is itself a state; assertTransition throws 409 with the given code', () => {
    for (const [name, table] of Object.entries(MACHINES))
      for (const targets of Object.values(table as Record<string, readonly string[]>))
        for (const to of targets) expect(Object.keys(table), `${name} → ${to}`).toContain(to);
    expect(() => assertTransition('poll', 'CLOSED', 'OPEN')).toThrowError(
      expect.objectContaining({ status: 409, code: 'INVALID_STATE' }),
    );
    expect(() => assertTransition('action', 'CANCELLED', 'OPEN', 'ACTION_ITEM_CLOSED')).toThrowError(
      expect.objectContaining({ code: 'ACTION_ITEM_CLOSED' }),
    );
    expect(() => assertTransition('meeting', 'DRAFT', 'PUBLISHED')).not.toThrow();
  });
});
