import { z } from 'zod';
import { LIMITS, REVIEW_STATUSES } from './staff.constants';

/** Zod schemas of part 20.2 reviews (8.14 admin). */
const idRe = /^[1-9]\d{0,19}$/;
export const linkParam = z
  .object({ linkId: z.string().regex(idRe, 'Not a valid id').transform(Number) })
  .strict();
const version = z.number().int().positive();
export const reviewList = z
  .object({
    page: z.coerce.number().int().min(1).default(1),
    limit: z.coerce.number().int().min(1).max(LIMITS.pageMax).default(LIMITS.pageDefault),
    reviewStatus: z.enum(REVIEW_STATUSES).default('PENDING'),
    domesticHelpId: z.string().regex(idRe, 'Not a valid id').transform(Number).optional(),
    sortBy: z.enum(['reviewedAt']).default('reviewedAt'),
    sortOrder: z.enum(['asc', 'desc']).default('desc'),
  })
  .strict();
export const publish = z.object({ version }).strict();
export const hide = z
  .object({ note: z.string().trim().min(LIMITS.reasonMin).max(LIMITS.shortReasonMax), version })
  .strict();
