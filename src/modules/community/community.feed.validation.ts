import { z } from 'zod';
import {
  LIMITS,
  POST_CATEGORIES,
  REACTIONS,
  REPORT_REASONS,
  REPORT_TARGETS,
  SANCTION_REASONS,
  SANCTION_TYPES,
} from './community.constants';
import {
  cursorQuery,
  id,
  note,
  pageQuery,
  photoIds,
  searchText,
  unitId,
  version,
} from './community.validation';

/** Part A Zod schemas (8.3-8.12). Every object is `.strict()`. */

const body = (max: number, min: number) =>
  z
    .string('Enter the text')
    .trim()
    .min(min, min ? `Write at least ${min} character${min === 1 ? '' : 's'}` : undefined)
    .max(max, `Write at most ${max} characters`);

// ------------------------------------------------------------------ posts (8.3-8.5)
export const feedQuery = z
  .object({
    scope: z.enum(['FEED', 'GROUP', 'MINE']).default('FEED'),
    groupId: id.optional(),
    category: z.enum(POST_CATEGORIES).optional(),
    q: searchText.optional(),
    status: z.enum(['PUBLISHED', 'PENDING_REVIEW', 'HIDDEN', 'REMOVED']).optional(),
    ...cursorQuery(100),
  })
  .strict()
  .superRefine((v, c) => {
    if (v.scope === 'GROUP' && !v.groupId)
      c.addIssue({ code: 'custom', path: ['groupId'], message: 'Choose a group' });
  });

export const postCreate = z
  .object({
    body: body(LIMITS.postBodyMax, 0).default(''),
    category: z.enum(POST_CATEGORIES).default('GENERAL'),
    groupId: id.optional(),
    unitId,
    photoFileIds: photoIds(LIMITS.postPhotosMax).default([]),
  })
  .strict()
  .superRefine((v, c) => {
    if (!v.body && !v.photoFileIds.length)
      c.addIssue({ code: 'custom', path: ['body'], message: 'Write something or add a photo' });
  });

export const postPatch = z
  .object({
    version,
    body: body(LIMITS.postBodyMax, 0).optional(),
    category: z.enum(POST_CATEGORIES).optional(),
    photoFileIds: photoIds(LIMITS.postPhotosMax).optional(),
    notifyOnComments: z.boolean().optional(),
  })
  .strict();

// ------------------------------------------------------------------ comments (8.6)
export const commentsQuery = z.object({ parentId: id.optional(), ...cursorQuery(50) }).strict();
export const commentCreate = z
  .object({
    body: body(LIMITS.commentBodyMax, 1),
    parentCommentId: id.optional(),
    unitId,
  })
  .strict();

// ------------------------------------------------------------------ reactions (8.7)
export const reactionBody = z.object({ reaction: z.enum(REACTIONS) }).strict();

// ------------------------------------------------------------------ reports and blocks (8.8, 8.9)
export const reportCreate = z
  .object({
    targetType: z.enum(REPORT_TARGETS),
    targetId: id,
    reasonCode: z.enum(REPORT_REASONS),
    details: z
      .string()
      .trim()
      .max(LIMITS.reportDetailsMax, `Write at most ${LIMITS.reportDetailsMax} characters`)
      .optional(),
    unitId,
  })
  .strict();
export const userIdParam = z.object({ userId: id }).strict();

// ------------------------------------------------------------------ moderation (8.10, 8.11)
export const modReportsQuery = z
  .object({
    targetType: z.enum(REPORT_TARGETS).optional(),
    reason: z.enum(REPORT_REASONS).optional(),
    sortBy: z.enum(['lastReportedAt', 'reportCount', 'createdAt']).default('lastReportedAt'),
    ...pageQuery,
  })
  .strict();
/** D7 adds LOST_FOUND to the pending filter. */
export const PENDING_TARGETS = ['POST', 'COMMENT', 'LISTING', 'GROUP', 'EVENT', 'LOST_FOUND'] as const;
export const modPendingQuery = z
  .object({
    targetType: z.enum(PENDING_TARGETS).optional(),
    sortBy: z.enum(['createdAt']).default('createdAt'),
    ...pageQuery,
  })
  .strict();

export const MOD_TARGETS = ['posts', 'comments', 'listings', 'lost-found', 'groups'] as const;
export type ModTarget = (typeof MOD_TARGETS)[number];
export const MOD_ACTIONS = ['hide', 'restore', 'remove', 'approve', 'reject'] as const;
export type ModAction = (typeof MOD_ACTIONS)[number];
/** Path params of `/moderation/:targetType/:id/<action>`; a bad `targetType` is `404 NOT_FOUND` (checked by the service, not here). */
export const modTargetParams = z.object({ targetType: z.string().max(20), id }).strict();
export const modActionBody = z.object({ note: note.optional(), version: version.optional() }).strict();
export const postFlagBody = z.object({ version: version.optional() }).strict();
export const dismissBody = z
  .object({ targetType: z.enum(REPORT_TARGETS), targetId: id, note: note.optional() })
  .strict();

// ------------------------------------------------------------------ sanctions (8.12)
export const sanctionsQuery = z
  .object({
    userId: id.optional(),
    sanctionType: z.enum(SANCTION_TYPES).optional(),
    status: z.enum(['ACTIVE', 'LIFTED', 'EXPIRED']).optional(),
    sortBy: z.enum(['createdAt', 'endsAt']).default('createdAt'),
    ...pageQuery,
  })
  .strict();
export const sanctionCreate = z
  .object({
    userId: id,
    sanctionType: z.enum(SANCTION_TYPES),
    reasonCode: z.enum(SANCTION_REASONS),
    note,
    endsAt: z.iso.datetime({ offset: true, message: 'Enter an ISO date and time' }).nullable().optional(),
    sourceReportId: id.optional(),
  })
  .strict();
export const liftBody = z.object({ note }).strict();
