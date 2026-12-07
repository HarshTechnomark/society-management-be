import { Op, QueryTypes, type Transaction } from 'sequelize';
import { Asset, LocationNode, Unit, Vendor, VendorContract, WorkOrder, sequelize } from '../../models';
import { now } from '../../lib/clock';
import { applyWorkAction } from './vendors.workorders.service';
import type { Ctx } from '../../types/context';
import { UnprocessableError, ValidationError } from '../../utils/errors';
import { usersWithPermission } from '../access-control/access-control.public';
import { assertFeature, isFeatureOn } from '../subscriptions/entitlements.service';
import type { FeatureKey } from '../subscriptions/subscriptions.catalogue';
import {
  AUDIT,
  ENT,
  ENTITY,
  ERR,
  FILE_PURPOSE,
  LIMITS,
  NOTIFY,
  PERM,
  RT,
  VENDOR_ROLE_KEY,
  WORKER_LOG_PHASES,
  roomAdmin,
  type ChecklistResult,
  type WorkOrderStatus,
} from './vendors.constants';
import { vendorsPorts } from './vendors.ports';
import {
  assetNotFound,
  auditVendors,
  checkVersion,
  emitAfterCommit,
  invalidState,
  notifyAfterCommit,
  snapshot,
  societyIdOf,
  workOrderNotFound,
} from './vendors.shared';
import type { Paged, WorkerAction, WorkerWorkOrderDto } from './vendors.types';

/**
 * Part 21.5: the work app service contract (8.11) that module 28's `/api/v1/work/*` routes call under `work.tasks.view` / `work.tasks.edit`.
 * Every function sees only work orders whose `assigneeUserId` is the caller in the active society; anything else is `404 WORK_ORDER_NOT_FOUND`.
 * A vendor login (role `vendor`) also needs its vendor ACTIVE or SUSPENDED and `procurement.vendor_portal` on (else empty lists and 404).
 * `workerAction` applies 6.8 and BR-21-59 like 8.7.5; workers never verify (VERIFIED only when sign-off is off).
 */

const OPEN_FOR_WORKER: readonly WorkOrderStatus[] = ['ASSIGNED', 'IN_PROGRESS', 'ON_HOLD'];
const DONE: readonly WorkOrderStatus[] = ['COMPLETED', 'VERIFIED', 'CANCELLED'];

/** False when a vendor login may not use the work app (vendor missing, BLACKLISTED / INACTIVE, or portal feature off). */
async function workerAllowed(ctx: Ctx): Promise<boolean> {
  if (!ctx.user) return false;
  if (ctx.actorRoleKey !== VENDOR_ROLE_KEY) return true;
  const societyId = societyIdOf(ctx);
  const vendor = await Vendor.findOne({
    where: { societyId, portalUserId: ctx.user.id },
    attributes: ['id', 'status'],
  });
  if (!vendor || (vendor.status !== 'ACTIVE' && vendor.status !== 'SUSPENDED')) return false;
  return isFeatureOn(societyId, ENT.vendorPortal as FeatureKey);
}
/** The caller's work order (locked when `t` is given) or `404 WORK_ORDER_NOT_FOUND`. */
async function ownWorkOrder(ctx: Ctx, id: number, t?: Transaction): Promise<WorkOrder> {
  if (!(await workerAllowed(ctx))) throw workOrderNotFound();
  const wo = await WorkOrder.findOne({
    where: { id, societyId: societyIdOf(ctx), assigneeUserId: ctx.user!.id },
    transaction: t,
    ...(t ? { lock: t.LOCK.UPDATE } : {}),
  });
  if (!wo) throw workOrderNotFound();
  return wo;
}
const iso = (d: Date | null | undefined) => (d ? new Date(d).toISOString() : null);
const isOverdue = (wo: WorkOrder) =>
  !DONE.includes(wo.status) && new Date(wo.dueAt).getTime() < now().getTime();

async function locationLabel(
  locationNodeId: number | null,
  fallback: string | null = null,
): Promise<string | null> {
  if (!locationNodeId) return fallback;
  const n = await LocationNode.findByPk(locationNodeId, { attributes: ['name'] });
  return n?.name ?? fallback;
}
async function toDto(wo: WorkOrder): Promise<WorkerWorkOrderDto> {
  const [asset, unit] = await Promise.all([
    wo.assetId
      ? Asset.findByPk(wo.assetId, {
          attributes: ['id', 'assetCode', 'name', 'locationNodeId', 'locationText'],
          paranoid: false,
        })
      : null,
    wo.unitId ? Unit.findByPk(wo.unitId, { attributes: ['id', 'label'] }) : null,
  ]);
  return {
    id: wo.id,
    workOrderNo: wo.workOrderNo,
    title: wo.title,
    description: wo.description,
    workType: wo.workType,
    priority: wo.priority,
    status: wo.status,
    dueAt: iso(wo.dueAt)!,
    acceptedAt: iso(wo.acceptedAt),
    startedAt: iso(wo.startedAt),
    completedAt: iso(wo.completedAt),
    asset: asset ? { id: asset.id, assetCode: asset.assetCode, name: asset.name } : null,
    locationLabel: await locationLabel(
      wo.locationNodeId ?? asset?.locationNodeId ?? null,
      asset?.locationText ?? null,
    ),
    unit: unit ? { id: unit.id, label: unit.label } : null,
    photoRequired: wo.photoRequired,
    checklist: wo.checklistTemplateId
      ? { templateId: wo.checklistTemplateId, runId: wo.checklistRunId, result: wo.checklistResult }
      : null,
    labourCostPaise: Number(wo.labourCostPaise),
    materialCostPaise: Number(wo.materialCostPaise),
    otherCostPaise: Number(wo.otherCostPaise),
    version: wo.version,
  };
}
function changed(t: Transaction, wo: WorkOrder): void {
  emitAfterCommit(t, roomAdmin(wo.societyId), RT.workOrderChanged, {
    id: wo.id,
    status: wo.status,
    isOverdue: isOverdue(wo),
  });
}

// ------------------------------------------------------------------ reads
/** 8.11 `workOrders.listForWorker`: the caller's work orders, due first. */
export async function listForWorker(
  ctx: Ctx,
  f: { status?: WorkOrderStatus[]; page: number; limit: number },
): Promise<Paged<WorkerWorkOrderDto>> {
  const page = Math.max(1, f.page || 1);
  const limit = Math.min(LIMITS.pageMax, Math.max(1, f.limit || LIMITS.pageDefault));
  if (!(await workerAllowed(ctx))) return { data: [], pagination: { page, limit, total: 0, totalPages: 0 } };
  const { rows, count } = await WorkOrder.findAndCountAll({
    where: {
      societyId: societyIdOf(ctx),
      assigneeUserId: ctx.user!.id,
      ...(f.status?.length ? { status: f.status } : {}),
    },
    order: [
      ['dueAt', 'ASC'],
      ['id', 'ASC'],
    ],
    limit,
    offset: (page - 1) * limit,
  });
  const data = [];
  for (const wo of rows) data.push(await toDto(wo));
  return { data, pagination: { page, limit, total: count, totalPages: Math.ceil(count / limit) } };
}
/** 8.11 `workOrders.getForWorker`: no other parties' costs, no bank data. */
export async function getForWorker(ctx: Ctx, id: number): Promise<WorkerWorkOrderDto> {
  return toDto(await ownWorkOrder(ctx, id));
}

// ------------------------------------------------------------------ accept / decline / log (BR-28-16, BR-28-17)
/** Only ASSIGNED; sets `acceptedAt`, no status change. */
export async function workerAccept(
  ctx: Ctx,
  id: number,
  input: { version: number },
  t: Transaction,
): Promise<{ acceptedAt: string; version: number }> {
  const wo = await ownWorkOrder(ctx, id, t);
  checkVersion(wo, input.version);
  if (wo.status !== 'ASSIGNED') throw invalidState('Only an assigned work order can be accepted');
  const before = snapshot(wo);
  await wo.update(
    { acceptedAt: now(), version: wo.version + 1, updatedBy: ctx.user!.id },
    { transaction: t },
  );
  await auditVendors(ctx, t, {
    action: AUDIT.woUpdated,
    entityType: ENTITY.workOrder,
    entityId: wo.id,
    entityLabel: wo.workOrderNo,
    before,
    after: snapshot(wo),
  });
  return { acceptedAt: iso(wo.acceptedAt)!, version: wo.version };
}
/** Only ASSIGNED; reason 10–300; clears the assignee and `acceptedAt` → OPEN; the office sees it on the admin room. */
export async function workerDecline(
  ctx: Ctx,
  id: number,
  input: { reason: string; version: number },
  t: Transaction,
): Promise<{ status: 'OPEN'; version: number }> {
  const reason = (input.reason ?? '').trim();
  if (reason.length < LIMITS.reasonMin || reason.length > 300)
    throw new ValidationError([{ field: 'reason', message: 'Give a reason of 10 to 300 characters' }]);
  const wo = await ownWorkOrder(ctx, id, t);
  checkVersion(wo, input.version);
  if (wo.status !== 'ASSIGNED') throw invalidState('Only an assigned work order can be declined');
  const before = snapshot(wo);
  await wo.update(
    {
      status: 'OPEN',
      assigneeType: 'UNASSIGNED',
      assigneeStaffId: null,
      assigneeVendorId: null,
      assigneeUserId: null,
      assignedAt: null,
      acceptedAt: null,
      responseDueAt: null,
      version: wo.version + 1,
      updatedBy: ctx.user!.id,
    },
    { transaction: t },
  );
  await auditVendors(ctx, t, {
    action: AUDIT.woDeclined,
    entityType: ENTITY.workOrder,
    entityId: wo.id,
    entityLabel: wo.workOrderNo,
    before,
    after: snapshot(wo),
    reason,
  });
  changed(t, wo);
  return { status: 'OPEN', version: wo.version };
}
/** ASSIGNED, IN_PROGRESS, ON_HOLD; note ≤ 500, 0–20 `WORK_PHOTO` files; one audit row (`logId` = its id) shown on the office timeline. */
export async function workerLog(
  ctx: Ctx,
  id: number,
  input: { phase: 'BEFORE' | 'PROGRESS' | 'AFTER'; note?: string; fileIds?: number[] },
  t: Transaction,
): Promise<{ logId: number }> {
  if (!(WORKER_LOG_PHASES as readonly string[]).includes(input.phase))
    throw new ValidationError([{ field: 'phase', message: 'BEFORE, PROGRESS or AFTER' }]);
  const note = input.note?.trim() || null;
  const fileIds = input.fileIds ?? [];
  if ((note?.length ?? 0) > 500)
    throw new ValidationError([{ field: 'note', message: 'At most 500 characters' }]);
  if (fileIds.length > LIMITS.completionFilesMax)
    throw new ValidationError([{ field: 'fileIds', message: 'At most 20 photos' }]);
  if (!note && !fileIds.length) throw new UnprocessableError(ERR.workLogEmpty, 'Add a note or a photo');
  const wo = await ownWorkOrder(ctx, id, t);
  if (!OPEN_FOR_WORKER.includes(wo.status))
    throw invalidState('Notes and photos can be added only while the job is open');
  if (fileIds.length)
    await vendorsPorts().files.link(
      ctx,
      fileIds,
      'work_order',
      wo.id,
      FILE_PURPOSE.workPhoto as never,
      t,
      'fileIds',
    );
  await auditVendors(ctx, t, {
    action: AUDIT.woWorkerLog,
    entityType: ENTITY.workOrder,
    entityId: wo.id,
    entityLabel: wo.workOrderNo,
    after: { phase: input.phase, note, fileIds },
  });
  const [row] = await sequelize.query<{ id: number }>(
    'SELECT id FROM audit_logs WHERE action = :action AND entityType = :entityType AND entityId = :entityId ORDER BY id DESC LIMIT 1',
    {
      replacements: { action: AUDIT.woWorkerLog, entityType: ENTITY.workOrder, entityId: String(wo.id) },
      type: QueryTypes.SELECT,
      transaction: t,
    },
  );
  return { logId: Number(row!.id) };
}

// ------------------------------------------------------------------ 6.8 actions (BR-21-59, BR-21-56, BR-21-75)
const costOk = (n: unknown) =>
  n === undefined || (Number.isInteger(n) && (n as number) >= 0 && (n as number) <= LIMITS.costMax);

/** 8.11 `workOrders.workerAction`: START, HOLD, RESUME, COMPLETE (same rules and errors as 8.7.5). */
export async function workerAction(
  ctx: Ctx,
  id: number,
  input: WorkerAction,
  t: Transaction,
): Promise<{ status: WorkOrderStatus; version: number }> {
  for (const k of ['labourCostPaise', 'materialCostPaise', 'otherCostPaise'] as const)
    if (!costOk(input[k])) throw new ValidationError([{ field: k, message: '0 to 10,000,000,000 paise' }]);
  if ((input.fileIds?.length ?? 0) > LIMITS.completionFilesMax)
    throw new ValidationError([{ field: 'fileIds', message: 'At most 20 photos' }]);
  if (input.action === 'HOLD') {
    const holdReason = input.holdReason?.trim() ?? '';
    if (holdReason.length < 5 || holdReason.length > 300)
      throw new ValidationError([{ field: 'holdReason', message: 'Give a reason of 5 to 300 characters' }]);
  }
  if (
    input.meterReadingMilli != null &&
    (!Number.isInteger(input.meterReadingMilli) ||
      input.meterReadingMilli < 0 ||
      input.meterReadingMilli > LIMITS.readingMax)
  )
    throw new ValidationError([{ field: 'meterReadingMilli', message: 'Not a valid reading' }]);
  await ownWorkOrder(ctx, id);
  // one action core for the office route and module 28 (part 21.4, caller's transaction; lock order schedule → work order → meter)
  const wo = await applyWorkAction(
    ctx,
    id,
    {
      ...input,
      holdReason: input.holdReason?.trim(),
      completionNote: input.completionNote?.trim().slice(0, 1000),
    },
    t,
    { worker: true },
  );
  // module 28: starting a work order also accepts it
  if (input.action === 'START' && !wo.acceptedAt)
    await wo.update({ acceptedAt: wo.startedAt }, { transaction: t });
  return { status: wo.status, version: wo.version };
}

/** 8.11 `workOrders.onChecklistCompleted`: IN_PROGRESS with a template; a FAIL on a critical asset notifies `vendors.work_order_checklist_failed`. */
export async function onChecklistCompleted(
  ctx: Ctx,
  workOrderId: number,
  input: { checklistRunId: number; result: ChecklistResult },
  t: Transaction,
): Promise<void> {
  const wo = await ownWorkOrder(ctx, workOrderId, t);
  if (wo.status !== 'IN_PROGRESS' || !wo.checklistTemplateId)
    throw invalidState('The work order has no checklist in progress');
  const before = snapshot(wo);
  await wo.update(
    {
      checklistRunId: input.checklistRunId,
      checklistResult: input.result,
      version: wo.version + 1,
      updatedBy: ctx.user!.id,
    },
    { transaction: t },
  );
  await auditVendors(ctx, t, {
    action: AUDIT.woChecklistRecorded,
    entityType: ENTITY.workOrder,
    entityId: wo.id,
    entityLabel: wo.workOrderNo,
    before,
    after: snapshot(wo),
  });
  if (input.result === 'FAIL' && wo.assetId) {
    const asset = await Asset.findByPk(wo.assetId, {
      attributes: ['id', 'assetCode', 'name', 'isCritical'],
      transaction: t,
    });
    if (asset?.isCritical)
      notifyAfterCommit(
        t,
        NOTIFY.woChecklistFailed,
        await usersWithPermission(wo.societyId, PERM.assetsEdit),
        {
          workOrderId: wo.id,
          workOrderNo: wo.workOrderNo,
          assetCode: asset.assetCode,
          assetName: asset.name,
        },
        ctx,
      );
  }
}

// ------------------------------------------------------------------ QR (8.11 `assets.getByQrTokenForWorker`)
/** Only assets with an open work order assigned to the caller; else `404 ASSET_NOT_FOUND`. Needs `assets.asset_qr_information_page`. */
export async function getByQrTokenForWorker(
  ctx: Ctx,
  qrToken: string,
): Promise<{
  id: number;
  assetCode: string;
  name: string;
  locationLabel: string;
  openWorkOrderIds: number[];
  lastService: { workOrderNo: string; completedAt: string } | null;
  amcVendorName: string | null;
}> {
  await assertFeature(ctx, ENT.qrInfoPage as FeatureKey, 'read');
  const societyId = societyIdOf(ctx);
  if (!qrToken || qrToken.length > 64 || !(await workerAllowed(ctx))) throw assetNotFound();
  const asset = await Asset.findOne({ where: { societyId, qrToken } });
  if (!asset) throw assetNotFound();
  const open = await WorkOrder.findAll({
    where: { societyId, assetId: asset.id, assigneeUserId: ctx.user!.id, status: [...OPEN_FOR_WORKER] },
    attributes: ['id'],
    order: [['id', 'ASC']],
  });
  if (!open.length) throw assetNotFound();
  const last = await WorkOrder.findOne({
    where: {
      societyId,
      assetId: asset.id,
      status: ['COMPLETED', 'VERIFIED'],
      completedAt: { [Op.ne]: null },
    },
    attributes: ['workOrderNo', 'completedAt'],
    order: [['completedAt', 'DESC']],
  });
  let amcVendorName: string | null = null;
  if (asset.amcContractId) {
    const c = await VendorContract.findByPk(asset.amcContractId, { attributes: ['vendorId'] });
    const v = c ? await Vendor.findByPk(c.vendorId, { attributes: ['legalName', 'tradeName'] }) : null;
    amcVendorName = v ? (v.tradeName ?? v.legalName) : null;
  }
  return {
    id: asset.id,
    assetCode: asset.assetCode,
    name: asset.name,
    locationLabel: (await locationLabel(asset.locationNodeId, asset.locationText)) ?? '',
    openWorkOrderIds: open.map(w => w.id),
    lastService: last ? { workOrderNo: last.workOrderNo, completedAt: iso(last.completedAt)! } : null,
    amcVendorName,
  };
}
