import { ConflictError } from '../../utils/errors';
import {
  ERR,
  type AssetStatus,
  type BankStatus,
  type BillStatus,
  type ContractStatus,
  type PoStatus,
  type ReadingStatus,
  type ScheduleStatus,
  type VendorStatus,
  type WorkOrderStatus,
} from './vendors.constants';

/**
 * Section 6 state machines as data. `TRANSITIONS[machine][from]` lists the statuses reachable from `from`. Guards (reasons, features, maker-checker,
 * business rules) are the services' job; these tables only say which moves exist. A move not listed → `409 INVALID_STATE`.
 */
type Table<S extends string> = Readonly<Record<S, readonly S[]>>;

/** 6.1 */
export const VENDOR_STATUS: Table<VendorStatus> = {
  ACTIVE: ['SUSPENDED', 'BLACKLISTED', 'INACTIVE'],
  SUSPENDED: ['ACTIVE', 'BLACKLISTED', 'INACTIVE'],
  BLACKLISTED: ['ACTIVE', 'INACTIVE'],
  INACTIVE: ['ACTIVE'],
};
/** 6.2 (a change replaces an earlier pending change; reject goes to VERIFIED when verified details exist, else NONE). */
export const BANK_STATUS: Table<BankStatus> = {
  NONE: ['PENDING_VERIFICATION'],
  PENDING_VERIFICATION: ['PENDING_VERIFICATION', 'VERIFIED', 'NONE'],
  VERIFIED: ['PENDING_VERIFICATION'],
};
/** 6.3 (DRAFT is deleted, not moved). */
export const CONTRACT_STATUS: Table<ContractStatus> = {
  DRAFT: ['ACTIVE'],
  ACTIVE: ['EXPIRED', 'TERMINATED', 'RENEWED'],
  EXPIRED: ['RENEWED'],
  TERMINATED: [],
  RENEWED: [],
};
/** 6.4 (receipts may stay in or move between ISSUED, PARTIALLY_RECEIVED and RECEIVED; REJECTED → DRAFT is the edit). */
export const PO_STATUS: Table<PoStatus> = {
  DRAFT: ['PENDING_APPROVAL', 'APPROVED'],
  PENDING_APPROVAL: ['APPROVED', 'REJECTED', 'CHANGES_REQUESTED', 'DRAFT'],
  CHANGES_REQUESTED: ['PENDING_APPROVAL', 'APPROVED', 'DRAFT'],
  REJECTED: ['DRAFT'],
  APPROVED: ['ISSUED', 'CANCELLED'],
  ISSUED: ['ISSUED', 'PARTIALLY_RECEIVED', 'RECEIVED', 'CANCELLED'],
  PARTIALLY_RECEIVED: ['ISSUED', 'PARTIALLY_RECEIVED', 'RECEIVED', 'CLOSED'],
  RECEIVED: ['ISSUED', 'PARTIALLY_RECEIVED', 'RECEIVED', 'CLOSED'],
  CLOSED: [],
  CANCELLED: [],
};
/** 6.5 */
export const BILL_STATUS: Table<BillStatus> = {
  DRAFT: ['PENDING_APPROVAL', 'APPROVED'],
  PENDING_APPROVAL: ['APPROVED', 'REJECTED', 'CHANGES_REQUESTED', 'DRAFT'],
  CHANGES_REQUESTED: ['PENDING_APPROVAL', 'APPROVED', 'DRAFT'],
  REJECTED: ['DRAFT'],
  APPROVED: ['PARTIALLY_PAID', 'PAID', 'CANCELLED'],
  PARTIALLY_PAID: ['PARTIALLY_PAID', 'PAID', 'APPROVED'],
  PAID: ['PARTIALLY_PAID', 'APPROVED'],
  CANCELLED: [],
};
/** 6.6 */
export const ASSET_STATUS: Table<AssetStatus> = {
  ACTIVE: ['UNDER_MAINTENANCE', 'STANDBY', 'BREAKDOWN', 'RETIRED'],
  UNDER_MAINTENANCE: ['ACTIVE', 'BREAKDOWN', 'RETIRED'],
  STANDBY: ['UNDER_MAINTENANCE', 'ACTIVE', 'BREAKDOWN', 'RETIRED'],
  BREAKDOWN: ['ACTIVE', 'RETIRED'],
  RETIRED: ['DISPOSED'],
  DISPOSED: [],
};
/** 6.7 */
export const SCHEDULE_STATUS: Table<ScheduleStatus> = {
  ACTIVE: ['PAUSED', 'ARCHIVED'],
  PAUSED: ['ACTIVE', 'ARCHIVED'],
  ARCHIVED: [],
};
/** 6.8 (IN_PROGRESS → VERIFIED is COMPLETE with sign-off off). */
export const WORK_ORDER_STATUS: Table<WorkOrderStatus> = {
  OPEN: ['ASSIGNED', 'CANCELLED'],
  ASSIGNED: ['OPEN', 'IN_PROGRESS', 'CANCELLED'],
  IN_PROGRESS: ['ON_HOLD', 'COMPLETED', 'VERIFIED', 'CANCELLED'],
  ON_HOLD: ['IN_PROGRESS', 'CANCELLED'],
  COMPLETED: ['VERIFIED', 'IN_PROGRESS'],
  VERIFIED: [],
  CANCELLED: [],
};
/** 6.9 (RECORDED rows are deleted, not moved). */
export const READING_STATUS: Table<ReadingStatus> = {
  RECORDED: ['APPROVED', 'REJECTED'],
  APPROVED: ['VOID'],
  REJECTED: [],
  VOID: [],
};

export const TRANSITIONS = {
  vendor: VENDOR_STATUS,
  bank: BANK_STATUS,
  contract: CONTRACT_STATUS,
  purchaseOrder: PO_STATUS,
  bill: BILL_STATUS,
  asset: ASSET_STATUS,
  schedule: SCHEDULE_STATUS,
  workOrder: WORK_ORDER_STATUS,
  reading: READING_STATUS,
} as const;
export type Machine = keyof typeof TRANSITIONS;
type StatusOf<M extends Machine> = keyof (typeof TRANSITIONS)[M] & string;

export function canTransition<M extends Machine>(machine: M, from: StatusOf<M>, to: StatusOf<M>): boolean {
  const table = TRANSITIONS[machine] as unknown as Record<string, readonly string[]>;
  return (table[from] ?? []).includes(to);
}
/** `409 INVALID_STATE` unless the move exists. */
export function assertTransition<M extends Machine>(machine: M, from: StatusOf<M>, to: StatusOf<M>): void {
  if (!canTransition(machine, from, to))
    throw new ConflictError(ERR.invalidState, `Cannot move from ${from} to ${to}`);
}

/** 6.8 office / worker actions → the target status (`COMPLETE` → COMPLETED, or VERIFIED when sign-off is off). */
export function workActionTarget(
  action: 'START' | 'HOLD' | 'RESUME' | 'COMPLETE',
  from: WorkOrderStatus,
  signOffRequired: boolean,
): WorkOrderStatus | null {
  const want: Record<typeof action, { from: WorkOrderStatus; to: WorkOrderStatus }> = {
    START: { from: 'ASSIGNED', to: 'IN_PROGRESS' },
    HOLD: { from: 'IN_PROGRESS', to: 'ON_HOLD' },
    RESUME: { from: 'ON_HOLD', to: 'IN_PROGRESS' },
    COMPLETE: { from: 'IN_PROGRESS', to: signOffRequired ? 'COMPLETED' : 'VERIFIED' },
  };
  const m = want[action];
  return m.from === from ? m.to : null;
}
