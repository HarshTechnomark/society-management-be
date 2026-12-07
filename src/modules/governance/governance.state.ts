import { ConflictError } from '../../utils/errors';
import {
  ERR,
  type ActionStatus,
  type CandidateStatus,
  type ElectionStatus,
  type MeetingStatus,
  type MinutesStatus,
  type PollStatus,
  type ProxyStatus,
} from './governance.constants';

/**
 * State machines of section 6. `canTransition(machine, from, to)` and `assertTransition` (→ `409 INVALID_STATE`, or the given code). Services
 * call `assertTransition` before every status change; the tables below are the single source and are unit tested.
 */
type Table<S extends string> = Readonly<Record<S, readonly S[]>>;

/** 6.1 (PUBLISHED → PUBLISHED is a reschedule or agenda change; DRAFT deletion is a soft delete, not a status). */
export const MEETING: Table<MeetingStatus> = {
  DRAFT: ['PUBLISHED'],
  PUBLISHED: ['PUBLISHED', 'CANCELLED', 'IN_PROGRESS'],
  IN_PROGRESS: ['CLOSED', 'ADJOURNED'],
  CLOSED: [],
  ADJOURNED: [],
  CANCELLED: [],
};
/** 6.2 (APPROVED → APPROVED is an erratum). */
export const MINUTES: Table<MinutesStatus> = {
  NOT_STARTED: ['DRAFT'],
  DRAFT: ['DRAFT', 'IN_APPROVAL'],
  IN_APPROVAL: ['APPROVED', 'DRAFT'],
  APPROVED: ['APPROVED'],
};
/** 6.3 (same on attendees, poll roll and election roll). */
export const PROXY: Table<ProxyStatus> = {
  NONE: ['PENDING_VERIFICATION'],
  REJECTED: ['PENDING_VERIFICATION'],
  VOID: ['PENDING_VERIFICATION'],
  PENDING_VERIFICATION: ['VERIFIED', 'REJECTED', 'VOID'],
  VERIFIED: ['VOID'],
};
/** 6.4 */
export const ACTION: Table<ActionStatus> = {
  OPEN: ['IN_PROGRESS', 'DONE', 'CANCELLED'],
  IN_PROGRESS: ['DONE', 'CANCELLED'],
  DONE: ['OPEN'],
  CANCELLED: [],
};
/** 6.5 */
export const POLL: Table<PollStatus> = {
  DRAFT: ['SCHEDULED', 'OPEN'],
  SCHEDULED: ['OPEN', 'CANCELLED'],
  OPEN: ['CLOSED', 'CLOSED_INVALID', 'CANCELLED'],
  CLOSED: [],
  CLOSED_INVALID: [],
  CANCELLED: [],
};
/** 6.6 */
export const ELECTION: Table<ElectionStatus> = {
  DRAFT: ['ANNOUNCED', 'CANCELLED'],
  ANNOUNCED: ['NOMINATIONS_OPEN', 'CANCELLED'],
  NOMINATIONS_OPEN: ['SCRUTINY', 'CANCELLED'],
  SCRUTINY: ['WITHDRAWAL', 'CANCELLED'],
  WITHDRAWAL: ['POLLING', 'COUNTING', 'CANCELLED'],
  POLLING: ['COUNTING', 'CANCELLED'],
  COUNTING: ['RESULTS_DECLARED', 'CANCELLED'],
  RESULTS_DECLARED: [],
  CANCELLED: [],
};
/** 6.7 */
export const NOMINATION: Table<CandidateStatus> = {
  SUBMITTED: ['ACCEPTED', 'REJECTED', 'WITHDRAWN'],
  ACCEPTED: ['ELECTED', 'NOT_ELECTED', 'WITHDRAWN'],
  REJECTED: [],
  WITHDRAWN: [],
  ELECTED: [],
  NOT_ELECTED: [],
};

export const MACHINES = {
  meeting: MEETING,
  minutes: MINUTES,
  proxy: PROXY,
  action: ACTION,
  poll: POLL,
  election: ELECTION,
  nomination: NOMINATION,
} as const;
export type MachineName = keyof typeof MACHINES;

export function canTransition(machine: MachineName, from: string, to: string): boolean {
  const t = MACHINES[machine] as Readonly<Record<string, readonly string[]>>;
  return (t[from] ?? []).includes(to);
}
/** `409 INVALID_STATE` (or `code`, e.g. `ACTION_ITEM_CLOSED`) unless the move is in the table. */
export function assertTransition(
  machine: MachineName,
  from: string,
  to: string,
  code: string = ERR.invalidState,
): void {
  if (!canTransition(machine, from, to))
    throw new ConflictError(
      code,
      `This ${machine === 'action' ? 'action item' : machine} cannot go from ${from} to ${to}`,
    );
}
/** BR-22-55: RESULTS_DECLARED and CANCELLED are finished. */
export const electionFinished = (s: ElectionStatus): boolean => s === 'RESULTS_DECLARED' || s === 'CANCELLED';
