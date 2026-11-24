import { z } from 'zod';
import { CARD_HOLDER_TYPES, CARD_STATUSES, KEY_STATUSES, KEY_TO_TYPES, LIMITS } from './gate.constants';
import { CARD_NUMBER_RE, KEY_TAG_RE, RFID_RE } from './gate.rules';
import { dateRange, gz } from './gate.sos.validation';

/** Zod schemas of part 17.4 access cards and key register (8.14). Card numbers, RFIDs and key tags are upper-cased before the pattern check. */
const upper = (re: RegExp, msg: string) =>
  z
    .string()
    .trim()
    .transform(v => v.toUpperCase())
    .pipe(z.string().regex(re, msg));
const deposit = z
  .number()
  .int()
  .refine(
    v => v === 0 || (v >= LIMITS.depositMinPaise && v <= LIMITS.depositMaxPaise),
    '0 or 100 to 100000000',
  );
const mobile = z.string().regex(/^[6-9]\d{9}$/, '10-digit Indian mobile');

export const cardSchemas = {
  idParam: gz.idParam,
  create: z
    .object({
      cardNumber: upper(CARD_NUMBER_RE, '3 to 32 letters, digits or dashes'),
      rfidUid: upper(RFID_RE, '8 to 32 hex characters').optional(),
      holderType: z.enum(CARD_HOLDER_TYPES),
      holderName: gz.text(2, 120),
      holderUserId: gz.posInt.optional(),
      unitId: gz.posInt.optional(),
      zoneNodeIds: z
        .array(gz.posInt)
        .max(20)
        .refine(a => new Set(a).size === a.length, 'Duplicate ids')
        .optional(),
      validUntil: gz.ymd.optional(),
      depositPaise: deposit.optional(),
      replacesCardId: gz.posInt.optional(),
    })
    .strict()
    .superRefine((v, c) => {
      if (v.holderType === 'RESIDENT' && !v.unitId)
        c.addIssue({ code: 'custom', path: ['unitId'], message: 'Required for a resident card' });
    }),
  block: z.object({ reason: gz.text(5, 300), version: gz.version }).strict(),
  unblock: z.object({ version: gz.version }).strict(),
  return: z
    .object({
      deductionPaise: z.number().int().min(0).optional(),
      reason: gz.text(5, 300),
      version: gz.version,
    })
    .strict(),
  lost: z
    .object({
      note: gz.text(5, 300),
      chargeReplacementFee: z.boolean().optional(),
      replacementFeePaise: z.number().int().min(0).max(LIMITS.replacementFeeMaxPaise).optional(),
      version: gz.version,
    })
    .strict(),
  cancel: z.object({ reason: gz.text(5, 300), version: gz.version }).strict(),
  list: z
    .object({
      status: z.enum(CARD_STATUSES).optional(),
      holderType: z.enum(CARD_HOLDER_TYPES).optional(),
      unitId: gz.qInt.optional(),
      q: gz.text(1, 100).optional(),
      page: gz.page,
      limit: gz.limit,
      sortBy: z.enum(['createdAt', 'cardNumber']).default('createdAt'),
      sortOrder: gz.sortOrder,
    })
    .strict(),
  /** `GET /gate/access-cards/lookup?cardNumber=` or `?rfidUid=` (exactly one). */
  lookup: z
    .object({
      cardNumber: upper(CARD_NUMBER_RE, '3 to 32 letters, digits or dashes').optional(),
      rfidUid: upper(RFID_RE, '8 to 32 hex characters').optional(),
    })
    .strict()
    .refine(v => !!v.cardNumber !== !!v.rfidUid, {
      message: 'Send cardNumber or rfidUid',
      path: ['cardNumber'],
    }),
};

const keyIssueBase = {
  keyLabel: gz.text(2, 60),
  keyTag: upper(KEY_TAG_RE, '1 to 20 letters, digits or dashes'),
  locationNodeId: gz.posInt.optional(),
  issuedToType: z.enum(KEY_TO_TYPES),
  issuedToName: gz.text(2, 120),
  issuedToMobile: mobile.optional(),
  issuedToUserId: gz.posInt.optional(),
  unitId: gz.posInt.optional(),
  purpose: gz.text(3, 200),
  dueBackAt: gz.iso,
  depositPaise: deposit.optional(),
};
const keyHolder = (
  v: { issuedToType: string; issuedToMobile?: string; unitId?: number },
  c: z.RefinementCtx,
) => {
  if ((v.issuedToType === 'VENDOR' || v.issuedToType === 'OTHER') && !v.issuedToMobile)
    c.addIssue({
      code: 'custom',
      path: ['issuedToMobile'],
      message: 'Required for a vendor or other person',
    });
  if (v.issuedToType === 'RESIDENT' && !v.unitId)
    c.addIssue({ code: 'custom', path: ['unitId'], message: 'Required for a resident' });
};

export const keySchemas = {
  idParam: gz.idParam,
  adminIssue: z
    .object({ ...keyIssueBase, clientEventId: gz.clientEventId.optional() })
    .strict()
    .superRefine(keyHolder),
  gateIssue: z
    .object({
      ...keyIssueBase,
      clientEventId: gz.clientEventId,
      deviceRecordedAt: gz.deviceRecordedAt.optional(),
    })
    .strict()
    .superRefine(keyHolder),
  adminReturn: z
    .object({
      note: gz.text(0, 300).optional(),
      deductionPaise: z.number().int().min(0).optional(),
      version: gz.version,
    })
    .strict(),
  gateReturn: z
    .object({
      note: gz.text(0, 300).optional(),
      deductionPaise: z.number().int().min(0).optional(),
      version: gz.version.optional(),
      clientEventId: gz.clientEventId.optional(),
      deviceRecordedAt: gz.deviceRecordedAt.optional(),
    })
    .strict(),
  lost: z.object({ note: gz.text(5, 300), version: gz.version }).strict(),
  list: z
    .object({
      status: z.enum([...KEY_STATUSES, 'ALL'] as [string, ...string[]]).default('OUT'),
      overdueOnly: gz.bool.optional(),
      keyTag: upper(KEY_TAG_RE, '1 to 20 letters, digits or dashes').optional(),
      q: gz.text(1, 100).optional(),
      from: gz.ymd.optional(),
      to: gz.ymd.optional(),
      page: gz.page,
      limit: gz.limit,
      sortBy: z.enum(['issuedAt', 'dueBackAt']).default('issuedAt'),
      sortOrder: gz.sortOrder,
    })
    .strict()
    .superRefine(dateRange(366)),
};
