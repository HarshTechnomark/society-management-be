import { z } from 'zod';
import {
  BOOKED_FOR,
  BOOKING_STATUSES,
  DAMAGE_STATUSES,
  DEPOSIT_STATUSES,
  ME_SCOPES,
} from './amenities.constants';

/** Zod schemas of part 18.3 reads (8.10, 8.11, 8.18, 8.20). Queries are `.strict()`. */
export const idParam = z
  .object({
    id: z
      .string()
      .regex(/^[1-9]\d{0,18}$/, 'Not a valid id')
      .transform(Number),
  })
  .strict();
const idNum = z.coerce.number().int().positive();
export const ymd = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/, 'Use YYYY-MM-DD')
  .refine(v => {
    const d = new Date(`${v}T00:00:00.000Z`);
    return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === v;
  }, 'Not a real date');
/** `status=A&status=B` or `status=A,B`. */
const statuses = z
  .union([z.string(), z.array(z.string())])
  .transform(v =>
    (Array.isArray(v) ? v : [v])
      .flatMap(s => s.split(','))
      .map(s => s.trim())
      .filter(Boolean),
  )
  .pipe(z.array(z.enum(BOOKING_STATUSES)).min(1).max(BOOKING_STATUSES.length));
const order = <T extends { from?: string; to?: string }>(v: T, c: z.RefinementCtx) => {
  if (v.from && v.to && v.from > v.to)
    c.addIssue({ code: 'custom', path: ['from'], message: 'from must not be after to' });
};

const filters = {
  status: statuses.optional(),
  amenityId: idNum.optional(),
  unitId: idNum.optional(),
  bookedFor: z.enum(BOOKED_FOR).optional(),
  from: ymd.optional(),
  to: ymd.optional(),
  depositStatus: z.enum(DEPOSIT_STATUSES).optional(),
  damageStatus: z.enum(DAMAGE_STATUSES).optional(),
  q: z.string().trim().min(1).max(30).optional(),
  sortBy: z.enum(['startAt', 'createdAt', 'bookingNo']).default('startAt'),
  sortOrder: z.enum(['asc', 'desc']).default('desc'),
};
export const adminList = z
  .object({
    ...filters,
    page: z.coerce.number().int().min(1).default(1),
    limit: z.coerce.number().int().min(1).max(100).default(20),
  })
  .strict()
  .superRefine(order);
export const exportQuery = z.object(filters).strict().superRefine(order);
export const meList = z
  .object({
    unitId: idNum.optional(),
    scope: z.enum(ME_SCOPES).default('UPCOMING'),
    page: z.coerce.number().int().min(1).default(1),
    limit: z.coerce.number().int().min(1).max(100).default(20),
  })
  .strict();
export const summaryQuery = z
  .object({ from: ymd, to: ymd, amenityId: idNum.optional() })
  .strict()
  .superRefine(order);
