import { Post, PostComment, PostReaction, sequelize } from '../../models';
import type { Ctx } from '../../types/context';
import type { Reaction } from './community.constants';
import { assertNotBlockedBy, assertWriter, societyIdOf, userIdOf } from './community.access';
import { invalidState } from './community.errors';
import { assertGroupWritable, dec, inc, n, postRoom } from './community.feed.common';
import { loadComment } from './community.comments.service';
import { loadPost } from './community.posts.service';
import { consumeRate } from './community.ratelimit';
import { RT, emitAfterCommit } from './community.realtime';
import { communitySettings } from './community.settings';

/**
 * Part A reactions (8.7): one row per user and target (`uq_reactions_target_user`), upserted under the target row lock so the counter stays
 * exact under concurrency (T26-13). Not audited (13.2). Realtime at most once per second per target (README 6): a per-process map.
 */
export interface ReactionState {
  reactionCount: number;
  myReaction: Reaction | null;
}
type Target = 'post' | 'comment';

const lastEmit = new Map<string, number>();
/** Tests: forget the throttle. */
export const resetReactionThrottle = (): void => lastEmit.clear();
function emitThrottled(
  t: Parameters<typeof emitAfterCommit>[0],
  room: string,
  type: Target,
  id: number,
  count: number,
) {
  const key = `${type}:${id}`;
  const at = Date.now();
  if (at - (lastEmit.get(key) ?? 0) < 1000) return;
  lastEmit.set(key, at);
  emitAfterCommit(t, room, RT.reactionChanged, {
    targetType: type === 'post' ? 'POST' : 'COMMENT',
    targetId: id,
    reactionCount: count,
  });
}

async function lockTarget(ctx: Ctx, type: Target, id: number, t: Parameters<typeof loadPost>[2]) {
  if (type === 'post') {
    const post = await loadPost(ctx, id, t, true);
    return { post, row: post as Post | PostComment, author: n(post.authorUserId) };
  }
  const c = await loadComment(ctx, id, t, true);
  const post = await loadPost(ctx, n(c.postId), t);
  return { post, row: c as Post | PostComment, author: n(c.authorUserId) };
}

export async function setReaction(
  ctx: Ctx,
  type: Target,
  id: number,
  reaction: Reaction,
): Promise<ReactionState> {
  const sid = societyIdOf(ctx);
  const me = userIdOf(ctx);
  const s = await communitySettings(sid);
  return sequelize.transaction(async t => {
    const { post, row, author } = await lockTarget(ctx, type, id, t);
    await assertWriter(ctx, { settings: s, t });
    if (row.status !== 'PUBLISHED' || post.status !== 'PUBLISHED')
      throw invalidState('You cannot react to this now');
    if (post.groupId) await assertGroupWritable(ctx, n(post.groupId), t);
    await assertNotBlockedBy(ctx, author, t);
    const where = type === 'post' ? { postId: id, userId: me } : { commentId: id, userId: me };
    const mine = await PostReaction.findOne({ where, transaction: t, lock: t.LOCK.UPDATE });
    await consumeRate(ctx, 'comment', s);
    const Model = (type === 'post' ? Post : PostComment) as typeof Post;
    if (mine) {
      if (mine.reaction !== reaction) await mine.update({ reaction }, { transaction: t });
    } else {
      await PostReaction.create({ societyId: sid, ...where, reaction }, { transaction: t });
      await Model.update({ reactionCount: inc('reactionCount') as never }, { where: { id }, transaction: t });
    }
    const fresh = await Model.findByPk(id, { transaction: t, attributes: ['reactionCount'] });
    const count = n(fresh?.reactionCount ?? 0);
    if (!mine) emitThrottled(t, postRoom(post), type, id, count);
    return { reactionCount: count, myReaction: reaction };
  });
}

/** DELETE: ban exempt (BR-26-27); no row is a no-op that answers the current state. */
export async function removeReaction(ctx: Ctx, type: Target, id: number): Promise<ReactionState> {
  const me = userIdOf(ctx);
  return sequelize.transaction(async t => {
    const { post } = await lockTarget(ctx, type, id, t);
    const where = type === 'post' ? { postId: id, userId: me } : { commentId: id, userId: me };
    const Model = (type === 'post' ? Post : PostComment) as typeof Post;
    const removed = await PostReaction.destroy({ where, transaction: t });
    if (removed)
      await Model.update({ reactionCount: dec('reactionCount') as never }, { where: { id }, transaction: t });
    const fresh = await Model.findByPk(id, { transaction: t, attributes: ['reactionCount'] });
    const count = n(fresh?.reactionCount ?? 0);
    if (removed) emitThrottled(t, postRoom(post), type, id, count);
    return { reactionCount: count, myReaction: null };
  });
}
