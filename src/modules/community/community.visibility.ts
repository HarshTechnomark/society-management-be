import { Op, literal, type WhereOptions } from 'sequelize';
import type { Ctx } from '../../types/context';
import { PERM } from './community.constants';
import { has, societyIdOf } from './community.access';
import { permissionDenied } from './community.errors';

/**
 * The ONE visibility scope of module 26 (13.1): lists, counts, search and single reads use the same SQL, so a count never includes a row
 * the caller cannot open, and a row outside the scope answers `404 NOT_FOUND` (`findOne({ where: { id, ...visibleTo(...) } })`).
 *
 * Resident mode (default) applies, per kind:
 * - society of `ctx`, not soft deleted;
 * - public statuses (below) — plus the caller's own rows when `own` says so;
 * - BR-26-7 blocks: rows whose author the caller blocked are left out (the blocked user still sees the blocker's rows);
 * - BR-26-8 reporter hide: rows the caller reported (REPORT row, any status) are left out;
 * - BR-26-5 groups: a group post / member list is readable when the group is ACTIVE and OPEN, or the caller is an ACTIVE member;
 * - BR-26-6 events: audience ALL / OWNERS / TENANTS / BUILDING / GROUP; the organiser always sees their own events; event-gallery posts
 *   follow their event.
 * Moderator mode (`mode: 'moderator'`, needs `community.posts.view`, or `community.events.view` for events) keeps only the society and
 * soft-delete filters (plus `statuses` when given): moderators see everything, blocks and reports included (BR-26-7, README D10).
 *
 * The SQL uses the query's table alias: Sequelize aliases a plain `findAll` by the model name (`Post`, `PostComment`, ...), the default
 * here; pass `alias` for raw SQL or includes. Ids are inlined as numbers (never user strings).
 */
export type VisibleKind = 'post' | 'comment' | 'listing' | 'lostFound' | 'event' | 'group' | 'groupMember';
export interface VisibleOptions {
  alias?: string;
  mode?: 'resident' | 'moderator';
  /** Own rows beyond the public statuses: `pending` adds own PENDING_REVIEW, `any` adds own rows in every non-deleted status. */
  own?: 'none' | 'pending' | 'any';
  /** Replaces the public statuses (for example one lost and found status). In moderator mode it filters the statuses. */
  statuses?: readonly string[];
}

const ALIAS: Record<VisibleKind, string> = {
  post: 'Post',
  comment: 'PostComment',
  listing: 'MarketplaceListing',
  lostFound: 'LostFoundItem',
  event: 'CommunityEvent',
  group: 'Group',
  groupMember: 'GroupMember',
};
/** Statuses a resident sees on other people's rows. */
export const PUBLIC_STATUSES: Record<VisibleKind, readonly string[]> = {
  post: ['PUBLISHED'],
  comment: ['PUBLISHED'],
  listing: ['ACTIVE'],
  lostFound: ['OPEN', 'CLAIM_PENDING', 'CLAIM_ACCEPTED', 'RETURNED', 'CLOSED', 'EXPIRED'],
  event: ['PUBLISHED', 'CANCELLED', 'COMPLETED'],
  group: ['ACTIVE', 'ARCHIVED'],
  groupMember: ['ACTIVE'],
};
const OWNER_COL: Record<VisibleKind, string | null> = {
  post: 'authorUserId',
  comment: 'authorUserId',
  listing: 'sellerUserId',
  lostFound: 'reporterUserId',
  event: 'organiserUserId',
  group: 'createdBy',
  groupMember: 'userId',
};
const REPORT_TARGET: Partial<Record<VisibleKind, string>> = {
  post: 'POST',
  comment: 'COMMENT',
  listing: 'LISTING',
  lostFound: 'LOST_FOUND',
};
const PARANOID: Record<VisibleKind, boolean> = {
  post: true,
  comment: true,
  listing: true,
  lostFound: true,
  event: true,
  group: true,
  groupMember: false,
};
const DEFAULT_OWN: Record<VisibleKind, NonNullable<VisibleOptions['own']>> = {
  post: 'none',
  comment: 'none',
  listing: 'none',
  lostFound: 'none',
  event: 'any',
  group: 'any',
  groupMember: 'none',
};

const q = (s: string) => `\`${s.replace(/`/g, '')}\``;
const n = (v: unknown) => {
  const x = Number(v);
  if (!Number.isSafeInteger(x)) throw new Error('visibleTo: not an id');
  return x;
};
const list = (vals: readonly string[]) => vals.map(v => `'${v.replace(/[^A-Z_]/g, '')}'`).join(',');

/** SQL: the caller is an ACTIVE member of the group in column `groupCol`. */
const activeMemberSql = (me: number, groupCol: string) =>
  `EXISTS (SELECT 1 FROM group_members cvm WHERE cvm.groupId = ${groupCol} AND cvm.userId = ${me} AND cvm.status = 'ACTIVE')`;
/** SQL: the group's content (posts, comments, member list) is readable (BR-26-5). */
const groupReadableSql = (sid: number, me: number, groupCol: string) =>
  `EXISTS (SELECT 1 FROM \`groups\` cvg WHERE cvg.id = ${groupCol} AND cvg.societyId = ${sid} AND cvg.deletedAt IS NULL AND ((cvg.status = 'ACTIVE' AND cvg.joinPolicy = 'OPEN') OR ${activeMemberSql(me, 'cvg.id')}))`;

/** SQL: an event row (alias `a`) is visible to the caller by audience (BR-26-6) or as its organiser. */
function eventAudienceSql(ctx: Ctx, a: string, statuses: readonly string[]): string {
  const me = n(ctx.user?.id);
  const links = ctx.unitLinks ?? [];
  const owner = links.some(l => l.relation === 'OWNER');
  const tenant = links.some(l => l.relation === 'TENANT');
  const units = (ctx.unitIds ?? []).map(n);
  const building = units.length
    ? `${a}.buildingId IN (SELECT cvu.buildingId FROM units cvu WHERE cvu.id IN (${units.join(',')}))`
    : '0';
  const audience = [
    `${a}.audience = 'ALL'`,
    owner ? `${a}.audience = 'OWNERS'` : null,
    tenant ? `${a}.audience = 'TENANTS'` : null,
    `(${a}.audience = 'BUILDING' AND ${building})`,
    `(${a}.audience = 'GROUP' AND ${activeMemberSql(me, `${a}.groupId`)})`,
  ].filter(Boolean);
  return `(${a}.status IN (${list(statuses)}) AND (${audience.join(' OR ')}))`;
}

export function visibleToSql(ctx: Ctx, kind: VisibleKind, o: VisibleOptions = {}): string {
  const sid = n(societyIdOf(ctx));
  const a = q(o.alias ?? ALIAS[kind]);
  const parts: string[] = [`${a}.societyId = ${sid}`];
  if (PARANOID[kind]) parts.push(`${a}.deletedAt IS NULL`);

  if (o.mode === 'moderator') {
    const perm = kind === 'event' ? PERM.eventsView : PERM.postsView;
    if (!has(ctx, perm)) throw permissionDenied();
    if (o.statuses?.length) parts.push(`${a}.status IN (${list(o.statuses)})`);
    return parts.join(' AND ');
  }

  const me = n(ctx.user?.id);
  const statuses = o.statuses ?? PUBLIC_STATUSES[kind];
  const own = o.own ?? DEFAULT_OWN[kind];
  const ownerCol = OWNER_COL[kind];
  const mine =
    kind === 'lostFound'
      ? `(${a}.reporterUserId = ${me} OR ${a}.counterpartyUserId = ${me})`
      : ownerCol
        ? `${a}.${ownerCol} = ${me}`
        : '0';
  const ownStatus =
    own === 'any' ? `(${mine})` : own === 'pending' ? `(${mine} AND ${a}.status = 'PENDING_REVIEW')` : null;

  if (kind === 'event') {
    const vis = eventAudienceSql(ctx, a, statuses);
    parts.push(ownStatus ? `(${vis} OR ${ownStatus})` : vis);
    return parts.join(' AND ');
  }

  const pub = `${a}.status IN (${list(statuses)})`;
  parts.push(ownStatus ? `(${pub} OR ${ownStatus})` : pub);

  // BR-26-7 blocks (the caller's own blocks hide the other user's rows)
  if (kind !== 'group' && ownerCol)
    parts.push(
      `NOT EXISTS (SELECT 1 FROM post_reports cvb WHERE cvb.societyId = ${sid} AND cvb.kind = 'BLOCK' AND cvb.status = 'ACTIVE' AND cvb.actorUserId = ${me} AND cvb.targetUserId = ${a}.${ownerCol})`,
    );
  // BR-26-8 reporter hide
  const target = REPORT_TARGET[kind];
  if (target)
    parts.push(
      `NOT EXISTS (SELECT 1 FROM post_reports cvr WHERE cvr.societyId = ${sid} AND cvr.kind = 'REPORT' AND cvr.actorUserId = ${me} AND cvr.targetType = '${target}' AND cvr.targetId = ${a}.id)`,
    );
  // BR-26-5 groups, BR-26-6 events of gallery posts
  if (kind === 'post') {
    parts.push(`(${a}.groupId IS NULL OR ${groupReadableSql(sid, me, `${a}.groupId`)})`);
    parts.push(
      `(${a}.eventId IS NULL OR EXISTS (SELECT 1 FROM events cve WHERE cve.id = ${a}.eventId AND cve.societyId = ${sid} AND cve.deletedAt IS NULL AND (${eventAudienceSql(ctx, 'cve', PUBLIC_STATUSES.event)} OR cve.organiserUserId = ${me})))`,
    );
  }
  if (kind === 'groupMember') parts.push(groupReadableSql(sid, me, `${a}.groupId`));
  return parts.join(' AND ');
}

/** `where` fragment for `findAll` / `count` / `findOne`: `{ where: { [Op.and]: [filters, visibleTo(ctx, 'post')] } }` (never spread two `Op.and`). */
export function visibleTo(ctx: Ctx, kind: VisibleKind, o: VisibleOptions = {}): WhereOptions {
  return { [Op.and]: [literal(visibleToSql(ctx, kind, o))] } as WhereOptions;
}
