import { Op, type Transaction } from 'sequelize';
import { PostComment, PostReaction, type Post } from '../../models';
import type { Ctx } from '../../types/context';
import type { FilterFlag, Reaction } from './community.constants';
import { isModerator } from './community.access';
import { authorResolver, type AuthorDto } from './community.authors';
import { photoDtos } from './community.ports';
import { visibleTo } from './community.visibility';
import type { CommunitySettings } from './community.settings';

/**
 * Part A DTOs (README 3.3, 3.4). Keys marked "only for ..." in the README are ABSENT for other callers; every other key is always present.
 * Call these only for rows that already passed the visibility scope (photos are signed here, BR-26-60).
 */
/**
 * Coordinator decision (README D18): posts and comments carry the author's user id for every viewer, so a resident can block from a post or
 * a comment (8.9 is keyed by user id). Null only for "Former resident".
 */
export type FeedAuthorDto = AuthorDto & { userId: number | null };
const withId = (a: AuthorDto, userId: number): FeedAuthorDto => ({
  ...a,
  userId: a.former && !a.isMe ? null : userId,
});

export interface PostDto {
  id: number;
  kind: string;
  category: string;
  groupId: number | null;
  eventId: number | null;
  author: FeedAuthorDto;
  body: string;
  filterFlags: FilterFlag[];
  photos: { fileId: number; url: string; expiresAt: string }[];
  status: string;
  isPinned: boolean;
  commentsLocked: boolean;
  commentCount: number;
  reactionCount: number;
  myReaction: Reaction | null;
  publishedAt: string | null;
  editedAt: string | null;
  version: number;
  notifyOnComments?: boolean;
  statusReason?: string | null;
  moderationNote?: string | null;
  openReportCount?: number;
  authorUserId?: number;
}

export interface CommentDto {
  id: number;
  postId: number;
  parentCommentId: number | null;
  author: FeedAuthorDto | null;
  body: string;
  status: string;
  filterFlags: FilterFlag[];
  replyCount: number;
  reactionCount: number;
  myReaction: Reaction | null;
  createdAt: string;
  removed: boolean;
  replies: CommentDto[];
}

const iso = (d: Date | null | undefined): string | null => (d ? new Date(d).toISOString() : null);
const arr = <T>(v: unknown): T[] =>
  Array.isArray(v) ? (v as T[]) : typeof v === 'string' ? JSON.parse(v) : [];

/** My reactions on a set of posts or comments. */
async function myReactions(
  ctx: Ctx,
  col: 'postId' | 'commentId',
  ids: number[],
  t?: Transaction,
): Promise<Map<number, Reaction>> {
  if (!ids.length || !ctx.user) return new Map();
  const rows = await PostReaction.findAll({
    where: { [col]: { [Op.in]: ids }, userId: ctx.user.id },
    attributes: [col, 'reaction'],
    transaction: t,
  });
  return new Map(rows.map(r => [Number(r[col]), r.reaction]));
}

/**
 * Comment counts as the caller's comment list shows them (browser test LOW-6): a resident does not count comments of users they blocked
 * or comments they reported (the same `visibleTo` scope as the list). Moderators and posts without comments keep the stored counter.
 */
async function visibleCommentCounts(
  ctx: Ctx,
  posts: Post[],
  t?: Transaction,
): Promise<Map<number, number> | null> {
  if (isModerator(ctx) || !ctx.user) return null;
  const ids = posts.filter(p => Number(p.commentCount ?? 0) > 0).map(p => Number(p.id));
  if (!ids.length) return null;
  const rows = (await PostComment.count({
    where: { [Op.and]: [{ postId: { [Op.in]: ids } }, visibleTo(ctx, 'comment', { own: 'none' })] },
    group: ['postId'],
    transaction: t,
  })) as unknown as { postId: number; count: number }[];
  const out = new Map<number, number>(ids.map(id => [id, 0]));
  for (const r of rows) out.set(Number(r.postId), Number(r.count));
  return out;
}

export async function postDtos(
  ctx: Ctx,
  s: Pick<CommunitySettings, 'showFlatLabel'>,
  posts: Post[],
  t?: Transaction,
): Promise<PostDto[]> {
  if (!posts.length) return [];
  const book = await authorResolver(ctx, s, { t }).load(
    posts.map(p => ({ userId: Number(p.authorUserId), unitId: Number(p.authorUnitId) })),
  );
  const mine = await myReactions(
    ctx,
    'postId',
    posts.map(p => Number(p.id)),
    t,
  );
  const mod = isModerator(ctx);
  const me = ctx.user?.id;
  const counts = await visibleCommentCounts(ctx, posts, t);
  const out: PostDto[] = [];
  for (const p of posts) {
    const isAuthor = Number(p.authorUserId) === me;
    const dto: PostDto = {
      id: Number(p.id),
      kind: p.kind,
      category: p.category,
      groupId: p.groupId ? Number(p.groupId) : null,
      eventId: p.eventId ? Number(p.eventId) : null,
      author: withId(book.get(Number(p.authorUserId), Number(p.authorUnitId)), Number(p.authorUserId)),
      body: p.body ?? '',
      filterFlags: arr<FilterFlag>(p.filterFlags),
      photos: await photoDtos(arr<number>(p.photoFileIds)),
      status: p.status,
      isPinned: !!p.isPinned,
      commentsLocked: !!p.commentsLocked,
      commentCount: counts?.get(Number(p.id)) ?? Number(p.commentCount ?? 0),
      reactionCount: Number(p.reactionCount ?? 0),
      myReaction: mine.get(Number(p.id)) ?? null,
      publishedAt: iso(p.publishedAt),
      editedAt: iso(p.editedAt),
      version: Number(p.version),
    };
    if (isAuthor) dto.notifyOnComments = !!p.notifyOnComments;
    if (isAuthor || mod) dto.statusReason = p.statusReason ?? null;
    if (mod) {
      dto.moderationNote = p.moderationNote ?? null;
      dto.openReportCount = Number(p.openReportCount ?? 0);
      dto.authorUserId = Number(p.authorUserId);
    }
    out.push(dto);
  }
  return out;
}

export async function postDto(
  ctx: Ctx,
  s: Pick<CommunitySettings, 'showFlatLabel'>,
  p: Post,
  t?: Transaction,
): Promise<PostDto> {
  return (await postDtos(ctx, s, [p], t))[0]!;
}

/** A REMOVED or DELETED comment (README 3.4 "removed" shape): no author, no text. */
const isGone = (c: PostComment) => c.status === 'REMOVED' || c.status === 'DELETED' || !!c.deletedAt;

/**
 * Comment DTOs. `replies` maps a parent id to its (already visible) replies; parents without an entry get `[]`. A removed parent keeps its
 * replies and `replyCount` but shows no author or text.
 */
export async function commentDtos(
  ctx: Ctx,
  s: Pick<CommunitySettings, 'showFlatLabel'>,
  comments: PostComment[],
  replies: Map<number, PostComment[]> = new Map(),
  t?: Transaction,
): Promise<CommentDto[]> {
  if (!comments.length) return [];
  const all = [...comments, ...[...replies.values()].flat()];
  const book = await authorResolver(ctx, s, { t }).load(
    all.map(c => ({ userId: Number(c.authorUserId), unitId: Number(c.authorUnitId) })),
  );
  const mine = await myReactions(
    ctx,
    'commentId',
    all.map(c => Number(c.id)),
    t,
  );
  const one = (c: PostComment, kids: CommentDto[]): CommentDto => {
    const gone = isGone(c);
    return {
      id: Number(c.id),
      postId: Number(c.postId),
      parentCommentId: c.parentCommentId ? Number(c.parentCommentId) : null,
      author: gone
        ? null
        : withId(book.get(Number(c.authorUserId), Number(c.authorUnitId)), Number(c.authorUserId)),
      body: gone ? '' : c.body,
      status: gone ? 'REMOVED' : c.status,
      filterFlags: gone ? [] : arr<FilterFlag>(c.filterFlags),
      replyCount: Number(c.replyCount ?? 0),
      reactionCount: gone ? 0 : Number(c.reactionCount ?? 0),
      myReaction: gone ? null : (mine.get(Number(c.id)) ?? null),
      createdAt: new Date(c.createdAt).toISOString(),
      removed: gone,
      replies: kids,
    };
  };
  return comments.map(c =>
    one(
      c,
      (replies.get(Number(c.id)) ?? []).map(r => one(r, [])),
    ),
  );
}
