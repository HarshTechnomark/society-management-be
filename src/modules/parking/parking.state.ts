import { ConflictError } from '../../utils/errors';
import {
  ERR,
  type AllotmentStatus,
  type DrawStatus,
  type SlotStatus,
  type StickerStatus,
  type VehicleStatus,
  type ViolationStatus,
  type WaitlistStatus,
} from './parking.constants';

/**
 * PURE state machines of section 6 (6.1 slot, 6.2 allotment, 6.3 vehicle, 6.4 sticker, 6.5 violation, 6.6 waitlist entry and draw). Services never
 * compare status strings themselves: they call `assert(from, action)` and write the returned status. A transition outside the table is
 * `409 INVALID_STATE`. Guards that need data (dates, versions, locks) live in `parking.rules.ts` and the services.
 */
export interface Transition<S extends string> {
  from: readonly S[];
  /** `'SAME'`: the status does not change (renew, fine, identify of an ESCALATED violation keeps it, BR-19-47 / 6.5). */
  to: S | 'SAME';
}
export type Table<A extends string, S extends string> = Record<A, Transition<S>>;

export function invalidState(entity: string, from: string, action: string): ConflictError {
  return new ConflictError(ERR.invalidState, `This ${entity} cannot be changed (${from} → ${action})`);
}

function machine<A extends string, S extends string>(entity: string, table: Table<A, S>) {
  return {
    entity,
    table,
    actionsFrom: (from: S): A[] => (Object.keys(table) as A[]).filter(a => table[a].from.includes(from)),
    can: (from: S, action: A): boolean => table[action].from.includes(from),
    /** Returns the target status (`'SAME'` resolved to `from`) or throws `409 INVALID_STATE`. */
    assert(from: S, action: A): S {
      const tr = table[action];
      if (!tr.from.includes(from)) throw invalidState(entity, from, action);
      return tr.to === 'SAME' ? from : tr.to;
    },
  };
}

// ------------------------------------------------------------------ 6.1 slot
export type SlotAction = 'OUT_OF_SERVICE' | 'BACK_IN_SERVICE' | 'ARCHIVE' | 'RESTORE';
export const slotMachine = machine<SlotAction, SlotStatus>('slot', {
  OUT_OF_SERVICE: { from: ['ACTIVE'], to: 'OUT_OF_SERVICE' },
  BACK_IN_SERVICE: { from: ['OUT_OF_SERVICE'], to: 'ACTIVE' },
  ARCHIVE: { from: ['ACTIVE', 'OUT_OF_SERVICE'], to: 'ARCHIVED' },
  RESTORE: { from: ['ARCHIVED'], to: 'ACTIVE' },
});
/** 8.3 PATCH `status` (only ACTIVE ↔ OUT_OF_SERVICE); same status = no change. */
export function slotStatusPatch(from: SlotStatus, to: 'ACTIVE' | 'OUT_OF_SERVICE'): SlotStatus {
  if (from === to) return from;
  return slotMachine.assert(from, to === 'OUT_OF_SERVICE' ? 'OUT_OF_SERVICE' : 'BACK_IN_SERVICE');
}

// ------------------------------------------------------------------ 6.2 allotment (holder, rental, guest)
export type AllotmentAction =
  | 'ACTIVATE' // SCHEDULED → ACTIVE (daily job, gate check-in of a pre-booking)
  | 'END' // ACTIVE → ENDED (job after toDate, end with past date, transfer, swap, check-out, parent ended)
  | 'SET_END' // ACTIVE / SCHEDULED: set or change toDate, status unchanged (end with a future date, PATCH toDate)
  | 'CANCEL' // SCHEDULED → CANCELLED (admin, resident guest, no-show, parent cancelled)
  | 'EDIT'; // PATCH charge fields, document, reason
export const allotmentMachine = machine<AllotmentAction, AllotmentStatus>('allotment', {
  ACTIVATE: { from: ['SCHEDULED'], to: 'ACTIVE' },
  END: { from: ['ACTIVE'], to: 'ENDED' },
  SET_END: { from: ['SCHEDULED', 'ACTIVE'], to: 'SAME' },
  CANCEL: { from: ['SCHEDULED'], to: 'CANCELLED' },
  EDIT: { from: ['SCHEDULED', 'ACTIVE'], to: 'SAME' },
});
/** Gate check-out of a guest allotment (BR-19-32): ACTIVE → ENDED; ENDED → no-op (returns null: "second check-out returns the row"). */
export function guestCheckOutTarget(from: AllotmentStatus): AllotmentStatus | null {
  if (from === 'ENDED') return null;
  return allotmentMachine.assert(from, 'END');
}

// ------------------------------------------------------------------ 6.3 vehicle
export type VehicleAction =
  | 'APPROVE'
  | 'REJECT'
  | 'BLOCK'
  | 'UNBLOCK'
  | 'DEACTIVATE' // admin deactivate, resident remove, resident left, unit archived
  | 'REVERIFY' // resident edits regNo, class or RC of an ACTIVE vehicle while verification is on
  | 'EDIT'; // other edits, status unchanged
export const vehicleMachine = machine<VehicleAction, VehicleStatus>('vehicle', {
  APPROVE: { from: ['PENDING_VERIFICATION'], to: 'ACTIVE' },
  REJECT: { from: ['PENDING_VERIFICATION'], to: 'REJECTED' },
  BLOCK: { from: ['ACTIVE'], to: 'BLOCKED' },
  UNBLOCK: { from: ['BLOCKED'], to: 'ACTIVE' },
  DEACTIVATE: { from: ['PENDING_VERIFICATION', 'ACTIVE', 'BLOCKED'], to: 'INACTIVE' },
  REVERIFY: { from: ['ACTIVE', 'PENDING_VERIFICATION'], to: 'PENDING_VERIFICATION' },
  EDIT: { from: ['PENDING_VERIFICATION', 'ACTIVE', 'BLOCKED'], to: 'SAME' },
});

// ------------------------------------------------------------------ 6.4 sticker
export type StickerAction = 'RETURN' | 'LOSE' | 'REVOKE' | 'EXPIRE' | 'REPLACE' | 'RENEW';
export const stickerMachine = machine<StickerAction, StickerStatus>('sticker', {
  RETURN: { from: ['ISSUED'], to: 'RETURNED' },
  LOSE: { from: ['ISSUED'], to: 'LOST' },
  REVOKE: { from: ['ISSUED'], to: 'REVOKED' },
  EXPIRE: { from: ['ISSUED'], to: 'EXPIRED' },
  REPLACE: { from: ['ISSUED'], to: 'REPLACED' },
  RENEW: { from: ['ISSUED'], to: 'SAME' },
});
/** 8.13 replace: a sticker replaced because it was lost becomes LOST, otherwise REPLACED. */
export const replacedStickerStatus = (reason: 'LOST' | 'DAMAGED' | 'OTHER'): StickerStatus =>
  reason === 'LOST' ? 'LOST' : 'REPLACED';

// ------------------------------------------------------------------ 6.5 violation
export type ViolationAction =
  | 'IDENTIFY' // OPEN or ESCALATED → OWNER_NOTIFIED when a match is found (6.5; an ESCALATED row keeps `escalatedAt`)
  | 'ACKNOWLEDGE'
  | 'ESCALATE'
  | 'RESOLVE'
  | 'DISMISS'
  | 'FINE';
export const violationMachine = machine<ViolationAction, ViolationStatus>('violation', {
  IDENTIFY: { from: ['OPEN', 'ESCALATED'], to: 'OWNER_NOTIFIED' },
  ACKNOWLEDGE: { from: ['OWNER_NOTIFIED', 'ESCALATED'], to: 'ACKNOWLEDGED' },
  ESCALATE: { from: ['OPEN', 'OWNER_NOTIFIED', 'ACKNOWLEDGED'], to: 'ESCALATED' },
  RESOLVE: { from: ['OPEN', 'OWNER_NOTIFIED', 'ACKNOWLEDGED', 'ESCALATED'], to: 'RESOLVED' },
  DISMISS: { from: ['OPEN', 'OWNER_NOTIFIED', 'ACKNOWLEDGED', 'ESCALATED'], to: 'DISMISSED' },
  FINE: { from: ['RESOLVED'], to: 'SAME' },
});
/** BR-19-41 / BR-19-47: status after matching (offender found → OWNER_NOTIFIED, else OPEN). */
export const statusAfterMatch = (offenderFound: boolean): ViolationStatus =>
  offenderFound ? 'OWNER_NOTIFIED' : 'OPEN';

// ------------------------------------------------------------------ 6.6 waitlist entry and draw
export type WaitlistAction = 'OFFER' | 'ACCEPT' | 'DECLINE' | 'EXPIRE' | 'WITHDRAW';
export const waitlistMachine = machine<WaitlistAction, WaitlistStatus>('waitlist entry', {
  OFFER: { from: ['WAITING'], to: 'OFFERED' },
  ACCEPT: { from: ['OFFERED'], to: 'ALLOTTED' },
  DECLINE: { from: ['OFFERED'], to: 'DECLINED' },
  EXPIRE: { from: ['OFFERED'], to: 'EXPIRED' },
  WITHDRAW: { from: ['WAITING', 'OFFERED'], to: 'WITHDRAWN' },
});
export type DrawAction = 'CONFIRM' | 'REJECT';
export const drawMachine = machine<DrawAction, DrawStatus>('draw', {
  CONFIRM: { from: ['PENDING'], to: 'CONFIRMED' },
  REJECT: { from: ['PENDING'], to: 'REJECTED' },
});
