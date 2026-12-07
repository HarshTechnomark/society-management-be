import { z } from 'zod';
import {
  AGENDA_TEMPLATES,
  ATTENDEE_CAPACITIES,
  LIMITS,
  MEETING_MODES,
  MEETING_STATUSES,
  MEETING_TYPES,
  RSVPS,
} from './governance.constants';
import {
  csvEnum,
  description,
  financialYear,
  httpsUrl,
  id,
  ids,
  instant,
  page,
  q,
  qid,
  reason,
  sortBy,
  text,
  title,
  version,
  ymd,
} from './governance.validation';

/** Part 22.1 schemas: meetings, notice, agenda, invitees, RSVP (8.2, 8.3). */
export {
  idParam,
  itemParam,
  attendeeParam,
  versionOnly,
  versionReason,
  empty,
  pageOnly,
  proxyAppoint,
} from './governance.validation';

const venue = text(LIMITS.venueMin, LIMITS.venueMax);
export const meetingList = z
  .object({
    status: csvEnum(MEETING_STATUSES).optional(),
    meetingType: csvEnum(MEETING_TYPES).optional(),
    financialYear: financialYear.optional(),
    from: ymd.optional(),
    to: ymd.optional(),
    q: q.optional(),
    sortBy: sortBy(['scheduledStartAt', 'meetingNo', 'status'] as const),
    ...page,
  })
  .strict();
const meetingFields = {
  title,
  description,
  mode: z.enum(MEETING_MODES),
  venue: venue.nullable().optional(),
  onlineLink: httpsUrl.nullable().optional(),
  scheduledStartAt: instant,
  scheduledEndAt: instant.nullable().optional(),
};
const endAfterStart = (v: { scheduledStartAt?: Date; scheduledEndAt?: Date | null }) =>
  !v.scheduledStartAt || !v.scheduledEndAt || v.scheduledEndAt > v.scheduledStartAt;
export const meetingCreate = z
  .object({
    meetingType: z.enum(MEETING_TYPES),
    ...meetingFields,
    agendaTemplate: z.enum(AGENDA_TEMPLATES).default('NONE'),
    inviteeUserIds: ids(1, LIMITS.inviteesMax).optional(),
  })
  .strict()
  .refine(endAfterStart, { message: 'The end must be after the start', path: ['scheduledEndAt'] })
  .refine(v => v.agendaTemplate === 'NONE' || v.meetingType === 'AGM', {
    message: 'The standard agenda is for an AGM only',
    path: ['agendaTemplate'],
  })
  .refine(v => v.meetingType !== 'SUB_COMMITTEE' || !!v.inviteeUserIds?.length, {
    message: 'A sub-committee meeting needs invitees',
    path: ['inviteeUserIds'],
  });
export const meetingPatch = z
  .object({
    version,
    title: title.optional(),
    description,
    mode: meetingFields.mode.optional(),
    venue: meetingFields.venue,
    onlineLink: meetingFields.onlineLink,
    scheduledStartAt: instant.optional(),
    scheduledEndAt: meetingFields.scheduledEndAt,
  })
  .strict()
  .refine(endAfterStart, { message: 'The end must be after the start', path: ['scheduledEndAt'] });
export const meetingDelete = z.object({ version }).strict();
export const meetingPublish = z
  .object({ version, shortNoticeReason: text(LIMITS.reasonMin, LIMITS.reasonMax).optional() })
  .strict();
export const meetingCancel = z.object({ version, reason }).strict();

// ------------------------------------------------------------------ agenda (8.3)
const agendaFields = {
  title: text(LIMITS.titleMin, LIMITS.agendaTitleMax),
  description: z.string().trim().max(LIMITS.agendaDescriptionMax).nullable().optional(),
  presenterUserId: id.nullable().optional(),
  requiresResolution: z.boolean().optional(),
  resolutionKind: z.enum(['ORDINARY', 'SPECIAL']).nullable().optional(),
  draftResolutionText: z.string().trim().max(LIMITS.draftResolutionMax).nullable().optional(),
  attachmentFileIds: ids(0, LIMITS.attachmentsMax).optional(),
  durationMinutes: z.number().int().min(1).max(LIMITS.durationMax).nullable().optional(),
};
const resolutionNeedsKind = (v: {
  requiresResolution?: boolean;
  resolutionKind?: string | null;
  draftResolutionText?: string | null;
}) => !v.requiresResolution || (!!v.resolutionKind && !!v.draftResolutionText);
export const agendaCreate = z
  .object({ ...agendaFields, seq: z.number().int().min(1).max(LIMITS.agendaItemsMax).optional() })
  .strict()
  .refine(resolutionNeedsKind, {
    message: 'A resolution item needs the kind and a draft text',
    path: ['resolutionKind'],
  });
export const agendaPatch = z
  .object({
    version,
    ...Object.fromEntries(Object.entries(agendaFields).map(([k, s]) => [k, s.optional()])),
    notes: z.string().trim().max(LIMITS.agendaDescriptionMax).nullable().optional(),
    outcome: z.enum(['PENDING', 'DISCUSSED', 'RESOLVED', 'DEFERRED', 'NOT_TAKEN']).optional(),
  })
  .strict();
export const agendaDelete = z.object({ version }).strict();
export const agendaReorder = z.object({ itemIds: ids(1, LIMITS.agendaItemsMax) }).strict();

// ------------------------------------------------------------------ invitees and RSVP (8.3)
export const attendeesAdd = z
  .object({ userIds: ids(1, LIMITS.inviteesMax), capacity: z.enum(ATTENDEE_CAPACITIES).optional() })
  .strict();
export const rsvp = z
  .object({ rsvp: z.enum(RSVPS.filter(r => r !== 'PENDING') as ['YES', 'NO', 'MAYBE']) })
  .strict();
export const myMeetingList = z
  .object({
    status: csvEnum(['PUBLISHED', 'IN_PROGRESS', 'CLOSED', 'ADJOURNED', 'CANCELLED'] as const).optional(),
    ...page,
  })
  .strict();

/** README 3.1 people picker: eligible people (user ids) for a proxy holder, proposer or seconder. */
export const peoplePicker = z
  .object({
    purpose: z.enum(['MEETING_PROXY', 'POLL_PROXY', 'ELECTION_PROXY', 'ELECTION_SPONSOR']),
    refId: z.coerce.number().int().positive().max(Number.MAX_SAFE_INTEGER),
    q: q.optional(),
    limit: z.coerce.number().int().min(1).max(50).default(20),
  })
  .strict();

/**
 * Admin people picker (`GET /governance/people`, README 3.1). MEETING_INVITEE (default; invitees, presenters, action-item owners): ACTIVE
 * members, `meetingId` leaves out people already invited. Paper-nomination sponsors use `GET /elections/:id/sponsors` (22.4).
 */
export const memberPicker = z
  .object({
    purpose: z.enum(['MEETING_INVITEE']).default('MEETING_INVITEE'),
    q: q.optional(),
    meetingId: qid.optional(),
    ...page,
  })
  .strict();
