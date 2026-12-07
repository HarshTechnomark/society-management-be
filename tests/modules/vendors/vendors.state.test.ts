import { describe, expect, it } from 'vitest';
import {
  ASSET_STATUSES,
  BANK_STATUSES,
  BILL_STATUSES,
  CONTRACT_STATUSES,
  PO_STATUSES,
  READING_STATUSES,
  SCHEDULE_STATUSES,
  VENDOR_STATUSES,
  WORK_ORDER_STATUSES,
} from '../../../src/modules/vendors/vendors.constants';
import {
  assertTransition,
  canTransition,
  TRANSITIONS,
  workActionTarget,
} from '../../../src/modules/vendors/vendors.state';

describe('section 6 state machines', () => {
  it('every table covers exactly its enum', () => {
    const enums: Record<string, readonly string[]> = {
      vendor: VENDOR_STATUSES,
      bank: BANK_STATUSES,
      contract: CONTRACT_STATUSES,
      purchaseOrder: PO_STATUSES,
      bill: BILL_STATUSES,
      asset: ASSET_STATUSES,
      schedule: SCHEDULE_STATUSES,
      workOrder: WORK_ORDER_STATUSES,
      reading: READING_STATUSES,
    };
    for (const [m, table] of Object.entries(TRANSITIONS)) {
      expect(Object.keys(table).sort(), m).toEqual([...enums[m]!].sort());
      for (const tos of Object.values(table))
        for (const to of tos) expect(enums[m], `${m} → ${to}`).toContain(to);
    }
  });
  it('6.1 vendor', () => {
    expect(canTransition('vendor', 'ACTIVE', 'BLACKLISTED')).toBe(true);
    expect(canTransition('vendor', 'INACTIVE', 'SUSPENDED')).toBe(false);
    expect(canTransition('vendor', 'BLACKLISTED', 'SUSPENDED')).toBe(false);
  });
  it('6.4 / 6.5 purchase order and bill', () => {
    expect(canTransition('purchaseOrder', 'DRAFT', 'APPROVED')).toBe(true); // auto-approve
    expect(canTransition('purchaseOrder', 'APPROVED', 'CLOSED')).toBe(false);
    expect(canTransition('purchaseOrder', 'ISSUED', 'CANCELLED')).toBe(true);
    expect(canTransition('purchaseOrder', 'RECEIVED', 'CANCELLED')).toBe(false);
    expect(canTransition('bill', 'PAID', 'APPROVED')).toBe(true); // reversePayment
    expect(canTransition('bill', 'PARTIALLY_PAID', 'CANCELLED')).toBe(false);
  });
  it('6.6 – 6.9 asset, schedule, work order, reading', () => {
    expect(canTransition('asset', 'RETIRED', 'ACTIVE')).toBe(false);
    expect(canTransition('asset', 'STANDBY', 'UNDER_MAINTENANCE')).toBe(true);
    expect(canTransition('asset', 'UNDER_MAINTENANCE', 'STANDBY')).toBe(false);
    expect(canTransition('schedule', 'ARCHIVED', 'ACTIVE')).toBe(false);
    expect(canTransition('workOrder', 'COMPLETED', 'IN_PROGRESS')).toBe(true); // reopen
    expect(canTransition('workOrder', 'VERIFIED', 'CANCELLED')).toBe(false);
    expect(canTransition('reading', 'APPROVED', 'VOID')).toBe(true);
    expect(canTransition('reading', 'REJECTED', 'APPROVED')).toBe(false);
  });
  it('assertTransition throws 409 INVALID_STATE', () => {
    expect(() => assertTransition('contract', 'TERMINATED', 'ACTIVE')).toThrow(
      expect.objectContaining({ status: 409, code: 'INVALID_STATE' }),
    );
    expect(() => assertTransition('contract', 'DRAFT', 'ACTIVE')).not.toThrow();
  });
  it('T21-08 work actions with and without sign-off', () => {
    expect(workActionTarget('START', 'ASSIGNED', true)).toBe('IN_PROGRESS');
    expect(workActionTarget('START', 'OPEN', true)).toBeNull();
    expect(workActionTarget('HOLD', 'IN_PROGRESS', true)).toBe('ON_HOLD');
    expect(workActionTarget('RESUME', 'ON_HOLD', true)).toBe('IN_PROGRESS');
    expect(workActionTarget('COMPLETE', 'IN_PROGRESS', true)).toBe('COMPLETED');
    expect(workActionTarget('COMPLETE', 'IN_PROGRESS', false)).toBe('VERIFIED');
    expect(workActionTarget('COMPLETE', 'ON_HOLD', false)).toBeNull();
  });
});
