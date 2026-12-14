import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { AuditLog, Post, PostReport, closeDb } from '../../../src/models';
import { runSanctionExpire } from '../../../src/modules/community/community.sanctions.service';
import { registerCommunityFeed } from '../../../src/modules/community/community.feed.wire';
import { queueRegistry } from '../../../src/lib/queue';
import { setSetting } from '../../helpers/resident';
import { memberOf } from '../../helpers/society-setup';
import { act, emitted, feedWorld, idem, newPost, notified, report, type FeedWorld } from './feed.fixtures';

afterAll(closeDb);
let w: FeedWorld;
beforeEach(async () => {
  w = await feedWorld();
});

const issue = (c: FeedWorld['owner']['c'], b: Record<string, unknown>) =>
  c(
    'post',
    '/community/moderation/sanctions',
    { reasonCode: 'ABUSE', note: 'Repeated abuse', ...b },
    { headers: idem() },
  );
const IN_7_DAYS = '2026-11-08T04:30:00.000Z';

describe('sanctions (8.12, BR-26-26, 27)', () => {
  it('T26-21 a 7-day posting ban: writes refused with endsAt; second ban 409; banned user may still report and block', async () => {
    const r = await issue(w.c, { userId: w.tenant.user.id, sanctionType: 'POSTING_BAN', endsAt: IN_7_DAYS });
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    expect(r.body.data).toEqual({
      id: r.body.data.id,
      userId: w.tenant.user.id,
      displayName: 'Tara N.',
      unitLabel: w.a103.label,
      sanctionType: 'POSTING_BAN',
      reasonCode: 'ABUSE',
      note: 'Repeated abuse',
      status: 'ACTIVE',
      endsAt: IN_7_DAYS,
      issuedBy: 'Sky C.',
      createdAt: '2026-11-01T04:30:00.000Z',
      liftedAt: null,
    });
    expect(notified('community.posting_banned')[0]).toMatchObject({
      recipients: [w.tenant.user.id],
      data: { endsAt: IN_7_DAYS, note: 'Repeated abuse', link: '/community/posts' },
    });
    expect(emitted('community.restriction.changed')).toEqual([
      {
        room: `user:${w.tenant.user.id}`,
        event: 'community.restriction.changed',
        payload: { banned: true, endsAt: IN_7_DAYS },
      },
    ]);
    const p = await newPost(w.tenant.c, 'I am back');
    expect(p.status).toBe(403);
    expect(p.body.code).toBe('COMMUNITY_POSTING_RESTRICTED');
    expect(p.body.errors[0].endsAt).toBe(IN_7_DAYS);
    const cfg = await w.tenant.c('get', '/community/config');
    expect(cfg.body.data).toMatchObject({
      canWrite: false,
      writeBlockedReason: 'POSTING_RESTRICTED',
      banEndsAt: IN_7_DAYS,
    });
    const second = await issue(w.c, { userId: w.tenant.user.id, sanctionType: 'POSTING_BAN' });
    expect(second.status).toBe(409);
    expect(second.body.code).toBe('COMMUNITY_SANCTION_ACTIVE');
    // ban-exempt writes (BR-26-27)
    const own = (await newPost(w.owner.c, 'owner post')).body.data.id;
    expect((await report(w.tenant.c, { targetType: 'POST', targetId: own })).status).toBe(201);
    expect((await w.tenant.c('put', `/community/blocks/${w.owner.user.id}`, {})).status).toBe(200);
    expect(await AuditLog.count({ where: { action: 'community.sanction.issued' } })).toBe(1);
  });

  it('T26-22 banning a holder of community.posts.approve is 403 COMMUNITY_CANNOT_SANCTION_MODERATOR; self is 422; ranges', async () => {
    const sec = await memberOf(w.society, 'secretary');
    const r = await issue(w.c, { userId: sec.user.id, sanctionType: 'POSTING_BAN' });
    expect(r.status).toBe(403);
    expect(r.body.code).toBe('COMMUNITY_CANNOT_SANCTION_MODERATOR');
    const self = await issue(w.c, { userId: w.user.id, sanctionType: 'WARNING' });
    expect(self.status).toBe(422);
    expect(self.body.code).toBe('COMMUNITY_SELF_ACTION');
    const short = await issue(w.c, {
      userId: w.tenant.user.id,
      sanctionType: 'POSTING_BAN',
      endsAt: '2026-11-01T05:00:00.000Z',
    });
    expect(short.status).toBe(400);
    expect(short.body.errors[0].field).toBe('endsAt');
    const long = await issue(w.c, {
      userId: w.tenant.user.id,
      sanctionType: 'POSTING_BAN',
      endsAt: '2027-12-01T00:00:00.000Z',
    });
    expect(long.status).toBe(400);
    expect((await issue(w.c, { userId: w.tenant.user.id, sanctionType: 'WARNING', note: 'no' })).status).toBe(
      400,
    );
    expect((await issue(w.c, { userId: 999_999, sanctionType: 'WARNING' })).status).toBe(404);
    const cm = await memberOf(w.society, 'committee_member');
    expect((await issue(cm.c, { userId: w.tenant.user.id, sanctionType: 'WARNING' })).status).toBe(403);
  });

  it('warning: 180 days; lift by type; lifted ban lets the user post; lift twice is 409', async () => {
    const warn = await issue(w.c, {
      userId: w.tenant.user.id,
      sanctionType: 'WARNING',
      reasonCode: 'SPAM',
      note: 'Please stop',
    });
    expect(warn.body.data).toMatchObject({ sanctionType: 'WARNING', endsAt: '2027-04-30T04:30:00.000Z' });
    expect(notified('community.warning_issued')[0]!.data).toMatchObject({
      reasonCode: 'SPAM',
      note: 'Please stop',
    });
    expect((await newPost(w.tenant.c, 'a warning does not block')).status).toBe(201);
    const ban = await issue(w.c, { userId: w.tenant.user.id, sanctionType: 'POSTING_BAN', endsAt: null });
    expect(ban.body.data.endsAt).toBeNull();
    const lifted = await w.c('post', `/community/moderation/sanctions/${ban.body.data.id}/lift`, {
      note: 'Apologised in person',
    });
    expect(lifted.status, JSON.stringify(lifted.body)).toBe(200);
    expect(lifted.body.data).toMatchObject({ status: 'LIFTED', liftedAt: '2026-11-01T04:30:00.000Z' });
    expect(notified('community.posting_ban_lifted')).toHaveLength(1);
    expect((await newPost(w.tenant.c, 'back again')).status).toBe(201);
    const again = await w.c('post', `/community/moderation/sanctions/${ban.body.data.id}/lift`, {
      note: 'Apologised in person',
    });
    expect(again.status).toBe(409);
    const list = await w.c('get', '/community/moderation/sanctions', undefined, {
      query: { userId: String(w.tenant.user.id) },
    });
    expect(list.body.data).toMatchObject({ page: 1, limit: 20, total: 2 });
    expect(
      (
        await w.c('get', '/community/moderation/sanctions', undefined, { query: { status: 'ACTIVE' } })
      ).body.data.items.map((s: any) => s.sanctionType),
    ).toEqual(['WARNING']);
  });

  it('sourceReportId upholds the open reports of that target; user history shows the hints (BR-26-26)', async () => {
    const pid = (await newPost(w.tenant.c, 'rude words here')).body.data.id;
    const rep = (await report(w.owner.c, { targetType: 'POST', targetId: pid, reasonCode: 'ABUSE' })).body
      .data;
    await report(w.arjun.c, { targetType: 'POST', targetId: pid, reasonCode: 'ABUSE' });
    expect((await act(w.c, `posts/${pid}/remove`, { note: 'Abusive post' })).status).toBe(200);
    const pid2 = (await newPost(w.tenant.c, 'more rude words')).body.data.id;
    const rep2 = (await report(w.owner.c, { targetType: 'POST', targetId: pid2, reasonCode: 'ABUSE' })).body
      .data;
    const s = await issue(w.c, {
      userId: w.tenant.user.id,
      sanctionType: 'WARNING',
      sourceReportId: rep2.id,
    });
    expect(s.status).toBe(201);
    expect((await PostReport.findByPk(rep2.id))!.status).toBe('UPHELD');
    expect((await PostReport.findByPk(rep.id))!.status).toBe('UPHELD');
    expect((await Post.findByPk(pid2))!.openReportCount).toBe(0);
    const h = await w.c('get', `/community/moderation/users/${w.tenant.user.id}`);
    expect(h.status, JSON.stringify(h.body)).toBe(200);
    expect(h.body.data).toMatchObject({
      userId: w.tenant.user.id,
      displayName: 'Tara N.',
      unitLabel: w.a103.label,
      removed90d: 1,
      warnings180d: 1,
      activeBan: null,
      openReportsAgainst: 0,
    });
    expect(h.body.data.recentSanctions).toHaveLength(1);
    expect(JSON.stringify(h.body.data)).not.toMatch(/mobile|email/i);
    expect((await w.c('get', '/community/moderation/users/999999')).status).toBe(404);
  });

  it('job community:sanction-expire moves ended rows to EXPIRED (system audit); reads already treat them as ended', async () => {
    registerCommunityFeed();
    expect(queueRegistry.has('community')).toBe(true);
    const ban = await PostReport.create({
      societyId: w.sid,
      kind: 'SANCTION',
      targetType: 'USER',
      targetId: w.tenant.user.id,
      targetUserId: w.tenant.user.id,
      actorUserId: w.user.id,
      reasonCode: 'ABUSE',
      details: 'Ended an hour ago',
      sanctionType: 'POSTING_BAN',
      status: 'ACTIVE',
      endsAt: new Date('2026-11-01T03:30:00Z'),
    });
    expect((await newPost(w.tenant.c, 'ban already ended')).status).toBe(201);
    // request-time check never relies on the job
    expect(
      (
        await w.c('get', '/community/moderation/sanctions', undefined, { query: { status: 'EXPIRED' } })
      ).body.data.items.map((s: any) => s.id),
    ).toEqual([ban.id]);
    expect(await runSanctionExpire()).toEqual({ expired: 1 });
    expect(await runSanctionExpire()).toEqual({ expired: 0 });
    expect((await PostReport.findByPk(ban.id))!.status).toBe('EXPIRED');
    expect(await AuditLog.findOne({ where: { action: 'community.sanction.expired' } })).toMatchObject({
      actorRole: 'system',
    });
    expect(emitted('community.restriction.changed').at(-1)!.payload).toEqual({ banned: false, endsAt: null });
  });

  it('edge (14): a held post of a banned user can still be approved', async () => {
    await setSetting(w.sid, 'community.postApprovalMode', 'ALL');
    const held = (await newPost(w.tenant.c, 'waiting post')).body.data.id;
    await issue(w.c, { userId: w.tenant.user.id, sanctionType: 'POSTING_BAN' });
    expect((await act(w.c, `posts/${held}/approve`)).body.data.status).toBe('PUBLISHED');
  });
});
