import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { AuditLog, Group, GroupMember, Post, PostReport, closeDb } from '../../../src/models';
import { setNow } from '../../../src/lib/clock';
import { PROFANITY_WORDS } from '../../../src/modules/community/community.profanity';
import { createPost } from '../../../src/modules/community/community.posts.service';
import { placeholderCommunityLinks } from '../../../src/modules/community/community.ports';
import {
  memberCtx,
  residentWorld,
  resetResident,
  setSetting,
  setSocietyStatus,
} from '../../helpers/resident';
import { memberOf } from '../../helpers/society-setup';
import { as, login, memberUser } from '../../helpers/access';
import type { AppError } from '../../../src/utils/errors';
import {
  act,
  emitted,
  feedWorld,
  ghostCtxs,
  idem,
  newPost,
  notified,
  photo,
  type FeedWorld,
} from './feed.fixtures';

afterAll(closeDb);
let w: FeedWorld;
beforeEach(async () => {
  w = await feedWorld();
});

const feed = (c: FeedWorld['owner']['c'], query: Record<string, string> = {}) =>
  c('get', '/community/posts', undefined, { query });

describe('POST /community/posts (8.4)', () => {
  it('T26-01 owner posts a recommendation with two photos: 201 PUBLISHED, audited, realtime after commit', async () => {
    const photos = [photo(w.sid, w.owner.user.id), photo(w.sid, w.owner.user.id)];
    const r = await newPost(w.owner.c, {
      body: 'Good plumber: Ramesh',
      category: 'RECOMMENDATION',
      photoFileIds: photos,
    });
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    const d = r.body.data;
    expect(d).toMatchObject({
      kind: 'POST',
      category: 'RECOMMENDATION',
      groupId: null,
      eventId: null,
      author: {
        displayName: 'Priya S.',
        unitLabel: w.a101.label,
        isMe: true,
        former: false,
        userId: w.owner.user.id,
      },
      body: 'Good plumber: Ramesh',
      filterFlags: [],
      status: 'PUBLISHED',
      isPinned: false,
      commentsLocked: false,
      commentCount: 0,
      reactionCount: 0,
      myReaction: null,
      editedAt: null,
      version: 1,
      notifyOnComments: true,
      statusReason: null,
      held: false,
    });
    expect(d.photos.map((p: any) => p.fileId)).toEqual(photos);
    expect(d.photos[0].url).toMatch(/\/files\//);
    // moderator-only keys are absent for a resident
    expect(d).not.toHaveProperty('moderationNote');
    expect(d).not.toHaveProperty('authorUserId');
    expect(placeholderCommunityLinks.get(`post:${d.id}`)).toEqual(photos);
    const a = await AuditLog.findOne({ where: { action: 'community.post.created', entityId: String(d.id) } });
    expect(a).not.toBeNull();
    expect(JSON.stringify(a!.after)).not.toContain('Ramesh');
    expect(emitted('community.post.created')).toEqual([
      {
        room: `society:${w.sid}:community`,
        event: 'community.post.created',
        payload: { postId: d.id, kind: 'POST', category: 'RECOMMENDATION' },
      },
    ]);
  });

  it('T26-02 the same Idempotency-Key replays the first response and stores one row', async () => {
    const h = idem();
    const a = await newPost(w.owner.c, 'Lift is working again', h);
    const b = await newPost(w.owner.c, 'Lift is working again', h);
    expect(a.status).toBe(201);
    expect(b.status).toBe(201);
    expect(b.body.data.id).toBe(a.body.data.id);
    expect(await Post.count()).toBe(1);
  });

  it('T26-03 / T26-04 body over 2000, empty post and 7 photos are 400 VALIDATION_FAILED', async () => {
    const long = await newPost(w.owner.c, 'x'.repeat(2001));
    expect(long.status).toBe(400);
    expect(long.body.code).toBe('VALIDATION_FAILED');
    const empty = await newPost(w.owner.c, { body: '   ' });
    expect(empty.status).toBe(400);
    const seven = Array.from({ length: 7 }, () => photo(w.sid, w.owner.user.id));
    const many = await newPost(w.owner.c, { body: 'pics', photoFileIds: seven });
    expect(many.status).toBe(400);
    expect(many.body.errors.map((e: any) => e.field)).toContain('photoFileIds');
    expect(await Post.count()).toBe(0);
  });

  it('T26-05 a platform word or four links: 422 COMMUNITY_CONTENT_BLOCKED, nothing saved', async () => {
    const bad = await newPost(w.owner.c, `well ${PROFANITY_WORDS[0]} then`);
    expect(bad.status).toBe(422);
    expect(bad.body.code).toBe('COMMUNITY_CONTENT_BLOCKED');
    const links = await newPost(w.owner.c, 'https://a.in https://b.in https://c.in https://d.in');
    expect(links.status).toBe(422);
    expect(links.body.code).toBe('COMMUNITY_CONTENT_BLOCKED');
    expect(await Post.count()).toBe(0);
  });

  it('T26-06 an Indian mobile number is masked when masking is on', async () => {
    const r = await newPost(w.owner.c, 'Call Ramesh on +91 98765 43210 or ramesh@example.in');
    expect(r.status).toBe(201);
    expect(r.body.data.body).toBe('Call Ramesh on [number hidden] or [email hidden]');
    expect(r.body.data.filterFlags).toEqual(['PHONE_MASKED', 'EMAIL_MASKED']);
  });

  it('T26-07 FIRST_POSTS holds the first posts; once 3 are approved later posts publish at once', async () => {
    await setSetting(w.sid, 'community.postApprovalMode', 'FIRST_POSTS');
    const ids: number[] = [];
    for (const body of ['first one', 'second one', 'third one']) {
      const r = await newPost(w.tenant.c, body);
      expect(r.status).toBe(201);
      expect(r.body.data).toMatchObject({
        status: 'PENDING_REVIEW',
        statusReason: 'FIRST_POSTS',
        held: true,
      });
      ids.push(r.body.data.id);
    }
    expect(notified('community.post_pending_review')).toHaveLength(3);
    // a held post is not in the feed, but is in MINE
    expect((await feed(w.owner.c)).body.data.items).toEqual([]);
    expect((await feed(w.tenant.c, { scope: 'MINE' })).body.data.items).toHaveLength(3);
    const pending = await w.c('get', '/community/moderation/pending');
    expect(pending.body.data.total).toBe(3);
    for (const id of ids) {
      const a = await act(w.c, `posts/${id}/approve`);
      expect(a.status, JSON.stringify(a.body)).toBe(200);
      expect(a.body.data).toEqual({ targetType: 'posts', id, status: 'PUBLISHED', version: 2 });
    }
    expect(notified('community.content_approved')).toHaveLength(3);
    const later = await newPost(w.tenant.c, 'fourth one');
    expect(later.body.data).toMatchObject({ status: 'PUBLISHED', held: false });
    expect((await feed(w.owner.c)).body.data.items).toHaveLength(4);
  });

  it('a safety alert notifies moderators; a society word holds the post with SOCIETY_WORD', async () => {
    const r = await newPost(w.owner.c, { body: 'Stray dog near gate B', category: 'SAFETY_ALERT' });
    expect(r.body.data.status).toBe('PUBLISHED');
    expect(notified('community.safety_alert_posted')).toEqual([
      expect.objectContaining({ recipients: [{ permission: 'community.posts.edit' }] }),
    ]);
    await setSetting(w.sid, 'community.blockedWords', ['banana']);
    const held = await newPost(w.owner.c, 'Selling a banana plant');
    expect(held.body.data).toMatchObject({
      status: 'PENDING_REVIEW',
      statusReason: 'SOCIETY_WORD',
      filterFlags: ['SOCIETY_WORD'],
    });
  });

  it('T26-09 accountant and guard get 403 PERMISSION_DENIED; a user without a flat gets 403 COMMUNITY_NO_UNIT', async () => {
    const acc = await memberOf(w.society, 'accountant');
    const r = await newPost(acc.c, 'hello');
    expect(r.status).toBe(403);
    expect(r.body.code).toBe('PERMISSION_DENIED');
    const gu = await memberUser(w.society, 'guard', { name: 'Guard' });
    const g = await newPost(as(await login(gu, { app: 'GATE' }), 'GATE'), 'hello');
    expect(g.status).toBe(403);
    const ctx = await memberCtx(w.sid, w.owner.user.id);
    const err = (await createPost(
      { ...ctx, unitIds: [], unitLinks: [] },
      { body: 'no flat', category: 'GENERAL', photoFileIds: [] },
    ).catch(e => e)) as AppError;
    expect(err.code).toBe('COMMUNITY_NO_UNIT');
  });

  it('T26-10 a Starter society gets 402 FEATURE_NOT_IN_PLAN', async () => {
    await resetResident();
    const s = await residentWorld('STARTER');
    const r = await feed(s.owner.c);
    expect(r.status).toBe(402);
    expect(r.body.code).toBe('FEATURE_NOT_IN_PLAN');
  });

  it('T26-11 tenant blocked by tenantsCanPost=false, then allowed', async () => {
    await setSetting(w.sid, 'community.tenantsCanPost', false);
    const no = await newPost(w.tenant.c, 'tenant post');
    expect(no.status).toBe(403);
    expect(no.body.code).toBe('COMMUNITY_ROLE_NOT_ALLOWED');
    await setSetting(w.sid, 'community.tenantsCanPost', true);
    expect((await newPost(w.tenant.c, 'tenant post')).status).toBe(201);
  });

  it('BR-26-20 the same text within 10 minutes is 409 DUPLICATE; after the window it is allowed', async () => {
    expect((await newPost(w.owner.c, 'Water cut tomorrow')).status).toBe(201);
    const dup = await newPost(w.owner.c, 'WATER   cut tomorrow!');
    expect(dup.status).toBe(409);
    expect(dup.body.code).toBe('DUPLICATE');
    setNow('2026-11-01T04:41:00Z');
    expect((await newPost(w.owner.c, 'Water cut tomorrow')).status).toBe(201);
  });

  it('T26-26 rate limit: the eleventh post in an hour is 429 with Retry-After; a parallel burst lets exactly 10 through', async () => {
    for (let i = 0; i < 10; i++) expect((await newPost(w.owner.c, `post number ${i}`)).status).toBe(201);
    const over = await newPost(w.owner.c, 'post number 11');
    expect(over.status).toBe(429);
    expect(over.body.code).toBe('RATE_LIMITED');
    expect(Number(over.headers['retry-after'])).toBeGreaterThan(0);
    expect(over.body.errors[0].retryAfterSeconds).toBeGreaterThan(0);
    // a refused write does not use the counter: a filtered post also fails without changing the count
    const [ghost] = await ghostCtxs(w, 1);
    const results = await Promise.allSettled(
      Array.from({ length: 15 }, (_, i) =>
        createPost(ghost!, { body: `burst ${i}`, category: 'GENERAL', photoFileIds: [] }),
      ),
    );
    expect(results.filter(r => r.status === 'fulfilled')).toHaveLength(10);
    const codes = results
      .filter(r => r.status === 'rejected')
      .map(r => (r as PromiseRejectedResult).reason.code);
    expect(codes).toEqual(Array(5).fill('RATE_LIMITED'));
  });

  it('T26-50 a suspended society: write 423 SOCIETY_SUSPENDED, reads still work', async () => {
    await setSocietyStatus(w.sid, 'SUSPENDED');
    const r = await newPost(w.owner.c, 'during suspension');
    expect(r.status).toBe(423);
    expect(r.body.code).toBe('SOCIETY_SUSPENDED');
    expect((await feed(w.owner.c)).status).toBe(200);
  });
});

describe('GET /community/posts (8.3) and /posts/:id', () => {
  it('feed order: pinned first on page 1, then newest; cursor pages; category and search filters', async () => {
    const ids: number[] = [];
    for (let i = 0; i < 5; i++) {
      setNow(`2026-11-01T04:3${i}:00Z`);
      ids.push(
        (
          await newPost(w.owner.c, {
            body: `notice ${['alpha', 'bravo', 'charlie', 'delta', 'echo'][i]} about parking`,
            category: i % 2 ? 'GENERAL' : 'CELEBRATION',
          })
        ).body.data.id,
      );
    }
    expect((await act(w.c, `posts/${ids[1]}/pin`)).status).toBe(200);
    const p1 = await feed(w.tenant.c, { limit: '2' });
    expect(p1.body.data.items.map((p: any) => p.id)).toEqual([ids[1], ids[4], ids[3]]);
    expect(p1.body.data.items[0].isPinned).toBe(true);
    const p2 = await feed(w.tenant.c, { limit: '2', cursor: p1.body.data.nextCursor });
    expect(p2.body.data.items.map((p: any) => p.id)).toEqual([ids[2], ids[0]]);
    expect(p2.body.data.nextCursor).toBeNull();
    const cel = await feed(w.tenant.c, { category: 'CELEBRATION' });
    expect(cel.body.data.items.map((p: any) => p.id).sort()).toEqual([ids[0], ids[2], ids[4]].sort());
    const q = await feed(w.tenant.c, { q: 'delta' });
    expect(q.status).toBe(200);
    expect(q.body.data.items.map((p: any) => p.id)).toEqual([ids[3]]);
  });

  it('status filter: 400 for residents; moderators see held posts and admin fields', async () => {
    await setSetting(w.sid, 'community.postApprovalMode', 'ALL');
    const held = (await newPost(w.owner.c, 'needs approval')).body.data;
    const bad = await feed(w.owner.c, { status: 'PENDING_REVIEW' });
    expect(bad.status).toBe(400);
    expect(bad.body.code).toBe('VALIDATION_FAILED');
    const mod = await feed(w.c, { status: 'PENDING_REVIEW' });
    expect(mod.body.data.items).toHaveLength(1);
    expect(mod.body.data.items[0]).toMatchObject({
      id: held.id,
      statusReason: 'APPROVAL_MODE',
      moderationNote: null,
      openReportCount: 0,
      authorUserId: w.owner.user.id,
      author: { displayName: 'Priya S.' },
    });
    expect(mod.body.data.items[0]).not.toHaveProperty('notifyOnComments');
    expect((await w.tenant.c('get', `/community/posts/${held.id}`)).status).toBe(404);
    expect((await w.owner.c('get', `/community/posts/${held.id}`)).body.data.status).toBe('PENDING_REVIEW');
    expect((await feed(w.c, { scope: 'GROUP' })).status).toBe(400);
  });

  it('T26-42 / T26-43 closed group: posts only for ACTIVE members and moderators; a non-member write is 403 GROUP_NOT_MEMBER', async () => {
    const g = await Group.create({
      societyId: w.sid,
      name: 'Terrace Gardeners',
      joinPolicy: 'CLOSED',
      status: 'ACTIVE',
      memberCount: 1,
      createdBy: w.owner.user.id,
    });
    await GroupMember.create({
      societyId: w.sid,
      groupId: g.id,
      userId: w.owner.user.id,
      unitId: w.a101.id,
      role: 'ADMIN',
      status: 'ACTIVE',
    });
    const r = await newPost(w.owner.c, { body: 'seeds swap on Sunday', groupId: g.id });
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    expect(emitted('community.post.created')[0]!.room).toBe(`group:${g.id}`);
    const no = await newPost(w.tenant.c, { body: 'can I join', groupId: g.id });
    expect(no.status).toBe(403);
    expect(no.body.code).toBe('GROUP_NOT_MEMBER');
    expect((await feed(w.tenant.c, { scope: 'GROUP', groupId: String(g.id) })).status).toBe(404);
    expect((await w.tenant.c('get', `/community/posts/${r.body.data.id}`)).status).toBe(404);
    expect((await feed(w.c, { scope: 'GROUP', groupId: String(g.id) })).body.data.items).toHaveLength(1);
    // never in the society feed
    expect((await feed(w.owner.c)).body.data.items).toEqual([]);
    await GroupMember.create({
      societyId: w.sid,
      groupId: g.id,
      userId: w.tenant.user.id,
      unitId: w.a103.id,
      status: 'ACTIVE',
    });
    expect((await feed(w.tenant.c, { scope: 'GROUP', groupId: String(g.id) })).body.data.items).toHaveLength(
      1,
    );
    await g.update({ status: 'ARCHIVED' });
    const archived = await newPost(w.tenant.c, { body: 'still here?', groupId: g.id });
    expect(archived.status).toBe(409);
    expect(archived.body.code).toBe('INVALID_STATE');
  });

  it('BR-26-7 / BR-26-8: blocked authors and posts I reported are left out of my feed', async () => {
    const a = (await newPost(w.tenant.c, 'tenant says hi')).body.data.id;
    const b = (await newPost(w.arjun.c, 'arjun says hi')).body.data.id;
    expect((await w.owner.c('put', `/community/blocks/${w.tenant.user.id}`, {})).status).toBe(200);
    expect(
      (
        await w.owner.c(
          'post',
          '/community/reports',
          { targetType: 'POST', targetId: b, reasonCode: 'SPAM' },
          { headers: idem() },
        )
      ).status,
    ).toBe(201);
    expect((await feed(w.owner.c)).body.data.items).toEqual([]);
    expect((await w.owner.c('get', `/community/posts/${a}`)).status).toBe(404);
    // the blocked user still sees the blocker's posts; others see everything
    expect((await feed(w.family.c)).body.data.items).toHaveLength(2);
  });
});

describe('PATCH and DELETE /community/posts/:id (8.5)', () => {
  it('author edits inside 24 hours; STALE_VERSION; edit window; only notifyOnComments after it; 403 for others', async () => {
    const p = (await newPost(w.owner.c, 'Old text')).body.data;
    const other = await w.tenant.c('patch', `/community/posts/${p.id}`, { version: 1, body: 'hijack' });
    expect(other.status).toBe(403);
    const e = await w.owner.c('patch', `/community/posts/${p.id}`, {
      version: 1,
      body: 'New text',
      category: 'CELEBRATION',
    });
    expect(e.status, JSON.stringify(e.body)).toBe(200);
    expect(e.body.data).toMatchObject({
      body: 'New text',
      category: 'CELEBRATION',
      version: 2,
      status: 'PUBLISHED',
    });
    expect(e.body.data.editedAt).not.toBeNull();
    const audit = await AuditLog.findOne({ where: { action: 'community.post.updated' } });
    expect(audit!.before).toEqual({ bodyLength: 8, category: 'GENERAL' });
    expect(audit!.after).toEqual({ bodyLength: 8, category: 'CELEBRATION' });
    const stale = await w.owner.c('patch', `/community/posts/${p.id}`, { version: 1, body: 'again' });
    expect(stale.status).toBe(409);
    expect(stale.body.code).toBe('STALE_VERSION');
    await Post.update({ publishedAt: new Date('2026-10-31T03:00:00Z') }, { where: { id: p.id } });
    const late = await w.owner.c('patch', `/community/posts/${p.id}`, { version: 2, body: 'too late' });
    expect(late.status).toBe(409);
    expect(late.body.code).toBe('INVALID_STATE');
    const mute = await w.owner.c('patch', `/community/posts/${p.id}`, {
      version: 2,
      notifyOnComments: false,
    });
    expect(mute.status).toBe(200);
    expect(mute.body.data).toMatchObject({ notifyOnComments: false, version: 3 });
  });

  it('approval mode ALL: editing a published post sends it back with AUTHOR_EDIT', async () => {
    const p = (await newPost(w.owner.c, 'Published first')).body.data;
    await setSetting(w.sid, 'community.postApprovalMode', 'ALL');
    const e = await w.owner.c('patch', `/community/posts/${p.id}`, { version: 1, body: 'Changed text' });
    expect(e.body.data).toMatchObject({ status: 'PENDING_REVIEW', statusReason: 'AUTHOR_EDIT' });
    expect(emitted('community.post.removed')).toHaveLength(1);
  });

  it('author delete: 204, then 404; a banned author may still delete (BR-26-27)', async () => {
    const p = (await newPost(w.owner.c, 'to delete')).body.data;
    expect((await w.tenant.c('delete', `/community/posts/${p.id}`)).status).toBe(403);
    await PostReport.create({
      societyId: w.sid,
      kind: 'SANCTION',
      targetType: 'USER',
      targetId: w.owner.user.id,
      targetUserId: w.owner.user.id,
      actorUserId: w.user.id,
      reasonCode: 'ABUSE',
      sanctionType: 'POSTING_BAN',
      status: 'ACTIVE',
      endsAt: null,
    });
    const patch = await w.owner.c('patch', `/community/posts/${p.id}`, {
      version: 1,
      body: 'edit while banned',
    });
    expect(patch.status).toBe(403);
    expect(patch.body.code).toBe('COMMUNITY_POSTING_RESTRICTED');
    const d = await w.owner.c('delete', `/community/posts/${p.id}`);
    expect(d.status).toBe(204);
    expect((await w.owner.c('get', `/community/posts/${p.id}`)).status).toBe(404);
    expect(emitted('community.post.removed')).toHaveLength(1);
    const row = await Post.findByPk(p.id, { paranoid: false });
    expect(row).toMatchObject({ status: 'DELETED' });
    expect(row!.deletedAt).not.toBeNull();
  });
});
