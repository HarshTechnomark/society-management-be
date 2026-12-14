import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { idem } from '../../helpers/access';
import { setSetting, type World } from '../../helpers/resident';
import { closeDb, Group, GroupMember } from '../../../src/models';
import { resetReactionThrottle } from '../../../src/modules/community/community.reactions.service';
import { communityNotifyCalls } from '../../../src/modules/community/community.notify';
import { boardsWorld, post, resetBoards } from './boards.helpers';

/**
 * Integration (parts A + C): group posting through the real group routes. T26-42 (closed group: join, approve, post; visible only to
 * members and moderators), T26-43 (a non-member writes to a group they can see), a member who left or was removed, an archived group.
 */
type C = World['owner']['c'];
let w: World;
beforeEach(async () => {
  await resetBoards();
  resetReactionThrottle();
  communityNotifyCalls.length = 0;
  w = await boardsWorld();
  await setSetting(w.sid, 'community.groupCreateMode', 'OPEN');
});
afterAll(closeDb);

const group = (o: Record<string, unknown> = {}) => ({
  name: 'Terrace Gardeners',
  description: 'Seeds and tips',
  category: 'HOBBY',
  joinPolicy: 'CLOSED',
  ...o,
});
const write = (c: C, groupId: number, body: string) =>
  c('post', '/community/posts', { body, groupId }, { headers: idem() });
const feed = (c: C, groupId?: number) =>
  c('get', '/community/posts', undefined, {
    query: groupId ? { scope: 'GROUP', groupId: String(groupId) } : {},
  });
const comment = (c: C, postId: number, body: string) =>
  c('post', `/community/posts/${postId}/comments`, { body }, { headers: idem() });
const react = (c: C, postId: number) => c('put', `/community/posts/${postId}/reaction`, { reaction: 'LIKE' });
const membership = (groupId: number, userId: number) =>
  GroupMember.findOne({ where: { groupId, userId } }).then(m => m!);

async function joinAndApprove(g: { id: number }, c: C, userId: number) {
  const j = await c('post', `/community/groups/${g.id}/join`, {}, { headers: idem() });
  expect(j.status, JSON.stringify(j.body)).toBe(200);
  expect(j.body.data.membership.status).toBe('PENDING');
  const m = await membership(g.id, userId);
  const a = await w.owner.c(
    'post',
    `/community/groups/${g.id}/members/${m.id}/approve`,
    { version: m.version },
    { headers: idem() },
  );
  expect(a.status, JSON.stringify(a.body)).toBe(200);
  expect(a.body.data.status).toBe('ACTIVE');
}

describe('group posts (integration of feed and groups)', () => {
  it('T26-42 closed group: PENDING join cannot post; after approval the member posts; the post is seen only by members and moderators', async () => {
    const g = await post(w.owner.c, '/community/groups', group());
    const j = await w.tenant.c('post', `/community/groups/${g.id}/join`, {}, { headers: idem() });
    expect(j.body.data.membership.status).toBe('PENDING');
    const early = await write(w.tenant.c, g.id, 'hello gardeners');
    expect([early.status, early.body.code]).toEqual([403, 'GROUP_NOT_MEMBER']);
    const m = await membership(g.id, w.tenant.user.id);
    await w.owner.c(
      'post',
      `/community/groups/${g.id}/members/${m.id}/approve`,
      { version: m.version },
      { headers: idem() },
    );

    const p = await write(w.tenant.c, g.id, 'hello gardeners');
    expect(p.status, JSON.stringify(p.body)).toBe(201);
    expect(p.body.data).toMatchObject({ groupId: g.id, status: 'PUBLISHED' });
    const id = p.body.data.id;
    // members and moderators
    expect((await feed(w.owner.c, g.id)).body.data.items.map((x: { id: number }) => x.id)).toEqual([id]);
    expect((await w.owner.c('get', `/community/posts/${id}`)).status).toBe(200);
    expect((await feed(w.c, g.id)).body.data.items.map((x: { id: number }) => x.id)).toEqual([id]);
    expect((await w.c('get', `/community/posts/${id}`)).status).toBe(200);
    // a non-member of the closed group: 404 on the group feed and the post; never in the society feed
    expect((await feed(w.family.c, g.id)).status).toBe(404);
    expect((await w.family.c('get', `/community/posts/${id}`)).status).toBe(404);
    expect((await feed(w.family.c)).body.data.items).toEqual([]);
    expect((await feed(w.tenant.c)).body.data.items).toEqual([]);
    // members comment and react
    expect((await comment(w.owner.c, id, 'welcome!')).status).toBe(201);
    expect((await react(w.owner.c, id)).status).toBe(200);
  });

  it('T26-43 an OPEN group is readable by everyone, but a non-member write (post, comment, reaction) is 403 GROUP_NOT_MEMBER', async () => {
    const g = await post(
      w.owner.c,
      '/community/groups',
      group({ joinPolicy: 'OPEN', name: 'Morning Walkers' }),
    );
    const p = await write(w.owner.c, g.id, 'walk at 6 tomorrow');
    expect(p.status, JSON.stringify(p.body)).toBe(201);
    const id = p.body.data.id;
    expect((await feed(w.family.c, g.id)).body.data.items).toHaveLength(1);
    expect((await w.family.c('get', `/community/posts/${id}`)).status).toBe(200);
    for (const r of [
      await write(w.family.c, g.id, 'can I come too'),
      await comment(w.family.c, id, 'count me in'),
      await react(w.family.c, id),
    ])
      expect([r.status, r.body.code]).toEqual([403, 'GROUP_NOT_MEMBER']);
    // joining an OPEN group lets them write at once
    await w.family.c('post', `/community/groups/${g.id}/join`, {}, { headers: idem() });
    expect((await write(w.family.c, g.id, 'can I come too')).status).toBe(201);
  });

  it('a member who LEFT or was REMOVED can no longer write, and loses the closed group content', async () => {
    const g = await post(w.owner.c, '/community/groups', group());
    await joinAndApprove(g, w.tenant.c, w.tenant.user.id);
    await joinAndApprove(g, w.family.c, w.family.user.id);
    const id = (await write(w.owner.c, g.id, 'bulbs arrive Friday')).body.data.id;
    expect((await feed(w.tenant.c, g.id)).body.data.items).toHaveLength(1);

    const left = await w.tenant.c('post', `/community/groups/${g.id}/leave`, {}, { headers: idem() });
    expect(left.status, JSON.stringify(left.body)).toBe(200);
    expect((await membership(g.id, w.tenant.user.id)).status).toBe('LEFT');
    const w1 = await write(w.tenant.c, g.id, 'one more thing');
    expect([w1.status, w1.body.code]).toEqual([403, 'GROUP_NOT_MEMBER']);
    // a closed group's posts are out of scope again: 404 (not 403) on reads, writes on the post too
    expect((await feed(w.tenant.c, g.id)).status).toBe(404);
    expect((await w.tenant.c('get', `/community/posts/${id}`)).status).toBe(404);
    expect((await comment(w.tenant.c, id, 'bye')).status).toBe(404);

    const m = await membership(g.id, w.family.user.id);
    const rm = await w.owner.c(
      'post',
      `/community/groups/${g.id}/members/${m.id}/remove`,
      { version: m.version, reason: 'Spamming the group' },
      { headers: idem() },
    );
    expect(rm.status, JSON.stringify(rm.body)).toBe(200);
    const w2 = await write(w.family.c, g.id, 'why was I removed');
    expect([w2.status, w2.body.code]).toEqual([403, 'GROUP_NOT_MEMBER']);
    expect((await w.family.c('get', `/community/posts/${id}`)).status).toBe(404);
    expect(Number((await Group.findByPk(g.id))!.memberCount)).toBe(1);
  });

  it('BR-26-53 an ARCHIVED group is read only: members still read its posts; new posts, comments and reactions are 409 INVALID_STATE', async () => {
    const g = await post(w.owner.c, '/community/groups', group());
    await joinAndApprove(g, w.tenant.c, w.tenant.user.id);
    const id = (await write(w.tenant.c, g.id, 'last harvest photos soon')).body.data.id;
    const fresh = (await Group.findByPk(g.id))!;
    const arch = await w.owner.c(
      'post',
      `/community/groups/${g.id}/archive`,
      { version: fresh.version },
      { headers: idem() },
    );
    expect(arch.status, JSON.stringify(arch.body)).toBe(200);
    expect(arch.body.data.status).toBe('ARCHIVED');

    expect((await feed(w.tenant.c, g.id)).body.data.items.map((x: { id: number }) => x.id)).toEqual([id]);
    expect((await w.tenant.c('get', `/community/posts/${id}`)).status).toBe(200);
    for (const r of [
      await write(w.tenant.c, g.id, 'anyone still here'),
      await comment(w.owner.c, id, 'archived now'),
      await react(w.owner.c, id),
    ])
      expect([r.status, r.body.code]).toEqual([409, 'INVALID_STATE']);
    // a non-member still cannot see it
    expect((await feed(w.family.c, g.id)).status).toBe(404);
  });
});
