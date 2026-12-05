import { z } from 'zod';
import { LIMITS, SHIFT_STATUSES, STAFF_CATEGORIES } from './staff.constants';
import { HHMM } from './staff.time';

/**
 * Part 20.3 Zod schemas of the roster routes (8.16) and the small pieces the attendance, leave and work schemas of 20.3 share. Bodies and
 * queries are `.strict()`. Rules with their own codes (range length, duty date, duration, overlap) stay in the services.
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
export const idNum = z.number().int().positive().max(Number.MAX_SAFE_INTEGER);
export const qId = z
  .string()
  .regex(/^[1-9]\d{0,19}$/, 'Not a valid id')
  .transform(Number)
  .refine(n => Number.isSafeInteger(n), 'Not a valid id');
export const ymd = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/, 'Use YYYY-MM-DD')
  .refine(v => {
    const d = new Date(`${v}T00:00:00.000Z`);
    return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === v;
  }, 'Not a real date');
export const month = z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/, 'Use YYYY-MM');
export const hhmmStr = z.string().regex(HHMM, 'Use HH:mm');
export const version = z.number().int().min(1);
export const boolQ = z.enum(['true', 'false']).transform(v => v === 'true');
export const page = z.coerce.number().int().min(1).default(1);
export const limit = z.coerce.number().int().min(1).max(LIMITS.pageMax).default(LIMITS.pageDefault);
export const sortOrder = z.enum(['asc', 'desc']).default('desc');
export const reason = (min: number, max: number) => z.string().trim().min(min).max(max);
export const optText = (max: number) => z.string().trim().max(max).nullable().optional();
export const csv = <T extends readonly [string, ...string[]]>(values: T) =>
  z
    .union([z.string(), z.array(z.string())])
    .transform(v =>
      (Array.isArray(v) ? v : [v])
        .flatMap(s => s.split(','))
        .map(s => s.trim())
        .filter(Boolean),
    )
    .pipe(z.array(z.enum(values)).min(1).max(values.length));
export const staffIds = z.array(idNum).min(1).max(LIMITS.staffIdsMax).optional();
export const emptyQuery = z.object({}).strict();

const shiftName = z.string().trim().min(LIMITS.shiftNameMin).max(LIMITS.shiftNameMax);
const postLabel = z.string().trim().min(1).max(LIMITS.postLabelMax).nullable().optional();
const note = optText(LIMITS.shortReasonMax);

export const shiftRow = z
  .object({
    staffId: idNum,
    dutyDate: ymd,
    shiftName,
    startTime: hhmmStr,
    endTime: hhmmStr,
    locationNodeId: idNum.nullable().optional(),
    postLabel,
    note,
  })
  .strict();
export type ShiftRowInput = z.infer<typeof shiftRow>;

export const rosterSchemas = {
  create: z
    .object({
      shifts: z.array(shiftRow).min(1).max(LIMITS.shiftsPerCreate),
      publish: z.boolean().default(false),
    })
    .strict(),
  patch: z
    .object({
      shiftName: shiftName.optional(),
      dutyDate: ymd.optional(),
      startTime: hhmmStr.optional(),
      endTime: hhmmStr.optional(),
      locationNodeId: idNum.nullable().optional(),
      postLabel,
      note,
      version,
    })
    .strict(),
  cancel: z.object({ reason: reason(LIMITS.reasonMin, LIMITS.shortReasonMax), version }).strict(),
  generate: z
    .object({ fromDate: ymd, toDate: ymd, staffIds, skipHolidays: z.boolean().default(false) })
    .strict(),
  publish: z.object({ fromDate: ymd, toDate: ymd, staffIds }).strict(),
};
export type ShiftPatchInput = z.infer<typeof rosterSchemas.patch>;

export const rosterQueries = {
  list: z
    .object({
      fromDate: ymd,
      toDate: ymd,
      staffId: qId.optional(),
      category: z.enum(STAFF_CATEGORIES).optional(),
      status: csv(SHIFT_STATUSES).optional(),
      locationNodeId: qId.optional(),
    })
    .strict(),
};
export type RosterListQuery = z.infer<typeof rosterQueries.list>;
