import { ConflictError } from '../../utils/errors';
import {
  ERR,
  type HelpStatus,
  type LeaveStatus,
  type LinkStatus,
  type RecordStatus,
  type ReviewStatus,
  type ShiftStatus,
  type StaffStatus,
} from './staff.constants';

/**
 * PURE state machines of section 6 (6.1 staff, 6.2 help, 6.3 link, 6.4 shift, 6.5 leave, 6.6 visit, 6.7 verification, 6.8 review). Services never
 * compare status strings themselves: they call `assert(from, action)` and write the returned status. A transition outside the table is
 * `409 INVALID_STATE`. Guards that need data (dates, versions, vendors, module 17) live in `staff.rules.ts` and the services. Targets that depend
 * on data (help reactivate → ACTIVE or INACTIVE, leave cancel → shift PUBLISHED or DRAFT) are `'DATA'`: the service picks the target.
 */
export interface Transition<S extends string> {
  from: readonly S[];
  /** `'SAME'`: the status does not change (edit, correct); `'DATA'`: the caller chooses (see above). */
  to: S | 'SAME' | 'DATA';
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
    /** Returns the target status (`'SAME'` and `'DATA'` resolve to `from`; the caller writes the data target) or throws `409 INVALID_STATE`. */
    assert(from: S, action: A): S {
      const tr = table[action];
      if (!tr.from.includes(from)) throw invalidState(entity, from, action);
      return tr.to === 'SAME' || tr.to === 'DATA' ? from : tr.to;
    },
  };
}

// ------------------------------------------------------------------ 6.1 society staff
export type StaffAction =
  | 'EDIT'
  | 'SUSPEND'
  | 'REACTIVATE'
  | 'BLACKLIST'
  | 'UNBLACKLIST'
  | 'EXIT'
  | 'INVITE'
  | 'CREDENTIAL'
  | 'ROSTER'
  | 'ENTER';
export const staffMachine = machine<StaffAction, StaffStatus>('staff member', {
  EDIT: { from: ['ACTIVE', 'SUSPENDED', 'BLACKLISTED'], to: 'SAME' },
  SUSPEND: { from: ['ACTIVE'], to: 'SUSPENDED' },
  REACTIVATE: { from: ['SUSPENDED'], to: 'ACTIVE' },
  BLACKLIST: { from: ['ACTIVE', 'SUSPENDED'], to: 'BLACKLISTED' },
  UNBLACKLIST: { from: ['BLACKLISTED'], to: 'SUSPENDED' },
  EXIT: { from: ['ACTIVE', 'SUSPENDED', 'BLACKLISTED'], to: 'EXITED' },
  /** BR-20-7 / BR-20-10: only ACTIVE staff are invited, rostered or enter. */
  INVITE: { from: ['ACTIVE'], to: 'SAME' },
  CREDENTIAL: { from: ['ACTIVE', 'SUSPENDED', 'BLACKLISTED'], to: 'SAME' },
  ROSTER: { from: ['ACTIVE'], to: 'SAME' },
  ENTER: { from: ['ACTIVE'], to: 'SAME' },
});

// ------------------------------------------------------------------ 6.2 domestic help
export type HelpAction =
  | 'EDIT'
  | 'APPROVE'
  | 'REJECT'
  | 'SUSPEND'
  | 'REACTIVATE'
  | 'BLACKLIST'
  | 'UNBLACKLIST'
  | 'LAST_LINK_ENDED'
  | 'NEW_LINK'
  | 'CREDENTIAL'
  | 'ENTER';
export const helpMachine = machine<HelpAction, HelpStatus>('domestic help', {
  EDIT: { from: ['PENDING_APPROVAL', 'ACTIVE', 'INACTIVE', 'SUSPENDED', 'BLACKLISTED'], to: 'SAME' },
  APPROVE: { from: ['PENDING_APPROVAL'], to: 'ACTIVE' },
  REJECT: { from: ['PENDING_APPROVAL'], to: 'REJECTED' },
  SUSPEND: { from: ['ACTIVE', 'INACTIVE'], to: 'SUSPENDED' },
  /** ACTIVE with non-ended links, else INACTIVE (6.2). */
  REACTIVATE: { from: ['SUSPENDED'], to: 'DATA' },
  BLACKLIST: { from: ['ACTIVE', 'INACTIVE', 'SUSPENDED', 'PENDING_APPROVAL'], to: 'BLACKLISTED' },
  UNBLACKLIST: { from: ['BLACKLISTED'], to: 'SUSPENDED' },
  LAST_LINK_ENDED: { from: ['ACTIVE'], to: 'INACTIVE' },
  /** BR-20-15: ACTIVE and INACTIVE help become ACTIVE; PENDING_APPROVAL stays (its link is pending too). */
  NEW_LINK: { from: ['ACTIVE', 'INACTIVE', 'PENDING_APPROVAL'], to: 'DATA' },
  CREDENTIAL: { from: ['PENDING_APPROVAL', 'ACTIVE', 'INACTIVE', 'SUSPENDED', 'BLACKLISTED'], to: 'SAME' },
  ENTER: { from: ['ACTIVE'], to: 'SAME' },
});

// ------------------------------------------------------------------ 6.3 help link
export type LinkAction = 'EDIT' | 'APPROVE' | 'REJECT' | 'END';
export const linkMachine = machine<LinkAction, LinkStatus>('help link', {
  EDIT: { from: ['PENDING_APPROVAL', 'ACTIVE'], to: 'SAME' },
  APPROVE: { from: ['PENDING_APPROVAL'], to: 'ACTIVE' },
  REJECT: { from: ['PENDING_APPROVAL'], to: 'REJECTED' },
  END: { from: ['PENDING_APPROVAL', 'ACTIVE'], to: 'ENDED' },
});

// ------------------------------------------------------------------ 6.4 shift
export type ShiftAction = 'EDIT' | 'PUBLISH' | 'CANCEL' | 'LEAVE_APPROVED' | 'LEAVE_CANCELLED';
export const shiftMachine = machine<ShiftAction, ShiftStatus>('shift', {
  EDIT: { from: ['DRAFT', 'PUBLISHED'], to: 'SAME' },
  PUBLISH: { from: ['DRAFT'], to: 'PUBLISHED' },
  CANCEL: { from: ['DRAFT', 'PUBLISHED'], to: 'CANCELLED' },
  LEAVE_APPROVED: { from: ['DRAFT', 'PUBLISHED'], to: 'ON_LEAVE' },
  /** PUBLISHED, or DRAFT when `publishedAt` is null (BR-20-43). */
  LEAVE_CANCELLED: { from: ['ON_LEAVE'], to: 'DATA' },
});

// ------------------------------------------------------------------ 6.5 leave and help absence
export type LeaveAction = 'APPROVE' | 'REJECT' | 'CANCEL';
export const leaveMachine = machine<LeaveAction, LeaveStatus>('leave', {
  APPROVE: { from: ['PENDING'], to: 'APPROVED' },
  REJECT: { from: ['PENDING'], to: 'REJECTED' },
  CANCEL: { from: ['PENDING', 'APPROVED'], to: 'CANCELLED' },
});

// ------------------------------------------------------------------ 6.6 visit (derived state)
export type VisitState = 'OPEN' | 'CLOSED' | 'VOID';
export const visitStateOf = (v: { outAt: Date | null; voidedAt: Date | null }): VisitState =>
  v.voidedAt ? 'VOID' : v.outAt ? 'CLOSED' : 'OPEN';
export type VisitAction = 'OUT' | 'AUTO_CLOSE' | 'CORRECT' | 'VOID';
export const visitMachine = machine<VisitAction, VisitState>('visit', {
  OUT: { from: ['OPEN'], to: 'CLOSED' },
  AUTO_CLOSE: { from: ['OPEN'], to: 'CLOSED' },
  CORRECT: { from: ['OPEN', 'CLOSED'], to: 'CLOSED' },
  VOID: { from: ['OPEN', 'CLOSED'], to: 'VOID' },
});

// ------------------------------------------------------------------ 6.7 verification
export type VerificationAction = 'EDIT' | 'VERIFY' | 'REJECT' | 'EXPIRE';
export const verificationMachine = machine<VerificationAction, RecordStatus>('verification', {
  EDIT: { from: ['SUBMITTED', 'VERIFIED'], to: 'SAME' },
  VERIFY: { from: ['SUBMITTED'], to: 'VERIFIED' },
  REJECT: { from: ['SUBMITTED'], to: 'REJECTED' },
  EXPIRE: { from: ['VERIFIED'], to: 'EXPIRED' },
});

// ------------------------------------------------------------------ 6.8 review (null = no review)
export type ReviewAction = 'PUBLISH' | 'HIDE';
export const reviewMachine = machine<ReviewAction, ReviewStatus>('review', {
  PUBLISH: { from: ['PENDING', 'HIDDEN'], to: 'PUBLISHED' },
  HIDE: { from: ['PENDING', 'PUBLISHED'], to: 'HIDDEN' },
});
