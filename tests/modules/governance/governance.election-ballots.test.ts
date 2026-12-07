import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { setNow } from '../../../src/lib/clock';
import { AuditLog, closeDb, Election, ElectionCandidate, ElectionVote, sequelize } from '../../../src/models';
import { advanceElections } from '../../../src/modules/governance/governance.elections.jobs';
import { residentUser } from '../../helpers/residents';
import {
  govWorld,
  makeCandidate,
  makeElection,
  makeElectionRollRow,
  resetGovernance,
  type GovWorld,
} from '../../helpers/governance';

afterAll(closeDb);

const code = (r: { body: unknown }) => JSON.stringify(r.body);

describe('module 22 election ballots and resident views (part 22.4, BR-22-64, BR-22-72..79)', () => {
  let w: GovWorld;
  let e: Election;
  let rows: ElectionVote[];
  let cands: ElectionCandidate[];
  beforeEach(async () => {
    await resetGovernance();
    w = await govWorld();
    // polling opened 8 hours ago and closes in 40 hours; 3 seats, 4 accepted candidates (contested)
    e = await makeElection(w.sid, w.auditor.userId, {
      status: 'POLLING',
      startHours: -200,
      extra: { rollFrozenAt: new Date(), eligibleCount: 4, proxyAllowed: true },
    });
    rows = [];
    for (const o of w.owners) rows.push(await makeElectionRollRow(e, o.unitId));
    cands = [];
    for (const [i, o] of w.owners.entries())
      cands.push(
        await makeCandidate(e, {
          userId: o.userId,
          unitId: o.unitId,
          name: `Cand ${String.fromCharCode(68 - i)}`,
          proposerVoteId: rows[(i + 1) % 4]!.id,
          seconderVoteId: rows[(i + 2) % 4]!.id,
          status: 'ACCEPTED',
        }),
      );
  });
  const vote = (i: number, ids: number[], extra: Record<string, unknown> = {}) =>
    w.owners[i]!.c('post', `/me/elections/${e.id}/votes`, {
      choices: [{ seatCategoryKey: 'GENERAL', candidateIds: ids }],
      ...extra,
    });

  it('T22-44 valid, blank, duplicate, too many, unknown category; second ballot 409; secrecy of the stored rows', async () => {
    setNow('2026-12-07T04:32:12Z');
    const r = await vote(0, [cands[0]!.id, cands[1]!.id]);
    expect(r.status, code(r)).toBe(200);
    expect(r.body.data).toEqual({ cast: true, castAt: '2026-12-07T04:30:00.000Z' }); // 15-minute bucket
    expect(code(r)).not.toContain(String(cands[0]!.id) + ',');
    const again = await vote(0, [cands[2]!.id]);
    expect([again.status, code(again)]).toEqual([409, expect.stringContaining('ELECTION_ALREADY_VOTED')]);
    const blank = await w.owners[1]!.c('post', `/me/elections/${e.id}/votes`, { choices: [] });
    expect(blank.status, code(blank)).toBe(200);
    for (const bad of [
      [cands[0]!.id, cands[0]!.id],
      [cands[0]!.id, cands[1]!.id, cands[2]!.id, cands[3]!.id],
      [999999],
    ]) {
      const b = await vote(2, bad);
      expect([b.status, code(b)]).toEqual([422, expect.stringContaining('ELECTION_BALLOT_INVALID')]);
    }
    const cat = await w.owners[2]!.c('post', `/me/elections/${e.id}/votes`, {
      choices: [{ seatCategoryKey: 'WOMEN', candidateIds: [] }],
    });
    expect([cat.status, code(cat)]).toEqual([422, expect.stringContaining('ELECTION_BALLOT_INVALID')]);

    await e.reload();
    expect([e.ballotsCast, e.blankBallots]).toEqual([2, 1]);
    const counts = (
      await ElectionCandidate.findAll({ where: { electionId: e.id }, order: [['id', 'ASC']] })
    ).map(c => c.voteCount);
    expect(counts).toEqual([1, 1, 0, 0]);
    await rows[0]!.reload();
    expect(rows[0]).toMatchObject({ state: 'VOTED', castChannel: 'SELF', castByUserId: w.owners[0]!.userId });
    // the stored cast time is the UTC 15-minute bucket, and updatedAt holds no exact time either
    expect(new Date(rows[0]!.castAt!).toISOString()).toBe('2026-12-07T04:30:00.000Z');
    expect(new Date(rows[0]!.updatedAt).toISOString()).toBe('2026-12-07T04:30:00.000Z');
    // BR-22-74: the roll table has no column that could hold a choice; the audit row holds the state change only
    const [cols] = await sequelize.query(
      "SELECT COLUMN_NAME AS c FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'election_votes'",
    );
    expect((cols as { c: string }[]).map(x => x.c).filter(c => /choice|option|candidate/i.test(c))).toEqual(
      [],
    );
    // BR-22-81: formalVoteReauth (default on) asks for a recent sign-in
    setNow('2026-12-07T04:40:00Z');
    const stale = await vote(3, []);
    expect([stale.status, code(stale)]).toEqual([401, expect.stringContaining('REAUTH_REQUIRED')]);
    const audit = await AuditLog.findAll({ where: { action: 'governance.election.ballot_cast' } });
    expect(audit).toHaveLength(2);
    expect(JSON.stringify(audit.map(a => [a.get('before'), a.get('after')]))).toBe(
      JSON.stringify([
        [{ state: 'ELIGIBLE' }, { state: 'VOTED', channel: 'SELF' }],
        [{ state: 'ELIGIBLE' }, { state: 'VOTED', channel: 'SELF' }],
      ]),
    );
  });

  it('not on the roll 403; ineligible 403; outside polling 409 ELECTION_NOT_POLLING; candidate counters hidden to residents', async () => {
    const tenant = await residentUser(w.society, w.emptyUnitId, { name: 'Not On Roll' });
    const off = await tenant.c('post', `/me/elections/${e.id}/votes`, { choices: [] });
    expect([off.status, code(off)]).toEqual([403, expect.stringContaining('ELECTION_NOT_ELIGIBLE')]);
    expect((await tenant.c('get', `/me/elections/${e.id}`)).status).toBe(404);
    await rows[3]!.update({ state: 'INELIGIBLE', ineligibleReason: 'DUES' });
    const inel = await vote(3, []);
    expect([inel.status, code(inel)]).toEqual([403, expect.stringContaining('ELECTION_NOT_ELIGIBLE')]);
    const view = await w.owners[3]!.c('get', `/me/elections/${e.id}`);
    expect(view.body.data.myRow).toMatchObject({ state: 'INELIGIBLE', myIneligibleReason: 'DUES' });
    expect(view.body.data.canVote).toBe(false);

    const me = await w.owners[0]!.c('get', `/me/elections/${e.id}`);
    expect(me.status, code(me)).toBe(200);
    expect(me.body.data).toMatchObject({ hasVoted: false, canVote: true, needsReauth: false, results: null });
    expect(me.body.data.election.rollHash).toBeUndefined();
    expect(me.body.data.candidates.map((c: any) => c.candidateName)).toEqual([
      'Cand A',
      'Cand B',
      'Cand C',
      'Cand D',
    ]);
    expect(
      me.body.data.candidates.every((c: any) => c.voteCount === undefined && c.proposer === undefined),
    ).toBe(true);
    const list = await w.owners[0]!.c('get', '/me/elections');
    expect(list.body.data).toEqual([
      expect.objectContaining({
        id: e.id,
        status: 'POLLING',
        hasVoted: false,
        canVote: true,
        nextDeadlineAt: new Date(e.pollingClosesAt).toISOString(),
        nominationsOpenAt: expect.any(String),
        withdrawalDeadlineAt: expect.any(String),
      }),
    ]);

    await e.update({ status: 'SCRUTINY' });
    const early = await vote(0, []);
    expect([early.status, code(early)]).toEqual([409, expect.stringContaining('ELECTION_NOT_POLLING')]);
  });

  it('T22-45 ballots racing each other and the close: counters equal ballotsCast; co-owners of one flat vote once', async () => {
    const co = await residentUser(w.society, w.owners[0]!.unitId, { relation: 'CO_OWNER', name: 'Co Owner' });
    const res = await Promise.all([
      vote(0, [cands[0]!.id]),
      co.c('post', `/me/elections/${e.id}/votes`, {
        choices: [{ seatCategoryKey: 'GENERAL', candidateIds: [cands[1]!.id] }],
      }),
      vote(1, [cands[0]!.id, cands[2]!.id]),
      vote(2, []),
      vote(3, [cands[3]!.id]),
    ]);
    const statuses = res.map(r => r.status);
    expect(statuses.slice(2)).toEqual([200, 200, 200]);
    expect(statuses.slice(0, 2).sort()).toEqual([200, 409]);
    await advanceElections(w.sid);
    await e.reload();
    expect(e.ballotsCast).toBe(4);
    expect(await ElectionVote.count({ where: { electionId: e.id, state: 'VOTED' } })).toBe(4);
    const total = (await ElectionCandidate.findAll({ where: { electionId: e.id } })).reduce(
      (s, c) => s + c.voteCount,
      0,
    );
    expect(total).toBe(4); // A+B (one of them), A, C, D
    expect(e.blankBallots).toBe(1);
  });

  it('BR-22-72 proxy: appoint, verify, the holder votes on behalf; the principal voting first voids the proxy', async () => {
    await e.update({
      status: 'WITHDRAWAL',
      pollingOpensAt: new Date(Date.parse('2026-12-08T10:30:00Z')),
      rollFrozenAt: null,
    });
    const self = await w.owners[0]!.c('post', `/me/elections/${e.id}/proxy`, {
      holderUserId: w.owners[0]!.userId,
    });
    expect([self.status, code(self)]).toEqual([422, expect.stringContaining('PROXY_SELF')]);
    const ap = await w.owners[0]!.c('post', `/me/elections/${e.id}/proxy`, {
      holderUserId: w.owners[1]!.userId,
    });
    expect(ap.status, code(ap)).toBe(200);
    expect(ap.body.data).toMatchObject({ id: rows[0]!.id, proxyStatus: 'PENDING_VERIFICATION' });
    const dup = await w.owners[0]!.c('post', `/me/elections/${e.id}/proxy`, {
      holderUserId: w.owners[2]!.userId,
    });
    expect([dup.status, code(dup)]).toEqual([409, expect.stringContaining('PROXY_ALREADY_EXISTS')]);
    const two = await w.owners[2]!.c('post', `/me/elections/${e.id}/proxy`, {
      holderUserId: w.owners[1]!.userId,
    });
    expect(two.status).toBe(200);
    const three = await w.owners[3]!.c('post', `/me/elections/${e.id}/proxy`, {
      holderUserId: w.owners[1]!.userId,
    });
    expect([three.status, code(three)]).toEqual([422, expect.stringContaining('PROXY_LIMIT_REACHED')]);
    const wd = await w.owners[2]!.c('delete', `/me/elections/${e.id}/proxy`);
    expect(wd.body.data.proxyStatus).toBe('VOID');
    expect(
      (
        await w.auditor.c('post', `/elections/${e.id}/officer/proxy/${rows[0]!.id}/verify`, {
          decision: 'APPROVE',
        })
      ).status,
    ).toBe(200);

    await e.update({ status: 'POLLING', pollingOpensAt: new Date(Date.parse('2026-12-07T00:00:00Z')) });
    const stranger = await vote(3, [], { onBehalfOfVoteId: rows[0]!.id });
    expect([stranger.status, code(stranger)]).toEqual([
      403,
      expect.stringContaining('ELECTION_NOT_ELIGIBLE'),
    ]);
    const proxy = await vote(1, [cands[2]!.id], { onBehalfOfVoteId: rows[0]!.id });
    expect(proxy.status, code(proxy)).toBe(200);
    await rows[0]!.reload();
    expect(rows[0]).toMatchObject({
      state: 'VOTED',
      castChannel: 'PROXY',
      castByUserId: w.owners[1]!.userId,
      onBehalfOfVoterId: rows[1]!.id,
    });
    const principal = await vote(0, []);
    expect([principal.status, code(principal)]).toEqual([
      409,
      expect.stringContaining('ELECTION_ALREADY_VOTED'),
    ]);
    const own = await vote(1, []); // the holder still has their own ballot
    expect(own.status).toBe(200);

    // the principal votes first: the proxy becomes VOID
    await rows[2]!.update({ proxyStatus: 'VERIFIED', proxyHolderVoterId: rows[3]!.id });
    expect((await vote(2, [])).status).toBe(200);
    await rows[2]!.reload();
    expect(rows[2]!.proxyStatus).toBe('VOID');
    const late = await vote(3, [], { onBehalfOfVoteId: rows[2]!.id });
    expect(late.status).toBe(403);
  });

  it('declared: residents see the result, every candidate with counts, and the elected list', async () => {
    await vote(0, [cands[0]!.id, cands[1]!.id]);
    await vote(1, [cands[0]!.id, cands[2]!.id]);
    await vote(2, [cands[1]!.id]);
    await e.update({ status: 'COUNTING' });
    await w.auditor.c('post', `/elections/${e.id}/officer/count`, {});
    const dec = await w.auditor.c('post', `/elections/${e.id}/officer/declare`, {});
    expect(dec.status, code(dec)).toBe(200);
    const me = await w.owners[1]!.c('get', `/me/elections/${e.id}`);
    expect(me.body.data.results).toMatchObject({ status: 'RESULTS_DECLARED', ballotsCast: 3 });
    expect(me.body.data.results.elected).toHaveLength(3);
    expect(me.body.data.candidates).toHaveLength(4);
    expect(me.body.data.candidates[0].voteCount).toEqual(expect.any(Number));
    expect(me.body.data.hasVoted).toBe(true);
  });
});
