import { z } from 'zod';
import { SOS_CATEGORIES, SOS_OUTCOMES, SOS_STATUSES, RESPONDER_STATUSES } from './gate.constants';

/**
 * Zod schemas of part 17.4 SOS routes (8.8) and the small helpers shared by the 17.4 schemas (incidents, cards, keys). Bodies and queries are
 * `.strict()` (unknown keys are `400 VALIDATION_FAILED`, BR-01-4).
 */
const CEID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
// eslint-disable-next-line no-control-regex
const NO_CONTROL = /^[^\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]*$/;

export const gz = {
  /** 8.2: ids in paths are positive integers. */
  idParam: z.object({ id: z.coerce.number().int().positive() }).strict(),
  posInt: z.number().int().positive(),
  qInt: z.coerce.number().int().positive(),
  version: z.number().int().min(1),
  clientEventId: z.string().regex(CEID, 'Lower-case UUID expected'),
  deviceRecordedAt: z.string().datetime({ offset: true }),
  iso: z.string().datetime({ offset: true }),
  text: (min: number, max: number) =>
    z.string().trim().min(min).max(max).regex(NO_CONTROL, 'No control characters'),
  ymd: z
    .string()
    .regex(/^\d{4}-\d{2}-\d{2}$/, 'Use YYYY-MM-DD')
    .refine(v => {
      const d = new Date(`${v}T00:00:00.000Z`);
      return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === v;
    }, 'Not a real date'),
  bool: z.enum(['true', 'false']).transform(v => v === 'true'),
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(100).default(20),
  sortOrder: z.enum(['asc', 'desc']).default('desc'),
};

/** `from` ≤ `to` and at most `maxDays` apart (both `YYYY-MM-DD`). */
export function dateRange(maxDays: number) {
  return (v: { from?: string; to?: string }, c: z.RefinementCtx): void => {
    if (!v.from || !v.to) return;
    const a = Date.parse(`${v.from}T00:00:00Z`);
    const b = Date.parse(`${v.to}T00:00:00Z`);
    if (a > b) c.addIssue({ code: 'custom', path: ['from'], message: 'from must not be after to' });
    else if ((b - a) / 86_400_000 > maxDays)
      c.addIssue({ code: 'custom', path: ['to'], message: `At most ${maxDays} days` });
  };
}

const latLong = (v: { latitude?: number | null; longitude?: number | null }, c: z.RefinementCtx) => {
  const a = v.latitude !== undefined && v.latitude !== null;
  const b = v.longitude !== undefined && v.longitude !== null;
  if (a !== b)
    c.addIssue({ code: 'custom', path: [a ? 'longitude' : 'latitude'], message: 'Send both or neither' });
};
const sosBase = {
  category: z.enum(SOS_CATEGORIES),
  unitId: gz.posInt.optional(),
  note: gz.text(0, 300).optional(),
  latitude: z.number().min(-90).max(90).nullable().optional(),
  longitude: z.number().min(-180).max(180).nullable().optional(),
};

export const sosSchemas = {
  idParam: gz.idParam,
  /** 8.8.1 resident raise (unit from `ctx.unitIds`, BR-17-39). */
  meRaise: z.object(sosBase).strict().superRefine(latLong),
  /** 8.8.1 gate raise (`clientEventId` required). */
  gateRaise: z
    .object({
      ...sosBase,
      locationNodeId: gz.posInt.optional(),
      clientEventId: gz.clientEventId,
      deviceRecordedAt: gz.deviceRecordedAt.optional(),
    })
    .strict()
    .superRefine(latLong),
  /** 8.8.1 admin raise (`unitId` or `locationNodeId`, optional `startBroadcast`). */
  adminRaise: z
    .object({
      ...sosBase,
      locationNodeId: gz.posInt.optional(),
      startBroadcast: z.boolean().optional(),
      clientEventId: gz.clientEventId.optional(),
    })
    .strict()
    .superRefine(latLong)
    .superRefine((v, c) => {
      if (!v.unitId && !v.locationNodeId)
        c.addIssue({ code: 'custom', path: ['unitId'], message: 'A flat or a place is required' });
    }),
  acknowledge: z
    .object({ clientEventId: gz.clientEventId.optional(), deviceRecordedAt: gz.deviceRecordedAt.optional() })
    .strict(),
  responder: z
    .object({
      responderStatus: z.enum(RESPONDER_STATUSES),
      clientEventId: gz.clientEventId.optional(),
      deviceRecordedAt: gz.deviceRecordedAt.optional(),
    })
    .strict(),
  resolve: z
    .object({
      outcome: z.enum(SOS_OUTCOMES),
      note: gz.text(3, 1000),
      createIncident: z.boolean().optional(),
      clientEventId: gz.clientEventId.optional(),
      deviceRecordedAt: gz.deviceRecordedAt.optional(),
    })
    .strict(),
  cancel: z.object({ reason: gz.text(0, 200).optional() }).strict(),
  meList: z.object({ page: gz.page, limit: gz.limit }).strict(),
  /** 8.8.3 admin list: `status`, `from`, `to` (≤ 366 days), `unitId`, `category`, `sortBy createdAt`. */
  adminList: z
    .object({
      status: z.enum(SOS_STATUSES).optional(),
      from: gz.ymd.optional(),
      to: gz.ymd.optional(),
      unitId: gz.qInt.optional(),
      category: z.enum(SOS_CATEGORIES).optional(),
      page: gz.page,
      limit: gz.limit,
      sortBy: z.enum(['createdAt']).default('createdAt'),
      sortOrder: gz.sortOrder,
    })
    .strict()
    .superRefine(dateRange(366)),
};
