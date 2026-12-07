import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import {
  AuditLog,
  closeDb,
  CommitteeTerm,
  Election,
  ElectionCandidate,
  ElectionVote,
  UnitResident,
} from '../../../src/models';
import { setNow } from '../../../src/lib/clock';
import { drainQueues } from '../../../src/lib/queue';
import { governancePortCalls } from '../../../src/modules/governance/governance.ports';
import { renderElectionReport } from '../../../src/modules/governance/governance.elections.jobs';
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

const H = 3_600_000;
const T0 = Date.parse('2026-12-07T04:30:00Z');
const at = (h: number) => new Date(T0 + h * H).toISOString();
const audits = (action: string) => AuditLog.count({ where: { action } });
const code = (r: { body: unknown }) => JSON.stringify(r.body);

describe('module 22 officer desk (part 22.4, BR-22-61, BR-22-65..70)', () => {
  let w: GovWorld;
  beforeEach(async () => {
    await resetGovernance();
    w = await govWorld();
  });
  const officer = () => w.auditor.c;
  const rollFor = async (e: Election) => {
    const rows: ElectionVote[] = [];
    for (const o of w.owners) rows.push(await makeElectionRollRow(e, o.unitId));
    return rows;
  };
  /** Four ACCEPTED candidates (one per owner) with the given counters. */
  const candidates = async (
    e: Election,
    rows: ElectionVote[],
    votes: number[],
    status: 'ACCEPTED' | 'SUBMITTED' = 'ACCEPTED',
  ) => {
    const out: ElectionCandidate[] = [];
    for (const [i, o] of w.owners.entries())
      out.push(
        await makeCandidate(e, {
          userId: o.userId,
          unitId: o.unitId,
          name: `Cand ${String.fromCharCode(65 + i)}`,
          proposerVoteId: rows[(i + 1) % 4]!.id,
          seconderVoteId: rows[(i + 2) % 4]!.id,
          status,
          extra: { voteCount: votes[i] ?? 0 },
        }),
      );
    return out;
  };

  it('T22-42 officer routes refuse the chairman who is not the officer (403 NOT_RETURNING_OFFICER)', async () => {
    const e = await makeElection(w.sid, w.auditor.userId, { status: 'COUNTING', startHours: -300 });
    const rows = await rollFor(e);
    for (const [path, b] of [
      [`/elections/${e.id}/officer/roll/refresh`, {}],
      [`/elections/${e.id}/officer/roll`, { unitId: w.emptyUnitId, reason: 'Added by the chairman' }],
      [
        `/elections/${e.id}/officer/roll/${rows[0]!.id}`,
        { action: 'REMOVE', reason: 'Removed by the chairman' },
      ],
      [`/elections/${e.id}/officer/scrutinise/1`, { decision: 'ACCEPT' }],
      [`/elections/${e.id}/officer/proxy/${rows[0]!.id}/verify`, { decision: 'APPROVE' }],
      [`/elections/${e.id}/officer/count`, {}],
      [`/elections/${e.id}/officer/tie-break`, { categoryKey: 'GENERAL', witnessName: 'Chairman' }],
      [`/elections/${e.id}/officer/declare`, {}],
    ] as [string, unknown][]) {
      const r = await w.c('post', path, b as never);
      expect([r.status, code(r)], path).toEqual([403, expect.stringContaining('NOT_RETURNING_OFFICER')]);
    }
  });

  it('BR-22-70 roll refresh adds new owners and removes ended ownership; add, remove, restore one entry with a reason', async () => {
    const e = await makeElection(w.sid, w.auditor.userId, { status: 'NOMINATIONS_OPEN', startHours: -1 });
    const rows = await rollFor(e);
    await residentUser(w.society, w.emptyUnitId, { name: 'New Owner' });
    await UnitResident.update(
      { toDate: '2026-12-01', endReason: 'SOLD' },
      { where: { societyId: w.sid, unitId: w.owners[3]!.unitId } },
    );
    const r = await officer()('post', `/elections/${e.id}/officer/roll/refresh`, {});
    expect(r.status, code(r)).toBe(200);
    expect(r.body.data).toMatchObject({ eligible: 4, ineligible: 0, added: 1, removed: 1 });
    expect(r.body.data.rollHash).toMatch(/^[0-9a-f]{64}$/);
    await rows[3]!.reload();
    expect(rows[3]).toMatchObject({ state: 'REMOVED', ineligibleReason: 'OWNERSHIP_ENDED' });
    expect(await audits('governance.election.roll_refreshed')).toBe(1);

    const rm = await officer()('post', `/elections/${e.id}/officer/roll/${rows[0]!.id}`, {
      action: 'REMOVE',
      reason: 'Flat sold, sale deed seen',
    });
    expect(rm.status, code(rm)).toBe(200);
    expect(rm.body.data).toMatchObject({
      state: 'REMOVED',
      ineligibleReason: 'OFFICER_REMOVED',
      rollNote: 'Flat sold, sale deed seen',
      version: 2,
    });
    const again = await officer()('post', `/elections/${e.id}/officer/roll/${rows[0]!.id}`, {
      action: 'REMOVE',
      reason: 'Flat sold, sale deed seen',
    });
    expect(again.status).toBe(409);
    const back = await officer()('post', `/elections/${e.id}/officer/roll/${rows[0]!.id}`, {
      action: 'RESTORE',
      reason: 'Sale cancelled by the parties',
    });
    expect(back.body.data).toMatchObject({ state: 'ELIGIBLE', ineligibleReason: null });
    const short = await officer()('post', `/elections/${e.id}/officer/roll/${rows[0]!.id}`, {
      action: 'RESTORE',
      reason: 'short',
    });
    expect(short.status).toBe(400);

    await UnitResident.update(
      { toDate: null, endReason: null },
      { where: { societyId: w.sid, unitId: w.owners[3]!.unitId } },
    );
    const add = await officer()('post', `/elections/${e.id}/officer/roll`, {
      unitId: w.owners[3]!.unitId,
      reason: 'Ownership confirmed',
    });
    expect(add.status).toBe(409); // still on the roll as REMOVED: restore instead
    await ElectionVote.destroy({ where: { electionId: e.id, unitId: w.emptyUnitId } });
    const add2 = await officer()('post', `/elections/${e.id}/officer/roll`, {
      unitId: w.emptyUnitId,
      reason: 'Allotment letter verified',
    });
    expect(add2.status, code(add2)).toBe(201);
    expect(add2.body.data).toMatchObject({
      voterKey: `U${w.emptyUnitId}`,
      state: 'ELIGIBLE',
      rollNote: 'Allotment letter verified',
      personName: 'New Owner',
    });
    expect(await audits('governance.election.roll_edited')).toBe(3);
    expect((await e.reload()).eligibleCount).toBe(4);
    const other = await officer()('post', `/elections/${e.id}/officer/roll/999999`, {
      action: 'REMOVE',
      reason: 'No such entry here',
    });
    expect([other.status, code(other)]).toEqual([404, expect.stringContaining('ROLL_ENTRY_NOT_FOUND')]);
  });

  it('T22-41 scrutiny: accept needs both consents and a passing recheck; reject needs a reason; only during SCRUTINY', async () => {
    const e = await makeElection(w.sid, w.auditor.userId, { status: 'SCRUTINY', startHours: -50 });
    const rows = await rollFor(e);
    const [a, b] = await candidates(e, rows, [], 'SUBMITTED');
    const pending = await officer()('post', `/elections/${e.id}/officer/scrutinise/${a!.id}`, {
      decision: 'ACCEPT',
    });
    expect([pending.status, code(pending)]).toEqual([
      409,
      expect.stringContaining('NOMINATION_CONSENT_PENDING'),
    ]);
    const noReason = await officer()('post', `/elections/${e.id}/officer/scrutinise/${a!.id}`, {
      decision: 'REJECT',
    });
    expect([noReason.status, code(noReason)]).toEqual([400, expect.stringContaining('VALIDATION_FAILED')]);
    await a!.update({ proposerConsent: 'CONSENTED', seconderConsent: 'CONSENTED' });
    const ok = await officer()('post', `/elections/${e.id}/officer/scrutinise/${a!.id}`, {
      decision: 'ACCEPT',
    });
    expect(ok.status, code(ok)).toBe(200);
    expect(ok.body.data).toMatchObject({ status: 'ACCEPTED', proposer: { consent: 'CONSENTED' } });
    expect(ok.body.data.eligibilityCheck.scrutiny).toMatchObject({ passed: true, reasons: [] });
    expect(ok.body.data.voteCount).toBeUndefined();
    const rej = await officer()('post', `/elections/${e.id}/officer/scrutinise/${b!.id}`, {
      decision: 'REJECT',
      reason: 'The nomination form is not signed',
    });
    expect(rej.body.data).toMatchObject({
      status: 'REJECTED',
      rejectReason: 'The nomination form is not signed',
    });
    expect(await audits('governance.election.nomination_scrutinised')).toBe(2);
    // recheck fails: ownership ended since filing
    const [, , c] = await ElectionCandidate.findAll({ where: { electionId: e.id }, order: [['id', 'ASC']] });
    await c!.update({ proposerConsent: 'CONSENTED', seconderConsent: 'CONSENTED' });
    await UnitResident.update(
      { toDate: '2026-12-01', endReason: 'SOLD' },
      { where: { societyId: w.sid, unitId: c!.unitId } },
    );
    const fail = await officer()('post', `/elections/${e.id}/officer/scrutinise/${c!.id}`, {
      decision: 'ACCEPT',
    });
    expect([fail.status, code(fail)]).toEqual([422, expect.stringContaining('NOMINATION_NOT_ELIGIBLE')]);
    expect(code(fail)).toContain('NOT_OWNER');
    expect(fail.body.errors?.[0]?.reasons).toEqual(expect.arrayContaining(['NOT_OWNER'])); // same shape as at filing
    await e.update({ status: 'WITHDRAWAL' });
    const late = await officer()('post', `/elections/${e.id}/officer/scrutinise/${c!.id}`, {
      decision: 'REJECT',
      reason: 'Too late for this nomination',
    });
    expect(late.status).toBe(409);
  });

  it('BR-22-72 proxy verification by the officer', async () => {
    const e = await makeElection(w.sid, w.auditor.userId, {
      status: 'NOMINATIONS_OPEN',
      startHours: -1,
      extra: { proxyAllowed: true },
    });
    const rows = await rollFor(e);
    await rows[0]!.update({
      proxyStatus: 'PENDING_VERIFICATION',
      proxyHolderVoterId: rows[1]!.id,
      proxySubmittedAt: new Date(T0),
    });
    const r = await officer()('post', `/elections/${e.id}/officer/proxy/${rows[0]!.id}/verify`, {
      decision: 'APPROVE',
    });
    expect(r.status, code(r)).toBe(200);
    expect(r.body.data).toMatchObject({ proxyStatus: 'VERIFIED', proxyHolder: { id: rows[1]!.id } });
    const again = await officer()('post', `/elections/${e.id}/officer/proxy/${rows[0]!.id}/verify`, {
      decision: 'APPROVE',
    });
    expect([again.status, code(again)]).toEqual([409, expect.stringContaining('PROXY_NOT_PENDING')]);
    expect(await audits('governance.proxy.verified')).toBe(1);
  });

  it('T22-46 / T22-47 counters hidden before the count; count mismatch; tie; draw of lots; declare hands the committee to module 10', async () => {
    const e = await makeElection(w.sid, w.auditor.userId, {
      status: 'POLLING',
      startHours: -200,
      totalSeats: 3,
    });
    const rows = await rollFor(e);
    const cands = await candidates(e, rows, [3, 2, 1, 1]);
    const during = await officer()('get', `/elections/${e.id}/candidates`);
    expect(during.body.data.every((c: any) => c.voteCount === undefined)).toBe(true);
    const hidden = await officer()('get', `/elections/${e.id}/results`);
    expect([hidden.status, code(hidden)]).toEqual([403, expect.stringContaining('ELECTION_RESULTS_HIDDEN')]);
    const early = await officer()('post', `/elections/${e.id}/officer/count`, {});
    expect([early.status, code(early)]).toEqual([409, expect.stringContaining('ELECTION_COUNT_NOT_READY')]);

    // 3 ballots stored as counters but only 2 roll rows VOTED: the count refuses
    await e.update({ status: 'COUNTING', ballotsCast: 3, blankBallots: 0 });
    await rows[0]!.update({ state: 'VOTED', castAt: new Date(T0) });
    await rows[1]!.update({ state: 'VOTED', castAt: new Date(T0) });
    const mismatch = await officer()('post', `/elections/${e.id}/officer/count`, {});
    expect([mismatch.status, code(mismatch)]).toEqual([
      409,
      expect.stringContaining('ELECTION_COUNT_NOT_READY'),
    ]);
    await rows[2]!.update({ state: 'VOTED', castAt: new Date(T0) });

    const count = await officer()('post', `/elections/${e.id}/officer/count`, {});
    expect(count.status, code(count)).toBe(200);
    expect(count.body.data).toMatchObject({
      status: 'COUNTING',
      ballotsCast: 3,
      eligibleCount: 0,
      elected: [],
      committeeTermId: null,
    });
    expect(count.body.data.resultHash).toMatch(/^[0-9a-f]{64}$/);
    const cat = count.body.data.categories[0];
    expect(cat).toMatchObject({ key: 'GENERAL', seats: 3, contested: true, tiePending: true });
    expect(cat.candidates.map((c: any) => [c.name, c.voteCount, c.rank, c.tieFlag])).toEqual([
      ['Cand A', 3, 1, false],
      ['Cand B', 2, 2, false],
      ['Cand C', 1, 3, true],
      ['Cand D', 1, 3, true],
    ]);
    const res = await officer()('get', `/elections/${e.id}/results`);
    expect(res.status).toBe(200);
    expect((await w.c('get', `/elections/${e.id}/results`)).status).toBe(403);

    const tie = await officer()('post', `/elections/${e.id}/officer/declare`, {});
    expect([tie.status, code(tie)]).toEqual([409, expect.stringContaining('ELECTION_TIE_PENDING')]);
    const draw = await officer()('post', `/elections/${e.id}/officer/tie-break`, {
      categoryKey: 'GENERAL',
      witnessName: 'Mr. Witness Kumar',
    });
    expect(draw.status, code(draw)).toBe(200);
    expect(draw.body.data.categories[0].tiePending).toBe(false);
    const twice = await officer()('post', `/elections/${e.id}/officer/tie-break`, {
      categoryKey: 'GENERAL',
      witnessName: 'Mr. Witness Kumar',
    });
    expect(twice.status).toBe(409);
    const detail = await officer()('get', `/elections/${e.id}`);
    expect(detail.body.data.tieBreaks).toEqual([
      expect.objectContaining({
        categoryKey: 'GENERAL',
        witnessName: 'Mr. Witness Kumar',
        candidateIds: [cands[2]!.id, cands[3]!.id],
        by: { id: w.auditor.userId, name: 'Auditor' },
      }),
    ]);
    expect(await audits('governance.election.tie_broken')).toBe(1);

    const dec = await officer()('post', `/elections/${e.id}/officer/declare`, {});
    expect(dec.status, code(dec)).toBe(200);
    expect(dec.body.data).toMatchObject({ status: 'RESULTS_DECLARED', committeeTermId: expect.any(Number) });
    const term = await CommitteeTerm.findByPk(dec.body.data.committeeTermId);
    expect(term).toMatchObject({ status: 'DRAFT', source: 'ELECTION', electionId: e.id, strength: 3 });
    expect(term!.members).toHaveLength(3);
    expect(term!.startDate).toBe('2026-12-10'); // the day after polling closed (D27)
    const statuses = (
      await ElectionCandidate.findAll({ where: { electionId: e.id }, order: [['id', 'ASC']] })
    ).map(c => c.status);
    expect(statuses.filter(s => s === 'ELECTED')).toHaveLength(3);
    expect(statuses.slice(0, 2)).toEqual(['ELECTED', 'ELECTED']);
    expect(statuses.slice(2).sort()).toEqual(['ELECTED', 'NOT_ELECTED']);
    const after = await w.c('get', `/elections/${e.id}/results`);
    expect(after.status).toBe(200);
    expect(after.body.data.elected).toHaveLength(3);
    expect(after.body.data.committeeTermId).toBe(term!.id);
    const pub = await w.c('get', `/elections/${e.id}/candidates`);
    expect(pub.body.data[0].voteCount).toEqual(expect.any(Number));
    expect(await audits('governance.election.declared')).toBe(1);
    // the enqueued report job renders, stores and registers the PDF (and a re-run is harmless)
    await drainQueues();
    await renderElectionReport(w.sid, { electionId: e.id });
    expect(governancePortCalls.find(c => c.fn === 'documents.fileFromSource')?.input).toMatchObject({
      sourceType: 'ELECTION_REPORT',
      sourceId: e.id,
    });
  });

  it('BR-22-67 no winners: 422 ELECTION_NO_WINNERS; declare needs the count first', async () => {
    const e = await makeElection(w.sid, w.auditor.userId, {
      status: 'COUNTING',
      startHours: -300,
      extra: { isUnopposed: true },
    });
    await rollFor(e);
    const first = await officer()('post', `/elections/${e.id}/officer/declare`, {});
    expect([first.status, code(first)]).toEqual([409, expect.stringContaining('ELECTION_COUNT_NOT_READY')]);
    expect((await officer()('post', `/elections/${e.id}/officer/count`, {})).status).toBe(200);
    const none = await officer()('post', `/elections/${e.id}/officer/declare`, {});
    expect([none.status, code(none)]).toEqual([422, expect.stringContaining('ELECTION_NO_WINNERS')]);
  });

  it('BR-22-63 unopposed: candidates within the seats are elected without ballots', async () => {
    const e = await makeElection(w.sid, w.auditor.userId, {
      status: 'COUNTING',
      startHours: -300,
      totalSeats: 5,
      extra: {
        isUnopposed: true,
        seatCategories: [{ key: 'GENERAL', label: 'General', seats: 5 }],
      },
    });
    const rows = await rollFor(e);
    await candidates(e, rows, []);
    setNow(at(0));
    expect((await officer()('post', `/elections/${e.id}/officer/count`, {})).status).toBe(200);
    const dec = await officer()('post', `/elections/${e.id}/officer/declare`, {});
    expect(dec.status, code(dec)).toBe(200);
    const term = await CommitteeTerm.findByPk(dec.body.data.committeeTermId);
    expect(term!.members).toHaveLength(4);
    expect(term!.strength).toBe(5);
  });
});
