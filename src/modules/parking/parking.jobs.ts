import { Society } from '../../models';
import { isJobAllowed } from '../societies/societies.public';
import { entitlements } from '../subscriptions/subscriptions.public';
import { registerWaitlistJobs } from './parking.waitlist.jobs';
import { registerPart3Jobs } from './parking.violations.jobs';
import { JOB_FEATURE, JOB_TAG, PARKING_QUEUE, type ParkingJob } from './parking.constants';
import { registerSlotJobs } from './parking.allotments.jobs';
import { registerVehicleJobs } from './parking.vehicles.jobs';

export { PARKING_QUEUE };

/**
 * Registry of the jobs of queue `parking` (section 9.1). The foundation registers NO processor and NO repeatable: each part adds its jobs with
 * ONE line in `registerParkingJobs()` below (a `register...Jobs()` call from its own file, using `registerProcessor(PARKING_QUEUE, JOBS.x, …)`
 * and `registerRepeatable(PARKING_QUEUE, JOBS.x, JOB_SCHEDULE[JOBS.x])`). A processor walks the societies itself (as modules 17 and 18 do) and
 * starts each society with `if (!(await jobMayRun(societyId, JOBS.x))) continue;`. Payloads hold ids only; one transaction per row.
 */

/**
 * 9.1 / BR-19-63 gate of every job for one society: the module 05 state guard by tag (all `normal`: SUSPENDED and CLOSED societies are skipped)
 * and, for a gated job, `isFeatureOn(societyId, JOB_FEATURE[job])` (`reconcile-residents`, `retention` and `integrity-check` run on every plan).
 */
export async function jobMayRun(societyId: number, job: ParkingJob): Promise<boolean> {
  const s = await Society.findByPk(societyId, { attributes: ['status'] });
  if (!s) return false;
  if (!isJobAllowed(s.status as never, JOB_TAG[job])) return false;
  const feature = JOB_FEATURE[job];
  return feature ? entitlements.isFeatureOn(societyId, feature as never) : true;
}

export function registerParkingJobs(): void {
  // one line per part:
  // 19.1: daily, monthly-charges, ev-billing, integrity-check
  registerSlotJobs();
  // 19.2: document-reminders, sticker-renewals, reconcile-residents, retention
  registerVehicleJobs();
  // 19.3: guest-overstay, violation-escalation
  registerPart3Jobs(); // 19.3: guest-overstay, violation-escalation
  // 19.4: waitlist-offers
  registerWaitlistJobs();
}
