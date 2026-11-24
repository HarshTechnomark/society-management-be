import { ConflictError } from '../../utils/errors';
import {
  ERR,
  type CardStatus,
  type DeliveryStatus,
  type DeviceStatus,
  type EntryStatus,
  type GateDepositStatus,
  type IncidentStatus,
  type KeyStatus,
  type PassStatus,
  type RoundStatus,
  type ShiftStatus,
  type SosStatus,
} from './gate.constants';

/**
 * PURE state machines of section 6 (6.1 to 6.9). Services never compare status strings themselves: they call `assert*` with the current status and
 * the action, and write the returned status. A transition outside the table is `409 INVALID_STATE` (patrol rounds: `409 ROUND_CLOSED`).
 * The time and count guards of each row (approval window, resend limit, reopen window, ...) are pure helpers in `gate.rules.ts`.
 */
/** `to: 'SAME'` marks an action that is allowed from those statuses but keeps the status (edit, new pairing code, responder update, ...). */
export interface Transition<S extends string> {
  from: readonly S[];
  to: S | 'SAME';
}
export type Table<A extends string, S extends string> = Record<A, Transition<S>>;

export function invalidState(entity: string, from: string, action: string): ConflictError {
  return new ConflictError(ERR.invalidState, `This ${entity} cannot be changed (${from} → ${action})`);
}

function machine<A extends string, S extends string>(
  entity: string,
  table: Table<A, S>,
  closedCode?: string,
) {
  return {
    table,
    /** Every action allowed from a status, in table order. */
    actionsFrom: (from: S): A[] => (Object.keys(table) as A[]).filter(a => table[a].from.includes(from)),
    can: (from: S, action: A): boolean => table[action].from.includes(from),
    /** Returns the target status or throws 409 (`INVALID_STATE`, or the machine's own closed code). */
    assert(from: S, action: A): S {
      if (!table[action].from.includes(from)) {
        if (closedCode) throw new ConflictError(closedCode, `This ${entity} is closed`);
        throw invalidState(entity, from, action);
      }
      const to = table[action].to;
      return to === 'SAME' ? from : to;
    },
  };
}

// ------------------------------------------------------------------ 6.1 visitor entry
export const ENTRY_ACTIONS = [
  'APPROVE',
  'RESIDENT_DENY',
  'GUARD_DENY',
  'TIME_OUT',
  'RESEND',
  'PHONE_APPROVE',
  'CANCEL',
  'NOT_ARRIVED',
  'CHECK_IN',
  'EXIT',
  'AUTO_EXIT',
] as const;
export type EntryAction = (typeof ENTRY_ACTIONS)[number];
export const entryMachine = machine<EntryAction, EntryStatus>('visitor entry', {
  APPROVE: { from: ['WAITING'], to: 'APPROVED' },
  RESIDENT_DENY: { from: ['WAITING'], to: 'DENIED' },
  GUARD_DENY: { from: ['WAITING', 'TIMED_OUT'], to: 'DENIED' },
  TIME_OUT: { from: ['WAITING'], to: 'TIMED_OUT' },
  RESEND: { from: ['TIMED_OUT'], to: 'WAITING' },
  PHONE_APPROVE: { from: ['WAITING', 'TIMED_OUT'], to: 'INSIDE' },
  CANCEL: { from: ['WAITING', 'TIMED_OUT', 'APPROVED'], to: 'CANCELLED' },
  NOT_ARRIVED: { from: ['APPROVED'], to: 'CANCELLED' },
  CHECK_IN: { from: ['APPROVED'], to: 'INSIDE' },
  EXIT: { from: ['INSIDE'], to: 'EXITED' },
  AUTO_EXIT: { from: ['INSIDE'], to: 'AUTO_EXITED' },
});
/** Initial status of a walk-in (BR-17-17) or a pass admit. */
export const initialEntryStatus = (
  mode: 'REQUEST_APPROVAL' | 'GUARD_DISCRETION' | 'PHONE_APPROVED' | 'PASS',
): EntryStatus => (mode === 'REQUEST_APPROVAL' ? 'WAITING' : 'INSIDE');
export const ENTRY_TERMINAL: readonly EntryStatus[] = ['DENIED', 'CANCELLED', 'EXITED', 'AUTO_EXITED'];

/**
 * BR-17-23: an exit for an entry already EXITED or AUTO_EXITED is idempotent. Returns what to do: `apply` (INSIDE → EXITED), `keep` (nothing changes),
 * or `replace` (the new time is earlier: it replaces `checkedOutAt` and the entry is flagged `EXIT_DUPLICATE`). Other statuses throw 409.
 */
export function exitDecision(
  from: EntryStatus,
  checkedOutAt: Date | null,
  at: Date,
): { kind: 'apply' } | { kind: 'keep' } | { kind: 'replace'; checkedOutAt: Date } {
  if (from === 'INSIDE') return { kind: 'apply' };
  if (from === 'EXITED' || from === 'AUTO_EXITED') {
    if (checkedOutAt && at.getTime() < checkedOutAt.getTime()) return { kind: 'replace', checkedOutAt: at };
    return { kind: 'keep' };
  }
  throw invalidState('visitor entry', from, 'EXIT');
}

// ------------------------------------------------------------------ 6.2 visitor pass
export const PASS_ACTIONS = ['USE_UP', 'EXPIRE', 'CANCEL', 'REGENERATE'] as const;
export type PassAction = (typeof PASS_ACTIONS)[number];
export const passMachine = machine<PassAction, PassStatus>('pass', {
  USE_UP: { from: ['ACTIVE'], to: 'USED' },
  EXPIRE: { from: ['ACTIVE'], to: 'EXPIRED' },
  CANCEL: { from: ['ACTIVE'], to: 'CANCELLED' },
  REGENERATE: { from: ['ACTIVE'], to: 'SAME' },
});

// ------------------------------------------------------------------ 6.3 delivery
export const DELIVERY_ACTIONS = ['COLLECT', 'RETURN', 'ALLOW_HANDOVER'] as const;
export type DeliveryAction = (typeof DELIVERY_ACTIONS)[number];
export const deliveryMachine = machine<DeliveryAction, DeliveryStatus>('delivery', {
  COLLECT: { from: ['AT_GATE'], to: 'COLLECTED' },
  RETURN: { from: ['AT_GATE'], to: 'RETURNED' },
  ALLOW_HANDOVER: { from: ['AT_GATE'], to: 'SAME' },
});

// ------------------------------------------------------------------ 6.4 guard device
export const DEVICE_ACTIONS = ['PAIR', 'REVOKE', 'EDIT', 'NEW_CODE', 'RESET_PIN'] as const;
export type DeviceAction = (typeof DEVICE_ACTIONS)[number];
export const deviceMachine = machine<DeviceAction, DeviceStatus>('device', {
  PAIR: { from: ['PENDING_PAIRING', 'ACTIVE'], to: 'ACTIVE' },
  REVOKE: { from: ['PENDING_PAIRING', 'ACTIVE'], to: 'REVOKED' },
  EDIT: { from: ['PENDING_PAIRING', 'ACTIVE'], to: 'SAME' },
  NEW_CODE: { from: ['PENDING_PAIRING', 'ACTIVE'], to: 'SAME' },
  RESET_PIN: { from: ['PENDING_PAIRING', 'ACTIVE'], to: 'SAME' },
});

// ------------------------------------------------------------------ 6.5 guard shift
export const SHIFT_ACTIONS = ['START', 'END', 'MISS', 'CANCEL', 'MOVE', 'ACK_HANDOVER'] as const;
export type ShiftAction = (typeof SHIFT_ACTIONS)[number];
export const shiftMachine = machine<ShiftAction, ShiftStatus>('shift', {
  START: { from: ['SCHEDULED'], to: 'ON_DUTY' },
  END: { from: ['ON_DUTY'], to: 'ENDED' },
  MISS: { from: ['SCHEDULED'], to: 'MISSED' },
  CANCEL: { from: ['SCHEDULED'], to: 'CANCELLED' },
  MOVE: { from: ['SCHEDULED'], to: 'SAME' },
  ACK_HANDOVER: { from: ['ENDED'], to: 'SAME' },
});

// ------------------------------------------------------------------ 6.6 patrol round (closed rounds answer 409 ROUND_CLOSED)
export const ROUND_ACTIONS = ['START', 'SCAN', 'COMPLETE', 'CLOSE_PARTIAL', 'CLOSE_MISSED'] as const;
export type RoundAction = (typeof ROUND_ACTIONS)[number];
export const roundMachine = machine<RoundAction, RoundStatus>(
  'patrol round',
  {
    START: { from: ['SCHEDULED'], to: 'IN_PROGRESS' },
    SCAN: { from: ['SCHEDULED', 'IN_PROGRESS'], to: 'IN_PROGRESS' },
    COMPLETE: { from: ['SCHEDULED', 'IN_PROGRESS'], to: 'COMPLETED' },
    CLOSE_PARTIAL: { from: ['SCHEDULED', 'IN_PROGRESS'], to: 'PARTIAL' },
    CLOSE_MISSED: { from: ['SCHEDULED', 'IN_PROGRESS'], to: 'MISSED' },
  },
  ERR.roundClosed,
);
export const ROUND_OPEN: readonly RoundStatus[] = ['SCHEDULED', 'IN_PROGRESS'];

// ------------------------------------------------------------------ 6.7 SOS
export const SOS_ACTIONS = [
  'ACKNOWLEDGE',
  'RESPONDER_UPDATE',
  'RESOLVE',
  'FALSE_ALARM',
  'CANCEL',
  'ESCALATE',
] as const;
export type SosAction = (typeof SOS_ACTIONS)[number];
export const sosMachine = machine<SosAction, SosStatus>('SOS', {
  ACKNOWLEDGE: { from: ['RAISED'], to: 'ACKNOWLEDGED' },
  RESPONDER_UPDATE: { from: ['ACKNOWLEDGED'], to: 'SAME' },
  RESOLVE: { from: ['RAISED', 'ACKNOWLEDGED'], to: 'RESOLVED' },
  FALSE_ALARM: { from: ['RAISED', 'ACKNOWLEDGED'], to: 'FALSE_ALARM' },
  CANCEL: { from: ['RAISED'], to: 'CANCELLED' },
  ESCALATE: { from: ['RAISED'], to: 'SAME' },
});
/**
 * BR-17-43: acknowledging an ACKNOWLEDGED alert is `409 SOS_ALREADY_ACKNOWLEDGED` (with the responder's name, filled by the caller); any other
 * non-RAISED status is `409 INVALID_STATE`.
 */
export function assertSosAcknowledge(from: SosStatus): 'ACKNOWLEDGED' {
  if (from === 'ACKNOWLEDGED')
    throw new ConflictError(ERR.sosAlreadyAcknowledged, 'Another responder already acknowledged this SOS');
  return sosMachine.assert(from, 'ACKNOWLEDGE') as 'ACKNOWLEDGED';
}

// ------------------------------------------------------------------ 6.8 security incident
export const INCIDENT_ACTIONS = ['REVIEW', 'TAKE_ACTION', 'CLOSE', 'REOPEN'] as const;
export type IncidentAction = (typeof INCIDENT_ACTIONS)[number];
export const incidentMachine = machine<IncidentAction, IncidentStatus>('incident', {
  REVIEW: { from: ['OPEN'], to: 'UNDER_REVIEW' },
  TAKE_ACTION: { from: ['OPEN', 'UNDER_REVIEW'], to: 'ACTION_TAKEN' },
  CLOSE: { from: ['OPEN', 'UNDER_REVIEW', 'ACTION_TAKEN'], to: 'CLOSED' },
  REOPEN: { from: ['CLOSED'], to: 'UNDER_REVIEW' },
});
/** The PATCH `status` field mapped to its action (6.8): `UNDER_REVIEW` on a CLOSED incident is a reopen. */
export function incidentActionFor(from: IncidentStatus, to: IncidentStatus): IncidentAction {
  if (to === 'UNDER_REVIEW') return from === 'CLOSED' ? 'REOPEN' : 'REVIEW';
  if (to === 'ACTION_TAKEN') return 'TAKE_ACTION';
  if (to === 'CLOSED') return 'CLOSE';
  throw invalidState('incident', from, to);
}

// ------------------------------------------------------------------ 6.9 access card and key register
export const CARD_ACTIONS = ['DEPOSIT_PAID', 'BLOCK', 'UNBLOCK', 'RETURN', 'LOSE', 'CANCEL'] as const;
export type CardAction = (typeof CARD_ACTIONS)[number];
export const cardMachine = machine<CardAction, CardStatus>('access card', {
  DEPOSIT_PAID: { from: ['PENDING_DEPOSIT'], to: 'ISSUED' },
  BLOCK: { from: ['ISSUED'], to: 'BLOCKED' },
  UNBLOCK: { from: ['BLOCKED'], to: 'ISSUED' },
  RETURN: { from: ['ISSUED', 'BLOCKED'], to: 'RETURNED' },
  LOSE: { from: ['ISSUED', 'BLOCKED'], to: 'LOST' },
  CANCEL: { from: ['PENDING_DEPOSIT'], to: 'CANCELLED' },
});
/** Initial card status (BR-17-54): with a deposit the card waits for it. */
export const initialCardStatus = (depositPaise: number): CardStatus =>
  depositPaise > 0 ? 'PENDING_DEPOSIT' : 'ISSUED';

export const KEY_ACTIONS = ['RETURN', 'LOSE'] as const;
export type KeyAction = (typeof KEY_ACTIONS)[number];
export const keyMachine = machine<KeyAction, KeyStatus>('key register entry', {
  RETURN: { from: ['OUT'], to: 'RETURNED' },
  LOSE: { from: ['OUT'], to: 'LOST' },
});

/**
 * `depositStatus` (6.9): NONE → AWAITING → HELD → REFUND_REQUESTED → REFUNDED or FORFEITED. Returns the status after an event; `null` means the event
 * does not apply (idempotent callbacks ignore it).
 */
export type DepositEvent = 'REQUESTED' | 'PAID' | 'REFUND_REQUESTED' | 'REFUNDED' | 'FORFEITED' | 'CANCELLED';
export function nextDepositStatus(from: GateDepositStatus, ev: DepositEvent): GateDepositStatus | null {
  switch (ev) {
    case 'REQUESTED':
      return from === 'NONE' ? 'AWAITING' : null;
    case 'PAID':
      return from === 'AWAITING' ? 'HELD' : null;
    case 'CANCELLED':
      return from === 'AWAITING' ? 'NONE' : null;
    case 'REFUND_REQUESTED':
      return from === 'HELD' ? 'REFUND_REQUESTED' : from === 'AWAITING' ? 'NONE' : null;
    case 'REFUNDED':
      return from === 'REFUND_REQUESTED' || from === 'HELD' ? 'REFUNDED' : null;
    case 'FORFEITED':
      return from === 'REFUND_REQUESTED' || from === 'HELD' ? 'FORFEITED' : null;
  }
}
