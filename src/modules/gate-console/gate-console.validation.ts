import { z } from 'zod';
import { nowMs } from '../../lib/clock';
import { GATE_EVENT_TYPES } from '../gate/gate.constants';
import { SYNC_BATCH_STATUSES } from '../../models/offline-sync-batch.model';
import { LIMITS } from './gate-console.constants';

/** Section 8.3, 8.6, 8.7, 8.8 request schemas (strict: unknown keys are `400 VALIDATION_FAILED`). */

/** Lowercase UUID v4 (BR-27-22, BR-27-38). */
export const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
export const APP_VERSION = /^\d+\.\d+\.\d+$/;
const uuid = z.string().regex(UUID_V4, 'Use a lowercase UUID v4');
const id = z.number().int().positive().max(Number.MAX_SAFE_INTEGER);
const notFuture = (v: string) => Date.parse(v) <= nowMs() + LIMITS.futureSkewMs;
const FUTURE_MSG = 'Must not be more than 5 minutes in the future';
const bytes = (v: unknown) => Buffer.byteLength(JSON.stringify(v ?? null), 'utf8');

export const batchEvent = z
  .object({
    seq: z.number().int().min(1).max(LIMITS.maxSeq),
    clientEventId: uuid,
    type: z.enum(GATE_EVENT_TYPES),
    deviceRecordedAt: z.iso.datetime().refine(notFuture, FUTURE_MSG),
    recordedByUserId: id.optional(),
    targetId: id.optional(),
    targetClientEventId: uuid.optional(),
    payload: z
      .record(z.string(), z.unknown())
      .refine(p => bytes(p) <= LIMITS.maxPayloadBytes, 'Payload must be at most 16 KB'),
  })
  .strict();
export type BatchEventInput = z.infer<typeof batchEvent>;

export const batchBody = z
  .object({
    clientBatchId: uuid,
    schemaVersion: z.literal(1, 'Only schema version 1 is supported'),
    appVersion: z.string().max(20).regex(APP_VERSION, 'Use a version like 1.4.0'),
    deviceSentAt: z.iso.datetime({ precision: 3 }).refine(notFuture, FUTURE_MSG),
    clockOffsetMs: z.number().int().min(-LIMITS.maxClockOffsetMs).max(LIMITS.maxClockOffsetMs),
    recoveredFromQuarantine: z.boolean().default(false),
    events: z
      .array(batchEvent)
      .min(1, 'Send at least 1 event')
      .max(LIMITS.maxEvents, 'Send at most 50 events'),
  })
  .strict()
  .superRefine((b, c) => {
    const seen = new Set<string>();
    b.events.forEach((e, i) => {
      if (seen.has(e.clientEventId))
        c.addIssue({
          code: 'custom',
          path: ['events', i, 'clientEventId'],
          message: 'Duplicate clientEventId',
        });
      seen.add(e.clientEventId);
    });
  });
export type BatchBody = z.infer<typeof batchBody>;

const qInt = (min: number, max: number) => z.coerce.number().int().min(min).max(max);
const qBool = z.enum(['true', 'false']).transform(v => v === 'true');
const ymd = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Use YYYY-MM-DD');

export const historyQuery = z
  .object({
    status: z.enum(SYNC_BATCH_STATUSES).optional(),
    page: qInt(1, 100_000).default(1),
    limit: qInt(1, 50).default(20),
  })
  .strict();

export const adminListQuery = z
  .object({
    deviceId: qInt(1, Number.MAX_SAFE_INTEGER).optional(),
    status: z.enum(SYNC_BATCH_STATUSES).optional(),
    from: ymd.optional(),
    to: ymd.optional(),
    hasRejected: qBool.optional(),
    page: qInt(1, 100_000).default(1),
    limit: qInt(1, 100).default(20),
    sortBy: z.enum(['receivedAt', 'eventCount', 'rejectedCount']).default('receivedAt'),
    sortOrder: z.enum(['asc', 'desc']).default('desc'),
  })
  .strict()
  .superRefine((q, c) => {
    if (q.from && q.to && q.to < q.from)
      c.addIssue({ code: 'custom', path: ['to'], message: '`to` must not be before `from`' });
    if (q.from && q.to && (Date.parse(q.to) - Date.parse(q.from)) / 86_400_000 > LIMITS.adminRangeDays)
      c.addIssue({ code: 'custom', path: ['to'], message: 'The range may be at most 90 days' });
  });
export type AdminListQuery = z.infer<typeof adminListQuery>;

export const idParam = z.object({ id: qInt(1, Number.MAX_SAFE_INTEGER) }).strict();
export const emptyQuery = z.object({}).strict();
