import { z } from 'zod';
import { LIMITS, VIOLATION_SOURCES, VIOLATION_STATUSES, VIOLATION_TYPES } from './parking.constants';

/**
 * Part 19.3 Zod schemas of the violation routes (8.14, 8.15, 8.22, 8.26). Bodies and queries are `.strict()`. Business rules that have their own
 * codes stay in the service: 0 photos → `422 VIOLATION_PHOTO_REQUIRED`, no place → `422 VIOLATION_PLACE_REQUIRED`, bad plate → `422
 * VEHICLE_NUMBER_INVALID`, `finePaise` out of range → `422 FINE_AMOUNT_INVALID`, dismiss without reason → `422 REASON_REQUIRED`.
 */
export const idParam = z
  .object({
    id: z
      .string()
      .regex(/^[1-9]\d{0,19}$/, 'Not a valid id')
      .transform(Number)
      .refine(n => Number.isSafeInteger(n), 'Not a valid id'),
  })
  .strict();
const idNum = z.number().int().positive().max(Number.MAX_SAFE_INTEGER);
const qId = z.coerce.number().int().positive().max(Number.MAX_SAFE_INTEGER);
export const ymd = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/, 'Use YYYY-MM-DD')
  .refine(v => {
    const d = new Date(`${v}T00:00:00.000Z`);
    return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === v;
  }, 'Not a real date');
const bool = z.enum(['true', 'false']).transform(v => v === 'true');
const regNo = z.string().trim().min(LIMITS.regNoInputMin).max(LIMITS.regNoInputMax);
const version = z.number().int().min(1);
const note = (max: number) => z.string().trim().max(max).nullable().optional();
const csv = <T extends readonly [string, ...string[]]>(values: T) =>
  z
    .union([z.string(), z.array(z.string())])
    .transform(v =>
      (Array.isArray(v) ? v : [v])
        .flatMap(s => s.split(','))
        .map(s => s.trim())
        .filter(Boolean),
    )
    .pipe(z.array(z.enum(values)).min(1).max(values.length));

const report = {
  violationType: z.enum(VIOLATION_TYPES),
  regNo: regNo.nullable().optional(),
  slotId: idNum.nullable().optional(),
  locationNodeId: idNum.nullable().optional(),
  locationText: z.string().trim().max(LIMITS.locationTextMax).nullable().optional(),
  photoFileIds: z.array(idNum).max(20).default([]),
  note: note(LIMITS.violationNoteMax),
};
export const violationSchemas = {
  /** Admin record (8.14). */
  create: z.object(report).strict(),
  /** Gate record (8.14): plus `visitorEntryId`. */
  gateCreate: z.object({ ...report, visitorEntryId: idNum.nullable().optional() }).strict(),
  /** Resident report (8.22): plus the reporter flat. */
  meCreate: z.object({ ...report, unitId: idNum }).strict(),
  identify: z.object({ version, regNo }).strict(),
  resolve: z
    .object({ version, isConfirmed: z.boolean().optional(), resolutionNote: note(LIMITS.resolutionNoteMax) })
    .strict(),
  /** Gate and reporter resolve: always confirmed. */
  resolveConfirmed: z.object({ version, resolutionNote: note(LIMITS.resolutionNoteMax) }).strict(),
  dismiss: z
    .object({ version, reason: z.string().trim().max(LIMITS.reasonMax).nullable().optional() })
    .strict(),
  fine: z
    .object({
      version,
      finePaise: z.number().int().optional(),
      description: z.string().trim().min(LIMITS.fineDescriptionMin).max(LIMITS.fineDescriptionMax),
    })
    .strict(),
  versionOnly: z.object({ version }).strict(),
};

const page = {
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(100).default(20),
};
export const violationQueries = {
  /** Deviation (README): `GET /gate/parking/violations`, the open violations a guard can act on. */
  gateList: z
    .object({
      violationType: z.enum(VIOLATION_TYPES).optional(),
      sortOrder: z.enum(['asc', 'desc']).default('desc'),
      ...page,
    })
    .strict(),
  list: z
    .object({
      status: csv(VIOLATION_STATUSES).optional(),
      violationType: z.enum(VIOLATION_TYPES).optional(),
      source: z.enum(VIOLATION_SOURCES).optional(),
      offenderUnitId: qId.optional(),
      slotId: qId.optional(),
      from: ymd.optional(),
      to: ymd.optional(),
      regNo: z
        .string()
        .trim()
        .min(2)
        .max(LIMITS.regNoInputMax)
        .regex(/^[A-Za-z0-9 .-]+$/, 'Letters and digits only')
        .optional(),
      fined: bool.optional(),
      sortBy: z.enum(['createdAt', 'status']).default('createdAt'),
      sortOrder: z.enum(['asc', 'desc']).default('desc'),
      ...page,
    })
    .strict()
    .superRefine((v, c) => {
      if (v.from && v.to) {
        if (v.from > v.to)
          c.addIssue({ code: 'custom', path: ['from'], message: 'from must not be after to' });
        const days = (Date.parse(v.to) - Date.parse(v.from)) / 86_400_000;
        if (days > LIMITS.listRangeMaxDays)
          c.addIssue({ code: 'custom', path: ['to'], message: `At most ${LIMITS.listRangeMaxDays} days` });
      }
    }),
  offenders: z
    .object({
      windowDays: z.coerce
        .number()
        .int()
        .min(LIMITS.offendersWindowMin)
        .max(LIMITS.offendersWindowMax)
        .optional(),
      minCount: z.coerce.number().int().min(1).max(LIMITS.offendersMinCountMax).optional(),
      ...page,
    })
    .strict(),
  none: z.object({}).strict(),
};
