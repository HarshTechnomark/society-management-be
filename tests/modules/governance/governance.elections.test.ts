import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { Op } from 'sequelize';
import {
  AuditLog,
  closeDb,
  Election,
  ElectionCandidate,
  ElectionVote,
  UnitResident,
} from '../../../src/models';
import { setNow } from '../../../src/lib/clock';
import { advanceElection, advanceElections } from '../../../src/modules/governance/governance.elections.jobs';
import { idem } from '../../helpers/access';
import { setupSociety } from '../../helpers/society-setup';
import {
  govWorld,
  makeCandidate,
  makeElection,
  makeElectionRollRow,
  resetGovernance,
  sctx,
  type GovWorld,
} from '../../helpers/governance';

afterAll(closeDb);

const H = 3_600_000;
const T0 = Date.parse('2026-12-07T04:30:00Z');
const at = (h: number) => new Date(T0 + h * H).toISOString();
const audits = (action: string) => AuditLog.count({ where: { action } });

describe('module 22 elections (part 22.4, 8.7, 6.6)', () => {
  let w: GovWorld;
  beforeEach(async () => {
    await resetGovernance();
    w = await govWorld();
  });
  const body = (o: Record<string, unknown> = {}) => ({
    title: 'Managing committee election 2027',
    totalSeats: 3,
    seatCategories: [{ key: 'GENERAL', label: 'General', seats: 3 }],
    returningOfficerUserId: w.auditor.userId,
    nominationsOpenAt: at(48),
    nominationsCloseAt: at(96),
    scrutinyEndsAt: at(144),
    withdrawalDeadlineAt: at(192),
    pollingOpensAt: at(240),
    pollingClosesAt: at(250),
    ...o,
  });
  const create = (o: Record<string, unknown> = {}) => w.c('post', '/elections', body(o), { headers: idem() });

  it('T22-37 create a draft; bad timeline, bad seats, bad officer; a second unfinished election', async () => {
    const r = await create({ termStartDate: '2027-01-01', termEndDate: '2031-12-31' });
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    expect(r.body.data).toMatchObject({
      status: 'DRAFT',
      totalSeats: 3,
      voteBasis: 'UNIT',
      voterRules: { audience: 'OWNERS', voteBasis: 'UNIT', duesCleared: true, maxDuesPaise: 0 },
      candidateRules: { ownersOnly: true, duesCleared: true, onePerFlat: true, minOwnershipMonths: 0 },
      returningOfficer: { id: w.auditor.userId, name: 'Auditor' },
      isReturningOfficer: false,
      eligibleCount: 0,
      tieBreaks: [],
      integrityStatus: 'UNCHECKED',
      committeeTermId: null,
      version: 1,
    });
    expect(await audits('governance.election.created')).toBe(1);
    const second = await create();
    expect(second.status).toBe(409);
    expect(JSON.stringify(second.body)).toContain('ELECTION_ALREADY_ACTIVE');

    await Election.update(
      { status: 'CANCELLED', cancelReason: 'Cancelled for the test run' },
      { where: { id: r.body.data.id } },
    );
    const gap = await create({ scrutinyEndsAt: at(100) });
    expect(gap.status).toBe(422);
    expect(JSON.stringify(gap.body)).toContain('ELECTION_TIMELINE_INVALID');
    const soon = await create({ nominationsOpenAt: at(2) });
    expect(JSON.stringify(soon.body)).toContain('ELECTION_TIMELINE_INVALID');
    const poll = await create({ pollingClosesAt: at(243) });
    expect(JSON.stringify(poll.body)).toContain('ELECTION_TIMELINE_INVALID');
    const term = await create({ termStartDate: '2026-12-10' });
    expect(JSON.stringify(term.body)).toContain('ELECTION_TIMELINE_INVALID');
    const sum = await create({ totalSeats: 4 });
    expect(sum.status).toBe(422);
    expect(JSON.stringify(sum.body)).toContain('ELECTION_SEATS_INVALID');
    const first = await create({
      seatCategories: [
        { key: 'WOMEN', label: 'Women', seats: 1 },
        { key: 'GENERAL', label: 'General', seats: 2 },
      ],
    });
    expect(JSON.stringify(first.body)).toContain('ELECTION_SEATS_INVALID');
    const officer = await create({ returningOfficerUserId: w.owners[0]!.userId });
    expect(officer.status).toBe(422);
    expect(JSON.stringify(officer.body)).toContain('ELECTION_OFFICER_INVALID');
    const two = await create({
      totalSeats: 5,
      seatCategories: [
        { key: 'GENERAL', label: 'General', seats: 4 },
        { key: 'WOMEN', label: 'Women', seats: 1 },
      ],
    });
    expect(two.status, JSON.stringify(two.body)).toBe(201);
  });

  it('list, detail, PATCH (draft; timeline and officer after announce), stale version, delete a draft', async () => {
    const id = (await create()).body.data.id;
    const list = await w.c('get', '/elections?status=DRAFT');
    expect(list.status).toBe(200);
    expect(list.body.data).toHaveLength(1);
    expect(list.body.pagination).toMatchObject({ total: 1 });
    const officer = await w.auditor.c('get', `/elections/${id}`);
    expect(officer.body.data.isReturningOfficer).toBe(true);
    const p = await w.c('patch', `/elections/${id}`, {
      version: 1,
      title: 'Election 2027',
      description: 'Committee for 2027-32',
    });
    expect(p.status, JSON.stringify(p.body)).toBe(200);
    expect(p.body.data).toMatchObject({ title: 'Election 2027', version: 2 });
    const stale = await w.c('patch', `/elections/${id}`, { version: 1, title: 'Again' });
    expect(stale.status).toBe(409);
    expect(JSON.stringify(stale.body)).toContain('STALE_VERSION');
    const ann = await w.c('post', `/elections/${id}/announce`, { version: 2 });
    expect(ann.status, JSON.stringify(ann.body)).toBe(200);
    const title = await w.c('patch', `/elections/${id}`, { version: 3, title: 'Late change' });
    expect(title.status).toBe(409);
    expect(JSON.stringify(title.body)).toContain('INVALID_STATE');
    const tl = await w.c('patch', `/elections/${id}`, { version: 3, pollingClosesAt: at(260) });
    expect(tl.status, JSON.stringify(tl.body)).toBe(200);
    const sec = await w.c('patch', `/elections/${id}`, {
      version: 4,
      returningOfficerUserId: w.secretary.userId,
    });
    expect(sec.status, JSON.stringify(sec.body)).toBe(200);
    expect(sec.body.data.returningOfficer.id).toBe(w.secretary.userId);
    const del = await w.c('delete', `/elections/${id}`, { version: 5 });
    expect(del.status).toBe(409);

    await w.c('post', `/elections/${id}/cancel`, { reason: 'Re-running with new dates' });
    const draft = (await create()).body.data.id;
    expect((await w.c('delete', `/elections/${draft}`, { version: 1 })).status).toBe(204);
    expect((await w.c('get', `/elections/${draft}`)).status).toBe(404);
    expect(await audits('governance.election.deleted')).toBe(1);
  });

  it('T22-39 announce: roll frozen from the owners, hash set, notice sent; empty roll refused', async () => {
    const id = (await create()).body.data.id;
    const r = await w.c('post', `/elections/${id}/announce`, { version: 1 });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body.data).toMatchObject({
      status: 'ANNOUNCED',
      eligibleCount: 4,
      proxyAllowed: false,
      rollFrozenAt: null,
    });
    expect(r.body.data.rollHash).toMatch(/^[0-9a-f]{64}$/);
    expect(r.body.data.announcedAt).toBe(at(0));
    const roll = await w.c('get', `/elections/${id}/roll?limit=10`);
    expect(roll.status).toBe(200);
    expect(roll.body.data.turnout).toEqual({ eligible: 4, voted: 0 });
    expect(roll.body.data.rows).toHaveLength(4);
    expect(roll.body.data.rows[0]).toMatchObject({
      voterKey: expect.stringMatching(/^U\d+$/),
      state: 'ELIGIBLE',
      eligibleAs: 'OWNER',
      castAt: null,
      castChannel: null,
      proxyStatus: 'NONE',
      proxyHolder: null,
      version: 1,
    });
    const labels = roll.body.data.rows.map((x: any) => x.unitLabel);
    expect(labels).toEqual([...labels].sort()); // by flat label (browser test bug 17)
    expect(roll.body.data.rows.map((x: any) => x.personName).sort()).toEqual([
      'Owner Four',
      'Owner One',
      'Owner Three',
      'Owner Two',
    ]);
    const q = await w.c('get', `/elections/${id}/roll?q=Owner%20Two`);
    expect(q.body.data.rows).toHaveLength(1);
    expect(await audits('governance.election.announced')).toBe(1);
    expect((await w.c('post', `/elections/${id}/announce`, { version: 2 })).status).toBe(409);

    await w.c('post', `/elections/${id}/cancel`, { reason: 'Announced by mistake' });
    await UnitResident.update({ toDate: '2026-06-30', endReason: 'SOLD' }, { where: { societyId: w.sid } });
    const id2 = (await create()).body.data.id;
    const empty = await w.c('post', `/elections/${id2}/announce`, { version: 1 });
    expect(empty.status).toBe(422);
    expect(JSON.stringify(empty.body)).toContain('ELECTION_ROLL_EMPTY');
    expect(await ElectionVote.count({ where: { electionId: id2 } })).toBe(0);
  });

  it('cancel: any state before the declaration, with a reason; a new election may then be created', async () => {
    const id = (await create()).body.data.id;
    const bad = await w.c('post', `/elections/${id}/cancel`, { reason: 'short' });
    expect(bad.status).toBe(400);
    const r = await w.c('post', `/elections/${id}/cancel`, { reason: 'The bye-laws changed the dates' });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body.data).toMatchObject({
      status: 'CANCELLED',
      cancelReason: 'The bye-laws changed the dates',
    });
    expect(
      (await w.c('post', `/elections/${id}/cancel`, { reason: 'The bye-laws changed the dates' })).status,
    ).toBe(409);
    expect((await create()).status).toBe(201);
    const done = await makeElection(w.sid, w.auditor.userId, {
      status: 'RESULTS_DECLARED',
      extra: { resultsDeclaredAt: new Date(T0) },
    });
    expect(
      (await w.c('post', `/elections/${done.id}/cancel`, { reason: 'Too late to cancel this' })).status,
    ).toBe(409);
  });

  it('permissions and plan: residents cannot use admin routes; Standard plan gets 402; results hidden until declared', async () => {
    const id = (await create()).body.data.id;
    expect((await w.owners[0]!.c('get', '/elections')).status).toBe(403);
    expect((await w.committee.c('post', `/elections/${id}/announce`, { version: 1 })).status).toBe(403);
    const res = await w.c('get', `/elections/${id}/results`);
    expect(res.status).toBe(403);
    expect(JSON.stringify(res.body)).toContain('ELECTION_RESULTS_HIDDEN');
    const std = await setupSociety({ plan: 'STANDARD', name: 'Standard CHS' });
    expect((await std.c('get', '/elections')).status).toBe(402);
  });

  it('T22-01 tenant isolation: another society’s election is 404 on every id route', async () => {
    const other = await setupSociety({ plan: 'PREMIUM', name: 'Other CHS' });
    const e = await makeElection(other.society.id!, other.user.id, {
      status: 'NOMINATIONS_OPEN',
      startHours: -1,
    });
    const c = w.c;
    const id = e.id;
    const calls: [string, string, unknown][] = [
      ['get', `/elections/${id}`, undefined],
      ['patch', `/elections/${id}`, { version: 1, title: 'Taken over' }],
      ['delete', `/elections/${id}`, { version: 1 }],
      ['post', `/elections/${id}/announce`, { version: 1 }],
      ['post', `/elections/${id}/cancel`, { reason: 'Cancelled by someone else' }],
      ['get', `/elections/${id}/roll`, undefined],
      ['get', `/elections/${id}/candidates`, undefined],
      ['get', `/elections/${id}/results`, undefined],
      ['get', `/elections/${id}/sponsors`, undefined],
      [
        'post',
        `/elections/${id}/nominations`,
        {
          unitId: 1,
          seatCategoryKey: 'GENERAL',
          proposerUserId: 1,
          seconderUserId: 2,
          candidateUserId: 3,
          formFileId: 4,
        },
      ],
      ['post', `/elections/${id}/officer/roll/refresh`, {}],
      ['post', `/elections/${id}/officer/roll`, { unitId: 1, reason: 'Added by the officer' }],
      ['post', `/elections/${id}/officer/roll/1`, { action: 'REMOVE', reason: 'Removed by the officer' }],
      ['post', `/elections/${id}/officer/scrutinise/1`, { decision: 'ACCEPT' }],
      ['post', `/elections/${id}/officer/proxy/1/verify`, { decision: 'APPROVE' }],
      ['post', `/elections/${id}/officer/count`, {}],
      ['post', `/elections/${id}/officer/tie-break`, { categoryKey: 'GENERAL', witnessName: 'A witness' }],
      ['post', `/elections/${id}/officer/declare`, {}],
    ];
    for (const [m, path, b] of calls) {
      const r = await c(
        m as never,
        path,
        b as never,
        m === 'post' && path.endsWith('/nominations') ? { headers: idem() } : undefined,
      );
      expect([r.status, JSON.stringify(r.body)], `${m} ${path}`).toEqual([
        404,
        expect.stringContaining('ELECTION_NOT_FOUND'),
      ]);
    }
    const owner = w.owners[0]!.c;
    for (const [m, path, b] of [
      ['get', `/me/elections/${id}`, undefined],
      [
        'post',
        `/me/elections/${id}/nominations`,
        { unitId: 1, seatCategoryKey: 'GENERAL', proposerUserId: 1, seconderUserId: 2 },
      ],
      ['post', `/me/elections/${id}/nominations/1/consent`, { decision: 'CONSENT' }],
      ['post', `/me/elections/${id}/nominations/1/withdraw`, {}],
      ['post', `/me/elections/${id}/votes`, { choices: [] }],
    ] as [string, string, unknown][]) {
      const r = await owner(m as never, path, b as never);
      expect([r.status, JSON.stringify(r.body)], `${m} ${path}`).toEqual([
        404,
        expect.stringContaining('ELECTION_NOT_FOUND'),
      ]);
    }
    expect((await owner('get', '/me/elections')).body.data).toEqual([]);
  });

  describe('advance-elections job (6.6, BR-22-61, BR-22-63, BR-22-70)', () => {
    const roll = async (e: Election) => {
      const rows = [];
      for (const o of w.owners) rows.push(await makeElectionRollRow(e, o.unitId));
      return rows;
    };

    it('moves ANNOUNCED → NOMINATIONS_OPEN → SCRUTINY; scrutiny waits for SUBMITTED nominations', async () => {
      const e = await makeElection(w.sid, w.auditor.userId, { status: 'ANNOUNCED', startHours: 1 });
      const rows = await roll(e);
      await advanceElections(w.sid);
      expect((await e.reload()).status).toBe('ANNOUNCED');
      setNow(at(2));
      await advanceElections(w.sid);
      expect((await e.reload()).status).toBe('NOMINATIONS_OPEN');
      await makeCandidate(e, {
        userId: w.owners[0]!.userId,
        unitId: w.owners[0]!.unitId,
        proposerVoteId: rows[1]!.id,
        seconderVoteId: rows[2]!.id,
      });
      setNow(at(1 + 96 + 1));
      await advanceElections(w.sid);
      expect((await e.reload()).status).toBe('SCRUTINY');
      expect(await audits('governance.election.stage_changed')).toBe(2);
      await ElectionCandidate.update(
        { status: 'ACCEPTED', proposerConsent: 'CONSENTED', seconderConsent: 'CONSENTED' },
        { where: { electionId: e.id } },
      );
      await advanceElections(w.sid);
      expect((await e.reload()).status).toBe('WITHDRAWAL');
    });

    it('several stages at once; unopposed goes straight to COUNTING; contested opens POLLING and freezes the roll; POLLING → COUNTING', async () => {
      const e = await makeElection(w.sid, w.auditor.userId, { status: 'ANNOUNCED', startHours: 1 });
      const rows = await roll(e);
      setNow(at(1 + 192 + 1));
      await advanceElection(sctx(w.society, w.adminId), e.id);
      await e.reload();
      expect(e.status).toBe('COUNTING');
      expect(e.isUnopposed).toBe(true);
      expect(e.rollFrozenAt).not.toBeNull();
      expect(e.eligibleCount).toBe(4);

      await Election.update(
        { status: 'CANCELLED', cancelReason: 'Cancelled for the test run' },
        { where: { id: e.id } },
      );
      setNow(at(0));
      const c = await makeElection(w.sid, w.auditor.userId, { status: 'WITHDRAWAL', startHours: -150 });
      const rr = await roll(c);
      for (const [i, o] of w.owners.entries())
        await makeCandidate(c, {
          userId: o.userId,
          unitId: o.unitId,
          name: `Cand ${i}`,
          proposerVoteId: rr[(i + 1) % 4]!.id,
          seconderVoteId: rr[(i + 2) % 4]!.id,
          status: 'ACCEPTED',
        });
      setNow(at(-150 + 192 + 1));
      await advanceElections(w.sid);
      await c.reload();
      expect(c.status).toBe('POLLING');
      expect(c.isUnopposed).toBe(false);
      expect(c.rollHash).toMatch(/^[0-9a-f]{64}$/);
      expect(await audits('governance.election.polling_opened')).toBe(1);
      setNow(at(-150 + 240 + 1));
      await advanceElections(w.sid);
      expect((await c.reload()).status).toBe('COUNTING');
      expect(rows.length).toBe(4);
    });
  });

  it('roll edits are refused once polling opened (T22-39 ELECTION_ROLL_LOCKED)', async () => {
    const e = await makeElection(w.sid, w.auditor.userId, {
      status: 'POLLING',
      startHours: -200,
      extra: { rollFrozenAt: new Date(T0) },
    });
    const r = await makeElectionRollRow(e, w.owners[0]!.unitId);
    for (const [path, b] of [
      [`/elections/${e.id}/officer/roll/refresh`, {}],
      [`/elections/${e.id}/officer/roll`, { unitId: w.emptyUnitId, reason: 'Late addition by the officer' }],
      [
        `/elections/${e.id}/officer/roll/${r.id}`,
        { action: 'REMOVE', reason: 'Late removal by the officer' },
      ],
    ] as [string, unknown][]) {
      const res = await w.auditor.c('post', path, b as never);
      expect([res.status, JSON.stringify(res.body)], path).toEqual([
        409,
        expect.stringContaining('ELECTION_ROLL_LOCKED'),
      ]);
    }
    expect(await ElectionVote.count({ where: { electionId: e.id, state: { [Op.ne]: 'ELIGIBLE' } } })).toBe(0);
  });
});
