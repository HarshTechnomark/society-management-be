import { Op } from 'sequelize';
import { registerProcessor, registerQueue, registerRepeatable, type JobData } from '../../lib/queue';
import { logger } from '../../lib/logger';
import { Society } from '../../models';
import { registerMeetingJobs } from './governance.meetings.jobs';
import { isJobAllowed } from '../societies/societies.public';
import { entitlements } from '../subscriptions/subscriptions.public';
import { registerConductJobs } from './governance.conduct.jobs';
import { registerPollJobs } from './governance.polls.jobs';
import { registerElectionJobs } from './governance.elections.jobs';
import {
  GOVERNANCE_QUEUE,
  JOB_FEATURE,
  JOB_SCHEDULE,
  JOBS,
  VOTE_WINDOW_JOBS,
  type GovernanceJob,
} from './governance.constants';

/**
 * Queue `governance` (9.1). The foundation registers the queue, one processor per job and the schedules; each job calls a SLOT that its part
 * fills with `setJobSlot(JOBS.x, fn)` from its own `*.jobs.ts` file (imported by `registerGovernanceJobs` below, one line per part).
 *
 * - Scheduled jobs walk the societies; for each, `jobMayRun` (module 05 state guard: tag `governance` for open-polls / close-polls /
 *   advance-elections, else `normal` + `JOB_FEATURE` in read mode) and then `slot(societyId, data)`. A society slot error is logged and the
 *   walk goes on (the job is re-run by the next tick; every slot re-reads its rows under lock, BR-01-14).
 * - On-demand jobs (`render-notice`, `render-minutes`, `render-election-report`) call `slot(societyId, data)` once with `data.societyId`.
 * Empty slots do nothing (foundation). Tests call `runGovernanceJob(JOBS.x, data)` (with `setNow`).
 */
export type JobSlot = (societyId: number, data: JobData) => Promise<void>;
const slots = new Map<GovernanceJob, JobSlot>();
export function setJobSlot(job: GovernanceJob, fn: JobSlot): void {
  slots.set(job, fn);
}
export const jobSlotOf = (job: GovernanceJob): JobSlot | undefined => slots.get(job);

/** 9.1 gate for one society (BR-22-84). */
export async function jobMayRun(societyId: number, job: GovernanceJob): Promise<boolean> {
  const s = await Society.findByPk(societyId, { attributes: ['status'] });
  if (!s) return false;
  const tag = VOTE_WINDOW_JOBS.includes(job) ? 'governance' : 'normal';
  if (!isJobAllowed(s.status as never, tag)) return false;
  const feature = JOB_FEATURE[job];
  return feature ? entitlements.isFeatureOn(societyId, feature as never) : true;
}

const ON_DEMAND: readonly GovernanceJob[] = [
  JOBS.renderNotice,
  JOBS.renderMinutes,
  JOBS.renderElectionReport,
];

/** One run of a job (the processor body; tests call it directly). Returns the society ids the slot ran for. */
export async function runGovernanceJob(job: GovernanceJob, data: JobData = {}): Promise<number[]> {
  const slot = slots.get(job);
  if (!slot) return [];
  if (ON_DEMAND.includes(job)) {
    const societyId = Number(data.societyId);
    if (!societyId || !(await jobMayRun(societyId, job))) return [];
    await slot(societyId, data);
    return [societyId];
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
      logger.error({ err, job, societyId }, 'governance job failed for a society');
    }
  }
  return ran;
}

let registered = false;
/** Idempotent. Called by `registerGovernance()`. */
export function registerGovernanceJobs(): void {
  registerQueue(
    GOVERNANCE_QUEUE,
    'Governance: poll and election windows, meeting and action reminders, notice and minutes PDFs, integrity check',
    5,
  );
  if (registered) return;
  registered = true;
  for (const job of Object.values(JOBS)) {
    registerProcessor(GOVERNANCE_QUEUE, job, data => runGovernanceJob(job, data));
    const schedule = (JOB_SCHEDULE as Record<string, { everyMs: number } | { dailyAtIst: string }>)[job];
    if (schedule) registerRepeatable(GOVERNANCE_QUEUE, job, schedule);
  }
  // one line per part (each file calls setJobSlot for its jobs):
  registerMeetingJobs(); // 22.1: meeting-reminders, agm-due, render-notice
  registerConductJobs(); // 22.2: render-minutes, minutes-reminders, action-reminders
  registerPollJobs(); // 22.3: open-polls, close-polls, poll-closing-reminder
  registerElectionJobs(); // 22.4: advance-elections, render-election-report
  // 22.5: registerIntegrityJobs() (governance-integrity-check) is called from governance.public.ts
}
