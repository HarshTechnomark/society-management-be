import { Op, QueryTypes } from 'sequelize';
import {
  CommunityEvent,
  Group,
  LostFoundItem,
  MarketplaceListing,
  Post,
  PostComment,
  PostReport,
  sequelize,
} from '../../models';
import { addDays, now } from '../../lib/clock';
import type { Ctx } from '../../types/context';
import { sid } from './community.boards.shared';

/** 8.23 `GET /community/admin/summary`: counts for the admin Today card and the Community header (moderator view, no visibility filter). */
export async function adminSummary(ctx: Ctx) {
  const societyId = sid(ctx);
  const at = now();
  const pending = { societyId, status: 'PENDING_REVIEW' };
  const [
    open,
    pendingPosts,
    pendingComments,
    pendingListings,
    pendingGroups,
    pendingEvents,
    activeBans,
    upcomingEvents,
    activeListings,
    openLostFound,
    postsLast7Days,
  ] = await Promise.all([
    sequelize.query<{ n: number }>(
      "SELECT COUNT(DISTINCT targetType, targetId) AS n FROM post_reports WHERE societyId = :societyId AND kind = 'REPORT' AND status = 'OPEN'",
      { replacements: { societyId }, type: QueryTypes.SELECT },
    ),
    Post.count({ where: pending }),
    PostComment.count({ where: pending }),
    MarketplaceListing.count({ where: pending }),
    Group.count({ where: pending }),
    CommunityEvent.count({ where: pending }),
    PostReport.count({
      where: {
        societyId,
        kind: 'SANCTION',
        sanctionType: 'POSTING_BAN',
        status: 'ACTIVE',
        [Op.or]: [{ endsAt: null }, { endsAt: { [Op.gt]: at } }],
      },
    }),
    CommunityEvent.count({ where: { societyId, status: 'PUBLISHED', startAt: { [Op.gt]: at } } }),
    MarketplaceListing.count({ where: { societyId, status: 'ACTIVE' } }),
    LostFoundItem.count({
      where: { societyId, status: { [Op.in]: ['OPEN', 'CLAIM_PENDING', 'CLAIM_ACCEPTED'] } },
    }),
    Post.count({ where: { societyId, status: 'PUBLISHED', publishedAt: { [Op.gte]: addDays(at, -7) } } }),
  ]);
  return {
    openReportTargets: Number(open[0]?.n ?? 0),
    pendingPosts,
    pendingComments,
    pendingListings,
    pendingGroups,
    pendingEvents,
    activeBans,
    upcomingEvents,
    activeListings,
    openLostFound,
    postsLast7Days,
  };
}
