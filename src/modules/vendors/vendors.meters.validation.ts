import { z } from 'zod';
import {
  LIMITS,
  METER_SCOPES,
  METER_STATUSES,
  METER_TYPES,
  READING_FLAGS,
  READING_STATUSES,
  READING_TYPES,
} from './vendors.constants';
import {
  bool,
  csvEnum,
  dec4,
  id,
  ids,
  idParam,
  instant,
  milli,
  optText,
  page,
  q,
  qid,
  rangeMessage,
  rangeOk,
  sortBy,
  text,
  version,
  versionOnly,
  ymd,
} from './vendors.validation';

/** Part 21.5 schemas: utility meters (8.8), readings (8.9) and the resident consumption view (8.9.6). */
export { idParam, versionOnly };

const meterCode = z
  .string()
  .trim()
  .transform(v => v.toUpperCase())
  .pipe(z.string().regex(/^[A-Z0-9][A-Z0-9-]{1,29}$/, 'Use 2 to 30 letters, digits or -'));
const multiplier = dec4(5).refine(v => Number(v) >= 0.0001 && Number(v) <= 10000, '0.0001 to 10000.0000');

// ------------------------------------------------------------------ 8.8 meters
export const meterList = z
  .object({
    meterType: z.enum(METER_TYPES).optional(),
    scope: z.enum(METER_SCOPES).optional(),
    status: csvEnum(METER_STATUSES).optional(),
    unitId: qid.optional(),
    assetId: qid.optional(),
    buildingId: qid.optional(),
    isBillable: bool.optional(),
    q: q.optional(),
    sortBy: sortBy(['meterCode', 'lastReadingDate', 'createdAt'] as const),
    ...page,
  })
  .strict();
export const meterCreate = z
  .object({
    meterCode,
    meterType: z.enum(METER_TYPES),
    scope: z.enum(METER_SCOPES),
    unitId: id.optional(),
    assetId: id.optional(),
    locationNodeId: id.optional(),
    multiplier: multiplier.default('1.0000'),
    isBillable: z.boolean().optional(),
    serialNo: optText(60),
    installedOn: ymd.optional(),
    initialReadingMilli: milli(LIMITS.readingMax).default(0),
    notes: optText(500),
  })
  .strict()
  .superRefine((v, c) => {
    if (v.scope === 'UNIT' && v.unitId == null)
      c.addIssue({ code: 'custom', path: ['unitId'], message: 'Required for UNIT' });
    if (v.scope !== 'UNIT' && v.unitId != null)
      c.addIssue({ code: 'custom', path: ['unitId'], message: 'Only for UNIT' });
    if (v.scope === 'ASSET' && v.assetId == null)
      c.addIssue({ code: 'custom', path: ['assetId'], message: 'Required for ASSET' });
    if (v.scope !== 'ASSET' && v.assetId != null)
      c.addIssue({ code: 'custom', path: ['assetId'], message: 'Only for ASSET' });
  });
export const meterPatch = z
  .object({
    locationNodeId: id.nullable().optional(),
    multiplier: multiplier.optional(),
    isBillable: z.boolean().optional(),
    serialNo: optText(60),
    installedOn: ymd.nullable().optional(),
    initialReadingMilli: milli(LIMITS.readingMax).optional(),
    status: z.enum(['ACTIVE', 'FAULTY', 'REMOVED']).optional(),
    notes: optText(500),
    version,
  })
  .strict();
export const meterReplace = z
  .object({
    replacedOn: ymd,
    finalReadingMilli: milli(LIMITS.readingMax).optional(),
    newMeterCode: meterCode,
    newSerialNo: optText(60),
    newInitialReadingMilli: milli(LIMITS.readingMax),
    version,
  })
  .strict();

// ------------------------------------------------------------------ 8.9 readings
export const readingList = z
  .object({
    meterId: qid.optional(),
    meterType: z.enum(METER_TYPES).optional(),
    scope: z.enum(METER_SCOPES).optional(),
    buildingId: qid.optional(),
    status: csvEnum(READING_STATUSES).optional(),
    flag: csvEnum(READING_FLAGS).optional(),
    from: ymd.optional(),
    to: ymd.optional(),
    route: bool.optional(),
    sortBy: sortBy(['readingDate', 'meterCode', 'consumptionMilli'] as const),
    ...page,
    // the route grid loads a whole tower at once (up to 500 meters, like 8.9.2); other lists keep the page cap
    limit: z.coerce.number().int().min(1).max(LIMITS.readingsPerRequest).default(LIMITS.pageDefault),
  })
  .strict()
  .refine(rangeOk, rangeMessage)
  .refine(v => v.route === true || v.limit <= LIMITS.pageMax, {
    message: `Too big: expected number to be <=${LIMITS.pageMax}`,
    path: ['limit'],
  });
const resetChecks = (
  v: { readingType?: string; consumptionMilli?: number | null; resetReason?: string | null },
  c: z.RefinementCtx,
  path: (string | number)[] = [],
) => {
  if (v.readingType === 'RESET') {
    if (v.consumptionMilli == null)
      c.addIssue({ code: 'custom', path: [...path, 'consumptionMilli'], message: 'Required for RESET' });
    if (!v.resetReason)
      c.addIssue({ code: 'custom', path: [...path, 'resetReason'], message: 'Required for RESET' });
  } else if (v.readingType && v.consumptionMilli != null) {
    c.addIssue({ code: 'custom', path: [...path, 'consumptionMilli'], message: 'Only for RESET' });
  }
};
export const readingItem = z
  .object({
    meterId: id,
    readingDate: ymd,
    readAt: instant.optional(),
    readingMilli: milli(LIMITS.readingMax),
    readingType: z.enum(READING_TYPES).default('NORMAL'),
    consumptionMilli: milli(LIMITS.consumptionMax).optional(),
    resetReason: text(10, 300).optional(),
    photoFileId: id.optional(),
    note: optText(LIMITS.noteMax),
  })
  .strict()
  .superRefine((v, c) => resetChecks(v, c));
export const readingCreate = z
  .object({ readings: z.array(readingItem).min(1).max(LIMITS.readingsPerRequest) })
  .strict();
export const readingPatch = z
  .object({
    readingMilli: milli(LIMITS.readingMax).optional(),
    readingType: z.enum(READING_TYPES).optional(),
    consumptionMilli: milli(LIMITS.consumptionMax).nullable().optional(),
    resetReason: text(10, 300).nullable().optional(),
    photoFileId: id.nullable().optional(),
    note: optText(LIMITS.noteMax),
    version,
  })
  .strict()
  .superRefine((v, c) => resetChecks(v, c));
export const readingReason = z.object({ reason: text(10, 300), version }).strict();
export const readingApprove = z
  .object({
    readingIds: ids(1, LIMITS.approveIdsMax).optional(),
    filter: z
      .object({ meterType: z.enum(METER_TYPES).optional(), buildingId: id.optional(), from: ymd, to: ymd })
      .strict()
      .refine(rangeOk, rangeMessage)
      .optional(),
    includeFlagged: z.boolean().default(false),
  })
  .strict()
  .refine(v => (v.readingIds == null) !== (v.filter == null), {
    message: 'Send exactly one of readingIds or filter',
    path: ['readingIds'],
  });
export const readingImport = z.object({ fileId: id, dryRun: z.boolean() }).strict();

// ------------------------------------------------------------------ 8.9.6 resident view
export const meReadings = z
  .object({
    unitId: qid,
    meterType: z.enum(['WATER', 'ELECTRICITY', 'GAS']).default('WATER'),
    months: z.coerce
      .number()
      .int()
      .min(1)
      .max(LIMITS.residentMonthsMax)
      .default(LIMITS.residentMonthsDefault),
  })
  .strict();

export type MeterListQuery = z.infer<typeof meterList>;
export type MeterCreateInput = z.infer<typeof meterCreate>;
export type MeterPatchInput = z.infer<typeof meterPatch>;
export type MeterReplaceInput = z.infer<typeof meterReplace>;
export type ReadingListQuery = z.infer<typeof readingList>;
export type ReadingItemInput = z.infer<typeof readingItem>;
export type ReadingCreateInput = z.infer<typeof readingCreate>;
export type ReadingPatchInput = z.infer<typeof readingPatch>;
export type ReadingReasonInput = z.infer<typeof readingReason>;
export type ReadingApproveInput = z.infer<typeof readingApprove>;
export type ReadingImportInput = z.infer<typeof readingImport>;
export type MeReadingsQuery = z.infer<typeof meReadings>;
