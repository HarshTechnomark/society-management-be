import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { closeDb, Poll, PollVote, sequelize } from '../../../src/models';
import { setNow } from '../../../src/lib/clock';
import { JOBS } from '../../../src/modules/governance/governance.constants';
import { runGovernanceJob } from '../../../src/modules/governance/governance.jobs';
import { closePoll } from '../../../src/modules/governance/governance.polls.service';
import { closeDuePolls, openDuePolls } from '../../../src/modules/governance/governance.polls.jobs';
import { resultHashOf } from '../../../src/modules/governance/governance.rules';
import { idem } from '../../helpers/access';
import {
  govWorld,
  makeAgendaItem,
  makeMeeting,
  makePoll,
  makePollRollRow,
  resetGovernance,
  type GovWorld,
} from '../../helpers/governance';
import { auditsOf, httpPoll, ownerCtx, pollBody, pollRow, rollOf } from '../../helpers/governance.polls';

afterAll(closeDb);

let w: GovWorld;
beforeEach(async () => {
  await resetGovernance();
  w = await govWorld('PREMIUM');
}, 180_000);

const code = (r: { status: number; body: { code?: string } }) => [r.status, r.body.code];

describe('22.3 polls: draft, publish, roll, close, cancel', () => {
  it('creates a draft (Idem), edits it (options replaced, minParticipationBp cleared), schedules it, and the job opens it with a frozen roll', async () => {
    const draft = await httpPoll(w, { opensAt: '2026-12-07T08:30:00.000Z', minParticipationBp: 5000 }, false);
    expect(draft).toMatchObject({
      status: 'DRAFT',
      pollKind: 'INFORMAL',
      voteBasis: 'UNIT',
      minChoices: 1,
      maxChoices: 1,
      version: 1,
    });
    expect(draft.options.map((o: any) => [o.label, o.isAbstain, o.isPassOption])).toEqual([
      ['Yes', false, true],
      ['No', false, false],
      ['Abstain', true, false],
    ]);
    expect(draft).not.toHaveProperty('finalTally');
    const patched = await w.c('patch', `/polls/${draft.id}`, {
      version: 1,
      minParticipationBp: null,
      options: [{ label: 'Approve', isPassOption: true }, { label: 'Reject' }],
    });
    expect(patched.status, JSON.stringify(patched.body)).toBe(200);
    expect(patched.body.data).toMatchObject({ minParticipationBp: null, version: 2 });
    expect(patched.body.data.options.map((o: any) => o.label)).toEqual(['Approve', 'Reject']);
    expect(code(await w.c('patch', `/polls/${draft.id}`, { version: 1, title: 'Stale edit here' }))).toEqual([
      409,
      'STALE_VERSION',
    ]);

    const preview = await w.c('post', `/polls/${draft.id}/roll-preview`, {});
    expect(preview.body.data).toEqual({
      eligible: 4,
      ineligible: { DUES: 0, NO_LOGIN: 0, OWNERSHIP_ENDED: 0 },
    });

    const pub = await w.c('post', `/polls/${draft.id}/publish`, { version: 2 });
    expect(pub.status, JSON.stringify(pub.body)).toBe(200);
    expect(pub.body.data).toMatchObject({
      status: 'SCHEDULED',
      rollFrozenAt: null,
      eligibleCount: 0,
      proxyAllowed: false,
    });
    expect(code(await w.c('patch', `/polls/${draft.id}`, { version: 3, title: 'Too late now' }))).toEqual([
      409,
      'INVALID_STATE',
    ]);
    expect(code(await w.c('delete', `/polls/${draft.id}`, { version: 3 }))).toEqual([409, 'INVALID_STATE']);

    expect(await openDuePolls(w.sid)).toEqual([]); // not yet
    setNow('2026-12-07T08:31:00Z');
    await runGovernanceJob(JOBS.openPolls, { societyId: w.sid });
    setNow('2026-12-07T04:31:00Z'); // back inside the admin session's idle window
    const opened = await w.c('get', `/polls/${draft.id}`);
    expect(opened.body.data).toMatchObject({ status: 'OPEN', eligibleCount: 4, ballotsCast: 0 });
    expect(opened.body.data.rollHash).toMatch(/^[0-9a-f]{64}$/);
    const roll = await w.c('get', `/polls/${draft.id}/roll`, undefined, { query: { limit: '2' } });
    expect(roll.status).toBe(200);
    expect(roll.body.data.turnout).toEqual({ eligible: 4, voted: 0 });
    expect(roll.body.data.pagination).toMatchObject({ total: 4, limit: 2, totalPages: 2 });
    expect(roll.body.data.rows[0]).toMatchObject({
      unitLabel: 'A-101',
      state: 'ELIGIBLE',
      eligibleAs: 'OWNER',
      castChannel: null,
      proxyHolder: null,
    });
    expect(roll.body.data.rows[0]).not.toHaveProperty('choiceOptionIds');
    expect((await auditsOf('governance.poll.opened', draft.id)).length).toBe(1);

    const cancel = await w.c('post', `/polls/${draft.id}/cancel`, {
      reason: 'Quotation withdrawn by the vendor',
    });
    expect(cancel.body.data).toMatchObject({
      status: 'CANCELLED',
      cancelReason: 'Quotation withdrawn by the vendor',
    });
    expect(code(await w.c('get', `/polls/${draft.id}/results`))).toEqual([403, 'POLL_RESULTS_HIDDEN']);
    expect(
      code(await w.c('post', `/polls/${draft.id}/cancel`, { reason: 'Cancelled a second time' })),
    ).toEqual([409, 'INVALID_STATE']);
  });

  it('T22-23 / T22-24: option, window and setting rules answer 422', async () => {
    const bad = async (o: Record<string, unknown>) =>
      code(await w.c('post', '/polls', pollBody(o), { headers: idem() }));
    expect(await bad({ options: [{ label: 'Only' }], passRule: 'NONE' })).toEqual([
      422,
      'POLL_OPTIONS_INVALID',
    ]);
    expect(
      await bad({ options: Array.from({ length: 21 }, (_, i) => ({ label: `O${i}` })), passRule: 'NONE' }),
    ).toEqual([422, 'POLL_OPTIONS_INVALID']);
    expect(await bad({ options: [{ label: 'Yes' }, { label: ' yes ' }], passRule: 'NONE' })).toEqual([
      422,
      'POLL_OPTIONS_INVALID',
    ]);
    expect(
      await bad({
        options: [{ label: 'A', isAbstain: true }, { label: 'B', isAbstain: true }, { label: 'C' }],
        passRule: 'NONE',
      }),
    ).toEqual([422, 'POLL_OPTIONS_INVALID']);
    expect(await bad({ choiceType: 'MULTIPLE', minChoices: 1, maxChoices: 2 })).toEqual([
      422,
      'POLL_OPTIONS_INVALID',
    ]);
    expect(await bad({ options: [{ label: 'Yes' }, { label: 'No' }] })).toEqual([
      422,
      'POLL_OPTIONS_INVALID',
    ]); // pass rule, no pass option
    expect(await bad({ closesAt: '2026-12-07T05:00:00.000Z' })).toEqual([422, 'POLL_WINDOW_INVALID']);
    expect(await bad({ closesAt: '2027-02-07T05:00:00.000Z' })).toEqual([422, 'POLL_WINDOW_INVALID']);
    expect(await bad({ opensAt: '2026-12-06T04:30:00.000Z' })).toEqual([422, 'POLL_WINDOW_INVALID']);
    expect(await bad({ isAnonymous: true, allowVoteChange: true })).toEqual([422, 'POLL_SETTINGS_INVALID']);
    expect(await bad({ pollKind: 'FORMAL', resultVisibility: 'LIVE' })).toEqual([
      422,
      'POLL_SETTINGS_INVALID',
    ]);
    expect(await bad({ audience: 'RESIDENTS' })).toEqual([422, 'POLL_SETTINGS_INVALID']); // tenantsMayVote is false
    expect(await bad({ buildingIds: [999_999] })).toEqual([422, 'POLL_SETTINGS_INVALID']);
    // MULTIPLE without min / max takes 1 to every option; COMMITTEE forces MEMBER
    const multi = await httpPoll(
      w,
      {
        choiceType: 'MULTIPLE',
        passRule: 'NONE',
        options: [{ label: 'Gym' }, { label: 'Pool' }, { label: 'Library' }],
      },
      false,
    );
    expect(multi).toMatchObject({ minChoices: 1, maxChoices: 3 });
    const com = await httpPoll(w, { audience: 'COMMITTEE', voteBasis: 'UNIT' }, false);
    expect(com.voteBasis).toBe('MEMBER');
  });

  it('publish with opensAt ≤ now opens at once (roll frozen); an empty roll is 422 POLL_NO_ELIGIBLE_VOTERS; delete removes a draft', async () => {
    const open = await httpPoll(w);
    expect(open).toMatchObject({ status: 'OPEN', eligibleCount: 4, version: 3 });
    expect((await rollOf(open.id)).map(r => r.voterKey)).toEqual(w.owners.map(o => `U${o.unitId}`));
    const com = await httpPoll(w, { audience: 'COMMITTEE' }, false); // no seated committee term in this world
    expect(code(await w.c('post', `/polls/${com.id}/publish`, { version: 1 }))).toEqual([
      422,
      'POLL_NO_ELIGIBLE_VOTERS',
    ]);
    expect((await pollRow(com.id)).status).toBe('DRAFT');
    expect((await w.c('delete', `/polls/${com.id}`, { version: 1 })).status).toBe(204);
    expect(code(await w.c('get', `/polls/${com.id}`))).toEqual([404, 'POLL_NOT_FOUND']);
    expect((await auditsOf('governance.poll.deleted', com.id)).length).toBe(1);
    const list = await w.c('get', '/polls', undefined, { query: { status: 'OPEN' } });
    expect(list.body.data.map((p: any) => p.id)).toEqual([open.id]);
    expect(list.body.pagination.total).toBe(1);
  });

  it('BR-22-53 / T22-36: a poll on an AGM resolution item; a second live poll is 409 POLL_ALREADY_ATTACHED', async () => {
    const agm = await makeMeeting(w.sid, { meetingType: 'AGM', status: 'PUBLISHED' });
    const item = await makeAgendaItem(agm, { requiresResolution: true });
    const plain = await makeAgendaItem(agm, { requiresResolution: false });
    const p = await httpPoll(w, { meetingId: agm.id, agendaItemId: item.id }, false);
    expect(p).toMatchObject({ meetingId: agm.id, agendaItemId: item.id });
    const again = await w.c('post', '/polls', pollBody({ meetingId: agm.id, agendaItemId: item.id }), {
      headers: idem(),
    });
    expect(code(again)).toEqual([409, 'POLL_ALREADY_ATTACHED']);
    const noRes = await w.c('post', '/polls', pollBody({ meetingId: agm.id, agendaItemId: plain.id }), {
      headers: idem(),
    });
    expect(code(noRes)).toEqual([422, 'POLL_SETTINGS_INVALID']);
    const committee = await makeMeeting(w.sid, { meetingType: 'COMMITTEE', status: 'PUBLISHED' });
    const cItem = await makeAgendaItem(committee, { requiresResolution: true });
    const onCommittee = await w.c(
      'post',
      '/polls',
      pollBody({ meetingId: committee.id, agendaItemId: cItem.id }),
      { headers: idem() },
    );
    expect(code(onCommittee)).toEqual([422, 'POLL_SETTINGS_INVALID']);
  });

  it('BR-22-51: early close seals the poll; a FORMAL poll needs re-authentication, a reason and every row voted', async () => {
    const p = await httpPoll(w);
    await w.owners[0]!.c('post', `/me/polls/${p.id}/votes`, { optionIds: [p.options[0].id] });
    const closed = await w.c('post', `/polls/${p.id}/close`, { version: p.version });
    expect(closed.status, JSON.stringify(closed.body)).toBe(200);
    expect(closed.body.data).toMatchObject({ status: 'CLOSED', outcome: 'PASSED', ballotsCast: 1 });
    const row = await pollRow(p.id);
    expect(row.finalTally).toEqual({
      ballotsCast: 1,
      blankBallots: 0,
      options: p.options.map((o: any, i: number) => ({ id: o.id, voteCount: i === 0 ? 1 : 0 })),
    });
    expect(row.resultHash).toBe(resultHashOf(row.finalTally, row.rollHash));
    expect(code(await w.c('post', `/polls/${p.id}/close`, { version: row.version }))).toEqual([
      409,
      'POLL_NOT_OPEN',
    ]);
    expect(
      code(await w.c('post', `/polls/${p.id}/cancel`, { reason: 'Closed polls cannot be cancelled' })),
    ).toEqual([409, 'INVALID_STATE']);

    const f = await httpPoll(w, { pollKind: 'FORMAL', isAnonymous: true });
    const ctx = (mins: number) => ({
      ...ownerCtx(w, w.adminId, { authAgoMinutes: mins }),
      permissions: new Set<string>(),
    });
    await expect(
      closePoll(ctx(60), f.id, { version: f.version, reason: 'Everyone has voted early' }),
    ).rejects.toMatchObject({
      code: 'REAUTH_REQUIRED',
    });
    await expect(closePoll(ctx(0), f.id, { version: f.version })).rejects.toMatchObject({
      code: 'VALIDATION_FAILED',
    });
    await expect(
      closePoll(ctx(0), f.id, { version: f.version, reason: 'Everyone has voted early' }),
    ).rejects.toMatchObject({
      code: 'INVALID_STATE',
    });
    await PollVote.update(
      { state: 'VOTED', castAt: new Date(), castChannel: 'SELF' },
      { where: { pollId: f.id } },
    );
    await Poll.update({ ballotsCast: 4 }, { where: { id: f.id } });
    const done = await closePoll(ctx(0), f.id, { version: f.version, reason: 'Everyone has voted early' });
    expect(done.status).toBe('CLOSED');
  });

  it('T22-31 results by visibility (admin): AFTER_CLOSE hidden while open, LIVE shown; roll filters by state and text', async () => {
    const hidden = await httpPoll(w);
    expect(code(await w.c('get', `/polls/${hidden.id}/results`))).toEqual([403, 'POLL_RESULTS_HIDDEN']);
    const live = await httpPoll(w, { resultVisibility: 'LIVE' });
    await w.owners[1]!.c('post', `/me/polls/${live.id}/votes`, { optionIds: [live.options[1].id] });
    const res = await w.c('get', `/polls/${live.id}/results`);
    expect(res.status).toBe(200);
    expect(res.headers['cache-control']).toBe('no-store');
    expect(res.body.data).toMatchObject({
      status: 'OPEN',
      ballotsCast: 1,
      eligibleCount: 4,
      outcome: null,
      resultsPublishedAt: null,
    });
    expect(res.body.data.options[1]).toMatchObject({
      voteCount: 1,
      percent: '100.00',
      isAbstain: false,
      isPassOption: false,
    });
    const voted = await w.c('get', `/polls/${live.id}/roll`, undefined, { query: { state: 'VOTED' } });
    expect(voted.body.data.rows.map((r: any) => [r.unitLabel, r.personName, r.castChannel])).toEqual([
      ['A-102', 'Owner Two', 'SELF'],
    ]);
    const byName = await w.c('get', `/polls/${live.id}/roll`, undefined, { query: { q: 'B-10' } });
    expect(byName.body.data.rows.map((r: any) => r.unitLabel)).toEqual(['B-101', 'B-102']);
  });

  it('T22-35 named export: CSV with the choice, audited; anonymous or open polls are 409 INVALID_STATE', async () => {
    const named = await httpPoll(w);
    await w.owners[0]!.c('post', `/me/polls/${named.id}/votes`, { optionIds: [named.options[1].id] });
    expect(code(await w.c('get', `/polls/${named.id}/export`))).toEqual([409, 'INVALID_STATE']);
    await w.c('post', `/polls/${named.id}/close`, { version: named.version });
    const csv = await w.c('get', `/polls/${named.id}/export`);
    expect(csv.status).toBe(200);
    expect(csv.headers['content-type']).toMatch(/text\/csv/);
    expect(csv.headers['content-disposition']).toContain(`poll-${named.id}-named-ballots.csv`);
    expect(csv.text).toContain('A-101,Owner One,Owner One,VOTED');
    expect(csv.text).toContain(',SELF,No');
    expect((await auditsOf('governance.poll.exported', named.id)).length).toBe(1);
    const anon = await httpPoll(w, { isAnonymous: true });
    await w.c('post', `/polls/${anon.id}/close`, { version: anon.version });
    expect(code(await w.c('get', `/polls/${anon.id}/export`))).toEqual([409, 'INVALID_STATE']);
  });

  it('jobs: an empty roll at open cancels the poll; close-polls seals OPEN polls past closesAt, also for a SUSPENDED society', async () => {
    const { poll: empty } = await makePoll(w.sid, {
      status: 'SCHEDULED',
      audience: 'COMMITTEE',
      opensAt: new Date('2026-12-07T04:00:00Z'),
    });
    expect(await openDuePolls(w.sid)).toEqual([empty.id]);
    expect(await pollRow(empty.id)).toMatchObject({
      status: 'CANCELLED',
      cancelReason: 'No eligible voters',
    });

    const { poll } = await makePoll(w.sid, { status: 'OPEN', closesAt: new Date('2026-12-07T05:00:00Z') });
    await makePollRollRow(poll, { unitId: w.owners[0]!.unitId });
    await Poll.update({ eligibleCount: 1, rollHash: 'x'.repeat(64) }, { where: { id: poll.id } });
    expect(await closeDuePolls(w.sid)).toEqual([]);
    setNow('2026-12-07T05:00:00Z');
    await sequelize.query(
      "UPDATE societies SET status = 'SUSPENDED', suspensionCause = 'MANUAL' WHERE id = :id",
      { replacements: { id: w.sid } },
    );
    try {
      await runGovernanceJob(JOBS.closePolls, { societyId: w.sid });
    } finally {
      await sequelize.query("UPDATE societies SET status = 'ACTIVE', suspensionCause = NULL WHERE id = :id", {
        replacements: { id: w.sid },
      });
    }
    expect(await pollRow(poll.id)).toMatchObject({ status: 'CLOSED', outcome: 'NO_RULE', ballotsCast: 0 });
    expect((await auditsOf('governance.poll.closed', poll.id)).length).toBe(1);
  });

  it("T22-01 tenant isolation: another society's poll id is 404 POLL_NOT_FOUND on every /polls/:id and /me/polls/:id route", async () => {
    const other = await govWorld('PREMIUM');
    const { poll } = await makePoll(other.sid, { status: 'OPEN' });
    const row = await makePollRollRow(poll, { unitId: other.owners[0]!.unitId });
    const id = poll.id;
    for (const [m, p, body] of [
      ['get', `/polls/${id}`, undefined],
      ['patch', `/polls/${id}`, { version: 1, title: 'Not yours' }],
      ['delete', `/polls/${id}`, { version: 1 }],
      ['post', `/polls/${id}/roll-preview`, {}],
      ['post', `/polls/${id}/publish`, { version: 1 }],
      ['post', `/polls/${id}/close`, { version: 1 }],
      ['post', `/polls/${id}/cancel`, { reason: 'Not your poll at all' }],
      ['get', `/polls/${id}/roll`, undefined],
      ['get', `/polls/${id}/results`, undefined],
      ['post', `/polls/${id}/results/publish`, {}],
      ['get', `/polls/${id}/export`, undefined],
      ['post', `/polls/${id}/roll/${row.id}/proxy/verify`, { decision: 'APPROVE' }],
    ] as const) {
      const r = await w.c(m, p, body);
      expect([m, p, ...code(r)]).toEqual([m, p, 404, 'POLL_NOT_FOUND']);
    }
    const o = w.owners[0]!.c;
    for (const [m, p, body] of [
      ['get', `/me/polls/${id}`, undefined],
      ['post', `/me/polls/${id}/votes`, { optionIds: [1] }],
      ['post', `/me/polls/${id}/proxy`, { holderUserId: w.owners[1]!.userId }],
      ['delete', `/me/polls/${id}/proxy`, undefined],
    ] as const) {
      const r = await o(m, p, body);
      expect([m, p, ...code(r)]).toEqual([m, p, 404, 'POLL_NOT_FOUND']);
    }
  });
});
