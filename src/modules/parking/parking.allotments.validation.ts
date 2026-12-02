import { z } from 'zod';
import {
  ALLOTMENT_STATUSES,
  CHARGE_MODES,
  LIMITS,
  MANUAL_END_REASONS,
  TENURES,
  VEHICLE_CLASSES,
} from './parking.constants';
import { isYm, isYmd } from './parking.time';
import { csv, idNum, idParam, idStr, text, version } from './parking.slots.validation';

/** Zod schemas of part 19.1 allotments and charges (spec 8.6 to 8.10). Bodies are `.strict()`; date windows are checked by the service. */
const ymd = z.string().refine(isYmd, 'Use YYYY-MM-DD');
const paise = z.number().int().min(0).max(LIMITS.chargeMaxPaise);

export const allotmentList = z
  .object({
    page: z.coerce.number().int().min(1).default(1),
    limit: z.coerce.number().int().min(1).max(100).default(20),
    sortBy: z.enum(['fromDate', 'slotCode', 'unitLabel', 'createdAt']).default('fromDate'),
    sortOrder: z.enum(['asc', 'desc']).default('desc'),
    status: csv(ALLOTMENT_STATUSES).optional(),
    tenure: csv(TENURES).optional(),
    slotId: idStr.optional(),
    unitId: idStr.optional(),
    vehicleClass: z.enum(VEHICLE_CLASSES).optional(),
    chargeMode: z.enum(CHARGE_MODES).optional(),
    activeOn: ymd.optional(),
  })
  .strict();
export type AllotmentListQuery = z.infer<typeof allotmentList>;

export const allotmentCreate = z
  .object({
    slotId: idNum,
    unitId: idNum,
    tenure: z.enum(['OWNED', 'SOCIETY_ALLOTTED', 'RENTED']),
    parentAllotmentId: idNum.nullable().optional(),
    fromDate: ymd,
    toDate: ymd.nullable().optional(),
    source: z.enum(['ADMIN', 'MIGRATION']).default('ADMIN'),
    chargeMode: z.enum(CHARGE_MODES).optional(),
    monthlyChargePaise: paise.optional(),
    oneTimeChargePaise: paise.optional(),
    documentFileId: idNum.nullable().optional(),
    reason: text(LIMITS.reasonMin, LIMITS.allotmentReasonMax).nullable().optional(),
  })
  .strict();
export type AllotmentCreateBody = z.infer<typeof allotmentCreate>;

export const allotmentPatch = z
  .object({
    chargeMode: z.enum(CHARGE_MODES).optional(),
    monthlyChargePaise: paise.optional(),
    documentFileId: idNum.nullable().optional(),
    reason: text(LIMITS.reasonMin, LIMITS.allotmentReasonMax).nullable().optional(),
    toDate: ymd.nullable().optional(),
    version,
  })
  .strict();
export type AllotmentPatchBody = z.infer<typeof allotmentPatch>;

export const allotmentEnd = z
  .object({
    version,
    toDate: ymd,
    endReason: z.enum(MANUAL_END_REASONS),
    endNote: text(0, LIMITS.endNoteMax).nullable().optional(),
  })
  .strict();
export const allotmentCancel = z
  .object({ version, endNote: text(0, LIMITS.endNoteMax).nullable().optional() })
  .strict();
export const allotmentTransfer = z
  .object({
    version,
    toUnitId: idNum,
    transferDate: ymd,
    endNote: text(0, LIMITS.endNoteMax).nullable().optional(),
  })
  .strict();
export type AllotmentTransferBody = z.infer<typeof allotmentTransfer>;
const side = z.object({ allotmentId: idNum, version }).strict();
export const allotmentSwap = z
  .object({ a: side, b: side, swapDate: ymd })
  .strict()
  .refine(b => b.a.allotmentId !== b.b.allotmentId, {
    message: 'Choose two different allotments',
    path: ['b', 'allotmentId'],
  });
export type AllotmentSwapBody = z.infer<typeof allotmentSwap>;

export const reconcileQuery = z
  .object({
    month: z.string().refine(isYm, 'Use YYYY-MM').optional(),
    page: z.coerce.number().int().min(1).default(1),
    limit: z.coerce.number().int().min(1).max(100).default(20),
  })
  .strict();

export const emptyQuery = z.object({}).strict();

export const allotmentSchemas = {
  idParam,
  allotmentList,
  allotmentCreate,
  allotmentPatch,
  allotmentEnd,
  allotmentCancel,
  allotmentTransfer,
  allotmentSwap,
  reconcileQuery,
  emptyQuery,
};
