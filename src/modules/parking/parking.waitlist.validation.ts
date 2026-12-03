import { z } from 'zod';
import { DRAW_STATUSES, LIMITS, VEHICLE_CLASSES, WAITLIST_STATUSES } from './parking.constants';
import { seedTextOk } from './parking.rules';

/** Zod schemas of part 19.4 (8.16, 8.17, 8.20). Bodies and queries are `.strict()`; ids `^[1-9]\d{0,19}$`. */
const idStr = z
  .string()
  .regex(/^[1-9]\d{0,19}$/, 'Not a valid id')
  .transform(Number)
  .refine(n => Number.isSafeInteger(n), 'Not a valid id');
const idNum = z.coerce.number().int().positive().max(Number.MAX_SAFE_INTEGER);
const version = z.number().int().min(1);
const ymd = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/, 'Use YYYY-MM-DD')
  .refine(v => {
    const d = new Date(`${v}T00:00:00.000Z`);
    return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === v;
  }, 'Not a real date');
const optionalNote = z.string().trim().max(LIMITS.preferenceNoteMax).optional();

export const idParam = z.object({ id: idStr }).strict();
export const drawKeyParam = z
  .object({ drawKey: z.string().regex(/^PLO-\d{4}-\d{2}-\d{6}$/, 'Not a valid draw key') })
  .strict();

const statuses = z
  .union([z.string(), z.array(z.string())])
  .transform(v =>
    (Array.isArray(v) ? v : [v])
      .flatMap(s => s.split(','))
      .map(s => s.trim())
      .filter(Boolean),
  )
  .pipe(z.array(z.enum(WAITLIST_STATUSES)).min(1).max(WAITLIST_STATUSES.length));

/** 8.16 list query. `sortBy=queue` is the BR-19-53 order and ignores `sortOrder` (asc only). */
export const adminList = z
  .object({
    vehicleClass: z.enum(VEHICLE_CLASSES).optional(),
    status: statuses.optional(),
    unitId: idNum.optional(),
    drawRef: z.string().trim().min(1).max(30).optional(),
    sortBy: z.enum(['queue', 'queuedAt', 'createdAt']).default('queue'),
    sortOrder: z.enum(['asc', 'desc']).default('desc'),
    page: z.coerce.number().int().min(1).default(1),
    limit: z.coerce.number().int().min(1).max(100).default(20),
  })
  .strict();

const joinFields = {
  unitId: z.number().int().positive(),
  vehicleClass: z.enum(VEHICLE_CLASSES),
  wantsEv: z.boolean().optional(),
  preferCovered: z.boolean().optional(),
  preferenceNote: optionalNote,
};
/** 8.20 resident join. */
export const meJoin = z.object(joinFields).strict();
/** 8.16 add on behalf (`queuedAt` only to onboard a paper list: a past instant up to 5 years back, checked by the service). */
export const adminJoin = z
  .object({ ...joinFields, queuedAt: z.string().datetime({ offset: true }).optional() })
  .strict();

export const offer = z
  .object({
    version,
    slotId: z.number().int().positive(),
    ignorePreference: z.boolean().optional(),
    overrideReason: z.string().trim().min(LIMITS.overrideReasonMin).max(LIMITS.overrideReasonMax).optional(),
  })
  .strict();
export const accept = z.object({ version, fromDate: ymd.optional() }).strict();
const reason = z.string().trim().min(1).max(300).optional();
export const adminDecline = z.object({ version, reason }).strict();
export const adminWithdraw = z.object({ version, reason }).strict();
export const meVersion = z.object({ version }).strict();

/** 8.17 run: 1–200 distinct slot ids, 8–120 printable characters of seed (BR-19-56). */
export const runDraw = z
  .object({
    vehicleClass: z.enum(VEHICLE_CLASSES),
    slotIds: z
      .array(z.number().int().positive())
      .min(LIMITS.drawSlotsMin)
      .max(LIMITS.drawSlotsMax)
      .refine(a => new Set(a).size === a.length, 'Slot ids must be distinct'),
    seedText: z
      .string()
      .refine(
        seedTextOk,
        `Seed text must be ${LIMITS.seedTextMin} to ${LIMITS.seedTextMax} printable characters`,
      ),
  })
  .strict();
/** Draws list query (deviation, see README): newest first. `status` is a comma list of draw statuses. */
export const drawList = z
  .object({
    vehicleClass: z.enum(VEHICLE_CLASSES).optional(),
    status: z
      .union([z.string(), z.array(z.string())])
      .transform(v =>
        (Array.isArray(v) ? v : [v])
          .flatMap(s => s.split(','))
          .map(s => s.trim())
          .filter(Boolean),
      )
      .pipe(z.array(z.enum(DRAW_STATUSES)).min(1).max(DRAW_STATUSES.length))
      .optional(),
    page: z.coerce.number().int().min(1).default(1),
    limit: z.coerce.number().int().min(1).max(100).default(20),
  })
  .strict();
export const confirmDraw = z.object({ confirm: z.literal(true) }).strict();
export const rejectDraw = z.object({ reason: z.string().trim().min(5).max(300) }).strict();

export type AdminListQuery = z.infer<typeof adminList>;
export type JoinBody = z.infer<typeof adminJoin>;
export type OfferBody = z.infer<typeof offer>;
export type AcceptBody = z.infer<typeof accept>;
export type RunDrawBody = z.infer<typeof runDraw>;
export type DrawListQuery = z.infer<typeof drawList>;
