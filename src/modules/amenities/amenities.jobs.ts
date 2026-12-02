import type { Transaction } from 'sequelize';
import { enqueueAfterCommit } from '../../lib/queue';
import { Society } from '../../models';
import { isJobAllowed } from '../societies/societies.public';
import { entitlements } from '../subscriptions/subscriptions.public';
import {
  AMENITIES_QUEUE,
  ENT,
  JOB_TAG,
  WAITLIST_JOB_DELAY_MS,
  jobIdBlackout,
  jobIdWaitlist,
  type AmenityJob,
} from './amenities.constants';
import { registerOpsJobs } from './amenities.ops.jobs';
import { registerBookingJobs } from './amenities.booking.jobs';

export { AMENITIES_QUEUE };

/**
 * Registry of the jobs of queue `amenities` (section 9.1). The foundation registers NO processor and NO repeatable: each part adds its jobs with
 * ONE line in `registerAmenityJobs()` below (a `register...Jobs()` call from its own file; schedules in `JOB_SCHEDULE`, tags in `JOB_TAG`).
 * Every processor starts with `if (!(await jobMayRun(societyId, JOBS.x))) return;`. Payloads hold ids only.
 */

/**
 * 9.1 / BR-18-46 gate of every job for one society: the module 05 state guard by tag (`payments` jobs run for suspended societies) and, except for
 * the two `payments` jobs, `isFeatureOn(societyId, 'amenities.amenity_catalogue')` (a downgraded society must not keep money held).
 */
export async function jobMayRun(societyId: number, job: AmenityJob): Promise<boolean> {
  const s = await Society.findByPk(societyId, { attributes: ['status'] });
  if (!s) return false;
  const tag = JOB_TAG[job];
  if (!isJobAllowed(s.status as never, tag)) return false;
  if (tag === 'payments') return true;
  return entitlements.isFeatureOn(societyId, ENT.catalogue as never);
}

/** BR-18-35: after a slot frees, queue `promote-waitlist` for the amenity (jobId `wl:<amenityId>`, delay 2 s, bursts collapse). */
export function enqueueWaitlistAfterCommit(t: Transaction, societyId: number, amenityId: number): void {
  enqueueAfterCommit(
    t,
    AMENITIES_QUEUE,
    'promote-waitlist',
    { societyId, amenityId },
    { jobId: jobIdWaitlist(amenityId), delayMs: WAITLIST_JOB_DELAY_MS },
  );
}
/** 8.7: after a blackout with `cancelExisting` commits, queue `blackout-cancel` (jobId `bo:<blackoutId>`). */
export function enqueueBlackoutCancelAfterCommit(
  t: Transaction,
  societyId: number,
  blackoutId: number,
): void {
  enqueueAfterCommit(
    t,
    AMENITIES_QUEUE,
    'blackout-cancel',
    { societyId, blackoutId },
    { jobId: jobIdBlackout(blackoutId) },
  );
}

export function registerAmenityJobs(): void {
  // one line per part (18.2: expire-holds, settle-deposits, promote-waitlist, blackout-cancel (18.1 only enqueues it), revalidate-bookers;
  // 18.3: no-show, complete, reminders)
  registerBookingJobs(); // 18.2: expire-holds, settle-deposits, promote-waitlist, blackout-cancel, revalidate-bookers
  registerOpsJobs(); // 18.3: no-show, complete, reminders
}
