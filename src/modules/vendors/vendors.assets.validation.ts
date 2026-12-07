import { z } from 'zod';
import {
  AMC_STATUSES,
  ASSET_CATEGORIES,
  ASSET_STATUSES,
  ASSIGNEE_TYPES,
  DEPRECIATION_METHODS,
  FREQUENCIES,
  LIMITS,
  PRIORITIES,
  QR_LAYOUTS,
  SCHEDULE_STATUSES,
  SCHEDULE_WORK_TYPES,
  STATUTORY_TYPES,
  TRIGGER_TYPES,
  VERIFY_DECISIONS,
  WORK_ACTIONS,
  WORK_ORDER_SOURCES,
  WORK_ORDER_STATUSES,
  WORK_TYPES,
} from './vendors.constants';
import {
  bool,
  csvEnum,
  dec4,
  id,
  ids,
  idParam,
  instant,
  milli,
  optText,
  page,
  paise,
  q,
  qid,
  qrTokenParam,
  rangeMessage,
  rangeOk,
  reason,
  shortReason,
  sortBy,
  text,
  version,
  versionOnly,
  ymd,
} from './vendors.validation';

/** Part 21.4 schemas: assets and QR (8.5), maintenance schedules (8.6), work orders (8.7). */
export { idParam, qrTokenParam, versionOnly };
const days365 = z.coerce.number().int().min(1).max(365);

// ------------------------------------------------------------------ 8.5 assets
export const assetList = z
  .object({
    q: q.optional(),
    category: z.enum(ASSET_CATEGORIES as [string, ...string[]]).optional(),
    status: csvEnum(ASSET_STATUSES).optional(),
    locationNodeId: qid.optional(),
    isCritical: bool.optional(),
    amcStatus: z.enum(AMC_STATUSES).optional(),
    warrantyExpiringWithinDays: days365.optional(),
    statutoryDueWithinDays: days365.optional(),
    sortBy: sortBy([
      'assetCode',
      'name',
      'status',
      'warrantyUntil',
      'statutoryValidUntil',
      'createdAt',
    ] as const),
    ...page,
  })
  .strict();
const assetFields = {
  name: text(2, 120),
  description: optText(1000),
  locationNodeId: id.nullable(),
  locationText: text(2, 200).nullable(),
  parentAssetId: id.nullable(),
  make: optText(80),
  model: optText(80),
  serialNo: optText(80),
  capacityText: optText(80),
  specs: z.array(z.object({ label: text(1, 40), value: text(1, 80) }).strict()).max(LIMITS.specsMax),
  installDate: ymd.nullable(),
  purchaseDate: ymd.nullable(),
  purchaseCostPaise: paise(LIMITS.assetCostMax).nullable(),
  supplierVendorId: id.nullable(),
  purchaseOrderId: id.nullable(),
  warrantyUntil: ymd.nullable(),
  amcContractId: id.nullable(),
  isCritical: z.boolean(),
  depreciationMethod: z.enum(DEPRECIATION_METHODS),
  usefulLifeYears: z.number().int().min(1).max(50).nullable(),
  salvageValuePaise: paise(LIMITS.assetCostMax).nullable(),
  wdvRatePct: dec4(3)
    .refine(v => Number(v) >= 0.0001 && Number(v) <= 100, '0.0001 to 100')
    .nullable(),
  statutoryType: z.enum(STATUTORY_TYPES),
  statutoryCertificateNo: optText(80),
  statutoryAuthority: optText(160),
  statutoryValidUntil: ymd.nullable(),
  fileIds: ids(0, LIMITS.assetFilesMax),
};
const assetChecks = <T extends z.ZodTypeAny>(s: T) =>
  s.superRefine((raw, c) => {
    const v = raw as Record<string, unknown>;
    const inst = v.installDate as string | null | undefined;
    const war = v.warrantyUntil as string | null | undefined;
    if (inst && war && war < inst)
      c.addIssue({
        code: 'custom',
        path: ['warrantyUntil'],
        message: 'Must be on or after the install date',
      });
    const cost = v.purchaseCostPaise as number | null | undefined;
    const salv = v.salvageValuePaise as number | null | undefined;
    if (cost != null && salv != null && salv > cost)
      c.addIssue({
        code: 'custom',
        path: ['salvageValuePaise'],
        message: 'Must not exceed the purchase cost',
      });
    if (v.depreciationMethod === 'SLM' && v.usefulLifeYears == null)
      c.addIssue({ code: 'custom', path: ['usefulLifeYears'], message: 'Required for SLM' });
    if (v.depreciationMethod === 'WDV' && v.wdvRatePct == null)
      c.addIssue({ code: 'custom', path: ['wdvRatePct'], message: 'Required for WDV' });
    if (v.statutoryType && v.statutoryType !== 'NONE' && v.statutoryValidUntil == null)
      c.addIssue({
        code: 'custom',
        path: ['statutoryValidUntil'],
        message: 'Required with a statutory type',
      });
  });
const optionalAll = <T extends Record<string, z.ZodTypeAny>>(o: T) =>
  Object.fromEntries(Object.entries(o).map(([k, s]) => [k, s.optional()])) as {
    [K in keyof T]: z.ZodOptional<T[K]>;
  };
export const assetCreate = assetChecks(
  z
    .object({
      category: z.enum(ASSET_CATEGORIES as [string, ...string[]]),
      ...optionalAll(assetFields),
      name: assetFields.name,
      specs: assetFields.specs.default([]),
      depreciationMethod: assetFields.depreciationMethod.default('NONE'),
      statutoryType: assetFields.statutoryType.default('NONE'),
      fileIds: assetFields.fileIds.default([]),
    })
    .strict(),
);
export const assetPatch = assetChecks(z.object({ ...optionalAll(assetFields), version }).strict());
export const assetStatus = z
  .object({
    status: z.enum(ASSET_STATUSES),
    reason: optText(LIMITS.reasonMax),
    disposalValuePaise: paise(LIMITS.assetCostMax).optional(),
    version,
  })
  .strict()
  .superRefine((v, c) => {
    const ended = v.status === 'RETIRED' || v.status === 'DISPOSED';
    if (ended && (v.reason ?? '').length < LIMITS.reasonMin)
      c.addIssue({ code: 'custom', path: ['reason'], message: 'Give a reason of at least 10 characters' });
    if (v.disposalValuePaise != null && v.status !== 'DISPOSED')
      c.addIssue({ code: 'custom', path: ['disposalValuePaise'], message: 'Only for DISPOSED' });
  });
export const qrTags = z.object({ assetIds: ids(1, LIMITS.qrTagsMax), layout: z.enum(QR_LAYOUTS) }).strict();
/** README 3.5: the `jobId` of a `POST /assets/qr-tags` response (`qr-sheet:<requestId>`). */
export const qrSheetJobParam = z
  .object({ jobId: z.string().regex(/^qr-sheet:[A-Za-z0-9._-]{1,128}$/) })
  .strict();

// ------------------------------------------------------------------ 8.6 schedules
export const scheduleList = z
  .object({
    assetId: qid.optional(),
    status: csvEnum(SCHEDULE_STATUSES).optional(),
    triggerType: z.enum(TRIGGER_TYPES).optional(),
    assigneeVendorId: qid.optional(),
    dueWithinDays: z.coerce.number().int().min(1).max(90).optional(),
    sortBy: sortBy(['nextDueDate', 'title', 'createdAt'] as const),
    ...page,
  })
  .strict();
const scheduleFields = {
  title: text(3, 150),
  assetId: id.nullable(),
  locationNodeId: id.nullable(),
  workType: z.enum(SCHEDULE_WORK_TYPES),
  triggerType: z.enum(TRIGGER_TYPES),
  frequency: z.enum(FREQUENCIES).nullable(),
  intervalCount: z.number().int().min(1).max(LIMITS.intervalMax),
  weekday: z.number().int().min(1).max(7).nullable(),
  dayOfMonth: z.number().int().min(1).max(31).nullable(),
  startDate: ymd,
  endDate: ymd.nullable(),
  leadDays: z.number().int().min(0).max(LIMITS.leadDaysMax),
  graceDays: z.number().int().min(0).max(LIMITS.graceDaysMax),
  meterId: id.nullable(),
  meterIntervalMilli: z.number().int().min(1).max(LIMITS.meterIntervalMax).nullable(),
  earlyWarningMilli: milli(LIMITS.meterIntervalMax).nullable(),
  lastServiceMeterMilli: milli(LIMITS.readingMax).nullable(),
  checklistTemplateId: id.nullable(),
  assigneeType: z.enum(ASSIGNEE_TYPES),
  assigneeStaffId: id.nullable(),
  assigneeVendorId: id.nullable(),
  vendorContractId: id.nullable(),
  priority: z.enum(PRIORITIES),
  estimatedCostPaise: paise(LIMITS.costMax).nullable(),
  photoRequired: z.boolean(),
  instructions: optText(2000),
};
const scheduleChecks = <T extends z.ZodTypeAny>(s: T) =>
  s.superRefine((raw, c) => {
    const v = raw as Record<string, unknown>;
    if (v.startDate && v.endDate && (v.endDate as string) < (v.startDate as string))
      c.addIssue({ code: 'custom', path: ['endDate'], message: 'Must be on or after the start date' });
    const iv = v.meterIntervalMilli as number | null | undefined;
    const ew = v.earlyWarningMilli as number | null | undefined;
    if (iv != null && ew != null && ew > iv)
      c.addIssue({ code: 'custom', path: ['earlyWarningMilli'], message: 'Must not exceed the interval' });
  });
export const scheduleCreate = scheduleChecks(
  z
    .object({
      ...optionalAll(scheduleFields),
      title: scheduleFields.title,
      triggerType: scheduleFields.triggerType,
      startDate: scheduleFields.startDate,
      workType: scheduleFields.workType.default('PREVENTIVE'),
      intervalCount: scheduleFields.intervalCount.default(1),
      leadDays: scheduleFields.leadDays.default(3),
      graceDays: scheduleFields.graceDays.default(7),
      assigneeType: scheduleFields.assigneeType.default('UNASSIGNED'),
      priority: scheduleFields.priority.default('P3'),
      photoRequired: scheduleFields.photoRequired.default(true),
    })
    .strict(),
);
export const schedulePatch = scheduleChecks(z.object({ ...optionalAll(scheduleFields), version }).strict());
export const scheduleStatus = z
  .object({ status: z.enum(SCHEDULE_STATUSES), reason: optText(LIMITS.shortReasonMax), version })
  .strict()
  .refine(v => v.status === 'ACTIVE' || (v.reason ?? '').length >= LIMITS.shortReasonMin, {
    message: 'Give a reason of at least 5 characters',
    path: ['reason'],
  });

// ------------------------------------------------------------------ 8.7 work orders
export const workOrderList = z
  .object({
    status: csvEnum(WORK_ORDER_STATUSES).optional(),
    source: z.enum(WORK_ORDER_SOURCES).optional(),
    workType: z.enum(WORK_TYPES).optional(),
    priority: z.enum(PRIORITIES).optional(),
    assetId: qid.optional(),
    assigneeType: z.enum(ASSIGNEE_TYPES).optional(),
    assigneeVendorId: qid.optional(),
    assigneeStaffId: qid.optional(),
    ticketId: qid.optional(),
    overdue: bool.optional(),
    from: ymd.optional(),
    to: ymd.optional(),
    q: q.optional(),
    sortBy: sortBy(['dueAt', 'priority', 'createdAt', 'workOrderNo'] as const),
    ...page,
  })
  .strict()
  .refine(rangeOk, rangeMessage);
const costs = {
  labourCostPaise: paise(LIMITS.costMax),
  materialCostPaise: paise(LIMITS.costMax),
  otherCostPaise: paise(LIMITS.costMax),
};
const assignee = {
  assigneeType: z.enum(ASSIGNEE_TYPES),
  assigneeStaffId: id.nullable().optional(),
  assigneeVendorId: id.nullable().optional(),
  vendorContractId: id.nullable().optional(),
};
export const workOrderCreate = z
  .object({
    title: text(3, 150),
    description: optText(2000),
    workType: z.enum(WORK_TYPES),
    priority: z.enum(PRIORITIES).optional(),
    // the screen sends the two targets it did not pick as null
    assetId: id.nullable().optional(),
    locationNodeId: id.nullable().optional(),
    unitId: id.nullable().optional(),
    dueAt: instant,
    ...assignee,
    assigneeType: assignee.assigneeType.default('UNASSIGNED'),
    purchaseOrderId: id.optional(),
    checklistTemplateId: id.optional(),
    photoRequired: z.boolean().default(true),
    fileIds: ids(0, LIMITS.workOrderFilesMax).default([]),
  })
  .strict();
export const workOrderPatch = z
  .object({
    title: text(3, 150).optional(),
    description: optText(2000),
    priority: z.enum(PRIORITIES).optional(),
    dueAt: instant.optional(),
    checklistTemplateId: id.nullable().optional(),
    photoRequired: z.boolean().optional(),
    ...optionalAll(costs),
    purchaseOrderId: id.nullable().optional(),
    fileIds: ids(0, LIMITS.workOrderFilesMax).optional(),
    version,
  })
  .strict();
export const workOrderAssign = z.object({ ...assignee, note: optText(300), version }).strict();
export const workOrderStatus = z
  .object({
    action: z.enum(WORK_ACTIONS),
    holdReason: shortReason.optional(),
    completionNote: optText(1000),
    ...optionalAll(costs),
    meterReadingMilli: milli(LIMITS.readingMax).optional(),
    fileIds: ids(0, LIMITS.completionFilesMax).optional(),
    version,
  })
  .strict()
  .refine(v => v.action !== 'HOLD' || !!v.holdReason, {
    message: 'Give a hold reason',
    path: ['holdReason'],
  });
export const workOrderVerify = z
  .object({
    decision: z.enum(VERIFY_DECISIONS),
    signOffNote: optText(LIMITS.reasonMax),
    rating: z.number().int().min(1).max(5).optional(),
    version,
  })
  .strict()
  .superRefine((v, c) => {
    if (v.decision === 'REOPEN' && (v.signOffNote ?? '').length < LIMITS.reasonMin)
      c.addIssue({
        code: 'custom',
        path: ['signOffNote'],
        message: 'Give a reason of at least 10 characters',
      });
    if (v.decision === 'REOPEN' && v.rating != null)
      c.addIssue({ code: 'custom', path: ['rating'], message: 'Only when approving' });
  });
export const workOrderCancel = z.object({ reason, version }).strict();

export type AssetListQuery = z.infer<typeof assetList>;
export type AssetCreateInput = z.infer<typeof assetCreate>;
export type AssetPatchInput = z.infer<typeof assetPatch>;
export type AssetStatusInput = z.infer<typeof assetStatus>;
export type QrTagsInput = z.infer<typeof qrTags>;
export type ScheduleListQuery = z.infer<typeof scheduleList>;
export type ScheduleCreateInput = z.infer<typeof scheduleCreate>;
export type SchedulePatchInput = z.infer<typeof schedulePatch>;
export type ScheduleStatusInput = z.infer<typeof scheduleStatus>;
export type WorkOrderListQuery = z.infer<typeof workOrderList>;
export type WorkOrderCreateInput = z.infer<typeof workOrderCreate>;
export type WorkOrderPatchInput = z.infer<typeof workOrderPatch>;
export type WorkOrderAssignInput = z.infer<typeof workOrderAssign>;
export type WorkOrderStatusInput = z.infer<typeof workOrderStatus>;
export type WorkOrderVerifyInput = z.infer<typeof workOrderVerify>;
