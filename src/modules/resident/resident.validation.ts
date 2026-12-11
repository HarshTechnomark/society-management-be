import { z } from 'zod';
import {
  CARD_KEYS,
  LAST_SEEN_KEYS,
  PLATFORM_LOCALES,
  SEARCH_TYPES,
  TIP_KEYS,
  LIMITS,
  type CardKey,
  type SearchType,
} from './resident.constants';
import { now } from '../../lib/clock';

const posInt = z.coerce
  .number()
  .int()
  .positive()
  .max(2 ** 53);
const isoTime = z.string().datetime({ offset: true });
const csv = <T extends string>(allowed: readonly T[], field: string) =>
  z
    .string()
    .max(200)
    .transform((v, c) => {
      const parts = v
        .split(',')
        .map(s => s.trim())
        .filter(Boolean);
      if (
        !parts.length ||
        parts.some(p => !(allowed as readonly string[]).includes(p)) ||
        new Set(parts).size !== parts.length
      ) {
        c.addIssue({ code: 'custom', message: `Unknown or repeated ${field}` });
        return z.NEVER;
      }
      return parts as T[];
    });

/** 8.1 query. */
export const homeQuery = z
  .object({
    unitId: posInt.optional(),
    cards: csv<CardKey>(CARD_KEYS, 'card').optional(),
    touch: z.enum(['0', '1']).transform(Number).optional(),
  })
  .strict();

/** 8.4 body (strict). Unknown tip / lastSeen keys are 400; unknown layout keys are 422 (service). */
const keyList = z.array(z.string().min(1).max(40)).max(20);
export const patchBody = z
  .object({
    version: z.number().int().min(1),
    language: z.enum(PLATFORM_LOCALES).nullable().optional(),
    themeMode: z.enum(['SYSTEM', 'LIGHT', 'DARK']).optional(),
    textSize: z.enum(['NORMAL', 'LARGE', 'XLARGE']).optional(),
    highContrast: z.boolean().optional(),
    simpleMode: z.boolean().optional(),
    defaultUnitBySociety: z
      .record(z.string().regex(/^[1-9]\d{0,15}$/), z.number().int().positive().nullable())
      .refine(
        o => Object.keys(o).length > 0 && Object.keys(o).length <= LIMITS.maxDefaultUnits,
        'Give 1 to 20 societies',
      )
      .optional(),
    homeLayout: z
      .object({
        cardOrder: keyList.nullable().optional(),
        hiddenCards: keyList.nullable().optional(),
        quickActions: keyList.nullable().optional(),
      })
      .strict()
      .optional(),
    dismissedTips: z.array(z.enum(TIP_KEYS)).max(30).optional(),
    removeTips: z.array(z.enum(TIP_KEYS)).max(30).optional(),
    lastSeenVersions: z
      .object(
        Object.fromEntries(
          LAST_SEEN_KEYS.map(k => [
            k,
            z
              .string()
              .min(1)
              .max(20)
              .regex(/^[A-Za-z0-9._-]+$/)
              .optional(),
          ]),
        ) as Record<(typeof LAST_SEEN_KEYS)[number], z.ZodOptional<z.ZodString>>,
      )
      .strict()
      .optional(),
    lastHomeSeenAt: isoTime
      .refine(v => new Date(v).getTime() <= now().getTime() + 5 * 60_000, 'Cannot be in the future')
      .optional(),
    onboardingCompletedAt: isoTime.nullable().optional(),
    pushPromptSnoozedUntil: isoTime
      .refine(v => {
        const t = new Date(v).getTime();
        return t >= now().getTime() && t <= now().getTime() + LIMITS.snoozeMaxDays * 86_400_000;
      }, 'Must be between now and 90 days from now')
      .nullable()
      .optional(),
  })
  .strict()
  .refine(b => Object.keys(b).some(k => k !== 'version'), { message: 'Change at least one setting' });

/** 8.6 body. */
export const activeUnitBody = z.object({ unitId: z.number().int().positive() }).strict();

/** 8.7 query: q 2–60 characters after trimming, no control characters. */
export const searchQuery = z
  .object({
    q: z
      .string()
      .transform(v => v.trim())
      .pipe(
        z
          .string()
          .min(2)
          .max(60)
          // eslint-disable-next-line no-control-regex
          .regex(/^[^\u0000-\u001f\u007f]+$/, 'Control characters are not allowed'),
      ),
    types: csv<SearchType>(SEARCH_TYPES, 'type').optional(),
    unitId: posInt.optional(),
    limit: z.coerce.number().int().min(1).max(10).default(5),
  })
  .strict();

export const emptyBody = z.object({}).strict();
export const emptyQuery = z.object({}).strict();
