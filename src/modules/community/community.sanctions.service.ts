import { Op, QueryTypes, type WhereOptions } from 'sequelize';
import { PostReport, SocietyMember, sequelize } from '../../models';
import { addMinutes, now } from '../../lib/clock';
import { logger } from '../../lib/logger';
import { computeAccess } from '../access-control/access-control.public';
import { systemCtx, type Ctx } from '../../types/context';
import { ValidationError } from '../../utils/errors';
import { ENTITY, ERR, LIMITS, PERM, type SanctionReason, type SanctionType } from './community.constants';
import { activeBan, has, societyIdOf, userIdOf } from './community.access';
import { communityAudit } from './community.audit';
import { authorResolver } from './community.authors';
import { communitySettings } from './community.settings';
import { communityError, invalidState, notFound, permissionDenied, selfAction } from './community.errors';
import { defaultUnitsOf, n } from './community.feed.common';
import { notifyAfterCommit } from './community.notify';
import { page, type Page } from './community.paging';
import { ROOM, RT, emitAfterCommit } from './community.realtime';
import { BY_REPORT, resolveReports } from './community.targets';

/** Part A sanctions (8.12, BR-26-26, 27): warnings, posting bans, lift, user history, job `community:sanction-expire`. */

export interface SanctionDto {
  id: number;
  userId: number;
  displayName: string;
  unitLabel: string | null;
  sanctionType: SanctionType;
  reasonCode: SanctionReason;
  note: string | null;
  status: 'ACTIVE' | 'LIFTED' | 'EXPIRED';
  endsAt: string | null;
  issuedBy: string;
  createdAt: string;
  liftedAt: string | null;
}

const iso = (d: Date | null | undefined) => (d ? new Date(d).toISOString() : null);
/** ACTIVE rows whose `endsAt` passed read as EXPIRED (6.2 "job or read time"). */
const liveStatus = (r: PostReport): SanctionDto['status'] =>
  r.status === 'ACTIVE' && r.endsAt && new Date(r.endsAt) <= now()
    ? 'EXPIRED'
    : (r.status as SanctionDto['status']);

async function sanctionDtos(ctx: Ctx, rows: PostReport[]): Promise<SanctionDto[]> {
  if (!rows.length) return [];
  const sid = societyIdOf(ctx);
  const s = await communitySettings(sid);
  const units = await defaultUnitsOf(
    sid,
    rows.map(r => n(r.targetUserId)),
  );
  const refs = [
    ...rows.map(r => ({ userId: n(r.targetUserId), unitId: units.get(n(r.targetUserId)) ?? null })),
    ...rows.map(r => ({ userId: n(r.actorUserId) })),
  ];
  const book = await authorResolver(ctx, s, { moderatorView: true }).load(refs);
  return rows.map(r => {
    const a = book.get(n(r.targetUserId), units.get(n(r.targetUserId)) ?? null);
    const status = liveStatus(r);
    return {
      id: n(r.id),
      userId: n(r.targetUserId),
      displayName: a.displayName,
      unitLabel: a.unitLabel,
      sanctionType: r.sanctionType!,
      reasonCode: r.reasonCode!,
      note: r.details ?? null,
      status,
      endsAt: iso(r.endsAt),
      issuedBy: book.get(n(r.actorUserId)).displayName,
      createdAt: iso(r.createdAt)!,
      liftedAt: status === 'LIFTED' ? iso(r.resolvedAt) : null,
    };
  });
}

// ------------------------------------------------------------------ list
export interface SanctionsQuery {
  userId?: number;
  sanctionType?: SanctionType;
  status?: 'ACTIVE' | 'LIFTED' | 'EXPIRED';
  sortBy: 'createdAt' | 'endsAt';
  page: number;
  limit: number;
}

export async function listSanctions(ctx: Ctx, q: SanctionsQuery): Promise<Page<SanctionDto>> {
  const sid = societyIdOf(ctx);
  const at = now();
  const where: Record<string | symbol, unknown> = { societyId: sid, kind: 'SANCTION' };
  if (q.userId) where.targetUserId = q.userId;
  if (q.sanctionType) where.sanctionType = q.sanctionType;
  if (q.status === 'ACTIVE')
    Object.assign(where, { status: 'ACTIVE', [Op.or]: [{ endsAt: null }, { endsAt: { [Op.gt]: at } }] });
  else if (q.status === 'EXPIRED')
    where[Op.or] = [{ status: 'EXPIRED' }, { status: 'ACTIVE', endsAt: { [Op.lte]: at } }];
  else if (q.status === 'LIFTED') where.status = 'LIFTED';
  const { rows, count } = await PostReport.findAndCountAll({
    where: where as WhereOptions,
    order: [
      [q.sortBy, 'DESC'],
      ['id', 'DESC'],
    ],
    limit: q.limit,
    offset: (q.page - 1) * q.limit,
  });
  return page(await sanctionDtos(ctx, rows), q.page, q.limit, count);
}

// ------------------------------------------------------------------ issue
export interface SanctionInput {
  userId: number;
  sanctionType: SanctionType;
  reasonCode: SanctionReason;
  note: string;
  endsAt?: string | null;
  sourceReportId?: number;
}

export async function issueSanction(ctx: Ctx, b: SanctionInput): Promise<SanctionDto> {
  const sid = societyIdOf(ctx);
  const me = userIdOf(ctx);
  const ban = b.sanctionType === 'POSTING_BAN';
  if (!has(ctx, ban ? PERM.postsApprove : PERM.postsEdit)) throw permissionDenied();
  if (b.userId === me) throw selfAction('You cannot sanction yourself');
  const at = now();
  let endsAt: Date | null;
  if (!ban) endsAt = addMinutes(at, LIMITS.warningDays * 24 * 60);
  else if (b.endsAt === undefined || b.endsAt === null) endsAt = null;
  else {
    endsAt = new Date(b.endsAt);
    const min = addMinutes(at, LIMITS.banMinHours * 60);
    const max = addMinutes(at, LIMITS.banMaxDays * 24 * 60);
    if (endsAt < min || endsAt > max)
      throw new ValidationError([
        { field: 'endsAt', message: 'Choose an end between 1 hour and 365 days from now' },
      ]);
  }
  const row = await sequelize.transaction(async t => {
    // serialise sanctions of one user on their membership row (one ACTIVE ban, BR-26-26)
    const member = await SocietyMember.findOne({
      where: { societyId: sid, userId: b.userId, status: 'ACTIVE' },
      order: [['id', 'ASC']],
      transaction: t,
      lock: t.LOCK.UPDATE,
    });
    if (!member) throw notFound('User not found');
    if ((await computeAccess(sid, b.userId)).permissions.includes(PERM.postsApprove))
      throw communityError(ERR.cannotSanctionModerator);
    if (ban && (await activeBan(sid, b.userId, t))) throw communityError(ERR.sanctionActive);
    let source: PostReport | null = null;
    if (b.sourceReportId) {
      source = await PostReport.findOne({
        where: { id: b.sourceReportId, societyId: sid, kind: 'REPORT' },
        transaction: t,
      });
      if (!source) throw notFound('Report not found');
    }
    const created = await PostReport.create(
      {
        societyId: sid,
        kind: 'SANCTION',
        targetType: 'USER',
        targetId: b.userId,
        targetUserId: b.userId,
        actorUserId: me,
        reasonCode: b.reasonCode,
        details: b.note,
        sanctionType: b.sanctionType,
        status: 'ACTIVE',
        endsAt,
        sourceReportId: source ? n(source.id) : null,
        createdBy: me,
        updatedBy: me,
      },
      { transaction: t },
    );
    if (source) {
      const spec = source.targetType === 'USER' ? null : BY_REPORT[source.targetType];
      await resolveReports(ctx, spec, source.targetType, n(source.targetId), 'UPHELD', t, b.note);
    }
    await communityAudit(
      ctx,
      {
        action: 'community.sanction.issued',
        entityType: ENTITY.sanction,
        entityId: n(created.id),
        after: {
          userId: b.userId,
          sanctionType: b.sanctionType,
          reasonCode: b.reasonCode,
          endsAt: iso(endsAt),
          sourceReportId: created.sourceReportId ?? null,
        },
        reason: b.note,
      },
      t,
    );
    notifyAfterCommit(t, {
      templateKey: ban ? 'community.posting_banned' : 'community.warning_issued',
      recipients: [b.userId],
      data: ban
        ? { endsAt: iso(endsAt), note: b.note, link: '/community/posts' }
        : { reasonCode: b.reasonCode, note: b.note, link: '/community/posts' },
      societyId: sid,
    });
    if (ban)
      emitAfterCommit(t, ROOM.user(b.userId), RT.restrictionChanged, { banned: true, endsAt: iso(endsAt) });
    return created;
  });
  return (await sanctionDtos(ctx, [row]))[0]!;
}

// ------------------------------------------------------------------ lift
export async function liftSanction(ctx: Ctx, id: number, b: { note: string }): Promise<SanctionDto> {
  const sid = societyIdOf(ctx);
  const me = userIdOf(ctx);
  const row = await sequelize.transaction(async t => {
    const r = await PostReport.findOne({
      where: { id, societyId: sid, kind: 'SANCTION' },
      transaction: t,
      lock: t.LOCK.UPDATE,
    });
    if (!r) throw notFound('Sanction not found');
    const ban = r.sanctionType === 'POSTING_BAN';
    if (!has(ctx, ban ? PERM.postsApprove : PERM.postsEdit)) throw permissionDenied();
    if (liveStatus(r) !== 'ACTIVE') throw invalidState('Only an active sanction can be lifted');
    await r.update(
      {
        status: 'LIFTED',
        resolvedBy: me,
        resolvedAt: now(),
        resolutionNote: b.note,
        version: n(r.version) + 1,
        updatedBy: me,
      },
      { transaction: t },
    );
    await communityAudit(
      ctx,
      {
        action: 'community.sanction.lifted',
        entityType: ENTITY.sanction,
        entityId: n(r.id),
        before: { status: 'ACTIVE' },
        after: { status: 'LIFTED' },
        reason: b.note,
      },
      t,
    );
    if (ban) {
      notifyAfterCommit(t, {
        templateKey: 'community.posting_ban_lifted',
        recipients: [n(r.targetUserId)],
        data: { link: '/community/posts' },
        societyId: sid,
      });
      const still = await activeBan(sid, n(r.targetUserId), t);
      emitAfterCommit(t, ROOM.user(n(r.targetUserId)), RT.restrictionChanged, {
        banned: !!still,
        endsAt: iso(still?.endsAt ?? null),
      });
    }
    return r;
  });
  return (await sanctionDtos(ctx, [row]))[0]!;
}

// ------------------------------------------------------------------ user history and stats
export interface UserStats {
  removed90d: number;
  warnings180d: number;
  activeBan: { id: number; endsAt: string | null } | null;
  openReportsAgainst: number;
}

/** BR-26-26 hint numbers for a set of users: removals in 90 days, warnings in 180 days, the active ban, open reports against them. */
export async function userStats(societyId: number, userIds: number[]): Promise<Map<number, UserStats>> {
  const out = new Map<number, UserStats>();
  const ids = [...new Set(userIds.map(n))];
  if (!ids.length) return out;
  const at = now();
  const d90 = addMinutes(at, -90 * 24 * 60);
  const d180 = addMinutes(at, -LIMITS.warningDays * 24 * 60);
  const removed = await sequelize.query<{ u: number; c: number }>(
    `SELECT u, SUM(c) AS c FROM (
       SELECT authorUserId AS u, COUNT(*) AS c FROM posts WHERE societyId = :sid AND status = 'REMOVED' AND moderatedAt >= :d90 AND authorUserId IN (:ids) GROUP BY authorUserId
       UNION ALL SELECT authorUserId, COUNT(*) FROM post_comments WHERE societyId = :sid AND status = 'REMOVED' AND moderatedAt >= :d90 AND authorUserId IN (:ids) GROUP BY authorUserId
       UNION ALL SELECT sellerUserId, COUNT(*) FROM marketplace_listings WHERE societyId = :sid AND status = 'REMOVED' AND moderatedAt >= :d90 AND sellerUserId IN (:ids) GROUP BY sellerUserId
       UNION ALL SELECT reporterUserId, COUNT(*) FROM lost_found_items WHERE societyId = :sid AND status = 'REMOVED' AND moderatedAt >= :d90 AND reporterUserId IN (:ids) GROUP BY reporterUserId
     ) x GROUP BY u`,
    { replacements: { sid: societyId, d90, ids }, type: QueryTypes.SELECT },
  );
  const ledger = await PostReport.findAll({
    where: {
      societyId,
      targetUserId: { [Op.in]: ids },
      [Op.or]: [
        { kind: 'SANCTION', sanctionType: 'WARNING', createdAt: { [Op.gte]: d180 } },
        { kind: 'SANCTION', sanctionType: 'POSTING_BAN', status: 'ACTIVE' },
        { kind: 'REPORT', status: 'OPEN' },
      ],
    },
    order: [['id', 'DESC']],
  });
  for (const id of ids)
    out.set(id, { removed90d: 0, warnings180d: 0, activeBan: null, openReportsAgainst: 0 });
  for (const r of removed) out.get(n(r.u))!.removed90d = n(r.c);
  for (const r of ledger) {
    const st = out.get(n(r.targetUserId))!;
    if (r.kind === 'REPORT') st.openReportsAgainst++;
    else if (r.sanctionType === 'WARNING') st.warnings180d++;
    else if (!st.activeBan && (!r.endsAt || new Date(r.endsAt) > at))
      st.activeBan = { id: n(r.id), endsAt: iso(r.endsAt) };
  }
  return out;
}

export async function userHistory(ctx: Ctx, userId: number) {
  const sid = societyIdOf(ctx);
  const known = await SocietyMember.count({ where: { societyId: sid, userId } });
  if (!known) throw notFound('User not found');
  const s = await communitySettings(sid);
  const unitId = (await defaultUnitsOf(sid, [userId])).get(userId) ?? null;
  const a = (await authorResolver(ctx, s, { moderatorView: true }).load([{ userId, unitId }])).get(
    userId,
    unitId,
  );
  const st = (await userStats(sid, [userId])).get(userId)!;
  const recent = await PostReport.findAll({
    where: { societyId: sid, kind: 'SANCTION', targetUserId: userId },
    order: [
      ['createdAt', 'DESC'],
      ['id', 'DESC'],
    ],
    limit: 10,
  });
  return {
    userId,
    displayName: a.displayName,
    unitLabel: a.unitLabel,
    removed90d: st.removed90d,
    warnings180d: st.warnings180d,
    activeBan: st.activeBan,
    openReportsAgainst: st.openReportsAgainst,
    recentSanctions: await sanctionDtos(ctx, recent),
  };
}

// ------------------------------------------------------------------ job community:sanction-expire (9.1)
/**
 * ACTIVE SANCTION rows with `endsAt <= now` → EXPIRED, audit `community.sanction.expired` (actor system); a ban that ends tells the user's
 * room. Status guard per row, so a second run is a no-op. The request-time ban check never relies on it (BR-26-27).
 */
export async function runSanctionExpire(): Promise<{ expired: number }> {
  let expired = 0;
  for (;;) {
    const due = await PostReport.findAll({
      where: { kind: 'SANCTION', status: 'ACTIVE', endsAt: { [Op.lte]: now() } },
      attributes: ['id', 'societyId'],
      order: [['id', 'ASC']],
      limit: 500,
    });
    if (!due.length) break;
    for (const d of due) {
      try {
        await sequelize.transaction(async t => {
          const r = await PostReport.findOne({
            where: { id: d.id, kind: 'SANCTION', status: 'ACTIVE', endsAt: { [Op.lte]: now() } },
            transaction: t,
            lock: t.LOCK.UPDATE,
          });
          if (!r) return;
          await r.update({ status: 'EXPIRED', version: n(r.version) + 1 }, { transaction: t });
          const ctx: Ctx = {
            ...systemCtx('community:sanction-expire'),
            society: {
              id: n(r.societyId),
              name: '',
              status: 'ACTIVE',
              timezone: 'Asia/Kolkata',
              planKey: '',
            },
          };
          await communityAudit(
            ctx,
            {
              action: 'community.sanction.expired',
              entityType: ENTITY.sanction,
              entityId: n(r.id),
              before: { status: 'ACTIVE' },
              after: { status: 'EXPIRED' },
              system: true,
            },
            t,
          );
          if (r.sanctionType === 'POSTING_BAN')
            emitAfterCommit(t, ROOM.user(n(r.targetUserId)), RT.restrictionChanged, {
              banned: false,
              endsAt: null,
            });
          expired++;
        });
      } catch (err) {
        logger.error({ err, id: n(d.id) }, 'community sanction expire failed');
        throw err;
      }
    }
    if (due.length < 500) break;
  }
  return { expired };
}
