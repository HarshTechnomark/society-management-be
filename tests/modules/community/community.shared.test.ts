import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import {
  AuditLog,
  closeDb,
  CommunityEvent,
  Group,
  GroupMember,
  Post,
  PostComment,
  PostReaction,
  PostReport,
  Resident,
  sequelize,
} from '../../../src/models';
import { visibleTo, visibleToSql } from '../../../src/modules/community/community.visibility';
import { authorResolver, shortName } from '../../../src/modules/community/community.authors';
import { decideEditStatus, decideStatus } from '../../../src/modules/community/community.approval';
import { assertWriter, defaultUnitId, pickUnit } from '../../../src/modules/community/community.access';
import { communitySettings } from '../../../src/modules/community/community.settings';
import { consumeRate } from '../../../src/modules/community/community.ratelimit';
import { communityAudit, redactCommunityText } from '../../../src/modules/community/community.audit';
import { communityPorts, placeholderCommunityLinks } from '../../../src/modules/community/community.ports';
import { canJoinCommunityRoom, ROOM } from '../../../src/modules/community/community.realtime';
import { placeholderFiles, nextPlaceholderFileId } from '../../../src/modules/societies/societies.ports';
import { residentWorld, resetResident, memberCtx, setSetting, type World } from '../../helpers/resident';
import { residentSociety, residentUser } from '../../helpers/residents';
import type { Ctx } from '../../../src/types/context';
import { AppError } from '../../../src/utils/errors';

afterAll(closeDb);
let w: World;
let ctx: { owner: Ctx; tenant: Ctx; family: Ctx; chair: Ctx };
beforeEach(async () => {
  await resetResident();
  w = await residentWorld();
  ctx = {
    owner: await memberCtx(w.sid, w.owner.user.id),
    tenant: await memberCtx(w.sid, w.tenant.user.id),
    family: await memberCtx(w.sid, w.family.user.id),
    chair: await memberCtx(w.sid, w.user.id),
  };
});

const post = (who: 'owner' | 'tenant' | 'family', o: Record<string, unknown> = {}) =>
  Post.create({
    societyId: w.sid,
    authorUserId: w[who].user.id,
    authorUnitId: who === 'tenant' ? w.a103.id : w.a101.id,
    body: `hello from ${who}`,
    status: 'PUBLISHED',
    publishedAt: new Date(),
    ...o,
  } as never);
const ids = async (c: Ctx, o: Parameters<typeof visibleTo>[2] = {}) =>
  (await Post.findAll({ where: visibleTo(c, 'post', o), order: [['id', 'ASC']] })).map(p => p.id);
const fails = async (p: Promise<unknown> | (() => unknown)): Promise<AppError> => {
  try {
    await (typeof p === 'function' ? p() : p);
  } catch (e) {
    return e as AppError;
  }
  throw new Error('expected an error');
};

describe('models and ledger constraints (7.5, 7.6)', () => {
  it('targetKey and dedupeKey are filled by hooks; one reaction per user and target; one report per user and target', async () => {
    const p = await post('owner');
    const r = await PostReaction.create({
      societyId: w.sid,
      postId: p.id,
      userId: w.tenant.user.id,
      reaction: 'LIKE',
    });
    expect(r.targetKey).toBe(`P${p.id}`);
    await expect(
      PostReaction.create({ societyId: w.sid, postId: p.id, userId: w.tenant.user.id, reaction: 'THANKS' }),
    ).rejects.toThrow();
    const c = await PostComment.create({
      societyId: w.sid,
      postId: p.id,
      authorUserId: w.tenant.user.id,
      authorUnitId: w.a103.id,
      body: 'nice',
      status: 'PUBLISHED',
    });
    const rc = await PostReaction.create({
      societyId: w.sid,
      commentId: c.id,
      userId: w.tenant.user.id,
      reaction: 'LIKE',
    });
    expect(rc.targetKey).toBe(`C${c.id}`);
    // the CHECK refuses a forged key
    await expect(
      sequelize.query(
        `INSERT INTO post_reactions (societyId, postId, userId, reaction, targetKey, createdAt, updatedAt) VALUES (${w.sid}, ${p.id}, ${w.family.user.id}, 'LIKE', 'P0', NOW(), NOW())`,
      ),
    ).rejects.toThrow();

    const rep = {
      societyId: w.sid,
      kind: 'REPORT' as const,
      targetType: 'POST' as const,
      targetId: p.id,
      targetUserId: w.owner.user.id,
      actorUserId: w.tenant.user.id,
      reasonCode: 'SPAM' as const,
      status: 'OPEN' as const,
    };
    const first = await PostReport.create(rep);
    expect(first.dedupeKey).toBe(`${w.tenant.user.id}:POST:${p.id}`);
    await expect(PostReport.create({ ...rep, reasonCode: 'ABUSE' })).rejects.toThrow();
    // sanctions have no dedupe key and may repeat
    const sanction = {
      societyId: w.sid,
      kind: 'SANCTION' as const,
      targetType: 'USER' as const,
      targetId: w.owner.user.id,
      targetUserId: w.owner.user.id,
      actorUserId: w.user.id,
      reasonCode: 'SPAM' as const,
      sanctionType: 'WARNING' as const,
      status: 'ACTIVE' as const,
    };
    expect((await PostReport.create(sanction)).dedupeKey).toBeNull();
    await PostReport.create(sanction);
    // self report is refused by the CHECK
    await expect(PostReport.create({ ...rep, actorUserId: w.owner.user.id })).rejects.toThrow();
  });
});

describe('visibleTo (section 5, 13.1)', () => {
  it('status, own pending, blocks, reporter hide, moderator mode, other societies', async () => {
    const a = await post('owner');
    const b = await post('tenant');
    const pending = await post('tenant', { status: 'PENDING_REVIEW', publishedAt: null });
    const hidden = await post('family', { status: 'HIDDEN' });
    const other = await residentSociety({ plan: 'PREMIUM', flats: 1, name: 'Green Park' });
    const stranger = await residentUser(other.society, other.unit(1).id, { name: 'Out Sider' });
    const foreign = await Post.create({
      societyId: other.society.id!,
      authorUserId: stranger.user.id,
      authorUnitId: other.unit(1).id,
      body: 'elsewhere',
      status: 'PUBLISHED',
    });

    expect(await ids(ctx.owner)).toEqual([a.id, b.id]);
    expect(await ids(ctx.tenant, { own: 'pending' })).toEqual([a.id, b.id, pending.id]);
    expect(await ids(ctx.family, { own: 'any' })).toEqual([a.id, b.id, hidden.id]);
    // BR-26-7: the tenant blocks the owner: the tenant stops seeing the owner's post; the owner still sees the tenant's
    await PostReport.create({
      societyId: w.sid,
      kind: 'BLOCK',
      targetType: 'USER',
      targetId: w.owner.user.id,
      targetUserId: w.owner.user.id,
      actorUserId: w.tenant.user.id,
      status: 'ACTIVE',
    });
    expect(await ids(ctx.tenant)).toEqual([b.id]);
    expect(await ids(ctx.owner)).toEqual([a.id, b.id]);
    // BR-26-8: the family member reports the tenant's post and stops seeing it
    await PostReport.create({
      societyId: w.sid,
      kind: 'REPORT',
      targetType: 'POST',
      targetId: b.id,
      targetUserId: w.tenant.user.id,
      actorUserId: w.family.user.id,
      reasonCode: 'SPAM',
      status: 'OPEN',
    });
    expect(await ids(ctx.family)).toEqual([a.id]);
    expect(await Post.count({ where: visibleTo(ctx.family, 'post') })).toBe(1);
    // moderators see every status, blocks and reports ignored; never another society
    expect(await ids(ctx.chair, { mode: 'moderator' })).toEqual([a.id, b.id, pending.id, hidden.id]);
    expect(await ids(ctx.chair, { mode: 'moderator', statuses: ['HIDDEN'] })).toEqual([hidden.id]);
    expect(foreign.id).toBeGreaterThan(0);
    expect((await fails(() => visibleToSql(ctx.owner, 'post', { mode: 'moderator' }))).status).toBe(403);
    // soft-deleted rows are gone for everyone
    await a.destroy();
    expect(await ids(ctx.chair, { mode: 'moderator' })).toEqual([b.id, pending.id, hidden.id]);
  });

  it('BR-26-5 groups: OPEN and ACTIVE readable by all; CLOSED groups only by ACTIVE members', async () => {
    const open = await Group.create({
      societyId: w.sid,
      name: 'Runners',
      status: 'ACTIVE',
      joinPolicy: 'OPEN',
      createdBy: w.owner.user.id,
    });
    const closed = await Group.create({
      societyId: w.sid,
      name: 'Book club',
      status: 'ACTIVE',
      joinPolicy: 'CLOSED',
      createdBy: w.owner.user.id,
    });
    await GroupMember.create({
      societyId: w.sid,
      groupId: closed.id,
      userId: w.owner.user.id,
      unitId: w.a101.id,
      role: 'ADMIN',
      status: 'ACTIVE',
    } as never);
    await GroupMember.create({
      societyId: w.sid,
      groupId: closed.id,
      userId: w.tenant.user.id,
      unitId: w.a103.id,
      role: 'MEMBER',
      status: 'PENDING',
    } as never);
    const po = await post('owner', { groupId: open.id });
    const pc = await post('owner', { groupId: closed.id });
    expect(await ids(ctx.owner)).toEqual([po.id, pc.id]);
    expect(await ids(ctx.tenant)).toEqual([po.id]);
    expect(await GroupMember.count({ where: visibleTo(ctx.tenant, 'groupMember') })).toBe(0);
    expect(await GroupMember.count({ where: visibleTo(ctx.owner, 'groupMember') })).toBe(1);
    // groups list: ACTIVE and ARCHIVED, plus the caller's own PENDING_REVIEW groups
    const mine = await Group.create({
      societyId: w.sid,
      name: 'Chess',
      status: 'PENDING_REVIEW',
      createdBy: w.tenant.user.id,
    });
    const groups = async (c: Ctx) =>
      (await Group.findAll({ where: visibleTo(c, 'group'), order: [['id', 'ASC']] })).map(g => g.id);
    expect(await groups(ctx.tenant)).toEqual([open.id, closed.id, mine.id]);
    expect(await groups(ctx.owner)).toEqual([open.id, closed.id]);
  });

  it('BR-26-6 events: audience by relation, building and group; organiser sees own drafts; gallery posts follow the event', async () => {
    const ev = (o: Record<string, unknown>) =>
      CommunityEvent.create({
        societyId: w.sid,
        organiserUserId: w.user.id,
        title: 'Event',
        category: 'MEETUP',
        startAt: new Date('2026-11-20T12:00:00Z'),
        endAt: new Date('2026-11-20T14:00:00Z'),
        venueType: 'CUSTOM',
        venueText: 'Clubhouse',
        status: 'PUBLISHED',
        ...o,
      } as never);
    const all = await ev({});
    const owners = await ev({ audience: 'OWNERS' });
    const tenants = await ev({ audience: 'TENANTS' });
    const building = await ev({ audience: 'BUILDING', buildingId: w.buildingId });
    const draft = await ev({
      status: 'DRAFT',
      organiserUserId: w.tenant.user.id,
      organiserUnitId: w.a103.id,
    });
    const events = async (c: Ctx) =>
      (await CommunityEvent.findAll({ where: visibleTo(c, 'event'), order: [['id', 'ASC']] })).map(e => e.id);
    expect(await events(ctx.owner)).toEqual([all.id, owners.id, building.id]);
    expect(await events(ctx.tenant)).toEqual([all.id, tenants.id, building.id, draft.id]);
    expect(await events(ctx.family)).toEqual([all.id, building.id]);
    const photo = await post('owner', { kind: 'EVENT_PHOTO', eventId: owners.id });
    expect(await ids(ctx.owner)).toEqual([photo.id]);
    expect(await ids(ctx.tenant)).toEqual([]);
  });
});

describe('authors (BR-26-58, 59, 61)', () => {
  it('"First L." names, flat labels by setting, directory privacy, former residents, moderators see all', async () => {
    expect(shortName('Priya  Sharma')).toBe('Priya S.');
    expect(shortName('Tara')).toBe('Tara');
    expect(shortName('  ')).toBe('Resident');
    let s = await communitySettings(w.sid);
    const refs = [
      { userId: w.owner.user.id, unitId: w.a101.id },
      { userId: w.tenant.user.id, unitId: w.a103.id },
      { userId: 999_999, unitId: w.a101.id },
    ];
    let book = await authorResolver(ctx.tenant, s).load(refs);
    expect(book.get(w.owner.user.id, w.a101.id)).toEqual({
      displayName: 'Priya S.',
      unitLabel: 'A-101',
      isMe: false,
      former: false,
    });
    expect(book.get(w.tenant.user.id, w.a103.id)).toMatchObject({ displayName: 'Tara N.', isMe: true });
    expect(book.get(999_999, w.a101.id)).toEqual({
      displayName: 'Former resident',
      unitLabel: null,
      isMe: false,
      former: true,
    });

    await Resident.update(
      { directoryVisible: false },
      { where: { societyId: w.sid, userId: w.owner.user.id } },
    );
    await setSetting(w.sid, 'community.showFlatLabel', false);
    s = await communitySettings(w.sid);
    book = await authorResolver(ctx.tenant, s).load(refs);
    expect(book.get(w.owner.user.id, w.a101.id)).toEqual({
      displayName: 'A resident',
      unitLabel: null,
      isMe: false,
      former: false,
    });
    book = await authorResolver(ctx.owner, s).load(refs);
    expect(book.get(w.owner.user.id, w.a101.id)).toMatchObject({ displayName: 'Priya S.', isMe: true });
    book = await authorResolver(ctx.chair, s).load(refs);
    expect(book.get(w.owner.user.id, w.a101.id)).toEqual({
      displayName: 'Priya S.',
      unitLabel: 'A-101',
      isMe: false,
      former: false,
    });
  });
});

describe('access, approval and rate limits', () => {
  it('BR-26-2 unit pick, BR-26-3 role, BR-26-27 ban; NO_UNIT for members without a flat', async () => {
    const s = await communitySettings(w.sid);
    expect(defaultUnitId(ctx.owner)).toBe(Math.min(w.a101.id, w.a102.id));
    expect(pickUnit(ctx.owner, w.a102.id)).toBe(w.a102.id);
    expect((await fails(() => pickUnit(ctx.owner, w.a103.id))).code).toBe('PERMISSION_DENIED');
    expect((await fails(() => pickUnit(ctx.chair))).code).toBe('COMMUNITY_NO_UNIT');
    expect(await assertWriter(ctx.tenant, { settings: s, start: true })).toEqual({ unitId: w.a103.id });
    const off = { ...s, tenantsCanPost: false };
    expect((await fails(assertWriter(ctx.tenant, { settings: off, start: true }))).code).toBe(
      'COMMUNITY_ROLE_NOT_ALLOWED',
    );
    expect(await assertWriter(ctx.tenant, { settings: off })).toEqual({ unitId: w.a103.id });
    const ends = new Date('2026-11-05T00:00:00Z');
    await PostReport.create({
      societyId: w.sid,
      kind: 'SANCTION',
      targetType: 'USER',
      targetId: w.tenant.user.id,
      targetUserId: w.tenant.user.id,
      actorUserId: w.user.id,
      reasonCode: 'ABUSE',
      sanctionType: 'POSTING_BAN',
      status: 'ACTIVE',
      endsAt: ends,
    });
    const e = await fails(assertWriter(ctx.tenant, { settings: s }));
    expect(e.status).toBe(403);
    expect(e.code).toBe('COMMUNITY_POSTING_RESTRICTED');
    expect(e.errors?.[0]).toMatchObject({ field: 'endsAt', endsAt: ends.toISOString() });
    expect(await assertWriter(ctx.tenant, { settings: s, banExempt: true })).toEqual({ unitId: w.a103.id });
  });

  it('decideStatus: modes, FIRST_POSTS count, safety alerts, society words, approvers bypass', async () => {
    const base = {
      postApprovalMode: 'OFF',
      listingApprovalMode: 'OFF',
      groupCreateMode: 'APPROVAL',
    } as const;
    const d = (c: Ctx, i: Partial<Parameters<typeof decideStatus>[1]>) =>
      decideStatus(c, { target: 'POST', settings: base, societyWordHit: false, ...i } as never);
    expect(await d(ctx.owner, {})).toEqual({ status: 'PUBLISHED', statusReason: null, held: false });
    expect(await d(ctx.owner, { societyWordHit: true })).toMatchObject({
      status: 'PENDING_REVIEW',
      statusReason: 'SOCIETY_WORD',
    });
    expect(
      await d(ctx.chair, { societyWordHit: true, settings: { ...base, postApprovalMode: 'ALL' } }),
    ).toMatchObject({ status: 'PUBLISHED' });
    const fp = { settings: { ...base, postApprovalMode: 'FIRST_POSTS' as const } };
    expect(await d(ctx.owner, fp)).toMatchObject({ statusReason: 'FIRST_POSTS' });
    expect(await d(ctx.owner, { ...fp, category: 'SAFETY_ALERT' })).toMatchObject({ status: 'PUBLISHED' });
    expect(await d(ctx.owner, { ...fp, target: 'EVENT_PHOTO' })).toMatchObject({ status: 'PUBLISHED' });
    for (let i = 0; i < 3; i++) await post('owner', { body: `p${i}` });
    expect(await d(ctx.owner, fp)).toMatchObject({ status: 'PUBLISHED' });
    expect(
      await d(ctx.owner, { target: 'LISTING', settings: { ...base, listingApprovalMode: 'ALL' } }),
    ).toMatchObject({ status: 'PENDING_REVIEW', statusReason: 'APPROVAL_MODE' });
    expect(await d(ctx.owner, { target: 'LOST_FOUND', societyWordHit: true })).toEqual({
      status: 'HIDDEN',
      statusReason: 'SOCIETY_WORD',
      held: true,
    });
    expect(await d(ctx.owner, { target: 'GROUP' })).toMatchObject({
      status: 'PENDING_REVIEW',
      statusReason: 'APPROVAL_MODE',
    });
    expect(await d(ctx.chair, { target: 'GROUP' })).toMatchObject({ status: 'ACTIVE' });
    expect(
      (await fails(d(ctx.owner, { target: 'GROUP', settings: { ...base, groupCreateMode: 'ADMIN_ONLY' } })))
        .code,
    ).toBe('COMMUNITY_ROLE_NOT_ALLOWED');
    expect(
      decideEditStatus(ctx.owner, {
        target: 'POST',
        settings: { ...base, postApprovalMode: 'ALL' },
        societyWordHit: false,
        contentChanged: true,
      }),
    ).toMatchObject({ statusReason: 'AUTHOR_EDIT' });
    expect(
      decideEditStatus(ctx.owner, {
        target: 'POST',
        settings: base,
        societyWordHit: false,
        contentChanged: true,
      }),
    ).toBeNull();
  });

  it('BR-26-19 consumeRate: limit from settings, 429 with retryAfterSeconds, per user', async () => {
    await setSetting(w.sid, 'community.postsPerHour', 2);
    const s = await communitySettings(w.sid);
    await consumeRate(ctx.owner, 'post', s);
    await consumeRate(ctx.owner, 'post', s);
    const e = await fails(consumeRate(ctx.owner, 'post', s));
    expect(e.status).toBe(429);
    expect(e.code).toBe('RATE_LIMITED');
    expect(e.errors?.[0]?.retryAfterSeconds).toBeGreaterThan(0);
    expect(e.headers?.['Retry-After']).toBe(String(e.errors?.[0]?.retryAfterSeconds));
    await consumeRate(ctx.tenant, 'post', s);
    await consumeRate(ctx.owner, 'comment', s);
  });
});

describe('audit redaction, files port, realtime rooms', () => {
  it('no post, comment or listing text in audit rows; notes stay in reason', async () => {
    expect(
      redactCommunityText(
        { body: 'secret', title: 'Event title', nested: { caption: 'cap' }, photoFileIds: [1] },
        'post',
      ),
    ).toEqual({ bodyLength: 6, title: 'Event title', nested: { captionLength: 3 }, photoFileIds: [1] });
    expect(redactCommunityText({ title: 'Sofa for sale' }, 'marketplace_listing')).toEqual({
      titleLength: 13,
    });
    await sequelize.transaction(t =>
      communityAudit(
        ctx.chair,
        {
          action: 'community.post.hidden',
          entityType: 'post',
          entityId: 7,
          before: { status: 'PUBLISHED', body: 'private text' },
          after: { status: 'HIDDEN' },
          reason: 'Spam link removed',
        },
        t,
      ),
    );
    const row = (await AuditLog.findOne({ where: { action: 'community.post.hidden' } }))!;
    expect(JSON.stringify(row.before)).not.toContain('private text');
    expect(row.before).toMatchObject({ status: 'PUBLISHED', bodyLength: 12 });
    expect(row.reason).toBe('Spam link removed');
    expect(row.societyId).toBe(w.sid);
  });

  it('files port: COMMUNITY_PHOTO of this society and uploader only; linked after commit; once per item', async () => {
    const put = (o: Record<string, unknown> = {}) => {
      const fileId = nextPlaceholderFileId();
      placeholderFiles.set(fileId, {
        fileId,
        societyId: w.sid,
        purpose: 'COMMUNITY_PHOTO',
        name: 'a.jpg',
        contentType: 'image/jpeg',
        content: Buffer.from('x'),
        ownerUserId: w.owner.user.id,
        status: 'CLEAN',
        ...o,
      } as never);
      return fileId;
    };
    const ok = put();
    const files = communityPorts().files;
    await sequelize.transaction(t => files.link(ctx.owner, [ok], 'post', 1, t));
    expect(files.list('post', 1)).toEqual([ok]);
    for (const bad of [
      put({ purpose: 'DOCUMENT' }),
      put({ societyId: 999 }),
      put({ ownerUserId: w.tenant.user.id }),
      put({ contentType: 'application/pdf' }),
      ok,
    ]) {
      const e = await fails(sequelize.transaction(t => files.link(ctx.owner, [bad], 'post', 2, t)));
      expect(e.code).toBe('FILE_NOT_LINKABLE');
    }
    await fails(
      sequelize.transaction(async t => {
        await files.link(ctx.owner, [put()], 'post', 3, t);
        throw new Error('rollback');
      }),
    );
    expect(placeholderCommunityLinks.has('post:3')).toBe(false);
    expect(await files.downloadUrl(ok)).toMatchObject({ url: `/api/v1/dev/files/${ok}` });
  });

  it('room names and join rule (9.4)', async () => {
    expect(ROOM.community(5)).toBe('society:5:community');
    expect(ROOM.group(9)).toBe('group:9');
    const deps = (on: boolean, access: { societyId: number; activeMember: boolean } | null) => ({
      featureOn: async () => on,
      groupAccess: async () => access,
    });
    expect(await canJoinCommunityRoom(ctx.owner, ROOM.community(w.sid), deps(true, null))).toBe(true);
    expect(await canJoinCommunityRoom(ctx.owner, ROOM.community(w.sid), deps(false, null))).toBe(false);
    expect(await canJoinCommunityRoom(ctx.owner, ROOM.community(w.sid + 1), deps(true, null))).toBe(false);
    expect(
      await canJoinCommunityRoom(
        ctx.owner,
        ROOM.group(1),
        deps(true, { societyId: w.sid, activeMember: false }),
      ),
    ).toBe(false);
    expect(
      await canJoinCommunityRoom(
        ctx.chair,
        ROOM.group(1),
        deps(true, { societyId: w.sid, activeMember: false }),
      ),
    ).toBe(true);
    expect(
      await canJoinCommunityRoom(
        ctx.owner,
        ROOM.group(1),
        deps(true, { societyId: w.sid, activeMember: true }),
      ),
    ).toBe(true);
    expect(await canJoinCommunityRoom(ctx.owner, 'society:1:admin', deps(true, null))).toBe(false);
  });
});
