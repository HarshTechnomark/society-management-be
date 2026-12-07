import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { closeDb, Poll } from '../../../src/models';
import { setNow } from '../../../src/lib/clock';
import { notifiedUsers } from '../../helpers/gate';
import { sendClosingReminders } from '../../../src/modules/governance/governance.polls.jobs';
import { govWorld, resetGovernance, type GovWorld } from '../../helpers/governance';
import { counters, httpPoll, pollRow, setGov } from '../../helpers/governance.polls';

afterAll(closeDb);

let w: GovWorld;
beforeEach(async () => {
  await resetGovernance();
  w = await govWorld('PREMIUM');
}, 180_000);

const code = (r: { status: number; body: { code?: string } }) => [r.status, r.body.code];
const vote = (i: number, id: number, optionId: number) =>
  w.owners[i]!.c('post', `/me/polls/${id}/votes`, { optionIds: [optionId] });
const close = async (p: { id: number }) => {
  const v = (await pollRow(p.id)).version;
  const r = await w.c('post', `/polls/${p.id}/close`, { version: v });
  if (r.status !== 200) throw new Error(JSON.stringify(r.body));
  return r.body.data;
};

describe('22.3 results (BR-22-47..49, BR-22-78, BR-22-83)', () => {
  it('BR-22-49 outcomes: abstentions are not votes cast; simple majority and two thirds', async () => {
    const a = await httpPoll(w); // Yes (pass), No, Abstain
    await vote(0, a.id, a.options[0].id);
    await vote(1, a.id, a.options[2].id);
    await vote(2, a.id, a.options[2].id);
    await vote(3, a.id, a.options[1].id);
    expect((await close(a)).outcome).toBe('FAILED'); // 1 for, 1 against: not more than half of 2
    const b = await httpPoll(w, { passRule: 'TWO_THIRDS' });
    await vote(0, b.id, b.options[0].id);
    await vote(1, b.id, b.options[0].id);
    await vote(2, b.id, b.options[1].id);
    expect((await close(b)).outcome).toBe('PASSED'); // 2 × 3 ≥ 2 × 3
    const c = await httpPoll(w, { passRule: 'NONE', options: [{ label: 'Red' }, { label: 'Blue' }] });
    expect((await close(c)).outcome).toBe('NO_RULE');
    const res = await w.owners[0]!.c('get', `/me/polls/${b.id}`);
    expect(res.body.data.results).toMatchObject({
      status: 'CLOSED',
      outcome: 'PASSED',
      ballotsCast: 3,
      eligibleCount: 4,
    });
    expect(
      res.body.data.results.options.map((o: any) => [o.label, o.voteCount, o.percent, o.isPassOption]),
    ).toEqual([
      ['Yes', 2, '66.67', true],
      ['No', 1, '33.33', false],
      ['Abstain', 0, '0.00', false],
    ]);
  });

  it('BR-22-48 participation quorum: CLOSED_INVALID, outcome null, tallies for admins only', async () => {
    const p = await httpPoll(w, { minParticipationBp: 5000 });
    await vote(0, p.id, p.options[0].id);
    const closed = await close(p);
    expect(closed).toMatchObject({ status: 'CLOSED_INVALID', outcome: null });
    expect((await pollRow(p.id)).resultHash).toMatch(/^[0-9a-f]{64}$/);
    expect((await w.c('get', `/polls/${p.id}/results`)).body.data).toMatchObject({
      status: 'CLOSED_INVALID',
      ballotsCast: 1,
    });
    const mine = await w.owners[0]!.c('get', `/me/polls/${p.id}`);
    expect(mine.body.data).toMatchObject({ results: null, poll: { status: 'CLOSED_INVALID' } });
  });

  it('BR-22-78 anonymous poll with 3 ballots: fewBallots; LIVE anonymous tallies hidden below the minimum', async () => {
    const p = await httpPoll(w, { isAnonymous: true, resultVisibility: 'LIVE' });
    for (const i of [0, 1, 2]) await vote(i, p.id, p.options[0].id);
    expect(code(await w.c('get', `/polls/${p.id}/results`))).toEqual([403, 'POLL_RESULTS_HIDDEN']); // 3 < anonymousMinBallots 5
    expect((await w.owners[0]!.c('get', `/me/polls/${p.id}`)).body.data.results).toBeNull();
    await setGov(w, { anonymousMinBallots: 2 });
    expect((await w.owners[0]!.c('get', `/me/polls/${p.id}`)).body.data.results.ballotsCast).toBe(3);
    await setGov(w, { anonymousMinBallots: 5 });
    const closed = await close(p);
    expect(closed.status).toBe('CLOSED');
    const res = await w.c('get', `/polls/${p.id}/results`);
    expect(res.body.data).toMatchObject({ fewBallots: true, ballotsCast: 3 });
  });

  it('BR-22-47 ADMIN_ONLY: admins see after close, residents after the results are published (once)', async () => {
    const p = await httpPoll(w, { resultVisibility: 'ADMIN_ONLY' });
    await vote(0, p.id, p.options[0].id);
    expect(code(await w.c('post', `/polls/${p.id}/results/publish`, {}))).toEqual([409, 'INVALID_STATE']);
    await close(p);
    expect((await w.c('get', `/polls/${p.id}/results`)).status).toBe(200);
    expect((await w.owners[0]!.c('get', `/me/polls/${p.id}`)).body.data.results).toBeNull();
    const pub = await w.c('post', `/polls/${p.id}/results/publish`, {});
    expect(pub.body.data).toMatchObject({ resultVisibility: 'AFTER_CLOSE' });
    expect(pub.body.data.resultsPublishedAt).toBe('2026-12-07T04:30:00.000Z');
    const mine = await w.owners[0]!.c('get', `/me/polls/${p.id}`);
    expect(mine.body.data.results).toMatchObject({
      outcome: 'PASSED',
      resultsPublishedAt: '2026-12-07T04:30:00.000Z',
    });
    expect(code(await w.c('post', `/polls/${p.id}/results/publish`, {}))).toEqual([409, 'INVALID_STATE']);
  });

  it('BR-22-83 the seal: later counter drift does not change the published tally', async () => {
    const p = await httpPoll(w);
    await vote(0, p.id, p.options[1].id);
    await close(p);
    const before = (await w.c('get', `/polls/${p.id}/results`)).body.data;
    expect(await counters(p.id)).toEqual([0, 1, 0]);
    expect(before.options.map((o: any) => o.voteCount)).toEqual([0, 1, 0]);
    expect(before.resultHash).toBe((await pollRow(p.id)).resultHash);
  });

  it('BR-22-54 closing reminder: once, 24 hours before close, only to roll rows that have not voted', async () => {
    const p = await httpPoll(w, { closesAt: '2026-12-08T10:00:00.000Z' });
    await vote(0, p.id, p.options[0].id);
    setNow('2026-12-07T09:00:00Z');
    expect(await sendClosingReminders(w.sid)).toEqual([]); // 25 hours left
    setNow('2026-12-07T10:30:00Z');
    expect(await sendClosingReminders(w.sid)).toEqual([p.id]);
    const expected = w.owners
      .slice(1)
      .map(o => o.userId)
      .sort((a, b) => a - b);
    await vi.waitFor(async () =>
      expect((await notifiedUsers('governance.poll_closing_soon')).sort((a, b) => a - b)).toEqual(expected),
    );
    expect(await sendClosingReminders(w.sid)).toEqual([]);
    expect((await Poll.findByPk(p.id))!.closingReminderSentAt).not.toBeNull();
  });
});
