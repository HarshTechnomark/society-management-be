import { QueryTypes, UniqueConstraintError, type Transaction } from 'sequelize';
import { PostReport, sequelize, type Post } from '../../models';
import { now } from '../../lib/clock';
import type { Ctx } from '../../types/context';
import { ENTITY, ERR, LIMITS, PERM, type ReportReason, type ReportTarget } from './community.constants';
import { defaultUnitId, societyIdOf, userIdOf } from './community.access';
import { communityAudit } from './community.audit';
import { authorResolver } from './community.authors';
import { communityError, notFound, permissionDenied, selfAction } from './community.errors';
import { defaultUnitsOf, emitModerationChanged, isActiveMember, n } from './community.feed.common';
import { notifyAfterCommit, toPermission } from './community.notify';
import { consumeRate } from './community.ratelimit';
import { communitySettings } from './community.settings';
import {
  BY_REPORT,
  emitTargetChanged,
  lockVisibleTarget,
  setTargetStatus,
  targetLink,
  type TargetRow,
} from './community.targets';

/** Part A reports (8.8, BR-26-21, 22) and personal blocks (8.9, BR-26-7). */

export interface ReportInput {
  targetType: ReportTarget;
  targetId: number;
  reasonCode: ReportReason;
  details?: string;
  unitId?: number;
}
export interface ReportResult {
  id: number;
  targetType: ReportTarget;
  targetId: number;
  status: 'OPEN';
  targetHidden: boolean;
}

/** Distinct reporting flats among OPEN reports on the target, the author's flat excluded (BR-26-22). */
async function reportUnits(
  sid: number,
  targetType: ReportTarget,
  targetId: number,
  authorUnitId: number | null,
  t: Transaction,
): Promise<number> {
  const [row] = await sequelize.query<{ c: number }>(
    `SELECT COUNT(DISTINCT actorUnitId) AS c FROM post_reports WHERE societyId = :sid AND kind = 'REPORT' AND status = 'OPEN'
      AND targetType = :tt AND targetId = :tid AND actorUnitId IS NOT NULL ${authorUnitId ? 'AND actorUnitId <> :au' : ''}
      LOCK IN SHARE MODE`,
    {
      replacements: { sid, tt: targetType, tid: targetId, au: authorUnitId ?? 0 },
      type: QueryTypes.SELECT,
      transaction: t,
    },
  );
  return n(row?.c ?? 0);
}

export async function createReport(ctx: Ctx, b: ReportInput): Promise<ReportResult> {
  const sid = societyIdOf(ctx);
  const me = userIdOf(ctx);
  const s = await communitySettings(sid);
  const units = ctx.unitIds ?? [];
  if (b.unitId && !units.includes(b.unitId)) throw permissionDenied('This flat is not yours');
  const actorUnitId = b.unitId ?? defaultUnitId(ctx);
  return sequelize.transaction(async t => {
    // BR-26-21 before the scope: a reported item is hidden from its reporter (BR-26-8), so a repeat must answer 409, not 404
    const dup = await PostReport.count({
      where: {
        societyId: sid,
        kind: 'REPORT',
        actorUserId: me,
        targetType: b.targetType,
        targetId: b.targetId,
      },
      transaction: t,
    });
    if (dup) throw communityError(ERR.alreadyReported);

    let row: TargetRow | null = null;
    let targetUserId: number;
    let authorUnitId: number | null = null;
    const spec = b.targetType === 'USER' ? null : BY_REPORT[b.targetType];
    if (!spec) {
      if (b.targetId === me) throw selfAction();
      if (!(await isActiveMember(sid, b.targetId, t))) throw notFound('User not found');
      targetUserId = b.targetId;
    } else {
      row = await lockVisibleTarget(ctx, spec, b.targetId, t);
      if (!row) throw notFound();
      targetUserId = spec.owner(row)!;
      authorUnitId = spec.ownerUnit(row);
      if (targetUserId === me) throw selfAction();
    }
    await consumeRate(ctx, 'report', s);

    let report: PostReport;
    try {
      report = await PostReport.create(
        {
          societyId: sid,
          kind: 'REPORT',
          targetType: b.targetType,
          targetId: b.targetId,
          targetUserId,
          actorUserId: me,
          actorUnitId: actorUnitId ?? null,
          reasonCode: b.reasonCode,
          details: b.details?.trim() || null,
          status: 'OPEN',
          createdBy: me,
          updatedBy: me,
        },
        { transaction: t },
      );
    } catch (err) {
      if (err instanceof UniqueConstraintError) throw communityError(ERR.alreadyReported);
      throw err;
    }
    if (spec && row)
      await (row as Post).update({ openReportCount: n((row as Post).openReportCount) + 1 } as never, {
        transaction: t,
        silent: true,
      });
    await communityAudit(
      ctx,
      {
        action: 'community.report.created',
        entityType: ENTITY.report,
        entityId: n(report.id),
        after: {
          targetType: b.targetType,
          targetId: b.targetId,
          reasonCode: b.reasonCode,
          details: report.details ?? null,
        },
      },
      t,
    );

    // locking reads: they see reports committed by parallel requests after this one took the target row lock (REPEATABLE READ)
    const [oc] = await sequelize.query<{ c: number }>(
      `SELECT COUNT(*) AS c FROM post_reports WHERE societyId = :sid AND kind = 'REPORT' AND status = 'OPEN'
        AND targetType = :tt AND targetId = :tid LOCK IN SHARE MODE`,
      { replacements: { sid, tt: b.targetType, tid: b.targetId }, type: QueryTypes.SELECT, transaction: t },
    );
    const openCount = n(oc?.c ?? 0);
    if (openCount === 1)
      notifyAfterCommit(t, {
        templateKey: 'community.report_received',
        recipients: [toPermission(PERM.postsView)],
        data: {
          targetType: b.targetType,
          reasonCode: b.reasonCode,
          adminLink: '/community/moderation/reports',
        },
        societyId: sid,
        dedupeKey: `rr:${b.targetType}:${b.targetId}`,
      });

    // BR-26-22 auto-hide
    let targetHidden = false;
    if (spec && row) {
      const r = row as unknown as { status: string };
      targetHidden = r.status === 'HIDDEN';
      const flats = await reportUnits(sid, b.targetType, b.targetId, authorUnitId, t);
      if (flats >= s.autoHideReportUnits && spec.hideFrom.includes(r.status)) {
        await setTargetStatus(
          ctx,
          spec,
          row,
          {
            status: 'HIDDEN',
            statusReason: 'REPORTS',
            ...(spec.hasBeforeHide ? { statusBeforeHide: r.status } : {}),
          },
          'hidden',
          t,
          { reason: 'REPORTS', system: true },
        );
        targetHidden = true;
        emitTargetChanged(t, spec, row);
        notifyAfterCommit(t, {
          templateKey: 'community.content_auto_hidden',
          recipients: [toPermission(PERM.postsView)],
          data: { targetType: b.targetType, reportUnits: flats, adminLink: '/community/moderation/reports' },
          societyId: sid,
        });
        notifyAfterCommit(t, {
          templateKey: 'community.content_hidden',
          recipients: [targetUserId],
          data: { targetType: b.targetType, reason: 'REPORTS', link: targetLink(spec, row) },
          societyId: sid,
        });
      }
    }
    emitModerationChanged(t, sid);
    return { id: n(report.id), targetType: b.targetType, targetId: b.targetId, status: 'OPEN', targetHidden };
  });
}

// ------------------------------------------------------------------ blocks (8.9)
export interface BlockItem {
  userId: number;
  displayName: string;
  unitLabel: string | null;
  blockedAt: string;
}

export async function listBlocks(ctx: Ctx): Promise<{ items: BlockItem[] }> {
  const sid = societyIdOf(ctx);
  const s = await communitySettings(sid);
  const rows = await PostReport.findAll({
    where: { societyId: sid, kind: 'BLOCK', status: 'ACTIVE', actorUserId: userIdOf(ctx) },
    order: [
      ['updatedAt', 'DESC'],
      ['id', 'DESC'],
    ],
    limit: LIMITS.maxActiveBlocks,
  });
  const units = await defaultUnitsOf(
    sid,
    rows.map(r => n(r.targetUserId)),
  );
  const book = await authorResolver(ctx, s, { moderatorView: false }).load(
    rows.map(r => ({ userId: n(r.targetUserId), unitId: units.get(n(r.targetUserId)) ?? null })),
  );
  return {
    items: rows.map(r => {
      const a = book.get(n(r.targetUserId), units.get(n(r.targetUserId)) ?? null);
      return {
        userId: n(r.targetUserId),
        displayName: a.displayName,
        unitLabel: a.unitLabel,
        blockedAt: new Date(r.updatedAt).toISOString(),
      };
    }),
  };
}

export async function blockUser(ctx: Ctx, userId: number): Promise<{ blocked: true }> {
  const sid = societyIdOf(ctx);
  const me = userIdOf(ctx);
  if (userId === me) throw selfAction('You cannot block yourself');
  if (!(await isActiveMember(sid, userId))) throw notFound('User not found');
  try {
    await sequelize.transaction(async t => {
      const row = await PostReport.findOne({
        where: { societyId: sid, kind: 'BLOCK', actorUserId: me, targetUserId: userId },
        transaction: t,
        lock: t.LOCK.UPDATE,
      });
      if (row?.status === 'ACTIVE') return;
      const active = await PostReport.count({
        where: { societyId: sid, kind: 'BLOCK', actorUserId: me, status: 'ACTIVE' },
        transaction: t,
      });
      if (active >= LIMITS.maxActiveBlocks) throw communityError(ERR.blockLimit);
      let id: number;
      if (row) {
        await row.update(
          {
            status: 'ACTIVE',
            resolvedAt: null,
            resolvedBy: null,
            version: n(row.version) + 1,
            updatedBy: me,
          },
          { transaction: t },
        );
        id = n(row.id);
      } else {
        const created = await PostReport.create(
          {
            societyId: sid,
            kind: 'BLOCK',
            targetType: 'USER',
            targetId: userId,
            targetUserId: userId,
            actorUserId: me,
            actorUnitId: defaultUnitId(ctx),
            status: 'ACTIVE',
            createdBy: me,
            updatedBy: me,
          },
          { transaction: t },
        );
        id = n(created.id);
      }
      await communityAudit(
        ctx,
        {
          action: 'community.block.added',
          entityType: ENTITY.block,
          entityId: id,
          after: { targetUserId: userId },
        },
        t,
      );
    });
  } catch (err) {
    if (!(err instanceof UniqueConstraintError)) throw err; // a parallel block of the same pair won
  }
  return { blocked: true };
}

export async function unblockUser(ctx: Ctx, userId: number): Promise<{ blocked: false }> {
  const sid = societyIdOf(ctx);
  const me = userIdOf(ctx);
  await sequelize.transaction(async t => {
    const row = await PostReport.findOne({
      where: { societyId: sid, kind: 'BLOCK', actorUserId: me, targetUserId: userId, status: 'ACTIVE' },
      transaction: t,
      lock: t.LOCK.UPDATE,
    });
    if (!row) return;
    await row.update(
      { status: 'LIFTED', resolvedAt: now(), resolvedBy: me, version: n(row.version) + 1, updatedBy: me },
      { transaction: t },
    );
    await communityAudit(
      ctx,
      {
        action: 'community.block.removed',
        entityType: ENTITY.block,
        entityId: n(row.id),
        after: { targetUserId: userId },
      },
      t,
    );
  });
  return { blocked: false };
}
