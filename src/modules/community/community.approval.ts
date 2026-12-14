import type { Transaction } from 'sequelize';
import { Post } from '../../models';
import type { Ctx } from '../../types/context';
import { LIMITS, PERM, type PostCategory, type StatusReason } from './community.constants';
import type { CommunitySettings } from './community.settings';
import { has, societyIdOf, userIdOf } from './community.access';
import { roleNotAllowed } from './community.errors';

/**
 * The status a new or edited item starts in (BR-26-12 step 3, BR-26-14, BR-26-15, BR-26-49). Holders of `community.posts.approve` always
 * publish at once, also past the society word list (README decision D6); the `SOCIETY_WORD` flag is still stored.
 *
 * | target      | not held   | held                        | reasons (in priority order)                                |
 * | POST        | PUBLISHED  | PENDING_REVIEW              | SOCIETY_WORD, APPROVAL_MODE (ALL), FIRST_POSTS             |
 * | EVENT_PHOTO | PUBLISHED  | PENDING_REVIEW              | SOCIETY_WORD, APPROVAL_MODE (ALL); FIRST_POSTS never (8.19) |
 * | COMMENT     | PUBLISHED  | PENDING_REVIEW              | SOCIETY_WORD                                               |
 * | LISTING     | ACTIVE     | PENDING_REVIEW              | SOCIETY_WORD, APPROVAL_MODE (`listingApprovalMode` ALL)    |
 * | LOST_FOUND  | OPEN       | HIDDEN (statusBeforeHide OPEN) | SOCIETY_WORD (the table has no PENDING_REVIEW, D7)     |
 * | GROUP       | ACTIVE     | PENDING_REVIEW              | SOCIETY_WORD, APPROVAL_MODE (`groupCreateMode` APPROVAL)   |
 */
export type HoldTarget = 'POST' | 'EVENT_PHOTO' | 'COMMENT' | 'LISTING' | 'LOST_FOUND' | 'GROUP';
export interface StatusDecision {
  status: string;
  /** Null when not held. GROUP rows have no `statusReason` column: the value is informational. */
  statusReason: StatusReason | null;
  held: boolean;
}
export interface DecideInput {
  target: HoldTarget;
  settings: Pick<CommunitySettings, 'postApprovalMode' | 'listingApprovalMode' | 'groupCreateMode'>;
  societyWordHit: boolean;
  /** POST only: SAFETY_ALERT posts skip FIRST_POSTS. */
  category?: PostCategory;
  t?: Transaction;
}

const OPEN_STATUS: Record<HoldTarget, string> = {
  POST: 'PUBLISHED',
  EVENT_PHOTO: 'PUBLISHED',
  COMMENT: 'PUBLISHED',
  LISTING: 'ACTIVE',
  LOST_FOUND: 'OPEN',
  GROUP: 'ACTIVE',
};
const HELD_STATUS: Record<HoldTarget, string> = {
  POST: 'PENDING_REVIEW',
  EVENT_PHOTO: 'PENDING_REVIEW',
  COMMENT: 'PENDING_REVIEW',
  LISTING: 'PENDING_REVIEW',
  LOST_FOUND: 'HIDDEN',
  GROUP: 'PENDING_REVIEW',
};
const open = (target: HoldTarget): StatusDecision => ({
  status: OPEN_STATUS[target],
  statusReason: null,
  held: false,
});
const hold = (target: HoldTarget, statusReason: StatusReason): StatusDecision => ({
  status: HELD_STATUS[target],
  statusReason,
  held: true,
});

/** BR-26-14 FIRST_POSTS: the author's PUBLISHED feed and group posts (kind POST). */
export async function publishedPostCount(
  societyId: number,
  userId: number,
  t?: Transaction,
): Promise<number> {
  return Post.count({
    where: { societyId, authorUserId: userId, kind: 'POST', status: 'PUBLISHED' },
    transaction: t,
  });
}

/** Status of a NEW item. GROUP: `posts.edit` holders create ACTIVE groups; ADMIN_ONLY refuses residents (`403 COMMUNITY_ROLE_NOT_ALLOWED`). */
export async function decideStatus(ctx: Ctx, i: DecideInput): Promise<StatusDecision> {
  const { target, settings: s } = i;
  if (target === 'GROUP') {
    if (has(ctx, PERM.postsEdit)) return open(target);
    if (s.groupCreateMode === 'ADMIN_ONLY') throw roleNotAllowed('Only the committee can create groups');
    if (i.societyWordHit) return hold(target, 'SOCIETY_WORD');
    return s.groupCreateMode === 'APPROVAL' ? hold(target, 'APPROVAL_MODE') : open(target);
  }
  if (has(ctx, PERM.postsApprove)) return open(target);
  if (i.societyWordHit) return hold(target, 'SOCIETY_WORD');
  if (target === 'POST' || target === 'EVENT_PHOTO') {
    if (s.postApprovalMode === 'ALL') return hold(target, 'APPROVAL_MODE');
    if (target === 'POST' && s.postApprovalMode === 'FIRST_POSTS' && i.category !== 'SAFETY_ALERT') {
      const n = await publishedPostCount(societyIdOf(ctx), userIdOf(ctx), i.t);
      if (n < LIMITS.firstPostsThreshold) return hold(target, 'FIRST_POSTS');
    }
  }
  if (target === 'LISTING' && s.listingApprovalMode === 'ALL') return hold(target, 'APPROVAL_MODE');
  return open(target);
}

/**
 * BR-26-15: status after an author edit of a PUBLISHED post or an ACTIVE listing that changed text or photos. Returns null when the status
 * stays. ALL mode sends it back to PENDING_REVIEW with `AUTHOR_EDIT`; a society word match holds it with `SOCIETY_WORD`.
 */
export function decideEditStatus(
  ctx: Ctx,
  i: {
    target: 'POST' | 'LISTING';
    settings: DecideInput['settings'];
    societyWordHit: boolean;
    contentChanged: boolean;
  },
): StatusDecision | null {
  if (!i.contentChanged || has(ctx, PERM.postsApprove)) return null;
  if (i.societyWordHit) return hold(i.target, 'SOCIETY_WORD');
  const all =
    i.target === 'POST' ? i.settings.postApprovalMode === 'ALL' : i.settings.listingApprovalMode === 'ALL';
  return all ? hold(i.target, 'AUTHOR_EDIT') : null;
}
