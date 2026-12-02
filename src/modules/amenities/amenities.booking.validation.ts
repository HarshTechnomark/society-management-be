import { z } from 'zod';
import { BOOKED_FOR, LIMITS, REFUND_MODES } from './amenities.constants';

/**
 * Zod schemas of part 18.2 (8.8 quote, 8.9 create, 8.12 pay, 8.13 accept-offer, 8.14 cancel). Bodies are strict: a client can never send a price,
 * status, deposit or `bookedByUserId` (section 13, T18-30).
 */
const id = z.coerce.number().int().positive();
const version = z.number().int().min(1);
const text = (min: number, max: number) => z.string().trim().min(min).max(max);
const ymd = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/, 'Use YYYY-MM-DD')
  .refine(
    v =>
      !Number.isNaN(Date.parse(`${v}T00:00:00Z`)) && new Date(`${v}T00:00:00Z`).toISOString().startsWith(v),
    'Not a date',
  );
const startTime = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'Use HH:mm');
const endTime = z.string().regex(/^(([01]\d|2[0-3]):[0-5]\d|24:00)$/, 'Use HH:mm or 24:00');

const slotFields = {
  amenityId: id,
  date: ymd,
  startTime: startTime.optional(),
  endTime: endTime.optional(),
  nights: z.number().int().min(LIMITS.nightsMin).max(LIMITS.nightsMax).optional(),
  headcount: z.number().int().min(1).max(LIMITS.capacityMax),
  isForGuests: z.boolean().default(false),
  purpose: text(LIMITS.purposeMin, LIMITS.purposeMax).optional(),
};

/** Resident quote (8.8): `unitId` required. */
const meQuote = z.object({ ...slotFields, unitId: id }).strict();
/** Resident create (8.9): the quote body plus `joinWaitlist`. */
const meCreate = z.object({ ...slotFields, unitId: id, joinWaitlist: z.boolean().default(false) }).strict();

const adminFields = {
  ...slotFields,
  unitId: id.optional(),
  bookedFor: z.enum(BOOKED_FOR).default('UNIT'),
  overrideRules: z.boolean().default(false),
  overrideReason: text(LIMITS.overrideReasonMin, LIMITS.overrideReasonMax).optional(),
};
type AdminBody = {
  bookedFor: 'UNIT' | 'SOCIETY';
  unitId?: number;
  isForGuests: boolean;
  overrideRules: boolean;
  overrideReason?: string;
};
/** 8.9: SOCIETY forbids `unitId`, `isForGuests` and `overrideRules`; UNIT needs `unitId`; `overrideRules` needs `overrideReason`. */
const adminRefine = (v: AdminBody, c: z.RefinementCtx) => {
  if (v.bookedFor === 'SOCIETY') {
    if (v.unitId !== undefined)
      c.addIssue({ code: 'custom', path: ['unitId'], message: 'Not allowed for a society booking' });
    if (v.isForGuests)
      c.addIssue({ code: 'custom', path: ['isForGuests'], message: 'Not allowed for a society booking' });
    if (v.overrideRules)
      c.addIssue({ code: 'custom', path: ['overrideRules'], message: 'Not allowed for a society booking' });
  } else if (v.unitId === undefined) c.addIssue({ code: 'custom', path: ['unitId'], message: 'Required' });
  if (v.overrideRules && !v.overrideReason)
    c.addIssue({ code: 'custom', path: ['overrideReason'], message: 'Required when overriding the rules' });
  if (!v.overrideRules && v.overrideReason !== undefined)
    c.addIssue({ code: 'custom', path: ['overrideReason'], message: 'Only with overrideRules' });
};
const adminQuote = z.object(adminFields).strict().superRefine(adminRefine);
const adminCreate = adminQuote;

const cancelMe = z
  .object({ reason: text(LIMITS.cancelReasonMin, LIMITS.cancelReasonMax).optional(), version })
  .strict();
const cancelAdmin = z
  .object({
    reason: text(LIMITS.cancelReasonMin, LIMITS.cancelReasonMax),
    refundMode: z.enum(REFUND_MODES).default('FULL'),
    version,
  })
  .strict();
const acceptOffer = z
  .object({ version, purpose: text(LIMITS.purposeMin, LIMITS.purposeMax).optional() })
  .strict();
const pay = z.object({}).strict();

export const bookingSchemas = {
  idParam: z.object({ id }).strict(),
  meQuote,
  meCreate,
  adminQuote,
  adminCreate,
  cancelMe,
  cancelAdmin,
  acceptOffer,
  pay,
};

export type MeQuoteBody = z.infer<typeof meQuote>;
export type MeCreateBody = z.infer<typeof meCreate>;
export type AdminQuoteBody = z.infer<typeof adminQuote>;
export type CancelMeBody = z.infer<typeof cancelMe>;
export type CancelAdminBody = z.infer<typeof cancelAdmin>;
export type AcceptOfferBody = z.infer<typeof acceptOffer>;
