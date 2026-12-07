import { z } from 'zod';
import { LIMITS } from './documents.constants';
import { isFinancialYear } from './documents.calc';

/**
 * Zod building blocks shared by every module 23 schema file (section 8 conventions). Bodies and queries are `.strict()`; path ids match
 * `^[1-9]\d{0,19}$`; money is integer paise; dates are `YYYY-MM-DD` society local; instants are ISO 8601 with a zone. Date rules that need
 * "today" (not in the future, within N days) are checked in the services with `todayOf(ctx)` (README section 4 rule 5).
 */
const idRe = /^[1-9]\d{0,19}$/;
const pathId = z.string().regex(idRe, 'Not a valid id').transform(Number);
export const idParam = z.object({ id: pathId }).strict();
export const versionNoParam = z
  .object({
    id: pathId,
    versionNo: z
      .string()
      .regex(/^[1-9]\d{0,2}$/, 'Not a valid version')
      .transform(Number),
  })
  .strict();
export const fileParam = z.object({ id: pathId, fileId: pathId }).strict();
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
export const optVersionOnly = z.object({ version: version.optional() }).strict();
export const empty = z.object({}).strict();
export const text = (min: number, max: number) => z.string().trim().min(min).max(max);
export const optText = (max: number) => z.string().trim().max(max).nullable().optional();
export const title = text(LIMITS.titleMin, LIMITS.titleMax);
/** `2025-26` (second part = first + 1 modulo 100). */
export const financialYear = z
  .string()
  .regex(/^\d{4}-\d{2}$/, 'Use YYYY-YY')
  .refine(isFinancialYear, 'The second year must follow the first');
export const mobile = z.string().regex(/^[6-9]\d{9}$/, 'Enter a 10-digit mobile number');
export const paise = (min: number, max: number) => z.number().int().min(min).max(max);
/** Percent with at most 2 decimals in a range (`0.01`–`100`). */
export const percent2 = (min: number, max: number) =>
  z
    .number()
    .min(min)
    .max(max)
    .refine(v => Math.round(v * 100) === Number((v * 100).toFixed(6)), 'At most 2 decimals');
/** Reason of hold set / release, revoke, retire and similar (`min`–300). */
export const reasonOf = (min: number) => z.object({ reason: text(min, LIMITS.reasonMax) }).strict();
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
export const q = z.string().trim().min(1).max(LIMITS.searchMax);
/** Paging and sorting of every list (section 8 header: `page` default 1, `limit` 1–100 default 20). */
export const page = {
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(LIMITS.listLimitMax).default(20),
  sortOrder: z.enum(['asc', 'desc']).optional(),
};
export const pageOnly = z.object({ page: page.page, limit: page.limit }).strict();
export const sortBy = <T extends readonly [string, ...string[]]>(values: T) => z.enum(values).optional();
/** Tag: trimmed, lower-cased, `^[a-z0-9][a-z0-9 _-]{0,29}$`. */
export const tag = z
  .string()
  .trim()
  .toLowerCase()
  .regex(LIMITS.tagPattern, 'Tags use letters, digits, space, _ or -, up to 30 characters');
/** 0–10 tags, duplicates removed. */
export const tags = z
  .array(tag)
  .max(LIMITS.tagsMax)
  .transform(a => [...new Set(a)]);
/** Evidence / attachment file ids (`min`–`max` distinct). */
export const fileIds = (min: number, max: number) => ids(min, max);
