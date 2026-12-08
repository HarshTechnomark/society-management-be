import { Op } from 'sequelize';
import {
  registerProcessor,
  registerQueue,
  registerRepeatable,
  type JobData,
  type Schedule,
} from '../../lib/queue';
import { logger } from '../../lib/logger';
import { registerExportJobs } from './reports.exports.jobs';
import { Society } from '../../models';
import { isJobAllowed } from '../societies/societies.public';
import { entitlements } from '../subscriptions/subscriptions.public';
import { registerDashboardJobs } from './reports.snapshots.jobs';
import { registerCheckJobs } from './reports.checks.jobs';
import {
  ENT,
  JOBS,
  LOCAL_TIMES,
  QUEUE_CONCURRENCY,
  REPORTS_QUEUE,
  type ReportsJob,
} from './reports.constants';

/**
 * Queue `reports` (9.1, concurrency 4). The foundation registers the queue, one processor per job and the schedules (README D7); each job
 * calls a SLOT its part fills with `setJobSlot(JOBS.x, fn)` from its own `*.jobs.ts` file (one import line per part in
 * `registerReportsJobs`). Society jobs walk the societies (state gate `normal`, then the plan gate of `JOB_FEATURE` in read mode) and call
 * `slot(societyId, data)`; one society's error is logged and the walk goes on. Global jobs (`schedule-dispatch`, `kpi-snapshot-platform`,
 * `kpi-retention`, `export-cleanup`) and on-demand jobs (`export`, `scheduled-run`) call `slot(0, data)` once (on-demand: `data.societyId`).
 * Empty slots do nothing. Tests call `runReportsJob(JOBS.x, data)` with `setNow`.
 */
export type JobSlot = (societyId: number, data: JobData) => Promise<void>;
const slots = new Map<ReportsJob, JobSlot>();
export function setJobSlot(job: ReportsJob, fn: JobSlot): void {
  slots.set(job, fn);
}
export const jobSlotOf = (job: ReportsJob): JobSlot | undefined => slots.get(job);

export const JOB_SCHEDULE: Partial<Record<ReportsJob, Schedule>> = {
  [JOBS.scheduleDispatch]: { everyMs: 5 * 60_000 },
  [JOBS.kpiSnapshot]: { dailyAtIst: LOCAL_TIMES.kpiSnapshot },
  [JOBS.riskScore]: { dailyAtIst: LOCAL_TIMES.riskScore },
  [JOBS.reconcile]: { dailyAtIst: LOCAL_TIMES.reconcile },
  [JOBS.kpiSnapshotPlatform]: { dailyAtIst: '00:30' },
  [JOBS.kpiRetention]: { dailyAtIst: '03:00' }, // the slot works on Sundays only (D7)
  [JOBS.exportCleanup]: { hourlyAtMinute: 15 },
};
/** Jobs that walk the societies. */
export const SOCIETY_JOBS: readonly ReportsJob[] = [JOBS.kpiSnapshot, JOBS.riskScore, JOBS.reconcile];
/** Jobs run once with `data.societyId`. */
export const ON_DEMAND_JOBS: readonly ReportsJob[] = [JOBS.export, JOBS.scheduledRun];
/** Plan gate of a society job (read mode); none = every plan. */
export const JOB_FEATURE: Partial<Record<ReportsJob, string>> = {
  [JOBS.kpiSnapshot]: ENT.readModel,
  [JOBS.riskScore]: ENT.defaultRiskScore,
};
/** BR-24-39: snapshots only for ACTIVE, TRIAL, PAST_DUE. Exports run while SUSPENDED (data export), never CLOSED. */
const SNAPSHOT_STATUSES = new Set(['ACTIVE', 'TRIAL', 'PAST_DUE']);

export async function jobMayRun(societyId: number, job: ReportsJob): Promise<boolean> {
  const s = await Society.findByPk(societyId, { attributes: ['status'] });
  if (!s) return false;
  if (job === JOBS.export) return s.status !== 'CLOSED' && isJobAllowed(s.status as never, 'export');
  if (SOCIETY_JOBS.includes(job) && !SNAPSHOT_STATUSES.has(String(s.status))) return false;
  if (!isJobAllowed(s.status as never, 'normal')) return job === JOBS.scheduledRun; // the run itself pauses the schedule (BR-24-30)
  const feature = JOB_FEATURE[job];
  return feature ? entitlements.isFeatureOn(societyId, feature as never) : true;
}

/** One run of a job (the processor body; tests call it directly). Returns the society ids the slot ran for (`[0]` for global jobs). */
export async function runReportsJob(job: ReportsJob, data: JobData = {}): Promise<number[]> {
  const slot = slots.get(job);
  if (!slot) return [];
  if (ON_DEMAND_JOBS.includes(job)) {
    const societyId = Number(data.societyId);
    if (!societyId || !(await jobMayRun(societyId, job))) return [];
    await slot(societyId, data); // errors propagate: the queue retries (9.1)
    return [societyId];
  }
  if (!SOCIETY_JOBS.includes(job)) {
    await slot(0, data);
    return [0];
  }
  const ids = data.societyId
    ? [Number(data.societyId)]
    : (
        await Society.findAll({
          attributes: ['id'],
          where: { status: { [Op.ne]: 'CLOSED' } },
          order: [['id', 'ASC']],
        })
      ).map(s => Number(s.id));
  const ran: number[] = [];
  for (const societyId of ids) {
    if (!(await jobMayRun(societyId, job))) continue;
    try {
      await slot(societyId, data);
      ran.push(societyId);
    } catch (err) {
      logger.error({ err, job, societyId }, 'reports job failed for a society');
    }
  }
  return ran;
}

let registered = false;
/** Idempotent. Called by `registerReports()`. */
export function registerReportsJobs(): void {
  registerQueue(
    REPORTS_QUEUE,
    'Reports: exports, scheduled reports, KPI snapshots, risk score, reconciliation, cleanup',
    QUEUE_CONCURRENCY,
  );
  if (registered) return;
  registered = true;
  for (const job of Object.values(JOBS)) {
    registerProcessor(REPORTS_QUEUE, job, data => runReportsJob(job, data));
    const schedule = JOB_SCHEDULE[job];
    if (schedule) registerRepeatable(REPORTS_QUEUE, job, schedule);
  }
  // one line per part (each file calls setJobSlot for its jobs), e.g.:
  registerDashboardJobs(); // 24.1: kpi-snapshot, kpi-snapshot-platform, kpi-retention
  registerExportJobs(); // 24.4: export, export-cleanup, schedule-dispatch, scheduled-run
  registerCheckJobs(); // 24.5: reconcile, risk-score
}
