import { Op } from 'sequelize';
import {
  GroupMember,
  LocationNode,
  type Group,
  type LostFoundItem,
  type MarketplaceListing,
} from '../../models';
import type { Ctx } from '../../types/context';
import { PERM, TEXT } from './community.constants';
import { has, isModerator, userIdOf } from './community.access';
import { authorResolver, type AuthorBook } from './community.authors';
import type { CommunitySettings } from './community.settings';
import { photoDtos } from './community.ports';

/**
 * Part C response shapes (README 3.9 ListingDto, 3.10 GroupDto and GroupMemberDto, 3.11 LostFoundDto). Build them only for rows that
 * passed the visibility check (BR-26-60 photos). Keys marked "only for" in the README are left out for other callers.
 */
const iso = (d: Date | string | null | undefined): string | null =>
  d ? (d instanceof Date ? d : new Date(d)).toISOString() : null;

// ------------------------------------------------------------------ listings
export async function listingDtos(
  ctx: Ctx,
  s: CommunitySettings,
  rows: MarketplaceListing[],
  book?: AuthorBook,
): Promise<Record<string, unknown>[]> {
  const authors =
    book ??
    (await authorResolver(ctx, s).load(rows.map(r => ({ userId: r.sellerUserId, unitId: r.sellerUnitId }))));
  const me = userIdOf(ctx);
  const mod = isModerator(ctx);
  const out: Record<string, unknown>[] = [];
  for (const r of rows) {
    const owner = Number(r.sellerUserId) === me;
    const dto: Record<string, unknown> = {
      id: Number(r.id),
      listingType: r.listingType,
      category: r.category,
      title: r.title,
      description: r.description ?? '',
      pricePaise: r.pricePaise === null || r.pricePaise === undefined ? null : Number(r.pricePaise),
      isNegotiable: Boolean(r.isNegotiable),
      itemCondition: r.itemCondition ?? null,
      photos: await photoDtos(r.photoFileIds),
      contactMode: r.contactMode,
      seller: authors.get(r.sellerUserId, r.sellerUnitId),
      status: r.status,
      publishedAt: iso(r.publishedAt),
      expiresAt: iso(r.expiresAt),
      renewCount: Number(r.renewCount ?? 0),
      interestCount: owner || mod ? Number(r.interestCount ?? 0) : null,
      disclaimer: TEXT.marketplaceDisclaimer,
      version: Number(r.version),
    };
    if (owner || mod) dto.statusReason = r.statusReason ?? null;
    out.push(dto);
  }
  return out;
}

// ------------------------------------------------------------------ groups
export async function groupDtos(ctx: Ctx, rows: Group[]): Promise<Record<string, unknown>[]> {
  const me = userIdOf(ctx);
  const ids = rows.map(r => Number(r.id));
  const mine = ids.length
    ? await GroupMember.findAll({ where: { groupId: { [Op.in]: ids }, userId: me } })
    : [];
  const byGroup = new Map(mine.map(m => [Number(m.groupId), m]));
  const mod = isModerator(ctx);
  return rows.map(r => {
    const m = byGroup.get(Number(r.id));
    const creator = Number(r.createdBy) === me;
    return {
      id: Number(r.id),
      name: r.name,
      description: r.description ?? '',
      category: r.category,
      joinPolicy: r.joinPolicy,
      status: r.status,
      memberCount: Number(r.memberCount ?? 0),
      myMembership: m
        ? { id: Number(m.id), role: m.role, status: m.status, notifyMuted: Boolean(m.notifyMuted) }
        : null,
      version: Number(r.version),
      reviewNote: creator || mod ? (r.reviewNote ?? null) : null,
    };
  });
}

export async function memberDtos(
  ctx: Ctx,
  s: CommunitySettings,
  rows: GroupMember[],
  o: { groupAdmin: boolean },
): Promise<Record<string, unknown>[]> {
  const mod = has(ctx, PERM.postsView);
  const authors = await authorResolver(ctx, s, { moderatorView: mod }).load(
    rows.map(r => ({ userId: r.userId, unitId: r.unitId })),
  );
  return rows.map(r => memberDto(ctx, r, authors, o.groupAdmin || mod));
}

export function memberDto(
  ctx: Ctx,
  r: GroupMember,
  authors: AuthorBook,
  privileged: boolean,
): Record<string, unknown> {
  const a = authors.get(r.userId, r.unitId);
  const own = Number(r.userId) === ctx.user?.id;
  return {
    id: Number(r.id),
    userId: privileged ? Number(r.userId) : null,
    displayName: a.displayName,
    unitLabel: a.unitLabel,
    role: r.role,
    status: r.status,
    requestMessage: privileged ? (r.requestMessage ?? null) : null,
    joinedAt: iso(r.joinedAt),
    notifyMuted: own ? Boolean(r.notifyMuted) : null,
    version: Number(r.version),
  };
}

// ------------------------------------------------------------------ lost and found
export async function lostFoundDtos(
  ctx: Ctx,
  s: CommunitySettings,
  rows: LostFoundItem[],
): Promise<Record<string, unknown>[]> {
  const me = userIdOf(ctx);
  const mod = isModerator(ctx);
  const refs = rows.flatMap(r => [
    { userId: r.reporterUserId, unitId: r.reporterUnitId },
    ...(r.counterpartyUserId ? [{ userId: r.counterpartyUserId, unitId: r.counterpartyUnitId }] : []),
  ]);
  const authors = await authorResolver(ctx, s).load(refs);
  const nodeIds = [...new Set(rows.map(r => Number(r.locationNodeId)).filter(Boolean))];
  const nodes = nodeIds.length
    ? await LocationNode.findAll({ where: { id: { [Op.in]: nodeIds } }, attributes: ['id', 'name'] })
    : [];
  const names = new Map(nodes.map(n => [Number(n.id), n.name]));
  const out: Record<string, unknown>[] = [];
  for (const r of rows) {
    const reporter = Number(r.reporterUserId) === me;
    const party = !!r.counterpartyUserId && Number(r.counterpartyUserId) === me;
    const seesParty = reporter || party || mod;
    out.push({
      id: Number(r.id),
      kind: r.kind,
      category: r.category,
      title: r.title,
      description: r.description ?? '',
      happenedOn: String(r.happenedOn).slice(0, 10),
      locationNodeId: r.locationNodeId ? Number(r.locationNodeId) : null,
      locationName: r.locationNodeId ? (names.get(Number(r.locationNodeId)) ?? null) : null,
      locationText: r.locationText ?? null,
      heldAtDesk: Boolean(r.heldAtDesk),
      photos: await photoDtos(r.photoFileIds),
      status: r.status,
      reporter: authors.get(r.reporterUserId, r.reporterUnitId),
      counterparty:
        seesParty && r.counterpartyUserId ? authors.get(r.counterpartyUserId, r.counterpartyUnitId) : null,
      verificationNote: reporter || mod ? (r.verificationNote ?? null) : null,
      claimMessage: seesParty ? (r.counterpartyMessage ?? null) : null,
      expiresAt: iso(r.expiresAt),
      version: Number(r.version),
    });
  }
  return out;
}
