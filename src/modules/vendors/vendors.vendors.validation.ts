import { z } from 'zod';
import {
  BANK_DECISIONS,
  BANK_STATUSES,
  BILLING_CYCLES,
  CONTRACT_STATUSES,
  CONTRACT_TYPES,
  ENTITY_TYPES,
  GST_REGISTRATION_TYPES,
  KYC_DOC_TYPES,
  LIMITS,
  PORTAL_STATUSES,
  TDS_SECTIONS,
  VENDOR_CATEGORIES,
  VENDOR_STATUSES,
} from './vendors.constants';
import {
  bool,
  csvEnum,
  dec4,
  id,
  ids,
  idParam,
  mobile,
  optText,
  page,
  paise,
  q,
  qid,
  reason,
  shortReason,
  sortBy,
  text,
  version,
  versionOnly,
  ymd,
} from './vendors.validation';

/**
 * Part 21.1 schemas: vendors (8.1) and contracts (8.2). GSTIN, PAN and IFSC are only shape-checked here (trim, uppercase, length): their codes are
 * `400 INVALID_GSTIN` / `INVALID_PAN` / `INVALID_IFSC`, raised by `vendors.gstin.ts` in the service, not `VALIDATION_FAILED`.
 */
export { idParam, versionOnly };
const upper = (max: number) =>
  z
    .string()
    .trim()
    .max(max)
    .transform(v => v.toUpperCase());

// ------------------------------------------------------------------ 8.1 vendors
export const vendorList = z
  .object({
    q: q.optional(),
    status: csvEnum(VENDOR_STATUSES).optional(),
    category: z.enum(VENDOR_CATEGORIES).optional(),
    bankStatus: z.enum(BANK_STATUSES).optional(),
    kycExpiring: bool.optional(),
    portalStatus: z.enum(PORTAL_STATUSES).optional(),
    sortBy: sortBy(['legalName', 'vendorCode', 'createdAt', 'ratingAvg'] as const),
    ...page,
  })
  .strict();

/** Deviation row 70: `GET /vendors/options` (vendor picker of PO, bill, contract and work order forms). */
export const vendorOptions = z
  .object({
    q: q.optional(),
    includeInactive: bool.optional(),
    limit: z.coerce.number().int().min(1).max(LIMITS.pageMax).default(LIMITS.pageDefault),
  })
  .strict();

const kycDocument = z
  .object({ docType: z.enum(KYC_DOC_TYPES), fileId: id, validUntil: ymd.nullable() })
  .strict();
const vendorFields = {
  legalName: text(LIMITS.legalNameMin, LIMITS.legalNameMax),
  tradeName: optText(LIMITS.legalNameMax),
  entityType: z.enum(ENTITY_TYPES),
  primaryCategory: z.enum(VENDOR_CATEGORIES),
  otherCategories: z
    .array(z.enum(VENDOR_CATEGORIES))
    .max(LIMITS.otherCategoriesMax)
    .refine(a => new Set(a).size === a.length, 'Categories must be distinct'),
  gstRegistrationType: z.enum(GST_REGISTRATION_TYPES),
  gstin: upper(20).nullable(),
  pan: upper(20).nullable(),
  msmeUdyamNo: upper(40)
    .pipe(z.string().regex(/^UDYAM-[A-Z]{2}-\d{2}-\d{7}$/, 'Use UDYAM-XX-00-0000000'))
    .nullable(),
  contactName: text(2, LIMITS.contactNameMax),
  mobile,
  altMobile: mobile.nullable(),
  email: z.string().trim().toLowerCase().email().max(254).nullable(),
  addressLine1: optText(200),
  addressLine2: optText(200),
  city: optText(80),
  stateCode: z
    .string()
    .regex(/^(0[1-9]|[12]\d|3[0-8]|97)$/, 'Not a GST state code')
    .nullable(),
  pincode: z
    .string()
    .regex(/^[1-9]\d{5}$/, 'Use a 6-digit PIN code')
    .nullable(),
  defaultTdsSection: z.enum(TDS_SECTIONS),
  defaultTdsRatePct: dec4(2)
    .refine(v => Number(v) <= LIMITS.tdsRateMax, 'At most 30%')
    .nullable(),
  paymentTermsDays: z.number().int().min(0).max(LIMITS.paymentTermsMax),
  kycDocuments: z.array(kycDocument).max(LIMITS.kycDocsMax),
  notes: optText(1000),
};
const vendorChecks = <T extends z.ZodTypeAny>(s: T) =>
  s.superRefine((raw, c) => {
    const v = raw as Record<string, unknown>;
    if (v.altMobile && v.altMobile === v.mobile)
      c.addIssue({ code: 'custom', path: ['altMobile'], message: 'Must differ from the mobile' });
    const others = v.otherCategories as string[] | undefined;
    if (others && v.primaryCategory && others.includes(v.primaryCategory as string))
      c.addIssue({
        code: 'custom',
        path: ['otherCategories'],
        message: 'Must not repeat the primary category',
      });
  });
export const vendorCreate = vendorChecks(
  z
    .object({
      ...vendorFields,
      tradeName: vendorFields.tradeName,
      otherCategories: vendorFields.otherCategories.default([]),
      gstin: vendorFields.gstin.optional(),
      pan: vendorFields.pan.optional(),
      msmeUdyamNo: vendorFields.msmeUdyamNo.optional(),
      altMobile: vendorFields.altMobile.optional(),
      email: vendorFields.email.optional(),
      stateCode: vendorFields.stateCode.optional(),
      pincode: vendorFields.pincode.optional(),
      defaultTdsSection: vendorFields.defaultTdsSection.default('NONE'),
      defaultTdsRatePct: vendorFields.defaultTdsRatePct.default(null),
      paymentTermsDays: vendorFields.paymentTermsDays.default(30),
      kycDocuments: vendorFields.kycDocuments.default([]),
    })
    .strict(),
);
export const vendorPatch = vendorChecks(
  z
    .object({ ...vendorFields, version })
    .partial()
    .required({ version: true })
    .strict(),
);
export const vendorStatus = z
  .object({
    status: z.enum(VENDOR_STATUSES),
    reason,
    blacklistedUntil: ymd.nullable().optional(),
    version,
  })
  .strict()
  .refine(v => v.status === 'BLACKLISTED' || v.blacklistedUntil == null, {
    message: 'Only for BLACKLISTED',
    path: ['blacklistedUntil'],
  });
export const bankDetails = z
  .object({
    accountHolder: text(2, LIMITS.bankHolderMax),
    ifsc: upper(20),
    accountNumber: z.string().regex(/^\d{9,18}$/, 'Use 9 to 18 digits'),
    confirmAccountNumber: z.string().max(18),
    cancelledChequeFileId: id.optional(),
    version,
  })
  .strict()
  .refine(v => v.accountNumber === v.confirmAccountNumber, {
    message: 'Account numbers do not match',
    path: ['confirmAccountNumber'],
  });
export const bankVerify = z
  .object({ decision: z.enum(BANK_DECISIONS), reason: optText(LIMITS.reasonMax), version })
  .strict()
  .refine(v => v.decision !== 'REJECT' || (v.reason ?? '').length >= LIMITS.reasonMin, {
    message: 'Give a reason of at least 10 characters',
    path: ['reason'],
  });
export const portalRevoke = z.object({ reason: shortReason, version }).strict();

// ------------------------------------------------------------------ 8.2 contracts
export const contractList = z
  .object({
    vendorId: qid.optional(),
    status: csvEnum(CONTRACT_STATUSES).optional(),
    contractType: z.enum(CONTRACT_TYPES).optional(),
    expiringWithinDays: z.coerce.number().int().min(1).max(365).optional(),
    sortBy: sortBy(['endDate', 'startDate', 'valuePaise', 'createdAt'] as const),
    ...page,
  })
  .strict();
const reminderDays = z
  .array(z.number().int().min(1).max(LIMITS.reminderDaysMax))
  .min(1)
  .max(3)
  .refine(a => new Set(a).size === a.length, 'Values must be distinct');
const contractFields = {
  contractRef: optText(40),
  title: text(3, 150),
  contractType: z.enum(CONTRACT_TYPES),
  scope: optText(2000),
  startDate: ymd,
  endDate: ymd,
  valuePaise: paise(LIMITS.contractValueMax),
  gstIncluded: z.boolean(),
  billingCycle: z.enum(BILLING_CYCLES),
  installmentPaise: paise(LIMITS.contractValueMax).nullable(),
  slaResponseHours: z.number().int().min(1).max(LIMITS.slaResponseMax).nullable(),
  slaResolutionHours: z.number().int().min(1).max(LIMITS.slaResolutionMax).nullable(),
  visitsPerYear: z.number().int().min(0).max(LIMITS.visitsMax).nullable(),
  penaltyTerms: optText(1000),
  reminderDays: reminderDays.nullable(),
  assetIds: ids(0, LIMITS.contractAssetsMax),
  fileIds: ids(0, LIMITS.contractFilesMax),
};
const contractChecks = <T extends z.ZodTypeAny>(s: T) =>
  s.superRefine((raw, c) => {
    const v = raw as Record<string, unknown>;
    const vp = v.valuePaise as number | undefined;
    const ip = v.installmentPaise as number | null | undefined;
    if (vp != null && ip != null && ip > vp)
      c.addIssue({
        code: 'custom',
        path: ['installmentPaise'],
        message: 'Must not exceed the contract value',
      });
    const r = v.slaResponseHours as number | null | undefined;
    const s2 = v.slaResolutionHours as number | null | undefined;
    if (r != null && s2 != null && s2 < r)
      c.addIssue({
        code: 'custom',
        path: ['slaResolutionHours'],
        message: 'Must be at least the response time',
      });
  });
export const contractCreate = contractChecks(
  z
    .object({
      vendorId: id,
      ...contractFields,
      gstIncluded: contractFields.gstIncluded.default(false),
      contractRef: contractFields.contractRef,
      installmentPaise: contractFields.installmentPaise.optional(),
      slaResponseHours: contractFields.slaResponseHours.optional(),
      slaResolutionHours: contractFields.slaResolutionHours.optional(),
      visitsPerYear: contractFields.visitsPerYear.optional(),
      reminderDays: contractFields.reminderDays.optional(),
      assetIds: contractFields.assetIds.default([]),
      fileIds: contractFields.fileIds.default([]),
    })
    .strict(),
);
export const contractPatch = contractChecks(
  z
    .object({ ...contractFields, version })
    .partial()
    .required({ version: true })
    .strict(),
);
export const contractTerminate = z.object({ terminatedOn: ymd, reason, version }).strict();
export const contractRenew = z
  .object({
    startDate: ymd,
    endDate: ymd,
    valuePaise: paise(LIMITS.contractValueMax),
    installmentPaise: paise(LIMITS.contractValueMax).optional(),
    title: text(3, 150).optional(),
    version,
  })
  .strict()
  .refine(v => v.installmentPaise == null || v.installmentPaise <= v.valuePaise, {
    message: 'Must not exceed the contract value',
    path: ['installmentPaise'],
  });

export type VendorCreateInput = z.infer<typeof vendorCreate>;
export type VendorPatchInput = z.infer<typeof vendorPatch>;
export type VendorOptionsQuery = z.infer<typeof vendorOptions>;
export type VendorListQuery = z.infer<typeof vendorList>;
export type VendorStatusInput = z.infer<typeof vendorStatus>;
export type BankDetailsInput = z.infer<typeof bankDetails>;
export type BankVerifyInput = z.infer<typeof bankVerify>;
export type ContractListQuery = z.infer<typeof contractList>;
export type ContractCreateInput = z.infer<typeof contractCreate>;
export type ContractPatchInput = z.infer<typeof contractPatch>;
export type ContractTerminateInput = z.infer<typeof contractTerminate>;
export type ContractRenewInput = z.infer<typeof contractRenew>;
