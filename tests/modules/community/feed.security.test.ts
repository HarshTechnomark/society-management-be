import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  AuditLog,
  Group,
  LostFoundItem,
  MarketplaceListing,
  Post,
  PostComment,
  PostReport,
  closeDb,
} from '../../../src/models';
import { logger } from '../../../src/lib/logger';
import { residentSociety, residentUser } from '../../helpers/residents';
import { act, feedWorld, idem, newComment, newPost, report, type FeedWorld } from './feed.fixtures';

afterAll(closeDb);
let w: FeedWorld;
beforeEach(async () => {
  w = await feedWorld();
});

describe('T26-08 cross-society ids are 404 on every part A id route (BR-26-1, 13.1)', () => {
  it('a resident and the chair of Sky Heights get 404 for Green Park posts, comments, items, groups, users and sanctions', async () => {
    const b = await residentSociety({ name: 'Green Park CHS', flats: 1 });
    const bUser = await residentUser(b.society, b.unit(1).id, { name: 'Ravi Kumar' });
    const sid = b.society.id!;
    const post = await Post.create({
      societyId: sid,
      authorUserId: bUser.user.id,
      authorUnitId: b.unit(1).id,
      body: 'Green Park post',
      status: 'PUBLISHED',
      publishedAt: new Date(),
    });
    const held = await Post.create({
      societyId: sid,
      authorUserId: bUser.user.id,
      authorUnitId: b.unit(1).id,
      body: 'Green Park held',
      status: 'PENDING_REVIEW',
    });
    const comment = await PostComment.create({
      societyId: sid,
      postId: post.id!,
      authorUserId: bUser.user.id,
      authorUnitId: b.unit(1).id,
      body: 'Green Park comment',
      status: 'PUBLISHED',
    });
    const listing = await MarketplaceListing.create({
      societyId: sid,
      sellerUserId: bUser.user.id,
      sellerUnitId: b.unit(1).id,
      listingType: 'FREE',
      category: 'BOOKS',
      title: 'Green Park books',
      itemCondition: 'GOOD',
      status: 'ACTIVE',
    });
    const lf = await LostFoundItem.create({
      societyId: sid,
      kind: 'FOUND',
      category: 'KEYS',
      title: 'Green Park keys',
      happenedOn: '2026-10-30',
      locationText: 'Lobby',
      reporterUserId: bUser.user.id,
      reporterUnitId: b.unit(1).id,
      status: 'OPEN',
      expiresAt: new Date('2026-12-30T00:00:00Z'),
    });
    const group = await Group.create({
      societyId: sid,
      name: 'Green Park walkers',
      status: 'PENDING_REVIEW',
      createdBy: bUser.user.id,
    });
    const sanction = await PostReport.create({
      societyId: sid,
      kind: 'SANCTION',
      targetType: 'USER',
      targetId: bUser.user.id,
      targetUserId: bUser.user.id,
      actorUserId: b.user.id,
      reasonCode: 'SPAM',
      sanctionType: 'WARNING',
      status: 'ACTIVE',
      endsAt: new Date('2027-01-01T00:00:00Z'),
    });

    const resident: [string, string, unknown][] = [
      ['get', `/community/posts/${post.id}`, undefined],
      ['patch', `/community/posts/${post.id}`, { version: 1, body: 'x' }],
      ['delete', `/community/posts/${post.id}`, undefined],
      ['get', `/community/posts/${post.id}/comments`, undefined],
      ['post', `/community/posts/${post.id}/comments`, { body: 'hello' }],
      ['delete', `/community/comments/${comment.id}`, undefined],
      ['put', `/community/posts/${post.id}/reaction`, { reaction: 'LIKE' }],
      ['delete', `/community/posts/${post.id}/reaction`, undefined],
      ['put', `/community/comments/${comment.id}/reaction`, { reaction: 'LIKE' }],
      ['delete', `/community/comments/${comment.id}/reaction`, undefined],
      ['put', `/community/blocks/${bUser.user.id}`, {}],
      ['post', '/community/reports', { targetType: 'POST', targetId: post.id, reasonCode: 'SPAM' }],
      ['post', '/community/reports', { targetType: 'COMMENT', targetId: comment.id, reasonCode: 'SPAM' }],
      ['post', '/community/reports', { targetType: 'LISTING', targetId: listing.id, reasonCode: 'SPAM' }],
      ['post', '/community/reports', { targetType: 'LOST_FOUND', targetId: lf.id, reasonCode: 'SPAM' }],
      ['post', '/community/reports', { targetType: 'USER', targetId: bUser.user.id, reasonCode: 'SPAM' }],
    ];
    for (const [m, path, body] of resident) {
      const r = await w.owner.c(m as 'get', path, body, { headers: idem() });
      expect(r.status, `${m} ${path} ${JSON.stringify(body)}`).toBe(404);
      expect(r.body.code).toBe('NOT_FOUND');
    }
    // unblock of a stranger is the documented no-op (200, nothing changes, nothing revealed)
    expect((await w.owner.c('delete', `/community/blocks/${bUser.user.id}`)).body.data).toEqual({
      blocked: false,
    });

    const admin: [string, Record<string, unknown>][] = [
      [`posts/${post.id}/pin`, {}],
      [`posts/${post.id}/unpin`, {}],
      [`posts/${post.id}/lock-comments`, {}],
      [`posts/${post.id}/unlock-comments`, {}],
      [`posts/${post.id}/hide`, {}],
      [`posts/${post.id}/restore`, {}],
      [`posts/${post.id}/remove`, { note: 'Remove this' }],
      [`posts/${held.id}/approve`, {}],
      [`posts/${held.id}/reject`, { note: 'Reject this' }],
      [`comments/${comment.id}/hide`, {}],
      [`listings/${listing.id}/hide`, {}],
      [`lost-found/${lf.id}/hide`, {}],
      [`groups/${group.id}/approve`, {}],
      [`sanctions/${sanction.id}/lift`, { note: 'Lift this' }],
    ];
    for (const [path, body] of admin) {
      const r = await act(w.c, path, body);
      expect(r.status, path).toBe(404);
    }
    expect((await w.c('get', `/community/moderation/users/${bUser.user.id}`)).status).toBe(404);
    const d = await w.c('post', '/community/moderation/reports/dismiss', {
      targetType: 'POST',
      targetId: post.id,
    });
    expect(d.status).toBe(404);
    const ban = await w.c(
      'post',
      '/community/moderation/sanctions',
      { userId: bUser.user.id, sanctionType: 'WARNING', reasonCode: 'SPAM', note: 'Not ours' },
      { headers: idem() },
    );
    expect(ban.status).toBe(404);
    // nothing changed in Green Park
    expect((await Post.findByPk(post.id))!.status).toBe('PUBLISHED');
    expect((await PostReport.findByPk(sanction.id))!.status).toBe('ACTIVE');
    expect(await PostReport.count({ where: { societyId: w.sid } })).toBe(0);
  });
});

describe('redaction (16 DoD, 13.2): no post, comment or report text in audit rows or logs', () => {
  it('a full flow writes no user text into audit_logs and no log line carries it', async () => {
    const lines: string[] = [];
    const spies = (['trace', 'debug', 'info', 'warn', 'error', 'fatal'] as const).map(lv =>
      vi.spyOn(logger, lv).mockImplementation(((...args: unknown[]) => {
        lines.push(JSON.stringify(args, (_k, v) => (v instanceof Error ? v.message : v)));
      }) as never),
    );
    const child = vi.spyOn(logger, 'child').mockImplementation((() => logger) as never);
    try {
      const p = (await newPost(w.owner.c, 'Secret ZEBRAMARKER post text')).body.data;
      await w.owner.c('patch', `/community/posts/${p.id}`, { version: 1, body: 'Edited ZEBRAMARKER text' });
      const c = (await newComment(w.tenant.c, p.id, 'Comment QUOKKAMARKER text')).body.data;
      await report(w.arjun.c, { targetType: 'COMMENT', targetId: c.id, details: 'Details OKAPIMARKER text' });
      await act(w.c, `comments/${c.id}/remove`, { note: 'Moderator note kept' });
      await w.tenant.c('delete', `/community/posts/${p.id}/reaction`);
    } finally {
      for (const sp of spies) sp.mockRestore();
      child.mockRestore();
    }
    const audits = await AuditLog.findAll({ where: { societyId: w.sid } });
    const dump = JSON.stringify(audits.map(a => [a.action, a.entityLabel, a.before, a.after, a.reason]));
    expect(audits.map(a => a.action)).toEqual(
      expect.arrayContaining([
        'community.post.created',
        'community.post.updated',
        'community.comment.created',
        'community.report.created',
        'community.comment.removed',
      ]),
    );
    for (const marker of ['ZEBRAMARKER', 'QUOKKAMARKER', 'OKAPIMARKER']) {
      expect(dump, marker).not.toContain(marker);
      expect(lines.join('\n'), marker).not.toContain(marker);
    }
    expect(dump).toContain('bodyLength');
    expect(dump).toContain('Moderator note kept'); // the moderator reason IS stored (13.2)
  });
});
