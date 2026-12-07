import { Society } from '../../models';
import { isJobAllowed } from '../societies/societies.public';
import { entitlements } from '../subscriptions/subscriptions.public';
import { registerPoJobs } from './vendors.po.jobs';
import { JOB_FEATURE, VENDORS_QUEUE, type VendorsJob } from './vendors.constants';
import { registerVendorsVendorJobs } from './vendors.vendors.jobs';
import { registerWorkOrderJobs } from './vendors.workorders.jobs'; // 21.4

export { VENDORS_QUEUE };

/**
 * Registry of the jobs of queue `vendors` (section 9.1). The foundation registers the queue (concurrency 5, in `registerVendors`) and NO processor:
 * each part adds its jobs with ONE line in `registerVendorsJobs()` below (a `register...Jobs()` call from its own file, using
 * `registerProcessor(VENDORS_QUEUE, JOBS.x, …)` and, for the scheduled ones, `registerRepeatable(VENDORS_QUEUE, JOBS.x, JOB_SCHEDULE[JOBS.x])`).
 * A processor walks the societies itself and starts each society with `if (!(await jobMayRun(societyId, JOBS.x))) continue;` (logging
 * `ENTITLEMENT_INACTIVE` at info when the feature is off). Payloads hold ids plus `societyId` and `requestId`.
 */

/** 9.1 gate for one society: module 05 state guard (`normal` tag: SUSPENDED and CLOSED societies are skipped) and `isFeatureOn(JOB_FEATURE[job])`. */
export async function jobMayRun(societyId: number, job: VendorsJob): Promise<boolean> {
  const s = await Society.findByPk(societyId, { attributes: ['status'] });
  if (!s) return false;
  if (!isJobAllowed(s.status as never, 'normal')) return false;
  const feature = JOB_FEATURE[job];
  return feature ? entitlements.isFeatureOn(societyId, feature as never) : true;
}

export function registerVendorsJobs(): void {
  // one line per part:
  registerVendorsVendorJobs(); // 21.1: kyc-expiry (vendor part), contract-reminders
  registerPoJobs(); // 21.2: render-po-pdf
  // 21.4: pm-generate (calendar + meter evaluator), work-order-overdue, render-qr-sheet, kyc-expiry warranty reminders (called from 21.1's processor)
  registerWorkOrderJobs();
  // 21.5: readings digest inside pm-generate's daily run; on-demand pm-generate { meterIds }
  //       → 21.4's pm-generate processor calls `runMeterPm(data)` when `data.meterIds` is set and `sendReadingsFlaggedDigest(societyId)` per
  //         society in the daily run (both in `vendors.readings.core.ts`); `runMeterPm` calls 21.4's `evaluateMeterSchedules(societyId, meterIds)`.
}
