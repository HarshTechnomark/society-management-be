import { Op, type Transaction, type WhereOptions } from 'sequelize';
import {
  Asset,
  AuditLog,
  MaintenanceSchedule,
  PurchaseOrder,
  Ticket,
  UtilityMeter,
  Vendor,
  WorkOrder,
} from '../../models';
import { addDays, now } from '../../lib/clock';
import { nextNumber } from '../../utils/numberSequences';
import { ConflictError, ValidationError } from '../../utils/errors';
import type { Ctx } from '../../types/context';
import { assertMakerChecker } from '../access-control/access-control.policies';
import { usersWithPermission } from '../access-control/access-control.public';
import { helpdeskHooks } from '../helpdesk/helpdesk.public';
import type { FeatureKey } from '../subscriptions/subscriptions.catalogue';
import { assertFeature, isFeatureOn } from '../subscriptions/entitlements.service';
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
  SERIES,
  WORK_ORDER_DONE,
  WORK_ORDER_OPEN,
  roomAdmin,
  roomUser,
  type AssetStatus,
  type Priority,
  type WorkOrderSource,
  type WorkType,
} from './vendors.constants';
import { insertReading, latestLive, queueMeterPm } from './vendors.readings.core';
import { vendorsPorts } from './vendors.ports';
import {
  assetNotFound,
  auditVendors,
  emitAfterCommit,
  inSavepoint,
  invalidState,
  lockRow,
  notifyAfterCommit,
  purchaseOrderNotFound,
  selectRows,
  snapshot,
  societyIdOf,
  stale,
  todayOf,
  tzOf,
  unprocessable,
  userIdOf,
  vendorNotFound,
  vendorsSettings,
  vendorsTx,
  workOrderNotFound,
} from './vendors.shared';
import { workActionTarget } from './vendors.state';
import { addDaysYmd, localDateOf, startOfLocalDay, zonedToUtc } from './vendors.time';
import type { Paged, TicketWorkOrderInput, VendorsSettings } from './vendors.types';
import type * as v from './vendors.assets.validation';
import {
  assertChecklistTemplate,
  assertLocation,
  assertUnit,
  assigneeRefs,
  fileRefs,
  iso,
  locationLabels,
  resolveAssignee,
  responseDueAt,
  unitLabels,
  userRefs,
  type ResolvedAssignee,
} from './vendors.assets.helpers';
import { moveAssetStatus } from './vendors.assets.service';

/** Part 21.4: work orders (8.7), the ticket hand-off (8.10) and the shared action core used by module 28's worker functions (8.11). */

const featureKey = (k: string) => k as FeatureKey;
const OPEN = WORK_ORDER_OPEN as readonly string[];
const DONE = WORK_ORDER_DONE as readonly string[];
/** Statuses a work order may be created on (8.7.2). */
const WORKABLE_ASSET: readonly AssetStatus[] = ['ACTIVE', 'STANDBY', 'UNDER_MAINTENANCE', 'BREAKDOWN'];
/** Statuses that enter BREAKDOWN when a BREAKDOWN work order is created (BR-21-48). */
const BREAKABLE: readonly AssetStatus[] = ['ACTIVE', 'STANDBY', 'UNDER_MAINTENANCE'];
const bad = (field: string, message: string) => new ValidationError([{ field, message }]);
const isOverdue = (w: { status: string; dueAt: Date }, at = now()) =>
  !DONE.includes(w.status) && new Date(w.dueAt).getTime() < at.getTime();

/** BR-21-54: due date 23:59:59 society local. */
export function endOfLocalDay(ymd: string, ctx: Ctx): Date {
  return new Date(zonedToUtc(ymd, '23:59', tzOf(ctx)).getTime() + 59_000);
}
const fmtDue = (d: Date, tz: string) =>
  new Intl.DateTimeFormat('en-IN', {
    timeZone: tz,
    day: '2-digit',
    month: 'short',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  })
    .format(d)
    .slice(0, 40);
const woVars = (w: WorkOrder, tz: string) => ({
  workOrderNo: w.workOrderNo,
  title: w.title,
  dueAt: fmtDue(w.dueAt, tz),
  priority: w.priority,
});
function emitChanged(t: Transaction, w: WorkOrder, users: (number | null | undefined)[] = []) {
  emitAfterCommit(t, roomAdmin(w.societyId), RT.workOrderChanged, {
    id: w.id,
    status: w.status,
    isOverdue: isOverdue(w),
  });
  for (const u of new Set(users.filter((x): x is number => !!x)))
    emitAfterCommit(t, roomUser(u), RT.taskChanged, { workOrderId: w.id, status: w.status });
}
/** `vendors.work_order_assigned` to the assignee user after commit, plus the realtime events. */
export function notifyNewWorkOrder(ctx: Ctx, w: WorkOrder, t: Transaction): void {
  if (w.assigneeUserId)
    notifyAfterCommit(t, NOTIFY.woAssigned, [w.assigneeUserId], woVars(w, tzOf(ctx)), ctx);
  emitChanged(t, w, [w.assigneeUserId]);
}

// ------------------------------------------------------------------ insert core (route, schedules, tickets)
export interface NewWorkOrder {
  source: WorkOrderSource;
  scheduleId?: number | null;
  occurrenceKey?: string | null;
  ticketId?: number | null;
  assetId: number | null;
  locationNodeId: number | null;
  unitId?: number | null;
  title: string;
  description: string | null;
  workType: WorkType;
  priority: Priority | string;
  dueAt: Date;
  checklistTemplateId: number | null;
  photoRequired: boolean;
  assignee: ResolvedAssignee | null;
  purchaseOrderId?: number | null;
  /** The asset's AMC (SLA fallback, BR-21-58). */
  amcContractId?: number | null;
  /** Job-created rows: `createdBy` NULL, audit actor `system`. */
  generated?: boolean;
}
/**
 * BR-21-57: number from the gapless `WORK_ORDER` series and the row, in one SAVEPOINT (a duplicate occurrence rolls both back). Audits
 * `created` (and `assigned`). The caller has locked the asset and the schedule. Notifications: `notifyNewWorkOrder` (the caller decides).
 */
export async function insertWorkOrder(ctx: Ctx, i: NewWorkOrder, t: Transaction): Promise<WorkOrder> {
  const societyId = societyIdOf(ctx);
  const at = now();
  const a = i.assignee && i.assignee.assigneeType !== 'UNASSIGNED' ? i.assignee : null;
  const rdue = a
    ? await responseDueAt(
        societyId,
        {
          assigneeVendorId: a.assigneeVendorId,
          vendorContractId: a.vendorContractId,
          amcContractId: i.amcContractId ?? null,
        },
        at,
        t,
      )
    : null;
  const w = await inSavepoint(t, async () => {
    const workOrderNo = await nextNumber(societyId, SERIES.workOrder as never, { transaction: t });
    return WorkOrder.create(
      {
        societyId,
        workOrderNo,
        source: i.source,
        scheduleId: i.scheduleId ?? null,
        occurrenceKey: i.occurrenceKey ?? null,
        ticketId: i.ticketId ?? null,
        assetId: i.assetId,
        locationNodeId: i.locationNodeId,
        unitId: i.unitId ?? null,
        title: i.title,
        description: i.description,
        workType: i.workType,
        priority: i.priority as Priority,
        assigneeType: a?.assigneeType ?? 'UNASSIGNED',
        assigneeStaffId: a?.assigneeStaffId ?? null,
        assigneeVendorId: a?.assigneeVendorId ?? null,
        assigneeUserId: a?.assigneeUserId ?? null,
        vendorContractId: a?.vendorContractId ?? null,
        purchaseOrderId: i.purchaseOrderId ?? null,
        dueAt: i.dueAt,
        responseDueAt: rdue,
        status: a ? 'ASSIGNED' : 'OPEN',
        assignedAt: a ? at : null,
        checklistTemplateId: i.checklistTemplateId,
        photoRequired: i.photoRequired,
        createdBy: i.generated ? null : userIdOf(ctx),
        updatedBy: i.generated ? null : userIdOf(ctx),
      },
      { transaction: t },
    );
  });
  await auditVendors(ctx, t, {
    action: AUDIT.woCreated,
    entityType: ENTITY.workOrder,
    entityId: w.id,
    entityLabel: w.workOrderNo,
    after: snapshot(w),
  });
  if (a)
    await auditVendors(ctx, t, {
      action: AUDIT.woAssigned,
      entityType: ENTITY.workOrder,
      entityId: w.id,
      entityLabel: w.workOrderNo,
      after: {
        assigneeType: a.assigneeType,
        assigneeStaffId: a.assigneeStaffId,
        assigneeVendorId: a.assigneeVendorId,
      },
    });
  return w;
}

// ------------------------------------------------------------------ shapes
async function listItems(societyId: number, rows: WorkOrder[]) {
  const assets = rows.some(r => r.assetId)
    ? await Asset.findAll({
        where: { societyId, id: { [Op.in]: rows.map(r => r.assetId).filter((x): x is number => !!x) } },
        paranoid: false,
      })
    : [];
  const assetBy = new Map(assets.map(a => [a.id, a]));
  const labels = await locationLabels(societyId, [
    ...rows.map(r => r.locationNodeId),
    ...assets.map(a => a.locationNodeId),
  ]);
  const unitLabel = await unitLabels(
    societyId,
    rows.filter(r => !r.locationNodeId && !r.assetId).map(r => r.unitId),
  );
  const assignee = await assigneeRefs(societyId, rows);
  const at = now();
  return rows.map(w => {
    const a = w.assetId ? assetBy.get(w.assetId) : undefined;
    const node = w.locationNodeId ?? a?.locationNodeId ?? null;
    const who = assignee(w);
    return {
      id: w.id,
      workOrderNo: w.workOrderNo,
      title: w.title,
      source: w.source,
      workType: w.workType,
      priority: w.priority,
      status: w.status,
      isOverdue: isOverdue(w, at),
      dueAt: iso(w.dueAt),
      asset: a ? { id: a.id, assetCode: a.assetCode, name: a.name } : null,
      locationLabel:
        (node ? labels.get(node) : null) ??
        a?.locationText ??
        (w.unitId ? unitLabel.get(w.unitId) : null) ??
        null,
      assignee: who ? { type: who.type, id: who.id, name: who.name } : null,
      slaBreached: !!w.slaBreached,
    };
  });
}
async function detailOf(ctx: Ctx, w: WorkOrder) {
  const societyId = societyIdOf(ctx);
  const [item] = await listItems(societyId, [w]);
  const [schedule, ticket, po, photos, units, audits] = await Promise.all([
    w.scheduleId ? MaintenanceSchedule.findOne({ where: { id: w.scheduleId, societyId } }) : null,
    w.ticketId ? Ticket.findOne({ where: { id: w.ticketId, societyId }, attributes: ['id', 'title'] }) : null,
    w.purchaseOrderId ? PurchaseOrder.findOne({ where: { id: w.purchaseOrderId, societyId } }) : null,
    fileRefs('work_order', w.id),
    w.unitId ? unitLabels(societyId, [w.unitId]) : new Map<number, string>(),
    AuditLog.findAll({
      where: { societyId, entityType: ENTITY.workOrder, entityId: String(w.id) } as WhereOptions,
      order: [
        ['createdAt', 'ASC'],
        ['id', 'ASC'],
      ],
      limit: 200,
    }),
  ]);
  const people = await userRefs([w.completedBy, w.verifiedBy, ...audits.map(a => a.actorUserId)]);
  const plain = w.get({ plain: true }) as unknown as Record<string, unknown>;
  for (const k of ['labourCostPaise', 'materialCostPaise', 'otherCostPaise', 'totalCostPaise'])
    plain[k] = Number(plain[k] ?? 0);
  plain.meterReadingMilli = plain.meterReadingMilli == null ? null : Number(plain.meterReadingMilli);
  return {
    ...plain,
    ...item!,
    slaBreached: !!w.slaBreached,
    photoRequired: !!w.photoRequired,
    unit: w.unitId ? { id: w.unitId, label: units.get(w.unitId) ?? '' } : null,
    photos,
    checklist: w.checklistTemplateId
      ? {
          templateId: w.checklistTemplateId,
          runId: w.checklistRunId ?? null,
          result: w.checklistResult ?? null,
        }
      : null,
    ticket: w.ticketId ? { id: w.ticketId, title: ticket?.title ?? null } : null,
    schedule: schedule ? { id: schedule.id, title: schedule.title, triggerType: schedule.triggerType } : null,
    meterReadingRequired: !!schedule && schedule.triggerType !== 'CALENDAR',
    purchaseOrder: po ? { id: po.id, poNumber: po.poNumber ?? null } : null,
    completedBy: w.completedBy ? (people.get(w.completedBy) ?? null) : null,
    verifiedBy: w.verifiedBy ? (people.get(w.verifiedBy) ?? null) : null,
    timeline: audits.map(a => {
      const after = (a.after ?? null) as Record<string, unknown> | null;
      return {
        at: iso(a.createdAt as Date),
        action: a.action.replace(/^vendors\.work_order\./, ''),
        actor: a.actorUserId ? (people.get(a.actorUserId) ?? { id: a.actorUserId, name: a.actorName }) : null,
        note: a.reason ?? (typeof after?.note === 'string' ? after.note : null),
      };
    }),
    version: w.version,
  };
}

// ------------------------------------------------------------------ 8.7.1
const PRIORITY_SORT = "FIELD(priority, 'P1', 'P2', 'P3', 'P4')";
export async function listWorkOrders(ctx: Ctx, q: v.WorkOrderListQuery): Promise<Paged<unknown>> {
  const societyId = societyIdOf(ctx);
  const tz = tzOf(ctx);
  const where: Record<string | symbol, unknown> = { societyId };
  const and: unknown[] = [];
  if (q.status?.length) where.status = { [Op.in]: q.status };
  for (const k of [
    'source',
    'workType',
    'priority',
    'assetId',
    'assigneeType',
    'assigneeVendorId',
    'assigneeStaffId',
    'ticketId',
  ] as const)
    if (q[k] !== undefined) where[k] = q[k];
  if (q.overdue !== undefined) {
    if (q.overdue) and.push({ dueAt: { [Op.lt]: now() } }, { status: { [Op.notIn]: DONE } });
    else and.push({ [Op.or]: [{ dueAt: { [Op.gte]: now() } }, { status: { [Op.in]: DONE } }] });
  }
  if (q.from) and.push({ dueAt: { [Op.gte]: startOfLocalDay(q.from, tz) } });
  if (q.to) and.push({ dueAt: { [Op.lt]: startOfLocalDay(addDaysYmd(q.to, 1), tz) } });
  if (q.q) {
    const like = `%${q.q.replace(/[%_\\]/g, m => `\\${m}`)}%`;
    and.push({ [Op.or]: [{ workOrderNo: { [Op.like]: like } }, { title: { [Op.like]: like } }] });
  }
  if (and.length) where[Op.and] = and;
  const dir = q.sortOrder === 'desc' ? 'DESC' : 'ASC';
  const sortBy = q.sortBy ?? 'dueAt';
  const order =
    sortBy === 'priority'
      ? [[WorkOrder.sequelize!.literal(PRIORITY_SORT), dir] as [unknown, string]]
      : [[sortBy, dir] as [string, string]];
  const { rows, count } = await WorkOrder.findAndCountAll({
    where,
    order: [...order, ['id', dir]] as never,
    limit: q.limit,
    offset: (q.page - 1) * q.limit,
  });
  return {
    data: await listItems(societyId, rows),
    pagination: { page: q.page, limit: q.limit, total: count, totalPages: Math.ceil(count / q.limit) },
  };
}
export async function workOrderDetail(ctx: Ctx, id: number): Promise<unknown> {
  const w = await WorkOrder.findOne({ where: { id, societyId: societyIdOf(ctx) } });
  if (!w) throw workOrderNotFound();
  return detailOf(ctx, w);
}

// ------------------------------------------------------------------ 8.7.2 create
async function checkPurchaseOrder(societyId: number, poId: number, vendorId: number | null, t: Transaction) {
  const po = await PurchaseOrder.findOne({ where: { id: poId, societyId }, transaction: t });
  if (!po) throw purchaseOrderNotFound();
  if (!vendorId || po.vendorId !== vendorId)
    throw unprocessable(
      ERR.poVendorMismatch,
      'The purchase order is not for the assigned vendor',
      'purchaseOrderId',
    );
  if (['DRAFT', 'PENDING_APPROVAL', 'CHANGES_REQUESTED', 'REJECTED', 'CANCELLED'].includes(po.status))
    throw bad('purchaseOrderId', 'The purchase order is not approved');
}
/** BR-21-48: a BREAKDOWN work order moves the asset to BREAKDOWN (feature `assets.breakdown_and_downtime`). */
async function breakdownAsset(ctx: Ctx, asset: Asset | null, workType: WorkType, t: Transaction) {
  if (!asset || workType !== 'BREAKDOWN' || !BREAKABLE.includes(asset.status)) return;
  if (!(await isFeatureOn(asset.societyId, featureKey(ENT.breakdown)))) return;
  await moveAssetStatus(ctx, asset, 'BREAKDOWN', t, { reason: 'Breakdown work order' });
}
export async function createWorkOrder(ctx: Ctx, input: v.WorkOrderCreateInput): Promise<unknown> {
  const societyId = societyIdOf(ctx);
  if (!input.assetId && !input.locationNodeId && !input.unitId)
    throw unprocessable(ERR.workTargetRequired, 'Choose an asset, a location or a flat', 'assetId');
  const at = now();
  if (input.dueAt.getTime() <= at.getTime()) throw bad('dueAt', 'Must be in the future');
  if (input.dueAt.getTime() > addDays(at, 365).getTime()) throw bad('dueAt', 'Must be within a year');
  if (input.checklistTemplateId) await assertChecklistTemplate(societyId, input.checklistTemplateId);
  const w = await vendorsTx(async t => {
    const asset = input.assetId
      ? await Asset.findOne({ where: { id: input.assetId, societyId }, transaction: t, lock: t.LOCK.UPDATE })
      : null;
    if (input.assetId && !asset) throw assetNotFound();
    if (asset && !WORKABLE_ASSET.includes(asset.status))
      throw unprocessable(ERR.assetNotActive, 'This asset is not in service', 'assetId');
    if (input.locationNodeId) await assertLocation(societyId, input.locationNodeId, t);
    if (input.unitId) await assertUnit(societyId, input.unitId, t);
    const assignee = await resolveAssignee(societyId, input, t);
    if (input.purchaseOrderId)
      await checkPurchaseOrder(societyId, input.purchaseOrderId, assignee.assigneeVendorId, t);
    const row = await insertWorkOrder(
      ctx,
      {
        source: 'ADHOC',
        assetId: asset?.id ?? null,
        locationNodeId: input.locationNodeId ?? null,
        unitId: input.unitId ?? null,
        title: input.title,
        description: input.description ?? null,
        workType: input.workType,
        priority: input.priority ?? (input.workType === 'BREAKDOWN' ? 'P1' : 'P3'),
        dueAt: input.dueAt,
        checklistTemplateId: input.checklistTemplateId ?? null,
        photoRequired: input.photoRequired,
        assignee,
        purchaseOrderId: input.purchaseOrderId ?? null,
        amcContractId: asset?.amcContractId ?? null,
      },
      t,
    );
    await breakdownAsset(ctx, asset, input.workType, t);
    if (input.fileIds.length)
      await vendorsPorts().files.link(ctx, input.fileIds, 'work_order', row.id, FILE_PURPOSE.workPhoto, t);
    notifyNewWorkOrder(ctx, row, t);
    return { row, name: assignee.name };
  });
  return {
    id: w.row.id,
    workOrderNo: w.row.workOrderNo,
    status: w.row.status,
    source: w.row.source,
    assetId: w.row.assetId ?? null,
    priority: w.row.priority,
    dueAt: iso(w.row.dueAt),
    responseDueAt: iso(w.row.responseDueAt),
    assignee: w.row.assigneeType !== 'UNASSIGNED' ? { type: w.row.assigneeType, name: w.name } : null,
    version: w.row.version,
  };
}

// ------------------------------------------------------------------ 8.7.3 patch
export async function patchWorkOrder(ctx: Ctx, id: number, input: v.WorkOrderPatchInput): Promise<unknown> {
  const societyId = societyIdOf(ctx);
  if (input.dueAt && input.dueAt.getTime() <= now().getTime()) throw bad('dueAt', 'Must be in the future');
  if (input.checklistTemplateId) await assertChecklistTemplate(societyId, input.checklistTemplateId);
  const w = await vendorsTx(async t => {
    const row = await lockRow(WorkOrder, societyId, id, t, workOrderNotFound, { version: input.version });
    if (row.status === 'VERIFIED' || row.status === 'CANCELLED')
      throw invalidState('This work order is closed');
    const before = snapshot(row);
    if (input.checklistTemplateId !== undefined && input.checklistTemplateId !== row.checklistTemplateId) {
      if (row.status !== 'OPEN' && row.status !== 'ASSIGNED')
        throw invalidState('The checklist can only change before the work starts');
      row.checklistTemplateId = input.checklistTemplateId;
    }
    if (input.purchaseOrderId !== undefined && input.purchaseOrderId !== row.purchaseOrderId) {
      if (input.purchaseOrderId)
        await checkPurchaseOrder(societyId, input.purchaseOrderId, row.assigneeVendorId ?? null, t);
      row.purchaseOrderId = input.purchaseOrderId;
    }
    if (input.title !== undefined) row.title = input.title;
    if (input.description !== undefined) row.description = input.description;
    if (input.priority !== undefined) row.priority = input.priority;
    if (input.dueAt !== undefined) {
      row.dueAt = input.dueAt;
      row.overdueNotifiedAt = null;
    }
    if (input.photoRequired !== undefined) row.photoRequired = input.photoRequired;
    setCosts(row, input);
    if (input.fileIds?.length)
      await vendorsPorts().files.link(ctx, input.fileIds, 'work_order', row.id, FILE_PURPOSE.workPhoto, t);
    row.version += 1;
    row.updatedBy = userIdOf(ctx);
    await row.save({ transaction: t });
    await auditVendors(ctx, t, {
      action: AUDIT.woUpdated,
      entityType: ENTITY.workOrder,
      entityId: row.id,
      entityLabel: row.workOrderNo,
      before,
      after: snapshot(row),
    });
    emitChanged(t, row);
    return row;
  });
  return detailOf(ctx, w);
}
function setCosts(
  row: WorkOrder,
  i: { labourCostPaise?: number; materialCostPaise?: number; otherCostPaise?: number },
) {
  if (i.labourCostPaise !== undefined) row.labourCostPaise = i.labourCostPaise;
  if (i.materialCostPaise !== undefined) row.materialCostPaise = i.materialCostPaise;
  if (i.otherCostPaise !== undefined) row.otherCostPaise = i.otherCostPaise;
  row.totalCostPaise =
    Number(row.labourCostPaise) + Number(row.materialCostPaise) + Number(row.otherCostPaise);
}

// ------------------------------------------------------------------ 8.7.4 assign
export async function assignWorkOrder(ctx: Ctx, id: number, input: v.WorkOrderAssignInput): Promise<unknown> {
  const societyId = societyIdOf(ctx);
  const w = await vendorsTx(async t => {
    const row = await lockRow(WorkOrder, societyId, id, t, workOrderNotFound, { version: input.version });
    if (!['OPEN', 'ASSIGNED', 'IN_PROGRESS', 'ON_HOLD'].includes(row.status))
      throw invalidState('This work order cannot be reassigned now');
    if (input.assigneeType === 'UNASSIGNED' && row.status !== 'ASSIGNED')
      throw invalidState('Only an assigned work order that has not started can be unassigned');
    if (row.ticketId && (input.assigneeType !== 'VENDOR' || input.assigneeVendorId !== row.assigneeVendorId))
      throw invalidState('Reassign a ticket work order from the ticket');
    const assignee = await resolveAssignee(societyId, input, t);
    const asset = row.assetId
      ? await Asset.findOne({ where: { id: row.assetId, societyId }, transaction: t })
      : null;
    const before = snapshot(row);
    const oldUser = row.assigneeUserId ?? null;
    const at = now();
    row.assigneeType = assignee.assigneeType;
    row.assigneeStaffId = assignee.assigneeStaffId;
    row.assigneeVendorId = assignee.assigneeVendorId;
    row.assigneeUserId = assignee.assigneeUserId;
    row.vendorContractId = assignee.vendorContractId;
    row.acceptedAt = null;
    if (assignee.assigneeType === 'UNASSIGNED') {
      row.status = 'OPEN';
      row.assignedAt = null;
      row.responseDueAt = null;
    } else {
      if (row.status === 'OPEN') row.status = 'ASSIGNED';
      row.assignedAt = at;
      row.responseDueAt = await responseDueAt(
        societyId,
        { ...assignee, amcContractId: asset?.amcContractId ?? null },
        at,
        t,
      );
    }
    row.version += 1;
    row.updatedBy = userIdOf(ctx);
    await row.save({ transaction: t });
    await auditVendors(ctx, t, {
      action: AUDIT.woAssigned,
      entityType: ENTITY.workOrder,
      entityId: row.id,
      entityLabel: row.workOrderNo,
      before,
      after: snapshot(row),
      reason: input.note ?? null,
    });
    const newUser = row.assigneeUserId ?? null;
    if (newUser && newUser !== oldUser)
      notifyAfterCommit(t, NOTIFY.woAssigned, [newUser], woVars(row, tzOf(ctx)), ctx);
    if (oldUser && oldUser !== newUser)
      notifyAfterCommit(
        t,
        NOTIFY.woUnassigned,
        [oldUser],
        { workOrderNo: row.workOrderNo, title: row.title },
        ctx,
      );
    emitChanged(t, row, [oldUser, newUser]);
    return row;
  });
  return detailOf(ctx, w);
}

// ------------------------------------------------------------------ BR-21-48 / 49 / 56 / 75 side effects of VERIFIED
/** Runs in `t` with the asset and schedule ALREADY locked (lock order asset → schedule → work order). */
async function applyVerifiedEffects(
  ctx: Ctx,
  w: WorkOrder,
  asset: Asset | null,
  schedule: MaintenanceSchedule | null,
  t: Transaction,
): Promise<void> {
  if (asset) {
    asset.costToDatePaise = Number(asset.costToDatePaise ?? 0) + Number(w.totalCostPaise ?? 0);
    let moved = false;
    if (w.workType === 'BREAKDOWN' && asset.status === 'BREAKDOWN') {
      const others = await WorkOrder.count({
        where: {
          societyId: w.societyId,
          assetId: asset.id,
          workType: 'BREAKDOWN',
          id: { [Op.ne]: w.id },
          status: { [Op.notIn]: ['VERIFIED', 'CANCELLED'] },
        },
        transaction: t,
      });
      if (!others) {
        w.downtimeMinutes = await moveAssetStatus(ctx, asset, 'ACTIVE', t, {
          reason: `Repaired (${w.workOrderNo})`,
        });
        moved = true;
      }
    }
    if (!moved) await asset.save({ transaction: t });
  }
  if (schedule) {
    const sb = snapshot(schedule);
    schedule.lastCompletedOn = localDateOf(w.completedAt ?? now(), tzOf(ctx));
    if (schedule.triggerType !== 'CALENDAR' && w.meterReadingMilli != null)
      schedule.lastServiceMeterMilli = Number(w.meterReadingMilli);
    schedule.version += 1;
    await schedule.save({ transaction: t });
    await auditVendors(ctx, t, {
      action: AUDIT.scheduleUpdated,
      entityType: ENTITY.schedule,
      entityId: schedule.id,
      entityLabel: schedule.title,
      before: sb,
      after: snapshot(schedule),
      reason: `Work order ${w.workOrderNo} verified`,
    });
  }
  if (w.ticketId)
    await helpdeskHooks.onWorkOrderCompleted(
      ctx,
      { ticketId: w.ticketId, workOrderId: w.id, note: w.completionNote ?? w.title },
      t,
    );
}
/** Locks, in order, the asset and the schedule of a work order, then the work order (version checked when given). */
async function lockChain(ctx: Ctx, id: number, t: Transaction, version?: number) {
  const societyId = societyIdOf(ctx);
  const peek = await WorkOrder.findOne({ where: { id, societyId }, transaction: t });
  if (!peek) throw workOrderNotFound();
  const asset = peek.assetId
    ? await Asset.findOne({
        where: { id: peek.assetId, societyId },
        transaction: t,
        lock: t.LOCK.UPDATE,
        paranoid: false,
      })
    : null;
  const schedule = peek.scheduleId
    ? await MaintenanceSchedule.findOne({
        where: { id: peek.scheduleId, societyId },
        transaction: t,
        lock: t.LOCK.UPDATE,
      })
    : null;
  const w = await lockRow(
    WorkOrder,
    societyId,
    id,
    t,
    workOrderNotFound,
    version === undefined ? {} : { version },
  );
  return { w, asset: asset && !asset.deletedAt ? asset : null, schedule };
}

// ------------------------------------------------------------------ 8.7.5 action core (office route and module 28 workerAction)
export interface WorkActionInput {
  action: 'START' | 'HOLD' | 'RESUME' | 'COMPLETE';
  holdReason?: string;
  completionNote?: string | null;
  labourCostPaise?: number;
  materialCostPaise?: number;
  otherCostPaise?: number;
  meterReadingMilli?: number;
  fileIds?: number[];
  version: number;
}
/**
 * 6.8 + BR-21-59 inside `t`: START / HOLD / RESUME / COMPLETE (COMPLETE runs the VERIFIED side effects when sign-off is off). `o.worker` = module 28
 * (`assigneeUserId` must be the caller, else `404 WORK_ORDER_NOT_FOUND`). Returns the work order after the change.
 */
export async function applyWorkAction(
  ctx: Ctx,
  id: number,
  input: WorkActionInput,
  t: Transaction,
  o: { worker?: boolean } = {},
): Promise<WorkOrder> {
  const societyId = societyIdOf(ctx);
  const { w, asset, schedule } = await lockChain(ctx, id, t);
  if (o.worker && (!w.assigneeUserId || w.assigneeUserId !== userIdOf(ctx))) throw workOrderNotFound();
  if (w.version !== input.version) throw stale();
  const settings = await vendorsSettings(societyId);
  const to = workActionTarget(input.action, w.status, settings.workOrderSignOffRequired);
  if (!to) throw invalidState(`${input.action} is not allowed while the work order is ${w.status}`);
  const before = snapshot(w);
  const at = now();
  let action: string = AUDIT.woStarted;
  if (input.action === 'START') {
    w.startedAt = at;
    if (w.responseDueAt && at.getTime() > new Date(w.responseDueAt).getTime()) w.slaBreached = true;
  } else if (input.action === 'HOLD') {
    if (!input.holdReason) throw bad('holdReason', 'Give a hold reason');
    w.holdReason = input.holdReason;
    action = AUDIT.woHeld;
  } else if (input.action === 'RESUME') {
    w.holdReason = null;
    action = AUDIT.woResumed;
  } else {
    action = AUDIT.woCompleted;
    setCosts(w, input);
    if (input.completionNote !== undefined) w.completionNote = input.completionNote ?? null;
    if (input.fileIds?.length)
      await vendorsPorts().files.link(ctx, input.fileIds, 'work_order', w.id, FILE_PURPOSE.workPhoto, t);
    if (w.photoRequired && !vendorsPorts().files.list('work_order', w.id).length)
      throw unprocessable(
        ERR.completionEvidenceRequired,
        'Add at least one photo of the finished work',
        'fileIds',
      );
    if (w.checklistTemplateId && !w.checklistResult)
      throw unprocessable(ERR.checklistPending, 'Finish the checklist first', 'checklist');
    if (schedule && schedule.triggerType !== 'CALENDAR') {
      if (input.meterReadingMilli == null)
        throw unprocessable(ERR.meterReadingRequired, 'Enter the meter reading', 'meterReadingMilli');
      w.meterReadingMilli = input.meterReadingMilli;
      if (schedule.meterId)
        await recordCompletionReading(ctx, w, schedule.meterId, input.meterReadingMilli, settings, t);
    } else if (input.meterReadingMilli != null) w.meterReadingMilli = input.meterReadingMilli;
    w.completedAt = at;
    w.completedBy = userIdOf(ctx);
    w.holdReason = null;
  }
  w.status = to;
  w.version += 1;
  w.updatedBy = userIdOf(ctx);
  if (to === 'VERIFIED') {
    w.verifiedAt = at;
    await applyVerifiedEffects(ctx, w, asset, schedule, t);
  }
  await w.save({ transaction: t });
  await auditVendors(ctx, t, {
    action,
    entityType: ENTITY.workOrder,
    entityId: w.id,
    entityLabel: w.workOrderNo,
    before,
    after: snapshot(w),
    reason: input.action === 'HOLD' ? (input.holdReason ?? null) : null,
  });
  if (to === 'VERIFIED')
    await auditVendors(ctx, t, {
      action: AUDIT.woVerified,
      entityType: ENTITY.workOrder,
      entityId: w.id,
      entityLabel: w.workOrderNo,
      after: { status: 'VERIFIED', signOffRequired: false },
    });
  if (input.action === 'COMPLETE') {
    const me = userIdOf(ctx);
    const editors = (await usersWithPermission(societyId, PERM.assetsEdit)).filter(u => u !== me);
    notifyAfterCommit(
      t,
      NOTIFY.woCompleted,
      editors,
      { workOrderNo: w.workOrderNo, title: w.title, completedBy: (ctx.user?.name ?? '').slice(0, 120) },
      ctx,
    );
  }
  emitChanged(t, w);
  return w;
}
/**
 * 8.7.5: a `WORK_ORDER` reading dated today on the schedule's meter when none exists for today. It goes through 21.5's `insertReading`
 * (BR-21-63 order, BR-21-64 consumption, BR-21-65 HIGH / ZERO flag) and queues the meter PM run after commit, like any other reading.
 */
async function recordCompletionReading(
  ctx: Ctx,
  w: WorkOrder,
  meterId: number,
  readingMilli: number,
  settings: VendorsSettings,
  t: Transaction,
) {
  const societyId = societyIdOf(ctx);
  const today = todayOf(ctx);
  const meter = await UtilityMeter.findOne({
    where: { id: meterId, societyId },
    transaction: t,
    lock: t.LOCK.UPDATE,
  });
  if (!meter || (meter.status !== 'ACTIVE' && meter.status !== 'FAULTY')) return;
  const latest = await latestLive(meter.id, t);
  if (latest && String(latest.readingDate) === today) return;
  await insertReading(
    ctx,
    meter,
    { readingDate: today, readingMilli, note: `Work order ${w.workOrderNo}` },
    { source: 'WORK_ORDER', settings, today, workOrderId: w.id, field: () => 'meterReadingMilli' },
    t,
  );
  queueMeterPm(t, ctx, [meter]);
}
export async function workOrderAction(ctx: Ctx, id: number, input: v.WorkOrderStatusInput): Promise<unknown> {
  const w = await vendorsTx(t => applyWorkAction(ctx, id, input, t));
  return {
    id: w.id,
    status: w.status,
    startedAt: iso(w.startedAt),
    completedAt: iso(w.completedAt),
    slaBreached: !!w.slaBreached,
    version: w.version,
  };
}

// ------------------------------------------------------------------ 8.7.6 verify
/** BR-21-14: mean of all ratings of VERIFIED work orders of the vendor, half-up to 2 decimals (vendor row locked by the caller). */
async function refreshVendorRating(vendor: Vendor, t: Transaction): Promise<void> {
  const [r] = await selectRows<{ s: number | null; n: number }>(
    `SELECT SUM(rating) AS s, COUNT(rating) AS n FROM work_orders
      WHERE societyId = :s AND assigneeVendorId = :v AND status = 'VERIFIED' AND rating IS NOT NULL`,
    { s: vendor.societyId, v: vendor.id },
    t,
  );
  const n = Number(r?.n ?? 0);
  const sum = Number(r?.s ?? 0);
  if (!n) {
    vendor.ratingAvg = null;
    vendor.ratingCount = 0;
  } else {
    const hundredths = Math.floor((sum * 200 + n) / (2 * n));
    vendor.ratingAvg = `${Math.floor(hundredths / 100)}.${String(hundredths % 100).padStart(2, '0')}`;
    vendor.ratingCount = n;
  }
  await vendor.save({ transaction: t });
}
export async function verifyWorkOrder(ctx: Ctx, id: number, input: v.WorkOrderVerifyInput): Promise<unknown> {
  const societyId = societyIdOf(ctx);
  const w = await vendorsTx(async t => {
    const peek = await WorkOrder.findOne({ where: { id, societyId }, transaction: t });
    if (!peek) throw workOrderNotFound();
    if (input.rating != null && peek.assigneeType !== 'VENDOR')
      throw bad('rating', 'Only vendor work can be rated');
    // lock order: vendor → asset → schedule → work order
    const vendor =
      input.decision === 'APPROVE' && input.rating != null && peek.assigneeVendorId
        ? await Vendor.findOne({
            where: { id: peek.assigneeVendorId, societyId },
            transaction: t,
            lock: t.LOCK.UPDATE,
          })
        : null;
    const { w: row, asset, schedule } = await lockChain(ctx, id, t, input.version);
    if (row.status !== 'COMPLETED') throw invalidState('Only a completed work order can be signed off');
    if (row.completedBy) assertMakerChecker(ctx, row.completedBy);
    const before = snapshot(row);
    const at = now();
    if (input.decision === 'APPROVE') {
      row.status = 'VERIFIED';
      row.verifiedAt = at;
      row.verifiedBy = userIdOf(ctx);
      row.signOffNote = input.signOffNote ?? null;
      if (input.rating != null) row.rating = input.rating;
      row.version += 1;
      row.updatedBy = userIdOf(ctx);
      await applyVerifiedEffects(ctx, row, asset, schedule, t);
      await row.save({ transaction: t });
      if (vendor && input.rating != null) await refreshVendorRating(vendor, t);
      await auditVendors(ctx, t, {
        action: AUDIT.woVerified,
        entityType: ENTITY.workOrder,
        entityId: row.id,
        entityLabel: row.workOrderNo,
        before,
        after: snapshot(row),
        reason: input.signOffNote ?? null,
      });
    } else {
      if (row.reopenCount >= LIMITS.reopenMax)
        throw unprocessable(
          ERR.reopenLimitReached,
          'This work order was reopened too many times',
          'decision',
        );
      row.status = 'IN_PROGRESS';
      row.reopenCount += 1;
      row.signOffNote = input.signOffNote ?? null;
      row.completedAt = null;
      row.completedBy = null;
      row.version += 1;
      row.updatedBy = userIdOf(ctx);
      await row.save({ transaction: t });
      await auditVendors(ctx, t, {
        action: AUDIT.woReopened,
        entityType: ENTITY.workOrder,
        entityId: row.id,
        entityLabel: row.workOrderNo,
        before,
        after: snapshot(row),
        reason: input.signOffNote ?? null,
      });
      if (row.assigneeUserId)
        notifyAfterCommit(
          t,
          NOTIFY.woReopened,
          [row.assigneeUserId],
          { workOrderNo: row.workOrderNo, title: row.title, reason: (input.signOffNote ?? '').slice(0, 500) },
          ctx,
        );
    }
    emitChanged(t, row, [row.assigneeUserId]);
    return row;
  });
  return detailOf(ctx, w);
}

// ------------------------------------------------------------------ 8.7.7 cancel and the ticket hand-off (8.10)
async function cancelInTx(
  ctx: Ctx,
  row: WorkOrder,
  reason: string,
  t: Transaction,
  o: { fromTicket: boolean },
) {
  if (!['OPEN', 'ASSIGNED', 'IN_PROGRESS', 'ON_HOLD'].includes(row.status))
    throw invalidState('This work order cannot be cancelled now');
  const before = snapshot(row);
  row.status = 'CANCELLED';
  row.cancelledAt = now();
  row.cancelReason = reason.slice(0, 500);
  row.version += 1;
  row.updatedBy = userIdOf(ctx);
  await row.save({ transaction: t });
  await auditVendors(ctx, t, {
    action: AUDIT.woCancelled,
    entityType: ENTITY.workOrder,
    entityId: row.id,
    entityLabel: row.workOrderNo,
    before,
    after: snapshot(row),
    reason: row.cancelReason,
  });
  // BR-21-75: only cancels started here call back (module 15's own cancels do not)
  if (row.ticketId && !o.fromTicket)
    await helpdeskHooks.onWorkOrderCancelled(
      ctx,
      { ticketId: row.ticketId, workOrderId: row.id, reason: row.cancelReason },
      t,
    );
  if (row.assigneeUserId)
    notifyAfterCommit(
      t,
      NOTIFY.woUnassigned,
      [row.assigneeUserId],
      { workOrderNo: row.workOrderNo, title: row.title },
      ctx,
    );
  emitChanged(t, row, [row.assigneeUserId]);
}
export async function cancelWorkOrder(
  ctx: Ctx,
  id: number,
  input: { reason: string; version: number },
): Promise<unknown> {
  const societyId = societyIdOf(ctx);
  const w = await vendorsTx(async t => {
    const row = await lockRow(WorkOrder, societyId, id, t, workOrderNotFound, { version: input.version });
    await cancelInTx(ctx, row, input.reason, t, { fromTicket: false });
    return row;
  });
  return detailOf(ctx, w);
}
/** Default `dueAt` of a ticket work order when module 15 sends none (its port has no due date): by priority. */
const TICKET_DUE_HOURS: Record<string, number> = { P1: 4, P2: 24, P3: 72, P4: 168 };
/**
 * 8.10 `workOrders.createFromTicket` (module 15, inside its transaction `t`): feature `helpdesk.vendor_dispatch_from_ticket`; vendor ACTIVE;
 * one non-terminal work order per ticket; BREAKDOWN when an asset is given with P1, else CORRECTIVE (BR-21-48 moves the asset).
 */
export async function createWorkOrderFromTicket(
  ctx: Ctx,
  input: Omit<TicketWorkOrderInput, 'dueAt'> & { dueAt?: Date | null; assetId?: number | null },
  t: Transaction,
): Promise<{ workOrderId: number; workOrderNo: string }> {
  const societyId = societyIdOf(ctx);
  await assertFeature(ctx, featureKey(ENT.ticketDispatch));
  const vendor = await Vendor.findOne({ where: { id: input.vendorId, societyId }, transaction: t });
  if (!vendor) throw vendorNotFound();
  if (vendor.status !== 'ACTIVE')
    throw unprocessable(ERR.vendorNotActive, 'This vendor is not active', 'vendorId');
  const existing = await WorkOrder.findOne({
    where: { societyId, ticketId: input.ticketId, status: { [Op.in]: OPEN } },
    attributes: ['id'],
    transaction: t,
  });
  if (existing)
    throw new ConflictError(ERR.workOrderExistsForTicket, 'This ticket already has an open work order');
  const asset = input.assetId
    ? await Asset.findOne({ where: { id: input.assetId, societyId }, transaction: t, lock: t.LOCK.UPDATE })
    : null;
  if (input.assetId && !asset) throw assetNotFound();
  if (asset && !WORKABLE_ASSET.includes(asset.status))
    throw unprocessable(ERR.assetNotActive, 'This asset is not in service', 'assetId');
  const priority = (input.priority ?? 'P3') as Priority;
  const workType: WorkType = asset && priority === 'P1' ? 'BREAKDOWN' : 'CORRECTIVE';
  const assignee = await resolveAssignee(
    societyId,
    { assigneeType: 'VENDOR', assigneeVendorId: vendor.id },
    t,
  );
  const w = await insertWorkOrder(
    ctx,
    {
      source: 'TICKET',
      ticketId: input.ticketId,
      assetId: asset?.id ?? null,
      locationNodeId: input.locationNodeId ?? asset?.locationNodeId ?? null,
      unitId: input.unitId ?? null,
      title: input.title.slice(0, 150),
      description: input.description?.slice(0, 2000) ?? null,
      workType,
      priority,
      dueAt: input.dueAt ?? new Date(now().getTime() + (TICKET_DUE_HOURS[priority] ?? 72) * 3_600_000),
      checklistTemplateId: null,
      photoRequired: true,
      assignee,
      amcContractId: asset?.amcContractId ?? null,
    },
    t,
  );
  await breakdownAsset(ctx, asset, workType, t);
  notifyNewWorkOrder(ctx, w, t);
  return { workOrderId: w.id, workOrderNo: w.workOrderNo };
}
/** 8.10 `workOrders.cancelForTicket`: non-terminal → CANCELLED with the reason, no callback to module 15; terminal → no-op. */
export async function cancelWorkOrderForTicket(
  ctx: Ctx,
  workOrderId: number,
  reason: string,
  t: Transaction,
): Promise<void> {
  const societyId =
    ctx.society?.id ??
    (await WorkOrder.findByPk(workOrderId, { attributes: ['societyId'], transaction: t }))?.societyId;
  if (!societyId) throw workOrderNotFound();
  const c: Ctx = ctx.society
    ? ctx
    : {
        ...ctx,
        society: { id: societyId, name: '', status: 'ACTIVE', timezone: 'Asia/Kolkata', planKey: '' },
      };
  const row = await WorkOrder.findOne({
    where: { id: workOrderId, societyId },
    transaction: t,
    lock: t.LOCK.UPDATE,
  });
  if (!row) throw workOrderNotFound();
  if (!['OPEN', 'ASSIGNED', 'IN_PROGRESS', 'ON_HOLD'].includes(row.status)) return;
  const text = reason.length >= 10 ? reason : `Cancelled from the ticket: ${reason}`;
  await cancelInTx(c, row, text, t, { fromTicket: true });
}

// ------------------------------------------------------------------ vendors:work-order-overdue (one society)
/**
 * 9.1: work orders past `dueAt`, not COMPLETED / VERIFIED / CANCELLED, never notified → `overdueNotifiedAt` and `vendors.work_order_overdue` (assignee
 * user and users with `vendors.assets.edit`) in the same transaction; unstarted work orders past `responseDueAt` get `slaBreached`.
 */
export async function runWorkOrderOverdue(ctx: Ctx): Promise<{ notified: number; breached: number }> {
  const societyId = societyIdOf(ctx);
  const at = now();
  const tz = tzOf(ctx);
  let notified = 0;
  let breached = 0;
  const overdue = await WorkOrder.findAll({
    where: { societyId, overdueNotifiedAt: null, dueAt: { [Op.lt]: at }, status: { [Op.notIn]: DONE } },
    attributes: ['id'],
    limit: 1000,
  });
  const editors = overdue.length ? await usersWithPermission(societyId, PERM.assetsEdit) : [];
  for (const { id } of overdue) {
    await vendorsTx(async t => {
      const w = await WorkOrder.findOne({ where: { id, societyId }, transaction: t, lock: t.LOCK.UPDATE });
      if (!w || w.overdueNotifiedAt || DONE.includes(w.status) || new Date(w.dueAt).getTime() >= at.getTime())
        return;
      w.overdueNotifiedAt = at;
      await w.save({ transaction: t });
      const to = [...new Set([...(w.assigneeUserId ? [w.assigneeUserId] : []), ...editors])];
      notifyAfterCommit(t, NOTIFY.woOverdue, to, woVars(w, tz), { societyId });
      emitAfterCommit(t, roomAdmin(societyId), RT.workOrderChanged, {
        id: w.id,
        status: w.status,
        isOverdue: true,
      });
      notified += 1;
    });
  }
  if (await isFeatureOn(societyId, featureKey(ENT.sla))) {
    const [r] = (await WorkOrder.update(
      { slaBreached: true },
      {
        where: {
          societyId,
          slaBreached: false,
          startedAt: null,
          status: { [Op.in]: ['OPEN', 'ASSIGNED'] },
          responseDueAt: { [Op.lt]: at },
        },
      },
    )) as [number];
    breached = r;
  }
  return { notified, breached };
}
