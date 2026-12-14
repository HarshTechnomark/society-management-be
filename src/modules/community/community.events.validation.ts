import { z } from 'zod';
import {
  EVENT_AUDIENCES,
  EVENT_CATEGORIES,
  EVENT_STATUSES,
  FEE_MODES,
  LIMITS,
  RSVP_STATUSES,
  VENUE_TYPES,
} from './community.constants';
import { cursorQuery, id, note, pageQuery, version } from './community.validation';

/** PART B Zod schemas (8.13–8.19). Every object is `.strict()`; cross-field rules are `superRefine` (400 VALIDATION_FAILED). */

const iso = z.iso
  .datetime({ offset: true, message: 'Use an ISO 8601 date and time' })
  .transform(s => new Date(s));
const ymd = z.iso.date('Use YYYY-MM-DD');
const ymdQuery = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Use YYYY-MM-DD');
const intId = z.number('Enter a number').int('Enter a whole number').positive('Enter a valid id');

export const eventIdParam = z.object({ id }).strict();
export const rsvpIdParam = z.object({ id, rsvpId: id }).strict();

// ------------------------------------------------------------------ 8.13 list
export const listEventsQuery = z
  .object({
    view: z.enum(['UPCOMING', 'PAST', 'MINE', 'ALL']).default('UPCOMING'),
    status: z.enum(EVENT_STATUSES).optional(),
    category: z.enum(EVENT_CATEGORIES).optional(),
    groupId: id.optional(),
    from: ymdQuery.optional(),
    to: ymdQuery.optional(),
    sortBy: z.enum(['startAt', 'createdAt']).default('startAt'),
    sortDir: z.enum(['asc', 'desc']).optional(),
    ...pageQuery,
  })
  .strict()
  .superRefine((q, c) => {
    if (q.status && q.view !== 'ALL')
      c.addIssue({ code: 'custom', path: ['status'], message: 'Use status only with view ALL' });
    if (q.from && q.to) {
      if (q.from > q.to) c.addIssue({ code: 'custom', path: ['to'], message: 'Must be on or after from' });
      const days = (Date.parse(q.to) - Date.parse(q.from)) / 86_400_000;
      if (days > 366) c.addIssue({ code: 'custom', path: ['to'], message: 'Choose at most 366 days' });
    }
  });

// ------------------------------------------------------------------ 8.14 create, 8.15 patch
const fields = {
  title: z.string().trim().min(3, 'Write at least 3 characters').max(120, 'Write at most 120 characters'),
  description: z.string().trim().max(5000, 'Write at most 5000 characters'),
  category: z.enum(EVENT_CATEGORIES),
  startAt: iso,
  endAt: iso,
  venueType: z.enum(VENUE_TYPES),
  locationNodeId: intId.nullable(),
  bookingId: intId.nullable(),
  venueText: z.string().trim().max(160, 'Write at most 160 characters').nullable(),
  capacity: z.number().int().min(1, 'At least 1').max(5000, 'At most 5000').nullable(),
  maxGuestsPerRsvp: z.number().int().min(0).max(10, 'At most 10'),
  allowWaitlist: z.boolean(),
  rsvpDeadlineAt: iso.nullable(),
  feeMode: z.enum(FEE_MODES),
  collectionId: intId.nullable(),
  feePerHeadPaise: z.number().int().min(100, 'At least ₹1').max(5_000_000, 'At most ₹50,000').nullable(),
  feeDueDate: ymd.nullable(),
  coverFileId: intId.nullable(),
};

/** Venue and fee field combinations (BR-26-30, 34) of a body; `partial` for PATCH bodies (only the fields sent are checked). */
function venueFeeRules(b: Record<string, any>, c: z.RefinementCtx, partial: boolean): void {
  const need = (cond: boolean, path: string, message: string) => {
    if (cond) c.addIssue({ code: 'custom', path: [path], message });
  };
  if (!partial || b.venueType !== undefined) {
    need(b.venueType === 'LOCATION' && !b.locationNodeId, 'locationNodeId', 'Choose a location');
    need(b.venueType === 'BOOKING' && !b.bookingId, 'bookingId', 'Choose a booking');
    need(
      b.venueType === 'CUSTOM' && (!b.venueText || b.venueText.length < 3),
      'venueText',
      'Write at least 3 characters',
    );
    need(b.venueType !== 'LOCATION' && !!b.locationNodeId, 'locationNodeId', 'Only for venue type LOCATION');
    need(b.venueType !== 'BOOKING' && !!b.bookingId, 'bookingId', 'Only for venue type BOOKING');
  } else {
    need(b.locationNodeId !== undefined, 'locationNodeId', 'Send venueType with the venue');
    need(b.bookingId !== undefined, 'bookingId', 'Send venueType with the venue');
  }
  if (!partial || b.feeMode !== undefined) {
    const mode = b.feeMode ?? 'NONE';
    need(mode === 'COLLECTION' && !b.collectionId, 'collectionId', 'Choose a collection');
    need(mode === 'PER_HEAD' && !b.feePerHeadPaise, 'feePerHeadPaise', 'Enter the fee per head');
    need(mode === 'PER_HEAD' && !b.feeDueDate, 'feeDueDate', 'Enter the due date');
    need(mode !== 'COLLECTION' && !!b.collectionId, 'collectionId', 'Only for fee mode COLLECTION');
    need(mode !== 'PER_HEAD' && !!b.feePerHeadPaise, 'feePerHeadPaise', 'Only for fee mode PER_HEAD');
    need(mode !== 'PER_HEAD' && !!b.feeDueDate, 'feeDueDate', 'Only for fee mode PER_HEAD');
  } else {
    for (const f of ['collectionId', 'feePerHeadPaise', 'feeDueDate'])
      need(b[f] !== undefined, f, 'Send feeMode with the fee');
  }
}

export const createEventBody = z
  .object({
    title: fields.title,
    description: fields.description.optional(),
    category: fields.category,
    startAt: fields.startAt,
    endAt: fields.endAt,
    venueType: fields.venueType,
    locationNodeId: fields.locationNodeId.optional(),
    bookingId: fields.bookingId.optional(),
    venueText: fields.venueText.optional(),
    audience: z.enum(EVENT_AUDIENCES).default('ALL'),
    buildingId: intId.nullable().optional(),
    groupId: intId.nullable().optional(),
    capacity: fields.capacity.optional(),
    maxGuestsPerRsvp: fields.maxGuestsPerRsvp.default(4),
    allowWaitlist: fields.allowWaitlist.default(true),
    rsvpDeadlineAt: fields.rsvpDeadlineAt.optional(),
    feeMode: fields.feeMode.default('NONE'),
    collectionId: fields.collectionId.optional(),
    feePerHeadPaise: fields.feePerHeadPaise.optional(),
    feeDueDate: fields.feeDueDate.optional(),
    coverFileId: fields.coverFileId.optional(),
    unitId: intId.optional(),
  })
  .strict()
  .superRefine((b, c) => {
    venueFeeRules(b, c, false);
    if ((b.audience === 'BUILDING') !== !!b.buildingId)
      c.addIssue({
        code: 'custom',
        path: ['buildingId'],
        message: b.audience === 'BUILDING' ? 'Choose a building' : 'Only for audience BUILDING',
      });
    if ((b.audience === 'GROUP') !== !!b.groupId)
      c.addIssue({
        code: 'custom',
        path: ['groupId'],
        message: b.audience === 'GROUP' ? 'Choose a group' : 'Only for audience GROUP',
      });
  });
export type CreateEventBody = z.infer<typeof createEventBody>;

export const patchEventBody = z
  .object({
    version,
    title: fields.title.optional(),
    description: fields.description.optional(),
    category: fields.category.optional(),
    startAt: fields.startAt.optional(),
    endAt: fields.endAt.optional(),
    venueType: fields.venueType.optional(),
    locationNodeId: fields.locationNodeId.optional(),
    bookingId: fields.bookingId.optional(),
    venueText: fields.venueText.optional(),
    capacity: fields.capacity.optional(),
    maxGuestsPerRsvp: fields.maxGuestsPerRsvp.optional(),
    allowWaitlist: fields.allowWaitlist.optional(),
    rsvpDeadlineAt: fields.rsvpDeadlineAt.optional(),
    feeMode: fields.feeMode.optional(),
    collectionId: fields.collectionId.optional(),
    feePerHeadPaise: fields.feePerHeadPaise.optional(),
    feeDueDate: fields.feeDueDate.optional(),
    coverFileId: fields.coverFileId.optional(),
  })
  .strict()
  .superRefine((b, c) => venueFeeRules(b, c, true));
export type PatchEventBody = z.infer<typeof patchEventBody>;

// ------------------------------------------------------------------ 8.16 state routes (D12: version required)
export const versionBody = z.object({ version }).strict();
export const rejectBody = z.object({ version, note }).strict();
export const cancelBody = z.object({ version, reason: note }).strict();

// ------------------------------------------------------------------ 8.17 RSVP
export const rsvpBody = z
  .object({
    status: z.enum(['GOING', 'MAYBE', 'NOT_GOING']),
    guestCount: z.number().int().min(0).max(10, 'At most 10').default(0),
    note: z.string().trim().max(200, 'Write at most 200 characters').nullable().optional(),
    unitId: intId.optional(),
  })
  .strict();
export type RsvpBody = z.infer<typeof rsvpBody>;

// ------------------------------------------------------------------ 8.18 attendees
export const listRsvpsQuery = z
  .object({
    status: z.enum(RSVP_STATUSES).optional(),
    sortBy: z.enum(['respondedAt', 'waitlistedAt', 'unitLabel']).default('respondedAt'),
    sortDir: z.enum(['asc', 'desc']).default('asc'),
    ...pageQuery,
  })
  .strict();
export const cancelRsvpBody = z
  .object({
    reason: z.string().trim().min(5, 'Write at least 5 characters').max(200, 'Write at most 200 characters'),
    version: version.optional(),
  })
  .strict();

// ------------------------------------------------------------------ 8.19 gallery
export const listPhotosQuery = z.object({ ...cursorQuery(50) }).strict();
export const addPhotosBody = z
  .object({
    photoFileIds: z
      .array(intId, 'Send a list of photo ids')
      .min(1, 'Add at least 1 photo')
      .max(LIMITS.galleryPhotosMax, `Add at most ${LIMITS.galleryPhotosMax} photos`)
      .refine(a => new Set(a).size === a.length, 'Photos must be different'),
    caption: z
      .string()
      .max(LIMITS.galleryCaptionMax, `Write at most ${LIMITS.galleryCaptionMax} characters`)
      .optional(),
  })
  .strict();
