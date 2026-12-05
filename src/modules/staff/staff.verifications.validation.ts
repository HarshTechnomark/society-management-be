import { z } from 'zod';
import {
  ID_DOCUMENT_TYPES,
  LIMITS,
  PERSON_TYPES,
  RECORD_STATUSES,
  VERIFICATION_TYPES,
} from './staff.constants';
import { bool, csvEnum, id, idParam, qid, reason, version, ymd } from './staff.people.validation';

/** Zod schemas of part 20.1 verifications (8.15). Bodies and queries are `.strict()`. */
export { idParam };
export const linkParam = z
  .object({
    linkId: z
      .string()
      .regex(/^[1-9]\d{0,19}$/, 'Not a valid id')
      .transform(Number),
  })
  .strict();

const text = (min: number, max: number) => z.string().trim().min(min).max(max);
const idLast4 = z
  .string()
  .trim()
  .transform(v => v.toUpperCase())
  .pipe(z.string().regex(/^[A-Z0-9]{4}$/, 'Only the last 4 characters'));
const referenceNo = z
  .string()
  .trim()
  .min(1)
  .max(60)
  .regex(/^[A-Za-z0-9/ -]+$/, 'Letters, digits, spaces, / and - only');

const editable = {
  idDocumentType: z.enum(ID_DOCUMENT_TYPES).nullable().optional(),
  idLast4: idLast4.nullable().optional(),
  title: text(2, 80).nullable().optional(),
  policeStation: text(2, 120).nullable().optional(),
  referenceNo: referenceNo.nullable().optional(),
  submittedOn: ymd,
  verifiedOn: ymd.nullable().optional(),
  expiresOn: ymd.nullable().optional(),
  documentFileId: id.nullable().optional(),
  backFileId: id.nullable().optional(),
};

/** 8.15 POST `/staff/verifications`. */
export const create = z
  .object({
    personType: z.enum(PERSON_TYPES),
    personId: id,
    verificationType: z.enum(VERIFICATION_TYPES),
    status: z.enum(['SUBMITTED', 'VERIFIED']),
    ...editable,
  })
  .strict();
export type VerificationCreateInput = z.infer<typeof create>;

/** 8.15 PATCH: any create field except personType, personId, verificationType, status; plus `version`. */
export const patch = z.object(editable).partial().extend({ version }).strict();
export type VerificationPatchInput = z.infer<typeof patch>;

/** 8.15 `/verify`. */
export const verify = z
  .object({
    verifiedOn: ymd,
    expiresOn: ymd.nullable().optional(),
    documentFileId: id.nullable().optional(),
    version,
  })
  .strict();
export type VerifyInput = z.infer<typeof verify>;
/** 8.15 `/reject`. */
export const reject = z.object({ reason, version }).strict();

/** 8.15 GET list. */
export const list = z
  .object({
    page: z.coerce.number().int().min(1).default(1),
    limit: z.coerce.number().int().min(1).max(LIMITS.pageMax).default(LIMITS.pageDefault),
    sortBy: z.enum(['expiresOn', 'createdAt']).default('expiresOn'),
    sortOrder: z.enum(['asc', 'desc']).optional(),
    personType: z.enum(PERSON_TYPES).optional(),
    personId: qid.optional(),
    verificationType: z.enum(VERIFICATION_TYPES).optional(),
    status: csvEnum(RECORD_STATUSES).optional(),
    current: bool.default(true),
    expiringWithinDays: z.coerce.number().int().min(0).max(LIMITS.reminderDaysMax).optional(),
  })
  .strict()
  .refine(q => q.personId === undefined || q.personType !== undefined, {
    message: 'personId needs personType',
    path: ['personId'],
  });
export type VerificationListQuery = z.infer<typeof list>;

/** 8.15 GET `/:id/document-url`. */
export const documentQuery = z
  .object({
    which: z.enum(['document', 'back']).default('document'),
    disposition: z.enum(['inline', 'attachment']).optional(),
  })
  .strict();

/** 8.15 resident upload: POLICE, SUBMITTED only (`verificationType` / `status` may be sent and must be those). */
export const residentUpload = z
  .object({
    verificationType: z.literal('POLICE').optional(),
    status: z.literal('SUBMITTED').optional(),
    submittedOn: ymd,
    policeStation: text(2, 120).nullable().optional(),
    referenceNo: referenceNo.nullable().optional(),
    documentFileId: id,
  })
  .strict();
export type ResidentUploadInput = z.infer<typeof residentUpload>;
