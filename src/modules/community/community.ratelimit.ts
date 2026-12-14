import { addMinutes, now } from '../../lib/clock';
import { kv } from '../../lib/kv';
import { logger } from '../../lib/logger';
import type { Ctx } from '../../types/context';
import { LIMITS, RATE_BUCKETS, type RateBucket } from './community.constants';
import type { CommunitySettings } from './community.settings';
import { societyIdOf, userIdOf } from './community.access';
import { duplicate, rateLimited } from './community.errors';
import { textFingerprint } from './community.text';

/**
 * BR-26-19 rate limits and BR-26-20 duplicate rule.
 *
 * `consumeRate` takes one hit in the rolling window `community:rl:<societyId>:<userId>:<bucket>`. A denied hit is not counted. Call it as the
 * LAST check inside the write transaction (after validation, filters, permission and state checks) so a rejected write does not use
 * the counter; a later database failure is the only case that still counts. When the store fails the write fails closed with
 * `429 RATE_LIMITED` (13.1).
 */
export const rateKey = (societyId: number, userId: number, bucket: RateBucket): string =>
  `community:rl:${societyId}:${userId}:${bucket}`;

export function rateLimitOf(
  bucket: RateBucket,
  s: CommunitySettings,
): { limit: number; windowSeconds: number } {
  const b = RATE_BUCKETS[bucket];
  const limit =
    'fixed' in b ? b.fixed : (s[b.setting.slice('community.'.length) as keyof CommunitySettings] as number);
  return { limit, windowSeconds: b.windowSeconds };
}

export async function consumeRate(ctx: Ctx, bucket: RateBucket, s: CommunitySettings): Promise<void> {
  const { limit, windowSeconds } = rateLimitOf(bucket, s);
  let r: Awaited<ReturnType<ReturnType<typeof kv>['slidingWindowHit']>>;
  try {
    r = await kv().slidingWindowHit(
      rateKey(societyIdOf(ctx), userIdOf(ctx), bucket),
      windowSeconds * 1000,
      limit,
    );
  } catch (err) {
    logger.warn({ err, bucket }, 'community rate limit store failed: write refused');
    throw rateLimited(60, bucket);
  }
  if (!r.allowed) throw rateLimited(r.retryAfterSeconds, bucket);
}

/** Tests: clears every community counter of one society (or all societies). */
export async function resetCommunityRateLimits(societyId?: number): Promise<void> {
  await kv().slidingWindowReset(societyId ? `community:rl:${societyId}:` : 'community:rl:');
}

/** BR-26-20: start of the 10-minute duplicate window (`createdAt >= this`). */
export const duplicateWindowStart = (): Date => addMinutes(now(), -LIMITS.duplicateWindowMinutes);

/**
 * BR-26-20: `409 DUPLICATE` when `text` (after normalisation) equals one of the author's texts created inside the window. Pass the stored
 * (already filtered) texts of the author's rows with `createdAt >= duplicateWindowStart()`, and the filtered new text. Empty texts never
 * count (a photo-only post).
 */
export function assertNotDuplicate(text: string, recentTexts: readonly string[]): void {
  if (!text.trim()) return;
  const fp = textFingerprint(text);
  if (recentTexts.some(r => r.trim() && textFingerprint(r) === fp)) throw duplicate();
}
