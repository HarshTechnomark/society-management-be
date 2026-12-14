import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { AuditLog, LostFoundItem, MarketplaceListing, Post, PostReport, closeDb } from '../../../src/models';
import { createReport } from '../../../src/modules/community/community.reports.service';
import { listRoutes } from '../../../src/modules/access-control/access-control.registry';
import { app } from '../../helpers/auth';
import { memberCtx, setSetting } from '../../helpers/resident';
import { residentUser } from '../../helpers/residents';
import { act, emitted, feedWorld, newPost, notified, report, type FeedWorld } from './feed.fixtures';

afterAll(closeDb);
let w: FeedWorld;
let kiran: Awaited<ReturnType<typeof residentUser>>;
let postId: number;
beforeEach(async () => {
  w = await feedWorld();
  kiran = await residentUser(w.society, w.a102.id, { relation: 'TENANT', name: 'Kiran Rao' });
  postId = (await newPost(w.tenant.c, 'Cheap loans, call me')).body.data.id;
});

describe('POST /community/reports (8.8)', () => {
  it('T26-15 the third distinct flat hides the post (actor system, REPORTS); moderators are told; queue shows it', async () => {
    const r1 = await report(w.owner.c, {
      targetType: 'POST',
      targetId: postId,
      details: 'Looks like a scam',
    });
    expect(r1.status, JSON.stringify(r1.body)).toBe(201);
    expect(r1.body.data).toEqual({
      id: r1.body.data.id,
      targetType: 'POST',
      targetId: postId,
      status: 'OPEN',
      targetHidden: false,
    });
    expect(notified('community.report_received')).toEqual([
      expect.objectContaining({
        recipients: [{ permission: 'community.posts.view' }],
        dedupeKey: `rr:POST:${postId}`,
      }),
    ]);
    // same flat as the owner: no new flat
    expect(
      (await report(w.family.c, { targetType: 'POST', targetId: postId, reasonCode: 'SCAM' })).body.data
        .targetHidden,
    ).toBe(false);
    expect((await report(w.arjun.c, { targetType: 'POST', targetId: postId })).body.data.targetHidden).toBe(
      false,
    );
    const r4 = await report(kiran.c, { targetType: 'POST', targetId: postId, reasonCode: 'SCAM' });
    expect(r4.body.data.targetHidden).toBe(true);
    const p = (await Post.findByPk(postId))!;
    expect(p).toMatchObject({
      status: 'HIDDEN',
      statusReason: 'REPORTS',
      openReportCount: 4,
      moderatedBy: null,
    });
    const audit = await AuditLog.findOne({ where: { action: 'community.post.hidden' } });
    expect(audit).toMatchObject({ actorUserId: null, actorRole: 'system', reason: 'REPORTS' });
    expect(notified('community.report_received')).toHaveLength(1);
    expect(notified('community.content_auto_hidden')[0]!.data).toMatchObject({
      targetType: 'POST',
      reportUnits: 3,
    });
    expect(notified('community.content_hidden')[0]!.recipients).toEqual([w.tenant.user.id]);
    expect(emitted('community.moderation.changed').length).toBeGreaterThan(0);
    expect(emitted('community.moderation.changed').at(-1)!.payload).toEqual({
      openReportTargets: 1,
      pendingTotal: 0,
    });
    const q = await w.c('get', '/community/moderation/reports');
    expect(q.status, JSON.stringify(q.body)).toBe(200);
    expect(q.body.data).toMatchObject({ page: 1, limit: 20, total: 1 });
    expect(q.body.data.items[0]).toEqual({
      targetType: 'POST',
      targetId: postId,
      targetUserId: w.tenant.user.id,
      authorName: 'Tara N.',
      unitLabel: w.a103.label,
      reportCount: 4,
      distinctFlats: 3,
      reasons: { SPAM: 2, SCAM: 2 },
      lastReportedAt: '2026-11-01T04:30:00.000Z',
      targetStatus: 'HIDDEN',
      preview: 'Cheap loans, call me',
      photoCount: 0,
      authorHistory: { removed90d: 0, warnings180d: 0, activeBan: false },
    });
    // a fifth report is stored; the post stays HIDDEN with exact counters (14)
    const extra = await residentUser(w.society, w.a104.id, { relation: 'TENANT', name: 'Neha Iyer' });
    const r5 = await report(extra.c, { targetType: 'POST', targetId: postId });
    expect(r5.body.data.targetHidden).toBe(true);
    expect((await Post.findByPk(postId))!).toMatchObject({ status: 'HIDDEN', openReportCount: 5 });
    expect(await AuditLog.count({ where: { action: 'community.post.hidden' } })).toBe(1);
  });

  it('T26-16 / T26-17 a second report is 409 COMMUNITY_ALREADY_REPORTED; reporting own content or self is 422', async () => {
    expect((await report(w.owner.c, { targetType: 'POST', targetId: postId })).status).toBe(201);
    const again = await report(w.owner.c, { targetType: 'POST', targetId: postId, reasonCode: 'ABUSE' });
    expect(again.status).toBe(409);
    expect(again.body.code).toBe('COMMUNITY_ALREADY_REPORTED');
    const own = await report(w.tenant.c, { targetType: 'POST', targetId: postId });
    expect(own.status).toBe(422);
    expect(own.body.code).toBe('COMMUNITY_SELF_ACTION');
    const self = await report(w.tenant.c, { targetType: 'USER', targetId: w.tenant.user.id });
    expect(self.body.code).toBe('COMMUNITY_SELF_ACTION');
    const user = await report(w.owner.c, {
      targetType: 'USER',
      targetId: w.tenant.user.id,
      reasonCode: 'HARASSMENT',
    });
    expect(user.status).toBe(201);
    expect((await report(w.owner.c, { targetType: 'USER', targetId: 999_999 })).status).toBe(404);
    expect(
      (await report(w.owner.c, { targetType: 'POST', targetId: postId, reasonCode: 'REPEAT_VIOLATION' }))
        .status,
    ).toBe(400);
    expect(
      (await report(w.owner.c, { targetType: 'POST', targetId: postId, details: 'x'.repeat(501) })).status,
    ).toBe(400);
  });

  it('reports on listings and lost and found items count and hide them (statusBeforeHide kept)', async () => {
    await setSetting(w.sid, 'community.autoHideReportUnits', 2);
    const l = await MarketplaceListing.create({
      societyId: w.sid,
      sellerUserId: w.tenant.user.id,
      sellerUnitId: w.a103.id,
      listingType: 'SELL',
      category: 'FURNITURE',
      title: 'Old sofa',
      pricePaise: 100_000,
      itemCondition: 'GOOD',
      status: 'ACTIVE',
      publishedAt: new Date(),
      expiresAt: new Date('2026-12-01T00:00:00Z'),
    });
    await report(w.owner.c, { targetType: 'LISTING', targetId: l.id });
    const r = await report(w.arjun.c, { targetType: 'LISTING', targetId: l.id });
    expect(r.body.data.targetHidden).toBe(true);
    expect(await MarketplaceListing.findByPk(l.id)).toMatchObject({
      status: 'HIDDEN',
      statusBeforeHide: 'ACTIVE',
      openReportCount: 2,
    });
    expect(emitted('community.listing.changed').at(-1)!.payload).toEqual({
      listingId: l.id,
      status: 'HIDDEN',
    });
    const lf = await LostFoundItem.create({
      societyId: w.sid,
      kind: 'FOUND',
      category: 'KEYS',
      title: 'Keys with blue tag',
      happenedOn: '2026-10-30',
      locationText: 'Lobby',
      reporterUserId: w.tenant.user.id,
      reporterUnitId: w.a103.id,
      status: 'CLAIM_PENDING',
      counterpartyUserId: w.family.user.id,
      counterpartyUnitId: w.a101.id,
      counterpartyMessage: 'mine',
      counterpartyAt: new Date(),
      expiresAt: new Date('2026-12-30T00:00:00Z'),
    });
    await report(w.owner.c, { targetType: 'LOST_FOUND', targetId: lf.id });
    await report(w.arjun.c, { targetType: 'LOST_FOUND', targetId: lf.id });
    expect(await LostFoundItem.findByPk(lf.id)).toMatchObject({
      status: 'HIDDEN',
      statusBeforeHide: 'CLAIM_PENDING',
    });
    // restore brings back the earlier status
    const back = await act(w.c, `lost-found/${lf.id}/restore`);
    expect(back.body.data).toMatchObject({ targetType: 'lost-found', status: 'CLAIM_PENDING' });
  });

  it('concurrency: three flats report at once with threshold 3 → one hide, exact counters', async () => {
    const ctxs = await Promise.all([w.owner, w.arjun, kiran].map(u => memberCtx(w.sid, u.user.id)));
    const out = await Promise.allSettled(
      ctxs.map(c => createReport(c, { targetType: 'POST', targetId: postId, reasonCode: 'SPAM' })),
    );
    expect(out.every(o => o.status === 'fulfilled')).toBe(true);
    const p = (await Post.findByPk(postId))!;
    expect(p).toMatchObject({ status: 'HIDDEN', openReportCount: 3 });
    expect(await PostReport.count({ where: { kind: 'REPORT', status: 'OPEN' } })).toBe(3);
    expect(await AuditLog.count({ where: { action: 'community.post.hidden' } })).toBe(1);
    expect(out.filter(o => o.status === 'fulfilled' && o.value.targetHidden)).toHaveLength(1);
  });

  it('BR-26-19 reports rate limit (reportsPerDay) answers 429', async () => {
    await setSetting(w.sid, 'community.reportsPerDay', 5);
    const posts: number[] = [];
    for (let i = 0; i < 6; i++) posts.push((await newPost(w.arjun.c, `arjun item ${i}`)).body.data.id);
    for (const id of posts.slice(0, 5))
      expect((await report(w.owner.c, { targetType: 'POST', targetId: id })).status).toBe(201);
    const r = await report(w.owner.c, { targetType: 'POST', targetId: posts[5] });
    expect(r.status).toBe(429);
  });
});

describe('T26-51 reporter identity', () => {
  it('the reports queue refuses support sessions (route metadata) and residents (403); no reporter ids in the queue', async () => {
    const route = listRoutes(app).find(r => r.path === '/community/moderation/reports');
    expect((route as { noSupportAccess?: boolean }).noSupportAccess).toBe(true);
    await report(w.owner.c, { targetType: 'POST', targetId: postId });
    expect((await w.owner.c('get', '/community/moderation/reports')).status).toBe(403);
    const q = await w.c('get', '/community/moderation/reports');
    expect(JSON.stringify(q.body)).not.toContain(`"actorUserId"`);
    expect(JSON.stringify(q.body.data.items[0])).not.toContain('Priya');
  });
});
