import { z } from 'zod';
import {
  BULK_CERTIFICATE_TYPES,
  CERTIFICATE_REQUEST_STATUSES,
  CERTIFICATE_TYPES,
  DUPLICATE_REASONS,
  LIMITS,
} from './documents.constants';
import {
  csvEnum,
  id,
  ids,
  mobile,
  optText,
  page,
  q,
  qid,
  sortBy,
  text,
  version,
  ymd,
} from './documents.validation';

/**
 * Part 23.2 schemas: certificate desk (8.5). `details` is strict per type (BR-23-18; unknown keys → 400) and at most 4 KB as JSON. Rules that
 * need today (`expectedSaleDate` today or later, `asOnDate` within 31 days, rent end at most 36 months after start) are checked in the service.
 */
const name150 = text(2, 150);
export const DETAILS = {
  NOC_SALE: z
    .object({ buyerName: name150, expectedSaleDate: ymd.optional(), remarks: optText(200) })
    .strict(),
  NOC_RENT: z
    .object({
      tenantName: name150,
      tenantMobile: mobile.optional(),
      startDate: ymd,
      endDate: ymd,
      remarks: optText(200),
    })
    .strict()
    .refine(v => v.endDate > v.startDate, {
      message: 'End date must be after the start date',
      path: ['endDate'],
    }),
  NOC_LOAN: z
    .object({
      lenderName: name150,
      loanAmountPaise: z.number().int().min(100).max(100_000_000_000),
      loanPurpose: optText(100),
    })
    .strict(),
  ADDRESS_PROOF: z.object({ addressUse: text(3, 100) }).strict(),
  NO_DUES: z.object({ asOnDate: ymd.optional() }).strict(),
  MEMBERSHIP: z.object({ membershipUse: optText(100) }).strict(),
  SHARE_DUPLICATE: z
    .object({
      shareCertificateId: id.optional(),
      reason: z.enum(DUPLICATE_REASONS),
      indemnityFileId: id.optional(),
    })
    .strict(),
} as const;

const base = {
  unitId: id,
  purposeText: optText(LIMITS.reasonMax),
};
const typed = <A extends boolean>(admin: A) =>
  CERTIFICATE_TYPES.map(type =>
    z
      .object({
        ...base,
        ...(admin ? { requesterResidentId: id } : {}),
        certificateType: z.literal(type),
        details: DETAILS[type],
      })
      .strict(),
  );
const sizeOk = (v: { details: unknown }) =>
  Buffer.byteLength(JSON.stringify(v.details ?? {}), 'utf8') <= LIMITS.certificateDetailsBytes;
const SIZE = { message: 'Details are too long', path: ['details'] };
// zod 4: a discriminated union over the literal `certificateType`, each member strict with its own `details`
const [a1, a2, ...ar] = typed(true);
const [r1, r2, ...rr] = typed(false);
export const adminRequestCreate = z
  .discriminatedUnion('certificateType', [a1!, a2!, ...ar])
  .refine(sizeOk, SIZE);
export const residentRequestCreate = z
  .discriminatedUnion('certificateType', [r1!, r2!, ...rr])
  .refine(sizeOk, SIZE);

export const requestList = z
  .object({
    status: csvEnum(CERTIFICATE_REQUEST_STATUSES).optional(),
    certificateType: z.enum(CERTIFICATE_TYPES).optional(),
    unitId: qid.optional(),
    from: ymd.optional(),
    to: ymd.optional(),
    q: q.optional(),
    ...page,
    sortBy: sortBy(['createdAt', 'issuedOn', 'certificateNo']),
  })
  .strict();
export const myRequestList = z
  .object({
    status: csvEnum(CERTIFICATE_REQUEST_STATUSES).optional(),
    unitId: qid.optional(),
    page: page.page,
    limit: page.limit,
  })
  .strict();
export const bulkCreate = z
  .object({
    certificateType: z.enum(BULK_CERTIFICATE_TYPES),
    unitIds: ids(1, LIMITS.bulkUnitsMax),
    purposeText: optText(LIMITS.reasonMax),
  })
  .strict();
export const requestCancel = z
  .object({ version: version.optional(), reason: optText(LIMITS.reasonMax) })
  .strict();
export const waiveFee = z.object({ reason: text(5, LIMITS.reasonMax) }).strict();
export const revokeBody = z.object({ reason: text(10, LIMITS.reasonMax) }).strict();
/** Malformed codes are NOT a 400: the service answers the same 404 CERTIFICATE_NOT_FOUND (BR-23-25). */
export const verifyParam = z.object({ code: z.string() }).strict();
export type AdminRequestCreate = z.infer<typeof adminRequestCreate>;
export type ResidentRequestCreate = z.infer<typeof residentRequestCreate>;
export type RequestListQuery = z.infer<typeof requestList>;
export type BulkCreate = z.infer<typeof bulkCreate>;
