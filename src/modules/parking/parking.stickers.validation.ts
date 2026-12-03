import { z } from 'zod';
import { LIMITS, REPLACE_REASONS, STICKER_STATUSES, TAG_TYPES } from './parking.constants';
import { normaliseFastagId, normaliseRfidUid, normaliseStickerNo } from './parking.rules';
import { idParam, ymd } from './parking.vehicles.validation';

/** Zod schemas of part 19.2 stickers (8.13). Numbers and tags are upper-cased here; uniqueness is checked by the service. */
export { idParam };
const id = z.number().int().positive().max(Number.MAX_SAFE_INTEGER);
const qid = z.coerce.number().int().positive().max(Number.MAX_SAFE_INTEGER);
const version = z.number().int().positive();
const fee = z.number().int().min(0).max(LIMITS.stickerFeeMaxPaise);
const norm = (fn: (s: string) => string | null, message: string) =>
  z.string().transform((v, c) => {
    const out = fn(v);
    if (out === null) {
      c.addIssue({ code: 'custom', message });
      return z.NEVER;
    }
    return out;
  });
const stickerNo = norm(normaliseStickerNo, 'Use 3 to 30 letters, digits, "/" or "-"');
const rfidUid = norm(normaliseRfidUid, 'Use 8 to 64 hexadecimal characters');
const fastagId = norm(normaliseFastagId, 'Use 16 to 32 hexadecimal characters');
const csvEnum = <T extends readonly [string, ...string[]]>(values: T) =>
  z
    .union([z.string(), z.array(z.string())])
    .transform(v =>
      (Array.isArray(v) ? v : [v])
        .flatMap(s => s.split(','))
        .map(s => s.trim())
        .filter(Boolean),
    )
    .pipe(z.array(z.enum(values)).min(1).max(values.length));

/** BR-19-36: `rfidUid` required for RFID_TAG, `fastagId` for FASTAG_LINKED (and only there). */
const tagFields = (v: { tagType?: string; rfidUid?: string; fastagId?: string }, c: z.RefinementCtx) => {
  const t = v.tagType ?? 'STICKER';
  if (t === 'RFID_TAG' && !v.rfidUid)
    c.addIssue({ code: 'custom', path: ['rfidUid'], message: 'Required for an RFID tag' });
  if (t !== 'RFID_TAG' && v.rfidUid)
    c.addIssue({ code: 'custom', path: ['rfidUid'], message: 'Only for an RFID tag' });
  if (t === 'FASTAG_LINKED' && !v.fastagId)
    c.addIssue({ code: 'custom', path: ['fastagId'], message: 'Required for a FASTag' });
  if (t !== 'FASTAG_LINKED' && v.fastagId)
    c.addIssue({ code: 'custom', path: ['fastagId'], message: 'Only for a FASTag' });
};

export const issue = z
  .object({
    vehicleId: id,
    tagType: z.enum(TAG_TYPES).optional(),
    stickerNo: stickerNo.optional(),
    rfidUid: rfidUid.optional(),
    fastagId: fastagId.optional(),
    issuedOn: ymd.optional(),
    feePaise: fee.optional(),
    note: z.string().trim().max(LIMITS.stickerNoteMax).optional(),
  })
  .strict()
  .superRefine(tagFields);
export const returnBody = z.object({ version, returnedOn: ymd.optional() }).strict();
export const lostBody = z
  .object({
    version,
    lostReportedOn: ymd.optional(),
    note: z.string().trim().max(LIMITS.stickerNoteMax).optional(),
  })
  .strict();
export const revokeBody = z
  .object({ version, reason: z.string().trim().min(LIMITS.reasonMin).max(LIMITS.reasonMax) })
  .strict();
/** Replace: the tag fields are checked against the old sticker's tag type by the service. */
export const replaceBody = z
  .object({
    version,
    reason: z.enum(REPLACE_REASONS),
    stickerNo: stickerNo.optional(),
    rfidUid: rfidUid.optional(),
    fastagId: fastagId.optional(),
    feePaise: fee.optional(),
  })
  .strict();
export const renewBody = z.object({ version, feePaise: fee.optional() }).strict();

export const list = z
  .object({
    status: csvEnum(STICKER_STATUSES).optional(),
    tagType: z.enum(TAG_TYPES).optional(),
    vehicleId: qid.optional(),
    unitId: qid.optional(),
    expiringWithinDays: z.coerce.number().int().min(1).max(90).optional(),
    q: z.string().trim().min(1).max(LIMITS.stickerNoMax).optional(),
    sortBy: z.enum(['issuedOn', 'stickerNo', 'validTo']).default('issuedOn'),
    sortOrder: z.enum(['asc', 'desc']).default('desc'),
    page: z.coerce.number().int().min(1).default(1),
    limit: z.coerce.number().int().min(1).max(100).default(20),
  })
  .strict();

export type StickerIssueInput = z.infer<typeof issue>;
export type StickerReplaceInput = z.infer<typeof replaceBody>;
export type StickerListQuery = z.infer<typeof list>;
