import { UniqueConstraintError, type Transaction } from 'sequelize';
import { ScheduledReport, sequelize } from '../../models';
import { enqueue } from '../../lib/queue';
import { audit } from '../../utils/audit';
import { ConflictError, NotFoundError, UnprocessableError, ValidationError } from '../../utils/errors';
import type { Ctx } from '../../types/context';
import { entitlements } from '../subscriptions/subscriptions.public';
import {
  AUDIT,
  ENT,
  ENTITY,
  ERR,
  JOBS,
  LIMIT_SCHEDULES,
  LIMITS,
  REPORTS_QUEUE,
  type ExportFormat,
  type Frequency,
  type ScheduleRecipient,
  type SortDir,
} from './reports.constants';
import { reportsSeams } from './reports.ports';
import { reportMeta, type ReportMeta } from './reports.registry';
import { pagination } from './reports.paging';
import type { ListResult, ScheduleDto } from './reports.types';
import {
  activePermissions,
  assertPlan,
  assertReportRights,
  canExport,
  canView,
  metaOrThrow,
  membershipStatus,
  namesOf,
  reportPlanKeys,
  roleExists,
  societyIdOf,
  userIdOf,
} from './reports.exports.access';
import { visibleSaved } from './reports.saved.service';
import { nextRunAt, nextRuns, type Slot } from './reports.schedules.next';

/**
 * Part 24.4 (README section 7): scheduled reports (5.7, 6.3, 8.8, BR-24-28…34). Create consumes `limit.scheduled_reports` in its
 * transaction; delete releases it. Runs happen in `reports.schedules.run.ts`.
 */
type Body = Record<string, unknown>;
const notFound = () => new NotFoundError(ERR.notFound, 'Schedule not found');
const invalid = (message: string, field = 'schedule') =>
  new UnprocessableError(ERR.scheduleInvalid, message, [{ field, message }]);
const recipientsInvalid = (message: string) =>
  new UnprocessableError(ERR.recipientsInvalid, message, [{ field: 'recipients', message }]);
const tzOf = (ctx: Ctx) => ctx.society?.timezone || 'Asia/Kolkata';
const iso = (d: Date | null | undefined): string | null => (d ? new Date(d).toISOString() : null);

export const slotOf = (
  r: Pick<ScheduledReport, 'frequency' | 'dayOfWeek' | 'dayOfMonth' | 'timeOfDay'>,
): Slot => ({
  frequency: r.frequency,
  dayOfWeek: r.dayOfWeek ?? null,
  dayOfMonth: r.dayOfMonth ?? null,
  timeOfDay: r.timeOfDay,
});

// ------------------------------------------------------------------ DTO
export async function toDtos(
  ctx: Ctx | null,
  rows: ScheduledReport[],
  timezone = 'Asia/Kolkata',
): Promise<ScheduleDto[]> {
  const userIds = rows.flatMap(r => [
    r.ownerUserId,
    ...(r.recipientsJson ?? []).flatMap(x => (x.type === 'USER' ? [x.userId] : [])),
  ]);
  const names = await namesOf(userIds);
  return rows.map(r => ({
    id: r.id!,
    name: r.name,
    reportKey: r.reportKey,
    reportName: reportMeta(r.reportKey)?.name ?? r.reportKey,
    savedReportId: r.savedReportId ?? null,
    params: r.paramsJson,
    columns: r.columnsJson ?? null,
    sortBy: r.sortBy ?? null,
    sortDir: r.sortDir,
    format: r.format,
    frequency: r.frequency,
    dayOfWeek: r.dayOfWeek ?? null,
    dayOfMonth: r.dayOfMonth ?? null,
    timeOfDay: r.timeOfDay,
    recipients: (r.recipientsJson ?? []).map(x =>
      x.type === 'USER' ? { type: 'USER' as const, userId: x.userId, name: names.get(x.userId) ?? null } : x,
    ),
    status: r.status,
    pauseReason: r.pauseReason ?? null,
    nextRunAt: iso(r.nextRunAt),
    nextRuns: nextRuns(slotOf(r), timezone).map(d => d.toISOString()),
    lastRunAt: iso(r.lastRunAt),
    lastRunStatus: r.lastRunStatus ?? null,
    lastRunSkipped: r.lastRunSkipped ?? 0,
    lastError: r.lastError ?? null,
    consecutiveFailures: r.consecutiveFailures ?? 0,
    lastExportFileId: r.lastExportFileId ?? null,
    lastExportExpiresAt: iso(r.lastExportExpiresAt),
    ownerUserId: r.ownerUserId,
    ownerName: names.get(r.ownerUserId) ?? null,
    isMine: ctx?.user ? r.ownerUserId === ctx.user.id : false,
    version: r.version,
    createdAt: iso(r.createdAt)!,
    updatedAt: iso(r.updatedAt)!,
  }));
}
const toDto = async (ctx: Ctx, r: ScheduledReport) => (await toDtos(ctx, [r], tzOf(ctx)))[0]!;

// ------------------------------------------------------------------ validation (8.8)
interface Setup {
  reportKey: string;
  params: Record<string, unknown>;
  columns: string[] | null;
  sortBy: string | null;
  sortDir: SortDir;
  format: ExportFormat;
  frequency: Frequency;
  dayOfWeek: number | null;
  dayOfMonth: number | null;
  timeOfDay: string;
  recipients: ScheduleRecipient[];
}

/** Report, format, timing and preset rules (BR-24-28, 29); returns the validated params. */
async function checkSetup(ctx: Ctx, meta: ReportMeta, s: Setup, columnsChanged: boolean): Promise<Setup> {
  const societyId = societyIdOf(ctx);
  const pack = meta.key === 'advanced.committee_pack';
  if (!meta.runnable && !pack) throw invalid('This report cannot be scheduled');
  if (!meta.exportFormats.includes(s.format))
    throw new UnprocessableError(ERR.formatNotSupported, `This report cannot be exported as ${s.format}`);
  assertReportRights(ctx, meta);
  await assertPlan(societyId, reportPlanKeys(meta));
  if (s.columns && columnsChanged) await assertPlan(societyId, [ENT.customReportBuilder]);
  if (pack && s.frequency !== 'MONTHLY')
    throw invalid('The committee pack can only be scheduled monthly', 'frequency');
  if ((s.frequency === 'WEEKLY') !== (s.dayOfWeek !== null))
    throw invalid('dayOfWeek is required for WEEKLY schedules and only for them', 'dayOfWeek');
  if ((s.frequency === 'MONTHLY') !== (s.dayOfMonth !== null))
    throw invalid('dayOfMonth is required for MONTHLY schedules and only for them', 'dayOfMonth');
  if (Number(s.timeOfDay.slice(3, 5)) % 5 !== 0)
    throw invalid('Minutes must be a multiple of 5', 'timeOfDay');
  if (s.params.preset === 'CUSTOM' || 'from' in s.params || 'to' in s.params)
    throw invalid('A schedule needs a date preset, not custom dates', 'params');
  if (s.params.asOf !== undefined && s.params.asOf !== 'TODAY')
    throw invalid('asOf must be TODAY or absent', 'params.asOf');
  const v = await reportsSeams().validateParams(
    ctx,
    meta.key,
    { params: s.params, columns: s.columns, sortBy: s.sortBy, sortDir: s.sortDir },
    'schedule',
  );
  await checkRecipients(ctx, meta, s.recipients);
  return {
    ...s,
    params: v.params,
    columns: v.columns ?? s.columns,
    sortBy: v.sortBy,
    sortDir: v.sortDir ?? s.sortDir,
  };
}

/** BR-24-31 at save time: 1–20 distinct recipients; roles exist; users are active members who may run the report. */
async function checkRecipients(ctx: Ctx, meta: ReportMeta, list: ScheduleRecipient[]): Promise<void> {
  const societyId = societyIdOf(ctx);
  if (!list.length || list.length > LIMITS.recipientsMax)
    throw recipientsInvalid('Choose 1 to 20 recipients');
  const keys = list.map(r => (r.type === 'ROLE' ? `R:${r.roleKey}` : `U:${r.userId}`));
  if (new Set(keys).size !== keys.length) throw recipientsInvalid('A recipient is listed twice');
  for (const r of list) {
    if (r.type === 'ROLE') {
      if (!(await roleExists(societyId, r.roleKey)))
        throw recipientsInvalid(`Role ${r.roleKey} does not exist`);
      continue;
    }
    const status = await membershipStatus(societyId, r.userId);
    if (status === null) throw new NotFoundError(ERR.notFound, 'Recipient not found');
    const perms = status === 'ACTIVE' ? await activePermissions(societyId, r.userId) : null;
    if (!perms) throw recipientsInvalid('A recipient is not an active member');
    if (!canView(perms, meta)) throw recipientsInvalid('A recipient may not open this report');
  }
}

async function assertNameFree(
  societyId: number,
  name: string,
  exceptId: number | null,
  t: Transaction,
): Promise<void> {
  const hit = await ScheduledReport.findOne({
    where: { societyId, name },
    attributes: ['id'],
    transaction: t,
  });
  if (hit && hit.id !== exceptId) throw duplicate();
}
const duplicate = () => new ConflictError(ERR.duplicate, 'A schedule with this name already exists');
const record = (r: ScheduledReport) => ({
  name: r.name,
  reportKey: r.reportKey,
  savedReportId: r.savedReportId,
  params: r.paramsJson,
  columns: r.columnsJson,
  sortBy: r.sortBy,
  sortDir: r.sortDir,
  format: r.format,
  frequency: r.frequency,
  dayOfWeek: r.dayOfWeek,
  dayOfMonth: r.dayOfMonth,
  timeOfDay: r.timeOfDay,
  recipients: r.recipientsJson,
  status: r.status,
  pauseReason: r.pauseReason,
  nextRunAt: r.nextRunAt,
  ownerUserId: r.ownerUserId,
  version: r.version,
});

async function load(ctx: Ctx, id: number, t?: Transaction): Promise<ScheduledReport> {
  const r = await ScheduledReport.findOne({
    where: { id, societyId: societyIdOf(ctx) },
    transaction: t,
    lock: t ? t.LOCK.UPDATE : undefined,
  });
  if (!r) throw notFound();
  return r;
}
/** Edge case 7: a schedule whose owner left is taken over by the member who edits or resumes it. */
async function ownerAfterAction(ctx: Ctx, r: ScheduledReport, meta: ReportMeta): Promise<number> {
  const perms = await activePermissions(r.societyId, r.ownerUserId);
  return perms && canExport(perms, meta) ? r.ownerUserId : userIdOf(ctx);
}

// ------------------------------------------------------------------ routes 17–24
export async function listSchedules(ctx: Ctx, q: Body): Promise<ListResult<ScheduleDto>> {
  const page = Number(q.page ?? 1);
  const limit = Number(q.limit ?? LIMITS.pageDefault);
  const where: Record<string, unknown> = { societyId: societyIdOf(ctx) };
  if (q.status) where.status = q.status;
  if (q.reportKey) where.reportKey = q.reportKey;
  const { rows, count } = await ScheduledReport.findAndCountAll({
    where,
    order: [
      ['createdAt', 'DESC'],
      ['id', 'DESC'],
    ],
    offset: (page - 1) * limit,
    limit,
  });
  return { data: await toDtos(ctx, rows, tzOf(ctx)), pagination: pagination(page, limit, count) };
}

export async function createSchedule(ctx: Ctx, body: Body): Promise<ScheduleDto> {
  const societyId = societyIdOf(ctx);
  const meta = metaOrThrow(String(body.reportKey));
  let base = {
    params: body.params as Record<string, unknown>,
    columns: (body.columns as string[] | undefined) ?? null,
    sortBy: (body.sortBy as string | undefined) ?? null,
    sortDir: (body.sortDir as SortDir | undefined) ?? 'DESC',
  };
  let savedReportId: number | null = null;
  if (body.savedReportId) {
    const saved = await visibleSaved(ctx, Number(body.savedReportId));
    if (saved.reportKey !== meta.key)
      throw new ValidationError([
        { field: 'savedReportId', message: 'The saved report is for another report' },
      ]);
    savedReportId = saved.id!;
    base = {
      params: { ...saved.paramsJson, ...base.params },
      columns: base.columns ?? saved.columnsJson ?? null,
      sortBy: base.sortBy ?? saved.sortBy ?? null,
      sortDir: (body.sortDir as SortDir | undefined) ?? saved.sortDir,
    };
  }
  const s = await checkSetup(
    ctx,
    meta,
    {
      reportKey: meta.key,
      ...base,
      format: body.format as ExportFormat,
      frequency: body.frequency as Frequency,
      dayOfWeek: (body.dayOfWeek as number | undefined) ?? null,
      dayOfMonth: (body.dayOfMonth as number | undefined) ?? null,
      timeOfDay: String(body.timeOfDay),
      recipients: body.recipients as ScheduleRecipient[],
    },
    Boolean(body.columns),
  );
  try {
    const row = await sequelize.transaction(async t => {
      await assertNameFree(societyId, String(body.name), null, t);
      await entitlements.consumeLimit(ctx, LIMIT_SCHEDULES as never, 1, { transaction: t, societyId });
      const r = await ScheduledReport.create(
        {
          societyId,
          ownerUserId: userIdOf(ctx),
          name: String(body.name),
          savedReportId,
          reportKey: meta.key,
          paramsJson: s.params,
          columnsJson: s.columns,
          sortBy: s.sortBy,
          sortDir: s.sortDir,
          format: s.format,
          frequency: s.frequency,
          dayOfWeek: s.dayOfWeek,
          dayOfMonth: s.dayOfMonth,
          timeOfDay: s.timeOfDay,
          recipientsJson: s.recipients,
          status: 'ACTIVE',
          pauseReason: null,
          nextRunAt: nextRunAt(s, tzOf(ctx)),
          createdBy: userIdOf(ctx),
          updatedBy: userIdOf(ctx),
        },
        { transaction: t },
      );
      await audit(
        ctx,
        {
          action: AUDIT.scheduleCreated,
          entityType: ENTITY.schedule,
          entityId: r.id!,
          entityLabel: r.name,
          societyId,
          after: record(r),
        },
        t,
      );
      return r;
    });
    return toDto(ctx, row);
  } catch (err) {
    if (err instanceof UniqueConstraintError) throw duplicate();
    throw err;
  }
}

export async function getSchedule(ctx: Ctx, id: number): Promise<ScheduleDto> {
  return toDto(ctx, await load(ctx, id));
}

export async function updateSchedule(ctx: Ctx, id: number, body: Body): Promise<ScheduleDto> {
  const societyId = societyIdOf(ctx);
  const current = await load(ctx, id);
  if (current.version !== body.version)
    throw new ConflictError(ERR.staleVersion, 'Someone changed this schedule. Reload it.');
  const meta = metaOrThrow(current.reportKey);
  const frequency = (body.frequency as Frequency | undefined) ?? current.frequency;
  const pick = <T>(key: string, cur: T): T => (body[key] !== undefined ? (body[key] as T) : cur);
  const s = await checkSetup(
    ctx,
    meta,
    {
      reportKey: meta.key,
      params: pick('params', current.paramsJson),
      columns: pick('columns', current.columnsJson ?? null),
      sortBy: pick('sortBy', current.sortBy ?? null),
      sortDir: pick('sortDir', current.sortDir),
      format: pick('format', current.format),
      frequency,
      // a frequency change drops the day that no longer applies unless the body sets it
      dayOfWeek:
        body.dayOfWeek !== undefined
          ? (body.dayOfWeek as number | null)
          : frequency === 'WEEKLY'
            ? (current.dayOfWeek ?? null)
            : null,
      dayOfMonth:
        body.dayOfMonth !== undefined
          ? (body.dayOfMonth as number | null)
          : frequency === 'MONTHLY'
            ? (current.dayOfMonth ?? null)
            : null,
      timeOfDay: pick('timeOfDay', current.timeOfDay),
      recipients: pick('recipients', current.recipientsJson),
    },
    Boolean(body.columns),
  );
  const ownerUserId = await ownerAfterAction(ctx, current, meta);
  try {
    const row = await sequelize.transaction(async t => {
      const r = await load(ctx, id, t);
      if (r.version !== body.version)
        throw new ConflictError(ERR.staleVersion, 'Someone changed this schedule. Reload it.');
      if (body.name !== undefined && body.name !== r.name)
        await assertNameFree(societyId, String(body.name), r.id!, t);
      const before = record(r);
      await r.update(
        {
          name: (body.name as string | undefined) ?? r.name,
          paramsJson: s.params,
          columnsJson: s.columns,
          sortBy: s.sortBy,
          sortDir: s.sortDir,
          format: s.format,
          frequency: s.frequency,
          dayOfWeek: s.dayOfWeek,
          dayOfMonth: s.dayOfMonth,
          timeOfDay: s.timeOfDay,
          recipientsJson: s.recipients,
          nextRunAt: r.status === 'ACTIVE' ? nextRunAt(s, tzOf(ctx)) : null,
          ownerUserId,
          version: r.version + 1,
          updatedBy: userIdOf(ctx),
        },
        { transaction: t },
      );
      await audit(
        ctx,
        {
          action: AUDIT.scheduleUpdated,
          entityType: ENTITY.schedule,
          entityId: r.id!,
          entityLabel: r.name,
          societyId,
          before,
          after: record(r),
        },
        t,
      );
      return r;
    });
    return toDto(ctx, row);
  } catch (err) {
    if (err instanceof UniqueConstraintError) throw duplicate();
    throw err;
  }
}

export async function pauseSchedule(ctx: Ctx, id: number): Promise<ScheduleDto> {
  const row = await sequelize.transaction(async t => {
    const r = await load(ctx, id, t);
    if (r.status !== 'ACTIVE')
      throw new ConflictError(ERR.invalidState, 'Only an active schedule can be paused');
    const before = { status: r.status, nextRunAt: r.nextRunAt };
    await r.update(
      {
        status: 'PAUSED',
        pauseReason: 'MANUAL',
        nextRunAt: null,
        version: r.version + 1,
        updatedBy: userIdOf(ctx),
      },
      { transaction: t },
    );
    await audit(
      ctx,
      {
        action: AUDIT.schedulePaused,
        entityType: ENTITY.schedule,
        entityId: r.id!,
        entityLabel: r.name,
        societyId: r.societyId,
        before,
        after: { status: 'PAUSED', pauseReason: 'MANUAL' },
      },
      t,
    );
    return r;
  });
  return toDto(ctx, row);
}

export async function resumeSchedule(ctx: Ctx, id: number): Promise<ScheduleDto> {
  const current = await load(ctx, id);
  if (current.status === 'ACTIVE')
    throw new ConflictError(ERR.invalidState, 'This schedule is already active');
  const meta = metaOrThrow(current.reportKey);
  await assertPlan(current.societyId, reportPlanKeys(meta));
  const ownerUserId = await ownerAfterAction(ctx, current, meta);
  if (ownerUserId === userIdOf(ctx)) assertReportRights(ctx, meta);
  const row = await sequelize.transaction(async t => {
    const r = await load(ctx, id, t);
    if (r.status === 'ACTIVE') throw new ConflictError(ERR.invalidState, 'This schedule is already active');
    const before = { status: r.status, pauseReason: r.pauseReason, ownerUserId: r.ownerUserId };
    await r.update(
      {
        status: 'ACTIVE',
        pauseReason: null,
        consecutiveFailures: 0,
        nextRunAt: nextRunAt(slotOf(r), tzOf(ctx)),
        ownerUserId,
        version: r.version + 1,
        updatedBy: userIdOf(ctx),
      },
      { transaction: t },
    );
    await audit(
      ctx,
      {
        action: AUDIT.scheduleResumed,
        entityType: ENTITY.schedule,
        entityId: r.id!,
        entityLabel: r.name,
        societyId: r.societyId,
        before,
        after: { status: 'ACTIVE', ownerUserId, nextRunAt: r.nextRunAt },
      },
      t,
    );
    return r;
  });
  return toDto(ctx, row);
}

/** 8.8 run-now: once per idempotency key (`sched-now:<id>:<key>`), ACTIVE or PAUSED only; `nextRunAt` unchanged. */
export async function runNow(ctx: Ctx, id: number, idempotencyKey: string): Promise<ScheduleDto> {
  const r = await load(ctx, id);
  if (r.status === 'AUTO_PAUSED')
    throw new ConflictError(ERR.invalidState, 'Resume this schedule before running it');
  await enqueue(
    REPORTS_QUEUE,
    JOBS.scheduledRun,
    { societyId: r.societyId, scheduleId: r.id!, manual: true, requestId: ctx.requestId },
    { jobId: `sched-now:${r.id}:${idempotencyKey}` },
  );
  return toDto(ctx, r);
}

export async function deleteSchedule(ctx: Ctx, id: number): Promise<void> {
  await sequelize.transaction(async t => {
    const r = await load(ctx, id, t);
    await audit(
      ctx,
      {
        action: AUDIT.scheduleDeleted,
        entityType: ENTITY.schedule,
        entityId: r.id!,
        entityLabel: r.name,
        societyId: r.societyId,
        before: record(r),
      },
      t,
    );
    await r.destroy({ transaction: t });
    await entitlements.releaseLimit(ctx, LIMIT_SCHEDULES as never, 1, {
      transaction: t,
      societyId: r.societyId,
    });
  });
}
/** Usage provider of `limit.scheduled_reports` (9.4): every schedule row of the society counts (delete releases). */
export { countSchedules } from './reports.usage';
