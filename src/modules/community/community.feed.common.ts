import { Op, QueryTypes, literal, type Transaction } from 'sequelize';
import { Group, GroupMember, Post, PostComment, SocietyMember, sequelize } from '../../models';
import { emitToRoom } from '../../lib/realtime';
import { logger } from '../../lib/logger';
import { computeAccess } from '../access-control/access-control.public';
import type { Ctx } from '../../types/context';
import { societyIdOf, userIdOf } from './community.access';
import { groupNotMember, invalidState, notFound } from './community.errors';
import { ROOM, RT, emitAfterCommit } from './community.realtime';

/** Part A helpers shared by the feed and moderation services (not part of the shared prep files). */

export const n = (v: unknown): number => Number(v);
/** `GREATEST(col - 1, 0)` for unsigned counters. */
export const dec = (col: string) => literal(`GREATEST(\`${col}\` - 1, 0)`);
export const inc = (col: string) => literal(`\`${col}\` + 1`);

/** BR-26-9: the user holds an ACTIVE membership of the society. */
export async function isActiveMember(societyId: number, userId: number, t?: Transaction): Promise<boolean> {
  return (await SocietyMember.count({ where: { societyId, userId, status: 'ACTIVE' }, transaction: t })) > 0;
}

const RANK = { OWNER: 3, TENANT: 2, FAMILY: 1 } as const;
/** BR-26-2 default flat of ANOTHER user (sanctions, blocks, moderation lists): strongest relation, lowest id; null without a flat. */
export async function defaultUnitOf(societyId: number, userId: number): Promise<number | null> {
  const a = await computeAccess(societyId, userId);
  let best: { unitId: number; rank: number } | null = null;
  for (const l of a.unitLinks ?? []) {
    const rank = RANK[l.relation];
    if (!best || rank > best.rank || (rank === best.rank && l.unitId < best.unitId))
      best = { unitId: l.unitId, rank };
  }
  return best?.unitId ?? null;
}
export async function defaultUnitsOf(
  societyId: number,
  userIds: number[],
): Promise<Map<number, number | null>> {
  const out = new Map<number, number | null>();
  for (const id of [...new Set(userIds)]) out.set(id, await defaultUnitOf(societyId, id));
  return out;
}

/** The caller's ACTIVE group membership row, or null. */
export async function activeMembership(ctx: Ctx, groupId: number, t?: Transaction) {
  return GroupMember.findOne({
    where: { societyId: societyIdOf(ctx), groupId, userId: userIdOf(ctx), status: 'ACTIVE' },
    transaction: t,
  });
}

/**
 * Group of a write (8.4, 8.6, 8.7): the group must exist in the society and be ACTIVE or ARCHIVED (else `404`); the caller must be an ACTIVE
 * member (`403 GROUP_NOT_MEMBER`); an ARCHIVED group is read only (`409 INVALID_STATE`, BR-26-53).
 */
export async function assertGroupWritable(ctx: Ctx, groupId: number, t?: Transaction): Promise<Group> {
  const g = await Group.findOne({
    where: { id: groupId, societyId: societyIdOf(ctx), status: { [Op.in]: ['ACTIVE', 'ARCHIVED'] } },
    transaction: t,
  });
  if (!g) throw notFound('Group not found');
  if (!(await activeMembership(ctx, groupId, t))) throw groupNotMember();
  if (g.status === 'ARCHIVED') throw invalidState('This group is archived');
  return g;
}

/** Room of a post: its group room, else the society community room (9.4). */
export const postRoom = (p: { societyId: number; groupId?: number | null }): string =>
  p.groupId ? ROOM.group(n(p.groupId)) : ROOM.community(n(p.societyId));

export function emitPostUpdated(t: Transaction | null, p: Post): void {
  emitAfterCommit(t, postRoom(p), RT.postUpdated, {
    postId: n(p.id),
    status: p.status,
    isPinned: !!p.isPinned,
    commentsLocked: !!p.commentsLocked,
  });
}
export function emitPostRemoved(t: Transaction | null, p: Post): void {
  emitAfterCommit(t, postRoom(p), RT.postRemoved, { postId: n(p.id) });
}

/** Counts for `community.moderation.changed` (9.4): targets with OPEN reports, and held items (D7 lost-found society-word holds included). */
export async function moderationCounts(
  societyId: number,
): Promise<{ openReportTargets: number; pendingTotal: number }> {
  const sid = n(societyId);
  const [row] = await sequelize.query<{ o: number; p: number }>(
    `SELECT
      (SELECT COUNT(*) FROM (SELECT 1 FROM post_reports WHERE societyId = ${sid} AND kind = 'REPORT' AND status = 'OPEN' GROUP BY targetType, targetId) x) AS o,
      (SELECT COUNT(*) FROM posts WHERE societyId = ${sid} AND status = 'PENDING_REVIEW' AND deletedAt IS NULL)
      + (SELECT COUNT(*) FROM post_comments WHERE societyId = ${sid} AND status = 'PENDING_REVIEW' AND deletedAt IS NULL)
      + (SELECT COUNT(*) FROM marketplace_listings WHERE societyId = ${sid} AND status = 'PENDING_REVIEW' AND deletedAt IS NULL)
      + (SELECT COUNT(*) FROM \`groups\` WHERE societyId = ${sid} AND status = 'PENDING_REVIEW' AND deletedAt IS NULL)
      + (SELECT COUNT(*) FROM events WHERE societyId = ${sid} AND status = 'PENDING_REVIEW' AND deletedAt IS NULL)
      + (SELECT COUNT(*) FROM lost_found_items WHERE societyId = ${sid} AND status = 'HIDDEN' AND statusReason = 'SOCIETY_WORD' AND deletedAt IS NULL) AS p`,
    { type: QueryTypes.SELECT },
  );
  return { openReportTargets: n(row?.o ?? 0), pendingTotal: n(row?.p ?? 0) };
}

/** After commit: `community.moderation.changed` to `society:<id>:admin` with fresh counts. */
export function emitModerationChanged(t: Transaction | null, societyId: number): void {
  const run = async () => {
    try {
      emitToRoom(ROOM.admin(societyId), RT.moderationChanged, await moderationCounts(societyId));
    } catch (err) {
      logger.warn({ err }, 'community moderation counts failed');
    }
  };
  if (t) t.afterCommit(run);
  else void run();
}

/**
 * BR-26-65 comment counters: a comment entering (+1) or leaving (-1) PUBLISHED changes `posts.commentCount` and, for a reply, the parent's
 * `replyCount`, in the caller's transaction.
 */
export async function shiftCommentCounters(c: PostComment, delta: 1 | -1, t: Transaction): Promise<void> {
  const f = delta > 0 ? inc : dec;
  await Post.update(
    { commentCount: f('commentCount') as never },
    { where: { id: c.postId }, transaction: t, paranoid: false },
  );
  if (c.parentCommentId)
    await PostComment.update(
      { replyCount: f('replyCount') as never },
      { where: { id: c.parentCommentId }, transaction: t, paranoid: false },
    );
}

/** Paranoid soft delete at the clock time (Sequelize `update` ignores `deletedAt` on paranoid models). */
export async function softDelete(
  table: 'posts' | 'post_comments',
  id: number,
  at: Date,
  t: Transaction,
): Promise<void> {
  await sequelize.query(`UPDATE \`${table}\` SET deletedAt = :at WHERE id = :id`, {
    replacements: { at, id: n(id) },
    transaction: t,
  });
}

/** First 60 characters for notification excerpts (10). */
export const excerpt = (text: string | null | undefined, max = 60): string => {
  const s = (text ?? '').replace(/\s+/g, ' ').trim();
  return s.length > max ? `${s.slice(0, max - 1)}…` : s;
};
