import { z } from 'zod';
import {
  EV_CHARGER_TYPES,
  LIMITS,
  SIZE_CATEGORIES,
  SLOT_STATUSES,
  SLOT_USAGES,
  STRUCTURE_TYPES,
  VEHICLE_CLASSES,
} from './parking.constants';

/**
 * Zod schemas of part 19.1 slots (spec 8.2 to 8.5). Bodies and queries are `.strict()`. Shapes and ranges give `400 VALIDATION_FAILED`; the
 * cross-row rules (BR-19-1 uniqueness, BR-19-4 location, BR-19-5 unit, BR-19-6 meter, BR-19-8) are checked by the service.
 */
export const idStr = z
  .string()
  .regex(/^[1-9]\d{0,19}$/, 'Not a valid id')
  .transform(Number);
export const idNum = z.number().int().positive().max(Number.MAX_SAFE_INTEGER);
export const version = z.number().int().min(1);
/** `true` / `false` query flag. */
export const bool = z.enum(['true', 'false']).transform(v => v === 'true');
// eslint-disable-next-line no-control-regex
const NO_CONTROL = /^[^\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]*$/;
export const text = (min: number, max: number) => z.string().trim().min(min).max(max).regex(NO_CONTROL);
/** Comma list (or repeated key) of enum values. */
export const csv = <T extends readonly [string, ...string[]]>(values: T) =>
  z
    .union([z.string(), z.array(z.string())])
    .transform(v =>
      (Array.isArray(v) ? v : [v])
        .flatMap(x => x.split(','))
        .map(x => x.trim())
        .filter(Boolean),
    )
    .pipe(
      z
        .array(z.enum(values))
        .min(1)
        .max(values.length * 2),
    );

/** BR-19-1: trimmed, upper-cased, `^[A-Z0-9][A-Z0-9-]{0,19}$` (21 characters → 400, T19-35). */
const slotCode = z
  .string()
  .trim()
  .transform(s => s.toUpperCase())
  .pipe(z.string().regex(/^[A-Z0-9][A-Z0-9-]{0,19}$/, 'Letters, digits and hyphens, up to 20'));
const evRatedKw = z
  .string()
  .regex(/^\d{1,2}(\.\d)?$/, 'Use a number such as 7.4')
  .refine(v => Number(v) >= LIMITS.evKwMin && Number(v) <= LIMITS.evKwMax, 'Between 1.0 and 60.0 kW');
const mapCoord = z.number().int().min(0).max(LIMITS.mapMax);

export const idParam = z.object({ id: idStr }).strict();

/** 8.3 fields shared by POST, PATCH and the bulk rows. */
const slotFields = {
  slotCode,
  structureType: z.enum(STRUCTURE_TYPES),
  vehicleClass: z.enum(VEHICLE_CLASSES),
  slotUsage: z.enum(SLOT_USAGES).optional(),
  isCovered: z.boolean().optional(),
  sizeCategory: z.enum(SIZE_CATEGORIES).optional(),
  levelLabel: text(1, LIMITS.levelLabelMax).nullable().optional(),
  locationNodeId: idNum.nullable().optional(),
  unitId: idNum.nullable().optional(),
  isEvCharging: z.boolean().optional(),
  evChargerType: z.enum(EV_CHARGER_TYPES).nullable().optional(),
  evRatedKw: evRatedKw.nullable().optional(),
  evMeterId: idNum.nullable().optional(),
  mapX: mapCoord.nullable().optional(),
  mapY: mapCoord.nullable().optional(),
  notes: text(0, LIMITS.notesMax).nullable().optional(),
};
export const slotCreate = z.object(slotFields).strict();
export type SlotCreateBody = z.infer<typeof slotCreate>;

export const slotPatch = z
  .object({
    ...slotFields,
    slotCode: slotFields.slotCode.optional(),
    structureType: slotFields.structureType.optional(),
    vehicleClass: slotFields.vehicleClass.optional(),
    status: z.enum(['ACTIVE', 'OUT_OF_SERVICE']).optional(),
    version,
  })
  .strict();
export type SlotPatchBody = z.infer<typeof slotPatch>;

/** 8.4: exactly one of `range` or `rows`, plus the shared fields (range: `structureType` and `vehicleClass` required). */
export const slotBulk = z
  .object({
    range: z
      .object({
        prefix: z
          .string()
          .trim()
          .transform(s => s.toUpperCase())
          .pipe(
            z
              .string()
              .max(LIMITS.bulkPrefixMax)
              .regex(/^[A-Z0-9-]*$/, 'Letters, digits or hyphens'),
          ),
        from: z.number().int().min(0).max(LIMITS.bulkFromMax),
        to: z
          .number()
          .int()
          .min(0)
          .max(LIMITS.bulkFromMax + LIMITS.bulkMax),
        padding: z.number().int().min(LIMITS.bulkPaddingMin).max(LIMITS.bulkPaddingMax).optional(),
      })
      .strict()
      .refine(r => r.to >= r.from && r.to - r.from <= LIMITS.bulkMax - 1, {
        message: '"to" must be at least "from" and at most 499 more',
        path: ['to'],
      })
      .optional(),
    rows: z.array(slotCreate).min(1).max(LIMITS.bulkMax).optional(),
    structureType: slotFields.structureType.optional(),
    vehicleClass: slotFields.vehicleClass.optional(),
    slotUsage: slotFields.slotUsage,
    isCovered: slotFields.isCovered,
    sizeCategory: slotFields.sizeCategory,
    levelLabel: slotFields.levelLabel,
    locationNodeId: slotFields.locationNodeId,
  })
  .strict()
  .superRefine((b, c) => {
    if (!b.range === !b.rows)
      c.addIssue({ code: 'custom', path: ['range'], message: 'Send exactly one of range or rows' });
    if (b.range && !b.structureType)
      c.addIssue({ code: 'custom', path: ['structureType'], message: 'Required with a range' });
    if (b.range && !b.vehicleClass)
      c.addIssue({ code: 'custom', path: ['vehicleClass'], message: 'Required with a range' });
  });
export type SlotBulkBody = z.infer<typeof slotBulk>;

export const slotArchive = z.object({ version, reason: text(LIMITS.reasonMin, LIMITS.reasonMax) }).strict();
export const slotRestore = z.object({ version }).strict();
export const versionQuery = z.object({ version: z.coerce.number().int().min(1) }).strict();

/** 8.2 list query. */
export const slotList = z
  .object({
    page: z.coerce.number().int().min(1).default(1),
    limit: z.coerce.number().int().min(1).max(100).default(20),
    sortBy: z.enum(['slotCode', 'createdAt', 'structureType']).default('slotCode'),
    sortOrder: z.enum(['asc', 'desc']).optional(),
    status: csv(SLOT_STATUSES).optional(),
    vehicleClass: z.enum(VEHICLE_CLASSES).optional(),
    slotUsage: z.enum(SLOT_USAGES).optional(),
    structureType: z.enum(STRUCTURE_TYPES).optional(),
    locationNodeId: idStr.optional(),
    isEvCharging: bool.optional(),
    allotted: bool.optional(),
    offerable: bool.optional(),
    unitId: idStr.optional(),
    q: z
      .string()
      .trim()
      .min(1)
      .max(LIMITS.slotCodeMax)
      .transform(s => s.toUpperCase())
      .optional(),
  })
  .strict();
export type SlotListQuery = z.infer<typeof slotList>;

export const mapQuery = z.object({ locationNodeId: idStr }).strict();
export const emptyQuery = z.object({}).strict();

export const slotSchemas = {
  idParam,
  slotCreate,
  slotPatch,
  slotBulk,
  slotArchive,
  slotRestore,
  versionQuery,
  slotList,
  mapQuery,
  emptyQuery,
};
