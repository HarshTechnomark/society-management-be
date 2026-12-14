import { Op, literal, type Transaction, type WhereOptions } from 'sequelize';
import { Group, GroupMember, sequelize } from '../../models';
import { now } from '../../lib/clock';
import type { Ctx } from '../../types/context';
import { ENTITY, LIMITS, PERM } from './community.constants';
import { assertNotBanned, assertVersion, assertWriter, has, isModerator } from './community.access';
import { decideStatus } from './community.approval';
import { communityAudit } from './community.audit';
import { authorResolver } from './community.authors';
import { communityError, groupNotMember, invalidState, notFound, permissionDenied } from './community.errors';
import { notifyAfterCommit, toPermission, toUsers } from './community.notify';
import { page } from './community.paging';
import { ROOM, RT, emitAfterCommit } from './community.realtime';
import { communitySettings, type CommunitySettings } from './community.settings';
import { filterText } from './community.text';
import { visibleTo } from './community.visibility';
import { groupDtos, memberDto, memberDtos } from './community.boards.dto';
import { changed, dir, escapeSql, findVisible, likePrefix, me, sid } from './community.boards.shared';

/** 8.21 interest groups and members (BR-26-49 to 54, section 6.6). */

const G = ENTITY.group;
const M = ENTITY.groupMember;
const link = (id: number) => `/community/groups/${id}`;
const filters = (s: CommunitySettings, field: string) => ({
  blockedWords: s.blockedWords,
  maskPhoneNumbers: s.maskPhoneNumbers,
  field,
});

async function oneGroup(ctx: Ctx, g: Group) {
  return (await groupDtos(ctx, [g]))[0]!;
}
function emitGroup(t: Transaction, g: Group, userId?: number) {
  const payload = { groupId: Number(g.id), status: g.status, memberCount: Number(g.memberCount) };
  emitAfterCommit(t, ROOM.group(Number(g.id)), RT.groupChanged, payload);
  if (userId) emitAfterCommit(t, ROOM.user(userId), RT.groupChanged, payload);
}

/** The caller's membership row of a group (any status), or null. */
const membershipOf = (groupId: number, userId: number, t?: Transaction) =>
  GroupMember.findOne({ where: { groupId, userId }, transaction: t, ...(t ? { lock: t.LOCK.UPDATE } : {}) });

async function isGroupAdmin(groupId: number, userId: number, t?: Transaction): Promise<boolean> {
  const m = await GroupMember.findOne({
    where: { groupId, userId, role: 'ADMIN', status: 'ACTIVE' },
    attributes: ['id'],
    transaction: t,
  });
  return !!m;
}
async function assertGroupAdminOr(ctx: Ctx, g: Group, perm: string, t?: Transaction): Promise<boolean> {
  const admin = await isGroupAdmin(Number(g.id), me(ctx), t);
  if (!admin && !has(ctx, perm)) throw permissionDenied('Only a group admin can do this');
  return admin;
}
const activeAdminCount = (groupId: number, t: Transaction) =>
  GroupMember.count({ where: { groupId, role: 'ADMIN', status: 'ACTIVE' }, transaction: t });

/** BR-26-49: case-insensitive name among PENDING_REVIEW and ACTIVE groups (the generated unique key is the backstop). */
async function assertNameFree(societyId: number, name: string, exceptId: number | null, t: Transaction) {
  const clash = await Group.findOne({
    where: {
      societyId,
      status: { [Op.in]: ['PENDING_REVIEW', 'ACTIVE'] },
      ...(exceptId ? { id: { [Op.ne]: exceptId } } : {}),
      [Op.and]: [literal(`LOWER(\`Group\`.name) = LOWER(${escapeSql(name)})`)],
    },
    attributes: ['id'],
    transaction: t,
  });
  if (clash) throw communityError('GROUP_NAME_TAKEN');
}
const isUniqueClash = (e: unknown) => (e as { name?: string })?.name === 'SequelizeUniqueConstraintError';

// ------------------------------------------------------------------ reads
export async function listGroups(ctx: Ctx, q: any) {
  const societyId = sid(ctx);
  const uid = me(ctx);
  const where: WhereOptions[] = [];
  if (q.mine) {
    where.push(
      visibleTo(ctx, 'group', {
        mode: isModerator(ctx) ? 'moderator' : 'resident',
        own: 'any',
        statuses: ['ACTIVE', 'ARCHIVED', 'PENDING_REVIEW'],
      }),
    );
    where.push(
      literal(
        `(EXISTS (SELECT 1 FROM group_members gmm WHERE gmm.groupId = \`Group\`.id AND gmm.userId = ${uid} AND gmm.status IN ('ACTIVE','PENDING')) OR (\`Group\`.createdBy = ${uid} AND \`Group\`.status = 'PENDING_REVIEW'))`,
      ),
    );
    if (q.status) where.push({ status: q.status });
  } else if (isModerator(ctx)) {
    where.push(visibleTo(ctx, 'group', { mode: 'moderator', ...(q.status ? { statuses: [q.status] } : {}) }));
  } else where.push(visibleTo(ctx, 'group', { statuses: ['ACTIVE'], own: 'none' }));
  if (q.category) where.push({ category: q.category });
  if (q.joinPolicy) where.push({ joinPolicy: q.joinPolicy });
  if (q.q) where.push({ name: { [Op.like]: likePrefix(q.q) } });
  const col = q.sortBy === 'memberCount' ? 'memberCount' : q.sortBy === 'createdAt' ? 'createdAt' : 'name';
  const { rows, count } = await Group.findAndCountAll({
    where: { [Op.and]: [{ societyId }, ...where] },
    order: [
      [col, dir(q.sortDir, col === 'name' ? 'ASC' : 'DESC')],
      ['id', 'ASC'],
    ],
    limit: q.limit,
    offset: (q.page - 1) * q.limit,
  });
  return page(await groupDtos(ctx, rows), q.page, q.limit, count);
}

export async function getGroup(ctx: Ctx, id: number) {
  return oneGroup(ctx, await findVisible(ctx, Group, 'group', id));
}

// ------------------------------------------------------------------ create and admin
export async function createGroup(ctx: Ctx, b: any) {
  const societyId = sid(ctx);
  const s = await communitySettings(societyId);
  const editor = has(ctx, PERM.postsEdit);
  try {
    const g = await sequelize.transaction(async t => {
      const { unitId } = await assertWriter(ctx, { settings: s, unitId: b.unitId, start: !editor, t });
      const name = filterText(b.name, filters(s, 'name'));
      const description = filterText(b.description ?? '', filters(s, 'description'));
      const decision = await decideStatus(ctx, {
        target: 'GROUP',
        settings: s,
        societyWordHit: name.societyWordHit || description.societyWordHit,
        t,
      });
      const n = await Group.count({
        where: { societyId, status: { [Op.in]: ['PENDING_REVIEW', 'ACTIVE'] } },
        transaction: t,
      });
      if (n >= LIMITS.maxGroups) throw communityError('GROUP_LIMIT_REACHED');
      await assertNameFree(societyId, name.text, null, t);
      const g = await Group.create(
        {
          societyId,
          name: name.text,
          description: description.text,
          category: b.category,
          joinPolicy: b.joinPolicy ?? 'OPEN',
          status: decision.status as never,
          memberCount: 1,
          createdBy: me(ctx),
          updatedBy: me(ctx),
        },
        { transaction: t },
      );
      await GroupMember.create(
        {
          societyId,
          groupId: Number(g.id),
          userId: me(ctx),
          unitId,
          role: 'ADMIN',
          status: 'ACTIVE',
          joinedAt: now(),
          createdBy: me(ctx),
          updatedBy: me(ctx),
        },
        { transaction: t },
      );
      await communityAudit(
        ctx,
        {
          action: 'community.group.created',
          entityType: G,
          entityId: Number(g.id),
          after: { name: g.name, category: g.category, joinPolicy: g.joinPolicy, status: g.status },
        },
        t,
      );
      if (decision.held) {
        const authors = await authorResolver(ctx, s, { moderatorView: true, t }).load([
          { userId: me(ctx), unitId },
        ]);
        notifyAfterCommit(t, {
          templateKey: 'community.group_pending_review',
          recipients: [toPermission(PERM.postsApprove)],
          data: {
            groupName: g.name,
            creatorName: authors.get(me(ctx), unitId).displayName,
            adminLink: '/community/moderation/pending',
          },
          societyId,
        });
      }
      return g;
    });
    return oneGroup(ctx, g);
  } catch (e) {
    if (isUniqueClash(e)) throw communityError('GROUP_NAME_TAKEN');
    throw e;
  }
}

export async function updateGroup(ctx: Ctx, id: number, b: any) {
  const societyId = sid(ctx);
  const s = await communitySettings(societyId);
  try {
    const g = await sequelize.transaction(async t => {
      const g = await findVisible(ctx, Group, 'group', id, t);
      await assertGroupAdminOr(ctx, g, PERM.postsEdit, t);
      assertVersion(g, b.version);
      if (g.status !== 'ACTIVE') throw invalidState('Only an active group can be edited');
      await assertNotBanned(ctx, t);
      const name = b.name !== undefined ? filterText(b.name, filters(s, 'name')).text : undefined;
      const description =
        b.description !== undefined ? filterText(b.description, filters(s, 'description')).text : undefined;
      if (name !== undefined && name.toLowerCase() !== g.name.toLowerCase())
        await assertNameFree(societyId, name, Number(g.id), t);
      const diff = changed(g.get({ plain: true }) as never, {
        name,
        description,
        category: b.category,
        joinPolicy: b.joinPolicy,
      });
      await g.update({ ...diff.after, updatedBy: me(ctx), version: Number(g.version) + 1 } as never, {
        transaction: t,
      });
      await communityAudit(
        ctx,
        {
          action: 'community.group.updated',
          entityType: G,
          entityId: Number(g.id),
          before: diff.before,
          after: diff.after,
        },
        t,
      );
      emitGroup(t, g);
      return g;
    });
    return oneGroup(ctx, g);
  } catch (e) {
    if (isUniqueClash(e)) throw communityError('GROUP_NAME_TAKEN');
    throw e;
  }
}

export async function archiveGroup(ctx: Ctx, id: number, version: number) {
  const societyId = sid(ctx);
  const g = await sequelize.transaction(async t => {
    const g = await findVisible(ctx, Group, 'group', id, t);
    await assertGroupAdminOr(ctx, g, PERM.postsDelete, t);
    assertVersion(g, version);
    if (g.status !== 'ACTIVE') throw invalidState('Only an active group can be archived');
    await assertNotBanned(ctx, t);
    await g.update(
      {
        status: 'ARCHIVED',
        archivedAt: now(),
        archivedBy: me(ctx),
        updatedBy: me(ctx),
        version: Number(g.version) + 1,
      },
      { transaction: t },
    );
    await communityAudit(
      ctx,
      {
        action: 'community.group.archived',
        entityType: G,
        entityId: Number(g.id),
        before: { status: 'ACTIVE' },
        after: { status: 'ARCHIVED' },
      },
      t,
    );
    const members = await GroupMember.findAll({
      where: { groupId: Number(g.id), status: 'ACTIVE', notifyMuted: false, userId: { [Op.ne]: me(ctx) } },
      attributes: ['userId'],
      transaction: t,
    });
    notifyAfterCommit(t, {
      templateKey: 'community.group_archived',
      recipients: toUsers(members.map(m => Number(m.userId))),
      data: { groupName: g.name, link: link(Number(g.id)) },
      societyId,
    });
    emitGroup(t, g);
    return g;
  });
  return oneGroup(ctx, g);
}

export async function restoreGroup(ctx: Ctx, id: number, version: number) {
  const societyId = sid(ctx);
  try {
    const g = await sequelize.transaction(async t => {
      const g = await findVisible(ctx, Group, 'group', id, t);
      assertVersion(g, version);
      if (g.status !== 'ARCHIVED') throw invalidState('Only an archived group can be restored');
      await assertNameFree(societyId, g.name, Number(g.id), t);
      await g.update(
        {
          status: 'ACTIVE',
          archivedAt: null,
          archivedBy: null,
          updatedBy: me(ctx),
          version: Number(g.version) + 1,
        },
        { transaction: t },
      );
      await communityAudit(
        ctx,
        {
          action: 'community.group.restored',
          entityType: G,
          entityId: Number(g.id),
          before: { status: 'ARCHIVED' },
          after: { status: 'ACTIVE' },
        },
        t,
      );
      emitGroup(t, g);
      return g;
    });
    return oneGroup(ctx, g);
  } catch (e) {
    if (isUniqueClash(e)) throw communityError('GROUP_NAME_TAKEN');
    throw e;
  }
}

// ------------------------------------------------------------------ membership
const membershipOut = (m: GroupMember) => ({
  membership: { id: Number(m.id), status: m.status, role: m.role },
});

export async function joinGroup(ctx: Ctx, id: number, b: { message?: string; unitId?: number }) {
  const societyId = sid(ctx);
  const s = await communitySettings(societyId);
  const uid = me(ctx);
  return sequelize.transaction(async t => {
    const g = await findVisible(ctx, Group, 'group', id, t);
    if (g.status !== 'ACTIVE') throw invalidState('This group is not open for members');
    const { unitId } = await assertWriter(ctx, { settings: s, unitId: b.unitId, t });
    const message = b.message ? filterText(b.message, filters(s, 'message')).text : null;
    const existing = await membershipOf(Number(g.id), uid, t);
    if (existing && ['ACTIVE', 'PENDING'].includes(existing.status))
      throw communityError('GROUP_ALREADY_MEMBER');
    const direct = g.joinPolicy === 'OPEN' && existing?.status !== 'REMOVED';
    const values = {
      unitId,
      role: 'MEMBER' as const,
      status: (direct ? 'ACTIVE' : 'PENDING') as 'ACTIVE' | 'PENDING',
      notifyMuted: false, // a new membership starts unmuted (rows ended before the mute was cleared on leave or removal)
      requestMessage: direct ? null : message,
      decidedBy: null,
      decidedAt: null,
      updatedBy: uid,
    };
    let m: GroupMember;
    if (existing) {
      await existing.update(
        {
          ...values,
          joinedAt: direct ? (existing.joinedAt ?? now()) : existing.joinedAt,
          version: Number(existing.version) + 1,
        },
        { transaction: t },
      );
      m = existing;
    } else
      m = await GroupMember.create(
        {
          ...values,
          societyId,
          groupId: Number(g.id),
          userId: uid,
          joinedAt: direct ? now() : null,
          createdBy: uid,
        },
        { transaction: t },
      );
    if (direct) {
      await g.increment('memberCount', { by: 1, transaction: t });
      await g.reload({ transaction: t });
    }
    await communityAudit(
      ctx,
      {
        action: direct ? 'community.group.joined' : 'community.group.join_requested',
        entityType: M,
        entityId: Number(m.id),
        after: { groupId: Number(g.id), status: m.status, requestMessage: m.requestMessage },
      },
      t,
    );
    if (!direct) {
      const admins = await GroupMember.findAll({
        where: { groupId: Number(g.id), role: 'ADMIN', status: 'ACTIVE', notifyMuted: false },
        attributes: ['userId'],
        transaction: t,
      });
      const authors = await authorResolver(ctx, s, { t }).load([{ userId: uid, unitId }]);
      const a = authors.get(uid, unitId);
      notifyAfterCommit(t, {
        templateKey: 'community.group_join_request',
        recipients: toUsers(admins.map(x => Number(x.userId)).filter(x => x !== uid)),
        data: {
          groupName: g.name,
          requesterName: a.displayName,
          unitLabel: a.unitLabel ?? '',
          link: link(Number(g.id)),
        },
        societyId,
      });
    }
    emitGroup(t, g, uid);
    return membershipOut(m);
  });
}

export async function leaveGroup(ctx: Ctx, id: number) {
  const uid = me(ctx);
  return sequelize.transaction(async t => {
    const g = await findVisible(ctx, Group, 'group', id, t);
    const m = await membershipOf(Number(g.id), uid, t);
    if (!m || !['ACTIVE', 'PENDING'].includes(m.status))
      throw invalidState('You are not a member of this group');
    const wasActive = m.status === 'ACTIVE';
    if (wasActive && m.role === 'ADMIN' && (await activeAdminCount(Number(g.id), t)) <= 1)
      throw communityError('GROUP_LAST_ADMIN');
    // the mute ends with the membership (browser test LOW-13)
    await m.update(
      { status: 'LEFT', role: 'MEMBER', notifyMuted: false, updatedBy: uid, version: Number(m.version) + 1 },
      { transaction: t },
    );
    if (wasActive) {
      await g.decrement('memberCount', { by: 1, transaction: t });
      await g.reload({ transaction: t });
    }
    await communityAudit(
      ctx,
      {
        action: 'community.group.left',
        entityType: M,
        entityId: Number(m.id),
        before: { status: wasActive ? 'ACTIVE' : 'PENDING' },
        after: { status: 'LEFT' },
      },
      t,
    );
    emitGroup(t, g, uid);
    return membershipOut(m);
  });
}

export async function listMembers(ctx: Ctx, id: number, q: any) {
  const s = await communitySettings(sid(ctx));
  const g = await findVisible(ctx, Group, 'group', id);
  const mod = has(ctx, PERM.postsView);
  const admin = await isGroupAdmin(Number(g.id), me(ctx));
  if (q.status !== 'ACTIVE' && !admin && !mod) throw permissionDenied('Only group admins see requests');
  if (!mod && g.joinPolicy === 'CLOSED') {
    const m = await membershipOf(Number(g.id), me(ctx));
    if (m?.status !== 'ACTIVE') throw groupNotMember();
  }
  const scope = mod
    ? visibleTo(ctx, 'groupMember', { mode: 'moderator', statuses: [q.status] })
    : admin || g.joinPolicy === 'CLOSED'
      ? // the caller is an ACTIVE member: only blocks apply (BR-26-7)
        literal(
          `NOT EXISTS (SELECT 1 FROM post_reports cvb WHERE cvb.societyId = ${sid(ctx)} AND cvb.kind = 'BLOCK' AND cvb.status = 'ACTIVE' AND cvb.actorUserId = ${me(ctx)} AND cvb.targetUserId = \`GroupMember\`.userId)`,
        )
      : visibleTo(ctx, 'groupMember', { statuses: [q.status] });
  const order: any[] =
    q.sortBy === 'name'
      ? [
          [literal('(SELECT u.name FROM users u WHERE u.id = `GroupMember`.userId)'), dir(q.sortDir, 'ASC')],
          ['id', 'ASC'],
        ]
      : [
          ['joinedAt', dir(q.sortDir, 'ASC')],
          ['id', 'ASC'],
        ];
  const { rows, count } = await GroupMember.findAndCountAll({
    where: { [Op.and]: [{ groupId: Number(g.id), societyId: sid(ctx), status: q.status }, scope] },
    order,
    limit: q.limit,
    offset: (q.page - 1) * q.limit,
  });
  return page(await memberDtos(ctx, s, rows, { groupAdmin: admin }), q.page, q.limit, count);
}

async function memberLocked(ctx: Ctx, groupId: number, memberId: number, t: Transaction) {
  const g = await findVisible(ctx, Group, 'group', groupId, t);
  const m = await GroupMember.findOne({
    where: { id: memberId, groupId: Number(g.id), societyId: sid(ctx) },
    transaction: t,
    lock: t.LOCK.UPDATE,
  });
  if (!m) throw notFound();
  return { g, m };
}
async function memberOut(ctx: Ctx, s: CommunitySettings, m: GroupMember, privileged: boolean) {
  const authors = await authorResolver(ctx, s, { moderatorView: has(ctx, PERM.postsView) }).load([
    { userId: m.userId, unitId: m.unitId },
  ]);
  return memberDto(ctx, m, authors, privileged);
}

export async function decideMember(
  ctx: Ctx,
  groupId: number,
  memberId: number,
  action: 'approve' | 'reject' | 'remove',
  b: { version: number; note?: string; reason?: string },
) {
  const societyId = sid(ctx);
  const s = await communitySettings(societyId);
  const uid = me(ctx);
  const out = await sequelize.transaction(async t => {
    const { g, m } = await memberLocked(ctx, groupId, memberId, t);
    const admin = await assertGroupAdminOr(ctx, g, PERM.postsEdit, t);
    assertVersion(m, b.version);
    await assertNotBanned(ctx, t);
    const from = m.status;
    if (action === 'remove') {
      if (m.status !== 'ACTIVE') throw invalidState('Only an active member can be removed');
      if (Number(m.userId) === uid) throw invalidState('Use leave to leave the group');
      if (m.role === 'ADMIN' && (await activeAdminCount(Number(g.id), t)) <= 1)
        throw communityError('GROUP_LAST_ADMIN');
      await m.update(
        {
          status: 'REMOVED',
          role: 'MEMBER',
          notifyMuted: false,
          decidedBy: uid,
          decidedAt: now(),
          updatedBy: uid,
          version: Number(m.version) + 1,
        },
        { transaction: t },
      );
      await g.decrement('memberCount', { by: 1, transaction: t });
    } else {
      if (m.status !== 'PENDING') throw invalidState('This request was already decided');
      if (g.status !== 'ACTIVE' && action === 'approve')
        throw invalidState('This group is not open for members');
      const approve = action === 'approve';
      await m.update(
        {
          status: approve ? 'ACTIVE' : 'REJECTED',
          decidedBy: uid,
          decidedAt: now(),
          joinedAt: approve ? (m.joinedAt ?? now()) : m.joinedAt,
          updatedBy: uid,
          version: Number(m.version) + 1,
        },
        { transaction: t },
      );
      if (approve) await g.increment('memberCount', { by: 1, transaction: t });
    }
    await g.reload({ transaction: t });
    const reason = action === 'remove' ? b.reason : (b.note ?? null);
    await communityAudit(
      ctx,
      {
        action: `community.group.member_${action === 'approve' ? 'approved' : action === 'reject' ? 'rejected' : 'removed'}`,
        entityType: M,
        entityId: Number(m.id),
        before: { status: from },
        after: { status: m.status, groupId: Number(g.id) },
        reason: reason ?? null,
      },
      t,
    );
    notifyAfterCommit(t, {
      templateKey: action === 'remove' ? 'community.group_removed' : 'community.group_join_decided',
      recipients: [Number(m.userId)],
      data:
        action === 'remove'
          ? { groupName: g.name, reason: b.reason ?? '', link: link(Number(g.id)) }
          : {
              groupName: g.name,
              decision: action === 'approve' ? 'APPROVED' : 'REJECTED',
              link: link(Number(g.id)),
            },
      societyId,
    });
    emitGroup(t, g, Number(m.userId));
    return { m, admin };
  });
  return memberOut(ctx, s, out.m, out.admin || has(ctx, PERM.postsView));
}

export async function updateMember(
  ctx: Ctx,
  groupId: number,
  memberId: number,
  b: { version: number; role?: 'ADMIN' | 'MEMBER'; notifyMuted?: boolean },
) {
  const societyId = sid(ctx);
  const s = await communitySettings(societyId);
  const uid = me(ctx);
  const out = await sequelize.transaction(async t => {
    const { g, m } = await memberLocked(ctx, groupId, memberId, t);
    assertVersion(m, b.version);
    if (b.notifyMuted !== undefined) {
      if (Number(m.userId) !== uid) throw permissionDenied('Only the member can change this');
      await m.update(
        { notifyMuted: b.notifyMuted, updatedBy: uid, version: Number(m.version) + 1 },
        { transaction: t },
      );
      return { m, admin: await isGroupAdmin(Number(g.id), uid, t) };
    }
    const admin = await assertGroupAdminOr(ctx, g, PERM.postsEdit, t);
    await assertNotBanned(ctx, t);
    if (m.status !== 'ACTIVE') throw invalidState('Only an active member can get a role');
    if (g.status !== 'ACTIVE') throw invalidState('This group is archived');
    const from = m.role;
    if (from === b.role) return { m, admin };
    if (from === 'ADMIN' && (await activeAdminCount(Number(g.id), t)) <= 1)
      throw communityError('GROUP_LAST_ADMIN');
    await m.update({ role: b.role!, updatedBy: uid, version: Number(m.version) + 1 }, { transaction: t });
    await communityAudit(
      ctx,
      {
        action: 'community.group.member_updated',
        entityType: M,
        entityId: Number(m.id),
        before: { role: from },
        after: { role: m.role, groupId: Number(g.id) },
      },
      t,
    );
    emitGroup(t, g, Number(m.userId));
    return { m, admin };
  });
  return memberOut(ctx, s, out.m, out.admin || has(ctx, PERM.postsView));
}
