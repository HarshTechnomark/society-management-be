import { z } from 'zod';
import {
  CONTACT_MODES,
  GROUP_CATEGORIES,
  GROUP_STATUSES,
  ITEM_CONDITIONS,
  JOIN_POLICIES,
  LIMITS,
  LISTING_CATEGORIES,
  LISTING_STATUSES,
  LISTING_TYPES,
  LOST_FOUND_CATEGORIES,
  LOST_FOUND_KINDS,
  LOST_FOUND_STATUSES,
  MEMBER_STATUSES,
} from './community.constants';
import { id, pageQuery, photoIds, qBool, qInt, searchText, unitId, version } from './community.validation';

/**
 * Part C Zod schemas (8.20 listings, 8.21 groups, 8.22 lost and found). Every schema is `.strict()`. Rules that need the stored row
 * (price rules of a PATCH, `heldAtDesk` of an item whose kind is stored) are checked again in the services.
 */
const text = (min: number, max: number, label = 'text') =>
  z
    .string()
    .trim()
    .min(min, `Write at least ${min} characters`)
    .max(max, `Write at most ${max} characters in the ${label}`);
const price = z
  .number()
  .int('Enter the amount in paise')
  .min(100, 'At least ₹1')
  .max(10_000_000, 'At most ₹1,00,000');
const sortDir = z.enum(['asc', 'desc']).optional();

// ------------------------------------------------------------------ listings (8.20)
export const listingListQuery = z
  .object({
    listingType: z.enum(LISTING_TYPES).optional(),
    category: z.enum(LISTING_CATEGORIES).optional(),
    q: searchText.optional(),
    mine: qBool.optional(),
    status: z.enum(LISTING_STATUSES).optional(),
    minPricePaise: qInt(0, 10_000_000).optional(),
    maxPricePaise: qInt(0, 10_000_000).optional(),
    sortBy: z.enum(['publishedAt', 'pricePaise']).default('publishedAt'),
    sortDir,
    ...pageQuery,
  })
  .strict()
  .refine(
    q => q.minPricePaise === undefined || q.maxPricePaise === undefined || q.minPricePaise <= q.maxPricePaise,
    {
      message: 'The minimum price must not be above the maximum',
      path: ['minPricePaise'],
    },
  );

/** BR-26-42: price and condition by listing type (also used for the merged row of a PATCH). */
export function listingTypeIssues(v: {
  listingType: string;
  pricePaise?: number | null;
  itemCondition?: string | null;
  isNegotiable?: boolean | null;
}): { field: string; message: string }[] {
  const out: { field: string; message: string }[] = [];
  const hasPrice = v.pricePaise !== undefined && v.pricePaise !== null;
  const hasCondition = v.itemCondition !== undefined && v.itemCondition !== null;
  if (v.listingType === 'SELL' && !hasPrice) out.push({ field: 'pricePaise', message: 'Enter the price' });
  if (v.listingType === 'FREE' && hasPrice)
    out.push({ field: 'pricePaise', message: 'A free item has no price' });
  if (v.listingType !== 'BUY' && !hasCondition)
    out.push({ field: 'itemCondition', message: 'Choose the condition' });
  if (v.listingType === 'BUY' && hasCondition)
    out.push({ field: 'itemCondition', message: 'A wanted item has no condition' });
  if (v.listingType !== 'SELL' && v.isNegotiable)
    out.push({ field: 'isNegotiable', message: 'Only items for sale can be negotiable' });
  return out;
}
const addIssues = (issues: { field: string; message: string }[], ctx: z.RefinementCtx) => {
  for (const i of issues) ctx.addIssue({ code: 'custom', message: i.message, path: [i.field] });
};

export const listingCreateBody = z
  .object({
    listingType: z.enum(LISTING_TYPES),
    category: z.enum(LISTING_CATEGORIES),
    title: text(LIMITS.listingTitleMin, LIMITS.listingTitleMax, 'title'),
    description: z.string().max(LIMITS.listingDescriptionMax).default(''),
    pricePaise: price.nullable().optional(),
    isNegotiable: z.boolean().default(false),
    itemCondition: z.enum(ITEM_CONDITIONS).nullable().optional(),
    photoFileIds: photoIds(LIMITS.listingPhotosMax).default([]),
    contactMode: z.enum(CONTACT_MODES).default('FLAT_LABEL'),
    unitId,
  })
  .strict()
  .superRefine((v, ctx) => addIssues(listingTypeIssues(v), ctx));

export const listingPatchBody = z
  .object({
    version,
    title: text(LIMITS.listingTitleMin, LIMITS.listingTitleMax, 'title').optional(),
    description: z.string().max(LIMITS.listingDescriptionMax).optional(),
    category: z.enum(LISTING_CATEGORIES).optional(),
    pricePaise: price.nullable().optional(),
    isNegotiable: z.boolean().optional(),
    itemCondition: z.enum(ITEM_CONDITIONS).nullable().optional(),
    photoFileIds: photoIds(LIMITS.listingPhotosMax).optional(),
    contactMode: z.enum(CONTACT_MODES).optional(),
  })
  .strict();

export const versionBody = z.object({ version }).strict();

export const interestBody = z
  .object({
    message: text(3, 200, 'message'),
    shareMobile: z.boolean().default(false),
  })
  .strict();

// ------------------------------------------------------------------ groups (8.21)
export const groupListQuery = z
  .object({
    category: z.enum(GROUP_CATEGORIES).optional(),
    joinPolicy: z.enum(JOIN_POLICIES).optional(),
    mine: qBool.optional(),
    q: searchText.optional(),
    status: z.enum(GROUP_STATUSES).optional(),
    sortBy: z.enum(['name', 'memberCount', 'createdAt']).default('name'),
    sortDir,
    ...pageQuery,
  })
  .strict();

export const groupCreateBody = z
  .object({
    name: text(3, 60, 'name'),
    description: z.string().max(500).default(''),
    category: z.enum(GROUP_CATEGORIES),
    joinPolicy: z.enum(JOIN_POLICIES).default('OPEN'),
    unitId,
  })
  .strict();

export const groupPatchBody = z
  .object({
    version,
    name: text(3, 60, 'name').optional(),
    description: z.string().max(500).optional(),
    category: z.enum(GROUP_CATEGORIES).optional(),
    joinPolicy: z.enum(JOIN_POLICIES).optional(),
  })
  .strict();

export const joinBody = z
  .object({
    message: z.string().trim().max(200).optional(),
    unitId,
  })
  .strict();

export const memberParams = z.object({ id, memberId: id }).strict();

export const memberListQuery = z
  .object({
    status: z.enum(MEMBER_STATUSES).default('ACTIVE'),
    sortBy: z.enum(['joinedAt', 'name']).default('joinedAt'),
    sortDir,
    ...pageQuery,
  })
  .strict();

export const memberRejectBody = z.object({ version, note: z.string().trim().max(200).optional() }).strict();
export const memberRemoveBody = z.object({ version, reason: text(5, 200, 'reason') }).strict();
export const memberPatchBody = z
  .object({
    version,
    role: z.enum(['ADMIN', 'MEMBER']).optional(),
    notifyMuted: z.boolean().optional(),
  })
  .strict()
  .superRefine((v, ctx) => {
    const n = Number(v.role !== undefined) + Number(v.notifyMuted !== undefined);
    if (n !== 1) ctx.addIssue({ code: 'custom', message: 'Send either role or notifyMuted', path: ['role'] });
  });

// ------------------------------------------------------------------ lost and found (8.22)
const LF_DEFAULT_STATUSES = ['OPEN', 'CLAIM_PENDING', 'CLAIM_ACCEPTED'] as const;
export { LF_DEFAULT_STATUSES };

export const lostFoundListQuery = z
  .object({
    kind: z.enum(LOST_FOUND_KINDS).optional(),
    category: z.enum(LOST_FOUND_CATEGORIES).optional(),
    status: z.enum(LOST_FOUND_STATUSES).optional(),
    mine: qBool.optional(),
    heldAtDesk: qBool.optional(),
    q: searchText.optional(),
    sortBy: z.enum(['createdAt', 'happenedOn']).default('createdAt'),
    sortDir,
    ...pageQuery,
  })
  .strict();

const date = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Use the format YYYY-MM-DD');
const lfFields = {
  category: z.enum(LOST_FOUND_CATEGORIES),
  title: text(3, LIMITS.lostFoundTitleMax, 'title'),
  description: z.string().max(LIMITS.lostFoundDescriptionMax).default(''),
  verificationNote: z.string().trim().max(200).nullable().optional(),
  happenedOn: date,
  locationNodeId: id.nullable().optional(),
  locationText: text(3, 120, 'place').nullable().optional(),
  heldAtDesk: z.boolean().default(false),
  photoFileIds: photoIds(LIMITS.lostFoundPhotosMax).default([]),
};
export const lostFoundCreateBody = z
  .object({ kind: z.enum(LOST_FOUND_KINDS), ...lfFields, unitId })
  .strict()
  .superRefine((v, ctx) => {
    if (!v.locationNodeId && !v.locationText)
      ctx.addIssue({ code: 'custom', message: 'Choose a place or describe it', path: ['locationText'] });
    if (v.heldAtDesk && v.kind !== 'FOUND')
      ctx.addIssue({ code: 'custom', message: 'Only found items can be at the desk', path: ['heldAtDesk'] });
  });
export const lostFoundPatchBody = z
  .object({
    version,
    category: lfFields.category.optional(),
    title: lfFields.title.optional(),
    description: z.string().max(LIMITS.lostFoundDescriptionMax).optional(),
    verificationNote: lfFields.verificationNote,
    happenedOn: date.optional(),
    locationNodeId: lfFields.locationNodeId,
    locationText: lfFields.locationText,
    heldAtDesk: z.boolean().optional(),
    photoFileIds: photoIds(LIMITS.lostFoundPhotosMax).optional(),
  })
  .strict();

export const claimBody = z.object({ message: text(5, 500, 'message'), unitId }).strict();
export const versionNoteBody = z.object({ version, note: z.string().trim().max(200).optional() }).strict();
