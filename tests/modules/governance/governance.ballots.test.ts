import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { closeDb, Poll, PollVote, sequelize, Society, User } from '../../../src/models';
import { flushAcl } from '../../../src/modules/access-control/access-control.cache';
import { lifecycleColumns } from '../../helpers/access';
import { setNow } from '../../../src/lib/clock';
import { castPollVote, myPoll } from '../../../src/modules/governance/governance.polls.service';
import { closeDuePolls } from '../../../src/modules/governance/governance.polls.jobs';
import {
  govWorld,
  makePoll,
  makePollRollRow,
  resetGovernance,
  type GovWorld,
} from '../../helpers/governance';
import { residentUser } from '../../helpers/residents';
import {
  auditsOf,
  counters,
  httpPoll,
  ownerCtx,
  pollRow,
  rollOf,
  setGov,
  triggersInstalled,
} from '../../helpers/governance.polls';

afterAll(closeDb);

let w: GovWorld;
beforeEach(async () => {
  await resetGovernance();
  w = await govWorld('PREMIUM');
}, 180_000);

const code = (r: { status: number; body: { code?: string } }) => [r.status, r.body.code];
const vote = (i: number, id: number, body: Record<string, unknown>) =>
  w.owners[i]!.c('post', `/me/polls/${id}/votes`, body);

describe('22.3 ballots (BR-22-73..79)', () => {
  it('T22-26 cast once: response never echoes the choice; second vote and the co-owner of the flat get 409 POLL_ALREADY_VOTED', async () => {
    const p = await httpPoll(w);
    const r = await vote(0, p.id, { optionIds: [p.options[0].id] });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body.data).toEqual({ cast: true, castAt: '2026-12-07T04:30:00.000Z' });
    expect(r.headers['cache-control']).toBe('no-store');
    expect(await counters(p.id)).toEqual([1, 0, 0]);
    expect((await pollRow(p.id)).ballotsCast).toBe(1);
    expect(code(await vote(0, p.id, { optionIds: [p.options[1].id] }))).toEqual([409, 'POLL_ALREADY_VOTED']);
    const co = await residentUser(w.society, w.owners[0]!.unitId, { relation: 'CO_OWNER', name: 'Co Owner' });
    expect(code(await co.c('post', `/me/polls/${p.id}/votes`, { optionIds: [p.options[1].id] }))).toEqual([
      409,
      'POLL_ALREADY_VOTED',
    ]);
    expect(await counters(p.id)).toEqual([1, 0, 0]);
    const [audit] = await auditsOf('governance.poll.vote_cast');
    expect(audit!.entityType).toBe('poll_vote');
    expect(audit!.before).toEqual({ state: 'ELIGIBLE' });
    expect(audit!.after).toEqual({ state: 'VOTED', channel: 'SELF' });
    // choice validation (400): two options on SINGLE, unknown option, abstain with another (MULTIPLE)
    expect(code(await vote(1, p.id, { optionIds: [p.options[0].id, p.options[1].id] }))).toEqual([
      400,
      'VALIDATION_FAILED',
    ]);
    expect(code(await vote(1, p.id, { optionIds: [999_999] }))).toEqual([400, 'VALIDATION_FAILED']);
    const m = await httpPoll(w, {
      choiceType: 'MULTIPLE',
      passRule: 'NONE',
      options: [{ label: 'Gym' }, { label: 'Pool' }, { label: 'None', isAbstain: true }],
    });
    expect(code(await vote(1, m.id, { optionIds: [m.options[0].id, m.options[2].id] }))).toEqual([
      400,
      'VALIDATION_FAILED',
    ]);
    expect((await vote(1, m.id, { optionIds: [m.options[0].id, m.options[1].id] })).status).toBe(200);
    expect(await counters(m.id)).toEqual([1, 1, 0]);
  });

  it('BR-22-50 / BR-22-80: a named poll stores the choice; vote change only where allowed', async () => {
    const p = await httpPoll(w, { allowVoteChange: true });
    const fixed = await httpPoll(w);
    await vote(0, p.id, { optionIds: [p.options[0].id] });
    setNow('2026-12-07T04:31:30Z');
    const changed = await vote(0, p.id, { optionIds: [p.options[1].id] });
    expect(changed.body.data).toEqual({ cast: true, castAt: '2026-12-07T04:31:00.000Z' });
    expect(await counters(p.id)).toEqual([0, 1, 0]);
    expect((await pollRow(p.id)).ballotsCast).toBe(1);
    const mine = await w.owners[0]!.c('get', `/me/polls/${p.id}`);
    expect(mine.body.data).toMatchObject({
      hasVoted: true,
      canVote: false,
      myChoiceOptionIds: [p.options[1].id],
      results: null,
    });
    expect((await auditsOf('governance.poll.vote_changed')).length).toBe(1);
    await vote(0, fixed.id, { optionIds: [fixed.options[0].id] });
    expect(code(await vote(0, fixed.id, { optionIds: [fixed.options[1].id], change: true }))).toEqual([
      409,
      'POLL_VOTE_CHANGE_NOT_ALLOWED',
    ]);
  });

  it('T22-29 secret ballot: anonymous rows hold no choice; castAt and updatedAt are rounded to 15 minutes', async () => {
    setNow('2026-12-07T04:37:12Z');
    const p = await httpPoll(w, { isAnonymous: true, opensAt: '2026-12-07T04:37:00.000Z' });
    for (const i of [0, 1, 2])
      expect((await vote(i, p.id, { optionIds: [p.options[i === 2 ? 1 : 0].id] })).status).toBe(200);
    const rows = await rollOf(p.id);
    const voted = rows.filter(r => r.state === 'VOTED');
    expect(voted.length).toBe(3);
    for (const r of voted) {
      expect(r.choiceOptionIds).toBeNull();
      expect(new Date(r.castAt!).toISOString()).toBe('2026-12-07T04:30:00.000Z');
      expect(new Date(r.updatedAt).toISOString()).toBe('2026-12-07T04:30:00.000Z');
    }
    expect(await counters(p.id)).toEqual([2, 1, 0]);
    // no table holds a voter next to an option id
    const audits = await auditsOf('governance.poll.vote_cast');
    expect(JSON.stringify(audits.map(a => [a.before, a.after]))).not.toMatch(/option|choice/i);
    const mine = await w.owners[0]!.c('get', `/me/polls/${p.id}`);
    expect(mine.body.data.myChoiceOptionIds).toBeNull();
  });

  it('T22-03 / T22-02: not on the roll is 404; a tenant on an owner row is 403 POLL_NOT_ELIGIBLE; outside the window 409 POLL_NOT_OPEN', async () => {
    const p = await httpPoll(w, { buildingIds: [w.buildings.B] });
    expect(code(await vote(0, p.id, { optionIds: [p.options[0].id] }))).toEqual([404, 'POLL_NOT_FOUND']);
    expect(code(await w.owners[0]!.c('get', `/me/polls/${p.id}`))).toEqual([404, 'POLL_NOT_FOUND']);
    const tenant = await residentUser(w.society, w.owners[2]!.unitId, {
      relation: 'TENANT',
      name: 'Tenant B',
    });
    expect(code(await tenant.c('post', `/me/polls/${p.id}/votes`, { optionIds: [p.options[0].id] }))).toEqual(
      [403, 'POLL_NOT_ELIGIBLE'],
    );
    setNow('2026-12-09T04:30:00Z');
    await expect(
      castPollVote(ownerCtx(w, w.owners[2]!.userId), p.id, { optionIds: [p.options[0].id] }),
    ).rejects.toMatchObject({
      code: 'POLL_NOT_OPEN',
    });
  });

  it('T22-34 FORMAL poll: re-authentication at cast (401 REAUTH_REQUIRED), no choice stored, needsReauth on the screen', async () => {
    const p = await httpPoll(w, { pollKind: 'FORMAL' });
    const uid = w.owners[0]!.userId;
    await expect(
      castPollVote(ownerCtx(w, uid, { authAgoMinutes: 30 }), p.id, { optionIds: [p.options[0].id] }),
    ).rejects.toMatchObject({
      code: 'REAUTH_REQUIRED',
    });
    expect((await myPoll(ownerCtx(w, uid, { authAgoMinutes: 30 }), p.id)).needsReauth).toBe(true);
    expect((await myPoll(ownerCtx(w, uid, { authAgoMinutes: 1 }), p.id)).needsReauth).toBe(false);
    const out = await castPollVote(ownerCtx(w, uid, { authAgoMinutes: 1 }), p.id, {
      optionIds: [p.options[0].id],
    });
    expect(out).toEqual({ cast: true, castAt: '2026-12-07T04:30:00.000Z' });
    expect((await rollOf(p.id)).find(r => r.state === 'VOTED')!.choiceOptionIds).toBeNull();
  });

  it('T22-27 concurrency: 30 voters in parallel count 30; 10 parallel calls of one voter count 1', async () => {
    const { poll, options } = await makePoll(w.sid, { status: 'OPEN', voteBasis: 'MEMBER' });
    const users = await Promise.all(
      Array.from({ length: 30 }, (_, i) =>
        User.create({
          name: `Voter ${i}`,
          mobile: `96${String(70_000_000 + i + w.sid * 100)}`,
          status: 'ACTIVE',
        } as never),
      ),
    );
    for (const u of users) await makePollRollRow(poll, { userId: u.id! });
    await Poll.update({ eligibleCount: 30 }, { where: { id: poll.id } });
    const res = await Promise.allSettled(
      users.map(u => castPollVote(ownerCtx(w, u.id!), poll.id, { optionIds: [options[0]!.id] })),
    );
    expect(res.filter(r => r.status === 'fulfilled').length).toBe(30);
    expect(await counters(poll.id)).toEqual([30, 0]);
    const same = await Promise.allSettled(
      Array.from({ length: 10 }, () =>
        castPollVote(ownerCtx(w, users[0]!.id!), poll.id, { optionIds: [options[1]!.id] }),
      ),
    );
    expect(same.filter(r => r.status === 'fulfilled').length).toBe(0);
    expect(await counters(poll.id)).toEqual([30, 0]);
    expect((await pollRow(poll.id)).ballotsCast).toBe(30);
  });

  it('T22-28 votes racing the close job: counters equal ballotsCast and the VOTED rows; later votes 409 POLL_NOT_OPEN', async () => {
    const p = await httpPoll(w, { closesAt: '2026-12-07T05:30:00.000Z' });
    setNow('2026-12-07T05:29:59Z');
    const votes = w.owners.map(o =>
      castPollVote(ownerCtx(w, o.userId), p.id, { optionIds: [p.options[0].id] }),
    );
    setNow('2026-12-07T05:30:00Z');
    const [results] = await Promise.all([Promise.allSettled(votes), closeDuePolls(w.sid)]);
    const row = await pollRow(p.id);
    expect(row.status).toBe('CLOSED');
    const voted = (await rollOf(p.id)).filter(r => r.state === 'VOTED').length;
    expect(row.ballotsCast).toBe(voted);
    expect((row.finalTally as any).options[0].voteCount).toBe(voted);
    for (const r of results)
      if (r.status === 'rejected') expect((r.reason as { code: string }).code).toBe('POLL_NOT_OPEN');
  });

  it('T22-30 tamper guards (only where the DB user may install triggers)', async () => {
    if (!(await triggersInstalled())) return;
    const p = await httpPoll(w, { isAnonymous: true });
    await vote(0, p.id, { optionIds: [p.options[0].id] });
    await expect(
      sequelize.query(
        `UPDATE poll_votes SET state = 'ELIGIBLE', castAt = NULL WHERE pollId = ${p.id} AND state = 'VOTED'`,
      ),
    ).rejects.toThrow();
    await expect(
      sequelize.query(`UPDATE poll_options SET voteCount = voteCount - 1 WHERE id = ${p.options[0].id}`),
    ).rejects.toThrow();
  });

  it('6.3 proxies: off by default; appoint, verify, holder votes for the principal; self, duplicate, limit and withdraw rules', async () => {
    const off = await httpPoll(w);
    expect(
      code(await w.owners[0]!.c('post', `/me/polls/${off.id}/proxy`, { holderUserId: w.owners[1]!.userId })),
    ).toEqual([422, 'PROXY_NOT_ALLOWED']);
    await setGov(w, { proxyMeetings: true, proxyMaxPerHolder: 1 });
    const p = await httpPoll(w);
    expect(p.proxyAllowed).toBe(true);
    const o = (i: number) => w.owners[i]!.c;
    expect(
      code(await o(0)('post', `/me/polls/${p.id}/proxy`, { holderUserId: w.owners[0]!.userId })),
    ).toEqual([422, 'PROXY_SELF']);
    expect(code(await o(0)('post', `/me/polls/${p.id}/proxy`, { holderUserId: w.secretary.userId }))).toEqual(
      [422, 'PROXY_HOLDER_INVALID'],
    );
    const appointed = await o(0)('post', `/me/polls/${p.id}/proxy`, { holderUserId: w.owners[1]!.userId });
    expect(appointed.status, JSON.stringify(appointed.body)).toBe(200);
    expect(appointed.body.data).toMatchObject({
      proxyStatus: 'PENDING_VERIFICATION',
      proxyHolder: { name: 'A-102' },
    });
    expect(
      code(await o(0)('post', `/me/polls/${p.id}/proxy`, { holderUserId: w.owners[2]!.userId })),
    ).toEqual([409, 'PROXY_ALREADY_EXISTS']);
    expect(
      code(await o(2)('post', `/me/polls/${p.id}/proxy`, { holderUserId: w.owners[1]!.userId })),
    ).toEqual([422, 'PROXY_LIMIT_REACHED']);
    const principalId = appointed.body.data.id;
    expect(
      (await w.c('post', `/polls/${p.id}/roll/${principalId}/proxy/verify`, { decision: 'REJECT' })).status,
    ).toBe(400);
    const ok = await w.c('post', `/polls/${p.id}/roll/${principalId}/proxy/verify`, { decision: 'APPROVE' });
    expect(ok.body.data).toMatchObject({ proxyStatus: 'VERIFIED', proxyHolder: { name: 'A-102' } });
    expect(
      code(await w.c('post', `/polls/${p.id}/roll/${principalId}/proxy/verify`, { decision: 'APPROVE' })),
    ).toEqual([409, 'PROXY_NOT_PENDING']);
    const held = await o(1)('get', `/me/polls/${p.id}`);
    expect(held.body.data.heldProxies).toEqual([
      { voteId: principalId, voterKey: `U${w.owners[0]!.unitId}`, label: 'A-101', state: 'ELIGIBLE' },
    ]);
    expect(
      code(
        await o(2)('post', `/me/polls/${p.id}/votes`, {
          optionIds: [p.options[0].id],
          onBehalfOfVoteId: principalId,
        }),
      ),
    ).toEqual([403, 'POLL_NOT_ELIGIBLE']);
    const byProxy = await o(1)('post', `/me/polls/${p.id}/votes`, {
      optionIds: [p.options[1].id],
      onBehalfOfVoteId: principalId,
    });
    expect(byProxy.status, JSON.stringify(byProxy.body)).toBe(200);
    const principal = (await PollVote.findByPk(principalId))!;
    expect(principal).toMatchObject({
      state: 'VOTED',
      castChannel: 'PROXY',
      castByUserId: w.owners[1]!.userId,
    });
    expect(code(await o(0)('post', `/me/polls/${p.id}/votes`, { optionIds: [p.options[0].id] }))).toEqual([
      409,
      'POLL_ALREADY_VOTED',
    ]);
    expect((await o(1)('post', `/me/polls/${p.id}/votes`, { optionIds: [p.options[0].id] })).status).toBe(
      200,
    ); // own flat, separate ballot
    expect(await counters(p.id)).toEqual([1, 1, 0]);
    // withdraw, and a self vote voids a pending proxy
    await o(2)('post', `/me/polls/${p.id}/proxy`, { holderUserId: w.owners[3]!.userId });
    const wd = await o(2)('delete', `/me/polls/${p.id}/proxy`);
    expect(wd.body.data.proxyStatus).toBe('VOID');
    expect(code(await o(2)('delete', `/me/polls/${p.id}/proxy`))).toEqual([409, 'INVALID_STATE']);
    await o(3)('post', `/me/polls/${p.id}/proxy`, { holderUserId: w.owners[2]!.userId });
    await o(3)('post', `/me/polls/${p.id}/votes`, { optionIds: [p.options[0].id] });
    expect((await rollOf(p.id)).find(r => r.voterKey === `U${w.owners[3]!.unitId}`)!.proxyStatus).toBe(
      'VOID',
    );
  });

  it('GET /me/polls: open polls on my roll and scheduled polls of my audience; turnout hidden unless visible; suspended society 423', async () => {
    const open = await httpPoll(w);
    const later = await httpPoll(w, {
      opensAt: '2026-12-08T04:30:00.000Z',
      closesAt: '2026-12-10T04:30:00.000Z',
    });
    const elsewhere = await httpPoll(w, { buildingIds: [w.buildings.B] });
    await vote(0, open.id, { optionIds: [open.options[0].id] });
    const mine = await w.owners[0]!.c('get', '/me/polls');
    expect(mine.status).toBe(200);
    expect(mine.body.data.map((p: any) => [p.id, p.status, p.hasVoted, p.canVote, p.ballotsCast])).toEqual([
      [open.id, 'OPEN', true, false, null],
      [later.id, 'SCHEDULED', false, false, null],
    ]);
    expect(mine.body.data.map((p: any) => p.id)).not.toContain(elsewhere.id);
    const sched = await w.owners[0]!.c('get', `/me/polls/${later.id}`);
    expect(sched.body.data).toMatchObject({ myRow: null, canVote: false, hasVoted: false, results: null });
    await Society.update(lifecycleColumns('SUSPENDED') as never, { where: { id: w.sid } });
    await flushAcl();
    expect(code(await vote(1, open.id, { optionIds: [open.options[0].id] }))).toEqual([
      423,
      'SOCIETY_SUSPENDED',
    ]);
  });
});
