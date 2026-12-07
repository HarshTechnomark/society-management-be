import { z } from 'zod';
import {
  CESSATION_REASONS,
  DUPLICATE_REASONS,
  EXPORT_FORMATS,
  LIMITS,
  MEMBER_CLASSES,
  NOMINEE_RELATIONSHIPS,
  REGISTER_KINDS,
  SHARE_CERTIFICATE_STATUSES,
  SHARE_CERTIFICATE_TYPES,
} from './documents.constants';
import {
  csvEnum,
  id,
  ids,
  mobile,
  optText,
  page,
  percent2,
  q,
  qid,
  sortBy,
  text,
  version,
  ymd,
} from './documents.validation';

/**
 * Part 23.3 schemas: member register, nominations, register exports, share certificates, my membership (8.6, 8.7). Date rules against today
 * (admission not in the future, cease up to today + 30) are checked in the service.
 */
const shareFields = {
  sharesHeld: z.number().int().min(0).max(LIMITS.sharesMax).optional(),
  shareNoFrom: z.number().int().min(1).optional(),
  shareNoTo: z.number().int().min(1).optional(),
  amountPaidPaise: z.number().int().min(0).max(1_000_000_000).optional(),
};
type ShareFields = {
  memberClass: string;
  sharesHeld?: number;
  shareNoFrom?: number;
  shareNoTo?: number;
  amountPaidPaise?: number;
};
/** ORDINARY only; `shareNoTo − shareNoFrom + 1 = sharesHeld`; other classes 0 or absent. */
const sharesRule = (v: ShareFields) => {
  if (v.memberClass !== 'ORDINARY')
    return !v.sharesHeld && !v.shareNoFrom && !v.shareNoTo && !v.amountPaidPaise;
  if (v.shareNoFrom === undefined && v.shareNoTo === undefined) return true;
  return (
    v.shareNoFrom !== undefined &&
    v.shareNoTo !== undefined &&
    v.shareNoTo >= v.shareNoFrom &&
    v.shareNoTo - v.shareNoFrom + 1 === (v.sharesHeld ?? 0)
  );
};
const SHARES = { message: 'Share numbers do not match the shares held', path: ['shareNoTo'] };
const admission = {
  memberClass: z.enum(MEMBER_CLASSES),
  fatherOrSpouseName: optText(150),
  address: text(5, 300).optional(),
  occupation: optText(100),
  admissionDate: ymd,
  entryDate: ymd.optional(),
  admissionResolutionNo: optText(40),
  entranceFeePaise: z.number().int().min(0).max(100_000_000).optional(),
  ...shareFields,
  notes: optText(500),
};
export const memberCreate = z
  .object({ unitId: id, residentId: id, ...admission })
  .strict()
  .refine(sharesRule, SHARES)
  .refine(v => !v.entryDate || v.entryDate >= v.admissionDate, {
    message: 'Entry date cannot be before the admission date',
    path: ['entryDate'],
  });
export const memberList = z
  .object({
    unitId: qid.optional(),
    status: z.enum(['ACTIVE', 'CEASED']).optional(),
    memberClass: z.enum(MEMBER_CLASSES).optional(),
    asOn: ymd.optional(),
    q: q.optional(),
    ...page,
    sortBy: sortBy(['registerNo', 'memberName', 'admissionDate']),
  })
  .strict();
/** BR-23-33: any other key → 400. */
export const memberPatch = z
  .object({
    version,
    fatherOrSpouseName: optText(150),
    occupation: optText(100),
    address: text(5, 300).optional(),
    notes: optText(500),
    entranceFeePaise: z.number().int().min(0).max(100_000_000).optional(),
    admissionResolutionNo: optText(40),
  })
  .strict();
export const memberCease = z
  .object({
    version,
    ceasedOn: ymd,
    cessationReason: z.enum(CESSATION_REASONS),
    promoteEntryId: id.optional(),
    notes: optText(500),
  })
  .strict();
/**
 * One import row. The request schema only checks the row count; the service parses each row with this schema, so a bad class or date
 * is an error of that row in the dry run (and `422 IMPORT_INVALID` for a real run), not a 400 for the whole file.
 */
export const importRow = z
  .object({
    unitId: id.optional(),
    unitLabel: z.string().trim().min(1).max(30).optional(),
    residentId: id.optional(),
    residentName: z.string().trim().min(2).max(150).optional(),
    registerNo: z.number().int().min(1).max(999_999).optional(),
    ...admission,
    memberClass: z.enum(MEMBER_CLASSES, { error: 'Use ORDINARY, JOINT or NOMINAL' }),
  })
  .strict()
  .refine(v => v.unitId !== undefined || v.unitLabel !== undefined, {
    message: 'Give unitId or unitLabel',
    path: ['unitId'],
  })
  .refine(v => v.residentId !== undefined || v.residentName !== undefined, {
    message: 'Give residentId or residentName',
    path: ['residentId'],
  })
  .refine(sharesRule, SHARES);
export const memberImport = z
  .object({
    dryRun: z.boolean(),
    rows: z.array(z.record(z.string(), z.unknown())).min(1).max(LIMITS.importRowsMax),
  })
  .strict();

const nominee = z
  .object({
    nomineeName: text(2, 150),
    relationship: z.enum(NOMINEE_RELATIONSHIPS),
    nomineeDateOfBirth: ymd.optional(),
    nomineeAddress: text(5, 300),
    nomineeMobile: mobile.optional(),
    sharePercent: percent2(0.01, 100),
    guardianName: text(2, 150).optional(),
  })
  .strict();
export const nominationCreate = z
  .object({
    nominationDate: ymd,
    nominees: z.array(nominee).min(1).max(LIMITS.nomineesMax),
    witnessName: optText(150),
    formFileId: id.optional(),
  })
  .strict();
export const nominationRevoke = z.object({ reason: text(5, LIMITS.reasonMax) }).strict();

export const registerExportCreate = z
  .object({ register: z.enum(REGISTER_KINDS), format: z.enum(EXPORT_FORMATS), asOn: ymd.optional() })
  .strict();

export const shareCreate = z
  .object({
    unitId: id,
    holders: ids(1, LIMITS.holdersMax).optional(),
    sharesCount: z.number().int().min(1).max(LIMITS.sharesMax).optional(),
    faceValuePaise: z.number().int().min(LIMITS.faceValueMinPaise).max(LIMITS.faceValueMaxPaise).optional(),
    paidUpPaise: z.number().int().min(0).optional(),
    issueDate: ymd.optional(),
  })
  .strict();
export const sharePatch = z
  .object({
    version,
    holders: ids(1, LIMITS.holdersMax).optional(),
    sharesCount: z.number().int().min(1).max(LIMITS.sharesMax).optional(),
    paidUpPaise: z.number().int().min(0).optional(),
    issueDate: ymd.optional(),
  })
  .strict();
export const shareList = z
  .object({
    status: csvEnum(SHARE_CERTIFICATE_STATUSES).optional(),
    unitId: qid.optional(),
    certificateType: z.enum(SHARE_CERTIFICATE_TYPES).optional(),
    q: q.optional(),
    ...page,
    sortBy: sortBy(['shareNoFrom', 'issueDate', 'certificateNo']),
  })
  .strict();
/** `LOST` without `indemnityFileId` is `422 INDEMNITY_REQUIRED` from the service (8.7), not a 400. */
export const shareDuplicate = z
  .object({ reason: z.enum(DUPLICATE_REASONS), indemnityFileId: id.optional() })
  .strict();
export const shareCancel = z.object({ version, reason: text(10, LIMITS.reasonMax) }).strict();
export type MemberCreate = z.infer<typeof memberCreate>;
export type MemberListQuery = z.infer<typeof memberList>;
export type NominationCreate = z.infer<typeof nominationCreate>;
export type ShareCreate = z.infer<typeof shareCreate>;
