import { z } from 'zod';
import { GST_RATES, LIMITS, LINE_ITEM_TYPES, ORDER_TYPES, PO_STATUSES, UOMS } from './vendors.constants';
import {
  bool,
  csvEnum,
  id,
  ids,
  idParam,
  optText,
  page,
  paise,
  q,
  qid,
  rangeMessage,
  rangeOk,
  reason,
  sortBy,
  text,
  version,
  versionOnly,
  ymd,
} from './vendors.validation';

/** Part 21.2 schemas: purchase orders, submit/withdraw/issue/cancel/close, receipts (8.3). Clients never send amounts (the server computes them). */
export { idParam, versionOnly };

export const poList = z
  .object({
    status: csvEnum(PO_STATUSES).optional(),
    vendorId: qid.optional(),
    from: ymd.optional(),
    to: ymd.optional(),
    q: q.optional(),
    awaitingBill: bool.optional(),
    sortBy: sortBy(['createdAt', 'orderDate', 'totalPaise', 'poNumber'] as const),
    ...page,
  })
  .strict()
  .refine(rangeOk, rangeMessage);

export const poLine = z
  .object({
    itemType: z.enum(LINE_ITEM_TYPES),
    description: text(2, 300),
    hsnSac: z
      .string()
      .regex(/^\d{4,8}$/, 'Use 4 to 8 digits')
      .nullable()
      .optional(),
    uom: z.enum(UOMS),
    quantityMilli: z.number().int().min(1).max(LIMITS.quantityMilliMax),
    ratePaise: paise(LIMITS.ratePaiseMax),
    gstRatePct: z.enum(GST_RATES),
    assetId: id.nullable().optional(),
  })
  .strict();
export const quotation = z
  .object({
    vendorId: id.nullable().optional(),
    vendorName: text(2, 150),
    amountPaise: z.number().int().min(1).max(LIMITS.quotationAmountMax),
    validUntil: ymd.nullable().optional(),
    fileId: id.nullable().optional(),
    note: optText(LIMITS.noteMax),
  })
  .strict();
const poFields = {
  vendorId: id,
  vendorContractId: id.nullable(),
  title: text(3, 150),
  description: optText(2000),
  orderType: z.enum(ORDER_TYPES),
  expectedDeliveryDate: ymd.nullable(),
  deliveryLocationNodeId: id.nullable(),
  ledgerAccountCode: z.string().trim().min(1).max(20).nullable(),
  terms: optText(2000),
  lines: z.array(poLine).min(1).max(LIMITS.poLinesMax),
  quotations: z.array(quotation).max(LIMITS.quotationsMax),
  selectedQuotationNo: z.number().int().min(1).max(LIMITS.quotationsMax).nullable(),
  quotationJustification: text(LIMITS.justificationMin, LIMITS.justificationMax).nullable(),
};
const quotationChecks = <T extends z.ZodTypeAny>(s: T) =>
  s.superRefine((raw, c) => {
    const v = raw as { quotations?: unknown[]; selectedQuotationNo?: number | null };
    const n = v.quotations?.length ?? 0;
    if (v.quotations && n > 0 && v.selectedQuotationNo == null)
      c.addIssue({ code: 'custom', path: ['selectedQuotationNo'], message: 'Select one of the quotations' });
    if (v.selectedQuotationNo != null && v.quotations && v.selectedQuotationNo > n)
      c.addIssue({ code: 'custom', path: ['selectedQuotationNo'], message: 'No such quotation' });
  });
export const poCreate = quotationChecks(
  z
    .object({
      ...poFields,
      vendorContractId: poFields.vendorContractId.optional(),
      expectedDeliveryDate: poFields.expectedDeliveryDate.optional(),
      deliveryLocationNodeId: poFields.deliveryLocationNodeId.optional(),
      ledgerAccountCode: poFields.ledgerAccountCode.optional(),
      quotations: poFields.quotations.default([]),
      selectedQuotationNo: poFields.selectedQuotationNo.optional(),
      quotationJustification: poFields.quotationJustification.optional(),
    })
    .strict(),
);
/** PATCH: `lines` and `quotations`, when sent, replace the lists. */
export const poPatch = quotationChecks(
  z
    .object({ ...poFields, version })
    .partial()
    .required({ version: true })
    .strict(),
);
export const poWithdraw = z
  .object({ reason: text(LIMITS.shortReasonMin, LIMITS.reasonMax), version })
  .strict();
export const poReason = z.object({ reason, version }).strict();
export const poReceipt = z
  .object({
    receivedOn: ymd,
    lines: z
      .array(
        z
          .object({ lineId: id, receivedQtyMilli: z.number().int().min(0).max(LIMITS.quantityMilliMax) })
          .strict(),
      )
      .min(1)
      .max(LIMITS.poLinesMax)
      .refine(a => new Set(a.map(l => l.lineId)).size === a.length, 'Lines must be distinct'),
    reason: reason.optional(),
    fileIds: ids(0, LIMITS.receiptFilesMax).default([]),
    note: optText(500),
    version,
  })
  .strict();

export type PoListQuery = z.infer<typeof poList>;
export type PoCreateInput = z.infer<typeof poCreate>;
export type PoPatchInput = z.infer<typeof poPatch>;
export type PoLineInput = z.infer<typeof poLine>;
export type QuotationInput = z.infer<typeof quotation>;
export type PoReasonInput = z.infer<typeof poReason>;
export type PoReceiptInput = z.infer<typeof poReceipt>;
