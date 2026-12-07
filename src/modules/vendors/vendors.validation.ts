import { z } from 'zod';
import { LIMITS } from './vendors.constants';

/**
 * Zod building blocks shared by every module 21 schema file (section 8 conventions). Bodies and queries are `.strict()`; path ids match
 * `^[1-9]\d{0,19}$`; amounts are integer paise; quantities and meter values are integer milli-units; dates are `YYYY-MM-DD` society local.
 */
const idRe = /^[1-9]\d{0,19}$/;
export const idParam = z.object({ id: z.string().regex(idRe, 'Not a valid id').transform(Number) }).strict();
/** GET `/assets/scan/:qrToken`: a malformed token is answered `404 ASSET_NOT_FOUND` by the service, so the param is only a bounded string. */
export const qrTokenParam = z.object({ qrToken: z.string().min(1).max(64) }).strict();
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
export const reason = text(LIMITS.reasonMin, LIMITS.reasonMax);
export const shortReason = text(LIMITS.shortReasonMin, LIMITS.shortReasonMax);
export const paise = (max: number) => z.number().int().min(0).max(max);
export const milli = (max: number) => z.number().int().min(0).max(max);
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
/** Paging and sorting of every list (section 8 header). */
export const page = {
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(LIMITS.pageMax).default(LIMITS.pageDefault),
  sortOrder: z.enum(['asc', 'desc']).optional(),
};
export const sortBy = <T extends readonly [string, ...string[]]>(values: T) => z.enum(values).optional();
/** `from`/`to` pair, both optional, `to ≥ from`, at most 366 days (checked with `rangeOk`). */
export function rangeOk(v: { from?: string; to?: string }): boolean {
  if (!v.from || !v.to) return true;
  const days = (Date.parse(`${v.to}T00:00:00Z`) - Date.parse(`${v.from}T00:00:00Z`)) / 86_400_000;
  return days >= 0 && days < LIMITS.rangeDaysMax;
}
export const rangeMessage = { message: '`to` must be on or after `from` and within 366 days', path: ['to'] };
/** Mobile of section 8.1.2. */
export const mobile = z.string().regex(/^[6-9]\d{9}$/, 'Enter a valid 10-digit mobile number');
/** Decimal string with exactly four places, e.g. `2.0000` (`intDigits` before the point). */
export const dec4 = (intDigits: number) =>
  z
    .string()
    .regex(new RegExp(`^\\d{1,${intDigits}}\\.\\d{4}$`), `Use up to ${intDigits} digits and 4 decimals`);
