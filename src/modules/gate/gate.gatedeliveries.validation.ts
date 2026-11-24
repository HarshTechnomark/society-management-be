import { z } from 'zod';
import { COLLECT_METHODS, DELIVERY_STATUSES } from './gate.constants';
import { VEHICLE_RE, normaliseVehicle } from './gate.crypto';

/**
 * Part 17.2: Zod schemas of the gate delivery routes (8.7.1 to 8.7.3, the gate return of 8.7.4) and the unknown vehicle report (8.15). Strict
 * bodies. The body schemas are exported as `gateDeliverySchemas` so the offline handlers (8.12.3) validate `payload` with the same schema as the
 * online route. The collection `code` is a secret: the validate middleware reports field names only.
 */

const id = z.coerce.number().int().positive();
const text = (min: number, max: number) => z.string().trim().min(min).max(max);
/** 8.2: lowercase UUID (v1 to v8). */
const clientEventId = z
  .string()
  .regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/, 'Not a lowercase UUID');
/** 8.2: ISO 8601 with an offset (age and skew are decided by the core). */
const deviceRecordedAt = z.string().datetime({ offset: true });
const offline = { clientEventId: clientEventId.optional(), deviceRecordedAt: deviceRecordedAt.optional() };
/** BR-17-15. */
const vehicleNumber = z
  .string()
  .trim()
  .max(20)
  .refine(v => VEHICLE_RE.test(normaliseVehicle(v) ?? ''), 'Invalid vehicle number');

// ------------------------------------------------------------------ bodies (exported for 8.12.3)
const receive = z
  .object({
    clientEventId,
    unitId: z.number().int().positive(),
    courierName: text(2, 60),
    recipientName: text(2, 120).optional(),
    packageCount: z.number().int().min(1).max(20).default(1),
    /** 7.5 `shelfLabel`. */
    shelfLabel: z
      .string()
      .trim()
      .regex(/^[A-Za-z0-9 -]{1,20}$/, 'Letters, digits, space, - (up to 20)')
      .optional(),
    isPerishable: z.boolean().default(false),
    photoFileId: z.number().int().positive().optional(),
    deviceRecordedAt: deviceRecordedAt.optional(),
  })
  .strict();
const collect = z
  .object({
    ...offline,
    method: z.enum(COLLECT_METHODS),
    code: z
      .string()
      .regex(/^\d{4}$/, '4 digits')
      .optional(),
    collectedByName: text(2, 120),
    overrideReason: text(10, 300).optional(),
  })
  .strict()
  .refine(v => v.method !== 'CODE' || !!v.code, { message: 'Enter the 4-digit code', path: ['code'] })
  .refine(v => v.method !== 'OVERRIDE' || !!v.overrideReason, {
    message: '10 to 300 characters',
    path: ['overrideReason'],
  });
const deliveryReturn = z.object({ ...offline, reason: text(3, 300) }).strict();

export const gateDeliverySchemas = { receive, collect, deliveryReturn };

// ------------------------------------------------------------------ params and queries
export const gateDeliveryQuerySchemas = {
  idParam: z.object({ id }).strict(),
  deliveries: z
    .object({
      status: z.enum(DELIVERY_STATUSES).default('AT_GATE'),
      unitId: id.optional(),
      olderThanHours: z.coerce.number().int().min(0).max(720).optional(),
      q: z.string().trim().min(1).max(60).optional(),
      sortBy: z.enum(['receivedAt']).default('receivedAt'),
      sortOrder: z.enum(['asc', 'desc']).default('asc'),
      page: z.coerce.number().int().min(1).default(1),
      limit: z.coerce.number().int().min(1).max(100).default(20),
    })
    .strict(),
  /** 8.15 `parking.onUnknownVehicle`: `vehicleNumber`, optional `visitorEntryId`, `fileIds` 0 to 5. */
  unknownVehicle: z
    .object({
      vehicleNumber,
      visitorEntryId: z.number().int().positive().optional(),
      fileIds: z
        .array(z.number().int().positive())
        .max(5)
        .refine(a => new Set(a).size === a.length, 'Duplicate files')
        .default([]),
    })
    .strict(),
};
