import { Op, literal, type Transaction, type WhereOptions } from 'sequelize';
import { GroupMember, Post, PostComment, sequelize } from '../../models';
import { now } from '../../lib/clock';
import type { Ctx } from '../../types/context';
import { ValidationError } from '../../utils/errors';
import { ENTITY, ERR, PERM } from './community.constants';
import {
  assertNotBlockedBy,
  assertWriter,
  isBlocked,
  isModerator,
  societyIdOf,
  userIdOf,
} from './community.access';
import { decideStatus } from './community.approval';
import { communityAudit } from './community.audit';
import { authorResolver } from './community.authors';
import { communityError, invalidState, notFound, permissionDenied } from './community.errors';
import { commentDtos, type CommentDto } from './community.feed.dto';
import {
  assertGroupWritable,
  emitModerationChanged,
  excerpt,
  n,
  postRoom,
  shiftCommentCounters,
  softDelete,
} from './community.feed.common';
import { notifyAfterCommit, toPermission } from './community.notify';
import { cursorPage, decodeCursor, encodeCursor, type CursorPage } from './community.paging';
import { consumeRate } from './community.ratelimit';
import { RT, emitAfterCommit } from './community.realtime';
import { communitySettings } from './community.settings';
import { filterText } from './community.text';
import { visibleToSql } from './community.visibility';
import { loadPost } from './community.posts.service';

/** Part A comments (8.6): one reply level, author delete only. */

const A = 'PostComment';
/** Comment scope: moderators see every status; residents see PUBLISHED plus their own PENDING_REVIEW (blocks and reporter hide apply). */
export const commentScopeSql = (ctx: Ctx, alias = A): string =>
  isModerator(ctx)
    ? visibleToSql(ctx, 'comment', { mode: 'moderator', alias })
    : visibleToSql(ctx, 'comment', { own: 'pending', alias });

/** A comment the caller may see, on a post the caller may open (else `404`). */
export async function loadComment(ctx: Ctx, id: number, t?: Transaction, lock = false): Promise<PostComment> {
  const c = await PostComment.findOne({
    where: { [Op.and]: [{ id, societyId: societyIdOf(ctx) }, literal(commentScopeSql(ctx))] } as WhereOptions,
    transaction: t,
    ...(lock && t ? { lock: t.LOCK.UPDATE } : {}),
  });
  if (!c) throw notFound('Comment not found');
  await loadPost(ctx, n(c.postId), t);
  return c;
}

export interface CommentsQuery {
  parentId?: number;
  cursor?: string;
  limit: number;
}

const REPLIES_INLINE = 3;

export async function listComments(
  ctx: Ctx,
  postId: number,
  q: CommentsQuery,
): Promise<CursorPage<CommentDto>> {
  const sid = societyIdOf(ctx);
  const s = await communitySettings(sid);
  const post = await loadPost(ctx, postId);
  const cur = decodeCursor(q.cursor);
  const filters: unknown[] = [{ postId: n(post.id), societyId: sid }];
  if (cur) {
    const at = new Date(cur.value);
    if (Number.isNaN(at.getTime()))
      throw new ValidationError([{ field: 'cursor', message: 'This cursor is not valid' }]);
    const v = sequelize.escape(at);
    filters.push(
      literal(
        `(\`${A}\`.\`createdAt\` > ${v} OR (\`${A}\`.\`createdAt\` = ${v} AND \`${A}\`.\`id\` > ${n(cur.id)}))`,
      ),
    );
  }
  const order: [string, string][] = [
    ['createdAt', 'ASC'],
    ['id', 'ASC'],
  ];

  if (q.parentId) {
    const parent = await PostComment.findOne({
      where: { id: q.parentId, postId: n(post.id), societyId: sid, parentCommentId: null },
      paranoid: false,
    });
    if (!parent) throw notFound('Comment not found');
    const rows = await PostComment.findAll({
      where: {
        [Op.and]: [...filters, { parentCommentId: q.parentId }, literal(commentScopeSql(ctx))],
      } as WhereOptions,
      order,
      limit: q.limit + 1,
    });
    const page = rows.slice(0, q.limit);
    const last = page[page.length - 1];
    return cursorPage(
      await commentDtos(ctx, s, page),
      rows.length > q.limit && last ? encodeCursor(last.createdAt, n(last.id)) : null,
    );
  }

  // parents: visible ones, plus removed or deleted ones that still have a visible reply (6.1 "Comment removed")
  const visibleReply = `EXISTS (SELECT 1 FROM post_comments cr WHERE cr.parentCommentId = \`${A}\`.\`id\` AND ${commentScopeSql(ctx, 'cr')})`;
  const parentScope = `((${commentScopeSql(ctx)}) OR (\`${A}\`.\`societyId\` = ${n(sid)} AND (\`${A}\`.\`status\` IN ('REMOVED','DELETED') OR \`${A}\`.\`deletedAt\` IS NOT NULL) AND ${visibleReply}))`;
  const rows = await PostComment.findAll({
    where: { [Op.and]: [...filters, { parentCommentId: null }, literal(parentScope)] } as WhereOptions,
    order,
    limit: q.limit + 1,
    paranoid: false,
  });
  const parents = rows.slice(0, q.limit);
  const replies = new Map<number, PostComment[]>();
  if (parents.length) {
    const all = await PostComment.findAll({
      where: {
        [Op.and]: [
          { parentCommentId: { [Op.in]: parents.map(p => n(p.id)) } },
          literal(commentScopeSql(ctx)),
        ],
      } as WhereOptions,
      order,
    });
    for (const r of all) {
      const k = n(r.parentCommentId);
      const list = replies.get(k) ?? [];
      if (list.length < REPLIES_INLINE) list.push(r);
      replies.set(k, list);
    }
  }
  const last = parents[parents.length - 1];
  return cursorPage(
    await commentDtos(ctx, s, parents, replies),
    rows.length > q.limit && last ? encodeCursor(last.createdAt, n(last.id)) : null,
  );
}

export interface CommentCreateInput {
  body: string;
  parentCommentId?: number;
  unitId?: number;
}

export async function createComment(ctx: Ctx, postId: number, b: CommentCreateInput): Promise<CommentDto> {
  const sid = societyIdOf(ctx);
  const me = userIdOf(ctx);
  const s = await communitySettings(sid);
  return sequelize.transaction(async t => {
    const post = await loadPost(ctx, postId, t, true);
    const { unitId } = await assertWriter(ctx, { settings: s, unitId: b.unitId, t });
    if (post.status !== 'PUBLISHED') throw invalidState('This post is not open for comments');
    if (post.groupId) await assertGroupWritable(ctx, n(post.groupId), t);
    if (post.commentsLocked) throw communityError(ERR.commentsLocked);
    await assertNotBlockedBy(ctx, n(post.authorUserId), t);
    let parent: PostComment | null = null;
    if (b.parentCommentId) {
      parent = await PostComment.findOne({
        where: { id: b.parentCommentId, postId: n(post.id), societyId: sid },
        transaction: t,
        lock: t.LOCK.UPDATE,
      });
      if (!parent) throw notFound('Comment not found');
      if (parent.parentCommentId) throw communityError(ERR.replyDepth);
      if (parent.status !== 'PUBLISHED') throw invalidState('This comment is not open for replies');
      await assertNotBlockedBy(ctx, n(parent.authorUserId), t);
    }
    const f = filterText(b.body, { blockedWords: s.blockedWords, maskPhoneNumbers: s.maskPhoneNumbers });
    const d = await decideStatus(ctx, {
      target: 'COMMENT',
      settings: s,
      societyWordHit: f.societyWordHit,
      t,
    });
    await consumeRate(ctx, 'comment', s);
    const c = await PostComment.create(
      {
        societyId: sid,
        postId: n(post.id),
        parentCommentId: parent ? n(parent.id) : null,
        authorUserId: me,
        authorUnitId: unitId,
        body: f.text,
        filterFlags: f.flags,
        status: d.status as PostComment['status'],
        statusReason: d.statusReason as PostComment['statusReason'],
        createdBy: me,
        updatedBy: me,
      },
      { transaction: t },
    );
    if (c.status === 'PUBLISHED') await shiftCommentCounters(c, 1, t);
    await communityAudit(
      ctx,
      {
        action: 'community.comment.created',
        entityType: ENTITY.comment,
        entityId: n(c.id),
        after: {
          postId: n(post.id),
          parentCommentId: c.parentCommentId ?? null,
          status: c.status,
          filterFlags: f.flags,
          body: f.text,
        },
      },
      t,
    );
    const book = await authorResolver(ctx, s, { moderatorView: true, t }).load([{ userId: me, unitId }]);
    const me_ = book.get(me, unitId);
    if (c.status === 'PUBLISHED') {
      const fresh = await Post.findByPk(post.id, { transaction: t, attributes: ['commentCount'] });
      emitAfterCommit(t, postRoom(post), RT.commentCreated, {
        postId: n(post.id),
        commentId: n(c.id),
        commentCount: n(fresh?.commentCount ?? 0),
      });
      // BR-26-62 and 8.6: post author (unless muted) and the parent author, never the commenter, never someone who blocked them
      const recipients: number[] = [];
      const author = n(post.authorUserId);
      if (author !== me && post.notifyOnComments && !(await isBlocked(sid, author, me, t))) {
        const muted =
          post.groupId &&
          (await GroupMember.count({
            where: { groupId: n(post.groupId), userId: author, status: 'ACTIVE', notifyMuted: true },
            transaction: t,
          }));
        if (!muted) recipients.push(author);
      }
      if (parent) {
        const pa = n(parent.authorUserId);
        if (pa !== me && !recipients.includes(pa) && !(await isBlocked(sid, pa, me, t))) recipients.push(pa);
      }
      if (recipients.length)
        notifyAfterCommit(t, {
          templateKey: 'community.post_comment',
          recipients,
          data: {
            commenterName: me_.displayName,
            excerpt: excerpt(c.body),
            postId: n(post.id),
            link: `/community/comments/${n(c.id)}?postId=${n(post.id)}`,
          },
          societyId: sid,
          dedupeKey: `pc:${n(post.id)}:${n(c.id)}`,
        });
    } else {
      notifyAfterCommit(t, {
        templateKey: 'community.post_pending_review',
        recipients: [toPermission(PERM.postsApprove)],
        data: {
          kind: 'COMMENT',
          authorName: me_.displayName,
          unitLabel: me_.unitLabel,
          adminLink: '/community/moderation/pending',
        },
        societyId: sid,
      });
      emitModerationChanged(t, sid);
    }
    return (await commentDtos(ctx, s, [c], new Map(), t))[0]!;
  });
}

export async function deleteComment(ctx: Ctx, id: number): Promise<void> {
  const sid = societyIdOf(ctx);
  const me = userIdOf(ctx);
  await sequelize.transaction(async t => {
    const c = await PostComment.findOne({
      where: { id, societyId: sid },
      transaction: t,
      lock: t.LOCK.UPDATE,
    });
    if (!c) throw notFound('Comment not found');
    if (n(c.authorUserId) !== me) {
      // someone else's comment: 404 when the caller cannot see it, else 403
      await loadComment(ctx, id, t);
      throw permissionDenied('Only the author can delete this comment');
    }
    await loadPost(ctx, n(c.postId), t).catch(async () => {
      // the author may still delete a comment on a post they can no longer open (e.g. the post was removed)
      if (!(await Post.findOne({ where: { id: c.postId, societyId: sid }, paranoid: false, transaction: t })))
        throw notFound('Comment not found');
    });
    if (c.status === 'REMOVED') throw invalidState('This comment was removed by a moderator');
    const beforeStatus = c.status;
    const wasPublished = beforeStatus === 'PUBLISHED';
    const at = now();
    await c.update({ status: 'DELETED', updatedBy: me }, { transaction: t });
    await softDelete('post_comments', n(c.id), at, t);
    if (wasPublished) await shiftCommentCounters(c, -1, t);
    await communityAudit(
      ctx,
      {
        action: 'community.comment.deleted',
        entityType: ENTITY.comment,
        entityId: n(c.id),
        before: { status: beforeStatus },
        after: { status: 'DELETED' },
      },
      t,
    );
    if (!wasPublished) emitModerationChanged(t, sid);
  });
}
