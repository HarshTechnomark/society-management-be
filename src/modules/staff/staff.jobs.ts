import { Society } from '../../models';
import { registerHelpJobs } from './staff.helps.jobs';
import { registerAttendanceJobs } from './staff.attendance.jobs';
import { isJobAllowed } from '../societies/societies.public';
import { entitlements } from '../subscriptions/subscriptions.public';
import { registerPresenceJobs } from './staff.presence.jobs';
import { JOB_FEATURE, JOBS_WHILE_SUSPENDED, STAFF_QUEUE, type StaffJob } from './staff.constants';

import { registerVerificationJobs } from './staff.verifications.jobs';

export { STAFF_QUEUE };

/**
 * Registry of the jobs of queue `staff` (section 9.1). The foundation registers NO processor and NO repeatable: each part adds its jobs with ONE
 * line in `registerStaffJobs()` below (a `register...Jobs()` call from its own file, using `registerProcessor(STAFF_QUEUE, JOBS.x, …)` and
 * `registerRepeatable(STAFF_QUEUE, JOBS.x, JOB_SCHEDULE[JOBS.x])`). A processor walks the societies itself (as modules 17 to 19 do) and starts
 * each society with `if (!(await jobMayRun(societyId, JOBS.x))) continue;`. Payloads hold ids only; one transaction per row; guarded UPDATEs
 * make every run idempotent (9.1 last column).
 */

/**
 * 9.1 / BR-20-57 gate of every job for one society: the module 05 state guard by tag (`auto-close-visits` is `safety`, so it also runs for
 * SUSPENDED societies; the others are `normal`) and, for a gated job, `isFeatureOn(societyId, JOB_FEATURE[job])`.
 */
export async function jobMayRun(societyId: number, job: StaffJob): Promise<boolean> {
  const s = await Society.findByPk(societyId, { attributes: ['status'] });
  if (!s) return false;
  if (!isJobAllowed(s.status as never, JOBS_WHILE_SUSPENDED.includes(job) ? 'safety' : 'normal'))
    return false;
  const feature = JOB_FEATURE[job];
  return feature ? entitlements.isFeatureOn(societyId, feature as never) : true;
}

export function registerStaffJobs(): void {
  // one line per part:
  registerVerificationJobs(); // 20.1: verification-expiry
  // 20.2: help-link-reconcile, rating-refresh
  registerHelpJobs();
  registerAttendanceJobs(); // 20.3: staff-absence-scan, export-attendance
  // 20.4: absence-scan, auto-close-visits, retention
  registerPresenceJobs();
}
