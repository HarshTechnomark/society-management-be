import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { QueryTypes } from 'sequelize';
import { closeDb, MeetingAttendee, PollVote, sequelize, UnitLedgerEntry } from '../../../src/models';
import { listRoutes } from '../../../src/modules/access-control/access-control.registry';
import { getHandlers } from '../../../src/modules/approvals/approvals.registry';
import { codeDefinitions } from '../../../src/modules/communication/communication.public';
import { communicationPorts } from '../../../src/modules/communication/communication.ports';
import { exportProviders } from '../../../src/modules/societies/societies.exports';
import { purgeHandlerList } from '../../../src/modules/societies/societies.purge';
import { APPROVAL_TYPE, JOBS, NOTIFY } from '../../../src/modules/governance/governance.constants';
import { exportRow, GOVERNANCE_TABLES } from '../../../src/modules/governance/governance.exports';
import { jobMayRun, runGovernanceJob, setJobSlot } from '../../../src/modules/governance/governance.jobs';
import { purgeGovernance } from '../../../src/modules/governance/governance.purge';
import { governanceHooks, polls, resolutions } from '../../../src/modules/governance/governance.public';
import { buildRoll } from '../../../src/modules/governance/governance.roll';
import { governanceSettings } from '../../../src/modules/governance/governance.shared';
import { app } from '../../helpers/auth';
import {
  govWorld,
  makeActionItem,
  makeAgendaItem,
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

const dbError = async (p: Promise<unknown>): Promise<string> => {
  try {
    await p;
  } catch (e) {
    const err = e as {
      name: string;
      original?: { code?: string; sqlState?: string };
      parent?: { code?: string };
    };
    return err.original?.code ?? err.parent?.code ?? err.name;
  }
  return 'OK';
};
const PREFIXES = [
  '/meetings',
  '/resolutions',
  '/action-items',
  '/polls',
  '/elections',
  '/me/meetings',
  '/me/action-items',
  '/me/polls',
  '/me/elections',
  '/me/governance',
  '/governance', // 22.1 admin people picker
];
const ours = (p: string) => PREFIXES.some(x => p === x || p.startsWith(`${x}/`));
const triggersInstalled = async () =>
  Number(
    (
      await sequelize.query<{ n: number }>(
        "SELECT COUNT(*) AS n FROM information_schema.TRIGGERS WHERE TRIGGER_SCHEMA = DATABASE() AND TRIGGER_NAME IN ('trg_pv_no_unvote','trg_pv_no_delete','trg_ev_no_unvote','trg_ev_no_delete','trg_po_counter_guard','trg_ec_counter_guard')",
        { type: QueryTypes.SELECT },
      )
    )[0]!.n,
  ) === 6;

describe('module 22 foundation wiring', () => {
  let w: GovWorld;
  beforeAll(async () => {
    await resetGovernance();
    w = await govWorld('PREMIUM');
  }, 180_000);

  it('section 7: the ten tables, their CHECKs and generated columns exist', async () => {
    const rows = await sequelize.query<{ t: string }>(
      'SELECT TABLE_NAME AS t FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME IN (?)',
      { replacements: [[...GOVERNANCE_TABLES]], type: QueryTypes.SELECT },
    );
    expect(rows.map(r => r.t).sort()).toEqual([...GOVERNANCE_TABLES].sort());
    const checks = await sequelize.query<{ n: number }>(
      "SELECT COUNT(*) AS n FROM information_schema.TABLE_CONSTRAINTS WHERE TABLE_SCHEMA = DATABASE() AND CONSTRAINT_TYPE = 'CHECK' AND TABLE_NAME IN (?)",
      { replacements: [[...GOVERNANCE_TABLES]], type: QueryTypes.SELECT },
    );
    expect(Number(checks[0]!.n)).toBeGreaterThan(80);
    const gen = await sequelize.query<{ c: string }>(
      "SELECT CONCAT(TABLE_NAME, '.', COLUMN_NAME) AS c FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND EXTRA LIKE '%GENERATED%' AND TABLE_NAME IN (?)",
      { replacements: [[...GOVERNANCE_TABLES]], type: QueryTypes.SELECT },
    );
    expect(gen.map(g => g.c).sort()).toEqual(
      expect.arrayContaining([
        'agenda_items.activeSeqKey',
        'election_candidates.activeKey',
        'elections.activeKey',
        'meeting_attendees.quorumUnitKey',
        'polls.attachedKey',
      ]),
    );
  });

  it('factories insert valid rows; CHECKs and unique keys hold', async () => {
    const m = await makeMeeting(w.sid, { status: 'IN_PROGRESS' });
    const a1 = await makeAttendee(m, w.adminId, { attendance: 'PRESENT' });
    await makeAgendaItem(m, { requiresResolution: true });
    await makeActionItem(m, w.secretary.userId);
    await makeResolution(m);
    expect(await dbError(makeAttendee(m, w.adminId))).toBe('ER_DUP_ENTRY'); // uq_ma_meeting_user
    expect(
      await dbError(
        MeetingAttendee.update({ countsForQuorum: true, attendance: 'ABSENT' }, { where: { id: a1.id } }),
      ),
    ).toBe('ER_CHECK_CONSTRAINT_VIOLATED'); // ck_ma_quorum_present
    const { poll } = await makePoll(w.sid, { status: 'OPEN' });
    await makePollRollRow(poll, { unitId: w.owners[0]!.unitId });
    expect(await dbError(makePollRollRow(poll, { unitId: w.owners[0]!.unitId }))).toBe('ER_DUP_ENTRY'); // uq_pv_poll_voter
    expect(
      await dbError(PollVote.create({ societyId: w.sid, pollId: poll.id, voterKey: 'X1' } as never)),
    ).toBe('ER_CHECK_CONSTRAINT_VIOLATED'); // ck_pvo_key
    const e = await makeElection(w.sid, w.secretary.userId, { status: 'NOMINATIONS_OPEN' });
    // uq_el_active: one unfinished election per society (BR-22-56)
    expect(await dbError(makeElection(w.sid, w.secretary.userId))).toBe('ER_DUP_ENTRY');
    const r1 = await makeElectionRollRow(e, w.owners[1]!.unitId);
    const r2 = await makeElectionRollRow(e, w.owners[2]!.unitId);
    await makeCandidate(e, {
      userId: w.owners[0]!.userId,
      unitId: w.owners[0]!.unitId,
      proposerVoteId: r1.id,
      seconderVoteId: r2.id,
    });
    await e.update({ status: 'CANCELLED', cancelReason: 'Done with this election test' });
  });

  it('BR-22-77 triggers (when the DB user could create them): a vote cannot be undone or deleted outside purge', async () => {
    if (!(await triggersInstalled())) return; // the migrations skip triggers without log_bin_trust_function_creators (README section 1)
    const { poll } = await makePoll(w.sid, { status: 'OPEN' });
    const row = await makePollRollRow(poll, { unitId: w.owners[1]!.unitId, state: 'VOTED' });
    expect(await dbError(row.update({ state: 'ELIGIBLE', castAt: null }))).not.toBe('OK');
    expect(await dbError(row.destroy())).not.toBe('OK');
  });

  it('section 10 / 13: templates, MINUTES approval type, exports, purge, settings and the module 16 VOTE target are registered', async () => {
    const defs = new Map(codeDefinitions().map(d => [d.key, d]));
    expect(Object.values(NOTIFY)).toHaveLength(24);
    for (const key of Object.values(NOTIFY)) {
      expect(defs.get(key), key).toBeTruthy();
      expect(defs.get(key)!.category, key).toBe('GOVERNANCE');
      expect(defs.get(key)!.deepLink, key).toBe('{{link}}');
      expect(Object.keys(defs.get(key)!.text).sort(), key).toEqual(['en-IN', 'hi-IN']);
    }
    expect(defs.get(NOTIFY.integrityAlert)!.deliveryClass).toBe('SECURITY');
    expect(exportProviders().some(p => p.module === 'governance')).toBe(true);
    expect(purgeHandlerList().find(h => h.module === 'governance')?.order).toBe(220);
    const handlers = getHandlers(APPROVAL_TYPE.minutes)!;
    const m = await makeMeeting(w.sid, { status: 'CLOSED', title: 'Committee meeting December' });
    const d = await handlers.describe({ entityId: m.id, societyId: w.sid } as never);
    expect(d.facts[0]!.value).toContain('Committee meeting December');
    expect(d.link).toBe(`/governance/meetings/${m.id}/minutes`);
    const s = await governanceSettings(w.sid);
    for (const [k, val] of Object.entries(s)) expect(val, k).not.toBeUndefined();
    expect(s.proxyMaxPerHolder).toBe(2);
    expect(s.quorumRules.AGM).toEqual({ rule: 'LOWER_OF', fractionBp: 3333, fixed: 20 });
    const { poll } = await makePoll(w.sid, { status: 'OPEN' });
    expect(await communicationPorts().targets.isOpen('VOTE', w.sid, poll.id)).toBe(true);
    expect(await communicationPorts().targets.isOpen('VOTE', w.sid + 999, poll.id)).toBe(false);
    expect(await communicationPorts().targets.isOpen('RSVP', w.sid, poll.id)).toBe(false);
  });

  it('8.30 public readers: verifyRef, getOpenStatus, onMemberEnded; export rows of roll tables carry state and flat only', async () => {
    const m = await makeMeeting(w.sid, { status: 'CLOSED' });
    const r = await makeResolution(m, { resolutionNo: 'RES/2026-27/0099' });
    expect(await resolutions.verifyRef(w.sid, 'RES/2026-27/0099')).toMatchObject({
      id: r.id,
      status: 'PASSED',
      amountPaise: null,
    });
    expect(await resolutions.verifyRef(w.sid + 999, 'RES/2026-27/0099')).toBeNull();
    const { poll } = await makePoll(w.sid, { status: 'SCHEDULED' });
    expect(await polls.getOpenStatus(w.sid, poll.id)).toMatchObject({ id: poll.id, status: 'SCHEDULED' });
    expect(await polls.getOpenStatus(w.sid + 999, poll.id)).toBeNull();
    const future = await makeMeeting(w.sid, { status: 'PUBLISHED' });
    await makeAttendee(future, w.treasurer.userId, { capacity: 'INVITEE', hasVote: false });
    await makeAttendee(m, w.treasurer.userId, { capacity: 'INVITEE', hasVote: false });
    await sequelize.transaction(t => governanceHooks.onMemberEnded(w.sid, w.treasurer.userId, t));
    expect(await MeetingAttendee.count({ where: { meetingId: future.id, userId: w.treasurer.userId } })).toBe(
      0,
    );
    expect(await MeetingAttendee.count({ where: { meetingId: m.id, userId: w.treasurer.userId } })).toBe(1); // history kept
    const out = exportRow('poll_votes', {
      id: 1,
      societyId: 1,
      pollId: 2,
      voterKey: 'U5',
      unitId: 5,
      userId: 9,
      state: 'VOTED',
      castAt: 'x',
      choiceOptionIds: [3],
      eligibleAs: 'OWNER',
      ineligibleReason: null,
      createdAt: 'y',
    });
    expect(Object.keys(out).sort()).toEqual([
      'createdAt',
      'eligibleAs',
      'id',
      'ineligibleReason',
      'pollId',
      'societyId',
      'state',
      'unitId',
      'voterKey',
    ]);
  });

  it('BR-22-44..46 roll builder: unit and member basis, buildings, dues, NO_LOGIN, committee; rollHash is order-free', async () => {
    const today = '2026-12-07';
    const unit = await buildRoll(w.sid, {
      audience: 'OWNERS',
      voteBasis: 'UNIT',
      tenantsMayVote: false,
      today,
    });
    expect(unit.rows.map(r => r.voterKey).sort()).toEqual(w.owners.map(o => `U${o.unitId}`).sort());
    expect(unit.eligibleCount).toBe(4);
    const memberBasis = await buildRoll(w.sid, {
      audience: 'OWNERS',
      voteBasis: 'MEMBER',
      tenantsMayVote: false,
      today,
    });
    expect(memberBasis.rows.map(r => r.voterKey).sort()).toEqual(w.owners.map(o => `P${o.userId}`).sort());
    const onlyA = await buildRoll(w.sid, {
      audience: 'OWNERS',
      voteBasis: 'UNIT',
      tenantsMayVote: false,
      today,
      buildingIds: [w.buildings.A],
    });
    expect(onlyA.rows).toHaveLength(2);
    await UnitLedgerEntry.create({
      societyId: w.sid,
      unitId: w.owners[0]!.unitId,
      entryType: 'OPENING_BALANCE',
      entryDate: '2026-12-01',
      debitPaise: 500_000,
      creditPaise: 0,
      refType: 'opening_balance',
      refId: 1,
      narration: 'Opening dues',
      createdBy: null,
    } as never);
    const dues = await buildRoll(w.sid, {
      audience: 'OWNERS',
      voteBasis: 'UNIT',
      tenantsMayVote: false,
      today,
      duesCleared: true,
      maxDuesPaise: 100_000,
    });
    expect(dues.rows.find(r => r.unitId === w.owners[0]!.unitId)).toMatchObject({
      state: 'INELIGIBLE',
      ineligibleReason: 'DUES',
    });
    expect(dues.ineligible.DUES).toBe(1);
    await sequelize.query('UPDATE unit_residents SET canLogin = 0 WHERE unitId = :u', {
      replacements: { u: w.owners[3]!.unitId },
    });
    const noLogin = await buildRoll(w.sid, {
      audience: 'OWNERS',
      voteBasis: 'UNIT',
      tenantsMayVote: false,
      today,
    });
    expect(noLogin.rows.find(r => r.unitId === w.owners[3]!.unitId)).toMatchObject({
      state: 'INELIGIBLE',
      ineligibleReason: 'NO_LOGIN',
    });
    expect(noLogin.rollHash).toBe(unit.rollHash); // same voter keys, the hash ignores states
    await sequelize.query('UPDATE unit_residents SET canLogin = 1 WHERE unitId = :u', {
      replacements: { u: w.owners[3]!.unitId },
    });
    const committee = await buildRoll(w.sid, {
      audience: 'COMMITTEE',
      voteBasis: 'MEMBER',
      tenantsMayVote: false,
      today,
    });
    expect(committee.rows.every(r => r.eligibleAs === 'COMMITTEE' && r.voterKey.startsWith('P'))).toBe(true);
  });

  it('jobs: vote-window jobs run for a SUSPENDED society, reminders do not; slots receive the society', async () => {
    expect(await jobMayRun(w.sid, JOBS.closePolls)).toBe(true);
    expect(await jobMayRun(w.sid, JOBS.meetingReminders)).toBe(true);
    await sequelize.query(
      "UPDATE societies SET status = 'SUSPENDED', suspensionCause = 'MANUAL' WHERE id = :id",
      { replacements: { id: w.sid } },
    );
    try {
      expect(await jobMayRun(w.sid, JOBS.closePolls)).toBe(true);
      expect(await jobMayRun(w.sid, JOBS.advanceElections)).toBe(true);
      expect(await jobMayRun(w.sid, JOBS.meetingReminders)).toBe(false);
      const seen: number[] = [];
      setJobSlot(JOBS.closePolls, async sid => void seen.push(sid));
      await runGovernanceJob(JOBS.closePolls, { societyId: w.sid });
      expect(seen).toEqual([w.sid]);
    } finally {
      await sequelize.query("UPDATE societies SET status = 'ACTIVE', suspensionCause = NULL WHERE id = :id", {
        replacements: { id: w.sid },
      });
    }
  });

  it('routes: every module 22 route is a society route with a permission and a plan key; ballots carry no idempotency', async () => {
    const routes = listRoutes(app).filter(r => ours(r.path));
    expect(routes.length).toBe(100); // 97 + 22.1 GET /governance/people + 22.2 GET /resolutions/:id + 22.4 GET /elections/:id/sponsors
    for (const r of routes) {
      expect(r.kind, `${r.method} ${r.path}`).toBe('society');
      expect(r.permissions.length, `${r.method} ${r.path}`).toBeGreaterThan(0);
      expect(r.features.length, `${r.method} ${r.path}`).toBeGreaterThan(0);
      expect(r.allowWhenSuspended, `${r.method} ${r.path}`).toBe(false); // BR-22-84
    }
    const find = (m: string, p: string) => routes.find(r => r.method === m && r.path === p)!;
    expect(find('POST', '/me/polls/:id/votes').idempotent).toBe(false);
    expect(find('POST', '/me/elections/:id/votes').idempotent).toBe(false);
    for (const p of [
      '/meetings',
      '/polls',
      '/elections',
      '/meetings/:id/agenda',
      '/meetings/:id/resolutions',
      '/meetings/:id/action-items',
    ])
      expect(find('POST', p).idempotent, p).toBe(true);
    for (const [m, p] of [
      ['POST', '/meetings/:id/cancel'],
      ['POST', '/elections/:id/announce'],
      ['POST', '/elections/:id/cancel'],
      ['POST', '/elections/:id/officer/declare'],
      ['GET', '/polls/:id/export'],
    ])
      expect(find(m!, p!).stepUp, p).toBe(true);
    // the foundation answers 501 until the part fills the service
    expect((await w.c('get', '/meetings')).status).toBe(200); // 22.1 filled
    const mine = await w.owners[0]!.c('get', '/me/polls');
    expect(mine.status).toBe(200); // filled by part 22.3
  });

  it('permissions: residents, the treasurer and the auditor are refused where their role lacks the key (403)', async () => {
    for (const p of ['/meetings', '/polls', '/elections', '/resolutions', '/action-items']) {
      const res = await w.owners[0]!.c('get', p);
      expect([p, res.status, res.body.code]).toEqual([p, 403, 'PERMISSION_DENIED']);
    }
    for (const [c, p, body] of [
      [w.treasurer.c, '/polls', {}],
      [w.auditor.c, '/meetings', {}],
      [w.committee.c, '/elections', {}],
    ] as const) {
      const res = await c('post', p, body, {
        headers: { 'Idempotency-Key': '00000000-0000-4000-8000-000000000001' },
      });
      expect([p, res.status, res.body.code]).toEqual([p, 403, 'PERMISSION_DENIED']);
    }
    const admin = await w.treasurer.c('get', '/me/polls');
    expect(admin.status).toBe(403); // a member without a resident link has no resident.polls.view
  });

  it('section 13.4 purge: children first, triggers pass under the purge flag', async () => {
    const p = await govWorld('PREMIUM');
    const m = await makeMeeting(p.sid, { status: 'IN_PROGRESS' });
    const att = await makeAttendee(m, p.adminId, { attendance: 'PRESENT' });
    const item = await makeAgendaItem(m, { requiresResolution: true });
    await makeResolution(m, { agendaItemId: item.id, extra: { proposerAttendeeId: att.id } });
    const { poll } = await makePoll(p.sid, { status: 'CLOSED' });
    await makePollRollRow(poll, { unitId: p.owners[0]!.unitId, state: 'VOTED' });
    const e = await makeElection(p.sid, p.secretary.userId, { status: 'POLLING' });
    const r1 = await makeElectionRollRow(e, p.owners[1]!.unitId, { state: 'VOTED' });
    const r2 = await makeElectionRollRow(e, p.owners[2]!.unitId);
    await makeCandidate(e, {
      userId: p.owners[0]!.userId,
      unitId: p.owners[0]!.unitId,
      proposerVoteId: r1.id,
      seconderVoteId: r2.id,
      status: 'ACCEPTED',
    });
    const out = await purgeGovernance(p.sid);
    expect(out.deleted).toBeGreaterThanOrEqual(10);
    for (const t of GOVERNANCE_TABLES) {
      const [row] = await sequelize.query<{ n: number }>(
        `SELECT COUNT(*) AS n FROM ${t} WHERE societyId = :s`,
        {
          replacements: { s: p.sid },
          type: QueryTypes.SELECT,
        },
      );
      expect([t, Number(row!.n)]).toEqual([t, 0]);
    }
    expect(
      (
        await sequelize.query<{ v: unknown }>('SELECT @governance_purge AS v', { type: QueryTypes.SELECT })
      )[0]!.v,
    ).toBeNull();
  });
});

describe('module 22 plan gates', () => {
  beforeAll(async () => {
    await resetGovernance();
  }, 180_000);

  it('STANDARD is 402 FEATURE_NOT_IN_PLAN on every area (Premium only)', async () => {
    const s = await govWorld('STANDARD');
    for (const p of ['/meetings', '/polls', '/elections', '/resolutions', '/action-items']) {
      const res = await s.c('get', p);
      expect([p, res.status, res.body.code]).toEqual([p, 402, 'FEATURE_NOT_IN_PLAN']);
    }
    for (const p of ['/me/meetings', '/me/polls', '/me/elections', '/me/governance/home']) {
      const res = await s.owners[0]!.c('get', p);
      expect([p, res.status, res.body.code]).toEqual([p, 402, 'FEATURE_NOT_IN_PLAN']);
    }
  });
});
