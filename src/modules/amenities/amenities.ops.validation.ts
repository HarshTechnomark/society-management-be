import { z } from 'zod';
import { DAMAGE_DECISIONS, LIMITS } from './amenities.constants';

/** Zod schemas of part 18.3 operations (8.15 to 8.17) and the gate check-in (8.21). Bodies are `.strict()`. */
const version = z.number().int().min(1);
// eslint-disable-next-line no-control-regex
const NO_CONTROL = /^[^\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]*$/;
const text = (min: number, max: number) =>
  z.string().trim().min(min).max(max).regex(NO_CONTROL, 'No control characters');

export const checkIn = z
  .object({ actualHeadcount: z.number().int().min(1).max(LIMITS.capacityMax).optional(), version })
  .strict();
export const versionOnly = z.object({ version }).strict();
export const damage = z
  .object({
    amountPaise: z.number().int().min(LIMITS.damageMinPaise).max(LIMITS.damageMaxPaise),
    note: text(LIMITS.damageNoteMin, LIMITS.damageNoteMax),
    fileIds: z
      .array(z.number().int().positive())
      .max(LIMITS.damagePhotosMax)
      .refine(a => new Set(a).size === a.length, 'Duplicate file ids')
      .optional(),
    version,
  })
  .strict();
export const decide = z
  .object({
    decision: z.enum(DAMAGE_DECISIONS),
    amountPaise: z.number().int().min(LIMITS.damageMinPaise).max(LIMITS.damageMaxPaise).optional(),
    reason: text(LIMITS.damageReasonMin, LIMITS.damageReasonMax),
    version,
  })
  .strict()
  .superRefine((v, c) => {
    if (v.decision === 'CHARGE' && v.amountPaise === undefined)
      c.addIssue({ code: 'custom', path: ['amountPaise'], message: 'Required to charge' });
  });
export const release = z
  .object({ reason: text(LIMITS.releaseReasonMin, LIMITS.releaseReasonMax), version })
  .strict();

export const gateCheckIn = z
  .object({
    qrToken: z
      .string()
      .regex(/^[A-Z2-7]{32}$/, 'Not a valid QR code')
      .optional(),
    bookingNo: z
      .string()
      .trim()
      .regex(/^BKG\/\d{4}-\d{2}\/\d{4,8}$/, 'Use the booking number, e.g. BKG/2026-27/000123')
      .optional(),
    unitLabel: z.string().trim().min(1).max(20).optional(),
    actualHeadcount: z.number().int().min(1).max(LIMITS.capacityMax).optional(),
  })
  .strict()
  .superRefine((v, c) => {
    const both = !!v.qrToken && !!v.bookingNo;
    if (both || (!v.qrToken && !v.bookingNo))
      c.addIssue({
        code: 'custom',
        path: ['qrToken'],
        message: 'Send either the QR code or the booking number',
      });
    if (v.bookingNo && !v.unitLabel)
      c.addIssue({ code: 'custom', path: ['unitLabel'], message: 'Required with the booking number' });
  });
