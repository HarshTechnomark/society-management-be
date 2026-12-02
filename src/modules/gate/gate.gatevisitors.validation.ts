import { z } from 'zod';
import {
  ADMIT_MODES,
  COLLECT_METHODS,
  DELIVERY_STATUSES,
  DESTINATIONS,
  ENTRY_STATUSES,
  OPEN_ENTRY_STATUSES,
  VISITOR_TYPES,
} from './gate.constants';
import { MOBILE_RE, VEHICLE_RE, normaliseMobile, normaliseVehicle } from './gate.crypto';

/**
 * Part 17.2: Zod schemas of the gate visitor, pass, delivery and bootstrap routes (8.5, 8.7.1 to 8.7.4 gate rows, 8.12). Bodies and queries are
 * strict. The body schemas are exported as `gateVisitorSchemas` so the offline event handlers (8.12.3) validate `payload` with the same schema as the
 * online route. Secrets (`code`, `qrToken`) never reach logs: the validate middleware reports field names only.
 */

const id = z.coerce.number().int().positive();
const text = (min: number, max: number) => z.string().trim().min(min).max(max);
/** 8.2: lowercase UUID (v1 to v8). */
export const CLIENT_EVENT_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const clientEventId = z.string().regex(CLIENT_EVENT_RE, 'Not a lowercase UUID');
/** 8.2: ISO 8601 with an offset. Age (72 hours) and clock skew (BR-17-58) are decided by the core (`deviceTime`), so they map to 422 / a flag. */
const deviceRecordedAt = z.string().datetime({ offset: true });
const offline = { clientEventId: clientEventId.optional(), deviceRecordedAt: deviceRecordedAt.optional() };
/** 7.1 `name`: Unicode letters, spaces, `.`, `'`, `-`. */
const personName = text(2, 120).regex(/^[\p{L}\p{M} .'-]+$/u, "Letters, spaces, . ' - only");
/** BR-17-14: normalised to 10 digits; a bad number fails here with 400 (missing numbers are 422 MOBILE_REQUIRED in the core). */
const mobile = z
  .string()
  .trim()
  .max(20)
  .refine(v => MOBILE_RE.test(normaliseMobile(v) ?? ''), 'Enter a valid 10-digit mobile');
/** BR-17-15. */
const vehicleNumber = z
  .string()
  .trim()
  .max(20)
  .refine(v => VEHICLE_RE.test(normaliseVehicle(v) ?? ''), 'Invalid vehicle number');
const guestParking = z
  .object({
    slotId: z.number().int().positive().optional(),
    hours: z.number().int().min(1).max(72).optional(),
  })
  .strict();
const qrToken = z
  .string()
  .min(40)
  .max(400)
  .regex(/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/, 'Not a pass QR');
const passCode = z.string().regex(/^\d{6}$/, '6 digits');
const bool = z.preprocess(v => (v === 'true' ? true : v === 'false' ? false : v), z.boolean());
const many = <T extends z.ZodTypeAny>(item: T) =>
  z.preprocess(
    v => (v === undefined ? undefined : Array.isArray(v) ? v : String(v).split(',')),
    z.array(item).min(1),
  );
const page = {
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(100).default(20),
  sortOrder: z.enum(['asc', 'desc']).optional(),
};
const iso = z.string().datetime({ offset: true });

const exactlyOne =
  (a: string, b: string) =>
  (v: Record<string, unknown>): boolean =>
    (v[a] !== undefined) !== (v[b] !== undefined);

// ------------------------------------------------------------------ bodies (exported for 8.12.3)
const walkIn = z
  .object({
    clientEventId,
    visitorType: z.enum(VISITOR_TYPES),
    name: personName,
    mobile: mobile.optional(),
    company: text(2, 80).optional(),
    destination: z.enum(DESTINATIONS).default('UNIT'),
    unitIds: z
      .array(z.number().int().positive())
      .min(1)
      .max(10)
      .refine(a => new Set(a).size === a.length, 'Duplicate flats')
      .optional(),
    admitMode: z.enum(ADMIT_MODES),
    decidedByName: text(2, 120).optional(),
    decisionNote: z.string().trim().max(300).optional(),
    purpose: z.string().trim().max(120).optional(),
    guestCount: z.number().int().min(1).max(20).default(1),
    vehicleNumber: vehicleNumber.optional(),
    expectedMinutes: z.number().int().min(5).max(1440).optional(),
    isOvernight: z.boolean().default(false),
    photoFileId: z.number().int().positive().optional(),
    deviceRecordedAt: deviceRecordedAt.optional(),
    guestParking: guestParking.optional(),
  })
  .strict()
  .refine(v => v.destination !== 'UNIT' || (v.unitIds?.length ?? 0) > 0, {
    message: 'Pick 1 to 10 flats',
    path: ['unitIds'],
  })
  .refine(v => v.destination !== 'SOCIETY_OFFICE' || !v.unitIds?.length, {
    message: 'A society office visit has no flat',
    path: ['unitIds'],
  })
  .refine(v => v.admitMode !== 'PHONE_APPROVED' || !!v.decidedByName, {
    message: 'Name the resident who approved on the phone',
    path: ['decidedByName'],
  });

const action = z.object({ ...offline }).strict();
const decision = z
  .object({
    ...offline,
    decision: z.enum(['PHONE_APPROVED', 'DENY']),
    decidedByName: text(2, 120).optional(),
    decisionNote: z.string().trim().max(300).optional(),
    guestParking: guestParking.optional(),
  })
  .strict()
  .refine(v => v.decision !== 'PHONE_APPROVED' || !!v.decidedByName, {
    message: 'Name the resident who approved on the phone',
    path: ['decidedByName'],
  })
  .refine(
    v =>
      v.decision !== 'DENY' ||
      (!!v.decisionNote && v.decisionNote.length >= 3 && v.decisionNote.length <= 200),
    {
      message: '3 to 200 characters',
      path: ['decisionNote'],
    },
  );
const cancel = z.object({ ...offline, reason: text(3, 200) }).strict();
const checkIn = z
  .object({
    ...offline,
    guestCount: z.number().int().min(1).max(20).optional(),
    vehicleNumber: vehicleNumber.optional(),
    guestParking: guestParking.optional(),
  })
  .strict();
const photo = z.object({ ...offline, photoFileId: z.number().int().positive() }).strict();

const verify = z
  .object({ qrToken: qrToken.optional(), code: passCode.optional() })
  .strict()
  .refine(exactlyOne('qrToken', 'code'), { message: 'Send a QR token or a code, not both', path: ['code'] });
const admit = z
  .object({
    qrToken: qrToken.optional(),
    code: passCode.optional(),
    clientEventId,
    guestCount: z.number().int().min(1).max(20).optional(),
    vehicleNumber: vehicleNumber.optional(),
    photoFileId: z.number().int().positive().optional(),
    deviceRecordedAt: deviceRecordedAt.optional(),
    guestParking: guestParking.optional(),
  })
  .strict()
  .refine(exactlyOne('qrToken', 'code'), { message: 'Send a QR token or a code, not both', path: ['code'] });

const receive = z
  .object({
    clientEventId,
    unitId: z.number().int().positive(),
    courierName: text(2, 60),
    recipientName: text(2, 120).optional(),
    packageCount: z.number().int().min(1).max(20).default(1),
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

export const gateVisitorSchemas = {
  walkIn,
  action,
  decision,
  cancel,
  checkIn,
  exit: action,
  resend: action,
  photo,
  verify,
  admit,
  receive,
  collect,
  deliveryReturn,
};

// ------------------------------------------------------------------ params and queries
export const gateQuerySchemas = {
  idParam: z.object({ id }).strict(),
  lookup: z
    .object({ mobile: mobile.optional(), vehicleNumber: vehicleNumber.optional() })
    .strict()
    .refine(exactlyOne('mobile', 'vehicleNumber'), {
      message: 'Send a mobile or a vehicle number',
      path: ['mobile'],
    }),
  entries: z
    .object({
      status: many(z.enum(ENTRY_STATUSES)).default([...OPEN_ENTRY_STATUSES]),
      visitorType: z.enum(VISITOR_TYPES).optional(),
      unitId: id.optional(),
      gateNodeId: id.optional(),
      from: iso.optional(),
      to: iso.optional(),
      q: z.string().trim().min(2).max(50).optional(),
      overstayOnly: bool.optional(),
      sortBy: z.enum(['createdAt', 'checkedInAt']).default('createdAt'),
      ...page,
    })
    .strict(),
  deliveries: z
    .object({
      status: z.enum(DELIVERY_STATUSES).default('AT_GATE'),
      unitId: id.optional(),
      olderThanHours: z.coerce.number().int().min(0).max(720).optional(),
      q: z.string().trim().min(1).max(60).optional(),
      sortBy: z.enum(['receivedAt']).default('receivedAt'),
      ...page,
    })
    .strict(),
  bootstrap: z.object({ since: iso.optional() }).strict(),
  summary: z.object({ gateNodeId: z.union([z.literal('all'), id]).optional() }).strict(),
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
