import { Op, QueryTypes } from 'sequelize';
import { Post, PostReport, sequelize } from '../../models';
import { addMinutes, now } from '../../lib/clock';
import type { Ctx } from '../../types/context';
import { ValidationError } from '../../utils/errors';
import { ENTITY, ERR, LIMITS, type ReportReason, type ReportTarget } from './community.constants';
import { assertNotSelfModeration, assertVersion, societyIdOf } from './community.access';
import { communityAudit } from './community.audit';
import { authorResolver } from './community.authors';
import { communityError, invalidState, notFound } from './community.errors';
import { defaultUnitsOf, emitModerationChanged, emitPostUpdated, n } from './community.feed.common';
import type { ModAction } from './community.feed.validation';
import { notifyAfterCommit } from './community.notify';
import { page, type Page } from './community.paging';
import { communitySettings } from './community.settings';
import { userStats } from './community.sanctions.service';
import {
  BY_REPORT,
  TARGETS,
  emitTargetChanged,
  lockTarget,
  resolveReports,
  setTargetStatus,
  targetLink,
  type PathType,
  type TargetRow,
  type TargetSpec,
} from './community.targets';

/** Part A moderation (8.10, 8.11): queue lists, the ten actions, dismiss. */

const PREVIEW = 200;
const preview = (s: string | null | undefined) => (s ?? '').slice(0, PREVIEW);
const iso = (d: unknown) => (d ? new Date(d as string).toISOString() : null);

// ------------------------------------------------------------------ 8.10 reports queue
export interface ModReportsQuery {
  targetType?: ReportTarget;
  reason?: ReportReason;
  sortBy: 'lastReportedAt' | 'reportCount' | 'createdAt';
  page: number;
  limit: number;
}
export interface ModReportItem {
  targetType: ReportTarget;
  targetId: number;
  targetUserId: number;
  authorName: string;
  unitLabel: string | null;
  reportCount: number;
  distinctFlats: number;
  reasons: Record<string, number>;
  lastReportedAt: string;
  targetStatus: string | null;
  preview: string;
  photoCount: number;
  authorHistory: { removed90d: number; warnings180d: number; activeBan: boolean };
}

export async function listReportQueue(ctx: Ctx, q: ModReportsQuery): Promise<Page<ModReportItem>> {
  const sid = societyIdOf(ctx);
  const s = await communitySettings(sid);
  const where = [`societyId = :sid`, `kind = 'REPORT'`, `status = 'OPEN'`];
  if (q.targetType) where.push('targetType = :tt');
  const having = q.reason ? 'HAVING SUM(reasonCode = :reason) > 0' : '';
  const order =
    q.sortBy === 'reportCount'
      ? 'reportCount DESC, lastReportedAt DESC'
      : q.sortBy === 'createdAt'
        ? 'firstReportedAt DESC, targetId DESC'
        : 'lastReportedAt DESC, targetId DESC';
  const base = `SELECT targetType, targetId, MAX(targetUserId) AS targetUserId, COUNT(*) AS reportCount,
      COUNT(DISTINCT actorUnitId) AS distinctFlats, MAX(createdAt) AS lastReportedAt, MIN(createdAt) AS firstReportedAt
    FROM post_reports WHERE ${where.join(' AND ')} GROUP BY targetType, targetId ${having}`;
  const repl = { sid, tt: q.targetType ?? null, reason: q.reason ?? null };
  const [cnt] = await sequelize.query<{ c: number }>(`SELECT COUNT(*) AS c FROM (${base}) g`, {
    replacements: repl,
    type: QueryTypes.SELECT,
  });
  const rows = await sequelize.query<{
    targetType: ReportTarget;
    targetId: number;
    targetUserId: number;
    reportCount: number;
    distinctFlats: number;
    lastReportedAt: Date;
  }>(`${base} ORDER BY ${order} LIMIT :limit OFFSET :offset`, {
    replacements: { ...repl, limit: q.limit, offset: (q.page - 1) * q.limit },
    type: QueryTypes.SELECT,
  });
  if (!rows.length) return page([], q.page, q.limit, n(cnt?.c ?? 0));

  const reasons = await PostReport.findAll({
    where: {
      societyId: sid,
      kind: 'REPORT',
      status: 'OPEN',
      [Op.or]: rows.map(r => ({ targetType: r.targetType, targetId: r.targetId })),
    },
    attributes: ['targetType', 'targetId', 'reasonCode'],
  });
  const reasonMap = new Map<string, Record<string, number>>();
  for (const r of reasons) {
    const k = `${r.targetType}:${n(r.targetId)}`;
    const m = reasonMap.get(k) ?? {};
    m[r.reasonCode!] = (m[r.reasonCode!] ?? 0) + 1;
    reasonMap.set(k, m);
  }
  // target rows (any status, soft deleted too) for status, preview, photo count and the author's flat
  const targets = new Map<string, TargetRow>();
  for (const [tt, spec] of Object.entries(BY_REPORT) as [Exclude<ReportTarget, 'USER'>, TargetSpec][]) {
    const ids = rows.filter(r => r.targetType === tt).map(r => n(r.targetId));
    if (!ids.length) continue;
    const found = await (spec.model as unknown as typeof Post).findAll({
      where: { societyId: sid, id: { [Op.in]: ids } },
      paranoid: false,
    });
    for (const f of found) targets.set(`${tt}:${n(f.id)}`, f as unknown as TargetRow);
  }
  const userIds = rows.map(r => n(r.targetUserId));
  const defaults = await defaultUnitsOf(
    sid,
    rows.filter(r => r.targetType === 'USER').map(r => n(r.targetUserId)),
  );
  const unitOf = (r: (typeof rows)[number]) => {
    const row = targets.get(`${r.targetType}:${n(r.targetId)}`);
    return r.targetType === 'USER'
      ? (defaults.get(n(r.targetUserId)) ?? null)
      : row
        ? BY_REPORT[r.targetType as Exclude<ReportTarget, 'USER'>].ownerUnit(row)
        : null;
  };
  const book = await authorResolver(ctx, s, { moderatorView: true }).load(
    rows.map(r => ({ userId: n(r.targetUserId), unitId: unitOf(r) })),
  );
  const stats = await userStats(sid, userIds);
  return page(
    rows.map(r => {
      const k = `${r.targetType}:${n(r.targetId)}`;
      const row = targets.get(k);
      const spec = r.targetType === 'USER' ? null : BY_REPORT[r.targetType];
      const a = book.get(n(r.targetUserId), unitOf(r));
      const st = stats.get(n(r.targetUserId))!;
      return {
        targetType: r.targetType,
        targetId: n(r.targetId),
        targetUserId: n(r.targetUserId),
        authorName: a.displayName,
        unitLabel: a.unitLabel,
        reportCount: n(r.reportCount),
        distinctFlats: n(r.distinctFlats),
        reasons: reasonMap.get(k) ?? {},
        lastReportedAt: iso(r.lastReportedAt)!,
        targetStatus: row ? String((row as unknown as { status: string }).status) : null,
        preview: row && spec ? preview(spec.text(row)) : '',
        photoCount: row && spec ? spec.photos(row) : 0,
        authorHistory: {
          removed90d: st.removed90d,
          warnings180d: st.warnings180d,
          activeBan: !!st.activeBan,
        },
      };
    }),
    q.page,
    q.limit,
    n(cnt?.c ?? 0),
  );
}

// ------------------------------------------------------------------ 8.10 pending queue
export interface ModPendingQuery {
  targetType?: 'POST' | 'COMMENT' | 'LISTING' | 'GROUP' | 'EVENT' | 'LOST_FOUND';
  sortBy: 'createdAt';
  page: number;
  limit: number;
}
export interface ModPendingItem {
  targetType: string;
  targetId: number;
  authorName: string | null;
  unitLabel: string | null;
  statusReason: string | null;
  preview: string;
  createdAt: string;
  actionPath: string | null;
}

export async function listPendingQueue(ctx: Ctx, q: ModPendingQuery): Promise<Page<ModPendingItem>> {
  const sid = societyIdOf(ctx);
  const s = await communitySettings(sid);
  const parts: Record<string, string> = {
    POST: `SELECT 'POST' AS targetType, id AS targetId, authorUserId AS userId, authorUnitId AS unitId, statusReason, LEFT(body, ${PREVIEW}) AS preview, createdAt
      FROM posts WHERE societyId = :sid AND status = 'PENDING_REVIEW' AND deletedAt IS NULL`,
    COMMENT: `SELECT 'COMMENT' AS targetType, id AS targetId, authorUserId AS userId, authorUnitId AS unitId, statusReason, LEFT(body, ${PREVIEW}) AS preview, createdAt
      FROM post_comments WHERE societyId = :sid AND status = 'PENDING_REVIEW' AND deletedAt IS NULL`,
    LISTING: `SELECT 'LISTING' AS targetType, id AS targetId, sellerUserId AS userId, sellerUnitId AS unitId, statusReason, LEFT(title, ${PREVIEW}) AS preview, createdAt
      FROM marketplace_listings WHERE societyId = :sid AND status = 'PENDING_REVIEW' AND deletedAt IS NULL`,
    GROUP: `SELECT 'GROUP' AS targetType, g.id AS targetId, g.createdBy AS userId, (SELECT gm.unitId FROM group_members gm WHERE gm.groupId = g.id AND gm.userId = g.createdBy ORDER BY gm.id LIMIT 1) AS unitId, NULL AS statusReason, LEFT(g.name, ${PREVIEW}) AS preview, g.createdAt AS createdAt
      FROM \`groups\` g WHERE g.societyId = :sid AND g.status = 'PENDING_REVIEW' AND g.deletedAt IS NULL`,
    EVENT: `SELECT 'EVENT' AS targetType, id AS targetId, organiserUserId AS userId, organiserUnitId AS unitId, NULL AS statusReason, LEFT(title, ${PREVIEW}) AS preview, createdAt
      FROM events WHERE societyId = :sid AND status = 'PENDING_REVIEW' AND deletedAt IS NULL`,
    LOST_FOUND: `SELECT 'LOST_FOUND' AS targetType, id AS targetId, reporterUserId AS userId, reporterUnitId AS unitId, statusReason, LEFT(title, ${PREVIEW}) AS preview, createdAt
      FROM lost_found_items WHERE societyId = :sid AND status = 'HIDDEN' AND statusReason = 'SOCIETY_WORD' AND deletedAt IS NULL`,
  };
  const pick = q.targetType ? [parts[q.targetType]!] : Object.values(parts);
  const union = pick.join(' UNION ALL ');
  const [cnt] = await sequelize.query<{ c: number }>(`SELECT COUNT(*) AS c FROM (${union}) u`, {
    replacements: { sid },
    type: QueryTypes.SELECT,
  });
  const rows = await sequelize.query<{
    targetType: string;
    targetId: number;
    userId: number | null;
    unitId: number | null;
    statusReason: string | null;
    preview: string | null;
    createdAt: Date;
  }>(`SELECT * FROM (${union}) u ORDER BY createdAt ASC, targetId ASC LIMIT :limit OFFSET :offset`, {
    replacements: { sid, limit: q.limit, offset: (q.page - 1) * q.limit },
    type: QueryTypes.SELECT,
  });
  const book = await authorResolver(ctx, s, { moderatorView: true }).load(
    rows.filter(r => r.userId).map(r => ({ userId: n(r.userId), unitId: r.unitId ? n(r.unitId) : null })),
  );
  return page(
    rows.map(r => {
      const a = r.userId ? book.get(n(r.userId), r.unitId ? n(r.unitId) : null) : null;
      return {
        targetType: r.targetType,
        targetId: n(r.targetId),
        authorName: a?.displayName ?? null,
        unitLabel: a?.unitLabel ?? null,
        statusReason: r.statusReason ?? null,
        preview: r.preview ?? '',
        createdAt: iso(r.createdAt)!,
        actionPath: r.targetType === 'EVENT' ? `/community/events/${n(r.targetId)}/approve` : null,
      };
    }),
    q.page,
    q.limit,
    n(cnt?.c ?? 0),
  );
}

// ------------------------------------------------------------------ 8.11 actions
export interface ModActionResult {
  targetType: PathType;
  id: number;
  status: string;
  version: number | null;
}
const ALLOWED: Record<PathType, readonly ModAction[]> = {
  posts: ['hide', 'restore', 'remove', 'approve', 'reject'],
  comments: ['hide', 'restore', 'remove', 'approve', 'reject'],
  listings: ['hide', 'restore', 'remove', 'approve', 'reject'],
  'lost-found': ['hide', 'restore', 'remove', 'approve', 'reject'],
  groups: ['approve', 'reject'],
};
export const isModPath = (p: string): p is PathType => p in TARGETS;

const result = (spec: TargetSpec, row: TargetRow): ModActionResult => {
  const r = row as unknown as { id: number; status: string; version?: number };
  return {
    targetType: spec.path,
    id: n(r.id),
    status: r.status,
    version: spec.versioned ? n(r.version) : null,
  };
};
const reportTargetOf = (spec: TargetSpec): ReportTarget | null => spec.report;
const needNote = (note: string | undefined): string => {
  if (!note) throw new ValidationError([{ field: 'note', message: 'Write a note of 5 to 300 characters' }]);
  return note;
};

/** D7: a lost and found item held by the society word list (HIDDEN, SOCIETY_WORD) is decided by approve / reject. */
const isHeld = (spec: TargetSpec, r: { status: string; statusReason?: string | null }) =>
  spec.path === 'lost-found'
    ? r.status === 'HIDDEN' && r.statusReason === 'SOCIETY_WORD'
    : r.status === 'PENDING_REVIEW';

export async function moderate(
  ctx: Ctx,
  path: string,
  id: number,
  action: ModAction,
  b: { note?: string; version?: number },
): Promise<ModActionResult> {
  if (!isModPath(path) || !ALLOWED[path].includes(action)) throw notFound();
  const spec = TARGETS[path];
  const sid = societyIdOf(ctx);
  const s = await communitySettings(sid);
  return sequelize.transaction(async t => {
    const row = await lockTarget(ctx, spec, id, t);
    if (!row) throw notFound();
    const r = row as unknown as Record<string, any> & { status: string };
    assertNotSelfModeration(ctx, spec.owner(row));
    if (spec.versioned) assertVersion(r as unknown as { version: number }, b.version);
    const rt = reportTargetOf(spec);
    const owner = spec.owner(row);
    let template: string;
    let data: Record<string, unknown> = {};

    if (action === 'hide') {
      if (!spec.hideFrom.includes(r.status)) throw invalidState('Only visible content can be hidden');
      await setTargetStatus(
        ctx,
        spec,
        row,
        {
          status: 'HIDDEN',
          statusReason: 'MODERATOR',
          ...(spec.hasBeforeHide ? { statusBeforeHide: r.status } : {}),
        },
        'hidden',
        t,
        { reason: b.note ?? null },
      );
      if (rt) await resolveReports(ctx, spec, rt, id, 'UPHELD', t, b.note ?? null);
      template = 'community.content_hidden';
      data = { reason: 'MODERATOR' };
    } else if (action === 'restore') {
      if (r.status !== 'HIDDEN') throw invalidState('Only hidden content can be restored');
      const to = spec.hasBeforeHide ? (r.statusBeforeHide ?? spec.restoreTo) : spec.restoreTo;
      await setTargetStatus(
        ctx,
        spec,
        row,
        { status: to, statusReason: null, ...(spec.hasBeforeHide ? { statusBeforeHide: null } : {}) },
        'restored',
        t,
        { reason: b.note ?? null },
      );
      if (rt) await resolveReports(ctx, spec, rt, id, 'DISMISSED', t, b.note ?? null);
      template = 'community.content_restored';
    } else if (action === 'remove') {
      const note = needNote(b.note);
      if (['REMOVED', 'DELETED'].includes(r.status)) throw invalidState('This content is already removed');
      await setTargetStatus(
        ctx,
        spec,
        row,
        {
          status: 'REMOVED',
          statusReason: r.statusReason ?? null,
          moderationNote: note,
          ...(spec.path === 'posts' ? { isPinned: false, pinnedAt: null, pinnedBy: null } : {}),
        },
        'removed',
        t,
        { reason: note },
      );
      if (rt) await resolveReports(ctx, spec, rt, id, 'UPHELD', t, note);
      template = 'community.content_removed';
      data = { note };
    } else if (action === 'approve') {
      if (!isHeld(spec, r)) throw invalidState('Only held content can be approved');
      const at = now();
      const extra: Record<string, unknown> =
        spec.path === 'posts'
          ? { publishedAt: r.publishedAt ?? at }
          : spec.path === 'listings'
            ? {
                publishedAt: at,
                expiresAt: addMinutes(at, s.listingExpiryDays * 24 * 60),
                expiryNoticeSentAt: null,
              }
            : spec.path === 'groups'
              ? { reviewedBy: ctx.user?.id ?? null, reviewedAt: at, reviewNote: b.note ?? null }
              : spec.path === 'lost-found'
                ? { statusBeforeHide: null }
                : {};
      const to = spec.path === 'lost-found' ? (r.statusBeforeHide ?? 'OPEN') : spec.approveTo;
      await setTargetStatus(
        ctx,
        spec,
        row,
        { status: to, ...(spec.path === 'groups' ? {} : { statusReason: null }), ...extra },
        'approved',
        t,
        { reason: b.note ?? null },
      );
      template = spec.path === 'groups' ? 'community.group_decided' : 'community.content_approved';
      data = spec.path === 'groups' ? { groupName: r.name, decision: 'APPROVED', note: null } : {};
    } else {
      const note = needNote(b.note);
      if (!isHeld(spec, r)) throw invalidState('Only held content can be rejected');
      const at = now();
      await setTargetStatus(
        ctx,
        spec,
        row,
        spec.path === 'groups'
          ? { status: 'REJECTED', reviewNote: note, reviewedBy: ctx.user?.id ?? null, reviewedAt: at }
          : { status: 'REMOVED', statusReason: r.statusReason ?? null, moderationNote: note },
        'rejected',
        t,
        { reason: note },
      );
      if (rt) await resolveReports(ctx, spec, rt, id, 'UPHELD', t, note);
      template = spec.path === 'groups' ? 'community.group_decided' : 'community.content_rejected';
      data = spec.path === 'groups' ? { groupName: r.name, decision: 'REJECTED', note } : { note };
    }

    emitTargetChanged(t, spec, row, action === 'remove' || action === 'reject');
    emitModerationChanged(t, sid);
    if (owner)
      notifyAfterCommit(t, {
        templateKey: template as never,
        recipients: [owner],
        data: {
          ...(spec.path === 'groups' ? {} : { targetType: rt }),
          ...data,
          // a REMOVED post is 404 to its author (8.5): a rejected or removed post links to My posts (FE maps `?mine=1`)
          link:
            spec.path === 'posts' &&
            (template === 'community.content_rejected' || template === 'community.content_removed')
              ? '/community/posts?mine=1'
              : targetLink(spec, row),
        },
        societyId: sid,
      });
    return result(spec, row);
  });
}

// ------------------------------------------------------------------ pin, unpin, lock, unlock (8.11, BR-26-17)
export type PostFlagAction = 'pin' | 'unpin' | 'lock-comments' | 'unlock-comments';

export async function postFlag(
  ctx: Ctx,
  id: number,
  action: PostFlagAction,
  b: { version?: number },
): Promise<ModActionResult> {
  const spec = TARGETS.posts;
  return sequelize.transaction(async t => {
    const p = (await lockTarget(ctx, spec, id, t)) as Post | null;
    if (!p) throw notFound('Post not found');
    assertNotSelfModeration(ctx, n(p.authorUserId));
    assertVersion(p, b.version);
    const me = ctx.user?.id ?? null;
    let change: Partial<Post>;
    let verb: string;
    if (action === 'pin') {
      if (p.groupId || p.kind !== 'POST' || p.status !== 'PUBLISHED')
        throw invalidState('Only published feed posts can be pinned');
      if (p.isPinned) return result(spec, p);
      const pinned = await Post.findAll({
        where: { societyId: n(p.societyId), isPinned: true },
        attributes: ['id'],
        transaction: t,
        lock: t.LOCK.UPDATE,
      });
      if (pinned.length >= LIMITS.maxPinned) throw communityError(ERR.pinLimit);
      change = { isPinned: true, pinnedAt: now(), pinnedBy: me };
      verb = 'pinned';
    } else if (action === 'unpin') {
      if (!p.isPinned) return result(spec, p);
      change = { isPinned: false, pinnedAt: null, pinnedBy: null };
      verb = 'unpinned';
    } else if (action === 'lock-comments') {
      if (p.commentsLocked) return result(spec, p);
      change = { commentsLocked: true };
      verb = 'comments_locked';
    } else {
      if (!p.commentsLocked) return result(spec, p);
      change = { commentsLocked: false };
      verb = 'comments_unlocked';
    }
    const before = Object.fromEntries(
      Object.keys(change).map(k => [k, (p as unknown as Record<string, unknown>)[k]]),
    );
    await p.update({ ...change, version: n(p.version) + 1, updatedBy: me }, { transaction: t });
    await communityAudit(
      ctx,
      { action: `community.post.${verb}`, entityType: ENTITY.post, entityId: n(p.id), before, after: change },
      t,
    );
    emitPostUpdated(t, p);
    return result(spec, p);
  });
}

// ------------------------------------------------------------------ dismiss (8.11)
export async function dismissReports(
  ctx: Ctx,
  b: { targetType: ReportTarget; targetId: number; note?: string },
): Promise<{ dismissed: number; targetStatus: string | null }> {
  const sid = societyIdOf(ctx);
  return sequelize.transaction(async t => {
    const spec = b.targetType === 'USER' ? null : BY_REPORT[b.targetType];
    let row: TargetRow | null = null;
    if (spec) {
      row = await lockTarget(ctx, spec, b.targetId, t);
      if (!row) {
        const any = await PostReport.count({
          where: { societyId: sid, kind: 'REPORT', targetType: b.targetType, targetId: b.targetId },
          transaction: t,
        });
        if (!any) throw notFound();
      } else assertNotSelfModeration(ctx, spec.owner(row));
    } else assertNotSelfModeration(ctx, b.targetId);
    const open = await PostReport.findAll({
      where: {
        societyId: sid,
        kind: 'REPORT',
        status: 'OPEN',
        targetType: b.targetType,
        targetId: b.targetId,
      },
      attributes: ['id'],
      order: [['id', 'ASC']],
      transaction: t,
      lock: t.LOCK.UPDATE,
    });
    if (!open.length) throw invalidState('There are no open reports on this item');
    const dismissed = await resolveReports(
      ctx,
      spec,
      b.targetType,
      b.targetId,
      'DISMISSED',
      t,
      b.note ?? null,
    );
    const r = row as unknown as Record<string, any> | null;
    if (spec && row && r && r.status === 'HIDDEN' && r.statusReason === 'REPORTS') {
      const to = spec.hasBeforeHide ? (r.statusBeforeHide ?? spec.restoreTo) : spec.restoreTo;
      await setTargetStatus(
        ctx,
        spec,
        row,
        { status: to, statusReason: null, ...(spec.hasBeforeHide ? { statusBeforeHide: null } : {}) },
        'restored',
        t,
        { reason: b.note ?? null },
      );
      emitTargetChanged(t, spec, row);
      const owner = spec.owner(row);
      if (owner)
        notifyAfterCommit(t, {
          templateKey: 'community.content_restored',
          recipients: [owner],
          data: { targetType: b.targetType, link: targetLink(spec, row) },
          societyId: sid,
        });
    }
    await communityAudit(
      ctx,
      {
        action: 'community.report.dismissed',
        entityType: ENTITY.report,
        entityId: n(open[0]!.id),
        after: { targetType: b.targetType, targetId: b.targetId, dismissed },
        reason: b.note ?? null,
      },
      t,
    );
    emitModerationChanged(t, sid);
    return { dismissed, targetStatus: r ? String(r.status) : null };
  });
}
