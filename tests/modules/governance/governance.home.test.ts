import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { closeDb, Meeting, sequelize } from '../../../src/models';
import { accessPorts } from '../../../src/modules/access-control/access-control.ports';
import { systemCtx } from '../../../src/types/context';
import { governanceReports } from '../../../src/modules/governance/governance.public';
import { homeBlocks } from '../../../src/modules/governance/governance.home.service';
import { settings } from '../../../src/modules/society-setup/society-setup.public';
import {
  govWorld,
  makeActionItem,
  makeAttendee,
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

describe('22.5 GET /me/governance/home (8.8, README 3.5)', () => {
  let w: GovWorld;
  beforeEach(async () => {
    await resetGovernance();
    w = await govWorld('PREMIUM');
  }, 180_000);
  afterEach(() => vi.restoreAllMocks());

  it('empty home: every block empty, no errors', async () => {
    const r = await w.owners[0]!.c('get', '/me/governance/home');
    expect(r.status).toBe(200);
    expect(r.body.data).toEqual({
      upcomingMeetings: [],
      openPolls: [],
      election: null,
      latestResolutions: [],
      myActionItems: [],
      errors: [],
    });
  });

  it('upcoming meetings: only published / running meetings the caller is invited to, soonest first, max 5, with myRsvp', async () => {
    const me = w.owners[0]!;
    const far = await makeMeeting(w.sid, {
      meetingType: 'AGM',
      status: 'PUBLISHED',
      scheduledStartAt: H(24 * 30),
    });
    const near = await makeMeeting(w.sid, {
      meetingType: 'SGM',
      status: 'PUBLISHED',
      scheduledStartAt: H(24 * 10),
      mode: 'HYBRID',
    });
    const draft = await makeMeeting(w.sid, { meetingType: 'AGM', status: 'DRAFT' });
    const closed = await makeMeeting(w.sid, {
      meetingType: 'AGM',
      status: 'CLOSED',
      scheduledStartAt: H(-2),
    });
    const notMine = await makeMeeting(w.sid, { meetingType: 'AGM', status: 'PUBLISHED' });
    await makeAttendee(far, me.userId, { capacity: 'OWNER', unitId: me.unitId, extra: { rsvp: 'YES' } });
    await makeAttendee(near, me.userId, { capacity: 'OWNER', unitId: me.unitId });
    await makeAttendee(draft, me.userId, { capacity: 'OWNER' });
    await makeAttendee(closed, me.userId, { capacity: 'OWNER' });
    await makeAttendee(notMine, w.owners[1]!.userId, { capacity: 'OWNER' });
    for (let i = 0; i < 5; i++) {
      const m = await makeMeeting(w.sid, {
        meetingType: 'SGM',
        status: 'PUBLISHED',
        scheduledStartAt: H(24 * (40 + i)),
      });
      await makeAttendee(m, me.userId, { capacity: 'OWNER' });
    }
    const d = (await me.c('get', '/me/governance/home')).body.data;
    expect(d.upcomingMeetings).toHaveLength(5);
    expect(d.upcomingMeetings[0]).toEqual({
      id: near.id,
      title: near.title,
      meetingType: 'SGM',
      scheduledStartAt: H(24 * 10).toISOString(),
      mode: 'HYBRID',
      myRsvp: 'PENDING',
    });
    expect(d.upcomingMeetings[1]).toMatchObject({ id: far.id, myRsvp: 'YES' });
    const ids = d.upcomingMeetings.map((m: { id: number }) => m.id);
    expect(ids).not.toContain(draft.id);
    expect(ids).not.toContain(closed.id);
    expect(ids).not.toContain(notMine.id);
  });

  it('open polls: OPEN polls the caller may cast for (unit row by owner link, member row), hasVoted; not other units', async () => {
    const me = w.owners[0]!;
    const { poll: unitPoll } = await makePoll(w.sid, { status: 'OPEN', closesAt: H(10) });
    await makePollRollRow(unitPoll, { unitId: me.unitId });
    await makePollRollRow(unitPoll, { unitId: w.owners[1]!.unitId });
    const { poll: memberPoll } = await makePoll(w.sid, {
      status: 'OPEN',
      voteBasis: 'MEMBER',
      closesAt: H(5),
    });
    await makePollRollRow(memberPoll, { userId: me.userId, state: 'VOTED' });
    const { poll: otherUnit } = await makePoll(w.sid, { status: 'OPEN' });
    await makePollRollRow(otherUnit, { unitId: w.owners[1]!.unitId });
    const { poll: closed } = await makePoll(w.sid, { status: 'CLOSED' });
    await makePollRollRow(closed, { unitId: me.unitId });
    const { poll: scheduled } = await makePoll(w.sid, { status: 'SCHEDULED' });
    await makePollRollRow(scheduled, { unitId: me.unitId });

    const d = (await me.c('get', '/me/governance/home')).body.data;
    expect(d.openPolls).toEqual([
      { id: memberPoll.id, title: memberPoll.title, closesAt: H(5).toISOString(), hasVoted: true },
      { id: unitPoll.id, title: unitPoll.title, closesAt: H(10).toISOString(), hasVoted: false },
    ]);
    // the other owner sees only the polls of their unit
    const other = (await w.owners[1]!.c('get', '/me/governance/home')).body.data;
    expect(other.openPolls.map((p: { id: number }) => p.id).sort()).toEqual(
      [unitPoll.id, otherUnit.id].sort(),
    );
  });

  it('election: the unfinished election the caller is on the roll of, nextDeadlineAt by stage, canVote only while polling', async () => {
    const me = w.owners[0]!;
    const e = await makeElection(w.sid, w.secretary.userId, { status: 'NOMINATIONS_OPEN', startHours: -1 });
    await makeElectionRollRow(e, me.unitId);
    let d = (await me.c('get', '/me/governance/home')).body.data;
    expect(d.election).toEqual({
      id: e.id,
      title: e.title,
      status: 'NOMINATIONS_OPEN',
      nextDeadlineAt: H(47).toISOString(),
      canVote: false,
      hasVoted: false,
    });
    // not on the roll → no election
    expect((await w.owners[2]!.c('get', '/me/governance/home')).body.data.election).toBeNull();
    // polling now (window shifted to include now)
    await e.update({
      status: 'POLLING',
      pollingOpensAt: H(-1),
      pollingClosesAt: H(5),
      nominationsOpenAt: H(-10),
      nominationsCloseAt: H(-8),
      scrutinyEndsAt: H(-6),
      withdrawalDeadlineAt: H(-4),
    } as never);
    d = (await me.c('get', '/me/governance/home')).body.data;
    expect(d.election).toMatchObject({
      status: 'POLLING',
      nextDeadlineAt: H(5).toISOString(),
      canVote: true,
      hasVoted: false,
    });
    // a DRAFT or CANCELLED election never shows
    await e.update({ status: 'CANCELLED', cancelReason: 'Cancelled for the test run' } as never);
    expect((await me.c('get', '/me/governance/home')).body.data.election).toBeNull();
  });

  it('election declared within 30 days shows with hasVoted; older is hidden', async () => {
    const me = w.owners[0]!;
    const e = await makeElection(w.sid, w.secretary.userId, {
      status: 'RESULTS_DECLARED',
      startHours: -24 * 20,
      extra: { resultsDeclaredAt: H(-24 * 5), countFinalisedAt: H(-24 * 6) },
    });
    await makeElectionRollRow(e, me.unitId, { state: 'VOTED' });
    expect((await me.c('get', '/me/governance/home')).body.data.election).toMatchObject({
      id: e.id,
      status: 'RESULTS_DECLARED',
      nextDeadlineAt: null,
      canVote: false,
      hasVoted: true,
    });
    await e.update({ resultsDeclaredAt: H(-24 * 31) } as never);
    expect((await me.c('get', '/me/governance/home')).body.data.election).toBeNull();
  });

  it('latest resolutions: only meetings with APPROVED minutes, newest first, text cut to 140, max 5; invitee-only when minutes are not visible to members', async () => {
    const me = w.owners[0]!;
    const approved = await makeMeeting(w.sid, {
      meetingType: 'AGM',
      status: 'CLOSED',
      extra: { minutesStatus: 'APPROVED', minutesApprovedAt: H(0) },
    });
    const drafted = await makeMeeting(w.sid, {
      meetingType: 'AGM',
      status: 'CLOSED',
      extra: { minutesStatus: 'DRAFT' },
    });
    const long = 'Resolved that '.padEnd(300, 'x');
    const r1 = await makeResolution(approved, { extra: { text: long, decidedAt: H(-2) } });
    const r2 = await makeResolution(approved, { status: 'FAILED', extra: { decidedAt: H(-1) } });
    await makeResolution(drafted);
    let d = (await me.c('get', '/me/governance/home')).body.data;
    expect(d.latestResolutions).toEqual([
      { resolutionNo: r2.resolutionNo, text: r2.text, status: 'FAILED', decidedAt: H(-1).toISOString() },
      {
        resolutionNo: r1.resolutionNo,
        text: long.slice(0, 140),
        status: 'PASSED',
        decidedAt: H(-2).toISOString(),
      },
    ]);
    for (let i = 0; i < 5; i++) await makeResolution(approved, { extra: { decidedAt: H(-3 - i) } });
    d = (await me.c('get', '/me/governance/home')).body.data;
    expect(d.latestResolutions).toHaveLength(5);

    await sequelize.transaction(t =>
      settings.set(
        systemCtx('test'),
        w.sid,
        'governance.minutesVisibleToMembers' as never,
        false as never,
        t,
      ),
    );
    expect((await me.c('get', '/me/governance/home')).body.data.latestResolutions).toEqual([]);
    await makeAttendee(approved, me.userId, { capacity: 'OWNER' });
    expect((await me.c('get', '/me/governance/home')).body.data.latestResolutions).toHaveLength(5);
  });

  it('my action items: open items the caller owns, earliest due first, overdue flag', async () => {
    const me = w.owners[0]!;
    const m = await makeMeeting(w.sid, { meetingType: 'AGM', status: 'CLOSED' });
    const late = await makeActionItem(m, me.userId, { dueDate: '2026-12-01', actionStatus: 'IN_PROGRESS' });
    const soon = await makeActionItem(m, me.userId, { dueDate: '2026-12-07' });
    await makeActionItem(m, me.userId, { dueDate: '2026-11-01', actionStatus: 'DONE' });
    await makeActionItem(m, w.owners[1]!.userId, { dueDate: '2026-11-01' });
    const d = (await me.c('get', '/me/governance/home')).body.data;
    expect(d.myActionItems).toEqual([
      { id: late.id, title: late.title, dueDate: '2026-12-01', actionStatus: 'IN_PROGRESS', overdue: true },
      { id: soon.id, title: soon.title, dueDate: '2026-12-07', actionStatus: 'OPEN', overdue: false },
    ]);
  });

  it('each block fails alone: a failing block is empty and named in errors, the others still answer', async () => {
    const me = w.owners[0]!;
    const { poll } = await makePoll(w.sid, { status: 'OPEN' });
    await makePollRollRow(poll, { unitId: me.unitId });
    vi.spyOn(homeBlocks, 'upcomingMeetings').mockRejectedValue(new Error('boom'));
    vi.spyOn(homeBlocks, 'election').mockRejectedValue(new Error('boom'));
    const r = await me.c('get', '/me/governance/home');
    expect(r.status).toBe(200);
    expect(r.body.data.errors.sort()).toEqual(['election', 'upcomingMeetings']);
    expect(r.body.data.upcomingMeetings).toEqual([]);
    expect(r.body.data.election).toBeNull();
    expect(r.body.data.openPolls).toHaveLength(1);
  });

  it('tenant isolation: another society’s rows never show', async () => {
    const me = w.owners[0]!;
    const other = await govWorld('PREMIUM');
    const m = await makeMeeting(other.sid, { meetingType: 'AGM', status: 'PUBLISHED' });
    await makeAttendee(m, me.userId, { capacity: 'OWNER' }); // a stray row in the other society with this user id
    const { poll } = await makePoll(other.sid, { status: 'OPEN' });
    await makePollRollRow(poll, { userId: me.userId });
    const closed = await makeMeeting(other.sid, {
      status: 'CLOSED',
      extra: { minutesStatus: 'APPROVED', minutesApprovedAt: H(0) },
    });
    await makeResolution(closed);
    await makeActionItem(closed, me.userId);
    const d = (await me.c('get', '/me/governance/home')).body.data;
    expect(d).toMatchObject({
      upcomingMeetings: [],
      openPolls: [],
      latestResolutions: [],
      myActionItems: [],
      errors: [],
    });
  });

  it('plan gate (STARTER → 402) and strict query (→ 400)', async () => {
    const starter = await govWorld('STARTER');
    const r = await starter.owners[0]!.c('get', '/me/governance/home');
    expect(r.status).toBe(402); // module 04 feature gate
    const bad = await w.owners[0]!.c('get', '/me/governance/home?x=1');
    expect(bad.status).toBe(400);
  });
});

describe('22.5 governanceReports (8.30, module 24 feeds)', () => {
  let w: GovWorld;
  beforeEach(async () => {
    await resetGovernance();
    w = await govWorld('PREMIUM');
  }, 180_000);

  it('meetings: counts per meeting, filters, paging, tenant scoped; bad filter → 400', async () => {
    const agm = await makeMeeting(w.sid, {
      meetingType: 'AGM',
      status: 'CLOSED',
      scheduledStartAt: H(-24),
      extra: {
        minutesStatus: 'APPROVED',
        minutesApprovedAt: H(0),
        quorumRequired: 2,
        quorumReachedAt: H(-23),
      },
    });
    await makeAttendee(agm, w.owners[0]!.userId, { capacity: 'OWNER', attendance: 'PRESENT' });
    await makeAttendee(agm, w.owners[1]!.userId, { capacity: 'OWNER' });
    await makeResolution(agm);
    await makeResolution(agm, { status: 'FAILED' });
    await makeActionItem(agm, w.secretary.userId);
    await makeActionItem(agm, w.secretary.userId, { actionStatus: 'DONE', extra: { completedAt: H(0) } });
    await makeMeeting(w.sid, { meetingType: 'COMMITTEE', status: 'DRAFT', scheduledStartAt: H(24) });
    const other = await govWorld('PREMIUM');
    await makeMeeting(other.sid, { meetingType: 'AGM' });

    const all = await governanceReports.meetings(w.sid, {}, {});
    expect(all.total).toBe(2);
    const row = all.rows.find(r => (r as { id: number }).id === agm.id);
    expect(row).toMatchObject({
      meetingType: 'AGM',
      status: 'CLOSED',
      minutesStatus: 'APPROVED',
      invitees: 2,
      present: 1,
      quorumRequired: 2,
      quorumReached: true,
      resolutionsPassed: 1,
      resolutionsFailed: 1,
      actionItemsOpen: 1,
      actionItemsDone: 1,
    });
    expect((await governanceReports.meetings(w.sid, { meetingType: 'AGM' }, {})).total).toBe(1);
    expect((await governanceReports.meetings(w.sid, { from: '2026-12-07' }, {})).rows).toHaveLength(1);
    const p2 = await governanceReports.meetings(w.sid, {}, { page: 2, limit: 1 });
    expect(p2).toMatchObject({ total: 2 });
    expect(p2.rows).toHaveLength(1);
    await expect(governanceReports.meetings(w.sid, { meetingType: 'PARTY' }, {})).rejects.toMatchObject({
      status: 400,
    });
    await expect(governanceReports.meetings(w.sid, { voter: 1 }, {})).rejects.toMatchObject({ status: 400 });
  });

  it('polls: status, turnout and integrity, never a counter or a voter', async () => {
    const { poll } = await makePoll(w.sid, {
      status: 'CLOSED',
      extra: { eligibleCount: 8, ballotsCast: 5, outcome: 'NO_RULE', integrityStatus: 'OK' },
    });
    await makePoll(w.sid, { status: 'DRAFT', pollKind: 'INFORMAL' });
    const r = await governanceReports.polls(w.sid, { status: 'CLOSED' }, {});
    expect(r.total).toBe(1);
    expect(r.rows[0]).toEqual({
      id: poll.id,
      title: poll.title,
      pollKind: 'INFORMAL',
      audience: 'OWNERS',
      voteBasis: 'UNIT',
      isAnonymous: false,
      status: 'CLOSED',
      opensAt: H(-2).toISOString(),
      closesAt: H(48).toISOString(),
      eligibleCount: 8,
      ballotsCast: 5,
      turnoutPercent: '62.50',
      outcome: 'NO_RULE',
      integrityStatus: 'OK',
      meetingId: null,
    });
    expect((await governanceReports.polls(w.sid, {}, {})).total).toBe(2);
  });
});

describe('22.5 governanceHooks.onMemberEnded is wired into module 03 (8.30)', () => {
  beforeEach(async () => {
    await resetGovernance();
  }, 180_000);

  it('the module 03 port removes the user from custom invitee lists of future meetings and keeps history', async () => {
    const w = await govWorld('PREMIUM');
    const future = await makeMeeting(w.sid, { meetingType: 'SUB_COMMITTEE', status: 'PUBLISHED' });
    const past = await makeMeeting(w.sid, { meetingType: 'SUB_COMMITTEE', status: 'CLOSED' });
    await makeAttendee(future, w.committee.userId, { capacity: 'INVITEE' });
    await makeAttendee(past, w.committee.userId, { capacity: 'INVITEE' });
    // module 03 endCore calls this port in the transaction that ends the membership
    await sequelize.transaction(t => accessPorts().governance.onMemberEnded(w.sid, w.committee.userId, t));
    const rows = await Meeting.sequelize!.query<{ meetingId: number }>(
      'SELECT meetingId FROM meeting_attendees WHERE userId = :u',
      { replacements: { u: w.committee.userId }, type: 'SELECT' as never },
    );
    expect(rows.map(x => Number(x.meetingId))).toEqual([past.id]);
  });
});
