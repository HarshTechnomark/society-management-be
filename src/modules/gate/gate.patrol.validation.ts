import { z } from 'zod';
import { now } from '../../lib/clock';
import {
  ADHOC_PLAN_KEY,
  CHECKPOINT_STATUSES,
  LIMITS,
  OBSERVATIONS,
  ROUND_STATUSES,
  SCAN_METHODS,
} from './gate.constants';
import {
  clientEventId,
  idParamOf,
  isoWithOffset,
  page,
  rangeRefine,
  text,
  version,
} from './gate.devices.validation';

/** Zod schemas of 8.6 (gate patrol, admin checkpoints, plans and rounds). */
const nfcUid = z
  .string()
  .trim()
  .transform(v => v.toUpperCase())
  .pipe(z.string().regex(/^[0-9A-F]{8,32}$/, 'Uppercase hex, 8 to 32 characters'));
const lat = z.number().min(-90).max(90);
const lng = z.number().min(-180).max(180);
const bothOrNeither = (b: { latitude?: number | null; longitude?: number | null }, ctx: z.RefinementCtx) => {
  if (
    (b.latitude === undefined) !== (b.longitude === undefined) ||
    (b.latitude === null) !== (b.longitude === null)
  )
    ctx.addIssue({
      code: 'custom',
      path: ['longitude'],
      message: 'Give both latitude and longitude, or neither',
    });
};
const checkpointFields = {
  locationNodeId: z.number().int().positive(),
  name: text(2, 80),
  nfcUid: nfcUid.nullable().optional(),
  latitude: lat.nullable().optional(),
  longitude: lng.nullable().optional(),
  radiusMeters: z.number().int().min(10).max(500).optional(),
  instructions: z.string().trim().max(300).nullable().optional(),
  sortOrder: z.number().int().min(0).max(9999).optional(),
};
const hhmm = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'Use HH:MM (24 hours)');
const ids = (max: number) =>
  z
    .array(z.number().int().positive())
    .min(1)
    .max(max)
    .refine(a => new Set(a).size === a.length, 'Each id once');
const plan = z
  .object({
    key: z
      .string()
      .regex(/^[a-z0-9-]{2,30}$/, 'Lowercase letters, digits and hyphens (2 to 30)')
      .refine(k => k !== ADHOC_PLAN_KEY, '`adhoc` is reserved'),
    name: text(3, 60),
    startTimes: z
      .array(hhmm)
      .min(1)
      .max(24)
      .refine(a => new Set(a).size === a.length, 'Each start time once'),
    windowMinutes: z.number().int().min(10).max(240),
    checkpointIds: ids(50),
    ordered: z.boolean().default(false),
    active: z.boolean().default(true),
  })
  .strict();

const MIN = 60_000;
const scan = z
  .object({
    clientEventId,
    deviceRecordedAt: isoWithOffset.optional(),
    roundId: z.number().int().positive(),
    method: z.enum(SCAN_METHODS),
    token: z.string().trim().min(8).max(32),
    scannedAt: isoWithOffset,
    latitude: lat.optional(),
    longitude: lng.optional(),
    accuracyMeters: z.number().int().min(0).max(5000).optional(),
    observation: z.enum(OBSERVATIONS).default('ALL_OK'),
    note: z.string().trim().max(300).optional(),
    photoFileId: z.number().int().positive().optional(),
    createIncident: z.boolean().optional(),
  })
  .strict()
  .superRefine((b, ctx) => {
    bothOrNeither(b, ctx);
    if (b.method === 'QR' && !/^[A-Za-z0-9]{16}$/.test(b.token))
      ctx.addIssue({ code: 'custom', path: ['token'], message: 'The 16-character checkpoint code' });
    if (b.method === 'NFC' && !/^[0-9A-Fa-f]{8,32}$/.test(b.token))
      ctx.addIssue({ code: 'custom', path: ['token'], message: 'The NFC tag serial (hex)' });
    if (b.observation === 'OTHER' && (b.note ?? '').length < 3)
      ctx.addIssue({
        code: 'custom',
        path: ['note'],
        message: 'Describe what you saw (3 to 300 characters)',
      });
    if (b.createIncident && b.observation === 'ALL_OK')
      ctx.addIssue({
        code: 'custom',
        path: ['createIncident'],
        message: 'Only with an observation other than ALL_OK',
      });
    const at = Date.parse(b.scannedAt);
    const n = now().getTime();
    if (at > n + LIMITS.clockSkewMinutes * MIN || at < n - LIMITS.offlineMaxHours * 60 * MIN)
      ctx.addIssue({
        code: 'custom',
        path: ['scannedAt'],
        message: 'Not more than 5 minutes ahead or 72 hours back',
      });
  });

export const patrolSchemas = {
  idParam: idParamOf(),
  scan,
  adhoc: z.object({ clientEventId, checkpointIds: ids(50).optional() }).strict(),
  start: z.object({ clientEventId: clientEventId.optional() }).strict(),
  checkpointList: z
    .object({
      status: z.enum(CHECKPOINT_STATUSES).optional(),
      locationNodeId: z.coerce.number().int().positive().optional(),
      q: z.string().trim().max(80).optional(),
      sortBy: z.enum(['sortOrder', 'name']).default('sortOrder'),
      sortOrder: z.enum(['asc', 'desc']).default('asc'),
      ...page,
    })
    .strict(),
  checkpointCreate: z.object(checkpointFields).strict().superRefine(bothOrNeither),
  checkpointUpdate: z
    .object({
      locationNodeId: checkpointFields.locationNodeId.optional(),
      name: checkpointFields.name.optional(),
      nfcUid: checkpointFields.nfcUid,
      latitude: checkpointFields.latitude,
      longitude: checkpointFields.longitude,
      radiusMeters: checkpointFields.radiusMeters,
      instructions: checkpointFields.instructions,
      sortOrder: checkpointFields.sortOrder,
      version,
    })
    .strict()
    .superRefine(bothOrNeither),
  versionOnly: z.object({ version }).strict(),
  plans: z
    .object({
      plans: z
        .array(plan)
        .max(10)
        .refine(a => new Set(a.map(p => p.key)).size === a.length, 'Each plan key once'),
      version: z.number().int().min(0),
    })
    .strict(),
  roundList: z
    .object({
      from: z.iso.datetime({ offset: true }).optional(),
      to: z.iso.datetime({ offset: true }).optional(),
      status: z.enum(ROUND_STATUSES).optional(),
      planKey: z.string().trim().max(30).optional(),
      sortBy: z.enum(['scheduledStart']).default('scheduledStart'),
      sortOrder: z.enum(['asc', 'desc']).default('desc'),
      ...page,
    })
    .strict()
    .superRefine(rangeRefine(31)),
};
export type ScanBody = z.infer<typeof scan>;
