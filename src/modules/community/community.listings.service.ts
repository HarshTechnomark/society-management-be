import { Op, literal, type WhereOptions } from 'sequelize';
import { MarketplaceListing, User, sequelize } from '../../models';
import { addDays, now } from '../../lib/clock';
import { kv } from '../../lib/kv';
import type { Ctx } from '../../types/context';
import { ValidationError } from '../../utils/errors';
import { ENTITY, LIMITS, PERM, TEXT } from './community.constants';
import {
  assertNoBlockEitherWay,
  assertNotBanned,
  assertVersion,
  assertWriter,
  isModerator,
} from './community.access';
import { decideEditStatus, decideStatus } from './community.approval';
import { communityAudit } from './community.audit';
import { authorResolver, shortName } from './community.authors';
import { communityError, invalidState, permissionDenied, selfAction } from './community.errors';
import { notifyAfterCommit, toPermission } from './community.notify';
import { page } from './community.paging';
import { communityPorts } from './community.ports';
import { assertNotDuplicate, consumeRate, duplicateWindowStart } from './community.ratelimit';
import { ROOM, RT, emitAfterCommit } from './community.realtime';
import { communitySettings, type CommunitySettings } from './community.settings';
import { assertNotProhibited, filterText, mergeFilters } from './community.text';
import { visibleTo } from './community.visibility';
import { listingDtos } from './community.boards.dto';
import { listingTypeIssues } from './community.boards.validation';
import { changed, dir, escapeSql, findVisible, me, sid } from './community.boards.shared';

/** 8.20 marketplace listings (BR-26-42 to 48, section 6.5). */

const A = ENTITY.listing;
const link = (id: number) => `/community/listings/${id}`;
const filters = (s: CommunitySettings, field: string) => ({
  blockedWords: s.blockedWords,
  maskPhoneNumbers: s.maskPhoneNumbers,
  field,
});
const changedPayload = (r: MarketplaceListing) => ({ listingId: Number(r.id), status: r.status });

async function one(ctx: Ctx, s: CommunitySettings, r: MarketplaceListing) {
  return (await listingDtos(ctx, s, [r]))[0]!;
}

// ------------------------------------------------------------------ reads
export async function listListings(ctx: Ctx, q: any) {
  const s = await communitySettings(sid(ctx));
  const where: WhereOptions[] = [];
  const mine = q.mine === true;
  if (mine) {
    where.push({ sellerUserId: me(ctx) });
    where.push(visibleTo(ctx, 'listing', { own: 'any' }));
    if (q.status) where.push({ status: q.status });
  } else if (isModerator(ctx)) {
    where.push(
      visibleTo(ctx, 'listing', { mode: 'moderator', ...(q.status ? { statuses: [q.status] } : {}) }),
    );
  } else where.push(visibleTo(ctx, 'listing'));
  if (q.listingType) where.push({ listingType: q.listingType });
  if (q.category) where.push({ category: q.category });
  if (q.minPricePaise !== undefined) where.push({ pricePaise: { [Op.gte]: q.minPricePaise } });
  if (q.maxPricePaise !== undefined) where.push({ pricePaise: { [Op.lte]: q.maxPricePaise } });
  if (q.q)
    where.push(
      literal(
        `MATCH (\`MarketplaceListing\`.title, \`MarketplaceListing\`.description) AGAINST (${escapeSql(q.q)} IN BOOLEAN MODE)`,
      ),
    );
  const order: [string, 'ASC' | 'DESC'][] =
    q.sortBy === 'pricePaise'
      ? [
          ['pricePaise', dir(q.sortDir, 'ASC')],
          ['id', 'DESC'],
        ]
      : [
          ['publishedAt', dir(q.sortDir, 'DESC')],
          ['id', 'DESC'],
        ];
  const { rows, count } = await MarketplaceListing.findAndCountAll({
    where: { [Op.and]: where },
    order,
    limit: q.limit,
    offset: (q.page - 1) * q.limit,
  });
  return page(await listingDtos(ctx, s, rows), q.page, q.limit, count);
}

export async function getListing(ctx: Ctx, id: number) {
  const s = await communitySettings(sid(ctx));
  const row = await findVisible(ctx, MarketplaceListing, 'listing', id);
  return one(ctx, s, row);
}

// ------------------------------------------------------------------ create
export async function createListing(ctx: Ctx, b: any) {
  const societyId = sid(ctx);
  const s = await communitySettings(societyId);
  const at = now();
  const row = await sequelize.transaction(async t => {
    const { unitId } = await assertWriter(ctx, { settings: s, unitId: b.unitId, start: true, t });
    assertNotProhibited({ title: b.title, description: b.description });
    const title = filterText(b.title, filters(s, 'title'));
    const description = filterText(b.description ?? '', filters(s, 'description'));
    const f = mergeFilters(title, description);
    const decision = await decideStatus(ctx, {
      target: 'LISTING',
      settings: s,
      societyWordHit: f.societyWordHit,
      t,
    });
    const recent = await MarketplaceListing.findAll({
      where: { societyId, sellerUserId: me(ctx), createdAt: { [Op.gte]: duplicateWindowStart() } },
      attributes: ['title', 'description'],
      paranoid: false,
      transaction: t,
    });
    assertNotDuplicate(
      `${title.text}\n${description.text}`,
      recent.map(r => `${r.title}\n${r.description}`),
    );
    await consumeRate(ctx, 'listing', s);
    const active = decision.status === 'ACTIVE';
    const created = await MarketplaceListing.create(
      {
        societyId,
        sellerUserId: me(ctx),
        sellerUnitId: unitId,
        listingType: b.listingType,
        category: b.category,
        title: title.text,
        description: description.text,
        pricePaise: b.listingType === 'FREE' ? null : (b.pricePaise ?? null),
        isNegotiable: b.listingType === 'SELL' ? Boolean(b.isNegotiable) : false,
        itemCondition: b.listingType === 'BUY' ? null : (b.itemCondition ?? null),
        photoFileIds: b.photoFileIds ?? [],
        contactMode: b.contactMode ?? 'FLAT_LABEL',
        filterFlags: f.flags,
        status: decision.status as never,
        statusReason: (decision.statusReason as never) ?? null,
        publishedAt: active ? at : null,
        expiresAt: active ? addDays(at, s.listingExpiryDays) : null,
        createdBy: me(ctx),
        updatedBy: me(ctx),
      },
      { transaction: t },
    );
    if (b.photoFileIds?.length)
      await communityPorts().files.link(ctx, b.photoFileIds, 'listing', Number(created.id), t);
    await communityAudit(
      ctx,
      {
        action: 'community.listing.created',
        entityType: A,
        entityId: Number(created.id),
        after: {
          listingType: created.listingType,
          category: created.category,
          title: created.title,
          description: created.description,
          pricePaise: created.pricePaise,
          status: created.status,
          statusReason: created.statusReason,
          photoFileIds: created.photoFileIds,
          contactMode: created.contactMode,
        },
      },
      t,
    );
    if (decision.held) {
      const authors = await authorResolver(ctx, s, { moderatorView: true, t }).load([
        { userId: me(ctx), unitId },
      ]);
      notifyAfterCommit(t, {
        templateKey: 'community.listing_pending_review',
        recipients: [toPermission(PERM.postsApprove)],
        data: {
          title: created.title,
          sellerName: authors.get(me(ctx), unitId).displayName,
          adminLink: '/community/moderation/pending',
        },
        societyId,
      });
    }
    emitAfterCommit(t, ROOM.community(societyId), RT.listingChanged, changedPayload(created));
    return created;
  });
  return one(ctx, s, row);
}

// ------------------------------------------------------------------ owner actions
async function ownLocked(ctx: Ctx, id: number, t: import('sequelize').Transaction) {
  const row = await findVisible(ctx, MarketplaceListing, 'listing', id, t);
  if (Number(row.sellerUserId) !== me(ctx)) throw permissionDenied('Only the seller can do this');
  return row;
}

export async function updateListing(ctx: Ctx, id: number, b: any) {
  const societyId = sid(ctx);
  const s = await communitySettings(societyId);
  const row = await sequelize.transaction(async t => {
    const r = await ownLocked(ctx, id, t);
    assertVersion(r, b.version);
    if (!['ACTIVE', 'PENDING_REVIEW'].includes(r.status))
      throw invalidState('This listing can no longer be edited');
    await assertNotBanned(ctx, t);
    const merged = {
      listingType: r.listingType,
      pricePaise:
        b.pricePaise !== undefined ? b.pricePaise : r.pricePaise === null ? null : Number(r.pricePaise),
      itemCondition: b.itemCondition !== undefined ? b.itemCondition : r.itemCondition,
      isNegotiable: b.isNegotiable !== undefined ? b.isNegotiable : r.isNegotiable,
    };
    const issues = listingTypeIssues(merged);
    if (issues.length) throw new ValidationError(issues);
    assertNotProhibited({ title: b.title, description: b.description });
    const title = b.title !== undefined ? filterText(b.title, filters(s, 'title')) : null;
    const description =
      b.description !== undefined ? filterText(b.description, filters(s, 'description')) : null;
    const f = mergeFilters(
      title ?? filterText(r.title, filters(s, 'title')),
      description ?? filterText(r.description ?? '', filters(s, 'description')),
    );
    const next: Record<string, unknown> = {
      title: title?.text,
      description: description?.text,
      category: b.category,
      pricePaise: b.pricePaise !== undefined ? merged.pricePaise : undefined,
      isNegotiable: b.isNegotiable,
      itemCondition: b.itemCondition,
      photoFileIds: b.photoFileIds,
      contactMode: b.contactMode,
    };
    const prev = r.get({ plain: true }) as unknown as Record<string, unknown>;
    const diff = changed(
      { ...prev, pricePaise: prev.pricePaise === null ? null : Number(prev.pricePaise) },
      next,
    );
    const contentChanged = ['title', 'description', 'category', 'photoFileIds'].some(k => k in diff.after);
    const editStatus =
      r.status === 'ACTIVE'
        ? decideEditStatus(ctx, {
            target: 'LISTING',
            settings: s,
            societyWordHit: f.societyWordHit,
            contentChanged,
          })
        : null;
    if (b.photoFileIds) await communityPorts().files.replace(ctx, b.photoFileIds, 'listing', Number(r.id), t);
    const patch: Record<string, unknown> = {
      ...diff.after,
      filterFlags: f.flags,
      editedAt: now(),
      updatedBy: me(ctx),
      version: Number(r.version) + 1,
    };
    if (editStatus) {
      patch.status = editStatus.status;
      patch.statusReason = editStatus.statusReason;
      diff.before.status = r.status;
      diff.after.status = editStatus.status;
    }
    await r.update(patch as never, { transaction: t });
    await communityAudit(
      ctx,
      {
        action: 'community.listing.updated',
        entityType: A,
        entityId: Number(r.id),
        before: diff.before,
        after: diff.after,
      },
      t,
    );
    if (editStatus?.held) {
      const authors = await authorResolver(ctx, s, { moderatorView: true, t }).load([
        { userId: me(ctx), unitId: r.sellerUnitId },
      ]);
      notifyAfterCommit(t, {
        templateKey: 'community.listing_pending_review',
        recipients: [toPermission(PERM.postsApprove)],
        data: {
          title: r.title,
          sellerName: authors.get(me(ctx), r.sellerUnitId).displayName,
          adminLink: '/community/moderation/pending',
        },
        societyId,
      });
      emitAfterCommit(t, ROOM.community(societyId), RT.listingChanged, changedPayload(r));
    }
    return r;
  });
  return one(ctx, s, row);
}

export async function markSold(ctx: Ctx, id: number, version: number) {
  const societyId = sid(ctx);
  const s = await communitySettings(societyId);
  const row = await sequelize.transaction(async t => {
    const r = await ownLocked(ctx, id, t);
    assertVersion(r, version);
    if (r.status !== 'ACTIVE') throw invalidState('Only an active listing can be marked sold');
    await assertNotBanned(ctx, t);
    await r.update(
      { status: 'SOLD', closedAt: now(), updatedBy: me(ctx), version: Number(r.version) + 1 },
      { transaction: t },
    );
    await communityAudit(
      ctx,
      {
        action: 'community.listing.sold',
        entityType: A,
        entityId: Number(r.id),
        before: { status: 'ACTIVE' },
        after: { status: 'SOLD' },
      },
      t,
    );
    emitAfterCommit(t, ROOM.community(societyId), RT.listingChanged, changedPayload(r));
    return r;
  });
  return one(ctx, s, row);
}

export async function renewListing(ctx: Ctx, id: number, version: number) {
  const societyId = sid(ctx);
  const s = await communitySettings(societyId);
  const row = await sequelize.transaction(async t => {
    const r = await ownLocked(ctx, id, t);
    assertVersion(r, version);
    if (!['ACTIVE', 'EXPIRED'].includes(r.status))
      throw invalidState('Only an active or expired listing can be renewed');
    if (Number(r.renewCount) >= LIMITS.maxRenewals) throw communityError('LISTING_RENEW_LIMIT');
    await assertNotBanned(ctx, t);
    const before = { status: r.status, expiresAt: r.expiresAt, renewCount: Number(r.renewCount) };
    await r.update(
      {
        status: 'ACTIVE',
        expiresAt: addDays(now(), s.listingExpiryDays),
        expiryNoticeSentAt: null,
        renewCount: Number(r.renewCount) + 1,
        updatedBy: me(ctx),
        version: Number(r.version) + 1,
      },
      { transaction: t },
    );
    await communityAudit(
      ctx,
      {
        action: 'community.listing.renewed',
        entityType: A,
        entityId: Number(r.id),
        before,
        after: { status: 'ACTIVE', expiresAt: r.expiresAt, renewCount: Number(r.renewCount) },
      },
      t,
    );
    emitAfterCommit(t, ROOM.community(societyId), RT.listingChanged, changedPayload(r));
    return r;
  });
  return one(ctx, s, row);
}

const DELETABLE = ['ACTIVE', 'PENDING_REVIEW', 'EXPIRED', 'SOLD'];
export async function deleteListing(ctx: Ctx, id: number): Promise<void> {
  const societyId = sid(ctx);
  await sequelize.transaction(async t => {
    const r = await ownLocked(ctx, id, t);
    if (!DELETABLE.includes(r.status)) throw invalidState('This listing cannot be deleted now');
    const before = r.status;
    await r.update(
      { status: 'DELETED', updatedBy: me(ctx), version: Number(r.version) + 1 },
      { transaction: t },
    );
    await r.destroy({ transaction: t });
    await communityAudit(
      ctx,
      {
        action: 'community.listing.deleted',
        entityType: A,
        entityId: Number(r.id),
        before: { status: before },
        after: { status: 'DELETED' },
      },
      t,
    );
    emitAfterCommit(t, ROOM.community(societyId), RT.listingChanged, {
      listingId: Number(r.id),
      status: 'DELETED',
    });
  });
}

// ------------------------------------------------------------------ contact request (BR-26-47, 48)
export const interestKey = (listingId: number, userId: number) => `community:interest:${listingId}:${userId}`;

export async function sendInterest(ctx: Ctx, id: number, b: { message: string; shareMobile: boolean }) {
  const societyId = sid(ctx);
  const s = await communitySettings(societyId);
  const buyer = me(ctx);
  await sequelize.transaction(async t => {
    // T26-40: a SOLD or EXPIRED listing is 409 LISTING_NOT_ACTIVE (not 404) for the buyer who still has it open
    const closed = await MarketplaceListing.findOne({
      where: { id, societyId, status: { [Op.in]: ['SOLD', 'EXPIRED'] } },
      transaction: t,
    });
    if (closed && Number(closed.sellerUserId) !== buyer) throw communityError('LISTING_NOT_ACTIVE');
    const r = await findVisible(ctx, MarketplaceListing, 'listing', id, t);
    if (Number(r.sellerUserId) === buyer)
      throw selfAction('You cannot send a request about your own listing');
    if (r.status !== 'ACTIVE') throw communityError('LISTING_NOT_ACTIVE');
    if (r.contactMode !== 'CONTACT_REQUEST') throw invalidState('This seller does not take contact requests');
    const { unitId } = await assertWriter(ctx, { settings: s, t });
    await assertNoBlockEitherWay(ctx, Number(r.sellerUserId), t);
    const message = filterText(b.message, filters(s, 'message'));
    const hit = await kv().slidingWindowHit(
      interestKey(Number(r.id), buyer),
      LIMITS.interestWindowHours * 3_600_000,
      1,
    );
    if (!hit.allowed) throw communityError('LISTING_INTEREST_SENT');
    await consumeRate(ctx, 'contact', s);
    await r.increment('interestCount', { by: 1, transaction: t });
    await communityAudit(
      ctx,
      {
        action: 'community.listing.interest_sent',
        entityType: A,
        entityId: Number(r.id),
        after: { listingId: Number(r.id), requesterUserId: buyer },
      },
      t,
    );
    const authors = await authorResolver(ctx, s, { moderatorView: true, t }).load([
      { userId: buyer, unitId },
    ]);
    const a = authors.get(buyer, unitId);
    let buyerMobile: string | null = null;
    if (b.shareMobile) {
      const u = await User.findByPk(buyer, { attributes: ['mobile'], transaction: t });
      buyerMobile = u?.mobile ?? null;
    }
    const user = await User.findByPk(buyer, { attributes: ['name'], transaction: t });
    notifyAfterCommit(t, {
      templateKey: 'community.listing_interest',
      recipients: [Number(r.sellerUserId)],
      data: {
        listingTitle: r.title,
        buyerName: a.displayName === TEXT.hiddenResident ? shortName(user?.name) : a.displayName,
        buyerUnitLabel: a.unitLabel ?? '',
        message: message.text,
        ...(buyerMobile ? { buyerMobile } : {}),
        link: link(Number(r.id)),
      },
      societyId,
    });
  });
  return { sent: true };
}
