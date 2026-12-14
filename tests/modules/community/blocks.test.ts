import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { AuditLog, PostReport, Resident, User, closeDb } from '../../../src/models';
import { feedWorld, idem, newPost, type FeedWorld } from './feed.fixtures';

afterAll(closeDb);
let w: FeedWorld;
beforeEach(async () => {
  w = await feedWorld();
});

describe('blocks (8.9, BR-26-7)', () => {
  it('block, list, re-block is idempotent, unblock lifts and block again reactivates the same row (D3)', async () => {
    const put = await w.owner.c('put', `/community/blocks/${w.tenant.user.id}`, {});
    expect(put.status, JSON.stringify(put.body)).toBe(200);
    expect(put.body.data).toEqual({ blocked: true });
    expect((await w.owner.c('put', `/community/blocks/${w.tenant.user.id}`, {})).body.data).toEqual({
      blocked: true,
    });
    const list = await w.owner.c('get', '/community/blocks');
    expect(list.body.data).toEqual({
      items: [
        {
          userId: w.tenant.user.id,
          displayName: 'Tara N.',
          unitLabel: w.a103.label,
          blockedAt: '2026-11-01T04:30:00.000Z',
        },
      ],
    });
    const del = await w.owner.c('delete', `/community/blocks/${w.tenant.user.id}`);
    expect(del.body.data).toEqual({ blocked: false });
    expect((await w.owner.c('delete', `/community/blocks/${w.tenant.user.id}`)).body.data).toEqual({
      blocked: false,
    });
    expect((await w.owner.c('get', '/community/blocks')).body.data.items).toEqual([]);
    await w.owner.c('put', `/community/blocks/${w.tenant.user.id}`, {});
    const rows = await PostReport.findAll({ where: { kind: 'BLOCK' } });
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ status: 'ACTIVE', version: 3 });
    expect(await AuditLog.count({ where: { action: 'community.block.added' } })).toBe(2);
    expect(await AuditLog.count({ where: { action: 'community.block.removed' } })).toBe(1);
  });

  it('directory opt-out shows "A resident"; self is 422; a user outside the society is 404', async () => {
    await Resident.update({ directoryVisible: false }, { where: { userId: w.tenant.user.id } });
    await w.owner.c('put', `/community/blocks/${w.tenant.user.id}`, {});
    expect((await w.owner.c('get', '/community/blocks')).body.data.items[0]).toMatchObject({
      userId: w.tenant.user.id,
      displayName: 'A resident',
    });
    const self = await w.owner.c('put', `/community/blocks/${w.owner.user.id}`, {});
    expect(self.status).toBe(422);
    expect(self.body.code).toBe('COMMUNITY_SELF_ACTION');
    expect((await w.owner.c('put', '/community/blocks/999999', {})).status).toBe(404);
  });

  it('T26-23 the blocker no longer sees the blocked user; the blocked user is refused on the blocker content only', async () => {
    const mine = (await newPost(w.owner.c, 'Owner post')).body.data.id;
    const theirs = (await newPost(w.tenant.c, 'Tenant post')).body.data.id;
    await w.owner.c('put', `/community/blocks/${w.tenant.user.id}`, {});
    const feed = await w.owner.c('get', '/community/posts');
    expect(feed.body.data.items.map((p: any) => p.id)).toEqual([mine]);
    // D18: residents get the author's user id to block from a post (the tenant's post as seen by Arjun)
    const seen = await w.arjun.c('get', `/community/posts/${theirs}`);
    expect(seen.body.data.author.userId).toBe(w.tenant.user.id);
    expect((await w.owner.c('get', `/community/posts/${theirs}`)).status).toBe(404);
    const c = await w.tenant.c(
      'post',
      `/community/posts/${mine}/comments`,
      { body: 'hi' },
      { headers: idem() },
    );
    expect(c.status).toBe(403);
    expect(c.body.code).toBe('COMMUNITY_USER_BLOCKED');
    // the blocked user still sees and may comment elsewhere
    expect((await w.tenant.c('get', '/community/posts')).body.data.items).toHaveLength(2);
    const arjunPost = (await newPost(w.arjun.c, 'Arjun post')).body.data.id;
    expect(
      (
        await w.tenant.c(
          'post',
          `/community/posts/${arjunPost}/comments`,
          { body: 'hello' },
          { headers: idem() },
        )
      ).status,
    ).toBe(201);
  });

  it('the comment count leaves out comments of users the viewer blocked, like the comment list (browser test LOW-6)', async () => {
    const postId = (await newPost(w.arjun.c, 'Arjun asks for a plumber')).body.data.id;
    for (const [c, body] of [
      [w.tenant.c, 'Try the one at the gate'],
      [w.tenant.c, 'He came on time'],
      [w.owner.c, 'Thanks, saved his number'],
    ] as const)
      expect(
        (await c('post', `/community/posts/${postId}/comments`, { body }, { headers: idem() })).status,
      ).toBe(201);
    await w.owner.c('put', `/community/blocks/${w.tenant.user.id}`, {});
    const count = async (c: typeof w.owner.c) => {
      const one = (await c('get', `/community/posts/${postId}`)).body.data.commentCount;
      const inFeed = (await c('get', '/community/posts')).body.data.items.find(
        (p: any) => p.id === postId,
      ).commentCount;
      expect(inFeed).toBe(one);
      return one;
    };
    expect(await count(w.owner.c)).toBe(1);
    const list = await w.owner.c('get', `/community/posts/${postId}/comments`);
    expect(list.body.data.items).toHaveLength(1);
    expect(await count(w.arjun.c)).toBe(3);
    expect(await count(w.c)).toBe(3); // moderators see every comment
  });

  it('T26-24 the 201st active block is 422 COMMUNITY_BLOCK_LIMIT', async () => {
    const users = await User.bulkCreate(
      Array.from({ length: 200 }, (_, i) => ({
        mobile: `95${String(10_000_000 + i).padStart(8, '0')}`,
        email: null,
        name: `Blocked ${i}`,
        status: 'ACTIVE',
      })) as never,
    );
    await PostReport.bulkCreate(
      users.map(u => ({
        societyId: w.sid,
        kind: 'BLOCK' as const,
        targetType: 'USER' as const,
        targetId: u.id!,
        targetUserId: u.id!,
        actorUserId: w.owner.user.id,
        status: 'ACTIVE' as const,
      })),
    );
    const r = await w.owner.c('put', `/community/blocks/${w.tenant.user.id}`, {});
    expect(r.status).toBe(422);
    expect(r.body.code).toBe('COMMUNITY_BLOCK_LIMIT');
    // the list is bounded at 200
    expect((await w.owner.c('get', '/community/blocks')).body.data.items).toHaveLength(200);
    // after one unblock there is room again
    await w.owner.c('delete', `/community/blocks/${users[0]!.id}`);
    expect((await w.owner.c('put', `/community/blocks/${w.tenant.user.id}`, {})).status).toBe(200);
  });
});
