import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { idem } from '../../helpers/access';
import { setSetting, type World } from '../../helpers/resident';
import {
  closeDb,
  CommunityEvent,
  EventRsvp,
  Group,
  GroupMember,
  LostFoundItem,
  MarketplaceListing,
  Post,
  PostComment,
  PostReaction,
  PostReport,
  sequelize,
  User,
} from '../../../src/models';
import { addDays, istDate, now } from '../../../src/lib/clock';
import { codeDefinitions } from '../../../src/modules/communication/communication.registry';
import { exportProviders } from '../../../src/modules/societies/societies.exports';
import { purgeHandlerList } from '../../../src/modules/societies/societies.purge';
import {
  communityHome,
  communityHooks,
  communityReports,
} from '../../../src/modules/community/community.public';
import { COMMUNITY_TABLES } from '../../../src/modules/community/community.export';
import { PURGE_ORDER, purgeCommunity } from '../../../src/modules/community/community.purge';
import { runBoardJob } from '../../../src/modules/community/community.boards.jobs';
import { boardsWorld, found, post, resetBoards, sell } from './boards.helpers';

let w: World;
beforeEach(async () => {
  await resetBoards();
  w = await boardsWorld();
  await setSetting(w.sid, 'community.groupCreateMode', 'OPEN');
});
afterAll(closeDb);

const mkPost = (who: 'owner' | 'tenant' | 'family', o: Record<string, unknown> = {}) =>
  Post.create({
    societyId: w.sid,
    authorUserId: w[who].user.id,
    authorUnitId: who === 'tenant' ? w.a103.id : w.a101.id,
    body: `hello from ${who}`,
    status: 'PUBLISHED',
    publishedAt: now(),
    ...o,
  } as never);
const mkEvent = (o: Record<string, unknown> = {}) =>
  CommunityEvent.create({
    societyId: w.sid,
    organiserUserId: w.user.id,
    title: 'Diwali Get-together',
    category: 'FESTIVAL',
    startAt: addDays(now(), 5),
    endAt: addDays(now(), 5.1),
    venueType: 'CUSTOM',
    venueText: 'Clubhouse',
    status: 'PUBLISHED',
    ...o,
  } as never);
const block = (by: number, target: number, o: Record<string, unknown> = {}) =>
  PostReport.create({
    societyId: w.sid,
    kind: 'BLOCK',
    targetType: 'USER',
    targetId: target,
    targetUserId: target,
    actorUserId: by,
    status: 'ACTIVE',
    ...o,
  } as never);

/** One row in each of the ten tables. */
async function fill() {
  const p = await mkPost('owner');
  const c = await PostComment.create({
    societyId: w.sid,
    postId: p.id,
    authorUserId: w.tenant.user.id,
    authorUnitId: w.a103.id,
    body: 'Nice',
    status: 'PUBLISHED',
  } as never);
  await PostComment.create({
    societyId: w.sid,
    postId: p.id,
    parentCommentId: c.id,
    authorUserId: w.owner.user.id,
    authorUnitId: w.a101.id,
    body: 'Thanks',
    status: 'PUBLISHED',
  } as never);
  await PostReaction.create({
    societyId: w.sid,
    postId: p.id,
    userId: w.tenant.user.id,
    reaction: 'LIKE',
  } as never);
  const rep = await PostReport.create({
    societyId: w.sid,
    kind: 'REPORT',
    targetType: 'POST',
    targetId: p.id,
    targetUserId: w.owner.user.id,
    actorUserId: w.tenant.user.id,
    actorUnitId: w.a103.id,
    reasonCode: 'SPAM',
    status: 'UPHELD',
  } as never);
  await PostReport.create({
    societyId: w.sid,
    kind: 'SANCTION',
    targetType: 'USER',
    targetId: w.owner.user.id,
    targetUserId: w.owner.user.id,
    actorUserId: w.user.id,
    reasonCode: 'SPAM',
    sanctionType: 'WARNING',
    status: 'ACTIVE',
    sourceReportId: rep.id,
  } as never);
  await block(w.family.user.id, w.tenant.user.id);
  const e = await mkEvent();
  await EventRsvp.create({
    societyId: w.sid,
    eventId: e.id,
    userId: w.tenant.user.id,
    unitId: w.a103.id,
    status: 'GOING',
    guestCount: 1,
    respondedAt: now(),
  } as never);
  await post(w.owner.c, '/community/listings', sell());
  const g = await post(w.owner.c, '/community/groups', { name: 'Runners', category: 'SPORTS' });
  await w.tenant.c('post', `/community/groups/${g.id}/join`, {}, { headers: idem() });
  await post(w.owner.c, '/community/lost-found', found({ happenedOn: istDate(now()) }));
  return { p, e, g };
}

describe('admin summary (8.23)', () => {
  it('counts pending items, active listings, open lost and found and posts of the last 7 days', async () => {
    await fill();
    await mkPost('tenant', { status: 'PENDING_REVIEW', publishedAt: null });
    const r = await w.c('get', '/community/admin/summary');
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body.data).toMatchObject({
      pendingPosts: 1,
      activeListings: 1,
      openLostFound: 1,
      postsLast7Days: 1,
      upcomingEvents: 1,
      openReportTargets: 0,
    });
    expect((await w.owner.c('get', '/community/admin/summary')).status).toBe(403);
  });
});

describe('public readers (8.24)', () => {
  it('T26-52 communityReports totals equal the counted rows', async () => {
    await fill();
    const today = istDate(now());
    const from = istDate(addDays(now(), -30));
    const eng = await communityReports.engagement(w.sid, from, today);
    expect(eng).toMatchObject({ posts: 1, comments: 2, reactions: 1, reportsFiled: 1, activeAuthors: 2 });
    const mk = await communityReports.marketplace(w.sid, from, today);
    expect(mk).toMatchObject({ created: 1, sold: 0, expired: 0, avgDaysToSell: null });
    const lf = await communityReports.lostFound(w.sid, from, today);
    expect(lf).toEqual({ reported: 1, returned: 0, expired: 0 });
    const ev = await communityReports.events(w.sid, from, istDate(addDays(now(), 10)));
    expect(ev).toMatchObject({ held: 0, cancelled: 0 });
  });

  it('T26-53 communityHome.card leaves out the posts of a blocked author; next event with my RSVP', async () => {
    await mkPost('owner', { publishedAt: addDays(now(), -1) });
    const latest = await mkPost('family');
    const e = await mkEvent();
    await EventRsvp.create({
      societyId: w.sid,
      eventId: e.id,
      userId: w.tenant.user.id,
      unitId: w.a103.id,
      status: 'GOING',
      guestCount: 0,
      respondedAt: now(),
    } as never);
    let card = await communityHome.card(w.sid, w.tenant.user.id);
    expect(card.latestPosts[0]!.id).toBe(latest.id);
    expect(card.nextEvent).toMatchObject({ id: e.id, myRsvp: 'GOING' });
    await block(w.tenant.user.id, w.family.user.id);
    card = await communityHome.card(w.sid, w.tenant.user.id);
    expect(card.latestPosts.map(p => p.id)).not.toContain(latest.id);
    expect(card.latestPosts).toHaveLength(1);
  });

  it('home upcoming card of module 25 shows the next event (type EVENT)', async () => {
    const e = await mkEvent();
    const r = await w.owner.c('get', '/me/home');
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    const cards = r.body.data.cards ?? r.body.data;
    const upcoming = JSON.stringify(cards);
    expect(upcoming).toContain('"type":"EVENT"');
    expect(upcoming).toContain(`"id":${e.id}`);
  });
});

describe('hooks (8.24, BR-26-67)', () => {
  it('T26-45 onMemberEnded: listing EXPIRED, RSVP CANCELLED, membership LEFT, own block LIFTED, open item CLOSED', async () => {
    const { e, g } = await fill();
    await block(w.tenant.user.id, w.owner.user.id);
    await post(w.tenant.c, '/community/listings', sell({ title: 'Tenant bicycle for kids' }));
    const item = await post(
      w.tenant.c,
      '/community/lost-found',
      found({ happenedOn: istDate(now()), title: 'Tenant found umbrella' }),
    );
    await sequelize.transaction(t => communityHooks.onMemberEnded(w.sid, w.tenant.user.id, t));
    expect((await MarketplaceListing.findOne({ where: { sellerUserId: w.tenant.user.id } }))!.status).toBe(
      'EXPIRED',
    );
    expect((await EventRsvp.findOne({ where: { eventId: e.id, userId: w.tenant.user.id } }))!.status).toBe(
      'CANCELLED',
    );
    expect((await CommunityEvent.findByPk(e.id))!.confirmedHeadCount).toBe(0);
    expect((await GroupMember.findOne({ where: { groupId: g.id, userId: w.tenant.user.id } }))!.status).toBe(
      'LEFT',
    );
    expect((await Group.findByPk(g.id))!.memberCount).toBe(1);
    expect(
      (await PostReport.findOne({ where: { kind: 'BLOCK', actorUserId: w.tenant.user.id } }))!.status,
    ).toBe('LIFTED');
    expect(
      (await PostReport.findOne({ where: { kind: 'BLOCK', actorUserId: w.family.user.id } }))!.status,
    ).toBe('ACTIVE');
    expect((await LostFoundItem.findByPk(item.id))!.status).toBe('CLOSED');
  });

  it('T26-46 onUserAnonymised: reactions, blocks and pending requests deleted; reports and sanctions kept', async () => {
    const { p } = await fill();
    const g = await post(w.owner.c, '/community/groups', {
      name: 'Closed club',
      category: 'HOBBY',
      joinPolicy: 'CLOSED',
    });
    await w.tenant.c('post', `/community/groups/${g.id}/join`, {}, { headers: idem() });
    await block(w.tenant.user.id, w.owner.user.id);
    await sequelize.transaction(t => communityHooks.onUserAnonymised(w.tenant.user.id, t));
    expect(await PostReaction.count({ where: { userId: w.tenant.user.id } })).toBe(0);
    expect((await Post.findByPk(p.id))!.reactionCount).toBe(0);
    expect(await PostReport.count({ where: { kind: 'BLOCK', actorUserId: w.tenant.user.id } })).toBe(0);
    expect(await PostReport.count({ where: { kind: 'BLOCK', targetUserId: w.tenant.user.id } })).toBe(0);
    expect(await GroupMember.count({ where: { groupId: g.id, userId: w.tenant.user.id } })).toBe(0);
    expect(await PostReport.count({ where: { kind: 'REPORT', actorUserId: w.tenant.user.id } })).toBe(1);
    expect(await PostReport.count({ where: { kind: 'SANCTION' } })).toBe(1);
    // the account deletion of module 02 marks the user; authors then read "Former resident"
    await User.update({ anonymisedAt: now() } as never, { where: { id: w.tenant.user.id } });
    const list = await w.owner.c('get', `/community/groups/${g.id}/members`);
    expect(list.status).toBe(200);
  });
});

describe('jobs, export and purge (13.2-13.4)', () => {
  it('T26-47 retention deletes only rows past their limits', async () => {
    const old = await mkPost('owner', { status: 'DELETED' });
    const recent = await mkPost('owner', { status: 'DELETED' });
    await sequelize.query('UPDATE posts SET updatedAt = :d WHERE id = :id', {
      replacements: { d: addDays(now(), -181), id: old.id },
    });
    const sold = await post(w.owner.c, '/community/listings', sell());
    await MarketplaceListing.update(
      { status: 'SOLD', closedAt: addDays(now(), -200) },
      { where: { id: sold.id } },
    );
    const lifted = await block(w.owner.user.id, w.tenant.user.id, {
      status: 'LIFTED',
      resolvedAt: addDays(now(), -31),
    });
    const liftedNew = await block(w.owner.user.id, w.family.user.id, {
      status: 'LIFTED',
      resolvedAt: addDays(now(), -2),
    });
    await runBoardJob('community:retention', { societyId: w.sid });
    expect(await Post.findByPk(old.id)).toBeNull();
    expect(await Post.findByPk(recent.id)).not.toBeNull();
    expect(await MarketplaceListing.findByPk(sold.id, { paranoid: false })).toBeNull();
    expect(await PostReport.findByPk(lifted.id)).toBeNull();
    expect(await PostReport.findByPk(liftedNew.id)).not.toBeNull();
  });

  it('counter repair fixes a drifted count', async () => {
    const { p, g } = await fill();
    await Post.update({ commentCount: 9 }, { where: { id: p.id } });
    await Group.update({ memberCount: 7 }, { where: { id: g.id } });
    await runBoardJob('community:counter-repair', { societyId: w.sid });
    expect((await Post.findByPk(p.id))!.commentCount).toBe(2);
    expect((await Group.findByPk(g.id))!.memberCount).toBe(2);
  });

  it('T26-49 export provider: ten tables, no soft-deleted rows, no statusBeforeHide, reporter ids replaced', async () => {
    await fill();
    const gone = await post(w.owner.c, '/community/listings', sell({ title: 'Deleted lamp shade' }));
    await w.owner.c('delete', `/community/listings/${gone.id}`);
    const p = exportProviders().find(x => x.module === 'community')!;
    expect(p.tables.map(t => t.name).sort()).toEqual([...COMMUNITY_TABLES].sort());
    expect(p.tables).toHaveLength(10);
    const rows: Record<string, Record<string, unknown>[]> = {};
    for (const t of p.tables) {
      rows[t.name] = [];
      for await (const r of t.stream(w.sid)) rows[t.name]!.push(r);
    }
    expect(rows.posts!.length).toBe(1);
    expect(rows.posts![0]).not.toHaveProperty('statusBeforeHide');
    expect(rows.marketplace_listings!.map(r => r.title)).toEqual(['Study table with drawer']);
    const report = rows.post_reports!.find(r => r.kind === 'REPORT')!;
    expect(report.actorUserId).toBe('reporter');
    expect(JSON.stringify(rows)).not.toContain('deletedAt');
  });

  it('T26-48 purge removes every row of the ten tables in 13.4 order without FK errors; other societies stay', async () => {
    await fill();
    const keep = await boardsWorld();
    await Post.create({
      societyId: keep.sid,
      authorUserId: keep.owner.user.id,
      authorUnitId: keep.a101.id,
      body: 'stay',
      status: 'PUBLISHED',
      publishedAt: now(),
    } as never);
    expect(purgeHandlerList().find(h => h.module === 'community')!.order).toBe(PURGE_ORDER);
    const r = await purgeCommunity(w.sid);
    expect(r.deleted).toBeGreaterThan(10);
    for (const t of COMMUNITY_TABLES) {
      const [[c]] = (await sequelize.query(
        `SELECT COUNT(*) AS n FROM \`${t}\` WHERE societyId = ${w.sid}`,
      )) as [{ n: number }[], unknown];
      expect(Number(c!.n), t).toBe(0);
    }
    expect(await Post.count({ where: { societyId: keep.sid } })).toBe(1);
  });

  it('section 10: all 37 templates are registered with module 16 under COMMUNITY', () => {
    const defs = codeDefinitions().filter(d => d.key.startsWith('community.'));
    expect(defs).toHaveLength(37);
    for (const d of defs) {
      expect(d.category, d.key).toBe('COMMUNITY');
      expect(d.allowedChannels).toContain('IN_APP');
      expect(
        d.defaultChannels.every(c => d.allowedChannels.includes(c)),
        d.key,
      ).toBe(true);
    }
  });
});
