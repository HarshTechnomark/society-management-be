import { z } from 'zod';
import {
  CHOICE_TYPES,
  LIMITS,
  PASS_RULES,
  POLL_AUDIENCES,
  POLL_KINDS,
  POLL_STATUSES,
  RESULT_VISIBILITIES,
  ROLL_STATES,
} from './governance.constants';
import {
  csvEnum,
  description,
  id,
  ids,
  instant,
  page,
  paise,
  q,
  reason,
  sortBy,
  text,
  title,
  version,
} from './governance.validation';

/** Part 22.3 schemas: polls, roll, results, ballots, poll proxies (8.6). Cross-field rules (BR-22-41..44) are re-checked by the service. */
export {
  idParam,
  voteParam,
  versionOnly,
  reasonBody,
  empty,
  proxyAppoint,
  proxyVerify,
} from './governance.validation';

const option = z
  .object({
    label: text(1, LIMITS.optionLabelMax),
    isAbstain: z.boolean().optional(),
    isPassOption: z.boolean().optional(),
  })
  .strict();
const eligibilityRules = z
  .object({ duesCleared: z.boolean(), maxDuesPaise: paise(LIMITS.maxDuesPaise) })
  .strict();
const pollFields = {
  title,
  description,
  pollKind: z.enum(POLL_KINDS),
  choiceType: z.enum(CHOICE_TYPES),
  minChoices: z.number().int().min(1).max(LIMITS.pollOptionsMax).optional(),
  maxChoices: z.number().int().min(1).max(LIMITS.pollOptionsMax).optional(),
  // T22-23 / section 12: the 2–20 count is a business rule (`422 POLL_OPTIONS_INVALID` from `pollOptionProblems`); the schema keeps
  // only a hard bound on the array size.
  options: z
    .array(option)
    .min(1)
    .max(LIMITS.pollOptionsMax * 2),
  audience: z.enum(POLL_AUDIENCES),
  buildingIds: ids(1, LIMITS.buildingIdsMax).nullable().optional(),
  voteBasis: z.enum(['UNIT', 'MEMBER']).optional(),
  isAnonymous: z.boolean(),
  allowVoteChange: z.boolean(),
  resultVisibility: z.enum(RESULT_VISIBILITIES),
  eligibilityRules: eligibilityRules.nullable().optional(),
  passRule: z.enum(PASS_RULES),
  minParticipationBp: z.number().int().min(1).max(10_000).nullable().optional(),
  opensAt: instant,
  closesAt: instant,
  meetingId: id.optional(),
  agendaItemId: id.optional(),
};
/** Create defaults (8.6); PATCH uses the bare fields so it never injects a default (zod 4 applies `.default()` under `.optional()`). */
export const pollCreate = z
  .object({
    ...pollFields,
    pollKind: pollFields.pollKind.default('INFORMAL'),
    isAnonymous: pollFields.isAnonymous.default(false),
    allowVoteChange: pollFields.allowVoteChange.default(false),
    resultVisibility: pollFields.resultVisibility.default('AFTER_CLOSE'),
    passRule: pollFields.passRule.default('NONE'),
  })
  .strict()
  .refine(v => (v.meetingId === undefined) === (v.agendaItemId === undefined), {
    message: 'meetingId and agendaItemId go together',
    path: ['agendaItemId'],
  })
  .refine(v => v.audience !== 'COMMITTEE' || !v.buildingIds?.length, {
    message: 'A committee poll has no building filter',
    path: ['buildingIds'],
  })
  .refine(v => v.closesAt > v.opensAt, { message: 'Close after the opening', path: ['closesAt'] });
/** DRAFT only; every field optional; `options` replaces the whole list. */
export const pollPatch = z
  .object({
    version,
    ...Object.fromEntries(Object.entries(pollFields).map(([k, s]) => [k, (s as z.ZodTypeAny).optional()])),
  })
  .strict();
export const pollClose = z.object({ version, reason: reason.optional() }).strict();
export const pollList = z
  .object({
    status: csvEnum(POLL_STATUSES).optional(),
    pollKind: z.enum(POLL_KINDS).optional(),
    meetingId: z.coerce.number().int().positive().optional(),
    q: q.optional(),
    sortBy: sortBy(['opensAt', 'closesAt', 'createdAt'] as const),
    ...page,
  })
  .strict();
export const rollList = z
  .object({ state: csvEnum(ROLL_STATES).optional(), q: q.optional(), ...page })
  .strict();
export const myPollList = z
  .object({ status: csvEnum(['SCHEDULED', 'OPEN', 'CLOSED', 'CLOSED_INVALID'] as const).optional(), ...page })
  .strict();
/** BR-22-45 / 8.6 ballot: 1 option for SINGLE, `min`–`max` distinct for MULTIPLE (checked against the poll by the service). */
export const ballot = z
  .object({
    optionIds: ids(1, LIMITS.pollOptionsMax),
    /** A verified proxy holder votes for the principal's roll row (separate ballot, `castChannel = 'PROXY'`). */
    onBehalfOfVoteId: id.optional(),
    /** Ask for a vote change explicitly; on a poll that does not allow it the answer is `409 POLL_VOTE_CHANGE_NOT_ALLOWED`. */
    change: z.boolean().optional(),
  })
  .strict();
