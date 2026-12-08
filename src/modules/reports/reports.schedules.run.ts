import { Op, type Transaction } from 'sequelize';
import { ScheduledReport, Society, sequelize } from '../../models';
import { now } from '../../lib/clock';
import { logger } from '../../lib/logger';
import { enqueue, enqueueAfterCommit } from '../../lib/queue';
import { audit } from '../../utils/audit';
import { AppError } from '../../utils/errors';
import { systemCtx } from '../../types/context';
import { notify } from '../communication/communication.public';
import {
  AUDIT,
  ENT,
  ENTITY,
  ERR,
  JOBS,
  LIMITS,
  NOTIFY,
  REPORTS_QUEUE,
  type PauseReason,
  type RunStatus,
} from './reports.constants';
import { reportsSeams } from './reports.ports';
import { reportMeta, type ReportMeta } from './reports.registry';
import { isReadTimeout } from './reports.readers';
import {
  activePermissions,
  activeUsersOfRole,
  canExport,
  canView,
  memberCtx,
  planHas,
  reportPlanKeys,
} from './reports.exports.access';
import {
  periodLabel,
  produceExport,
  recordDeliveredExport,
  storeExportFile,
} from './reports.exports.service';
import { asOfLine } from './reports.writers';
import { adminEmailLink, exportEmailLink, exportLink, SCHEDULES_LINK } from './reports.links';
import { nextRunAt } from './reports.schedules.next';
import { slotOf } from './reports.schedules.service';

/**
 * Part 24.4 jobs `reports:schedule-dispatch` (every 5 minutes) and `reports:scheduled-run` (BR-24-30…34, 9.1). Runs are masked (BR-24-15)
 * and read with the creator's scope. The delivery link is `/reports/exports/<export job id>` (an `rx_…` id, readable by the recipients).
 */
const LIVE = new Set(['ACTIVE', 'TRIAL', 'PAST_DUE']);
const DOWN = new Set(['SUSPENDED', 'CLOSED']);
const PAUSE_TEXT: Record<PauseReason, string> = {
  MANUAL: 'Paused by a member',
  SOCIETY_SUSPENDED: 'The society account is suspended',
  PLAN_LOST: 'The plan no longer includes this report or scheduled e-mails',
  OWNER_LOST: 'The person who created it can no longer export this report',
  FAILURES: 'It failed 3 times in a row',
  NO_RECIPIENTS: 'No recipient can receive it',
};
/** Retry delays (BR-24-33: 5, 20 and 60 minutes); tests shorten them. */
export const scheduleTiming = {
  retryDelayMs: (retry: number): number => (LIMITS.scheduleRetryMinutes[retry - 1] ?? 60) * 60_000,
};

const tzOf = async (societyId: number): Promise<string> =>
  (await Society.findByPk(societyId, { attributes: ['timezone'] }))?.timezone || 'Asia/Kolkata';

/** ACTIVE → AUTO_PAUSED with the reason; audit (system) and the owner's `reports.schedule_paused`. */
export async function autoPause(r: ScheduledReport, reason: PauseReason, tx?: Transaction): Promise<void> {
  const work = async (t: Transaction) => {
    const [n] = await ScheduledReport.update(
      { status: 'AUTO_PAUSED', pauseReason: reason, nextRunAt: null, version: r.version + 1 },
      { where: { id: r.id!, version: r.version, status: 'ACTIVE' }, transaction: t },
    );
    if (!n) return false;
    await audit(
      systemCtx('job'),
      {
        action: AUDIT.scheduleAutoPaused,
        entityType: ENTITY.schedule,
        entityId: r.id!,
        entityLabel: r.name,
        societyId: r.societyId,
        before: { status: 'ACTIVE' },
        after: { status: 'AUTO_PAUSED', pauseReason: reason },
        reason,
      },
      t,
    );
    t.afterCommit(() =>
      notify(
        NOTIFY.schedulePaused,
        [{ userId: r.ownerUserId }],
        {
          scheduleName: r.name,
          pauseReason: PAUSE_TEXT[reason],
          link: SCHEDULES_LINK,
          emailLink: adminEmailLink(SCHEDULES_LINK),
        },
        { societyId: r.societyId },
      )
        .then(() => undefined)
        .catch(err => logger.error({ err }, 'schedule paused notice failed')),
    );
    return true;
  };
  if (tx) await work(tx);
  else await sequelize.transaction(work);
}

// ------------------------------------------------------------------ dispatch (every 5 minutes)
export async function dispatchSchedules(): Promise<{ paused: number; resumed: number; enqueued: number }> {
  let paused = 0;
  let resumed = 0;
  let enqueued = 0;
  // BR-24-34: suspension sweep, both ways
  const candidates = await ScheduledReport.findAll({
    where: {
      [Op.or]: [{ status: 'ACTIVE' }, { status: 'AUTO_PAUSED', pauseReason: 'SOCIETY_SUSPENDED' }],
    },
  });
  const ids = [...new Set(candidates.map(r => r.societyId))];
  const statusOf = new Map(
    (await Society.findAll({ where: { id: ids }, attributes: ['id', 'status', 'timezone'] })).map(s => [
      Number(s.id),
      s,
    ]),
  );
  for (const r of candidates) {
    const soc = statusOf.get(r.societyId);
    if (!soc) continue;
    if (r.status === 'ACTIVE' && DOWN.has(String(soc.status))) {
      await autoPause(r, 'SOCIETY_SUSPENDED');
      paused++;
    } else if (r.status === 'AUTO_PAUSED' && LIVE.has(String(soc.status))) {
      await sequelize.transaction(async t => {
        const [n] = await ScheduledReport.update(
          {
            status: 'ACTIVE',
            pauseReason: null,
            nextRunAt: nextRunAt(slotOf(r), soc.timezone || 'Asia/Kolkata'),
            version: r.version + 1,
          },
          { where: { id: r.id!, version: r.version, status: 'AUTO_PAUSED' }, transaction: t },
        );
        if (!n) return;
        resumed++;
        await audit(
          systemCtx('job'),
          {
            action: AUDIT.scheduleResumed,
            entityType: ENTITY.schedule,
            entityId: r.id!,
            entityLabel: r.name,
            societyId: r.societyId,
            before: { status: 'AUTO_PAUSED', pauseReason: 'SOCIETY_SUSPENDED' },
            after: { status: 'ACTIVE' },
            reason: 'SOCIETY_ACTIVE',
          },
          t,
        );
      });
    }
  }
  // due slots: advance nextRunAt (version guard) and enqueue once per slot (deterministic job id)
  const due = await ScheduledReport.findAll({
    where: { status: 'ACTIVE', nextRunAt: { [Op.lte]: now() } },
    order: [
      ['nextRunAt', 'ASC'],
      ['id', 'ASC'],
    ],
    limit: LIMITS.scheduleDispatchBatch,
  });
  for (const r of due) {
    const tz = statusOf.get(r.societyId)?.timezone || (await tzOf(r.societyId));
    const slot = Math.floor(new Date(r.nextRunAt!).getTime() / 1000);
    await sequelize.transaction(async t => {
      const [n] = await ScheduledReport.update(
        { nextRunAt: nextRunAt(slotOf(r), tz), version: r.version + 1 },
        { where: { id: r.id!, version: r.version, status: 'ACTIVE' }, transaction: t },
      );
      if (!n) return;
      enqueued++;
      enqueueAfterCommit(
        t,
        REPORTS_QUEUE,
        JOBS.scheduledRun,
        { societyId: r.societyId, scheduleId: r.id!, slot },
        { jobId: `sched:${r.id}:${slot}` },
      );
    });
  }
  return { paused, resumed, enqueued };
}

// ------------------------------------------------------------------ one run
/** BR-24-31: recipients resolved now; anyone inactive or without the report's rights is skipped. */
export async function resolveRecipients(
  r: ScheduledReport,
  meta: ReportMeta,
): Promise<{ userIds: number[]; skipped: number }> {
  const out = new Set<number>();
  let skipped = 0;
  const consider = async (userId: number) => {
    if (out.has(userId)) return;
    const perms = await activePermissions(r.societyId, userId);
    if (perms && canView(perms, meta)) out.add(userId);
    else skipped++;
  };
  for (const x of r.recipientsJson ?? []) {
    if (x.type === 'USER') await consider(x.userId);
    else for (const u of await activeUsersOfRole(r.societyId, x.roleKey)) await consider(u);
  }
  return { userIds: [...out], skipped };
}

async function recordRun(
  r: ScheduledReport,
  status: RunStatus,
  o: { skipped: number; error: string | null; fileId: number | null; expiresAt: Date | null },
): Promise<ScheduledReport> {
  return sequelize.transaction(async t => {
    const cur = (await ScheduledReport.findByPk(r.id!, { transaction: t, lock: t.LOCK.UPDATE }))!;
    const failures =
      status === 'FAILED' ? Math.min(LIMITS.scheduleFailuresToPause, cur.consecutiveFailures + 1) : 0;
    await cur.update(
      {
        lastRunAt: now(),
        lastRunStatus: status,
        lastRunSkipped: o.skipped,
        lastError: o.error,
        consecutiveFailures: failures,
        ...(o.fileId ? { lastExportFileId: o.fileId, lastExportExpiresAt: o.expiresAt } : {}),
        version: cur.version + 1,
      },
      { transaction: t },
    );
    await audit(
      systemCtx('job'),
      {
        action: AUDIT.scheduleRun,
        entityType: ENTITY.schedule,
        entityId: cur.id!,
        entityLabel: cur.name,
        societyId: cur.societyId,
        after: { status, skipped: o.skipped, fileId: o.fileId, errorCode: o.error },
      },
      t,
    );
    if (status === 'FAILED') {
      t.afterCommit(() =>
        notify(
          NOTIFY.scheduleFailed,
          [{ userId: cur.ownerUserId }],
          {
            scheduleName: cur.name,
            errorCode: o.error ?? 'INTERNAL_ERROR',
            consecutiveFailures: failures,
            link: SCHEDULES_LINK,
            emailLink: adminEmailLink(SCHEDULES_LINK),
          },
          { societyId: cur.societyId },
        )
          .then(() => undefined)
          .catch(err => logger.error({ err }, 'schedule failed notice failed')),
      );
      if (failures >= LIMITS.scheduleFailuresToPause && cur.status === 'ACTIVE')
        await autoPause(cur, 'FAILURES', t);
    }
    return cur;
  });
}

/**
 * The `reports:scheduled-run` job body (BR-24-30…33). `data`: `{ scheduleId, slot? (epoch seconds), manual?, attempt? }`. A failure is
 * retried by re-enqueueing the run after 5, 20 and 60 minutes; after the last retry it counts as one failed run.
 */
export async function runSchedule(societyId: number, data: Record<string, unknown>): Promise<void> {
  const r = await ScheduledReport.findOne({ where: { id: Number(data.scheduleId), societyId } });
  if (!r) return;
  const manual = data.manual === true;
  const slot = Number(data.slot ?? 0);
  if (manual ? r.status === 'AUTO_PAUSED' : r.status !== 'ACTIVE') return;
  if (!manual && slot && r.lastRunAt && new Date(r.lastRunAt).getTime() >= slot * 1000) return; // already ran for this slot

  // BR-24-30 checks; a failing check pauses an ACTIVE schedule and nothing is sent
  const pauseIf = async (reason: PauseReason) => {
    if (r.status === 'ACTIVE') await autoPause(r, reason);
  };
  const society = await Society.findByPk(societyId, { attributes: ['status', 'timezone'] });
  if (!society || !LIVE.has(String(society.status))) return pauseIf('SOCIETY_SUSPENDED');
  const meta = reportMeta(r.reportKey);
  if (!meta || !(await planHas(societyId, [ENT.scheduledEmails, ...reportPlanKeys(meta)])))
    return pauseIf('PLAN_LOST');
  const ownerPerms = await activePermissions(societyId, r.ownerUserId);
  if (!ownerPerms || !canExport(ownerPerms, meta)) return pauseIf('OWNER_LOST');

  const { userIds, skipped } = await resolveRecipients(r, meta);
  if (!userIds.length) {
    await recordRun(r, 'FAILED', { skipped, error: ERR.noRecipients, fileId: null, expiresAt: null });
    return;
  }
  try {
    const ctx = (await memberCtx(societyId, r.ownerUserId, String(data.requestId ?? 'job')))!;
    const v = await reportsSeams().validateParams(
      ctx,
      meta.key,
      { params: r.paramsJson, columns: r.columnsJson ?? null, sortBy: r.sortBy ?? null, sortDir: r.sortDir },
      'schedule',
    );
    const produced = await produceExport(ctx, meta, v, r.format, 'masked');
    const file = await storeExportFile(societyId, r.ownerUserId, meta.key, r.format, produced.content);
    const job = await recordDeliveredExport({
      societyId,
      ownerUserId: r.ownerUserId,
      scheduleId: r.id!,
      reportKey: meta.key,
      format: r.format,
      v,
      produced,
      file,
      recipientUserIds: userIds,
    });
    const status: RunStatus = skipped ? 'PARTIAL' : 'SUCCESS';
    await recordRun(r, status, {
      skipped,
      error: null,
      fileId: file.fileId,
      expiresAt: new Date(job.expiresAt!),
    });
    await notify(
      NOTIFY.scheduledDelivery,
      userIds.map(userId => ({ userId })),
      {
        scheduleName: r.name,
        reportName: meta.name,
        format: r.format,
        periodLabel: periodLabel(v).slice(0, 40),
        link: exportLink(job.jobId),
        emailLink: exportEmailLink(job.jobId),
        expiresAt: job.expiresAt,
        asOfText: asOfLine(job.finishedAt!, society.timezone || 'Asia/Kolkata').slice(0, 60),
      },
      { societyId },
    ).catch(err => logger.error({ err }, 'scheduled delivery notice failed'));
  } catch (err) {
    const code = isReadTimeout(err) ? ERR.timeout : err instanceof AppError ? err.code : 'INTERNAL_ERROR';
    const attempt = Number(data.attempt ?? 1);
    if (attempt <= LIMITS.scheduleRetryMinutes.length) {
      logger.warn({ err, scheduleId: r.id, attempt }, 'scheduled run failed; retrying');
      const base = manual ? `sched-now:${r.id}:${String(data.requestId ?? '')}` : `sched:${r.id}:${slot}`;
      await enqueue(
        REPORTS_QUEUE,
        JOBS.scheduledRun,
        { ...data, societyId, attempt: attempt + 1 },
        { jobId: `${base}:r${attempt}`, delayMs: scheduleTiming.retryDelayMs(attempt) },
      );
      return;
    }
    logger.error({ err, scheduleId: r.id }, 'scheduled run failed after the last retry');
    await recordRun(r, 'FAILED', { skipped, error: code, fileId: null, expiresAt: null });
  }
}
