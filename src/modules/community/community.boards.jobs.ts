import { Op, QueryTypes } from 'sequelize';
import { LostFoundItem, MarketplaceListing, Society, sequelize } from '../../models';
import { addDays, istDate, now } from '../../lib/clock';
import { logger } from '../../lib/logger';
import { registerProcessor, registerQueue, registerRepeatable, type JobData } from '../../lib/queue';
import { isJobAllowed } from '../societies/societies.public';
import { entitlements } from '../subscriptions/subscriptions.public';
import { COMMUNITY_QUEUE, ENT, ENTITY, JOBS } from './community.constants';
import { communityAudit } from './community.audit';
import { notifyAfterCommit } from './community.notify';
import { communityPorts } from './community.ports';
import { ROOM, RT, emitAfterCommit } from './community.realtime';
import { jobCtx } from './community.boards.shared';

/**
 * Part C jobs of queue `community` (9.1): `expire-listings` (hourly), `lostfound-expire` (hourly), `counter-repair` (daily 03:30 IST),
 * `retention` (daily 02:30 IST). Each walks the societies through `boardJobMayRun` (module 05 tag `normal`; the plan key for the two expiry
 * jobs) and re-reads rows with a status guard, so a re-run is a no-op (BR-01-14). Audit rows carry actor `system`.
 */
export type BoardJob =
  | typeof JOBS.expireListings
  | typeof JOBS.lostFoundExpire
  | typeof JOBS.counterRepair
  | typeof JOBS.retention;
const FEATURE: Partial<Record<BoardJob, string>> = {
  [JOBS.expireListings]: ENT.marketplace,
  [JOBS.lostFoundExpire]: ENT.lostFound,
};
const SCHEDULE: Record<BoardJob, { hourlyAtMinute: number } | { dailyAtIst: string }> = {
  [JOBS.expireListings]: { hourlyAtMinute: 5 },
  [JOBS.lostFoundExpire]: { hourlyAtMinute: 10 },
  [JOBS.counterRepair]: { dailyAtIst: '03:30' },
  [JOBS.retention]: { dailyAtIst: '02:30' },
};

export async function boardJobMayRun(societyId: number, job: BoardJob): Promise<boolean> {
  const s = await Society.findByPk(societyId, { attributes: ['status'] });
  if (!s || !isJobAllowed(s.status as never, 'normal')) return false;
  const f = FEATURE[job];
  return f ? entitlements.isFeatureOn(societyId, f as never, 'read') : true;
}

// ------------------------------------------------------------------ expire-listings (BR-26-44)
export async function expireListings(societyId: number): Promise<{ expired: number; noticed: number }> {
  const at = now();
  const ctx = jobCtx(societyId);
  let expired = 0;
  let noticed = 0;
  const due = await MarketplaceListing.findAll({
    where: { societyId, status: 'ACTIVE', expiresAt: { [Op.lte]: at } },
    attributes: ['id'],
    limit: 1000,
  });
  for (const { id } of due)
    await sequelize.transaction(async t => {
      const r = await MarketplaceListing.findOne({
        where: { id, status: 'ACTIVE', expiresAt: { [Op.lte]: at } },
        transaction: t,
        lock: t.LOCK.UPDATE,
      });
      if (!r) return;
      await r.update({ status: 'EXPIRED', version: Number(r.version) + 1 }, { transaction: t });
      await communityAudit(
        ctx,
        {
          action: 'community.listing.expired',
          entityType: ENTITY.listing,
          entityId: Number(r.id),
          before: { status: 'ACTIVE' },
          after: { status: 'EXPIRED' },
          system: true,
        },
        t,
      );
      notifyAfterCommit(t, {
        templateKey: 'community.listing_expired',
        recipients: [Number(r.sellerUserId)],
        data: { title: r.title, link: `/community/listings/${r.id}` },
        societyId,
      });
      emitAfterCommit(t, ROOM.community(societyId), RT.listingChanged, {
        listingId: Number(r.id),
        status: 'EXPIRED',
      });
      expired++;
    });
  const soon = await MarketplaceListing.findAll({
    where: {
      societyId,
      status: 'ACTIVE',
      expiryNoticeSentAt: null,
      expiresAt: { [Op.gt]: at, [Op.lte]: addDays(at, 3) },
    },
    attributes: ['id'],
    limit: 1000,
  });
  for (const { id } of soon)
    await sequelize.transaction(async t => {
      const r = await MarketplaceListing.findOne({
        where: { id, status: 'ACTIVE', expiryNoticeSentAt: null },
        transaction: t,
        lock: t.LOCK.UPDATE,
      });
      if (!r) return;
      await r.update({ expiryNoticeSentAt: at }, { transaction: t });
      notifyAfterCommit(t, {
        templateKey: 'community.listing_expiring',
        recipients: [Number(r.sellerUserId)],
        data: { title: r.title, expiresAt: r.expiresAt!.toISOString(), link: `/community/listings/${r.id}` },
        societyId,
        dedupeKey: `le:${r.id}:${istDate(r.expiresAt!)}`,
      });
      noticed++;
    });
  return { expired, noticed };
}

// ------------------------------------------------------------------ lostfound-expire (BR-26-57)
export async function expireLostFound(societyId: number): Promise<number> {
  const at = now();
  const ctx = jobCtx(societyId);
  let n = 0;
  const due = await LostFoundItem.findAll({
    where: { societyId, status: { [Op.in]: ['OPEN', 'CLAIM_PENDING'] }, expiresAt: { [Op.lte]: at } },
    attributes: ['id'],
    limit: 1000,
  });
  for (const { id } of due)
    await sequelize.transaction(async t => {
      const r = await LostFoundItem.findOne({
        where: { id, status: { [Op.in]: ['OPEN', 'CLAIM_PENDING'] }, expiresAt: { [Op.lte]: at } },
        transaction: t,
        lock: t.LOCK.UPDATE,
      });
      if (!r) return;
      const from = r.status;
      await r.update({ status: 'EXPIRED', version: Number(r.version) + 1 }, { transaction: t });
      await communityAudit(
        ctx,
        {
          action: 'community.lost_found.expired',
          entityType: ENTITY.lostFound,
          entityId: Number(r.id),
          before: { status: from },
          after: { status: 'EXPIRED' },
          system: true,
        },
        t,
      );
      emitAfterCommit(t, ROOM.community(societyId), RT.lostFoundChanged, {
        itemId: Number(r.id),
        status: 'EXPIRED',
      });
      n++;
    });
  return n;
}

// ------------------------------------------------------------------ counter-repair (BR-26-65)
interface Counter {
  table: string;
  column: string;
  /** Correlated SQL of the true value for row alias `x`. */
  truth: string;
}
const COUNTERS: Counter[] = [
  {
    table: 'posts',
    column: 'commentCount',
    truth:
      "(SELECT COUNT(*) FROM post_comments c WHERE c.postId = x.id AND c.status = 'PUBLISHED' AND c.deletedAt IS NULL)",
  },
  {
    table: 'posts',
    column: 'reactionCount',
    truth: '(SELECT COUNT(*) FROM post_reactions r WHERE r.postId = x.id)',
  },
  {
    table: 'posts',
    column: 'openReportCount',
    truth:
      "(SELECT COUNT(*) FROM post_reports p WHERE p.kind = 'REPORT' AND p.status = 'OPEN' AND p.targetType = 'POST' AND p.targetId = x.id)",
  },
  {
    table: 'post_comments',
    column: 'replyCount',
    truth:
      "(SELECT COUNT(*) FROM post_comments c WHERE c.parentCommentId = x.id AND c.status = 'PUBLISHED' AND c.deletedAt IS NULL)",
  },
  {
    table: 'post_comments',
    column: 'reactionCount',
    truth: '(SELECT COUNT(*) FROM post_reactions r WHERE r.commentId = x.id)',
  },
  {
    table: 'post_comments',
    column: 'openReportCount',
    truth:
      "(SELECT COUNT(*) FROM post_reports p WHERE p.kind = 'REPORT' AND p.status = 'OPEN' AND p.targetType = 'COMMENT' AND p.targetId = x.id)",
  },
  {
    table: 'marketplace_listings',
    column: 'openReportCount',
    truth:
      "(SELECT COUNT(*) FROM post_reports p WHERE p.kind = 'REPORT' AND p.status = 'OPEN' AND p.targetType = 'LISTING' AND p.targetId = x.id)",
  },
  {
    table: 'lost_found_items',
    column: 'openReportCount',
    truth:
      "(SELECT COUNT(*) FROM post_reports p WHERE p.kind = 'REPORT' AND p.status = 'OPEN' AND p.targetType = 'LOST_FOUND' AND p.targetId = x.id)",
  },
  {
    table: '`groups`',
    column: 'memberCount',
    truth: "(SELECT COUNT(*) FROM group_members m WHERE m.groupId = x.id AND m.status = 'ACTIVE')",
  },
  {
    table: 'events',
    column: 'confirmedHeadCount',
    truth:
      "(SELECT COALESCE(SUM(1 + v.guestCount), 0) FROM event_rsvps v WHERE v.eventId = x.id AND v.status = 'GOING')",
  },
];

/** Recomputes every counter of one society from the rows and fixes drift; returns the number of fixed values. */
export async function repairCounters(societyId: number): Promise<number> {
  let fixes = 0;
  for (const c of COUNTERS) {
    const rows = await sequelize.query<{ id: number; truth: number }>(
      `SELECT x.id, ${c.truth} AS truth FROM ${c.table} x WHERE x.societyId = :societyId HAVING truth <> (SELECT y.${c.column} FROM ${c.table} y WHERE y.id = x.id)`,
      { replacements: { societyId }, type: QueryTypes.SELECT },
    );
    for (const r of rows) {
      await sequelize.query(
        `UPDATE ${c.table} SET ${c.column} = :v WHERE id = :id AND societyId = :societyId`,
        {
          replacements: { v: Number(r.truth), id: r.id, societyId },
        },
      );
      fixes++;
    }
  }
  if (fixes) logger.info({ societyId, fixes }, 'community counter-repair fixed drift');
  return fixes;
}

// ------------------------------------------------------------------ retention (BR-26-70, 13.4)
const BATCH = 1000;
async function deleteLoop(
  select: string,
  table: string,
  replacements: Record<string, unknown>,
  withPhotos: boolean,
): Promise<number> {
  let total = 0;
  for (;;) {
    const rows = await sequelize.query<{ id: number; photoFileIds?: unknown }>(`${select} LIMIT ${BATCH}`, {
      replacements,
      type: QueryTypes.SELECT,
    });
    if (!rows.length) return total;
    const ids = rows.map(r => Number(r.id));
    if (withPhotos) {
      const files = rows.flatMap(r => {
        const v = typeof r.photoFileIds === 'string' ? JSON.parse(r.photoFileIds) : r.photoFileIds;
        return Array.isArray(v) ? v.map(Number) : [];
      });
      if (files.length) await communityPorts().files.deleteForRetention(files);
    }
    if (table === 'post_reports')
      await sequelize.query('UPDATE post_reports SET sourceReportId = NULL WHERE sourceReportId IN (:ids)', {
        replacements: { ids },
      });
    await sequelize.query(`DELETE FROM ${table} WHERE id IN (:ids)`, { replacements: { ids } });
    total += ids.length;
    if (rows.length < BATCH) return total;
  }
}

export async function runRetention(societyId: number): Promise<Record<string, number>> {
  const at = now();
  const r = {
    societyId,
    d180: addDays(at, -180),
    d365: addDays(at, -365),
    d30: addDays(at, -30),
    d730: addDays(at, -730),
  };
  const out: Record<string, number> = {};
  // removed or deleted content, 180 days after the status change (comments and reactions of a deleted post go by CASCADE)
  out.comments = await deleteLoop(
    "SELECT id FROM post_comments WHERE societyId = :societyId AND status IN ('REMOVED','DELETED') AND updatedAt <= :d180",
    'post_comments',
    r,
    false,
  );
  out.posts = await deleteLoop(
    "SELECT id, photoFileIds FROM posts WHERE societyId = :societyId AND status IN ('REMOVED','DELETED') AND updatedAt <= :d180",
    'posts',
    r,
    true,
  );
  out.listings = await deleteLoop(
    "SELECT id, photoFileIds FROM marketplace_listings WHERE societyId = :societyId AND ((status IN ('REMOVED','DELETED') AND updatedAt <= :d180) OR (status IN ('SOLD','EXPIRED') AND COALESCE(closedAt, updatedAt) <= :d180))",
    'marketplace_listings',
    r,
    true,
  );
  out.lostFound = await deleteLoop(
    "SELECT id, photoFileIds FROM lost_found_items WHERE societyId = :societyId AND ((status IN ('REMOVED','DELETED') AND updatedAt <= :d180) OR (status IN ('RETURNED','CLOSED','EXPIRED') AND COALESCE(resolvedAt, updatedAt) <= :d180))",
    'lost_found_items',
    r,
    true,
  );
  out.ledger = await deleteLoop(
    "SELECT id FROM post_reports WHERE societyId = :societyId AND ((kind = 'REPORT' AND status IN ('UPHELD','DISMISSED') AND COALESCE(resolvedAt, updatedAt) <= :d365) OR (kind = 'SANCTION' AND status IN ('LIFTED','EXPIRED') AND COALESCE(resolvedAt, updatedAt) <= :d365) OR (kind = 'BLOCK' AND status = 'LIFTED' AND COALESCE(resolvedAt, updatedAt) <= :d30))",
    'post_reports',
    r,
    false,
  );
  out.rsvps = await deleteLoop(
    "SELECT v.id FROM event_rsvps v JOIN events e ON e.id = v.eventId WHERE v.societyId = :societyId AND e.status = 'COMPLETED' AND e.completedAt <= :d730",
    'event_rsvps',
    r,
    false,
  );
  return out;
}

// ------------------------------------------------------------------ runner
const BODY: Record<BoardJob, (societyId: number) => Promise<unknown>> = {
  [JOBS.expireListings]: expireListings,
  [JOBS.lostFoundExpire]: expireLostFound,
  [JOBS.counterRepair]: repairCounters,
  [JOBS.retention]: runRetention,
};

/** One run of a part C job (the processor body; tests call it directly). Returns the society ids it ran for. */
export async function runBoardJob(job: BoardJob, data: JobData = {}): Promise<number[]> {
  const ids = data.societyId
    ? [Number(data.societyId)]
    : (
        await Society.findAll({
          attributes: ['id'],
          where: { status: { [Op.ne]: 'CLOSED' } },
          order: [['id', 'ASC']],
        })
      ).map(s => Number(s.id));
  const ran: number[] = [];
  for (const societyId of ids) {
    if (!(await boardJobMayRun(societyId, job))) continue;
    try {
      await BODY[job](societyId);
      ran.push(societyId);
    } catch (err) {
      logger.error({ err, job, societyId }, 'community job failed for a society');
    }
  }
  return ran;
}

let registered = false;
export function registerBoardJobs(): void {
  registerQueue(
    COMMUNITY_QUEUE,
    'Community: listing and lost and found expiry, events, sanctions, counters, retention',
    5,
  );
  if (registered) return;
  registered = true;
  for (const job of Object.keys(BODY) as BoardJob[]) {
    registerProcessor(COMMUNITY_QUEUE, job, data => runBoardJob(job, data));
    registerRepeatable(COMMUNITY_QUEUE, job, SCHEDULE[job]);
  }
}
