import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import {
  AuditLog,
  CommunityEvent,
  Group,
  LostFoundItem,
  MarketplaceListing,
  Post,
  PostReport,
  closeDb,
} from '../../../src/models';
import { setSetting } from '../../helpers/resident';
import { memberOf } from '../../helpers/society-setup';
import { act, emitted, feedWorld, newPost, notified, report, type FeedWorld } from './feed.fixtures';

afterAll(closeDb);
let w: FeedWorld;
let postId: number;
beforeEach(async () => {
  w = await feedWorld();
  postId = (await newPost(w.tenant.c, 'Party at the terrace tonight')).body.data.id;
});

describe('moderation actions (8.11, BR-26-23, 24)', () => {
  it('T26-18 a committee member without community.posts.edit gets 403 PERMISSION_DENIED', async () => {
    const cm = await memberOf(w.society, 'committee_member');
    const r = await act(cm.c, `posts/${postId}/hide`);
    expect(r.status).toBe(403);
    expect(r.body.code).toBe('PERMISSION_DENIED');
    // but may read the queues (community.posts.view)
    expect((await cm.c('get', '/community/moderation/pending')).status).toBe(200);
  });

  it('T26-19 hide then restore: HIDDEN, back to PUBLISHED, two audit rows, reports upheld; author told', async () => {
    await report(w.owner.c, { targetType: 'POST', targetId: postId });
    const h = await act(w.c, `posts/${postId}/hide`, { note: 'Checking this', version: 1 });
    expect(h.status, JSON.stringify(h.body)).toBe(200);
    expect(h.body.data).toEqual({ targetType: 'posts', id: postId, status: 'HIDDEN', version: 2 });
    expect(await PostReport.findOne({ where: { kind: 'REPORT' } })).toMatchObject({
      status: 'UPHELD',
      resolvedBy: w.user.id,
    });
    expect((await Post.findByPk(postId))!).toMatchObject({
      statusReason: 'MODERATOR',
      openReportCount: 0,
      moderatedBy: w.user.id,
    });
    expect((await w.owner.c('get', `/community/posts/${postId}`)).status).toBe(404);
    expect(notified('community.content_hidden')[0]).toMatchObject({
      recipients: [w.tenant.user.id],
      data: { targetType: 'POST', reason: 'MODERATOR', link: `/community/posts/${postId}` },
    });
    expect(emitted('community.post.removed').at(-1)!.payload).toEqual({ postId });
    const stale = await act(w.c, `posts/${postId}/restore`, { version: 1 });
    expect(stale.body.code).toBe('STALE_VERSION');
    const r = await act(w.c, `posts/${postId}/restore`, { version: 2 });
    expect(r.body.data).toEqual({ targetType: 'posts', id: postId, status: 'PUBLISHED', version: 3 });
    expect(
      await AuditLog.count({ where: { action: ['community.post.hidden', 'community.post.restored'] } }),
    ).toBe(2);
    const hidden = await AuditLog.findOne({ where: { action: 'community.post.hidden' } });
    expect(hidden).toMatchObject({ actorUserId: w.user.id, reason: 'Checking this' });
    expect(notified('community.content_restored')).toHaveLength(1);
    expect((await act(w.c, `posts/${postId}/restore`)).status).toBe(409);
  });

  it('T26-20 a moderator cannot act on their own post: 403 COMMUNITY_SELF_MODERATION', async () => {
    const own = await Post.create({
      societyId: w.sid,
      authorUserId: w.user.id,
      authorUnitId: w.a104.id,
      body: 'Chair notice',
      status: 'PUBLISHED',
      publishedAt: new Date(),
    });
    for (const a of ['hide', 'remove', 'pin']) {
      const r = await act(w.c, `posts/${own.id}/${a}`, a === 'pin' ? {} : { note: 'Own content' });
      expect(r.status, a).toBe(403);
      expect(r.body.code).toBe('COMMUNITY_SELF_MODERATION');
    }
  });

  it('remove needs a note, stores it, notifies the author; REMOVED cannot be restored', async () => {
    const noNote = await act(w.c, `posts/${postId}/remove`);
    expect(noNote.status).toBe(400);
    expect(noNote.body.errors[0].field).toBe('note');
    const r = await act(w.c, `posts/${postId}/remove`, { note: 'Breaks rule 4' });
    expect(r.body.data.status).toBe('REMOVED');
    expect((await Post.findByPk(postId))!.moderationNote).toBe('Breaks rule 4');
    expect(notified('community.content_removed')[0]!.data).toMatchObject({
      targetType: 'POST',
      note: 'Breaks rule 4',
      link: '/community/posts?mine=1', // the removed post is 404 to its author (browser test LOW-2)
    });
    expect((await act(w.c, `posts/${postId}/restore`)).status).toBe(409);
    expect((await act(w.c, `posts/${postId}/remove`, { note: 'Breaks rule 4' })).status).toBe(409);
    // the author does not get it back (404), the admin view shows the note
    expect((await w.tenant.c('get', `/community/posts/${postId}`)).status).toBe(404);
    expect((await w.c('get', `/community/posts/${postId}`)).body.data).toMatchObject({
      status: 'REMOVED',
      moderationNote: 'Breaks rule 4',
    });
  });

  it('bad target type or combination is 404; approve on a published post is 409', async () => {
    expect((await act(w.c, `widgets/${postId}/hide`)).status).toBe(404);
    expect((await act(w.c, `groups/${postId}/hide`)).status).toBe(404);
    expect((await act(w.c, `posts/${postId}/frobnicate`)).status).toBe(404);
    expect((await act(w.c, `posts/999999/hide`)).status).toBe(404);
    expect((await act(w.c, `posts/${postId}/approve`)).status).toBe(409);
  });

  it('T26-25 the fourth pin is 422 COMMUNITY_PIN_LIMIT; unpin frees a slot; group posts cannot be pinned', async () => {
    const ids = [postId];
    for (const b of ['two', 'three', 'four']) ids.push((await newPost(w.owner.c, `post ${b}`)).body.data.id);
    for (const id of ids.slice(0, 3))
      expect((await act(w.c, `posts/${id}/pin`)).body.data.status).toBe('PUBLISHED');
    const fourth = await act(w.c, `posts/${ids[3]}/pin`);
    expect(fourth.status).toBe(422);
    expect(fourth.body.code).toBe('COMMUNITY_PIN_LIMIT');
    expect((await act(w.c, `posts/${ids[0]}/unpin`)).status).toBe(200);
    expect((await act(w.c, `posts/${ids[3]}/pin`)).status).toBe(200);
    expect(await AuditLog.count({ where: { action: 'community.post.pinned' } })).toBe(4);
    expect(await AuditLog.count({ where: { action: 'community.post.unpinned' } })).toBe(1);
    const g = await Group.create({
      societyId: w.sid,
      name: 'Runners',
      status: 'ACTIVE',
      createdBy: w.owner.user.id,
    });
    const gp = await Post.create({
      societyId: w.sid,
      groupId: g.id,
      authorUserId: w.owner.user.id,
      authorUnitId: w.a101.id,
      body: 'run at 6',
      status: 'PUBLISHED',
      publishedAt: new Date(),
    });
    expect((await act(w.c, `posts/${gp.id}/pin`)).status).toBe(409);
  });

  it('dismiss: open reports → DISMISSED and a REPORTS hide is restored; nothing open is 409', async () => {
    await setSetting(w.sid, 'community.autoHideReportUnits', 2);
    await report(w.owner.c, { targetType: 'POST', targetId: postId });
    await report(w.arjun.c, { targetType: 'POST', targetId: postId });
    expect((await Post.findByPk(postId))!.status).toBe('HIDDEN');
    const d = await w.c('post', '/community/moderation/reports/dismiss', {
      targetType: 'POST',
      targetId: postId,
      note: 'Not a scam',
    });
    expect(d.status, JSON.stringify(d.body)).toBe(200);
    expect(d.body.data).toEqual({ dismissed: 2, targetStatus: 'PUBLISHED' });
    expect(await PostReport.count({ where: { kind: 'REPORT', status: 'DISMISSED' } })).toBe(2);
    expect(await AuditLog.count({ where: { action: 'community.report.dismissed' } })).toBe(1);
    const again = await w.c('post', '/community/moderation/reports/dismiss', {
      targetType: 'POST',
      targetId: postId,
    });
    expect(again.status).toBe(409);
    expect((await w.c('get', '/community/moderation/reports')).body.data.total).toBe(0);
  });

  it('pending queue: posts, listings, groups, events (actionPath) and lost-found society-word holds (D7); decisions', async () => {
    await setSetting(w.sid, 'community.postApprovalMode', 'ALL');
    const held = (await newPost(w.owner.c, 'held post')).body.data.id;
    const l = await MarketplaceListing.create({
      societyId: w.sid,
      sellerUserId: w.tenant.user.id,
      sellerUnitId: w.a103.id,
      listingType: 'FREE',
      category: 'BOOKS',
      title: 'Free novels',
      itemCondition: 'GOOD',
      status: 'PENDING_REVIEW',
      statusReason: 'APPROVAL_MODE',
    });
    const g = await Group.create({
      societyId: w.sid,
      name: 'Chess club',
      status: 'PENDING_REVIEW',
      createdBy: w.arjun.user.id,
    });
    const e = await CommunityEvent.create({
      societyId: w.sid,
      organiserUserId: w.owner.user.id,
      organiserUnitId: w.a101.id,
      title: 'Cricket match',
      startAt: new Date('2026-11-10T10:00:00Z'),
      endAt: new Date('2026-11-10T12:00:00Z'),
      venueType: 'CUSTOM',
      venueText: 'Ground',
      status: 'PENDING_REVIEW',
    });
    const lf = await LostFoundItem.create({
      societyId: w.sid,
      kind: 'LOST',
      category: 'WALLET',
      title: 'Brown wallet',
      happenedOn: '2026-10-31',
      locationText: 'Gym',
      reporterUserId: w.arjun.user.id,
      reporterUnitId: w.a104.id,
      status: 'HIDDEN',
      statusReason: 'SOCIETY_WORD',
      statusBeforeHide: 'OPEN',
      expiresAt: new Date('2026-12-30T00:00:00Z'),
    });
    const q = await w.c('get', '/community/moderation/pending');
    expect(q.status, JSON.stringify(q.body)).toBe(200);
    expect(q.body.data.total).toBe(5);
    const byType = Object.fromEntries(q.body.data.items.map((i: any) => [i.targetType, i]));
    expect(byType.POST).toMatchObject({
      targetId: held,
      authorName: 'Priya S.',
      statusReason: 'APPROVAL_MODE',
      preview: 'held post',
      actionPath: null,
    });
    expect(byType.EVENT).toMatchObject({ targetId: e.id, actionPath: `/community/events/${e.id}/approve` });
    expect(byType.LOST_FOUND).toMatchObject({ targetId: lf.id, statusReason: 'SOCIETY_WORD' });
    const onlyGroups = await w.c('get', '/community/moderation/pending', undefined, {
      query: { targetType: 'GROUP' },
    });
    expect(onlyGroups.status, JSON.stringify(onlyGroups.body)).toBe(200);
    expect(onlyGroups.body.data.items).toHaveLength(1);

    const la = await act(w.c, `listings/${l.id}/approve`, { version: 1 });
    expect(la.body.data).toEqual({ targetType: 'listings', id: l.id, status: 'ACTIVE', version: 2 });
    const fresh = (await MarketplaceListing.findByPk(l.id))!;
    expect(fresh.publishedAt).not.toBeNull();
    expect(fresh.expiresAt!.getTime() - fresh.publishedAt!.getTime()).toBe(30 * 86_400_000);
    expect(emitted('community.listing.changed').at(-1)!.payload).toEqual({
      listingId: l.id,
      status: 'ACTIVE',
    });
    const gr = await act(w.c, `groups/${g.id}/reject`, { note: 'Duplicate of chess group' });
    expect(gr.body.data).toEqual({ targetType: 'groups', id: g.id, status: 'REJECTED', version: 2 });
    expect((await Group.findByPk(g.id))!.reviewNote).toBe('Duplicate of chess group');
    expect(notified('community.group_decided')[0]).toMatchObject({
      recipients: [w.arjun.user.id],
      data: { groupName: 'Chess club', decision: 'REJECTED', link: `/community/groups/${g.id}` },
    });
    expect((await act(w.c, `lost-found/${lf.id}/approve`)).body.data.status).toBe('OPEN');
    const pr = await act(w.c, `posts/${held}/reject`, { note: 'Not for the feed' });
    expect(pr.body.data.status).toBe('REMOVED');
    expect(notified('community.content_rejected')[0]!.data).toMatchObject({
      note: 'Not for the feed',
      link: '/community/posts?mine=1', // not the dead post page (browser test LOW-2)
    });
    expect((await w.c('get', '/community/moderation/pending')).body.data.total).toBe(1); // the event (part B approves it)
  });

  it('event gallery photos (kind EVENT_PHOTO): never in the feed or search; held ones are in the pending queue and decided there', async () => {
    const e = await CommunityEvent.create({
      societyId: w.sid,
      organiserUserId: w.owner.user.id,
      organiserUnitId: w.a101.id,
      title: 'Garba night',
      startAt: new Date('2026-10-20T14:00:00Z'),
      endAt: new Date('2026-10-20T18:00:00Z'),
      venueType: 'CUSTOM',
      venueText: 'Clubhouse',
      status: 'PUBLISHED',
    });
    const photo = (status: 'PUBLISHED' | 'PENDING_REVIEW', body: string) =>
      Post.create({
        societyId: w.sid,
        kind: 'EVENT_PHOTO',
        eventId: e.id,
        authorUserId: w.arjun.user.id,
        authorUnitId: w.a104.id,
        body,
        status,
        statusReason: status === 'PENDING_REVIEW' ? 'APPROVAL_MODE' : null,
        publishedAt: status === 'PUBLISHED' ? new Date() : null,
      });
    await photo('PUBLISHED', 'garbaphoto shown in the gallery');
    const held = await photo('PENDING_REVIEW', 'garbaphoto waiting');
    const held2 = await photo('PENDING_REVIEW', 'garbaphoto rejected');
    for (const c of [w.owner.c, w.c]) {
      const feed = await c('get', '/community/posts');
      expect(feed.body.data.items.map((p: any) => p.id)).toEqual([postId]);
      expect(
        (await c('get', '/community/posts', undefined, { query: { q: 'garbaphoto' } })).body.data.items,
      ).toEqual([]);
    }
    expect(
      (await w.arjun.c('get', '/community/posts', undefined, { query: { scope: 'MINE' } })).body.data.items,
    ).toEqual([]);
    const q = await w.c('get', '/community/moderation/pending', undefined, { query: { targetType: 'POST' } });
    expect(q.body.data.items.map((i: any) => i.targetId)).toEqual([held.id, held2.id]);
    expect(q.body.data.items[0]).toMatchObject({
      targetType: 'POST',
      actionPath: null,
      preview: 'garbaphoto waiting',
    });
    expect((await act(w.c, `posts/${held.id}/approve`)).body.data).toEqual({
      targetType: 'posts',
      id: held.id,
      status: 'PUBLISHED',
      version: 2,
    });
    expect((await act(w.c, `posts/${held2.id}/reject`, { note: 'Blurry photo' })).body.data.status).toBe(
      'REMOVED',
    );
    expect((await Post.findByPk(held.id))!.publishedAt).not.toBeNull();
    expect((await w.c('get', '/community/moderation/pending')).body.data.total).toBe(0);
    // still out of the feed once approved
    expect((await w.owner.c('get', '/community/posts')).body.data.items).toHaveLength(1);
  });

  it('lock-comments is audited and emitted; a resident cannot call moderation routes', async () => {
    const r = await act(w.c, `posts/${postId}/lock-comments`, { version: 1 });
    expect(r.body.data.version).toBe(2);
    expect(await AuditLog.count({ where: { action: 'community.post.comments_locked' } })).toBe(1);
    expect(emitted('community.post.updated').at(-1)!.payload).toEqual({
      postId,
      status: 'PUBLISHED',
      isPinned: false,
      commentsLocked: true,
    });
    expect((await act(w.owner.c, `posts/${postId}/hide`)).status).toBe(403);
    expect((await w.owner.c('get', '/community/moderation/pending')).status).toBe(403);
  });
});
