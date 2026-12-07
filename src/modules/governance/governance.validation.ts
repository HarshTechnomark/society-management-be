import { z } from 'zod';
import { LIMITS } from './governance.constants';

/**
 * Zod building blocks shared by every module 22 schema file (section 8 conventions). Bodies and queries are `.strict()`; path ids match
 * `^[1-9]\d{0,19}$`; amounts are integer paise; dates are `YYYY-MM-DD` society local; instants are ISO 8601 with a zone.
 */
const idRe = /^[1-9]\d{0,19}$/;
const pathId = z.string().regex(idRe, 'Not a valid id').transform(Number);
export const idParam = z.object({ id: pathId }).strict();
export const itemParam = z.object({ id: pathId, itemId: pathId }).strict();
export const attendeeParam = z.object({ id: pathId, attendeeId: pathId }).strict();
export const voteParam = z.object({ id: pathId, voteId: pathId }).strict();
export const candidateParam = z.object({ id: pathId, candidateId: pathId }).strict();
export const id = z.number().int().positive().max(Number.MAX_SAFE_INTEGER);
export const qid = z.coerce.number().int().positive().max(Number.MAX_SAFE_INTEGER);
export const ids = (min: number, max: number) =>
  z
    .array(id)
    .min(min)
    .max(max)
    .refine(a => new Set(a).size === a.length, 'Ids must be distinct');
export const ymd = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/, 'Use YYYY-MM-DD')
  .refine(v => {
    const d = new Date(`${v}T00:00:00.000Z`);
    return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === v;
  }, 'Not a real date');
/** ISO instant with a zone (`2026-11-02T12:30:00.000Z` or `+05:30`). */
export const instant = z
  .string()
  .datetime({ offset: true })
  .transform(v => new Date(v));
export const version = z.number().int().positive();
export const versionOnly = z.object({ version }).strict();
export const empty = z.object({}).strict();
export const text = (min: number, max: number) => z.string().trim().min(min).max(max);
export const optText = (max: number) => z.string().trim().max(max).nullable().optional();
export const title = text(LIMITS.titleMin, LIMITS.titleMax);
export const description = optText(LIMITS.descriptionMax);
/** Reasons of cancel, withdraw, adjourn, reject (10–300). */
export const reason = text(LIMITS.reasonMin, LIMITS.reasonMax);
export const reasonBody = z.object({ reason }).strict();
export const versionReason = z.object({ version, reason }).strict();
export const paise = (max: number) => z.number().int().min(0).max(max);
export const financialYear = z.string().regex(/^\d{4}-\d{2}$/, 'Use YYYY-YY');
export const httpsUrl = z
  .string()
  .trim()
  .max(LIMITS.linkMax)
  .url()
  .refine(u => u.startsWith('https://'), 'Use an https:// link');
/** `status=A,B` or repeated `status` → array of enum values. */
export const csvEnum = <T extends readonly [string, ...string[]]>(values: T) =>
  z
    .union([z.string(), z.array(z.string())])
    .transform(v =>
      (Array.isArray(v) ? v : [v])
        .flatMap(s => s.split(','))
        .map(s => s.trim())
        .filter(Boolean),
    )
    .pipe(z.array(z.enum(values)).min(1).max(values.length));
export const bool = z.enum(['true', 'false']).transform(v => v === 'true');
export const q = z.string().trim().min(1).max(100);
/** Paging and sorting of every list (section 8 header: `page` default 1, `limit` 1–100 default 20). */
export const page = {
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(LIMITS.listLimitMax).default(20),
  sortOrder: z.enum(['asc', 'desc']).optional(),
};
export const pageOnly = z.object(page).strict();
export const sortBy = <T extends readonly [string, ...string[]]>(values: T) => z.enum(values).optional();
/** Proxy decision of 8.3 / 8.6 / 8.7: `reason` 10–300 required when rejecting. */
export const proxyVerify = z
  .object({ decision: z.enum(['APPROVE', 'REJECT']), reason: reason.optional() })
  .strict()
  .refine(v => v.decision === 'APPROVE' || !!v.reason, {
    message: 'A reason is required when rejecting',
    path: ['reason'],
  });
/** Appoint a proxy (BR-22-21 meetings; BR-22-62 polls and elections). */
export const proxyAppoint = z.object({ holderUserId: id, proxyFileId: id.optional() }).strict();
