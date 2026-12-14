import { Op } from 'sequelize';
import { EventRsvp, Post, PostReaction, sequelize } from '../../models';
import { now } from '../../lib/clock';
import type { Ctx } from '../../types/context';
import { ENTITY, ERR, LIMITS, PERM } from './community.constants';
import { assertWriter, has, isModerator, societyIdOf, userIdOf } from './community.access';
import { decideStatus } from './community.approval';
import { communityAudit } from './community.audit';
import { authorResolver, type AuthorDto } from './community.authors';
import { communityError } from './community.errors';
import { notifyAfterCommit, toPermission } from './community.notify';
import { cursorPage, decodeCursor, encodeCursor } from './community.paging';
import { communityPorts, photoDtos } from './community.ports';
import { assertNotDuplicate, consumeRate, duplicateWindowStart } from './community.ratelimit';
import { emitAfterCommit, ROOM, RT } from './community.realtime';
import { communitySettings, type CommunitySettings } from './community.settings';
import { filterText } from './community.text';
import { visibleTo } from './community.visibility';
import { galleryOpen } from './community.events.dto';
import { visibleEvent } from './community.events.shared';

/**
 * PART B: event photo gallery (8.19, BR-26-40). Gallery posts are `posts` rows of kind EVENT_PHOTO with `eventId`; they follow the post
 * filters, reports and moderation of part A but never appear in the society feed. The PostDto here follows README 3.3 exactly (part A owns
 * the feed's builder; this one only serves EVENT_PHOTO rows).
 */
export interface GalleryPostDto {
  id: number;
  kind: string;
  category: string;
  groupId: number | null;
  eventId: number | null;
  author: AuthorDto;
  body: string;
  filterFlags: string[];
  photos: { fileId: number; url: string; expiresAt: string }[];
  status: string;
  isPinned: boolean;
  commentsLocked: boolean;
  commentCount: number;
  reactionCount: number;
  myReaction: string | null;
  publishedAt: string | null;
  editedAt: string | null;
  version: number;
  notifyOnComments?: boolean;
  statusReason?: string | null;
  moderationNote?: string | null;
  openReportCount?: number;
  authorUserId?: number;
  held?: boolean;
}

const iso = (d: Date | null | undefined) => (d ? new Date(d).toISOString() : null);

export async function galleryPostDtos(
  ctx: Ctx,
  s: CommunitySettings,
  rows: Post[],
): Promise<GalleryPostDto[]> {
  if (!rows.length) return [];
  const me = ctx.user?.id ?? 0;
  const mod = isModerator(ctx);
  const authors = await authorResolver(ctx, s).load(
    rows.map(p => ({ userId: Number(p.authorUserId), unitId: Number(p.authorUnitId) })),
  );
  const reactions = await PostReaction.findAll({
    where: { postId: { [Op.in]: rows.map(p => p.id) }, userId: me },
    attributes: ['postId', 'reaction'],
  });
  const mine = new Map(reactions.map(r => [Number(r.postId), r.reaction]));
  const out: GalleryPostDto[] = [];
  for (const p of rows) {
    const own = Number(p.authorUserId) === me;
    const dto: GalleryPostDto = {
      id: Number(p.id),
      kind: p.kind,
      category: p.category,
      groupId: p.groupId ? Number(p.groupId) : null,
      eventId: p.eventId ? Number(p.eventId) : null,
      author: authors.get(Number(p.authorUserId), Number(p.authorUnitId)),
      body: p.body ?? '',
      filterFlags: [...(p.filterFlags ?? [])],
      photos: await photoDtos(p.photoFileIds ?? []),
      status: p.status,
      isPinned: Boolean(p.isPinned),
      commentsLocked: Boolean(p.commentsLocked),
      commentCount: Number(p.commentCount),
      reactionCount: Number(p.reactionCount),
      myReaction: mine.get(Number(p.id)) ?? null,
      publishedAt: iso(p.publishedAt),
      editedAt: iso(p.editedAt),
      version: Number(p.version),
    };
    if (own) dto.notifyOnComments = Boolean(p.notifyOnComments);
    if (own || mod) dto.statusReason = p.statusReason ?? null;
    if (mod) {
      dto.moderationNote = p.moderationNote ?? null;
      dto.openReportCount = Number(p.openReportCount);
      dto.authorUserId = Number(p.authorUserId);
    }
    out.push(dto);
  }
  return out;
}

/** GET /community/events/:id/photos: PUBLISHED gallery posts, newest first, with the block and report-hide filters (cursor). */
export async function listPhotos(ctx: Ctx, eventId: number, q: { cursor?: string; limit: number }) {
  const e = await visibleEvent(ctx, eventId);
  const c = decodeCursor(q.cursor);
  const filters: Record<string | symbol, unknown>[] = [
    { eventId: e.id, kind: 'EVENT_PHOTO', status: 'PUBLISHED' },
  ];
  if (c) {
    const at = new Date(c.value);
    filters.push({
      [Op.or]: [{ publishedAt: { [Op.lt]: at } }, { publishedAt: at, id: { [Op.lt]: c.id } }],
    });
  }
  const rows = await Post.findAll({
    where: { [Op.and]: [...filters, visibleTo(ctx, 'post', { statuses: ['PUBLISHED'] })] },
    order: [
      ['publishedAt', 'DESC'],
      ['id', 'DESC'],
    ],
    limit: q.limit + 1,
  });
  const more = rows.length > q.limit;
  const items = rows.slice(0, q.limit);
  const last = items[items.length - 1];
  const s = await communitySettings(societyIdOf(ctx));
  return cursorPage(
    await galleryPostDtos(ctx, s, items),
    more && last ? encodeCursor(last.publishedAt ?? last.createdAt, Number(last.id)) : null,
  );
}

/** POST /community/events/:id/photos (BR-26-40). */
export async function addPhotos(
  ctx: Ctx,
  eventId: number,
  b: { photoFileIds: number[]; caption?: string },
): Promise<GalleryPostDto> {
  const sid = societyIdOf(ctx);
  const me = userIdOf(ctx);
  const s = await communitySettings(sid);
  const { post, held } = await sequelize.transaction(async t => {
    const e = await visibleEvent(ctx, eventId, { t, lock: true });
    if (!galleryOpen(e, s)) throw communityError(ERR.galleryClosed);
    const { unitId } = await assertWriter(ctx, { settings: s, start: true, t });
    const organiser = Number(e.organiserUserId) === me;
    if (!organiser && !has(ctx, PERM.eventsView)) {
      const going = await EventRsvp.count({
        where: { eventId: e.id, userId: me, status: 'GOING' },
        transaction: t,
      });
      if (!going) throw communityError(ERR.eventRsvpRequired);
    }
    // BR-26-40 cap: live gallery posts only (a rejected, removed or deleted photo post frees its slot)
    const total = await Post.count({
      where: {
        eventId: e.id,
        kind: 'EVENT_PHOTO',
        status: { [Op.in]: ['PENDING_REVIEW', 'PUBLISHED', 'HIDDEN'] },
      },
      transaction: t,
    });
    if (total >= LIMITS.galleryPostsPerEvent) throw communityError(ERR.galleryClosed, 'This gallery is full');
    const f = filterText(b.caption ?? '', {
      blockedWords: s.blockedWords,
      maskPhoneNumbers: s.maskPhoneNumbers,
      field: 'caption',
    });
    const recent = await Post.findAll({
      where: { societyId: sid, authorUserId: me, createdAt: { [Op.gte]: duplicateWindowStart() } },
      attributes: ['body'],
      transaction: t,
    });
    assertNotDuplicate(
      f.text,
      recent.map(r => r.body ?? ''),
    );
    const d = await decideStatus(ctx, {
      target: 'EVENT_PHOTO',
      settings: s,
      societyWordHit: f.societyWordHit,
      t,
    });
    await consumeRate(ctx, 'post', s);
    const at = now();
    const post = await Post.create(
      {
        societyId: sid,
        groupId: null,
        eventId: Number(e.id),
        kind: 'EVENT_PHOTO',
        category: 'GENERAL',
        authorUserId: me,
        authorUnitId: unitId,
        body: f.text,
        photoFileIds: b.photoFileIds,
        filterFlags: f.flags,
        status: d.status as 'PUBLISHED' | 'PENDING_REVIEW',
        statusReason: d.statusReason,
        publishedAt: d.held ? null : at,
        createdBy: me,
        updatedBy: me,
      },
      { transaction: t },
    );
    await communityPorts().files.link(ctx, b.photoFileIds, 'post', Number(post.id), t);
    await communityAudit(
      ctx,
      {
        action: 'community.post.created',
        entityType: ENTITY.post,
        entityId: Number(post.id),
        after: {
          kind: 'EVENT_PHOTO',
          eventId: Number(e.id),
          status: post.status,
          body: post.body,
          photoFileIds: b.photoFileIds,
          filterFlags: f.flags,
        },
      },
      t,
    );
    if (d.held)
      notifyAfterCommit(t, {
        templateKey: 'community.post_pending_review',
        recipients: [toPermission(PERM.postsApprove)],
        data: { kind: 'EVENT_PHOTO', postId: Number(post.id), adminLink: '/community/moderation/pending' },
        societyId: sid,
      });
    else
      emitAfterCommit(t, ROOM.community(sid), RT.postCreated, {
        postId: Number(post.id),
        kind: 'EVENT_PHOTO',
        category: 'GENERAL',
      });
    return { post, held: d.held };
  });
  const dto = (await galleryPostDtos(ctx, s, [post]))[0]!;
  return { ...dto, held };
}
