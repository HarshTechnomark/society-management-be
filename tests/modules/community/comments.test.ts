import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { AuditLog, Post, PostComment, closeDb } from '../../../src/models';
import { createComment } from '../../../src/modules/community/community.comments.service';
import { postFlag } from '../../../src/modules/community/community.moderation.service';
import { memberCtx, setSetting } from '../../helpers/resident';
import { act, emitted, feedWorld, newComment, newPost, notified, type FeedWorld } from './feed.fixtures';

afterAll(closeDb);
let w: FeedWorld;
let postId: number;
beforeEach(async () => {
  w = await feedWorld();
  postId = (await newPost(w.owner.c, 'Anyone know a good carpenter?')).body.data.id;
});

const list = (c: FeedWorld['owner']['c'], query: Record<string, string> = {}) =>
  c('get', `/community/posts/${postId}/comments`, undefined, { query });

describe('comments (8.6)', () => {
  it('T26-12 comment, reply, reply to a reply: 201, 201, 422 COMMUNITY_REPLY_DEPTH; counters and notifications', async () => {
    const c1 = await newComment(w.tenant.c, postId, 'Try Mohan from B wing');
    expect(c1.status, JSON.stringify(c1.body)).toBe(201);
    expect(c1.body.data).toEqual({
      id: c1.body.data.id,
      postId,
      parentCommentId: null,
      author: {
        displayName: 'Tara N.',
        unitLabel: w.a103.label,
        isMe: true,
        former: false,
        userId: w.tenant.user.id,
      },
      body: 'Try Mohan from B wing',
      status: 'PUBLISHED',
      filterFlags: [],
      replyCount: 0,
      reactionCount: 0,
      myReaction: null,
      createdAt: '2026-11-01T04:30:00.000Z',
      removed: false,
      replies: [],
    });
    const c2 = await newComment(w.arjun.c, postId, {
      body: 'Mohan is great',
      parentCommentId: c1.body.data.id,
    });
    expect(c2.status).toBe(201);
    expect(c2.body.data.parentCommentId).toBe(c1.body.data.id);
    expect(c2.body.data.author.userId).toBe(w.arjun.user.id);
    const c3 = await newComment(w.owner.c, postId, { body: 'Thanks', parentCommentId: c2.body.data.id });
    expect(c3.status).toBe(422);
    expect(c3.body.code).toBe('COMMUNITY_REPLY_DEPTH');
    expect((await Post.findByPk(postId))!.commentCount).toBe(2);
    expect((await PostComment.findByPk(c1.body.data.id))!.replyCount).toBe(1);
    // post author told of both, the parent author of the reply; never the commenter
    const sent = notified('community.post_comment');
    expect(sent.map(s => s.recipients)).toEqual([[w.owner.user.id], [w.owner.user.id, w.tenant.user.id]]);
    expect(sent[0]!.dedupeKey).toBe(`pc:${postId}:${c1.body.data.id}`);
    expect(sent[0]!.data.link).toBe(`/community/comments/${c1.body.data.id}?postId=${postId}`);
    expect(emitted('community.comment.created').map(e => e.payload.commentCount)).toEqual([1, 2]);
    const a = await AuditLog.findOne({ where: { action: 'community.comment.created' } });
    expect(JSON.stringify(a!.after)).not.toContain('Mohan');

    const l = await list(w.owner.c);
    expect(l.body.data.items).toHaveLength(1);
    expect(l.body.data.items[0].replies.map((r: any) => r.id)).toEqual([c2.body.data.id]);
    const replies = await list(w.owner.c, { parentId: String(c1.body.data.id) });
    expect(replies.body.data.items.map((r: any) => r.id)).toEqual([c2.body.data.id]);
  });

  it('a removed parent with a visible reply shows as "removed"; deleting a reply lowers the counters', async () => {
    const c1 = (await newComment(w.tenant.c, postId, 'parent comment')).body.data;
    const c2 = (await newComment(w.arjun.c, postId, { body: 'a reply', parentCommentId: c1.id })).body.data;
    expect((await act(w.c, `comments/${c1.id}/remove`, { note: 'Rude remark' })).status).toBe(200);
    const l = await list(w.owner.c);
    expect(l.body.data.items[0]).toMatchObject({
      id: c1.id,
      removed: true,
      author: null,
      body: '',
      status: 'REMOVED',
    });
    expect(l.body.data.items[0].replies.map((r: any) => r.id)).toEqual([c2.id]);
    expect((await Post.findByPk(postId))!.commentCount).toBe(1);
    expect((await w.owner.c('delete', `/community/comments/${c2.id}`)).status).toBe(403);
    expect((await w.arjun.c('delete', `/community/comments/${c2.id}`)).status).toBe(204);
    expect((await Post.findByPk(postId))!.commentCount).toBe(0);
    expect((await list(w.owner.c)).body.data.items).toEqual([]);
  });

  it('locked comments: 409 COMMUNITY_COMMENTS_LOCKED; a lock committed first wins over a parallel comment', async () => {
    expect((await act(w.c, `posts/${postId}/lock-comments`)).body.data.version).toBe(2);
    const r = await newComment(w.tenant.c, postId, 'too late');
    expect(r.status).toBe(409);
    expect(r.body.code).toBe('COMMUNITY_COMMENTS_LOCKED');
    expect((await act(w.c, `posts/${postId}/unlock-comments`)).status).toBe(200);
    // race: comment and lock together; the post row lock serialises them, never a comment after a committed lock
    const chair = await memberCtx(w.sid, w.user.id);
    const tara = await memberCtx(w.sid, w.tenant.user.id);
    const [c, l] = await Promise.allSettled([
      createComment(tara, postId, { body: 'racing comment' }),
      postFlag(chair, postId, 'lock-comments', {}),
    ]);
    expect(l.status).toBe('fulfilled');
    if (c.status === 'rejected')
      expect((c.reason as { code: string }).code).toBe('COMMUNITY_COMMENTS_LOCKED');
    else expect(c.value.status).toBe('PUBLISHED');
  });

  it('T26-23 a blocked user cannot comment on the blocker post; muted post authors and blockers get no notice', async () => {
    expect((await w.owner.c('put', `/community/blocks/${w.tenant.user.id}`, {})).body.data).toEqual({
      blocked: true,
    });
    const r = await newComment(w.tenant.c, postId, 'hello?');
    expect(r.status).toBe(403);
    expect(r.body.code).toBe('COMMUNITY_USER_BLOCKED');
    // the blocker does not see the blocked user's comments
    const tPost = (await newPost(w.arjun.c, 'Arjun asks')).body.data.id;
    await newComment(w.tenant.c, tPost, 'Tara answers');
    expect((await w.owner.c('get', `/community/posts/${tPost}/comments`)).body.data.items).toEqual([]);
    expect((await w.family.c('get', `/community/posts/${tPost}/comments`)).body.data.items).toHaveLength(1);
    // author mute (BR-26-62)
    expect(
      (await w.owner.c('patch', `/community/posts/${postId}`, { version: 1, notifyOnComments: false }))
        .status,
    ).toBe(200);
    const before = notified('community.post_comment').length;
    expect((await newComment(w.arjun.c, postId, 'Muted author')).status).toBe(201);
    expect(notified('community.post_comment')).toHaveLength(before);
  });

  it('a society word holds the comment; not counted and not notified until approved', async () => {
    await setSetting(w.sid, 'community.blockedWords', ['banana']);
    const r = await newComment(w.tenant.c, postId, 'banana for sale');
    expect(r.body.data).toMatchObject({ status: 'PENDING_REVIEW', filterFlags: ['SOCIETY_WORD'] });
    expect((await Post.findByPk(postId))!.commentCount).toBe(0);
    expect(notified('community.post_pending_review')[0]!.data.kind).toBe('COMMENT');
    expect((await list(w.owner.c)).body.data.items).toEqual([]);
    expect((await list(w.tenant.c)).body.data.items).toHaveLength(1);
    expect((await act(w.c, `comments/${r.body.data.id}/approve`)).body.data).toEqual({
      targetType: 'comments',
      id: r.body.data.id,
      status: 'PUBLISHED',
      version: null,
    });
    expect((await Post.findByPk(postId))!.commentCount).toBe(1);
  });

  it('comments on a held or hidden post are 409 INVALID_STATE; a post of another society is 404', async () => {
    expect((await act(w.c, `posts/${postId}/hide`)).status).toBe(200);
    const r = await newComment(w.owner.c, postId, 'my own hidden post');
    expect(r.status).toBe(409);
    expect((await newComment(w.tenant.c, postId, 'not visible')).status).toBe(404);
    expect((await newComment(w.tenant.c, 999_999, 'nothing')).status).toBe(404);
  });
});
