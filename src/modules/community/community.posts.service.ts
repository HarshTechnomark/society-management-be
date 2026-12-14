import { Op, literal, type Transaction, type WhereOptions } from 'sequelize';
import { Group, GroupMember, Post, sequelize } from '../../models';
import { addMinutes, now } from '../../lib/clock';
import type { Ctx } from '../../types/context';
import { ValidationError } from '../../utils/errors';
import { ENTITY, FILE_OWNER, LIMITS, PERM, type FilterFlag, type PostCategory } from './community.constants';
import { assertVersion, assertWriter, has, isModerator, societyIdOf, userIdOf } from './community.access';
import { decideEditStatus, decideStatus } from './community.approval';
import { communityAudit } from './community.audit';
import { authorResolver } from './community.authors';
import { invalidState, notFound, permissionDenied } from './community.errors';
import { postDto, postDtos, type PostDto } from './community.feed.dto';
import {
  assertGroupWritable,
  emitModerationChanged,
  emitPostRemoved,
  emitPostUpdated,
  excerpt,
  n,
  postRoom,
  softDelete,
} from './community.feed.common';
import { notifyAfterCommit, toPermission } from './community.notify';
import { cursorPage, decodeCursor, encodeCursor, type CursorPage } from './community.paging';
import { communityPorts } from './community.ports';
import { assertNotDuplicate, consumeRate, duplicateWindowStart } from './community.ratelimit';
import { RT, emitAfterCommit } from './community.realtime';
import { communitySettings, type CommunitySettings } from './community.settings';
import { filterText } from './community.text';
import { visibleTo, visibleToSql } from './community.visibility';

/** Part A posts (8.3-8.5): feed, create, read, author edit and delete. */

const ALIAS = 'Post';
const sortAt = `COALESCE(\`${ALIAS}\`.\`publishedAt\`, \`${ALIAS}\`.\`createdAt\`)`;

/**
 * Scope of a single post read: moderators (`community.posts.view`) see every status; residents see PUBLISHED posts in scope plus their own
 * PENDING_REVIEW and HIDDEN posts (a REMOVED or DELETED post is `404` to residents, 8.5).
 */
export function postScope(ctx: Ctx): WhereOptions {
  if (isModerator(ctx)) return visibleTo(ctx, 'post', { mode: 'moderator' });
  const me = n(userIdOf(ctx));
  return {
    [Op.and]: [
      visibleTo(ctx, 'post', { own: 'any' }),
      literal(`(\`${ALIAS}\`.\`authorUserId\` <> ${me} OR \`${ALIAS}\`.\`status\` <> 'REMOVED')`),
    ],
  } as WhereOptions;
}

/** A post the caller may open (else `404 NOT_FOUND`), optionally locked. */
export async function loadPost(ctx: Ctx, id: number, t?: Transaction, lock = false): Promise<Post> {
  const p = await Post.findOne({
    where: { [Op.and]: [{ id, societyId: societyIdOf(ctx) }, postScope(ctx)] } as WhereOptions,
    transaction: t,
    ...(lock && t ? { lock: t.LOCK.UPDATE } : {}),
  });
  if (!p) throw notFound('Post not found');
  return p;
}

// ------------------------------------------------------------------ 8.3 list
export interface FeedQuery {
  scope: 'FEED' | 'GROUP' | 'MINE';
  groupId?: number;
  category?: PostCategory;
  q?: string;
  status?: 'PUBLISHED' | 'PENDING_REVIEW' | 'HIDDEN' | 'REMOVED';
  cursor?: string;
  limit: number;
}

/** BR-26-5: a group whose posts the caller may read (OPEN and ACTIVE/ARCHIVED, or an ACTIVE member, or a moderator); else `404`. */
async function readableGroup(ctx: Ctx, groupId: number): Promise<Group> {
  const g = await Group.findOne({
    where: { id: groupId, societyId: societyIdOf(ctx), status: { [Op.in]: ['ACTIVE', 'ARCHIVED'] } },
  });
  if (!g) throw notFound('Group not found');
  if (isModerator(ctx) || g.joinPolicy === 'OPEN') return g;
  const m = await GroupMember.count({
    where: { groupId, userId: userIdOf(ctx), status: 'ACTIVE' },
  });
  if (!m) throw notFound('Group not found');
  return g;
}

const ftQuery = (q: string): string => {
  const clean = q.replace(/["'\\()<>~*+@-]/g, ' ').trim();
  return sequelize.escape(`"${clean}"`);
};

export async function listPosts(ctx: Ctx, q: FeedQuery): Promise<CursorPage<PostDto>> {
  const sid = societyIdOf(ctx);
  const me = userIdOf(ctx);
  const s = await communitySettings(sid);
  if (q.status && !has(ctx, PERM.postsView))
    throw new ValidationError([{ field: 'status', message: 'Unknown field' }]);
  if (q.scope === 'GROUP') await readableGroup(ctx, q.groupId!);

  const filters: unknown[] = [{ kind: 'POST' }];
  let scope: WhereOptions;
  if (q.status) scope = visibleTo(ctx, 'post', { mode: 'moderator', statuses: [q.status] });
  else if (q.scope === 'MINE') scope = visibleTo(ctx, 'post', { own: 'any' });
  // moderators see published posts of closed groups and of users they blocked (BR-26-5, BR-26-7, D10)
  else if (isModerator(ctx)) scope = visibleTo(ctx, 'post', { mode: 'moderator', statuses: ['PUBLISHED'] });
  else scope = visibleTo(ctx, 'post');
  if (q.scope === 'FEED') filters.push({ groupId: null });
  if (q.scope === 'GROUP') filters.push({ groupId: q.groupId });
  if (q.scope === 'MINE') filters.push({ authorUserId: me });
  if (q.category) filters.push({ category: q.category });
  if (q.q) filters.push(literal(`MATCH (\`${ALIAS}\`.\`body\`) AGAINST (${ftQuery(q.q)} IN BOOLEAN MODE)`));

  // pinned posts first on the first page of the feed (BR-26-17); they are left out of the date stream
  const pinnedFirst = q.scope === 'FEED' && !q.status && !q.q;
  const cur = decodeCursor(q.cursor);
  let pinned: Post[] = [];
  if (pinnedFirst && !cur)
    pinned = await Post.findAll({
      where: { [Op.and]: [...filters, { isPinned: true }, scope] } as WhereOptions,
      order: [
        ['pinnedAt', 'DESC'],
        ['id', 'DESC'],
      ],
      limit: LIMITS.maxPinned,
    });
  if (pinnedFirst) filters.push({ isPinned: false });
  if (cur) {
    const at = new Date(cur.value);
    if (Number.isNaN(at.getTime()))
      throw new ValidationError([{ field: 'cursor', message: 'This cursor is not valid' }]);
    const v = sequelize.escape(at);
    filters.push(literal(`(${sortAt} < ${v} OR (${sortAt} = ${v} AND \`${ALIAS}\`.\`id\` < ${n(cur.id)}))`));
  }
  const rows = await Post.findAll({
    where: { [Op.and]: [...filters, scope] } as WhereOptions,
    order: [
      [literal(sortAt), 'DESC'],
      ['id', 'DESC'],
    ],
    limit: q.limit + 1,
  });
  const more = rows.length > q.limit;
  const pageRows = rows.slice(0, q.limit);
  const last = pageRows[pageRows.length - 1];
  const next = more && last ? encodeCursor(last.publishedAt ?? last.createdAt, n(last.id)) : null;
  return cursorPage(await postDtos(ctx, s, [...pinned, ...pageRows]), next);
}

// ------------------------------------------------------------------ 8.4 create
export interface PostCreateInput {
  body: string;
  category: PostCategory;
  groupId?: number;
  unitId?: number;
  photoFileIds: number[];
}

/** Notifications of a new or re-held post (8.4): held → approvers; SAFETY_ALERT published → `community.posts.edit` holders. */
async function notifyPostState(
  ctx: Ctx,
  s: CommunitySettings,
  p: Post,
  t: Transaction,
  o: { wasPublished: boolean },
): Promise<void> {
  const sid = n(p.societyId);
  const author = (
    await authorResolver(ctx, s, { moderatorView: true, t }).load([
      { userId: n(p.authorUserId), unitId: n(p.authorUnitId) },
    ])
  ).get(n(p.authorUserId), n(p.authorUnitId));
  if (p.status === 'PENDING_REVIEW') {
    notifyAfterCommit(t, {
      templateKey: 'community.post_pending_review',
      recipients: [toPermission(PERM.postsApprove)],
      data: {
        kind: 'POST',
        authorName: author.displayName,
        unitLabel: author.unitLabel,
        adminLink: '/community/moderation/pending',
      },
      societyId: sid,
    });
    emitModerationChanged(t, sid);
  }
  if (p.status === 'PUBLISHED' && !o.wasPublished && p.category === 'SAFETY_ALERT')
    notifyAfterCommit(t, {
      templateKey: 'community.safety_alert_posted',
      recipients: [toPermission(PERM.postsEdit)],
      data: {
        authorName: author.displayName,
        excerpt: excerpt(p.body),
        postId: n(p.id),
        adminLink: `/community/posts/${n(p.id)}`,
      },
      societyId: sid,
    });
}

export async function createPost(ctx: Ctx, b: PostCreateInput): Promise<PostDto & { held: boolean }> {
  const sid = societyIdOf(ctx);
  const me = userIdOf(ctx);
  const s = await communitySettings(sid);
  return sequelize.transaction(async t => {
    const { unitId } = await assertWriter(ctx, { settings: s, unitId: b.unitId, start: true, t });
    if (b.groupId) await assertGroupWritable(ctx, b.groupId, t);
    const f = filterText(b.body, { blockedWords: s.blockedWords, maskPhoneNumbers: s.maskPhoneNumbers });
    const recent = await Post.findAll({
      where: { societyId: sid, authorUserId: me, createdAt: { [Op.gte]: duplicateWindowStart() } },
      attributes: ['body'],
      paranoid: false,
      transaction: t,
    });
    assertNotDuplicate(
      f.text,
      recent.map(r => r.body),
    );
    const d = await decideStatus(ctx, {
      target: 'POST',
      settings: s,
      societyWordHit: f.societyWordHit,
      category: b.category,
      t,
    });
    await consumeRate(ctx, 'post', s);
    const post = await Post.create(
      {
        societyId: sid,
        groupId: b.groupId ?? null,
        kind: 'POST',
        category: b.category,
        authorUserId: me,
        authorUnitId: unitId,
        body: f.text,
        photoFileIds: b.photoFileIds,
        filterFlags: f.flags,
        status: d.status as Post['status'],
        statusReason: d.statusReason,
        publishedAt: d.held ? null : now(),
        createdBy: me,
        updatedBy: me,
      },
      { transaction: t },
    );
    if (b.photoFileIds.length)
      await communityPorts().files.link(ctx, b.photoFileIds, FILE_OWNER.post, n(post.id), t);
    await communityAudit(
      ctx,
      {
        action: 'community.post.created',
        entityType: ENTITY.post,
        entityId: n(post.id),
        after: {
          status: post.status,
          statusReason: post.statusReason ?? null,
          category: post.category,
          groupId: post.groupId ?? null,
          photoFileIds: b.photoFileIds,
          filterFlags: f.flags,
          body: f.text,
        },
      },
      t,
    );
    if (!d.held)
      emitAfterCommit(t, postRoom(post), RT.postCreated, {
        postId: n(post.id),
        kind: post.kind,
        category: post.category,
      });
    await notifyPostState(ctx, s, post, t, { wasPublished: false });
    return { ...(await postDto(ctx, s, post, t)), held: d.held };
  });
}

// ------------------------------------------------------------------ 8.5 read, edit, delete
export async function getPost(ctx: Ctx, id: number): Promise<PostDto> {
  const s = await communitySettings(societyIdOf(ctx));
  return postDto(ctx, s, await loadPost(ctx, id));
}

export interface PostPatchInput {
  version: number;
  body?: string;
  category?: PostCategory;
  photoFileIds?: number[];
  notifyOnComments?: boolean;
}

const sameIds = (a: readonly number[], b: readonly number[]) =>
  a.length === b.length && a.every((x, i) => n(x) === n(b[i]));

/** Author post for an edit or delete: out of scope `404`, someone else's post `403` (8.5). */
async function ownPost(ctx: Ctx, id: number, t: Transaction): Promise<Post> {
  const p = await Post.findOne({
    where: {
      [Op.and]: [{ id, societyId: societyIdOf(ctx) }, visibleTo(ctx, 'post', { own: 'any' })],
    } as WhereOptions,
    transaction: t,
    lock: t.LOCK.UPDATE,
  });
  if (!p) throw notFound('Post not found');
  if (n(p.authorUserId) !== userIdOf(ctx)) throw permissionDenied('Only the author can change this post');
  return p;
}

export async function updatePost(ctx: Ctx, id: number, b: PostPatchInput): Promise<PostDto> {
  const sid = societyIdOf(ctx);
  const me = userIdOf(ctx);
  const s = await communitySettings(sid);
  return sequelize.transaction(async t => {
    const p = await ownPost(ctx, id, t);
    assertVersion(p, b.version);
    await assertWriter(ctx, { settings: s, t });
    if (!['PUBLISHED', 'PENDING_REVIEW'].includes(p.status))
      throw invalidState('This post cannot be edited now');
    const content = b.body !== undefined || b.category !== undefined || b.photoFileIds !== undefined;
    const base = p.publishedAt ?? p.createdAt;
    if (content && addMinutes(base, LIMITS.editWindowHours * 60) < now())
      throw invalidState('Posts can be edited for 24 hours only');

    const before: Record<string, unknown> = {};
    const after: Record<string, unknown> = {};
    const set = (k: string, from: unknown, to: unknown) => {
      before[k] = from;
      after[k] = to;
    };
    const oldPhotos = (p.photoFileIds ?? []).map(n);
    let text = p.body;
    let flags: FilterFlag[] = (p.filterFlags ?? []) as FilterFlag[];
    let wordHit = false;
    if (b.body !== undefined) {
      const f = filterText(b.body, { blockedWords: s.blockedWords, maskPhoneNumbers: s.maskPhoneNumbers });
      text = f.text;
      flags = f.flags;
      wordHit = f.societyWordHit;
    }
    const photos = b.photoFileIds ?? oldPhotos;
    if (!text && !photos.length)
      throw new ValidationError([{ field: 'body', message: 'Write something or add a photo' }]);
    const textChanged = b.body !== undefined && text !== p.body;
    const photosChanged = b.photoFileIds !== undefined && !sameIds(photos, oldPhotos);
    if (textChanged) set('body', p.body, text);
    if (b.body !== undefined && JSON.stringify(flags) !== JSON.stringify(p.filterFlags ?? []))
      set('filterFlags', p.filterFlags ?? [], flags);
    if (photosChanged) set('photoFileIds', oldPhotos, photos);
    if (b.category !== undefined && b.category !== p.category) set('category', p.category, b.category);
    if (b.notifyOnComments !== undefined && b.notifyOnComments !== !!p.notifyOnComments)
      set('notifyOnComments', !!p.notifyOnComments, b.notifyOnComments);

    const wasPublished = p.status === 'PUBLISHED';
    if (wasPublished) {
      const d = decideEditStatus(ctx, {
        target: 'POST',
        settings: s,
        societyWordHit: wordHit,
        contentChanged: textChanged || photosChanged,
      });
      if (d) {
        set('status', p.status, d.status);
        set('statusReason', p.statusReason ?? null, d.statusReason);
      }
    } else if (wordHit && p.statusReason !== 'SOCIETY_WORD') {
      set('statusReason', p.statusReason ?? null, 'SOCIETY_WORD');
    }
    if (!Object.keys(after).length) return postDto(ctx, s, p, t);

    if (photosChanged) await communityPorts().files.replace(ctx, photos, FILE_OWNER.post, n(p.id), t);
    const fields = Object.keys(after).filter(k => k !== 'notifyOnComments');
    await p.update(
      {
        ...(after as Partial<Post>),
        ...(fields.length ? { editedAt: now() } : {}),
        version: n(p.version) + 1,
        updatedBy: me,
      },
      { transaction: t },
    );
    await communityAudit(
      ctx,
      { action: 'community.post.updated', entityType: ENTITY.post, entityId: n(p.id), before, after },
      t,
    );
    if (fields.length) {
      if (wasPublished && p.status === 'PENDING_REVIEW') {
        emitPostRemoved(t, p);
        await notifyPostState(ctx, s, p, t, { wasPublished });
      } else if (p.status === 'PUBLISHED') emitPostUpdated(t, p);
    }
    return postDto(ctx, s, p, t);
  });
}

export async function deletePost(ctx: Ctx, id: number): Promise<void> {
  const me = userIdOf(ctx);
  await sequelize.transaction(async t => {
    const p = await ownPost(ctx, id, t);
    if (!['PUBLISHED', 'PENDING_REVIEW', 'HIDDEN'].includes(p.status))
      throw invalidState('This post cannot be deleted');
    const before = { status: p.status, isPinned: !!p.isPinned };
    const at = now();
    await p.update(
      {
        status: 'DELETED',
        isPinned: false,
        pinnedAt: null,
        pinnedBy: null,
        version: n(p.version) + 1,
        updatedBy: me,
      },
      { transaction: t },
    );
    await softDelete('posts', n(p.id), at, t);
    await communityAudit(
      ctx,
      {
        action: 'community.post.deleted',
        entityType: ENTITY.post,
        entityId: n(p.id),
        before,
        after: { status: 'DELETED' },
      },
      t,
    );
    emitPostRemoved(t, p);
    if (before.status === 'PENDING_REVIEW') emitModerationChanged(t, n(p.societyId));
  });
}

/** Raw SQL fragment of the post scope (used by the comment and report services). */
export const postScopeSql = (ctx: Ctx, alias: string): string =>
  isModerator(ctx)
    ? visibleToSql(ctx, 'post', { mode: 'moderator', alias })
    : visibleToSql(ctx, 'post', { alias });
