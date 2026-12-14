import { Op, QueryTypes, type Transaction } from 'sequelize';
import {
  CommunityEvent,
  EventRsvp,
  GroupMember,
  LostFoundItem,
  MarketplaceListing,
  Post,
  PostReaction,
  PostReport,
  sequelize,
} from '../../models';
import { now } from '../../lib/clock';
import { systemCtx, type Ctx } from '../../types/context';
import { computeAccess } from '../access-control/access-control.public';
import { ENTITY } from './community.constants';
import { communityAudit } from './community.audit';
import { authorResolver } from './community.authors';
import { communitySettings } from './community.settings';
import { visibleTo } from './community.visibility';
import { jobCtx } from './community.boards.shared';
import { cancelRsvpsOfEndedMember } from './community.rsvp.service';

/**
 * 8.24 service functions for other modules. Module 24 reads `communityReports.*` (BR-26-69; this module never calls module 24), module 25
 * reads `communityHome.card`, module 03 `endMember` and module 02 account deletion call `communityHooks` inside their transaction.
 */

// ------------------------------------------------------------------ module 24 reports (dates YYYY-MM-DD, society time IST)
const range = (from: string, to: string) => ({
  from: new Date(`${from}T00:00:00+05:30`),
  to: new Date(new Date(`${to}T00:00:00+05:30`).getTime() + 86_400_000),
});
const count = async (sql: string, r: Record<string, unknown>): Promise<number> =>
  Number(
    (await sequelize.query<{ n: number }>(sql, { replacements: r, type: QueryTypes.SELECT }))[0]?.n ?? 0,
  );

export const communityReports = {
  async engagement(societyId: number, from: string, to: string) {
    const r = { societyId, ...range(from, to) };
    const [posts, comments, reactions, activeAuthors, reportsFiled, removed, bansIssued] = await Promise.all([
      count(
        "SELECT COUNT(*) AS n FROM posts WHERE societyId = :societyId AND publishedAt >= :from AND publishedAt < :to AND status <> 'DELETED'",
        r,
      ),
      count(
        "SELECT COUNT(*) AS n FROM post_comments WHERE societyId = :societyId AND createdAt >= :from AND createdAt < :to AND status <> 'PENDING_REVIEW'",
        r,
      ),
      count(
        'SELECT COUNT(*) AS n FROM post_reactions WHERE societyId = :societyId AND createdAt >= :from AND createdAt < :to',
        r,
      ),
      count(
        'SELECT COUNT(DISTINCT u) AS n FROM (SELECT authorUserId AS u FROM posts WHERE societyId = :societyId AND createdAt >= :from AND createdAt < :to UNION ALL SELECT authorUserId FROM post_comments WHERE societyId = :societyId AND createdAt >= :from AND createdAt < :to) a',
        r,
      ),
      count(
        "SELECT COUNT(*) AS n FROM post_reports WHERE societyId = :societyId AND kind = 'REPORT' AND createdAt >= :from AND createdAt < :to",
        r,
      ),
      count(
        "SELECT (SELECT COUNT(*) FROM posts WHERE societyId = :societyId AND status = 'REMOVED' AND moderatedAt >= :from AND moderatedAt < :to) + (SELECT COUNT(*) FROM post_comments WHERE societyId = :societyId AND status = 'REMOVED' AND moderatedAt >= :from AND moderatedAt < :to) AS n",
        r,
      ),
      count(
        "SELECT COUNT(*) AS n FROM post_reports WHERE societyId = :societyId AND kind = 'SANCTION' AND sanctionType = 'POSTING_BAN' AND createdAt >= :from AND createdAt < :to",
        r,
      ),
    ]);
    return { posts, comments, reactions, activeAuthors, reportsFiled, removed, bansIssued };
  },

  async events(societyId: number, from: string, to: string) {
    const r = { societyId, ...range(from, to) };
    const rows = await sequelize.query<{
      id: number;
      status: string;
      capacity: number | null;
      confirmedHeadCount: number;
    }>(
      "SELECT id, status, capacity, confirmedHeadCount FROM events WHERE societyId = :societyId AND deletedAt IS NULL AND startAt >= :from AND startAt < :to AND status IN ('COMPLETED','CANCELLED')",
      { replacements: r, type: QueryTypes.SELECT },
    );
    const held = rows.filter(x => x.status === 'COMPLETED');
    const withCap = held.filter(x => x.capacity && Number(x.capacity) > 0);
    const goingHeads = held.reduce((a, x) => a + Number(x.confirmedHeadCount), 0);
    const ids = rows.map(x => Number(x.id));
    const feeBilledPaise = ids.length
      ? await count(
          "SELECT COALESCE(SUM(feePaise), 0) AS n FROM event_rsvps WHERE societyId = :societyId AND eventId IN (:ids) AND feeState IN ('BILLED','CREDITED','CANCELLED') AND invoiceId IS NOT NULL",
          { ...r, ids },
        )
      : 0;
    return {
      held: held.length,
      cancelled: rows.length - held.length,
      goingHeads,
      avgFillPercent: withCap.length
        ? Math.round(
            (withCap.reduce((a, x) => a + (100 * Number(x.confirmedHeadCount)) / Number(x.capacity), 0) /
              withCap.length) *
              10,
          ) / 10
        : null,
      feeBilledPaise,
    };
  },

  async marketplace(societyId: number, from: string, to: string) {
    const r = { societyId, ...range(from, to) };
    const [created, sold, expired, avg] = await Promise.all([
      count(
        'SELECT COUNT(*) AS n FROM marketplace_listings WHERE societyId = :societyId AND createdAt >= :from AND createdAt < :to',
        r,
      ),
      count(
        "SELECT COUNT(*) AS n FROM marketplace_listings WHERE societyId = :societyId AND status = 'SOLD' AND closedAt >= :from AND closedAt < :to",
        r,
      ),
      count(
        "SELECT COUNT(*) AS n FROM marketplace_listings WHERE societyId = :societyId AND status = 'EXPIRED' AND expiresAt >= :from AND expiresAt < :to",
        r,
      ),
      sequelize.query<{ d: number | null }>(
        "SELECT AVG(TIMESTAMPDIFF(SECOND, publishedAt, closedAt)) / 86400 AS d FROM marketplace_listings WHERE societyId = :societyId AND status = 'SOLD' AND closedAt >= :from AND closedAt < :to AND publishedAt IS NOT NULL",
        { replacements: r, type: QueryTypes.SELECT },
      ),
    ]);
    const d = avg[0]?.d;
    return {
      created,
      sold,
      expired,
      avgDaysToSell: d === null || d === undefined ? null : Math.round(Number(d) * 10) / 10,
    };
  },

  async lostFound(societyId: number, from: string, to: string) {
    const r = { societyId, ...range(from, to) };
    const [reported, returned, expired] = await Promise.all([
      count(
        'SELECT COUNT(*) AS n FROM lost_found_items WHERE societyId = :societyId AND createdAt >= :from AND createdAt < :to',
        r,
      ),
      count(
        "SELECT COUNT(*) AS n FROM lost_found_items WHERE societyId = :societyId AND status = 'RETURNED' AND resolvedAt >= :from AND resolvedAt < :to",
        r,
      ),
      count(
        "SELECT COUNT(*) AS n FROM lost_found_items WHERE societyId = :societyId AND status = 'EXPIRED' AND expiresAt >= :from AND expiresAt < :to",
        r,
      ),
    ]);
    return { reported, returned, expired };
  },
};

// ------------------------------------------------------------------ module 25 resident home
async function readerCtx(societyId: number, userId: number, ctx?: Ctx): Promise<Ctx | null> {
  if (ctx?.society?.id === societyId && ctx.user?.id === userId) return ctx;
  const access = await computeAccess(societyId, userId);
  if (access.status !== 'ACTIVE') return null;
  return {
    ...systemCtx('community-home'),
    user: { id: userId } as NonNullable<Ctx['user']>,
    society: { id: societyId, name: '', status: 'ACTIVE', timezone: 'Asia/Kolkata', planKey: '' },
    permissions: new Set(access.permissions),
    unitLinks: access.unitLinks,
    unitIds: access.unitLinks.map(l => l.unitId),
  };
}

export const communityHome = {
  /**
   * At most 3 latest society-feed posts and the next event the user may see (blocks, reporter hide and audiences respected, always the
   * resident scope, BR-26-4..8). `ctx` (optional) is the caller's request context; without it module 03 access is computed.
   */
  async card(
    societyId: number,
    userId: number,
    ctx?: Ctx,
  ): Promise<{
    latestPosts: { id: number; excerpt: string; author: string }[];
    nextEvent: { id: number; title: string; startAt: string; myRsvp: string | null } | null;
  }> {
    const c = await readerCtx(societyId, userId, ctx);
    if (!c) return { latestPosts: [], nextEvent: null };
    const s = await communitySettings(societyId);
    const posts = await Post.findAll({
      where: { [Op.and]: [{ groupId: null, kind: 'POST' }, visibleTo(c, 'post')] },
      order: [
        ['publishedAt', 'DESC'],
        ['id', 'DESC'],
      ],
      limit: 3,
    });
    const authors = await authorResolver(c, s, { moderatorView: false }).load(
      posts.map(p => ({ userId: p.authorUserId, unitId: p.authorUnitId })),
    );
    const event = await CommunityEvent.findOne({
      where: {
        [Op.and]: [
          { status: 'PUBLISHED', startAt: { [Op.gt]: now() } },
          visibleTo(c, 'event', { own: 'none' }),
        ],
      },
      order: [
        ['startAt', 'ASC'],
        ['id', 'ASC'],
      ],
    });
    const rsvp = event ? await EventRsvp.findOne({ where: { eventId: Number(event.id), userId } }) : null;
    return {
      latestPosts: posts.map(p => {
        const text = (p.body ?? '').replace(/\s+/g, ' ').trim();
        return {
          id: Number(p.id),
          excerpt: text.length > 120 ? `${text.slice(0, 119)}…` : text,
          author: authors.get(p.authorUserId, p.authorUnitId).displayName,
        };
      }),
      nextEvent: event
        ? {
            id: Number(event.id),
            title: event.title,
            startAt: event.startAt.toISOString(),
            myRsvp: rsvp?.status ?? null,
          }
        : null,
    };
  },
};

// ------------------------------------------------------------------ hooks (8.24, BR-26-67)
export const communityHooks = {
  /**
   * Module 03 `endMember`: ACTIVE and PENDING group memberships → LEFT; RSVPs on PUBLISHED events → CANCELLED with fee reversal;
   * ACTIVE listings → EXPIRED; OPEN and CLAIM_PENDING lost and found items → CLOSED; BLOCK rows of the user LIFTED. Published content stays
   * (shown as "Former resident"). Freed seats promote the waitlist at once (part B `cancelRsvpsOfEndedMember`).
   */
  async onMemberEnded(societyId: number, userId: number, t: Transaction): Promise<void> {
    const ctx = jobCtx(societyId, 'community-member-ended');
    const at = now();
    const members = await GroupMember.findAll({
      where: { societyId, userId, status: { [Op.in]: ['ACTIVE', 'PENDING'] } },
      transaction: t,
      lock: t.LOCK.UPDATE,
    });
    for (const m of members) {
      if (m.status === 'ACTIVE')
        await sequelize.query(
          'UPDATE `groups` SET memberCount = GREATEST(memberCount - 1, 0) WHERE id = :id',
          {
            replacements: { id: m.groupId },
            transaction: t,
          },
        );
      await m.update(
        { status: 'LEFT', role: 'MEMBER', notifyMuted: false, version: Number(m.version) + 1 },
        { transaction: t },
      );
    }
    await cancelRsvpsOfEndedMember(ctx, societyId, userId, t);
    const listings = await MarketplaceListing.findAll({
      where: { societyId, sellerUserId: userId, status: 'ACTIVE' },
      transaction: t,
    });
    for (const l of listings) {
      await l.update({ status: 'EXPIRED', version: Number(l.version) + 1 }, { transaction: t });
      await communityAudit(
        ctx,
        {
          action: 'community.listing.expired',
          entityType: ENTITY.listing,
          entityId: Number(l.id),
          before: { status: 'ACTIVE' },
          after: { status: 'EXPIRED' },
          reason: 'MEMBER_ENDED',
          system: true,
        },
        t,
      );
    }
    const items = await LostFoundItem.findAll({
      where: { societyId, reporterUserId: userId, status: { [Op.in]: ['OPEN', 'CLAIM_PENDING'] } },
      transaction: t,
    });
    for (const i of items) {
      const from = i.status;
      await i.update(
        { status: 'CLOSED', resolvedAt: at, version: Number(i.version) + 1 },
        { transaction: t },
      );
      await communityAudit(
        ctx,
        {
          action: 'community.lost_found.closed',
          entityType: ENTITY.lostFound,
          entityId: Number(i.id),
          before: { status: from },
          after: { status: 'CLOSED' },
          reason: 'MEMBER_ENDED',
          system: true,
        },
        t,
      );
    }
    await PostReport.update(
      { status: 'LIFTED', resolvedAt: at },
      { where: { societyId, kind: 'BLOCK', status: 'ACTIVE', actorUserId: userId }, transaction: t },
    );
  },

  /** Module 02 account deletion (BR-26-67): reactions, BLOCK rows and PENDING group requests deleted; reports and sanctions kept. */
  async onUserAnonymised(userId: number, t: Transaction): Promise<void> {
    const reactions = await PostReaction.findAll({
      where: { userId },
      attributes: ['id', 'postId', 'commentId'],
      transaction: t,
    });
    for (const r of reactions) {
      if (r.postId)
        await sequelize.query(
          'UPDATE posts SET reactionCount = GREATEST(CAST(reactionCount AS SIGNED) - 1, 0) WHERE id = :id',
          {
            replacements: { id: r.postId },
            transaction: t,
          },
        );
      else if (r.commentId)
        await sequelize.query(
          'UPDATE post_comments SET reactionCount = GREATEST(CAST(reactionCount AS SIGNED) - 1, 0) WHERE id = :id',
          { replacements: { id: r.commentId }, transaction: t },
        );
    }
    if (reactions.length) await PostReaction.destroy({ where: { userId }, transaction: t });
    await PostReport.destroy({
      where: { kind: 'BLOCK', [Op.or]: [{ actorUserId: userId }, { targetUserId: userId }] },
      transaction: t,
    });
    await GroupMember.destroy({ where: { userId, status: 'PENDING' }, transaction: t });
  },
};
