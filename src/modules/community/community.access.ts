import { Op, type Transaction } from 'sequelize';
import { PostReport } from '../../models';
import { now } from '../../lib/clock';
import type { Ctx } from '../../types/context';
import { PERM } from './community.constants';
import type { CommunitySettings } from './community.settings';
import {
  noUnit,
  notFound,
  permissionDenied,
  postingRestricted,
  roleNotAllowed,
  selfModeration,
  staleVersion,
  userBlocked,
} from './community.errors';

/**
 * Who may write, and as which flat (BR-26-2, 3, 7, 23, 27). Shared by every part. Order of the write checks (8.4): permission (route),
 * unit, role (creates only), posting ban, then rate limit and spam (`community.ratelimit.ts`) as the last step before the insert.
 */
export type Relation = 'OWNER' | 'TENANT' | 'FAMILY';
const RANK: Record<Relation, number> = { OWNER: 3, TENANT: 2, FAMILY: 1 };

export const has = (ctx: Ctx, perm: string): boolean => !!ctx.permissions?.has(perm);
/** Holder of `community.posts.view`: moderation screens, every status, author ids (BR-26-61). */
export const isModerator = (ctx: Ctx): boolean => has(ctx, PERM.postsView);
export const societyIdOf = (ctx: Ctx): number => {
  const id = ctx.society?.id;
  if (!id) throw permissionDenied();
  return id;
};
export const userIdOf = (ctx: Ctx): number => {
  const id = ctx.user?.id;
  if (!id) throw permissionDenied();
  return id;
};

/** The caller's strongest relation over all active unit links (OWNER covers CO_OWNER, FAMILY covers CARETAKER); null without a unit. */
export function strongestRelation(ctx: Ctx): Relation | null {
  let best: Relation | null = null;
  for (const l of ctx.unitLinks ?? []) if (!best || RANK[l.relation] > RANK[best]) best = l.relation;
  return best;
}

/** BR-26-2 default flat: strongest relation (OWNER, TENANT, FAMILY), lowest `unitId` on a tie; null without a unit. */
export function defaultUnitId(ctx: Ctx): number | null {
  let best: { unitId: number; rank: number } | null = null;
  for (const l of ctx.unitLinks ?? []) {
    const rank = RANK[l.relation];
    if (!best || rank > best.rank || (rank === best.rank && l.unitId < best.unitId))
      best = { unitId: l.unitId, rank };
  }
  if (best) return best.unitId;
  const ids = [...(ctx.unitIds ?? [])].sort((a, b) => a - b);
  return ids[0] ?? null;
}

/** BR-26-2: the request `unitId` when it is one of the caller's flats (else `403 PERMISSION_DENIED`), or the default flat. */
export function pickUnit(ctx: Ctx, requested?: number | null): number {
  const ids = ctx.unitIds ?? [];
  if (!ids.length) throw noUnit();
  if (requested !== undefined && requested !== null) {
    if (!ids.includes(requested)) throw permissionDenied('This flat is not yours');
    return requested;
  }
  return defaultUnitId(ctx)!;
}

/** BR-26-3: may the caller START posts, listings, events, groups and lost and found items? Owners always; tenants and family by setting. */
export function roleAllowed(
  ctx: Ctx,
  s: Pick<CommunitySettings, 'tenantsCanPost' | 'familyCanPost'>,
): boolean {
  const rel = strongestRelation(ctx);
  if (rel === 'OWNER') return true;
  if (rel === 'TENANT') return s.tenantsCanPost;
  if (rel === 'FAMILY') return s.familyCanPost;
  return false;
}

export interface ActiveBan {
  id: number;
  endsAt: Date | null;
}
/** BR-26-27: the ACTIVE POSTING_BAN of the user (status ACTIVE and `endsAt` null or in the future); never relies on the expiry job. */
export async function activeBan(
  societyId: number,
  userId: number,
  t?: Transaction,
): Promise<ActiveBan | null> {
  const row = await PostReport.findOne({
    where: {
      societyId,
      kind: 'SANCTION',
      sanctionType: 'POSTING_BAN',
      targetUserId: userId,
      status: 'ACTIVE',
      [Op.or]: [{ endsAt: null }, { endsAt: { [Op.gt]: now() } }],
    },
    order: [['id', 'DESC']],
    transaction: t,
  });
  return row ? { id: Number(row.id), endsAt: row.endsAt ?? null } : null;
}

/** `403 COMMUNITY_POSTING_RESTRICTED` with `errors[0].endsAt` when the caller is banned (BR-26-27). */
export async function assertNotBanned(ctx: Ctx, t?: Transaction): Promise<void> {
  const ban = await activeBan(societyIdOf(ctx), userIdOf(ctx), t);
  if (ban) throw postingRestricted(ban.endsAt);
}

export interface WriterOptions {
  settings: Pick<CommunitySettings, 'tenantsCanPost' | 'familyCanPost'>;
  /** Request `unitId` (BR-26-2). */
  unitId?: number | null;
  /** Creates of posts, listings, events, groups, lost and found items: apply BR-26-3. */
  start?: boolean;
  /** Writes that stay open during a posting ban (report, block, unblock, leave, NOT_GOING, delete own, withdraw a claim). */
  banExempt?: boolean;
  t?: Transaction;
}
/**
 * The common write guard of BR-26-2, 3, 27 (the route already checked `resident.community.create` or the admin key). Returns the flat the
 * row is attributed to. Order: unit (`403 COMMUNITY_NO_UNIT`), role (`403 COMMUNITY_ROLE_NOT_ALLOWED`), ban
 * (`403 COMMUNITY_POSTING_RESTRICTED`).
 */
export async function assertWriter(ctx: Ctx, o: WriterOptions): Promise<{ unitId: number }> {
  const unitId = pickUnit(ctx, o.unitId);
  if (o.start && !roleAllowed(ctx, o.settings)) throw roleNotAllowed();
  if (!o.banExempt) await assertNotBanned(ctx, o.t);
  return { unitId };
}

/** True when `blockerUserId` has an ACTIVE block on `blockedUserId` (BLOCK ledger row). */
export async function isBlocked(
  societyId: number,
  blockerUserId: number,
  blockedUserId: number,
  t?: Transaction,
): Promise<boolean> {
  if (blockerUserId === blockedUserId) return false;
  const n = await PostReport.count({
    where: {
      societyId,
      kind: 'BLOCK',
      status: 'ACTIVE',
      actorUserId: blockerUserId,
      targetUserId: blockedUserId,
    },
    transaction: t,
  });
  return n > 0;
}

/** BR-26-7: `403 COMMUNITY_USER_BLOCKED` when the owner of the content blocked the caller (comment, react, contact request, claim). */
export async function assertNotBlockedBy(ctx: Ctx, ownerUserId: number, t?: Transaction): Promise<void> {
  if (await isBlocked(societyIdOf(ctx), ownerUserId, userIdOf(ctx), t)) throw userBlocked();
}
/** BR-26-48: either side blocked the other. */
export async function assertNoBlockEitherWay(ctx: Ctx, otherUserId: number, t?: Transaction): Promise<void> {
  const sid = societyIdOf(ctx);
  const me = userIdOf(ctx);
  if ((await isBlocked(sid, otherUserId, me, t)) || (await isBlocked(sid, me, otherUserId, t)))
    throw userBlocked();
}

/** BR-26-23: a moderator never acts on their own content, proposal or request. */
export function assertNotSelfModeration(ctx: Ctx, ownerUserId: number | null | undefined): void {
  if (ownerUserId && ownerUserId === ctx.user?.id) throw selfModeration();
}

/** BR-26-66: `409 STALE_VERSION` when the client sent a version that is not the row's. */
export function assertVersion(row: { version: number }, version: number | undefined | null): void {
  if (version !== undefined && version !== null && Number(row.version) !== Number(version))
    throw staleVersion();
}

/** A row of another society, or missing: `404 NOT_FOUND` (BR-26-1). */
export function assertSameSociety<T extends { societyId: number }>(ctx: Ctx, row: T | null | undefined): T {
  if (!row || Number(row.societyId) !== societyIdOf(ctx)) throw notFound();
  return row;
}
