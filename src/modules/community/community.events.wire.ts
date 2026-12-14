import { registerProcessor, registerQueue, registerRepeatable } from '../../lib/queue';
import { COMMUNITY_QUEUE, JOBS } from './community.constants';
import {
  runEventCancelRefunds,
  runEventComplete,
  runEventFanout,
  runEventReminders,
  runWaitlistSweep,
} from './community.events.jobs';

/**
 * PART B start-up wiring (README 7): events, RSVP, fees, gallery: jobs `event-complete`, `event-reminders`, `event-fanout`, `event-cancel-refunds`, `waitlist-sweep`.
 * Called once from `registerCommunity()` (`community.register.ts`); must be idempotent (tests call it in every `beforeEach`).
 * `registerQueue` is a keyed set, so parts A and C registering the same `community` queue is harmless.
 */
export function registerCommunityEvents(): void {
  registerQueue(COMMUNITY_QUEUE, 'Community: events, listings, moderation and retention jobs', 4);
  registerProcessor(COMMUNITY_QUEUE, JOBS.eventComplete, async () => runEventComplete());
  registerProcessor(COMMUNITY_QUEUE, JOBS.eventReminders, async () => runEventReminders());
  registerProcessor(COMMUNITY_QUEUE, JOBS.waitlistSweep, async () => runWaitlistSweep());
  registerProcessor(COMMUNITY_QUEUE, JOBS.eventFanout, data => runEventFanout(data));
  registerProcessor(COMMUNITY_QUEUE, JOBS.eventCancelRefunds, data => runEventCancelRefunds(data));
  registerRepeatable(COMMUNITY_QUEUE, JOBS.eventComplete, { everyMs: 15 * 60_000 });
  registerRepeatable(COMMUNITY_QUEUE, JOBS.eventReminders, { everyMs: 15 * 60_000 });
  registerRepeatable(COMMUNITY_QUEUE, JOBS.waitlistSweep, { everyMs: 10 * 60_000 });
}
