import { registerProcessor, registerQueue, registerRepeatable } from '../../lib/queue';
import { COMMUNITY_QUEUE, JOBS } from './community.constants';
import { runSanctionExpire } from './community.sanctions.service';

/**
 * PART A start-up wiring (README 7): posts, comments, reactions, reports, blocks, moderation and sanctions: job `sanction-expire`
 * (every 15 minutes, 9.1). Called once from `registerCommunity()` (`community.register.ts`); idempotent (tests call it in every
 * `beforeEach`). `registerQueue` / `registerProcessor` are map sets and `registerRepeatable` dedupes, so a second call is a no-op.
 */
export function registerCommunityFeed(): void {
  registerQueue(COMMUNITY_QUEUE, 'Community: moderation, events, listings, lost and found, retention', 3);
  registerProcessor(COMMUNITY_QUEUE, JOBS.sanctionExpire, () => runSanctionExpire());
  registerRepeatable(COMMUNITY_QUEUE, JOBS.sanctionExpire, { everyMs: 15 * 60 * 1000 });
}
