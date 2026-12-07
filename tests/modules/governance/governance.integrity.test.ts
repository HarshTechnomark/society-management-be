import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import {
  AuditLog,
  closeDb,
  Election,
  InboxItem,
  Meeting,
  Notification,
  Poll,
  sequelize,
} from '../../../src/models';
import { setNow } from '../../../src/lib/clock';
import { AUDIT, JOBS, NOTIFY } from '../../../src/modules/governance/governance.constants';
import { runIntegrityCheck } from '../../../src/modules/governance/governance.integrity.service';
import { jobSlotOf, runGovernanceJob } from '../../../src/modules/governance/governance.jobs';
import { minutesHashOf, resultHashOf, rollHashOf } from '../../../src/modules/governance/governance.rules';
import {
  govWorld,
  makeAttendee,
  makeCandidate,
  makeElection,
  makeElectionRollRow,
  makeMeeting,
  makePoll,
  makePollRollRow,
  makeResolution,
  resetGovernance,
  type GovWorld,
} from '../../helpers/governance';

afterAll(closeDb);

const H = (h: number) => new Date(Date.parse('2026-12-07T04:30:00Z') + h * 3_600_000);
const raw = (sql: string, replacements: Record<string, unknown>) => sequelize.query(sql, { replacements });

const notified = async (templateKey: string): Promise<number[]> => {
  const [a, b] = await Promise.all([
    InboxItem.findAll({ where: { templateKey }, attributes: ['userId'] }),
    Notification.findAll({ where: { templateKey }, attributes: ['userId'] }),
  ]);
  return [...new Set([...a, ...b].map(x => x.userId).filter((x): x is number => !!x))].sort((x, y) => x - y);
};
const inboxCount = (templateKey: string) => InboxItem.count({ where: { templateKey } });
const mismatchAudits = (entityType: string, entityId: number) =>
  AuditLog.findAll({ where: { action: AUDIT.integrityMismatch, entityType, entityId: String(entityId) } });

/** A CLOSED poll sealed the way 22.3 `closeLocked` does: counters [3, 1], 4 VOTED rows + 1 ELIGIBLE, `finalTally`, `rollHash`, `resultHash`. */
async function sealedPoll(w: GovWorld, o: { closedAt?: Date } = {}): Promise<Poll> {
  const { poll, options } = await makePoll(w.sid, {
    status: 'OPEN',
    voteBasis: 'MEMBER',
    audience: 'COMMITTEE',
  });
  const voters = [w.adminId, w.secretary.userId, w.treasurer.userId, w.committee.userId];
  for (const u of voters) await makePollRollRow(poll, { userId: u, state: 'VOTED', eligibleAs: 'COMMITTEE' });
  await makePollRollRow(poll, { userId: w.auditor.userId, eligibleAs: 'COMMITTEE' });
  // counters move while OPEN (the counter trigger, when present, allows it)
  await raw('UPDATE poll_options SET voteCount = :c WHERE id = :id', { c: 3, id: options[0]!.id });
  await raw('UPDATE poll_options SET voteCount = :c WHERE id = :id', { c: 1, id: options[1]!.id });
  const rollHash = rollHashOf([...voters, w.auditor.userId].map(u => `P${u}`));
  const finalTally = {
    ballotsCast: 4,
    blankBallots: 0,
    options: [
      { id: options[0]!.id, voteCount: 3 },
      { id: options[1]!.id, voteCount: 1 },
    ],
  };
  await poll.update({
    status: 'CLOSED',
    closedAt: o.closedAt ?? H(-1),
    eligibleCount: 5,
    ballotsCast: 4,
    rollFrozenAt: H(-2),
    rollHash,
    finalTally,
    resultHash: resultHashOf(finalTally, rollHash),
    outcome: 'NO_RULE',
  } as never);
  return poll;
}
/** Edit an option counter after close (the trigger only allows it while OPEN, so reopen for the write, as a DB tamper would). */
async function tamperPollCounter(poll: Poll, delta: number): Promise<void> {
  await raw(`UPDATE polls SET status = 'OPEN' WHERE id = :id`, { id: poll.id });
  await raw('UPDATE poll_options SET voteCount = voteCount + :d WHERE pollId = :id AND seq = 1', {
    d: delta,
    id: poll.id,
  });
  await raw(`UPDATE polls SET status = 'CLOSED' WHERE id = :id`, { id: poll.id });
}

/** An election counted the way 22.4 `officerCount` does: 3 VOTED of 4 rows, 1 blank, candidates 2 and 1 votes. */
async function countedElection(w: GovWorld): Promise<{ e: Election; candidateIds: number[] }> {
  const e = await makeElection(w.sid, w.secretary.userId, { status: 'COUNTING', startHours: -24 * 12 });
  const rows = [];
  for (let i = 0; i < 4; i++)
    rows.push(await makeElectionRollRow(e, w.owners[i]!.unitId, { state: i < 3 ? 'VOTED' : 'ELIGIBLE' }));
  const c1 = await makeCandidate(e, {
    userId: w.owners[0]!.userId,
    unitId: w.owners[0]!.unitId,
    proposerVoteId: rows[1]!.id,
    seconderVoteId: rows[2]!.id,
    status: 'ACCEPTED',
    extra: { voteCount: 2 },
  });
  const c2 = await makeCandidate(e, {
    userId: w.owners[1]!.userId,
    unitId: w.owners[1]!.unitId,
    proposerVoteId: rows[2]!.id,
    seconderVoteId: rows[3]!.id,
    status: 'ACCEPTED',
    extra: { voteCount: 1 },
  });
  const rollHash = rollHashOf(rows.map(r => r.voterKey));
  const finalTally = {
    categories: [
      {
        key: 'GENERAL',
        seats: 3,
        candidates: [
          { id: c1.id, voteCount: 2 },
          { id: c2.id, voteCount: 1 },
        ],
      },
    ],
    ballotsCast: 3,
    blankBallots: 1,
  };
  await e.update({
    ballotsCast: 3,
    blankBallots: 1,
    eligibleCount: 4,
    rollFrozenAt: H(-24),
    rollHash,
    finalTally,
    resultHash: resultHashOf(finalTally, rollHash),
    countFinalisedAt: H(-1),
  } as never);
  return { e, candidateIds: [c1.id!, c2.id!] };
}

/** APPROVED minutes hashed the way 22.2 `onMinutesApproved` does. */
async function approvedMinutes(w: GovWorld): Promise<Meeting> {
  const m = await makeMeeting(w.sid, { meetingType: 'AGM', status: 'CLOSED' });
  await makeAttendee(m, w.owners[0]!.userId, { capacity: 'OWNER', attendance: 'PRESENT' });
  await makeAttendee(m, w.owners[1]!.userId, { capacity: 'OWNER', attendance: 'PRESENT' });
  await makeAttendee(m, w.owners[2]!.userId, { capacity: 'OWNER' });
  const r1 = await makeResolution(m, { resolutionNo: 'RES/2026-27/0002', votesFor: 2, votingPresent: 2 });
  const r2 = await makeResolution(m, {
    resolutionNo: 'RES/2026-27/0001',
    status: 'FAILED',
    votesFor: 0,
    votesAgainst: 2,
  });
  const text = 'The annual general meeting was held and the accounts were adopted.';
  const hash = minutesHashOf({
    meetingNo: m.meetingNo ?? null,
    minutesText: text,
    resolutions: [r2, r1].map(r => ({
      resolutionNo: r.resolutionNo,
      votesFor: Number(r.votesFor),
      votesAgainst: Number(r.votesAgainst),
      votesAbstain: Number(r.votesAbstain),
      status: r.status,
    })),
    present: 2,
  });
  await m.update({
    minutesStatus: 'APPROVED',
    minutesText: text,
    minutesApprovedAt: H(-1),
    minutesContentHash: hash,
  } as never);
  return m;
}

describe('22.5 governance-integrity-check (9.1, BR-22-83, T22-49)', () => {
  let w: GovWorld;
  beforeEach(async () => {
    await resetGovernance();
    w = await govWorld('PREMIUM');
  }, 180_000);

  it('the job slot is filled and a clean run stamps OK without a version bump, no audit, no alert', async () => {
    expect(jobSlotOf(JOBS.integrityCheck)).toBeTypeOf('function');
    const poll = await sealedPoll(w);
    const { e } = await countedElection(w);
    await approvedMinutes(w);
    const pv = poll.version;
    const ran = await runGovernanceJob(JOBS.integrityCheck, { societyId: w.sid });
    expect(ran).toEqual([w.sid]);
    const p = await Poll.findByPk(poll.id);
    expect(p).toMatchObject({ integrityStatus: 'OK', version: pv });
    expect(p!.integrityCheckedAt).toBeTruthy();
    expect((await Election.findByPk(e.id))!.integrityStatus).toBe('OK');
    expect(await AuditLog.count({ where: { action: AUDIT.integrityMismatch } })).toBe(0);
    expect(await notified(NOTIFY.integrityAlert)).toEqual([]);
  });

  it('T22-49 a tampered poll counter after close → MISMATCH, audit (no counters), alert to Chairman and Secretary', async () => {
    const poll = await sealedPoll(w);
    await tamperPollCounter(poll, 1);
    const rep = await runIntegrityCheck(w.sid);
    expect(rep.checked.polls).toBe(1);
    expect(rep.mismatches).toEqual([
      { kind: 'POLL', refId: poll.id, title: poll.title, failed: ['COUNTERS'] },
    ]);
    expect((await Poll.findByPk(poll.id))!.integrityStatus).toBe('MISMATCH');
    const audits = await mismatchAudits('poll', poll.id!);
    expect(audits).toHaveLength(1);
    expect(audits[0]!.actorRole).toBe('system');
    expect(audits[0]!.after).toMatchObject({ kind: 'POLL', failed: ['COUNTERS'] });
    expect(JSON.stringify(audits[0]!.after)).not.toMatch(/voteCount|optionId|choice/);
    const to = await notified(NOTIFY.integrityAlert);
    expect(to).toEqual(expect.arrayContaining([w.adminId, w.secretary.userId]));
    expect(to).not.toContain(w.treasurer.userId);
    const inbox = await InboxItem.findOne({
      where: { templateKey: NOTIFY.integrityAlert, userId: w.adminId },
    });
    expect(JSON.stringify(inbox)).toContain(`/governance/polls/${poll.id}`);
  });

  it('ballotsCast vs VOTED rows, roll hash, result hash and a missing seal are each detected', async () => {
    const a = await sealedPoll(w);
    await raw('UPDATE polls SET ballotsCast = 5 WHERE id = :id', { id: a.id });
    const b = await sealedPoll(w);
    await raw(`UPDATE poll_votes SET voterKey = 'P999999' WHERE pollId = :id AND state = 'ELIGIBLE'`, {
      id: b.id,
    });
    const c = await sealedPoll(w);
    await raw(`UPDATE polls SET resultHash = :h WHERE id = :id`, { h: 'f'.repeat(64), id: c.id });
    const d = await sealedPoll(w);
    await raw(`UPDATE polls SET finalTally = NULL WHERE id = :id`, { id: d.id });
    const rep = await runIntegrityCheck(w.sid);
    const by = new Map(rep.mismatches.map(m => [m.refId, m.failed.sort()]));
    expect(by.get(a.id!)).toEqual(['BALLOTS_CAST']);
    expect(by.get(b.id!)).toEqual(['ROLL_HASH']);
    expect(by.get(c.id!)).toEqual(['RESULT_HASH']);
    expect(by.get(d.id!)).toEqual(['SEAL_MISSING']);
  });

  it('elections: tampered candidate counter, blank ballots and a counter outside the seal; COUNTING before the count checks roll only', async () => {
    const { e, candidateIds } = await countedElection(w);
    expect((await runIntegrityCheck(w.sid)).mismatches).toEqual([]);
    // a counter edit after the count (the trigger allows +1 only while POLLING: a DB tamper switches the status for the write)
    await raw(`UPDATE elections SET status = 'POLLING' WHERE id = :id`, { id: e.id });
    await raw('UPDATE election_candidates SET voteCount = voteCount + 1 WHERE id = :id', {
      id: candidateIds[1],
    });
    await raw(`UPDATE elections SET status = 'RESULTS_DECLARED', resultsDeclaredAt = :at WHERE id = :id`, {
      id: e.id,
      at: H(0).toISOString().slice(0, 23).replace('T', ' '),
    });
    let rep = await runIntegrityCheck(w.sid);
    expect(rep.mismatches).toEqual([{ kind: 'ELECTION', refId: e.id, title: e.title, failed: ['COUNTERS'] }]);
    expect((await Election.findByPk(e.id))!.integrityStatus).toBe('MISMATCH');
    expect(await mismatchAudits('election', e.id!)).toHaveLength(1);
    expect(await notified(NOTIFY.integrityAlert)).toEqual(
      expect.arrayContaining([w.adminId, w.secretary.userId]),
    );

    // COUNTING without a count: no seal yet, only the roll checks
    const open = await makeElection(w.sid, w.secretary.userId, { status: 'COUNTING', startHours: -24 * 12 });
    const r = await makeElectionRollRow(open, w.owners[0]!.unitId, { state: 'VOTED' });
    await open.update({ ballotsCast: 1, rollHash: rollHashOf([r.voterKey]) } as never);
    rep = await runIntegrityCheck(w.sid);
    expect(rep.mismatches.find(m => m.refId === open.id)).toBeUndefined();
    await raw('UPDATE elections SET ballotsCast = 2 WHERE id = :id', { id: open.id });
    rep = await runIntegrityCheck(w.sid);
    expect(rep.mismatches.find(m => m.refId === open.id)?.failed).toEqual(['BALLOTS_CAST']);
  });

  it('approved minutes: an edited text or resolution counter → MINUTES_HASH (audit on the meeting)', async () => {
    const m = await approvedMinutes(w);
    expect((await runIntegrityCheck(w.sid)).mismatches).toEqual([]);
    await raw(`UPDATE meetings SET minutesText = CONCAT(minutesText, ' Edited.') WHERE id = :id`, {
      id: m.id,
    });
    const rep = await runIntegrityCheck(w.sid);
    expect(rep.mismatches).toEqual([
      { kind: 'MINUTES', refId: m.id, title: m.title, failed: ['MINUTES_HASH'] },
    ]);
    expect(await mismatchAudits('meeting', m.id!)).toHaveLength(1);
  });

  it('MISMATCH is sticky; the alert is deduplicated per object and day; a new day alerts again', async () => {
    const poll = await sealedPoll(w);
    await tamperPollCounter(poll, 1);
    await runIntegrityCheck(w.sid);
    await runIntegrityCheck(w.sid);
    const perDay = await inboxCount(NOTIFY.integrityAlert);
    expect(perDay).toBeGreaterThan(0);
    // same day: no second alert per recipient
    expect(await InboxItem.count({ where: { templateKey: NOTIFY.integrityAlert, userId: w.adminId } })).toBe(
      1,
    );
    setNow('2026-12-08T20:40:00Z'); // next night (02:10 IST on the 9th)
    await runIntegrityCheck(w.sid);
    expect(await InboxItem.count({ where: { templateKey: NOTIFY.integrityAlert, userId: w.adminId } })).toBe(
      2,
    );
    // the counter restored: the status stays MISMATCH and nothing new is raised
    await tamperPollCounter(poll, -1);
    const audits = (await mismatchAudits('poll', poll.id!)).length;
    const rep = await runIntegrityCheck(w.sid);
    expect(rep.mismatches).toEqual([]);
    expect((await Poll.findByPk(poll.id))!.integrityStatus).toBe('MISMATCH');
    expect((await mismatchAudits('poll', poll.id!)).length).toBe(audits);
  });

  it('scope: objects older than 400 days, open polls, cancelled elections and other societies are not checked', async () => {
    const old = await sealedPoll(w, { closedAt: H(-24 * 401) });
    await tamperPollCounter(old, 1);
    await makePoll(w.sid, { status: 'OPEN' });
    await makeElection(w.sid, w.secretary.userId, { status: 'CANCELLED' });
    const other = await govWorld('PREMIUM');
    const theirs = await sealedPoll(other);
    await tamperPollCounter(theirs, 1);
    const rep = await runIntegrityCheck(w.sid);
    expect(rep.checked).toEqual({ polls: 0, elections: 0, minutes: 0 });
    expect(rep.mismatches).toEqual([]);
    expect((await Poll.findByPk(theirs.id))!.integrityStatus).toBe('UNCHECKED');
    expect((await Poll.findByPk(old.id))!.integrityStatus).toBe('UNCHECKED');
  });

  it('the job skips a suspended society (normal job tag) and a failing object does not stop the others', async () => {
    const poll = await sealedPoll(w);
    await tamperPollCounter(poll, 1);
    await w.society.update({
      status: 'SUSPENDED',
      suspendedAt: new Date(),
      suspensionCause: 'MANUAL',
    } as never);
    expect(await runGovernanceJob(JOBS.integrityCheck, { societyId: w.sid })).toEqual([]);
    await w.society.update({ status: 'ACTIVE', suspendedAt: null, suspensionCause: null } as never);
    const good = await sealedPoll(w);
    await raw(`UPDATE polls SET finalTally = '{"options": "not-a-list"}' WHERE id = :id`, { id: good.id });
    const rep = await runIntegrityCheck(w.sid);
    expect(rep.mismatches.map(m => m.refId)).toContain(poll.id);
    expect(rep.errors.length + rep.mismatches.length).toBeGreaterThanOrEqual(2);
  });
});
