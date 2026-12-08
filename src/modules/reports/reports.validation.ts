import { z } from 'zod';
import {
  EXPORT_FORMATS,
  EXPORT_STATUSES,
  FREQUENCIES,
  LIMITS,
  SCHEDULE_STATUSES,
  SORT_DIRS,
  VISIBILITIES,
  CHECK_IDS,
} from './reports.constants';
import { KPI_KEY_RE, PLATFORM_KPI_KEYS, REPORT_KEY_RE } from './reports.registry';

/**
 * Zod schemas of module 24 (section 8). Bodies and fixed queries are `.strict()`. The run query and the `params` objects accept the common
 * keys typed here plus report filters as strings / values (`catchall`): 24.2's `validateParams` seam rejects names a report does not have
 * (400) and types them. `piiClass` is never accepted (5.4, T24-61). Path ids match `^[1-9]\d{0,19}$`.
 */
const idRe = /^[1-9]\d{0,19}$/;
const pathId = z.string().regex(idRe, 'Not a valid id').transform(Number);
export const id = z.number().int().positive().max(Number.MAX_SAFE_INTEGER);
export const qid = z.coerce.number().int().positive().max(Number.MAX_SAFE_INTEGER);
export const version = z.number().int().positive();
export const empty = z.object({}).strict();
const reportKey = z.string().min(3).max(60).regex(REPORT_KEY_RE, 'Not a report key');
const sortDir = z.enum(SORT_DIRS);
const sortBy = z
  .string()
  .min(1)
  .max(40)
  .regex(/^[A-Za-z0-9_]+$/, 'Not a column key');
const columnKey = z
  .string()
  .min(1)
  .max(40)
  .regex(/^[A-Za-z0-9_]+$/, 'Not a column key');
const columns = z
  .array(columnKey)
  .min(1)
  .max(LIMITS.columnsMax)
  .refine(a => new Set(a).size === a.length, 'Columns must be distinct');
const name = z
  .string()
  .trim()
  .min(LIMITS.nameMin)
  .max(LIMITS.nameMax)
  .refine(
    s => ![...s].some(ch => ch.charCodeAt(0) < 32 || ch.charCodeAt(0) === 127),
    'No control characters',
  );
const boolQ = z.enum(['true', 'false']).transform(v => v === 'true');
const pageQ = z.coerce.number().int().min(1).max(1_000_000).default(1);
const limitQ = z.coerce.number().int().min(1).max(LIMITS.pageMax).default(LIMITS.pageDefault);
const noPii = (o: Record<string, unknown>) => !('piiClass' in o);
const NO_PII = { message: 'Unknown field piiClass', path: ['piiClass'] };

export const reportKeyParam = z.object({ reportKey }).strict();
export const idParam = z.object({ id: pathId }).strict();
export const jobIdParam = z
  .object({ jobId: z.string().regex(/^rx_[0-9A-Za-z]{8,32}$/, 'Not an export job id') })
  .strict();
export const kpiKeyParam = z
  .object({ kpiKey: z.string().max(60).regex(KPI_KEY_RE, 'Not a KPI key') })
  .strict();

/** 8.4 common run query + report filters (strings, checked by `validateParams`). */
export const runQuery = z
  .object({
    preset: z.string().max(20).optional(),
    from: z.string().max(10).optional(),
    to: z.string().max(10).optional(),
    asOf: z.string().max(20).optional(),
    financialYear: z.string().max(7).optional(),
    page: pageQ,
    limit: limitQ,
    sortBy: sortBy.optional(),
    sortDir: sortDir.optional(),
    columns: z
      .string()
      .max(40 * 41)
      .transform(s => s.split(',').map(x => x.trim()))
      .pipe(columns)
      .optional(),
    savedReportId: qid.optional(),
    fresh: boolQ.optional(),
  })
  .catchall(z.string().max(200))
  .refine(noPii, NO_PII);
export type RunQuery = z.infer<typeof runQuery>;

/** Report params inside bodies (export, saved, schedule): common date keys plus filters of any JSON scalar or scalar array. */
const scalar = z.union([z.string().max(200), z.number(), z.boolean(), z.null()]);
export const paramsObject = z
  .record(z.string().max(40), z.union([scalar, z.array(z.union([z.string().max(60), z.number()])).max(50)]))
  .refine(o => Object.keys(o).length <= 40, 'Too many params')
  .refine(noPii, NO_PII)
  .refine(o => !('page' in o) && !('limit' in o), 'page and limit are not params');

/** 8.5 export body. */
export const exportBody = z
  .object({
    format: z.enum(EXPORT_FORMATS),
    params: paramsObject.optional(),
    columns: columns.optional(),
    sortBy: sortBy.optional(),
    sortDir: sortDir.optional(),
    unmasked: z.boolean().optional(),
    savedReportId: id.optional(),
  })
  .strict();
/** 8.6 my export jobs. */
export const exportList = z
  .object({ status: z.enum(EXPORT_STATUSES).optional(), page: pageQ, limit: limitQ })
  .strict();

/** 8.7 saved reports. */
export const savedCreate = z
  .object({
    name,
    reportKey,
    params: paramsObject,
    columns: columns.optional(),
    sortBy: sortBy.optional(),
    sortDir: sortDir.optional(),
    visibility: z.enum(VISIBILITIES).optional(),
    sharedRoleKeys: z
      .array(z.string().min(1).max(40))
      .min(1)
      .max(LIMITS.sharedRolesMax)
      .refine(a => new Set(a).size === a.length, 'Role keys must be distinct')
      .optional(),
  })
  .strict();
export const savedPatch = z
  .object({
    name: name.optional(),
    params: paramsObject.optional(),
    columns: columns.nullable().optional(),
    sortBy: sortBy.nullable().optional(),
    sortDir: sortDir.optional(),
    visibility: z.enum(VISIBILITIES).optional(),
    sharedRoleKeys: z
      .array(z.string().min(1).max(40))
      .min(1)
      .max(LIMITS.sharedRolesMax)
      .refine(a => new Set(a).size === a.length, 'Role keys must be distinct')
      .nullable()
      .optional(),
    version,
  })
  .strict();
export const savedList = z
  .object({
    scope: z.enum(['mine', 'shared', 'all']).default('all'),
    reportKey: reportKey.optional(),
    q: z.string().trim().min(1).max(40).optional(),
    sortBy: z.enum(['name', 'updatedAt', 'lastRunAt']).default('updatedAt'),
    sortDir: sortDir.default('DESC'),
    page: pageQ,
    limit: limitQ,
  })
  .strict();

/** 8.8 schedules. Cross-field rules (day per frequency, minutes multiple of 5, CUSTOM) are 422 SCHEDULE_INVALID in the service. */
const recipient = z.union([
  z.object({ type: z.literal('ROLE'), roleKey: z.string().min(1).max(40) }).strict(),
  z.object({ type: z.literal('USER'), userId: id }).strict(),
]);
const timeOfDay = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'Use HH:mm');
export const scheduleCreate = z
  .object({
    name,
    reportKey,
    params: paramsObject,
    columns: columns.optional(),
    sortBy: sortBy.optional(),
    sortDir: sortDir.optional(),
    savedReportId: id.optional(),
    format: z.enum(EXPORT_FORMATS),
    frequency: z.enum(FREQUENCIES),
    dayOfWeek: z.number().int().min(1).max(7).optional(),
    dayOfMonth: z.number().int().min(1).max(28).optional(),
    timeOfDay,
    recipients: z.array(recipient).min(1).max(LIMITS.recipientsMax),
  })
  .strict();
export const schedulePatch = z
  .object({
    name: name.optional(),
    params: paramsObject.optional(),
    columns: columns.nullable().optional(),
    sortBy: sortBy.nullable().optional(),
    sortDir: sortDir.optional(),
    format: z.enum(EXPORT_FORMATS).optional(),
    frequency: z.enum(FREQUENCIES).optional(),
    dayOfWeek: z.number().int().min(1).max(7).nullable().optional(),
    dayOfMonth: z.number().int().min(1).max(28).nullable().optional(),
    timeOfDay: timeOfDay.optional(),
    recipients: z.array(recipient).min(1).max(LIMITS.recipientsMax).optional(),
    version,
  })
  .strict();
export const scheduleList = z
  .object({
    status: z.enum(SCHEDULE_STATUSES).optional(),
    reportKey: reportKey.optional(),
    page: pageQ,
    limit: limitQ,
  })
  .strict();
/** Pause / resume / run-now take no body (or an empty one); state actions do not carry `version` (8.8). */
export const stateBody = empty;

/** 8.2 trend. */
export const trendQuery = z
  .object({
    days: z.coerce
      .number()
      .int()
      .refine(d => LIMITS.trendDays.includes(d), 'One of 30, 90, 365')
      .default(90),
    dimensionKey: z
      .string()
      .regex(/^(ALL|building:[1-9]\d{0,19})$/, 'ALL or building:<id>')
      .default('ALL'),
  })
  .strict();
/** 8.10 platform trend. */
export const platformTrendQuery = z
  .object({
    kpiKey: z.string().max(60).regex(KPI_KEY_RE, 'Not a KPI key'),
    days: z.coerce
      .number()
      .int()
      .refine(d => LIMITS.trendDays.includes(d), 'One of 30, 90, 365')
      .default(90),
  })
  .strict();
export const PLATFORM_TREND_KEYS: readonly string[] = PLATFORM_KPI_KEYS;

/** 8.9: `check` optional and repeatable (`?check=R1&check=R6`). */
export const reconciliationQuery = z
  .object({
    check: z
      .union([z.enum(CHECK_IDS), z.array(z.enum(CHECK_IDS)).max(CHECK_IDS.length)])
      .transform(v => (Array.isArray(v) ? v : [v]))
      .optional(),
  })
  .strict();
