import { z } from 'zod';
import {
  BLACKLIST_ACTIONS,
  BLACKLIST_STATUSES,
  DECISION_SOURCES,
  DELIVERY_STATUSES,
  ENTRY_STATUSES,
  HOST_TYPES,
  PASS_STATUSES,
  PASS_TYPES,
  VISITOR_TYPES,
  WEEKDAYS,
} from './gate.constants';
import { MOBILE_RE, VEHICLE_RE } from './gate.crypto';

/** Zod schemas of part 17.3 (8.10, 8.11, 8.7.4 resident and admin rows). Bodies and queries are `.strict()` (BR-01-4). */

// ------------------------------------------------------------------ primitives shared with `gate.me.validation.ts`
export const idParam = z.object({ id: z.coerce.number().int().positive() }).strict();
export const version = z.number().int().min(1);
// eslint-disable-next-line no-control-regex
const NO_CONTROL = /^[^\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]*$/;
export const text = (min: number, max: number) =>
  z.string().trim().min(min).max(max).regex(NO_CONTROL, 'No control characters');
const YMD = /^\d{4}-\d{2}-\d{2}$/;
/** `YYYY-MM-DD` (a society date) or an ISO 8601 instant with offset. */
export const dateish = z.string().refine(v => {
  if (YMD.test(v)) {
    const d = new Date(`${v}T00:00:00.000Z`);
    return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === v;
  }
  return z.string().datetime({ offset: true }).safeParse(v).success;
}, 'Use YYYY-MM-DD or an ISO date-time');
export const ymd = z
  .string()
  .regex(YMD, 'Use YYYY-MM-DD')
  .refine(v => {
    const d = new Date(`${v}T00:00:00.000Z`);
    return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === v;
  }, 'Not a real date');
export const isoInstant = z.string().datetime({ offset: true });
export const bool = z
  .union([z.boolean(), z.enum(['true', 'false', '1', '0'])])
  .transform(v => v === true || v === 'true' || v === '1');
export const qText = z.string().trim().min(2).max(50);
export const page = z.coerce.number().int().min(1).default(1);
export const limit = z.coerce.number().int().min(1).max(100).default(20);
export const sortOrder = z.enum(['asc', 'desc']).default('desc');
/** A repeatable query value (`?status=A&status=B` or `?status=A,B`) of an enum. */
export const many = <T extends readonly [string, ...string[]]>(values: T) =>
  z
    .union([z.string(), z.array(z.string())])
    .transform(v =>
      (Array.isArray(v) ? v : [v])
        .flatMap(x => x.split(','))
        .map(x => x.trim())
        .filter(Boolean),
    )
    .pipe(z.array(z.enum(values)).min(1).max(values.length));
export const mobile = z.string().trim().regex(MOBILE_RE, 'A 10-digit Indian mobile starting 6 to 9');
/** BR-17-15: spaces and dashes are removed and letters upper-cased before the pattern check. */
export const vehicle = z
  .string()
  .transform(v => v.replace(/[\s-]/g, '').toUpperCase())
  .pipe(z.string().regex(VEHICLE_RE, '4 to 12 letters and digits'));
const HHMM = /^([01]\d|2[0-3]):[0-5]\d$/;

/** 8.10.3 create pass body (resident and admin; `hostType` is admin only and refused on `/me`). */
export const passBodyShape = {
  passType: z.enum(PASS_TYPES),
  unitId: z.number().int().positive().optional(),
  visitorType: z.enum(VISITOR_TYPES),
  visitorName: text(2, 120),
  visitorMobile: mobile.optional(),
  purpose: text(0, 120).optional(),
  guestCount: z.number().int().min(1).max(200).optional(),
  validFrom: isoInstant.optional(),
  validUntil: isoInstant.optional(),
  maxEntries: z.number().int().min(1).max(20).optional(),
  startDate: ymd.optional(),
  endDate: ymd.optional(),
  daysOfWeek: z
    .array(z.enum(WEEKDAYS))
    .min(1)
    .max(7)
    .refine(a => new Set(a).size === a.length, 'Days must be distinct')
    .optional(),
  windowStart: z.string().regex(HHMM, 'Use HH:MM').optional(),
  windowEnd: z.string().regex(HHMM, 'Use HH:MM').optional(),
  notifyOnEntry: z.boolean().optional(),
  noteForGuard: text(0, 200).optional(),
  sendToVisitor: z.boolean().optional(),
};
type PassBody = { [K in keyof typeof passBodyShape]?: unknown } & { hostType?: string };
/** Field rules of 8.10.3 that depend on `passType` (400 VALIDATION_FAILED; the window rules of BR-17-28 stay 422 in the core). */
export function passBodyRules(v: PassBody, c: z.RefinementCtx, admin: boolean): void {
  const need = (k: string) => c.addIssue({ code: 'custom', path: [k], message: 'Required' });
  if (v.passType === 'ONE_TIME') {
    if (!v.validFrom) need('validFrom');
    if (!v.validUntil) need('validUntil');
    for (const k of ['startDate', 'endDate', 'daysOfWeek', 'windowStart', 'windowEnd'] as const)
      if (v[k] !== undefined) c.addIssue({ code: 'custom', path: [k], message: 'Only for a RECURRING pass' });
  } else if (v.passType === 'RECURRING') {
    for (const k of ['startDate', 'endDate', 'daysOfWeek', 'windowStart', 'windowEnd'] as const)
      if (v[k] === undefined) need(k);
    for (const k of ['validFrom', 'validUntil', 'maxEntries'] as const)
      if (v[k] !== undefined) c.addIssue({ code: 'custom', path: [k], message: 'Only for a ONE_TIME pass' });
  }
  const hostSociety = admin && v.hostType === 'SOCIETY';
  if (!hostSociety && v.unitId === undefined) need('unitId');
  if (hostSociety && v.unitId !== undefined)
    c.addIssue({ code: 'custom', path: ['unitId'], message: 'A society pass has no flat' });
}

// ------------------------------------------------------------------ admin (8.11, 8.10 admin rows, 8.7.4 admin rows)
const entryFilters = {
  status: many(ENTRY_STATUSES).optional(),
  visitorType: many(VISITOR_TYPES).optional(),
  unitId: z.coerce.number().int().positive().optional(),
  buildingId: z.coerce.number().int().positive().optional(),
  gateNodeId: z.coerce.number().int().positive().optional(),
  decisionSource: many(DECISION_SOURCES).optional(),
  from: dateish.optional(),
  to: dateish.optional(),
  q: qText.optional(),
  conflictsOnly: bool.optional(),
  sortBy: z.enum(['createdAt', 'checkedInAt', 'checkedOutAt']).default('createdAt'),
  sortOrder,
};
export type EntryFilters = {
  status?: string[];
  visitorType?: string[];
  unitId?: number;
  buildingId?: number;
  gateNodeId?: number;
  decisionSource?: string[];
  from?: string;
  to?: string;
  q?: string;
  conflictsOnly?: boolean;
  sortBy: 'createdAt' | 'checkedInAt' | 'checkedOutAt';
  sortOrder: 'asc' | 'desc';
};

export const adminSchemas = {
  idParam,
  entries: z.object({ ...entryFilters, page, limit }).strict(),
  exportQuery: z.object(entryFilters).strict(),
  exit: z.object({ reason: text(3, 200), version }).strict(),
  passes: z
    .object({
      unitId: z.coerce.number().int().positive().optional(),
      status: z.enum(PASS_STATUSES).optional(),
      passType: z.enum(PASS_TYPES).optional(),
      hostType: z.enum(HOST_TYPES).optional(),
      from: dateish.optional(),
      to: dateish.optional(),
      q: qText.optional(),
      sortBy: z.enum(['createdAt', 'validFrom', 'startDate']).default('createdAt'),
      sortOrder,
      page,
      limit,
    })
    .strict(),
  createPass: z
    .object({ ...passBodyShape, hostType: z.enum(HOST_TYPES).optional() })
    .strict()
    .superRefine((v, c) => passBodyRules(v, c, true)),
  cancelPass: z.object({ reason: text(0, 200).optional(), version }).strict(),
  deliveries: z
    .object({
      from: dateish.optional(),
      to: dateish.optional(),
      status: z.enum(DELIVERY_STATUSES).optional(),
      unitId: z.coerce.number().int().positive().optional(),
      courierName: z.string().trim().min(1).max(60).optional(),
      sortOrder,
      page,
      limit,
    })
    .strict(),
  returnDelivery: z.object({ reason: text(3, 300), version }).strict(),
  blacklist: z
    .object({
      status: z.enum(BLACKLIST_STATUSES).default('ACTIVE'),
      action: z.enum(BLACKLIST_ACTIONS).optional(),
      q: z.string().trim().min(2).max(50).optional(),
      sortOrder,
      page,
      limit,
    })
    .strict(),
  addBlacklist: z
    .object({
      personName: text(2, 120).optional(),
      mobile: mobile.optional(),
      vehicleNumber: vehicle.optional(),
      action: z.enum(BLACKLIST_ACTIONS),
      reason: text(5, 300),
      expiresAt: isoInstant.optional(),
      photoFileId: z.number().int().positive().optional(),
    })
    .strict()
    .superRefine((v, c) => {
      if (!v.personName && !v.mobile && !v.vehicleNumber)
        c.addIssue({
          code: 'custom',
          path: ['personName'],
          message: 'Give a name, a mobile or a vehicle number',
        });
    }),
  patchBlacklist: z
    .object({
      action: z.enum(BLACKLIST_ACTIONS).optional(),
      reason: text(5, 300).optional(),
      expiresAt: isoInstant.nullable().optional(),
      version,
    })
    .strict(),
  removeBlacklist: z.object({ reason: text(5, 300), version }).strict(),
};
