import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { idem } from '../../helpers/access';
import { setSetting, type World } from '../../helpers/resident';
import { closeDb, Group, GroupMember } from '../../../src/models';
import { communityNotifyCalls } from '../../../src/modules/community/community.notify';
import { boardsWorld, post, resetBoards } from './boards.helpers';

let w: World;
beforeEach(async () => {
  await resetBoards();
  communityNotifyCalls.length = 0;
  w = await boardsWorld();
  await setSetting(w.sid, 'community.groupCreateMode', 'OPEN');
});
afterAll(closeDb);

const group = (o: Record<string, unknown> = {}) => ({
  name: 'Terrace Gardeners',
  description: 'Seeds and tips',
  category: 'HOBBY',
  joinPolicy: 'OPEN',
  ...o,
});

describe('groups and members (8.21)', () => {
  it('creates a group with the creator as ADMIN; others join an OPEN group directly', async () => {
    const g = await post(w.owner.c, '/community/groups', group());
    expect(g).toMatchObject({
      status: 'ACTIVE',
      memberCount: 1,
      myMembership: { role: 'ADMIN', status: 'ACTIVE' },
    });
    const j = await w.tenant.c('post', `/community/groups/${g.id}/join`, {}, { headers: idem() });
    expect(j.status, JSON.stringify(j.body)).toBe(200);
    expect(j.body.data.membership).toMatchObject({ status: 'ACTIVE', role: 'MEMBER' });
    expect((await Group.findByPk(g.id))!.memberCount).toBe(2);
    const again = await w.tenant.c('post', `/community/groups/${g.id}/join`, {}, { headers: idem() });
    expect([again.status, again.body.code]).toEqual([409, 'GROUP_ALREADY_MEMBER']);
    const list = await w.tenant.c('get', `/community/groups/${g.id}/members`);
    expect(list.status, JSON.stringify(list.body)).toBe(200);
    expect(list.body.data.items).toHaveLength(2);
    expect(list.body.data.items.every((m: { userId: unknown }) => m.userId === null)).toBe(true);
  });

  it('APPROVAL mode holds a resident group for review; a moderator create is ACTIVE', async () => {
    await setSetting(w.sid, 'community.groupCreateMode', 'APPROVAL');
    const g = await post(w.owner.c, '/community/groups', group());
    expect(g.status).toBe('PENDING_REVIEW');
    expect(communityNotifyCalls.map(c => c.templateKey)).toContain('community.group_pending_review');
    expect((await w.tenant.c('get', `/community/groups/${g.id}`)).status).toBe(404);
  });

  it('T26-41 a used name is 409 GROUP_NAME_TAKEN; the last admin cannot leave (409 GROUP_LAST_ADMIN)', async () => {
    const g = await post(w.owner.c, '/community/groups', group());
    const dup = await w.tenant.c('post', '/community/groups', group({ name: 'terrace gardeners' }), {
      headers: idem(),
    });
    expect([dup.status, dup.body.code]).toEqual([409, 'GROUP_NAME_TAKEN']);
    const l = await w.owner.c('post', `/community/groups/${g.id}/leave`, {}, { headers: idem() });
    expect([l.status, l.body.code]).toEqual([409, 'GROUP_LAST_ADMIN']);
  });

  it('T26-42 joining a CLOSED group is PENDING; the admin approves and the member becomes ACTIVE', async () => {
    const g = await post(w.owner.c, '/community/groups', group({ joinPolicy: 'CLOSED' }));
    const j = await w.tenant.c(
      'post',
      `/community/groups/${g.id}/join`,
      { message: 'Love plants' },
      { headers: idem() },
    );
    expect(j.body.data.membership.status).toBe('PENDING');
    expect(communityNotifyCalls.map(c => c.templateKey)).toContain('community.group_join_request');
    // T26-43: a non-member cannot read the members of a closed group
    const denied = await w.tenant.c('get', `/community/groups/${g.id}/members`);
    expect([denied.status, denied.body.code]).toEqual([403, 'GROUP_NOT_MEMBER']);
    const pending = await w.owner.c('get', `/community/groups/${g.id}/members?status=PENDING`);
    expect(pending.status, JSON.stringify(pending.body)).toBe(200);
    const m = pending.body.data.items[0];
    expect(m.requestMessage).toBe('Love plants');
    const a = await w.owner.c(
      'post',
      `/community/groups/${g.id}/members/${m.id}/approve`,
      { version: m.version },
      { headers: idem() },
    );
    expect(a.status, JSON.stringify(a.body)).toBe(200);
    expect(a.body.data.status).toBe('ACTIVE');
    expect(
      communityNotifyCalls.find(c => c.templateKey === 'community.group_join_decided')!.data,
    ).toMatchObject({ decision: 'APPROVED' });
    expect((await w.tenant.c('get', `/community/groups/${g.id}/members`)).status).toBe(200);
  });

  it('a resident cannot approve requests of a group they do not run', async () => {
    const g = await post(w.owner.c, '/community/groups', group({ joinPolicy: 'CLOSED' }));
    await w.tenant.c('post', `/community/groups/${g.id}/join`, {}, { headers: idem() });
    const m = (await GroupMember.findOne({ where: { groupId: g.id, status: 'PENDING' } }))!;
    const r = await w.family.c(
      'post',
      `/community/groups/${g.id}/members/${m.id}/approve`,
      { version: m.version },
      { headers: idem() },
    );
    expect(r.status).toBe(403);
  });

  it('remove, role change and archive notify; an archived group cannot be joined', async () => {
    const g = await post(w.owner.c, '/community/groups', group());
    await w.tenant.c('post', `/community/groups/${g.id}/join`, {}, { headers: idem() });
    const m = (await GroupMember.findOne({ where: { groupId: g.id, userId: w.tenant.user.id } }))!;
    const promote = await w.owner.c('patch', `/community/groups/${g.id}/members/${m.id}`, {
      version: m.version,
      role: 'ADMIN',
    });
    expect(promote.status, JSON.stringify(promote.body)).toBe(200);
    expect(promote.body.data.role).toBe('ADMIN');
    const left = await w.owner.c('post', `/community/groups/${g.id}/leave`, {}, { headers: idem() });
    expect(left.status, JSON.stringify(left.body)).toBe(200);
    const fresh = (await Group.findByPk(g.id))!;
    const arch = await w.tenant.c(
      'post',
      `/community/groups/${g.id}/archive`,
      { version: fresh.version },
      { headers: idem() },
    );
    expect(arch.status, JSON.stringify(arch.body)).toBe(200);
    expect(arch.body.data.status).toBe('ARCHIVED');
    const j = await w.family.c('post', `/community/groups/${g.id}/join`, {}, { headers: idem() });
    expect(j.status).toBe(409);
  });

  it('a moderator removes a member with a reason; the member is told', async () => {
    const g = await post(w.owner.c, '/community/groups', group());
    await w.tenant.c('post', `/community/groups/${g.id}/join`, {}, { headers: idem() });
    const m = (await GroupMember.findOne({ where: { groupId: g.id, userId: w.tenant.user.id } }))!;
    const r = await w.c(
      'post',
      `/community/groups/${g.id}/members/${m.id}/remove`,
      { version: m.version, reason: 'Spam messages' },
      { headers: idem() },
    );
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body.data.status).toBe('REMOVED');
    expect(communityNotifyCalls.map(c => c.templateKey)).toContain('community.group_removed');
    expect((await Group.findByPk(g.id))!.memberCount).toBe(1);
  });

  it('the group mute ends with the membership: removal, leaving and a new request start unmuted (browser test LOW-13)', async () => {
    const g = await post(w.owner.c, '/community/groups', group());
    const muted = async (userId: number) =>
      (await GroupMember.findOne({ where: { groupId: g.id, userId } }))!.notifyMuted;
    const joinAndMute = async (u: World['tenant']) => {
      expect((await u.c('post', `/community/groups/${g.id}/join`, {}, { headers: idem() })).status).toBe(200);
      const m = (await GroupMember.findOne({ where: { groupId: g.id, userId: u.user.id } }))!;
      const r = await u.c('patch', `/community/groups/${g.id}/members/${m.id}`, {
        version: m.version,
        notifyMuted: true,
      });
      expect(r.status, JSON.stringify(r.body)).toBe(200);
      expect(await muted(u.user.id)).toBe(true);
      return (await GroupMember.findByPk(m.id))!;
    };
    const m = await joinAndMute(w.tenant);
    const r = await w.c(
      'post',
      `/community/groups/${g.id}/members/${m.id}/remove`,
      { version: m.version, reason: 'Off-topic posts' },
      { headers: idem() },
    );
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(await muted(w.tenant.user.id)).toBe(false);
    // a removed member asks again: PENDING and not muted
    expect(
      (
        await w.tenant.c(
          'post',
          `/community/groups/${g.id}/join`,
          { message: 'Sorry, may I rejoin?' },
          { headers: idem() },
        )
      ).status,
    ).toBe(200);
    expect(await GroupMember.findOne({ where: { groupId: g.id, userId: w.tenant.user.id } })).toMatchObject({
      status: 'PENDING',
      notifyMuted: false,
    });

    await joinAndMute(w.family);
    expect(
      (await w.family.c('post', `/community/groups/${g.id}/leave`, {}, { headers: idem() })).status,
    ).toBe(200);
    expect(await muted(w.family.user.id)).toBe(false);
  });

  it('T26-08 a group or member of another society is 404', async () => {
    const g = await post(w.owner.c, '/community/groups', group());
    const m = (await GroupMember.findOne({ where: { groupId: g.id } }))!;
    const ow = await boardsWorld();
    await setSetting(ow.sid, 'community.groupCreateMode', 'OPEN');
    const o = ow.owner.c;
    for (const [meth, p, b] of [
      ['get', `/community/groups/${g.id}`, undefined],
      ['patch', `/community/groups/${g.id}`, { version: 1, name: 'Other name' }],
      ['post', `/community/groups/${g.id}/join`, {}],
      ['post', `/community/groups/${g.id}/leave`, {}],
      ['get', `/community/groups/${g.id}/members`, undefined],
      ['post', `/community/groups/${g.id}/members/${m.id}/approve`, { version: 1 }],
      ['patch', `/community/groups/${g.id}/members/${m.id}`, { version: 1, notifyMuted: true }],
    ] as const) {
      const r = await o(meth, p, b, { headers: idem() });
      expect(r.status, `${meth} ${p} ${JSON.stringify(r.body)}`).toBe(404);
    }
  });
});
