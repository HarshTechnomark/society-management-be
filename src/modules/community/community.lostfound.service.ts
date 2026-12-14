import { Op, literal, type Transaction, type WhereOptions } from 'sequelize';
import { LocationNode, LostFoundItem, sequelize } from '../../models';
import { addDays, istDate, now } from '../../lib/clock';
import type { Ctx } from '../../types/context';
import { ValidationError } from '../../utils/errors';
import { ENTITY, PERM } from './community.constants';
import {
  assertNotBanned,
  assertNotBlockedBy,
  assertVersion,
  assertWriter,
  has,
  isModerator,
} from './community.access';
import { decideStatus } from './community.approval';
import { communityAudit } from './community.audit';
import { authorResolver } from './community.authors';
import { communityError, invalidState, permissionDenied, selfAction } from './community.errors';
import { notifyAfterCommit, toUsers } from './community.notify';
import { page } from './community.paging';
import { communityPorts } from './community.ports';
import { assertNotDuplicate, consumeRate, duplicateWindowStart } from './community.ratelimit';
import { ROOM, RT, emitAfterCommit } from './community.realtime';
import { communitySettings, type CommunitySettings } from './community.settings';
import { filterText, mergeFilters } from './community.text';
import { visibleTo } from './community.visibility';
import { lostFoundDtos } from './community.boards.dto';
import { LF_DEFAULT_STATUSES } from './community.boards.validation';
import { changed, dir, findVisible, likePrefix, me, sid } from './community.boards.shared';

/** 8.22 lost and found (BR-26-55 to 57, section 6.7). */

const L = ENTITY.lostFound;
const link = (id: number) => `/community/lost-found/${id}`;
const filters = (s: CommunitySettings, field: string) => ({
  blockedWords: s.blockedWords,
  maskPhoneNumbers: s.maskPhoneNumbers,
  field,
});
const changedPayload = (r: LostFoundItem) => ({ itemId: Number(r.id), status: r.status });

async function one(ctx: Ctx, s: CommunitySettings, r: LostFoundItem) {
  return (await lostFoundDtos(ctx, s, [r]))[0]!;
}

// ------------------------------------------------------------------ reads
export async function listLostFound(ctx: Ctx, q: any) {
  const s = await communitySettings(sid(ctx));
  const uid = me(ctx);
  const where: WhereOptions[] = [];
  if (q.mine) {
    where.push(
      literal(`(\`LostFoundItem\`.reporterUserId = ${uid} OR \`LostFoundItem\`.counterpartyUserId = ${uid})`),
    );
    where.push(visibleTo(ctx, 'lostFound', { own: 'any' }));
    if (q.status) where.push({ status: q.status });
  } else if (isModerator(ctx)) {
    where.push(
      visibleTo(ctx, 'lostFound', {
        mode: 'moderator',
        statuses: q.status ? [q.status] : [...LF_DEFAULT_STATUSES],
      }),
    );
  } else
    where.push(visibleTo(ctx, 'lostFound', { statuses: q.status ? [q.status] : [...LF_DEFAULT_STATUSES] }));
  if (q.kind) where.push({ kind: q.kind });
  if (q.category) where.push({ category: q.category });
  if (q.heldAtDesk !== undefined) where.push({ heldAtDesk: q.heldAtDesk });
  if (q.q) where.push({ title: { [Op.like]: likePrefix(q.q) } });
  const col = q.sortBy === 'happenedOn' ? 'happenedOn' : 'createdAt';
  const { rows, count } = await LostFoundItem.findAndCountAll({
    where: { [Op.and]: where },
    order: [
      [col, dir(q.sortDir, 'DESC')],
      ['id', 'DESC'],
    ],
    limit: q.limit,
    offset: (q.page - 1) * q.limit,
  });
  return page(await lostFoundDtos(ctx, s, rows), q.page, q.limit, count);
}

export async function getLostFound(ctx: Ctx, id: number) {
  const s = await communitySettings(sid(ctx));
  return one(ctx, s, await findVisible(ctx, LostFoundItem, 'lostFound', id));
}

// ------------------------------------------------------------------ field rules
/** BR-26-55: `happenedOn` today (society date) or up to 60 days earlier. */
function assertHappenedOn(d: string | undefined): void {
  if (d === undefined) return;
  const today = istDate();
  const earliest = istDate(addDays(new Date(`${today}T12:00:00+05:30`), -60));
  if (Number.isNaN(Date.parse(`${d}T00:00:00Z`)) || d > today || d < earliest)
    throw new ValidationError([{ field: 'happenedOn', message: 'Pick a date in the last 60 days' }]);
}
async function assertNode(
  societyId: number,
  nodeId: number | null | undefined,
  t: Transaction,
): Promise<void> {
  if (!nodeId) return;
  const n = await LocationNode.findOne({
    where: { id: nodeId, societyId },
    attributes: ['id', 'status'],
    transaction: t,
  });
  if (!n || n.status !== 'ACTIVE')
    throw new ValidationError([{ field: 'locationNodeId', message: 'Choose a place of your society' }]);
}

// ------------------------------------------------------------------ create, edit, delete
export async function createLostFound(ctx: Ctx, b: any) {
  const societyId = sid(ctx);
  const s = await communitySettings(societyId);
  assertHappenedOn(b.happenedOn);
  const row = await sequelize.transaction(async t => {
    const { unitId } = await assertWriter(ctx, { settings: s, unitId: b.unitId, start: true, t });
    await assertNode(societyId, b.locationNodeId, t);
    const title = filterText(b.title, filters(s, 'title'));
    const description = filterText(b.description ?? '', filters(s, 'description'));
    const note = b.verificationNote ? filterText(b.verificationNote, filters(s, 'verificationNote')) : null;
    const place = b.locationText ? filterText(b.locationText, filters(s, 'locationText')) : null;
    const f = mergeFilters(title, description);
    const decision = await decideStatus(ctx, {
      target: 'LOST_FOUND',
      settings: s,
      societyWordHit: f.societyWordHit,
      t,
    });
    const recent = await LostFoundItem.findAll({
      where: { societyId, reporterUserId: me(ctx), createdAt: { [Op.gte]: duplicateWindowStart() } },
      attributes: ['title', 'description'],
      paranoid: false,
      transaction: t,
    });
    assertNotDuplicate(
      `${title.text}\n${description.text}`,
      recent.map(r => `${r.title}\n${r.description}`),
    );
    await consumeRate(ctx, 'listing', s);
    const created = await LostFoundItem.create(
      {
        societyId,
        kind: b.kind,
        category: b.category,
        title: title.text,
        description: description.text,
        verificationNote: note?.text || null,
        happenedOn: b.happenedOn,
        locationNodeId: b.locationNodeId ?? null,
        locationText: place?.text ?? null,
        heldAtDesk: b.kind === 'FOUND' ? Boolean(b.heldAtDesk) : false,
        photoFileIds: b.photoFileIds ?? [],
        filterFlags: f.flags,
        reporterUserId: me(ctx),
        reporterUnitId: unitId,
        status: decision.status as never,
        statusReason: decision.held ? 'SOCIETY_WORD' : null,
        statusBeforeHide: decision.held ? 'OPEN' : null,
        expiresAt: addDays(now(), s.lostFoundExpiryDays),
        createdBy: me(ctx),
        updatedBy: me(ctx),
      },
      { transaction: t },
    );
    if (b.photoFileIds?.length)
      await communityPorts().files.link(ctx, b.photoFileIds, 'lost_found', Number(created.id), t);
    await communityAudit(
      ctx,
      {
        action: 'community.lost_found.created',
        entityType: L,
        entityId: Number(created.id),
        after: {
          kind: created.kind,
          category: created.category,
          title: created.title,
          description: created.description,
          status: created.status,
          heldAtDesk: created.heldAtDesk,
          photoFileIds: created.photoFileIds,
        },
      },
      t,
    );
    emitAfterCommit(t, ROOM.community(societyId), RT.lostFoundChanged, changedPayload(created));
    return created;
  });
  return one(ctx, s, row);
}

async function reporterLocked(ctx: Ctx, id: number, t: Transaction) {
  const r = await findVisible(ctx, LostFoundItem, 'lostFound', id, t);
  if (Number(r.reporterUserId) !== me(ctx))
    throw permissionDenied('Only the person who reported it can do this');
  return r;
}

export async function updateLostFound(ctx: Ctx, id: number, b: any) {
  const societyId = sid(ctx);
  const s = await communitySettings(societyId);
  assertHappenedOn(b.happenedOn);
  const row = await sequelize.transaction(async t => {
    const r = await reporterLocked(ctx, id, t);
    assertVersion(r, b.version);
    if (r.status !== 'OPEN') throw invalidState('Only an open item can be edited');
    await assertNotBanned(ctx, t);
    if (b.heldAtDesk && r.kind !== 'FOUND')
      throw new ValidationError([{ field: 'heldAtDesk', message: 'Only found items can be at the desk' }]);
    await assertNode(societyId, b.locationNodeId, t);
    const nodeAfter = b.locationNodeId !== undefined ? b.locationNodeId : r.locationNodeId;
    const textAfter = b.locationText !== undefined ? b.locationText : r.locationText;
    if (!nodeAfter && !textAfter)
      throw new ValidationError([{ field: 'locationText', message: 'Choose a place or describe it' }]);
    const title = b.title !== undefined ? filterText(b.title, filters(s, 'title')) : null;
    const description =
      b.description !== undefined ? filterText(b.description, filters(s, 'description')) : null;
    const f = mergeFilters(
      title ?? filterText(r.title, filters(s, 'title')),
      description ?? filterText(r.description ?? '', filters(s, 'description')),
    );
    const next: Record<string, unknown> = {
      category: b.category,
      title: title?.text,
      description: description?.text,
      verificationNote:
        b.verificationNote !== undefined
          ? b.verificationNote
            ? filterText(b.verificationNote, filters(s, 'verificationNote')).text
            : null
          : undefined,
      happenedOn: b.happenedOn,
      locationNodeId: b.locationNodeId,
      locationText:
        b.locationText !== undefined
          ? b.locationText
            ? filterText(b.locationText, filters(s, 'locationText')).text
            : null
          : undefined,
      heldAtDesk: b.heldAtDesk,
      photoFileIds: b.photoFileIds,
    };
    const prev = r.get({ plain: true }) as unknown as Record<string, unknown>;
    const diff = changed({ ...prev, happenedOn: String(prev.happenedOn).slice(0, 10) }, next);
    if (b.photoFileIds)
      await communityPorts().files.replace(ctx, b.photoFileIds, 'lost_found', Number(r.id), t);
    const patch: Record<string, unknown> = {
      ...diff.after,
      filterFlags: f.flags,
      editedAt: now(),
      updatedBy: me(ctx),
      version: Number(r.version) + 1,
    };
    if (f.societyWordHit && !has(ctx, PERM.postsApprove)) {
      patch.status = 'HIDDEN';
      patch.statusReason = 'SOCIETY_WORD';
      patch.statusBeforeHide = 'OPEN';
      diff.before.status = 'OPEN';
      diff.after.status = 'HIDDEN';
    }
    await r.update(patch as never, { transaction: t });
    await communityAudit(
      ctx,
      {
        action: 'community.lost_found.updated',
        entityType: L,
        entityId: Number(r.id),
        before: diff.before,
        after: diff.after,
      },
      t,
    );
    if (patch.status) emitAfterCommit(t, ROOM.community(societyId), RT.lostFoundChanged, changedPayload(r));
    return r;
  });
  return one(ctx, s, row);
}

const DELETABLE = ['OPEN', 'CLAIM_PENDING', 'CLAIM_ACCEPTED', 'CLOSED', 'EXPIRED', 'RETURNED'];
export async function deleteLostFound(ctx: Ctx, id: number): Promise<void> {
  const societyId = sid(ctx);
  await sequelize.transaction(async t => {
    const r = await reporterLocked(ctx, id, t);
    if (!DELETABLE.includes(r.status)) throw invalidState('This item cannot be deleted now');
    const before = r.status;
    await r.update(
      { status: 'DELETED', updatedBy: me(ctx), version: Number(r.version) + 1 },
      { transaction: t },
    );
    await r.destroy({ transaction: t });
    await communityAudit(
      ctx,
      {
        action: 'community.lost_found.deleted',
        entityType: L,
        entityId: Number(r.id),
        before: { status: before },
        after: { status: 'DELETED' },
      },
      t,
    );
    emitAfterCommit(t, ROOM.community(societyId), RT.lostFoundChanged, {
      itemId: Number(r.id),
      status: 'DELETED',
    });
  });
}

// ------------------------------------------------------------------ claim flow (BR-26-56)
type ClaimAction = 'accept' | 'reject' | 'withdraw' | 'returned' | 'close';
const AUDIT: Record<ClaimAction, string> = {
  accept: 'community.lost_found.claim_accepted',
  reject: 'community.lost_found.claim_rejected',
  withdraw: 'community.lost_found.claim_withdrawn',
  returned: 'community.lost_found.returned',
  close: 'community.lost_found.closed',
};

export async function claimItem(ctx: Ctx, id: number, b: { message: string; unitId?: number }) {
  const societyId = sid(ctx);
  const s = await communitySettings(societyId);
  const uid = me(ctx);
  const row = await sequelize.transaction(async t => {
    const r = await findVisible(ctx, LostFoundItem, 'lostFound', id, t);
    if (Number(r.reporterUserId) === uid) throw selfAction('You cannot claim your own item');
    if (['CLAIM_PENDING', 'CLAIM_ACCEPTED'].includes(r.status))
      throw communityError('LOSTFOUND_CLAIM_PENDING');
    if (r.status !== 'OPEN') throw invalidState('This item is no longer open');
    const { unitId } = await assertWriter(ctx, { settings: s, unitId: b.unitId, t });
    await assertNotBlockedBy(ctx, Number(r.reporterUserId), t);
    const message = filterText(b.message, filters(s, 'message'));
    await r.update(
      {
        status: 'CLAIM_PENDING',
        counterpartyUserId: uid,
        counterpartyUnitId: unitId,
        counterpartyMessage: message.text,
        counterpartyAt: now(),
        updatedBy: uid,
        version: Number(r.version) + 1,
      },
      { transaction: t },
    );
    await communityAudit(
      ctx,
      {
        action: 'community.lost_found.claimed',
        entityType: L,
        entityId: Number(r.id),
        before: { status: 'OPEN' },
        after: { status: 'CLAIM_PENDING', counterpartyUserId: uid, message: message.text },
      },
      t,
    );
    const authors = await authorResolver(ctx, s, { t }).load([{ userId: uid, unitId }]);
    const a = authors.get(uid, unitId);
    notifyAfterCommit(t, {
      templateKey: 'community.lostfound_claim',
      recipients: [Number(r.reporterUserId)],
      data: {
        title: r.title,
        claimantName: a.displayName,
        claimantUnitLabel: a.unitLabel ?? '',
        message: message.text,
        link: link(Number(r.id)),
      },
      societyId,
    });
    emitAfterCommit(t, ROOM.community(societyId), RT.lostFoundChanged, changedPayload(r));
    return r;
  });
  return one(ctx, s, row);
}

export async function claimAction(
  ctx: Ctx,
  id: number,
  action: ClaimAction,
  b: { version: number; note?: string },
) {
  const societyId = sid(ctx);
  const s = await communitySettings(societyId);
  const uid = me(ctx);
  const row = await sequelize.transaction(async t => {
    const r = await findVisible(ctx, LostFoundItem, 'lostFound', id, t);
    const reporter = Number(r.reporterUserId) === uid;
    const party = !!r.counterpartyUserId && Number(r.counterpartyUserId) === uid;
    const editor = has(ctx, PERM.postsEdit);
    const allowed: Record<ClaimAction, boolean> = {
      accept: reporter,
      reject: reporter,
      withdraw: party || reporter,
      returned: reporter || party || editor,
      close: reporter || editor,
    };
    if (!allowed[action]) throw permissionDenied('You cannot do this on this item');
    assertVersion(r, b.version);
    const from = r.status;
    const okFrom: Record<ClaimAction, string[]> = {
      accept: ['CLAIM_PENDING'],
      reject: ['CLAIM_PENDING'],
      withdraw: party ? ['CLAIM_PENDING', 'CLAIM_ACCEPTED'] : ['CLAIM_ACCEPTED'],
      // D23: the committee hands over a FOUND item directly (an open item, or one at the security desk with a claim pending); the note says
      // who collected it. Residents still mark returned only after an accepted claim.
      returned:
        editor && r.kind === 'FOUND'
          ? ['CLAIM_ACCEPTED', 'OPEN', ...(r.heldAtDesk ? ['CLAIM_PENDING'] : [])]
          : ['CLAIM_ACCEPTED'],
      close: ['OPEN'],
    };
    if (!okFrom[action].includes(from)) throw invalidState('This step is not possible now');
    if (action !== 'withdraw') await assertNotBanned(ctx, t);
    const oldParty = r.counterpartyUserId ? Number(r.counterpartyUserId) : null;
    const clear = {
      counterpartyUserId: null,
      counterpartyUnitId: null,
      counterpartyMessage: null,
      counterpartyAt: null,
    };
    const to: Record<ClaimAction, string> = {
      accept: 'CLAIM_ACCEPTED',
      reject: 'OPEN',
      withdraw: 'OPEN',
      returned: 'RETURNED',
      close: 'CLOSED',
    };
    await r.update(
      {
        status: to[action] as never,
        // D23: a claim still waiting when the committee hands the item over at the desk is closed, not accepted (the claimant is told
        // through `lostfound_closed`, with the note on who collected it)
        ...(action === 'reject' ||
        action === 'withdraw' ||
        (action === 'returned' && from === 'CLAIM_PENDING')
          ? clear
          : {}),
        ...(action === 'returned' || action === 'close' ? { resolvedAt: now(), resolvedBy: uid } : {}),
        updatedBy: uid,
        version: Number(r.version) + 1,
      },
      { transaction: t },
    );
    await communityAudit(
      ctx,
      {
        action: AUDIT[action],
        entityType: L,
        entityId: Number(r.id),
        before: {
          status: from,
          ...(action === 'returned' && from === 'CLAIM_PENDING' ? { counterpartyUserId: oldParty } : {}),
        },
        after: { status: r.status },
        reason: b.note ?? null,
      },
      t,
    );
    const reporterId = Number(r.reporterUserId);
    const others = [reporterId, ...(oldParty ? [oldParty] : [])].filter(x => x !== uid);
    if (action === 'accept' || action === 'reject')
      notifyAfterCommit(t, {
        templateKey: 'community.lostfound_claim_decided',
        recipients: oldParty ? [oldParty] : [],
        data: {
          title: r.title,
          decision: action === 'accept' ? 'ACCEPTED' : 'REJECTED',
          note: b.note ?? '',
          link: link(Number(r.id)),
        },
        societyId,
      });
    else if (action === 'withdraw')
      notifyAfterCommit(t, {
        templateKey: 'community.lostfound_claim_decided',
        recipients: toUsers(others),
        data: { title: r.title, decision: 'WITHDRAWN', note: '', link: link(Number(r.id)) },
        societyId,
      });
    else if (action === 'returned')
      notifyAfterCommit(t, {
        templateKey: 'community.lostfound_closed',
        recipients: toUsers(others),
        data: { title: r.title, note: b.note ?? '', link: link(Number(r.id)) },
        societyId,
      });
    emitAfterCommit(t, ROOM.community(societyId), RT.lostFoundChanged, changedPayload(r));
    return r;
  });
  return one(ctx, s, row);
}
