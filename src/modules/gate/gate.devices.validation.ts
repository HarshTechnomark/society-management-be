import { z } from 'zod';
import { DEVICE_STATUSES, DEVICE_TYPES, LIMITS } from './gate.constants';
import { normalisePairingCode } from './gate.crypto';

/** Zod pieces shared by the 17.1 schemas (devices, shifts, patrol) and the device schemas of 8.3 and 8.13. Strict bodies and queries. */
export const idParamOf = (name = 'id') => z.object({ [name]: z.coerce.number().int().positive() }).strict();
export const version = z.number().int().min(1);
export const text = (min: number, max: number) => z.string().trim().min(min).max(max);
/** 8.2: lowercase UUID (versions 1 to 8). */
export const clientEventId = z
  .string()
  .regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/, 'A lowercase UUID');
/** 8.2: ISO 8601 with an offset. The 5-minute / 72-hour checks run in the service (frozen clock, `OFFLINE_EVENT_TOO_OLD`). */
export const isoWithOffset = z.iso.datetime({ offset: true });
export const page = {
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(100).default(20),
};
/** Inclusive `from` / `to` range of at most `days` days (`400 VALIDATION_FAILED` otherwise). */
export const rangeRefine =
  (days: number) =>
  (q: { from?: string; to?: string }, ctx: z.RefinementCtx): void => {
    if (!q.from || !q.to) return;
    const span = Date.parse(q.to) - Date.parse(q.from);
    if (span < 0) ctx.addIssue({ code: 'custom', path: ['to'], message: '`to` must be after `from`' });
    else if (span > days * 86_400_000)
      ctx.addIssue({ code: 'custom', path: ['to'], message: `A range of at most ${days} days` });
  };

const gateNodeId = z.number().int().positive();
const name = text(2, 60);

export const deviceSchemas = {
  idParam: idParamOf(),
  pair: z
    .object({
      pairingCode: z
        .string()
        .max(9)
        .refine(v => normalisePairingCode(v) !== null, 'Eight characters, as shown in the admin app'),
      userAgent: z
        .string()
        .max(1000)
        .transform(v => v.slice(0, 255))
        .optional(),
    })
    .strict(),
  heartbeat: z
    .object({
      appVersion: z.string().regex(/^\d+\.\d+\.\d+$/, 'Like 1.4.2'),
      pendingQueueSize: z.number().int().min(0).max(100_000),
      oldestQueuedAt: z.iso.datetime({ offset: true }).optional(),
    })
    .strict(),
  list: z.object({ status: z.enum(DEVICE_STATUSES).optional() }).strict(),
  create: z
    .object({
      name,
      deviceType: z.enum(DEVICE_TYPES).default('TABLET'),
      gateNodeId: gateNodeId.nullable().optional(),
    })
    .strict(),
  update: z.object({ name: name.optional(), gateNodeId: gateNodeId.nullable().optional(), version }).strict(),
  versionOnly: z.object({ version }).strict(),
  resetPin: z.object({ userId: z.number().int().positive(), version }).strict(),
  revoke: z.object({ reason: text(5, 300), version }).strict(),
};

export const DEVICE_COOKIE = {
  name: LIMITS.deviceCookie,
  path: LIMITS.deviceCookiePath,
  maxAgeMs: LIMITS.deviceCookieMaxAgeDays * 86_400_000,
} as const;
