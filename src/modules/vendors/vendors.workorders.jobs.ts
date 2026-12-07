import { Society } from '../../models';
import { now as clockNow } from '../../lib/clock';
import { logger } from '../../lib/logger';
import { registerProcessor, registerRepeatable, type JobData } from '../../lib/queue';
import { JOBS, JOB_SCHEDULE, VENDORS_QUEUE } from './vendors.constants';
import { jobMayRun } from './vendors.jobs';
import { societyCtx } from './vendors.shared';
import { renderQrSheet, warrantyReminders } from './vendors.assets.service';
import { todayIn } from './vendors.time';
import { runPmGenerateForSociety } from './vendors.schedules.service';
import { runMeterPm, sendReadingsFlaggedDigest } from './vendors.readings.core';
import { runWorkOrderOverdue } from './vendors.workorders.service';

/**
 * Part 21.4 jobs of queue `vendors` (9.1): `pm-generate` (daily calendar run for every society, or on demand `{ societyId, meterIds }` after
 * readings: the BR-21-55 evaluator), `work-order-overdue` (hourly), `render-qr-sheet` (on request). The warranty reminders of `kyc-expiry` are
 * `runWarrantyReminders(now)` below, called from 21.1's `kyc-expiry` processor (`vendors.vendors.jobs.ts`); this part registers no `kyc-expiry`
 * processor of its own.
 */
async function societyIds(): Promise<number[]> {
  const rows = await Society.findAll({ attributes: ['id'] });
  return rows.map(r => r.id!);
}

/** `vendors:pm-generate`. With `meterIds` (and `societyId`) only the meter evaluator runs for those meters. */
export async function runPmGenerate(data: JobData = {}): Promise<number> {
  const meterIds = Array.isArray(data.meterIds)
    ? (data.meterIds as unknown[]).map(Number).filter(Boolean)
    : null;
  const requestId = typeof data.requestId === 'string' ? data.requestId : 'vendors-pm';
  if (meterIds && data.societyId) {
    // 21.5's on-demand meter run (BR-21-55): readings queue `{ societyId, meterIds }` after commit
    const societyId = Number(data.societyId);
    if (!(await jobMayRun(societyId, JOBS.pmGenerate))) return 0;
    const r = (await runMeterPm({ ...data, meterIds, requestId })) as { created?: number[] };
    return r.created?.length ?? 0;
  }
  const ids = data.societyId ? [Number(data.societyId)] : await societyIds();
  let n = 0;
  for (const societyId of ids) {
    if (!(await jobMayRun(societyId, JOBS.pmGenerate))) {
      logger.info({ societyId, job: JOBS.pmGenerate, code: 'ENTITLEMENT_INACTIVE' }, 'vendors job skipped');
      continue;
    }
    try {
      n += (await runPmGenerateForSociety(societyId, requestId)).length;
      await sendReadingsFlaggedDigest(societyId); // 21.5: daily readings_flagged digest (never throws)
    } catch (err) {
      logger.error({ err, societyId }, 'vendors:pm-generate society failed');
    }
  }
  return n;
}

/** `vendors:work-order-overdue` for every society that may run it. */
export async function runOverdue(data: JobData = {}): Promise<number> {
  const ids = data.societyId ? [Number(data.societyId)] : await societyIds();
  let n = 0;
  for (const societyId of ids) {
    if (!(await jobMayRun(societyId, JOBS.workOrderOverdue))) continue;
    try {
      n += (await runWorkOrderOverdue(await societyCtx(societyId, 'vendors-wo-overdue'))).notified;
    } catch (err) {
      logger.error({ err, societyId }, 'vendors:work-order-overdue society failed');
    }
  }
  return n;
}

/** Warranty part of `vendors:kyc-expiry` (9.1) for every society that may run the job; returns the reminders sent. */
export async function runWarrantyReminders(now: Date = clockNow()): Promise<number> {
  const rows = await Society.findAll({ attributes: ['id', 'timezone'] });
  let n = 0;
  for (const s of rows) {
    if (!(await jobMayRun(s.id!, JOBS.kycExpiry))) continue;
    try {
      n += await warrantyReminders(s.id!, todayIn(now, s.timezone ?? undefined));
    } catch (err) {
      logger.error({ err, societyId: s.id }, 'vendors:kyc-expiry warranty reminders failed');
    }
  }
  return n;
}

export function registerWorkOrderJobs(): void {
  registerProcessor(VENDORS_QUEUE, JOBS.pmGenerate, data => runPmGenerate(data));
  registerProcessor(VENDORS_QUEUE, JOBS.workOrderOverdue, data => runOverdue(data));
  registerProcessor(VENDORS_QUEUE, JOBS.renderQrSheet, data =>
    renderQrSheet({
      societyId: Number(data.societyId),
      userId: data.userId == null ? null : Number(data.userId),
      assetIds: ((data.assetIds as unknown[]) ?? []).map(Number),
      layout: String(data.layout ?? 'A4_24'),
      requestId: data.requestId == null ? undefined : String(data.requestId),
    }),
  );
  registerRepeatable(VENDORS_QUEUE, JOBS.pmGenerate, JOB_SCHEDULE[JOBS.pmGenerate]);
  registerRepeatable(VENDORS_QUEUE, JOBS.workOrderOverdue, JOB_SCHEDULE[JOBS.workOrderOverdue]);
}
