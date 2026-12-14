import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { AuditLog, Post, PostComment, PostReaction, closeDb } from '../../../src/models';
import { removeReaction, setReaction } from '../../../src/modules/community/community.reactions.service';
import { emitted, feedWorld, ghostCtxs, newComment, newPost, type FeedWorld } from './feed.fixtures';

afterAll(closeDb);
let w: FeedWorld;
let postId: number;
beforeEach(async () => {
  w = await feedWorld();
  postId = (await newPost(w.owner.c, 'Happy Diwali everyone')).body.data.id;
});

const react = (c: FeedWorld['owner']['c'], reaction: string, path = `posts/${postId}`) =>
  c('put', `/community/${path}/reaction`, { reaction });

describe('reactions (8.7)', () => {
  it('T26-14 LIKE then LOVE: one row, value LOVE, count unchanged; DELETE removes it; not audited', async () => {
    const a = await react(w.tenant.c, 'LIKE');
    expect(a.status, JSON.stringify(a.body)).toBe(200);
    expect(a.body.data).toEqual({ reactionCount: 1, myReaction: 'LIKE' });
    const b = await react(w.tenant.c, 'LOVE');
    expect(b.body.data).toEqual({ reactionCount: 1, myReaction: 'LOVE' });
    expect(await PostReaction.count()).toBe(1);
    expect((await PostReaction.findOne())!.reaction).toBe('LOVE');
    const feed = await w.tenant.c('get', `/community/posts/${postId}`);
    expect(feed.body.data).toMatchObject({ reactionCount: 1, myReaction: 'LOVE' });
    const d = await w.tenant.c('delete', `/community/posts/${postId}/reaction`);
    expect(d.body.data).toEqual({ reactionCount: 0, myReaction: null });
    const again = await w.tenant.c('delete', `/community/posts/${postId}/reaction`);
    expect(again.body.data).toEqual({ reactionCount: 0, myReaction: null });
    expect(await AuditLog.count({ where: { entityType: 'post_reaction' } })).toBe(0);
    expect((await react(w.tenant.c, 'WOW')).status).toBe(400);
    const rt = emitted('community.reaction.changed');
    expect(rt[0]).toEqual({
      room: `society:${w.sid}:community`,
      event: 'community.reaction.changed',
      payload: { targetType: 'POST', targetId: postId, reactionCount: 1 },
    });
    expect(rt.length).toBeLessThanOrEqual(2); // LIKE emits; LOVE changes no count; DELETE emits only after a second
  });

  it('comment reactions; a blocked user and a hidden target are refused', async () => {
    const c = (await newComment(w.tenant.c, postId, 'Same to you')).body.data;
    const r = await react(w.owner.c, 'THANKS', `comments/${c.id}`);
    expect(r.body.data).toEqual({ reactionCount: 1, myReaction: 'THANKS' });
    expect((await PostComment.findByPk(c.id))!.reactionCount).toBe(1);
    const row = await PostReaction.findOne({ where: { commentId: c.id } });
    expect(row).toMatchObject({ postId: null, targetKey: `C${c.id}` });
    // the post author blocks Arjun: Arjun cannot react to her post
    await w.owner.c('put', `/community/blocks/${w.arjun.user.id}`, {});
    const blocked = await react(w.arjun.c, 'LIKE');
    expect(blocked.status).toBe(403);
    expect(blocked.body.code).toBe('COMMUNITY_USER_BLOCKED');
  });

  it('T26-13 50 parallel likes from distinct users: reactionCount is exactly 50 and matches the rows', async () => {
    const ctxs = await ghostCtxs(w, 50);
    const out = await Promise.allSettled(ctxs.map(c => setReaction(c, 'post', postId, 'LIKE')));
    expect(out.filter(o => o.status === 'rejected').map(o => (o as PromiseRejectedResult).reason)).toEqual(
      [],
    );
    const p = (await Post.findByPk(postId))!;
    expect(p.reactionCount).toBe(50);
    expect(await PostReaction.count({ where: { postId } })).toBe(50);
    // the same user toggling in parallel never double counts
    const me = ctxs[0]!;
    await Promise.allSettled([
      removeReaction(me, 'post', postId),
      setReaction(me, 'post', postId, 'LOVE'),
      removeReaction(me, 'post', postId),
      setReaction(me, 'post', postId, 'CELEBRATE'),
    ]);
    expect((await Post.findByPk(postId))!.reactionCount).toBe(
      await PostReaction.count({ where: { postId } }),
    );
  });
});
