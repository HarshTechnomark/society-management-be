import { z } from 'zod';
import { LIMITS } from './community.constants';

/**
 * Shared Zod pieces of module 26 (8.0 "Common list query rules"). Every body and query schema is `.strict()` (unknown keys are
 * `400 VALIDATION_FAILED`). Query values arrive as strings: use `qInt` / `qBool`.
 */
export const id = z.coerce.number('Enter a number').int('Enter a whole number').positive('Enter a valid id');
export const idParam = z.object({ id }).strict();
export const emptyQuery = z.object({}).strict();
export const emptyBody = z.object({}).strict();

export const qInt = (min: number, max: number) => z.coerce.number().int().min(min).max(max);
export const qBool = z.enum(['true', 'false', '1', '0']).transform(v => v === 'true' || v === '1');

/** `page` ≥ 1 (default 1), `limit` 1–100 (default 20). */
export const pageQuery = {
  page: qInt(1, 1_000_000).default(1),
  limit: qInt(1, 100).default(20),
};
/** Feed, comment and gallery lists: opaque `cursor` and `limit` (default 20; `max` per route). */
export const cursorQuery = (max = 100) => ({
  cursor: z.string().min(1).max(200).optional(),
  limit: qInt(1, max).default(20),
});
/** `q` search text, 2–60 characters after trimming. */
export const searchText = z
  .string()
  .trim()
  .min(2, 'Enter at least 2 characters')
  .max(60, 'Enter at most 60 characters');

export const version = z.number('Send the version you loaded').int().positive();
export const unitId = id.optional();
/** Moderator note or reason, 5–300 (BR-26-24, 25, 26, 37). */
export const note = z
  .string()
  .trim()
  .min(LIMITS.noteMin, `Write at least ${LIMITS.noteMin} characters`)
  .max(LIMITS.noteMax, `Write at most ${LIMITS.noteMax} characters`);
/** Photo list: unique positive ids, at most `max`. */
export const photoIds = (max: number, min = 0) =>
  z
    .array(z.number().int().positive(), 'Send a list of photo ids')
    .min(min, `Add at least ${min} photo${min === 1 ? '' : 's'}`)
    .max(max, `Add at most ${max} photos`)
    .refine(a => new Set(a).size === a.length, 'Photos must be different');
