import { registerProcessor } from '../../lib/queue';
import { Society, sequelize } from '../../models';
import { isJobAllowed } from '../societies/societies.public';
import type { JobTag } from '../societies/societies.types';
import { GATE_QUEUE, JOBS, JOB_TAG } from './gate.constants';
import { societyCtx } from './gate.shared';
import { escalateSos } from './gate.sos.core';
import { timeOutEntry } from './gate.visitors.core';
import { registerDevicesShiftsPatrolJobs } from './gate.patrol.jobs';
import { registerPart4Jobs } from './gate.jobs.part4';

export { GATE_QUEUE };

/** BR-05-14: whether a job with this tag may touch the society now (exported for the parts' jobs). */
export async function societyAllowed(societyId: number, tag: JobTag): Promise<boolean> {
  const s = await Society.findByPk(societyId, { attributes: ['status'] });
  return !!s && isJobAllowed(s.status as never, tag);
}

/**
 * Registry of the jobs of queue `gate` (section 9.1). The foundation registers the two DELAYED jobs its core enqueues (`approval-timeout`,
 * `sos-escalate`; both tagged `safety`, so they run for suspended societies). Parts add the rest with ONE line each below (a `register...Jobs()` call
 * from their own file): 17.1 `patrol-schedule`, `patrol-close`, `shift-watch`, `device-offline-check`; 17.4 every other job of 9.1.
 */
export function registerFoundationJobs(): void {
  registerProcessor(GATE_QUEUE, JOBS.approvalTimeout, async data => {
    const societyId = Number(data.societyId);
    if (!(await societyAllowed(societyId, JOB_TAG[JOBS.approvalTimeout]))) return;
    const ctx = await societyCtx(societyId, 'gate:approval-timeout');
    await sequelize.transaction(t => timeOutEntry(ctx, Number(data.entryId), t));
  });
  registerProcessor(GATE_QUEUE, JOBS.sosEscalate, async data => {
    const societyId = Number(data.societyId);
    if (!(await societyAllowed(societyId, JOB_TAG[JOBS.sosEscalate]))) return;
    const ctx = await societyCtx(societyId, 'gate:sos-escalate');
    await sequelize.transaction(t => escalateSos(ctx, Number(data.sosId), t));
  });
}

export function registerGateJobs(): void {
  registerFoundationJobs();
  // parts add their registration here, one line each
  registerDevicesShiftsPatrolJobs(); // 17.1: patrol-schedule, patrol-close, shift-watch, device-offline-check
  registerPart4Jobs(); // 17.4
}
