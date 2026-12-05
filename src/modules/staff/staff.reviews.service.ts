import { Op, type Transaction } from 'sequelize';
import { DomesticHelp, DomesticHelpUnit } from '../../models';
import { now } from '../../lib/clock';
import { pageMeta, type PageMeta } from '../../utils/pagination';
import type { Ctx } from '../../types/context';
import { AUDIT, ENTITY, LIMITS, NOTIFY, RT, roomUnit, type ReviewStatus } from './staff.constants';
import { reviewDtos } from './staff.dto';
import { ratingAggregate } from './staff.rules';
import {
  auditStaff,
  checkVersion,
  emitAfterCommit,
  lockLink,
  notifyAfterCommit,
  reviewNotFound,
  snapshot,
  societyIdOf,
  staffTx,
  toRecipients,
  userIdOf,
} from './staff.shared';
import { reviewMachine } from './staff.state';
import type { ReviewItemDto } from './staff.types';

/**
 * Part 20.2 reviews (8.14 admin, BR-20-51 / 52): the moderation queue, publish / hide, and `recomputeRating` (also used by 20.4's resident review
 * PUT / DELETE and the nightly `rating-refresh` job).
 */

/**
 * BR-20-52: `ratingAvgX100` and `ratingCount` of the help over its PUBLISHED reviews with `reviewedAt` in the last 365 days, written in `t`.
 * Bumps the help's `version` only when the aggregate changed. Returns whether it changed.
 */
export async function recomputeRating(t: Transaction, helpId: number): Promise<boolean> {
  const help = await DomesticHelp.findOne({
    where: { id: helpId },
    paranoid: false,
    transaction: t,
    lock: t.LOCK.UPDATE,
  });
  if (!help) return false;
  const since = new Date(now().getTime() - LIMITS.ratingWindowDays * 86_400_000);
  const rows = await DomesticHelpUnit.findAll({
    where: {
      societyId: help.societyId,
      domesticHelpId: help.id,
      reviewStatus: 'PUBLISHED',
      reviewedAt: { [Op.gte]: since },
    },
    attributes: ['ratingStars'],
    transaction: t,
  });
  const agg = ratingAggregate(rows.map(r => Number(r.ratingStars)).filter(n => n >= 1 && n <= 5));
  if ((help.ratingAvgX100 ?? null) === agg.ratingAvgX100 && help.ratingCount === agg.ratingCount)
    return false;
  await help.update({ ...agg, version: help.version + 1 }, { transaction: t });
  return true;
}

export interface ReviewListQuery {
  page: number;
  limit: number;
  reviewStatus: ReviewStatus;
  domesticHelpId?: number;
  sortOrder: 'asc' | 'desc';
}
export async function listReviews(
  ctx: Ctx,
  q: ReviewListQuery,
): Promise<{ data: ReviewItemDto[]; pagination: PageMeta }> {
  const societyId = societyIdOf(ctx);
  const dir = q.sortOrder.toUpperCase();
  const { rows, count } = await DomesticHelpUnit.findAndCountAll({
    where: {
      societyId,
      reviewStatus: q.reviewStatus,
      ...(q.domesticHelpId ? { domesticHelpId: q.domesticHelpId } : {}),
    },
    order: [
      ['reviewedAt', dir],
      ['id', dir],
    ],
    limit: q.limit,
    offset: (q.page - 1) * q.limit,
  });
  return { data: await reviewDtos(societyId, rows), pagination: pageMeta(q.page, q.limit, count) };
}

async function moderate(
  ctx: Ctx,
  linkId: number,
  version: number,
  action: 'PUBLISH' | 'HIDE',
  note: string | null,
): Promise<ReviewItemDto> {
  const societyId = societyIdOf(ctx);
  const link = await staffTx(async t => {
    const peek = await DomesticHelpUnit.findOne({
      where: { id: linkId, societyId },
      attributes: ['id', 'domesticHelpId', 'reviewStatus'],
      transaction: t,
    });
    if (!peek?.reviewStatus) throw reviewNotFound();
    // lock order: the help (rating aggregate), then the link
    await DomesticHelp.findOne({
      where: { id: peek.domesticHelpId, societyId },
      paranoid: false,
      transaction: t,
      lock: t.LOCK.UPDATE,
    });
    let row: DomesticHelpUnit;
    try {
      row = await lockLink(societyId, linkId, t);
    } catch {
      throw reviewNotFound();
    }
    if (!row.reviewStatus) throw reviewNotFound();
    checkVersion(row, version);
    const status = reviewMachine.assert(row.reviewStatus, action);
    const before = snapshot(row);
    await row.update(
      {
        reviewStatus: status,
        reviewModeratedBy: userIdOf(ctx),
        reviewModeratedAt: now(),
        reviewModerationNote: action === 'HIDE' ? note : null,
        version: row.version + 1,
        updatedBy: userIdOf(ctx),
      },
      { transaction: t },
    );
    await auditStaff(ctx, t, {
      action: action === 'HIDE' ? AUDIT.reviewHidden : AUDIT.reviewPublished,
      entityType: ENTITY.link,
      entityId: row.id,
      before,
      after: snapshot(row),
      reason: note,
    });
    await recomputeRating(t, row.domesticHelpId);
    emitAfterCommit(t, roomUnit(row.unitId), RT.helpChanged, { linkId: row.id });
    if (action === 'HIDE' && row.reviewedByUserId) {
      const help = await DomesticHelp.findOne({
        where: { id: row.domesticHelpId },
        attributes: ['name'],
        paranoid: false,
        transaction: t,
      });
      notifyAfterCommit(
        t,
        NOTIFY.reviewHidden,
        toRecipients([row.reviewedByUserId]),
        {
          helpName: help?.name ?? '',
          note: note ?? '',
        },
        { societyId },
      );
    }
    return row;
  });
  return (await reviewDtos(societyId, [link]))[0]!;
}

export const publishReview = (ctx: Ctx, linkId: number, body: { version: number }) =>
  moderate(ctx, linkId, body.version, 'PUBLISH', null);
export const hideReview = (ctx: Ctx, linkId: number, body: { note: string; version: number }) =>
  moderate(ctx, linkId, body.version, 'HIDE', body.note);
