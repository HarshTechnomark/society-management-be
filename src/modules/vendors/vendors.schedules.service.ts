import { Op, type Transaction } from 'sequelize';
import { Asset, MaintenanceSchedule, UtilityMeter, WorkOrder } from '../../models';
import type { Ctx } from '../../types/context';
import { ValidationError } from '../../utils/errors';
import {
  ASSET_ENDED,
  AUDIT,
  ENTITY,
  ERR,
  PM_METER_TYPES,
  type AssetStatus,
  type TriggerType,
} from './vendors.constants';
import {
  meterOccurrenceKey,
  nextDue,
  occurrenceKey,
  occurrencesFrom,
  recurrenceValid,
  type Recurrence,
} from './vendors.recurrence';
import {
  assetNotFound,
  auditVendors,
  invalidState,
  lockRow,
  meterNotFound,
  scheduleNotFound,
  selectRows,
  snapshot,
  societyCtx,
  societyIdOf,
  todayOf,
  unprocessable,
  userIdOf,
  vendorsTx,
} from './vendors.shared';
import { assertTransition } from './vendors.state';
import { addDaysYmd, todayIn } from './vendors.time';
import type { Paged } from './vendors.types';
import type * as v from './vendors.assets.validation';
import {
  assertChecklistTemplate,
  assertLocation,
  assigneeRefs,
  locationLabels,
  resolveAssignee,
  ymdOf,
} from './vendors.assets.helpers';
import { archiveSchedule } from './vendors.assets.service';
import { endOfLocalDay, insertWorkOrder, notifyNewWorkOrder } from './vendors.workorders.service';
import { now } from '../../lib/clock';

/** Part 21.4: maintenance schedules (8.6), PM generation (BR-21-54) and the meter evaluator (BR-21-55). Response shapes: README 3.6. */

const SCHEDULABLE: readonly AssetStatus[] = ['ACTIVE', 'STANDBY', 'UNDER_MAINTENANCE'];
const isMeter = (t: TriggerType) => t === 'METER' || t === 'CALENDAR_OR_METER';
const isCalendar = (t: TriggerType) => t === 'CALENDAR' || t === 'CALENDAR_OR_METER';
const bad = (field: string, message: string) => new ValidationError([{ field, message }]);
const invalidRecurrence = () =>
  unprocessable(ERR.invalidRecurrence, 'This repeat pattern is not valid', 'frequency');

export function recurrenceOf(s: {
  frequency: string | null;
  intervalCount: number;
  weekday: number | null;
  dayOfMonth: number | null;
  startDate: string | Date;
  endDate: string | Date | null;
}): Recurrence | null {
  if (!s.frequency) return null;
  return {
    frequency: s.frequency as Recurrence['frequency'],
    intervalCount: s.intervalCount,
    weekday: s.weekday ?? null,
    dayOfMonth: s.dayOfMonth ?? null,
    startDate: ymdOf(s.startDate)!,
    endDate: ymdOf(s.endDate),
  };
}
const previewOf = (s: MaintenanceSchedule, today: string): string[] => {
  const r = isCalendar(s.triggerType) ? recurrenceOf(s) : null;
  if (!r) return [];
  const start = ymdOf(s.startDate)!;
  return occurrencesFrom(r, today > start ? today : start, 12);
};

// ------------------------------------------------------------------ shapes
async function listItems(societyId: number, rows: MaintenanceSchedule[]) {
  const assets = rows.some(r => r.assetId)
    ? await Asset.findAll({
        where: { societyId, id: { [Op.in]: rows.map(r => r.assetId).filter((x): x is number => !!x) } },
        paranoid: false,
      })
    : [];
  const meters = rows.some(r => r.meterId)
    ? await UtilityMeter.findAll({
        where: { societyId, id: { [Op.in]: rows.map(r => r.meterId).filter((x): x is number => !!x) } },
      })
    : [];
  const assetBy = new Map(assets.map(a => [a.id, a]));
  const meterBy = new Map(meters.map(m => [m.id, m]));
  const labels = await locationLabels(societyId, [
    ...rows.map(r => r.locationNodeId),
    ...assets.map(a => a.locationNodeId),
  ]);
  const assignee = await assigneeRefs(societyId, rows);
  return rows.map(s => {
    const a = s.assetId ? assetBy.get(s.assetId) : undefined;
    const m = s.meterId ? meterBy.get(s.meterId) : undefined;
    const nodeId = s.locationNodeId ?? a?.locationNodeId ?? null;
    return {
      id: s.id,
      title: s.title,
      asset: a ? { id: a.id, assetCode: a.assetCode, name: a.name } : null,
      locationLabel: (nodeId ? labels.get(nodeId) : null) ?? a?.locationText ?? null,
      workType: s.workType,
      triggerType: s.triggerType,
      frequency: s.frequency ?? null,
      intervalCount: s.intervalCount,
      nextDueDate: ymdOf(s.nextDueDate),
      meter: m ? { id: m.id, meterCode: m.meterCode } : null,
      assignee: assignee(s),
      priority: s.priority,
      status: s.status,
    };
  });
}
async function detailOf(ctx: Ctx, s: MaintenanceSchedule) {
  const societyId = societyIdOf(ctx);
  const [item] = await listItems(societyId, [s]);
  const plain = s.get({ plain: true }) as unknown as Record<string, unknown>;
  const labels = s.locationNodeId
    ? await locationLabels(societyId, [s.locationNodeId])
    : new Map<number, string>();
  return {
    ...plain,
    ...item!,
    estimatedCostPaise: plain.estimatedCostPaise == null ? null : Number(plain.estimatedCostPaise),
    location: s.locationNodeId ? { id: s.locationNodeId, label: labels.get(s.locationNodeId) ?? '' } : null,
    startDate: ymdOf(s.startDate),
    endDate: ymdOf(s.endDate),
    lastCompletedOn: ymdOf(s.lastCompletedOn),
    preview: previewOf(s, todayOf(ctx)),
    version: s.version,
  };
}

// ------------------------------------------------------------------ 8.6.1
export async function listSchedules(ctx: Ctx, q: v.ScheduleListQuery): Promise<Paged<unknown>> {
  const societyId = societyIdOf(ctx);
  const where: Record<string | symbol, unknown> = { societyId };
  if (q.assetId) where.assetId = q.assetId;
  if (q.status?.length) where.status = { [Op.in]: q.status };
  if (q.triggerType) where.triggerType = q.triggerType;
  if (q.assigneeVendorId) where.assigneeVendorId = q.assigneeVendorId;
  if (q.dueWithinDays) where.nextDueDate = { [Op.lte]: addDaysYmd(todayOf(ctx), q.dueWithinDays) };
  const dir = q.sortOrder === 'desc' ? 'DESC' : 'ASC';
  const sortBy = q.sortBy ?? 'nextDueDate';
  const { rows, count } = await MaintenanceSchedule.findAndCountAll({
    where,
    order: [
      [sortBy, dir],
      ['id', dir],
    ],
    limit: q.limit,
    offset: (q.page - 1) * q.limit,
  });
  return {
    data: await listItems(societyId, rows),
    pagination: { page: q.page, limit: q.limit, total: count, totalPages: Math.ceil(count / q.limit) },
  };
}
export async function scheduleDetail(ctx: Ctx, id: number): Promise<unknown> {
  const s = await MaintenanceSchedule.findOne({ where: { id, societyId: societyIdOf(ctx) } });
  if (!s) throw scheduleNotFound();
  return detailOf(ctx, s);
}
/** 8.6.1 preview: the next 12 calendar dates and, for meter triggers, the current target. */
export async function previewSchedule(ctx: Ctx, id: number): Promise<unknown> {
  const societyId = societyIdOf(ctx);
  const s = await MaintenanceSchedule.findOne({ where: { id, societyId } });
  if (!s) throw scheduleNotFound();
  return { occurrences: previewOf(s, todayOf(ctx)), meterTarget: await meterTargetOf(s) };
}
async function meterTargetOf(s: MaintenanceSchedule) {
  if (!isMeter(s.triggerType) || !s.meterId || !s.meterIntervalMilli) return null;
  const m = await UtilityMeter.findOne({ where: { id: s.meterId, societyId: s.societyId } });
  if (!m) return null;
  const t = targetOf(s, m);
  return {
    targetMilli: t.target,
    warnAtMilli: t.warnAt,
    lastReadingMilli: await latestReadingMilli(s.societyId, m.id),
  };
}
/** BR-21-55 target = (`lastServiceMeterMilli` or the meter's `initialReadingMilli`) + interval; warn at target − early warning. */
function targetOf(s: MaintenanceSchedule, m: UtilityMeter): { target: number; warnAt: number } {
  const interval = Number(s.meterIntervalMilli);
  const base =
    s.lastServiceMeterMilli != null ? Number(s.lastServiceMeterMilli) : Number(m.initialReadingMilli ?? 0);
  const early = s.earlyWarningMilli != null ? Number(s.earlyWarningMilli) : Math.floor(interval / 10);
  const target = base + interval;
  return { target, warnAt: target - early };
}
/** Highest RECORDED or APPROVED reading of a meter (BR-21-55). */
async function latestReadingMilli(
  societyId: number,
  meterId: number,
  t?: Transaction,
): Promise<number | null> {
  const [r] = await selectRows<{ v: number | null }>(
    `SELECT MAX(readingMilli) AS v FROM utility_readings WHERE societyId = :s AND meterId = :m AND status IN ('RECORDED','APPROVED')`,
    { s: societyId, m: meterId },
    t,
  );
  return r?.v == null ? null : Number(r.v);
}

// ------------------------------------------------------------------ 8.6.2 create / patch
type ScheduleFields = {
  title: string;
  assetId: number | null;
  locationNodeId: number | null;
  workType: 'PREVENTIVE' | 'INSPECTION';
  triggerType: TriggerType;
  frequency: string | null;
  intervalCount: number;
  weekday: number | null;
  dayOfMonth: number | null;
  startDate: string;
  endDate: string | null;
  leadDays: number;
  graceDays: number;
  meterId: number | null;
  meterIntervalMilli: number | null;
  earlyWarningMilli: number | null;
  lastServiceMeterMilli: number | null;
  checklistTemplateId: number | null;
  assigneeType: 'UNASSIGNED' | 'STAFF' | 'VENDOR';
  assigneeStaffId: number | null;
  assigneeVendorId: number | null;
  vendorContractId: number | null;
  priority: string;
  estimatedCostPaise: number | null;
  photoRequired: boolean;
  instructions: string | null;
};
/** Validates the merged fields (only the references in `changed` are re-checked on PATCH). Returns the derived columns. */
async function checkSchedule(
  ctx: Ctx,
  f: ScheduleFields,
  changed: (k: keyof ScheduleFields) => boolean,
  t: Transaction,
): Promise<
  Pick<ScheduleFields, 'assigneeStaffId' | 'assigneeVendorId' | 'vendorContractId' | 'earlyWarningMilli'>
> {
  const societyId = societyIdOf(ctx);
  if (!f.assetId && !f.locationNodeId)
    throw unprocessable(ERR.scheduleTargetRequired, 'Choose an asset or a location', 'assetId');
  if (changed('startDate') && f.startDate < addDaysYmd(todayOf(ctx), -365))
    throw bad('startDate', 'Cannot be more than a year ago');
  if (f.endDate && f.endDate < f.startDate) throw bad('endDate', 'Must be on or after the start date');
  if (f.assetId && changed('assetId')) {
    const a = await Asset.findOne({ where: { id: f.assetId, societyId }, transaction: t });
    if (!a) throw assetNotFound();
    if (!SCHEDULABLE.includes(a.status))
      throw unprocessable(ERR.assetNotActive, 'This asset is not in service', 'assetId');
  }
  if (f.locationNodeId && changed('locationNodeId')) await assertLocation(societyId, f.locationNodeId, t);
  // BR-21-53
  if (isCalendar(f.triggerType)) {
    if (!f.frequency) throw invalidRecurrence();
    if (!recurrenceValid(recurrenceOf(f) ?? {})) throw invalidRecurrence();
  } else if (f.frequency || f.weekday != null || f.dayOfMonth != null) throw invalidRecurrence();
  // BR-21-55
  let early = f.earlyWarningMilli;
  if (isMeter(f.triggerType)) {
    if (!f.meterId) throw bad('meterId', 'Choose the meter');
    if (!f.meterIntervalMilli) throw bad('meterIntervalMilli', 'Give the service interval');
    if (early != null && early > f.meterIntervalMilli)
      throw bad('earlyWarningMilli', 'Must not exceed the interval');
    if (early == null) early = Math.floor(f.meterIntervalMilli / 10);
    if (changed('meterId') || changed('assetId') || changed('triggerType')) {
      const m = await UtilityMeter.findOne({ where: { id: f.meterId, societyId }, transaction: t });
      if (!m) throw meterNotFound();
      if (
        m.status !== 'ACTIVE' ||
        !(PM_METER_TYPES as readonly string[]).includes(m.meterType) ||
        (f.assetId && m.assetId !== f.assetId)
      )
        throw unprocessable(ERR.meterTypeMismatch, 'This meter cannot drive this schedule', 'meterId');
    }
  } else if (f.meterId || f.meterIntervalMilli || f.earlyWarningMilli != null)
    throw bad('meterId', 'Only for meter-based schedules');
  if (f.checklistTemplateId && changed('checklistTemplateId'))
    await assertChecklistTemplate(societyId, f.checklistTemplateId);
  if (f.vendorContractId && f.assigneeType !== 'VENDOR') throw bad('vendorContractId', 'Only with a vendor');
  let who = {
    assigneeStaffId: f.assigneeType === 'STAFF' ? f.assigneeStaffId : null,
    assigneeVendorId: f.assigneeType === 'VENDOR' ? f.assigneeVendorId : null,
    vendorContractId: f.assigneeType === 'VENDOR' ? f.vendorContractId : null,
  };
  if (
    f.assigneeType !== 'UNASSIGNED' &&
    (changed('assigneeType') ||
      changed('assigneeStaffId') ||
      changed('assigneeVendorId') ||
      changed('vendorContractId'))
  ) {
    const r = await resolveAssignee(societyId, f, t, { contractMustBeActive: false });
    who = {
      assigneeStaffId: r.assigneeStaffId,
      assigneeVendorId: r.assigneeVendorId,
      vendorContractId: r.vendorContractId,
    };
  }
  return { ...who, earlyWarningMilli: isMeter(f.triggerType) ? early : null };
}
const RECURRENCE_KEYS = [
  'triggerType',
  'frequency',
  'intervalCount',
  'weekday',
  'dayOfMonth',
  'startDate',
  'endDate',
] as const;

export async function createSchedule(ctx: Ctx, input: v.ScheduleCreateInput): Promise<unknown> {
  const societyId = societyIdOf(ctx);
  const today = todayOf(ctx);
  const f: ScheduleFields = {
    title: input.title,
    assetId: input.assetId ?? null,
    locationNodeId: input.locationNodeId ?? null,
    workType: input.workType,
    triggerType: input.triggerType,
    frequency: input.frequency ?? null,
    intervalCount: input.intervalCount,
    weekday: input.weekday ?? null,
    dayOfMonth: input.dayOfMonth ?? null,
    startDate: input.startDate,
    endDate: input.endDate ?? null,
    leadDays: input.leadDays,
    graceDays: input.graceDays,
    meterId: input.meterId ?? null,
    meterIntervalMilli: input.meterIntervalMilli ?? null,
    earlyWarningMilli: input.earlyWarningMilli ?? null,
    lastServiceMeterMilli: input.lastServiceMeterMilli ?? null,
    checklistTemplateId: input.checklistTemplateId ?? null,
    assigneeType: input.assigneeType,
    assigneeStaffId: input.assigneeStaffId ?? null,
    assigneeVendorId: input.assigneeVendorId ?? null,
    vendorContractId: input.vendorContractId ?? null,
    priority: input.priority,
    estimatedCostPaise: input.estimatedCostPaise ?? null,
    photoRequired: input.photoRequired,
    instructions: input.instructions ?? null,
  };
  const s = await vendorsTx(async t => {
    const derived = await checkSchedule(ctx, f, () => true, t);
    const r = isCalendar(f.triggerType) ? recurrenceOf(f) : null;
    const row = await MaintenanceSchedule.create(
      {
        ...f,
        ...derived,
        societyId,
        nextDueDate: r ? nextDue(r, today) : null,
        createdBy: userIdOf(ctx),
        updatedBy: userIdOf(ctx),
      } as never,
      { transaction: t },
    );
    await auditVendors(ctx, t, {
      action: AUDIT.scheduleCreated,
      entityType: ENTITY.schedule,
      entityId: row.id,
      entityLabel: row.title,
      after: snapshot(row),
    });
    return row;
  });
  return {
    id: s.id,
    title: s.title,
    nextDueDate: ymdOf(s.nextDueDate),
    preview: previewOf(s, today),
    version: s.version,
  };
}

export async function patchSchedule(ctx: Ctx, id: number, input: v.SchedulePatchInput): Promise<unknown> {
  const societyId = societyIdOf(ctx);
  const today = todayOf(ctx);
  const s = await vendorsTx(async t => {
    const row = await lockRow(MaintenanceSchedule, societyId, id, t, scheduleNotFound, {
      version: input.version,
    });
    if (row.status === 'ARCHIVED') throw invalidState('An archived schedule cannot be edited');
    const before = snapshot(row);
    const raw = input as Record<string, unknown>;
    const cur = row.get({ plain: true }) as unknown as Record<string, unknown>;
    const f = {} as Record<string, unknown>;
    const keys: (keyof ScheduleFields)[] = [
      'title',
      'assetId',
      'locationNodeId',
      'workType',
      'triggerType',
      'frequency',
      'intervalCount',
      'weekday',
      'dayOfMonth',
      'startDate',
      'endDate',
      'leadDays',
      'graceDays',
      'meterId',
      'meterIntervalMilli',
      'earlyWarningMilli',
      'lastServiceMeterMilli',
      'checklistTemplateId',
      'assigneeType',
      'assigneeStaffId',
      'assigneeVendorId',
      'vendorContractId',
      'priority',
      'estimatedCostPaise',
      'photoRequired',
      'instructions',
    ];
    for (const k of keys) {
      const nv = raw[k] !== undefined ? raw[k] : cur[k];
      f[k] = k === 'startDate' || k === 'endDate' ? ymdOf(nv as string | null) : nv == null ? null : nv;
    }
    for (const k of [
      'meterIntervalMilli',
      'earlyWarningMilli',
      'lastServiceMeterMilli',
      'estimatedCostPaise',
    ])
      if (f[k] != null) f[k] = Number(f[k]);
    // a change of trigger to CALENDAR drops the meter fields not sent again
    if (raw.triggerType === 'CALENDAR' && raw.meterId === undefined) {
      f.meterId = null;
      f.meterIntervalMilli = null;
      f.earlyWarningMilli = null;
    }
    if (raw.triggerType === 'METER' && raw.frequency === undefined) {
      f.frequency = null;
      f.weekday = null;
      f.dayOfMonth = null;
    }
    const changed = (k: keyof ScheduleFields) => raw[k] !== undefined && raw[k] !== cur[k];
    const derived = await checkSchedule(ctx, f as unknown as ScheduleFields, changed, t);
    const norm = (k: string, x: unknown) =>
      k === 'startDate' || k === 'endDate' ? ymdOf(x as string | null) : (x ?? null);
    const recurrenceChanged = RECURRENCE_KEYS.some(k => norm(k, f[k]) !== norm(k, cur[k]));
    row.set({ ...f, ...derived } as never);
    if (recurrenceChanged) {
      const r = isCalendar(row.triggerType) ? recurrenceOf(row) : null;
      row.nextDueDate = r && row.status === 'ACTIVE' ? nextDue(r, today) : null;
    }
    row.version += 1;
    row.updatedBy = userIdOf(ctx);
    await row.save({ transaction: t });
    await auditVendors(ctx, t, {
      action: AUDIT.scheduleUpdated,
      entityType: ENTITY.schedule,
      entityId: row.id,
      entityLabel: row.title,
      before,
      after: snapshot(row),
    });
    return row;
  });
  return detailOf(ctx, s);
}

// ------------------------------------------------------------------ 8.6.3
export async function changeScheduleStatus(
  ctx: Ctx,
  id: number,
  input: v.ScheduleStatusInput,
): Promise<unknown> {
  const societyId = societyIdOf(ctx);
  const today = todayOf(ctx);
  const s = await vendorsTx(async t => {
    const peek = await MaintenanceSchedule.findOne({ where: { id, societyId }, transaction: t });
    if (!peek) throw scheduleNotFound();
    // lock order: asset → schedule
    const asset = peek.assetId
      ? await Asset.findOne({ where: { id: peek.assetId, societyId }, transaction: t, lock: t.LOCK.UPDATE })
      : null;
    const row = await lockRow(MaintenanceSchedule, societyId, id, t, scheduleNotFound, {
      version: input.version,
    });
    if (row.status === input.status) throw invalidState(`The schedule is already ${input.status}`);
    assertTransition('schedule', row.status, input.status);
    if (input.status === 'ARCHIVED') {
      await archiveSchedule(ctx, row, input.reason ?? 'Archived', t);
      return row;
    }
    const before = snapshot(row);
    if (input.status === 'ACTIVE') {
      if (row.assetId && (!asset || ASSET_ENDED.includes(asset.status)))
        throw unprocessable(ERR.assetNotActive, 'The asset is retired', 'status');
      // 6.7: recomputed from today; missed occurrences are skipped (one audit row with their count)
      const r = isCalendar(row.triggerType) ? recurrenceOf(row) : null;
      const next = r ? nextDue(r, today) : null;
      if (r && row.nextDueDate && ymdOf(row.nextDueDate)! < today) {
        const missed = occurrencesFrom(r, ymdOf(row.nextDueDate)!, 1000).filter(d => d < today);
        if (missed.length)
          await auditVendors(ctx, t, {
            action: AUDIT.occurrenceMissed,
            entityType: ENTITY.schedule,
            entityId: row.id,
            entityLabel: row.title,
            after: {
              occurrences: missed.length,
              from: missed[0],
              to: missed[missed.length - 1],
              cause: 'PAUSED',
            },
          });
      }
      row.nextDueDate = next;
      row.statusReason = null;
    } else row.statusReason = input.reason ?? null;
    row.status = input.status;
    row.version += 1;
    row.updatedBy = userIdOf(ctx);
    await row.save({ transaction: t });
    await auditVendors(ctx, t, {
      action: AUDIT.scheduleStatusChanged,
      entityType: ENTITY.schedule,
      entityId: row.id,
      entityLabel: row.title,
      before,
      after: snapshot(row),
      reason: input.reason ?? null,
    });
    return row;
  });
  return detailOf(ctx, s);
}

// ------------------------------------------------------------------ BR-21-54 calendar generation
async function missed(ctx: Ctx, s: MaintenanceSchedule, date: string, cause: string, t: Transaction) {
  await auditVendors(ctx, t, {
    action: AUDIT.occurrenceMissed,
    entityType: ENTITY.schedule,
    entityId: s.id,
    entityLabel: s.title,
    after: { occurrenceKey: occurrenceKey(date), dueDate: date, cause },
  });
}
/** Another work order of the schedule that is not VERIFIED or CANCELLED (CALENDAR_OR_METER: the trigger is consumed by it, BR-21-55). */
async function hasOpenWorkOrder(s: MaintenanceSchedule, t: Transaction): Promise<boolean> {
  return !!(await WorkOrder.findOne({
    where: { societyId: s.societyId, scheduleId: s.id, status: { [Op.notIn]: ['VERIFIED', 'CANCELLED'] } },
    attributes: ['id'],
    transaction: t,
  }));
}
/**
 * One schedule, one run of BR-21-54 (job-safe: locks asset → schedule, re-checks everything, unique `uq_wo_occurrence` backstop). Returns the id of
 * the work order created, or null.
 */
export async function generateCalendarOccurrence(
  ctx: Ctx,
  scheduleId: number,
  today: string,
): Promise<number | null> {
  const societyId = societyIdOf(ctx);
  let createdId: number | null = null;
  await vendorsTx(async t => {
    const peek = await MaintenanceSchedule.findOne({ where: { id: scheduleId, societyId }, transaction: t });
    if (!peek) return;
    const asset = peek.assetId
      ? await Asset.findOne({ where: { id: peek.assetId, societyId }, transaction: t, lock: t.LOCK.UPDATE })
      : null;
    const s = await MaintenanceSchedule.findOne({
      where: { id: scheduleId, societyId },
      transaction: t,
      lock: t.LOCK.UPDATE,
    });
    if (!s || s.status !== 'ACTIVE' || !isCalendar(s.triggerType) || !s.nextDueDate) return;
    const horizon = addDaysYmd(today, s.leadDays);
    const first = ymdOf(s.nextDueDate)!;
    if (first > horizon) return;
    const r = recurrenceOf(s);
    if (!r) return;
    if (s.assetId && (!asset || ASSET_ENDED.includes(asset.status))) {
      await missed(ctx, s, first, 'ASSET_NOT_ACTIVE', t);
      await archiveSchedule(ctx, s, 'Asset retired or removed', t);
      return;
    }
    const graceFrom = addDaysYmd(today, -s.graceDays);
    // occurrences from nextDueDate up to the horizon (chunks), then the following one
    const due: string[] = [];
    let following: string | null = null;
    for (let cursor = first; ;) {
      const chunk = occurrencesFrom(r, cursor, 200);
      if (!chunk.length) break;
      for (const d of chunk) {
        if (d <= horizon) due.push(d);
        else if (!following) following = d;
      }
      if (following || chunk.length < 200) break;
      cursor = addDaysYmd(chunk[chunk.length - 1]!, 1);
    }
    const live = due.filter(d => d >= graceFrom);
    const latest = live[live.length - 1] ?? null;
    for (const d of due)
      if (d !== latest) await missed(ctx, s, d, d < graceFrom ? 'GRACE_PASSED' : 'SUPERSEDED', t);
    if (latest) {
      if (s.triggerType === 'CALENDAR_OR_METER' && (await hasOpenWorkOrder(s, t)))
        await missed(ctx, s, latest, 'OPEN_WORK_ORDER', t);
      else {
        const wo = await createScheduledWorkOrder(
          ctx,
          s,
          asset,
          occurrenceKey(latest),
          endOfLocalDay(latest, ctx),
          t,
        );
        if (wo) {
          createdId = wo.id;
          notifyNewWorkOrder(ctx, wo, t);
        }
      }
    }
    s.nextDueDate = following;
    if (latest) s.lastGeneratedKey = occurrenceKey(latest);
    s.version += 1;
    await s.save({ transaction: t });
  });
  return createdId;
}
/** The work order of a schedule occurrence (`createdBy` NULL = generated). Duplicate occurrence → null (no-op, no number taken). */
async function createScheduledWorkOrder(
  ctx: Ctx,
  s: MaintenanceSchedule,
  asset: Asset | null,
  key: string,
  dueAt: Date,
  t: Transaction,
): Promise<WorkOrder | null> {
  const exists = await WorkOrder.findOne({
    where: { scheduleId: s.id, occurrenceKey: key },
    attributes: ['id'],
    transaction: t,
  });
  if (exists) return null;
  // a STAFF schedule whose staff row was purged, or an assignee no longer eligible, generates an UNASSIGNED work order
  let assignee: Awaited<ReturnType<typeof resolveAssignee>> | null;
  try {
    assignee = await resolveAssignee(
      s.societyId,
      {
        assigneeType: s.assigneeType,
        assigneeStaffId: s.assigneeStaffId,
        assigneeVendorId: s.assigneeVendorId,
        vendorContractId: s.vendorContractId,
      },
      t,
    );
  } catch {
    assignee = null;
  }
  return insertWorkOrder(
    ctx,
    {
      source: 'SCHEDULE',
      scheduleId: s.id,
      occurrenceKey: key,
      assetId: s.assetId ?? null,
      locationNodeId: s.locationNodeId ?? asset?.locationNodeId ?? null,
      title: s.title,
      description: s.instructions ?? null,
      workType: s.workType,
      priority: s.priority,
      dueAt,
      checklistTemplateId: s.checklistTemplateId ?? null,
      photoRequired: s.photoRequired,
      assignee,
      amcContractId: asset?.amcContractId ?? null,
      generated: true,
    },
    t,
  );
}

// ------------------------------------------------------------------ BR-21-55 meter evaluator (called by 21.5 after readings)
/**
 * Meter trigger evaluator: for every ACTIVE METER / CALENDAR_OR_METER schedule on the given meters, when a RECORDED or APPROVED reading reaches
 * `target − earlyWarning`, a work order `M:<target>` due today + `leadDays` is created (duplicates are no-ops; CALENDAR_OR_METER waits while
 * another work order of the schedule is open; a REPLACED / non-ACTIVE meter never triggers). Safe to call after commit or from a job. Returns
 * the ids of the work orders created.
 */
export async function evaluateMeterSchedules(
  societyId: number,
  meterIds: number[],
  opts: { requestId?: string } = {},
): Promise<{ created: number[] }> {
  const created: number[] = [];
  if (!meterIds.length) return { created };
  const ctx = await societyCtx(societyId, opts.requestId ?? 'vendors-pm-meter');
  const today = todayIn(now(), ctx.society?.timezone || undefined);
  const schedules = await MaintenanceSchedule.findAll({
    where: {
      societyId,
      status: 'ACTIVE',
      triggerType: { [Op.in]: ['METER', 'CALENDAR_OR_METER'] },
      meterId: { [Op.in]: meterIds },
    },
    attributes: ['id'],
  });
  for (const { id } of schedules) {
    const woId = await vendorsTx(async t => {
      const peek = await MaintenanceSchedule.findOne({ where: { id, societyId }, transaction: t });
      if (!peek) return null;
      const asset = peek.assetId
        ? await Asset.findOne({ where: { id: peek.assetId, societyId }, transaction: t, lock: t.LOCK.UPDATE })
        : null;
      const s = await MaintenanceSchedule.findOne({
        where: { id, societyId },
        transaction: t,
        lock: t.LOCK.UPDATE,
      });
      if (!s || s.status !== 'ACTIVE' || !isMeter(s.triggerType) || !s.meterId || !s.meterIntervalMilli)
        return null;
      if (s.assetId && (!asset || ASSET_ENDED.includes(asset.status))) return null;
      const m = await UtilityMeter.findOne({ where: { id: s.meterId, societyId }, transaction: t });
      if (!m || m.status !== 'ACTIVE') return null;
      const reading = await latestReadingMilli(societyId, m.id, t);
      const { target, warnAt } = targetOf(s, m);
      if (reading == null || reading < warnAt) return null;
      if (s.triggerType === 'CALENDAR_OR_METER' && (await hasOpenWorkOrder(s, t))) return null;
      const key = meterOccurrenceKey(target);
      const wo = await createScheduledWorkOrder(
        ctx,
        s,
        asset,
        key,
        endOfLocalDay(addDaysYmd(today, s.leadDays), ctx),
        t,
      );
      if (!wo) return null;
      notifyNewWorkOrder(ctx, wo, t);
      s.lastGeneratedKey = key;
      s.version += 1;
      await s.save({ transaction: t });
      return wo.id;
    });
    if (woId) created.push(woId);
  }
  return { created };
}

// ------------------------------------------------------------------ vendors:pm-generate for one society
/** Daily run for one society (the processor checks `jobMayRun`): due calendar occurrences, then a meter catch-up. */
export async function runPmGenerateForSociety(
  societyId: number,
  requestId = 'vendors-pm',
): Promise<number[]> {
  const ctx = await societyCtx(societyId, requestId);
  const today = todayIn(now(), ctx.society?.timezone || undefined);
  const due = await selectRows<{ id: number }>(
    `SELECT id FROM maintenance_schedules
      WHERE societyId = :s AND status = 'ACTIVE' AND triggerType IN ('CALENDAR','CALENDAR_OR_METER')
        AND nextDueDate IS NOT NULL AND nextDueDate <= DATE_ADD(:today, INTERVAL leadDays DAY)
      ORDER BY nextDueDate, id`,
    { s: societyId, today },
  );
  const out: number[] = [];
  for (const { id } of due) {
    const wo = await generateCalendarOccurrence(ctx, Number(id), today);
    if (wo) out.push(wo);
  }
  const meters = await selectRows<{ meterId: number }>(
    `SELECT DISTINCT meterId FROM maintenance_schedules
      WHERE societyId = :s AND status = 'ACTIVE' AND triggerType IN ('METER','CALENDAR_OR_METER') AND meterId IS NOT NULL`,
    { s: societyId },
  );
  if (meters.length)
    out.push(
      ...(
        await evaluateMeterSchedules(
          societyId,
          meters.map(m => Number(m.meterId)),
          { requestId },
        )
      ).created,
    );
  return out;
}
