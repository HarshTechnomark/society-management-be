import { z } from 'zod';
import { BILL_STATUSES, LIMITS, MATCH_STATUSES, TDS_SECTIONS } from './vendors.constants';
import {
  csvEnum,
  id,
  ids,
  idParam,
  optText,
  page,
  paise,
  q,
  qid,
  reason,
  sortBy,
  text,
  version,
  versionOnly,
  ymd,
} from './vendors.validation';

/** Part 21.3 schemas: vendor bills, TDS preview, submit, withdraw, cancel (8.4). */
export { idParam, versionOnly };

export const billList = z
  .object({
    status: csvEnum(BILL_STATUSES).optional(),
    vendorId: qid.optional(),
    purchaseOrderId: qid.optional(),
    matchStatus: z.enum(MATCH_STATUSES).optional(),
    financialYear: z
      .string()
      .regex(/^\d{4}-\d{2}$/, 'Use YYYY-YY')
      .optional(),
    dueBefore: ymd.optional(),
    q: q.optional(),
    sortBy: sortBy(['billDate', 'dueDate', 'totalPaise', 'createdAt'] as const),
    ...page,
  })
  .strict();
export const tdsPreview = z
  .object({
    vendorId: qid,
    taxableValuePaise: z.coerce.number().int().min(1).max(LIMITS.billTaxableMax),
    billDate: ymd,
    tdsSection: z.enum(TDS_SECTIONS).optional(),
    excludeBillId: qid.optional(),
  })
  .strict();
const invoiceNo = z
  .string()
  .trim()
  .min(1)
  .max(LIMITS.invoiceNoMax)
  .regex(/^[A-Za-z0-9/\-_. ]+$/, 'Letters, digits, space and / - _ . only')
  .transform(v => v.toUpperCase());
const billFields = {
  purchaseOrderId: id.nullable(),
  vendorContractId: id.nullable(),
  vendorInvoiceNo: invoiceNo,
  billDate: ymd,
  dueDate: ymd.nullable(),
  description: optText(500),
  ledgerAccountCode: z.string().trim().min(1).max(20).nullable(),
  taxableValuePaise: z.number().int().min(1).max(LIMITS.billTaxableMax),
  cgstPaise: paise(LIMITS.billTaxableMax),
  sgstPaise: paise(LIMITS.billTaxableMax),
  igstPaise: paise(LIMITS.billTaxableMax),
  roundOffPaise: z.number().int().min(-LIMITS.roundOffMax).max(LIMITS.roundOffMax),
  totalPaise: z
    .number()
    .int()
    .min(1)
    .max(LIMITS.billTaxableMax * 2),
  itcEligible: z.boolean(),
  tdsSection: z.enum(TDS_SECTIONS),
  tdsPaise: paise(LIMITS.billTaxableMax),
  tdsOverrideReason: text(LIMITS.reasonMin, LIMITS.reasonMax).nullable(),
  varianceReason: text(LIMITS.reasonMin, LIMITS.reasonMax).nullable(),
  fileIds: ids(0, LIMITS.billFilesMax),
};
const dueCheck = <T extends z.ZodTypeAny>(s: T) =>
  s.superRefine((raw, c) => {
    const v = raw as {
      billDate?: string;
      dueDate?: string | null;
      tdsPaise?: number;
      taxableValuePaise?: number;
    };
    if (v.billDate && v.dueDate && v.dueDate < v.billDate)
      c.addIssue({ code: 'custom', path: ['dueDate'], message: 'Must be on or after the bill date' });
  });
export const billCreate = dueCheck(
  z
    .object({
      vendorId: id,
      ...billFields,
      purchaseOrderId: billFields.purchaseOrderId.optional(),
      vendorContractId: billFields.vendorContractId.optional(),
      dueDate: billFields.dueDate.optional(),
      ledgerAccountCode: billFields.ledgerAccountCode.optional(),
      cgstPaise: billFields.cgstPaise.default(0),
      sgstPaise: billFields.sgstPaise.default(0),
      igstPaise: billFields.igstPaise.default(0),
      roundOffPaise: billFields.roundOffPaise.default(0),
      totalPaise: billFields.totalPaise.optional(),
      itcEligible: billFields.itcEligible.default(true),
      tdsSection: billFields.tdsSection.optional(),
      tdsPaise: billFields.tdsPaise.optional(),
      tdsOverrideReason: billFields.tdsOverrideReason.optional(),
      varianceReason: billFields.varianceReason.optional(),
      fileIds: billFields.fileIds.default([]),
    })
    .strict(),
);
export const billPatch = dueCheck(
  z
    .object({ ...billFields, version })
    .partial()
    .required({ version: true })
    .strict(),
);
export const billWithdraw = z
  .object({ reason: text(LIMITS.shortReasonMin, LIMITS.reasonMax), version })
  .strict();
export const billCancel = z.object({ reason, version }).strict();

export type BillListQuery = z.infer<typeof billList>;
export type TdsPreviewQuery = z.infer<typeof tdsPreview>;
export type BillCreateInput = z.infer<typeof billCreate>;
export type BillPatchInput = z.infer<typeof billPatch>;
