import { Op, literal, type Transaction, type WhereOptions } from 'sequelize';
import { Group, LostFoundItem, MarketplaceListing, Post, PostComment, PostReport } from '../../models';
import { now } from '../../lib/clock';
import type { Ctx } from '../../types/context';
import { ENTITY, type ReportTarget } from './community.constants';
import { isModerator, societyIdOf, userIdOf } from './community.access';
import { communityAudit } from './community.audit';
import { n, shiftCommentCounters } from './community.feed.common';
import { ROOM, RT, emitAfterCommit } from './community.realtime';
import { PUBLIC_STATUSES, visibleToSql, type VisibleKind } from './community.visibility';
import { postScopeSql } from './community.posts.service';

/**
 * Part A: the moderated targets of reports and moderation actions (8.8, 8.11) behind one table, so reports, auto-hide, actions and dismiss
 * change posts, comments, listings, lost and found items and groups the same way. Moderation changes only the status columns of the
 * listing, lost and found and group tables (README 7, part A).
 */
export type TargetRow = Post | PostComment | MarketplaceListing | LostFoundItem | Group;
export type PathType = 'posts' | 'comments' | 'listings' | 'lost-found' | 'groups';

export interface TargetSpec {
  path: PathType;
  report: ReportTarget | null;
  /** `<type>` of `community.<type>.<verb>` (9.3). */
  audit: string;
  entity: string;
  kind: VisibleKind;
  alias: string;
  model: { findOne: (o: object) => Promise<TargetRow | null> };
  owner: (r: TargetRow) => number | null;
  ownerUnit: (r: TargetRow) => number | null;
  /** Text for previews (first 200 characters). */
  text: (r: TargetRow) => string;
  photos: (r: TargetRow) => number;
  versioned: boolean;
  /** Status of a visible, "open" row (PUBLISHED, ACTIVE, OPEN...) that a hide may start from. */
  hideFrom: readonly string[];
  /** Status after a restore when no `statusBeforeHide` is stored. */
  restoreTo: string;
  hasBeforeHide: boolean;
  approveTo: string;
}

const arrLen = (v: unknown) =>
  Array.isArray(v) ? v.length : typeof v === 'string' ? JSON.parse(v).length : 0;
const any = (r: TargetRow) => r as unknown as Record<string, unknown>;

export const TARGETS: Record<PathType, TargetSpec> = {
  posts: {
    path: 'posts',
    report: 'POST',
    audit: 'post',
    entity: ENTITY.post,
    kind: 'post',
    alias: 'Post',
    model: Post as never,
    owner: r => n(any(r).authorUserId),
    ownerUnit: r => n(any(r).authorUnitId),
    text: r => String(any(r).body ?? ''),
    photos: r => arrLen(any(r).photoFileIds),
    versioned: true,
    hideFrom: ['PUBLISHED'],
    restoreTo: 'PUBLISHED',
    hasBeforeHide: false,
    approveTo: 'PUBLISHED',
  },
  comments: {
    path: 'comments',
    report: 'COMMENT',
    audit: 'comment',
    entity: ENTITY.comment,
    kind: 'comment',
    alias: 'PostComment',
    model: PostComment as never,
    owner: r => n(any(r).authorUserId),
    ownerUnit: r => n(any(r).authorUnitId),
    text: r => String(any(r).body ?? ''),
    photos: () => 0,
    versioned: false,
    hideFrom: ['PUBLISHED'],
    restoreTo: 'PUBLISHED',
    hasBeforeHide: false,
    approveTo: 'PUBLISHED',
  },
  listings: {
    path: 'listings',
    report: 'LISTING',
    audit: 'listing',
    entity: ENTITY.listing,
    kind: 'listing',
    alias: 'MarketplaceListing',
    model: MarketplaceListing as never,
    owner: r => n(any(r).sellerUserId),
    ownerUnit: r => n(any(r).sellerUnitId),
    text: r => String(any(r).title ?? ''),
    photos: r => arrLen(any(r).photoFileIds),
    versioned: true,
    hideFrom: ['ACTIVE'],
    restoreTo: 'ACTIVE',
    hasBeforeHide: true,
    approveTo: 'ACTIVE',
  },
  'lost-found': {
    path: 'lost-found',
    report: 'LOST_FOUND',
    audit: 'lost_found',
    entity: ENTITY.lostFound,
    kind: 'lostFound',
    alias: 'LostFoundItem',
    model: LostFoundItem as never,
    owner: r => n(any(r).reporterUserId),
    ownerUnit: r => n(any(r).reporterUnitId),
    text: r => String(any(r).title ?? ''),
    photos: r => arrLen(any(r).photoFileIds),
    versioned: true,
    hideFrom: ['OPEN', 'CLAIM_PENDING', 'CLAIM_ACCEPTED'],
    restoreTo: 'OPEN',
    hasBeforeHide: true,
    approveTo: 'OPEN',
  },
  groups: {
    path: 'groups',
    report: null,
    audit: 'group',
    entity: ENTITY.group,
    kind: 'group',
    alias: 'Group',
    model: Group as never,
    owner: r => (any(r).createdBy ? n(any(r).createdBy) : null),
    ownerUnit: () => null,
    text: r => String(any(r).name ?? ''),
    photos: () => 0,
    versioned: true,
    hideFrom: [],
    restoreTo: 'ACTIVE',
    hasBeforeHide: false,
    approveTo: 'ACTIVE',
  },
};
export const BY_REPORT: Record<Exclude<ReportTarget, 'USER'>, TargetSpec> = {
  POST: TARGETS.posts,
  COMMENT: TARGETS.comments,
  LISTING: TARGETS.listings,
  LOST_FOUND: TARGETS['lost-found'],
};

/** A target row of the society by id (moderator view: any status, not soft deleted), locked when `t` is given. */
export async function lockTarget(
  ctx: Ctx,
  spec: TargetSpec,
  id: number,
  t: Transaction,
): Promise<TargetRow | null> {
  return spec.model.findOne({
    where: { id, societyId: societyIdOf(ctx) },
    transaction: t,
    lock: t.LOCK.UPDATE,
  });
}

/**
 * A target the caller may see as a reporter (8.8 "an item visible to the caller"), including the caller's own rows (so a self report is
 * `422 COMMUNITY_SELF_ACTION`, not 404). HIDDEN rows in scope count too, so a report that arrives after the auto-hide is stored (14,
 * "fifth distinct flat"). Comments also need their post in scope.
 */
export async function lockVisibleTarget(
  ctx: Ctx,
  spec: TargetSpec,
  id: number,
  t: Transaction,
): Promise<TargetRow | null> {
  const mod = isModerator(ctx);
  const me = n(userIdOf(ctx));
  const scope = mod
    ? visibleToSql(ctx, spec.kind, { mode: 'moderator', alias: spec.alias })
    : `((${visibleToSql(ctx, spec.kind, { alias: spec.alias, statuses: [...PUBLIC_STATUSES[spec.kind], 'HIDDEN'] })}) OR \`${spec.alias}\`.\`${ownerCol(spec)}\` = ${me})`;
  const row = await spec.model.findOne({
    where: { [Op.and]: [{ id, societyId: societyIdOf(ctx) }, literal(scope)] } as WhereOptions,
    transaction: t,
    lock: t.LOCK.UPDATE,
  });
  if (row && spec.path === 'comments') {
    const postOk = await Post.findOne({
      where: {
        [Op.and]: [{ id: (row as PostComment).postId }, literal(postScopeSql(ctx, 'Post'))],
      } as WhereOptions,
      transaction: t,
    });
    if (!postOk && n((row as PostComment).authorUserId) !== me) return null;
  }
  return row;
}
const ownerCol = (s: TargetSpec): string =>
  ({
    posts: 'authorUserId',
    comments: 'authorUserId',
    listings: 'sellerUserId',
    'lost-found': 'reporterUserId',
    groups: 'createdBy',
  })[s.path];

/** OPEN REPORT rows of a target become UPHELD or DISMISSED (BR-26-24); `openReportCount` drops to 0. Returns the number changed. */
export async function resolveReports(
  ctx: Ctx,
  spec: TargetSpec | null,
  reportTarget: ReportTarget,
  targetId: number,
  status: 'UPHELD' | 'DISMISSED',
  t: Transaction,
  note: string | null = null,
): Promise<number> {
  const [count] = await PostReport.update(
    {
      status,
      resolvedBy: ctx.user?.id ?? null,
      resolvedAt: now(),
      resolutionNote: note,
      version: literal('version + 1') as never,
      updatedBy: ctx.user?.id ?? null,
    },
    {
      where: {
        societyId: societyIdOf(ctx),
        kind: 'REPORT',
        status: 'OPEN',
        targetType: reportTarget,
        targetId,
      },
      transaction: t,
    },
  );
  if (spec && spec.path !== 'groups')
    await (spec.model as unknown as typeof Post).update(
      { openReportCount: 0 },
      { where: { id: targetId }, transaction: t, paranoid: false },
    );
  return count;
}

/** Emits the change of a target to the 9.4 rooms (ids and states only). */
export function emitTargetChanged(t: Transaction, spec: TargetSpec, row: TargetRow, removed = false): void {
  const r = any(row);
  const sid = n(r.societyId);
  if (spec.path === 'posts') {
    const room = r.groupId ? ROOM.group(n(r.groupId)) : ROOM.community(sid);
    if (removed || r.status !== 'PUBLISHED') emitAfterCommit(t, room, RT.postRemoved, { postId: n(r.id) });
    else
      emitAfterCommit(t, room, RT.postUpdated, {
        postId: n(r.id),
        status: String(r.status),
        isPinned: !!r.isPinned,
        commentsLocked: !!r.commentsLocked,
      });
  } else if (spec.path === 'listings')
    emitAfterCommit(t, ROOM.community(sid), RT.listingChanged, {
      listingId: n(r.id),
      status: String(r.status),
    });
  else if (spec.path === 'lost-found')
    emitAfterCommit(t, ROOM.community(sid), RT.lostFoundChanged, {
      itemId: n(r.id),
      status: String(r.status),
    });
  else if (spec.path === 'groups')
    emitAfterCommit(t, ROOM.group(n(r.id)), RT.groupChanged, {
      groupId: n(r.id),
      status: String(r.status),
      memberCount: n(r.memberCount ?? 0),
    });
}

/**
 * Status change of a target with its side effects inside `t`: comment counters (BR-26-65), `version + 1`, moderator columns, audit
 * `community.<type>.<verb>`. Text never goes to the audit (13.2).
 */
export async function setTargetStatus(
  ctx: Ctx,
  spec: TargetSpec,
  row: TargetRow,
  next: Record<string, unknown> & { status: string },
  verb: string,
  t: Transaction,
  o: { reason?: string | null; system?: boolean } = {},
): Promise<void> {
  const r = any(row);
  const before = { status: r.status, statusReason: r.statusReason ?? null };
  const wasPublished = spec.path === 'comments' && r.status === 'PUBLISHED';
  const isPublished = spec.path === 'comments' && next.status === 'PUBLISHED';
  const moderatorCols =
    spec.path === 'groups'
      ? {}
      : { moderatedBy: o.system ? null : (ctx.user?.id ?? null), moderatedAt: now() };
  await (row as Post).update(
    {
      ...next,
      ...moderatorCols,
      ...(spec.versioned ? { version: n(r.version) + 1 } : {}),
      updatedBy: o.system ? null : (ctx.user?.id ?? null),
    } as never,
    { transaction: t },
  );
  if (wasPublished && !isPublished) await shiftCommentCounters(row as PostComment, -1, t);
  if (!wasPublished && isPublished) await shiftCommentCounters(row as PostComment, 1, t);
  await communityAudit(
    ctx,
    {
      action: `community.${spec.audit}.${verb}`,
      entityType: spec.entity,
      entityId: n(r.id),
      before,
      after: { status: next.status, statusReason: (next.statusReason as string | null | undefined) ?? null },
      reason: o.reason ?? null,
      system: o.system,
    },
    t,
  );
}

/** Resident deep link of a target (README 5). */
export function targetLink(spec: TargetSpec, row: TargetRow): string {
  const r = any(row);
  if (spec.path === 'comments') return `/community/comments/${n(r.id)}?postId=${n(r.postId)}`;
  return `/community/${spec.path}/${n(r.id)}`;
}
