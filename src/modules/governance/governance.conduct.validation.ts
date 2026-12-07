import { z } from 'zod';
import {
  ACTION_STATUSES,
  ATTENDANCE_MARKS,
  ATTENDANCE_MODES,
  LIMITS,
  LINKED_ENTITY_TYPES,
  RESOLUTION_KINDS,
  RESOLUTION_STATUSES,
} from './governance.constants';
import {
  bool,
  csvEnum,
  financialYear,
  id,
  instant,
  optText,
  page,
  paise,
  q,
  qid,
  reason,
  sortBy,
  text,
  version,
  ymd,
} from './governance.validation';

/** Part 22.2 schemas: conduct, attendance, check-in, resolutions, minutes, action items (8.2 run routes, 8.3, 8.4, 8.5). */
export {
  idParam,
  attendeeParam,
  versionOnly,
  versionReason,
  reasonBody,
  empty,
  proxyAppoint,
  proxyVerify,
} from './governance.validation';

export const meetingAdjourn = z.object({ version, reason, newStartAt: instant }).strict();
export const attendance = z
  .object({
    marks: z
      .array(
        z
          .object({
            attendeeId: id,
            attendance: z.enum(ATTENDANCE_MARKS),
            attendanceMode: z.enum(ATTENDANCE_MODES).optional(),
          })
          .strict(),
      )
      .min(1)
      .max(LIMITS.attendanceMarksMax)
      .refine(a => new Set(a.map(m => m.attendeeId)).size === a.length, 'Each attendee once'),
  })
  .strict();
export const checkIn = z.object({ token: z.string().trim().min(1).max(200) }).strict();

// ------------------------------------------------------------------ resolutions (8.4)
const votes = z.number().int().min(0).max(1_000_000);
export const resolutionCreate = z
  .object({
    agendaItemId: id.optional(),
    resolutionKind: z.enum(RESOLUTION_KINDS),
    text: text(LIMITS.resolutionTextMin, LIMITS.resolutionTextMax),
    proposerAttendeeId: id.optional(),
    seconderAttendeeId: id.optional(),
    voteSource: z.enum(['MANUAL', 'POLL']).default('MANUAL'),
    votesFor: votes.optional(),
    votesAgainst: votes.optional(),
    votesAbstain: votes.optional(),
    pollId: id.optional(),
    castingVote: z.enum(['FOR', 'AGAINST']).optional(),
  })
  .strict()
  .refine(v => !v.proposerAttendeeId || v.proposerAttendeeId !== v.seconderAttendeeId, {
    message: 'The proposer and the seconder must be different people',
    path: ['seconderAttendeeId'],
  })
  .refine(
    v =>
      v.voteSource === 'POLL'
        ? !!v.pollId &&
          v.votesFor === undefined &&
          v.votesAgainst === undefined &&
          v.votesAbstain === undefined
        : v.pollId === undefined && v.votesFor !== undefined && v.votesAgainst !== undefined,
    { message: 'MANUAL needs the vote counts; POLL needs pollId and no counts', path: ['voteSource'] },
  );
export const resolutionPatch = z
  .object({
    version,
    text: text(LIMITS.resolutionTextMin, LIMITS.resolutionTextMax).optional(),
    votesFor: votes.optional(),
    votesAgainst: votes.optional(),
    votesAbstain: votes.optional(),
    proposerAttendeeId: id.nullable().optional(),
    seconderAttendeeId: id.nullable().optional(),
    castingVote: z.enum(['FOR', 'AGAINST']).nullable().optional(),
  })
  .strict();
export const resolutionLink = z
  .object({
    linkedEntityType: z.enum(LINKED_ENTITY_TYPES),
    linkedEntityId: id,
    amountPaise: paise(LIMITS.amountMaxPaise).optional(),
  })
  .strict();
export const resolutionList = z
  .object({
    meetingId: qid.optional(),
    status: csvEnum(RESOLUTION_STATUSES).optional(),
    financialYear: financialYear.optional(),
    kind: z.enum(RESOLUTION_KINDS).optional(),
    q: q.optional(),
    sortBy: sortBy(['decidedAt', 'resolutionNo'] as const),
    ...page,
  })
  .strict();

// ------------------------------------------------------------------ minutes (8.5)
export const minutesGenerate = z.object({ replace: z.boolean().optional() }).strict();
export const minutesSave = z.object({ version, minutesText: text(1, LIMITS.minutesMax) }).strict();
export const erratum = z.object({ text: text(1, LIMITS.erratumMax) }).strict();

// ------------------------------------------------------------------ action items (8.5)
export const actionCreate = z
  .object({
    title: text(LIMITS.titleMin, LIMITS.agendaTitleMax),
    ownerUserId: id,
    dueDate: ymd,
    parentItemId: id.optional(),
  })
  .strict();
export const actionPatch = z
  .object({
    version,
    title: text(LIMITS.titleMin, LIMITS.agendaTitleMax).optional(),
    ownerUserId: id.optional(),
    dueDate: ymd.optional(),
    note: optText(LIMITS.completionNoteMax),
    /** 6.4 OPEN → IN_PROGRESS without a note (the FE "Start" button); owner or editor (README I5). */
    status: z.literal('IN_PROGRESS').optional(),
  })
  .strict();
export const actionComplete = z
  .object({ version, completionNote: optText(LIMITS.completionNoteMax) })
  .strict();
export const actionList = z
  .object({
    status: csvEnum(ACTION_STATUSES).optional(),
    ownerUserId: qid.optional(),
    meetingId: qid.optional(),
    overdue: bool.optional(),
    sortBy: sortBy(['dueDate', 'createdAt'] as const),
    ...page,
  })
  .strict();
export const myActionList = z
  .object({ status: csvEnum(ACTION_STATUSES).optional(), overdue: bool.optional(), ...page })
  .strict();
