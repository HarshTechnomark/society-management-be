import { Op } from 'sequelize';
import { registerProcessor, registerQueue, registerRepeatable, type JobData } from '../../lib/queue';
import { logger } from '../../lib/logger';
import { Society } from '../../models';
import { isJobAllowed } from '../societies/societies.public';
import { entitlements } from '../subscriptions/subscriptions.public';
import {
  DOCUMENTS_QUEUE,
  JOB_FEATURE,
  JOB_SCHEDULE,
  JOBS,
  ON_DEMAND_JOBS,
  type DocumentsJob,
} from './documents.constants';
import { registerLibraryJobs } from './documents.library.jobs';
import { registerCertificateJobs } from './documents.certificates.jobs';
import { registerRegisterJobs } from './documents.registers.jobs';
import { registerRulebookJobs } from './documents.rulebook.jobs';
import { registerComplianceJobs } from './documents.compliance.jobs';

/**
 * Queue `documents` (9.1). The foundation registers the queue, one processor per job and the schedules; each job calls a SLOT that its part
 * fills with `setJobSlot(JOBS.x, fn)` from its own `*.jobs.ts` file (imported by `registerDocumentsJobs` below, one line per part).
 *
 * - Scheduled jobs walk the societies; for each, `jobMayRun` (module 05 state guard, tag `normal`, then `JOB_FEATURE` in read mode) and then
 *   `slot(societyId, data)`. A society slot error is logged and the walk goes on (every slot re-reads its rows under lock, BR-01-14).
 * - On-demand jobs (`extract-text`, `build-pack`, `export-register`, `render-pdf`) call `slot(societyId, data)` once with `data.societyId`.
 * Empty slots do nothing (foundation). Tests call `runDocumentsJob(JOBS.x, data)` (with `setNow`).
 */
export type JobSlot = (societyId: number, data: JobData) => Promise<void>;
const slots = new Map<DocumentsJob, JobSlot>();
export function setJobSlot(job: DocumentsJob, fn: JobSlot): void {
  slots.set(job, fn);
}
export const jobSlotOf = (job: DocumentsJob): JobSlot | undefined => slots.get(job);

/** 9.1 gate for one society. */
export async function jobMayRun(societyId: number, job: DocumentsJob): Promise<boolean> {
  const s = await Society.findByPk(societyId, { attributes: ['status'] });
  if (!s) return false;
  if (!isJobAllowed(s.status as never, 'normal')) return false;
  const feature = JOB_FEATURE[job];
  return feature ? entitlements.isFeatureOn(societyId, feature as never) : true;
}

/** One run of a job (the processor body; tests call it directly). Returns the society ids the slot ran for. */
export async function runDocumentsJob(job: DocumentsJob, data: JobData = {}): Promise<number[]> {
  const slot = slots.get(job);
  if (!slot) return [];
  if (ON_DEMAND_JOBS.includes(job)) {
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
      logger.error({ err, job, societyId }, 'documents job failed for a society');
    }
  }
  return ran;
}

let registered = false;
/** Idempotent. Called by `registerDocuments()`. */
export function registerDocumentsJobs(): void {
  registerQueue(
    DOCUMENTS_QUEUE,
    'Documents: expiry and storage sweeps, retention, packs, register exports, certificate fees and PDFs, fines, compliance calendar',
    5,
  );
  if (registered) return;
  registered = true;
  for (const job of Object.values(JOBS)) {
    registerProcessor(DOCUMENTS_QUEUE, job, data => runDocumentsJob(job, data));
    const schedule = (JOB_SCHEDULE as Record<string, { everyMs: number } | { dailyAtIst: string }>)[job];
    if (schedule) registerRepeatable(DOCUMENTS_QUEUE, job, schedule);
  }
  // one line per part (each file calls setJobSlot for its jobs):
  registerLibraryJobs(); // 23.1: expiry-sweep, storage-check, retention-sweep, extract-text, build-pack
  registerCertificateJobs(); // 23.2: fee-sync, render-pdf
  registerRegisterJobs(); // 23.3: export-register
  registerRulebookJobs(); // 23.4: sync-fines (+ the `rules` step of ensureSeeded)
  registerComplianceJobs(); // 23.5: generate, status-sweep
}
