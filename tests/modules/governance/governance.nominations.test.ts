import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { AuditLog, closeDb, Election, ElectionCandidate, ElectionVote } from '../../../src/models';
import { putPlaceholderFile } from '../../../src/modules/society-setup/society-setup.ports';
import { idem } from '../../helpers/access';
import { rawLedger } from '../../helpers/maint-billing';
import { residentUser } from '../../helpers/residents';
import {
  govWorld,
  makeElection,
  makeElectionRollRow,
  resetGovernance,
  type GovWorld,
} from '../../helpers/governance';

afterAll(closeDb);

const H = 3_600_000;
const audits = (action: string) => AuditLog.count({ where: { action } });
const code = (r: { body: unknown }) => JSON.stringify(r.body);

describe('module 22 nominations (part 22.4, BR-22-59, BR-22-60, BR-22-62)', () => {
  let w: GovWorld;
  let e: Election;
  let rows: ElectionVote[];
  beforeEach(async () => {
    await resetGovernance();
    w = await govWorld();
    e = await makeElection(w.sid, w.auditor.userId, { status: 'NOMINATIONS_OPEN', startHours: -1 });
    rows = [];
    for (const o of w.owners) rows.push(await makeElectionRollRow(e, o.unitId));
  });
  const [o1, o2, o3, o4] = [0, 1, 2, 3];
  /** Moves the whole timeline back (the sessions would expire if the clock jumped days ahead). */
  const shift = async (hours: number) => {
    const back = (d: Date) => new Date(new Date(d).getTime() - hours * H);
    await e.reload();
    await e.update({
      nominationsOpenAt: back(e.nominationsOpenAt),
      nominationsCloseAt: back(e.nominationsCloseAt),
      scrutinyEndsAt: back(e.scrutinyEndsAt),
      withdrawalDeadlineAt: back(e.withdrawalDeadlineAt),
      pollingOpensAt: back(e.pollingOpensAt),
      pollingClosesAt: back(e.pollingClosesAt),
    });
  };
  const file = (i: number, p: number, s: number, extra: Record<string, unknown> = {}) =>
    w.owners[i]!.c(
      'post',
      `/me/elections/${e.id}/nominations`,
      {
        unitId: w.owners[i]!.unitId,
        seatCategoryKey: 'GENERAL',
        proposerUserId: w.owners[p]!.userId,
        seconderUserId: w.owners[s]!.userId,
        manifesto: 'Better lifts and clean water.',
        ...extra,
      },
      { headers: idem() },
    );

  it('a member files; sponsors get the request; duplicate filing refused', async () => {
    const r = await file(o1, o2, o3);
    expect(r.status, code(r)).toBe(201);
    expect(r.body.data).toMatchObject({
      userId: w.owners[0]!.userId,
      candidateName: 'Owner One',
      unit: { id: w.owners[0]!.unitId },
      seatCategoryKey: 'GENERAL',
      status: 'SUBMITTED',
      manifesto: 'Better lifts and clean water.',
      filedBy: 'SELF',
      proposer: { voteId: rows[1]!.id, name: 'Owner Two', consent: 'PENDING' },
      seconder: { voteId: rows[2]!.id, name: 'Owner Three', consent: 'PENDING' },
      version: 1,
    });
    expect(r.body.data.eligibilityCheck.filing).toMatchObject({ passed: true, reasons: [] });
    expect(await audits('governance.election.nomination_filed')).toBe(1);
    const dup = await file(o1, o3, o4);
    expect([dup.status, code(dup)]).toEqual([409, expect.stringContaining('NOMINATION_DUPLICATE')]);
    const me = await w.owners[1]!.c('get', `/me/elections/${e.id}`);
    expect(me.status, code(me)).toBe(200);
    expect(me.body.data.mySponsorRequests).toEqual([
      {
        candidateId: r.body.data.id,
        candidateName: 'Owner One',
        seatCategoryKey: 'GENERAL',
        seatCategoryLabel: 'General',
        role: 'PROPOSER',
        consent: 'PENDING',
      },
    ]);
    expect(me.body.data.candidates).toEqual([]); // only ACCEPTED are shown to residents
    const mine = await w.owners[0]!.c('get', `/me/elections/${e.id}`);
    expect(mine.body.data.myNomination).toMatchObject({ id: r.body.data.id, status: 'SUBMITTED' });
  });

  it('T22-40 window, sponsors, dues, owners-only, officer conflict', async () => {
    const officer = await file(o1, o2, o3, { proposerUserId: w.auditor.userId });
    expect([officer.status, code(officer)]).toEqual([
      422,
      expect.stringContaining('ELECTION_CONFLICT_OF_INTEREST'),
    ]);
    const self = await file(o1, o1, o3);
    expect([self.status, code(self)]).toEqual([422, expect.stringContaining('NOMINATION_SPONSOR_INVALID')]);
    const notOnRoll = await file(o1, o2, o3, { seconderUserId: w.secretary.userId });
    expect([notOnRoll.status, code(notOnRoll)]).toEqual([
      422,
      expect.stringContaining('NOMINATION_SPONSOR_INVALID'),
    ]);
    expect((await file(o1, o2, o3)).status).toBe(201);
    const used = await file(o4, o2, o1);
    expect([used.status, code(used)]).toEqual([422, expect.stringContaining('NOMINATION_SPONSOR_INVALID')]);
    await rows[3]!.update({ state: 'INELIGIBLE', ineligibleReason: 'DUES' });
    const inel = await file(o2, o1, o4);
    expect([inel.status, code(inel)]).toEqual([422, expect.stringContaining('NOMINATION_SPONSOR_INVALID')]);

    await e.update({ candidateRules: { ...e.candidateRules, duesCleared: true } });
    await rawLedger(w.sid, w.owners[3]!.unitId, { debitPaise: 500_000 });
    await rows[3]!.update({ state: 'ELIGIBLE', ineligibleReason: null });
    const dues = await file(o4, o3, o1);
    expect([dues.status, code(dues)]).toEqual([422, expect.stringContaining('NOMINATION_NOT_ELIGIBLE')]);
    expect(code(dues)).toContain('DUES');

    const tenant = await residentUser(w.society, w.emptyUnitId, { relation: 'TENANT', name: 'A Tenant' });
    const form = putPlaceholderFile({
      societyId: w.sid,
      ownerUserId: w.adminId,
      name: 'form.pdf',
      content: Buffer.from('%PDF-1.4 form'),
      purpose: 'GOVERNANCE_DOCUMENT',
      contentType: 'application/pdf',
    });
    const t = await w.c(
      'post',
      `/elections/${e.id}/nominations`,
      {
        unitId: w.emptyUnitId,
        seatCategoryKey: 'GENERAL',
        proposerUserId: w.owners[2]!.userId,
        seconderUserId: w.owners[3]!.userId,
        candidateUserId: tenant.user.id,
        formFileId: form,
      },
      { headers: idem() },
    );
    expect([t.status, code(t)]).toEqual([422, expect.stringContaining('NOT_OWNER')]);

    await shift(50);
    const closed = await file(o2, o3, o4);
    expect([closed.status, code(closed)]).toEqual([422, expect.stringContaining('NOMINATION_WINDOW_CLOSED')]);
    const cat = await file(o2, o3, o4, { seatCategoryKey: 'WOMEN' });
    expect(cat.status).toBe(422);
  });

  it('consent by the named sponsor only; withdraw until the deadline; withdrawn never again, rejected again', async () => {
    const id = (await file(o1, o2, o3)).body.data.id;
    const stranger = await w.owners[3]!.c('post', `/me/elections/${e.id}/nominations/${id}/consent`, {
      decision: 'CONSENT',
    });
    expect([stranger.status, code(stranger)]).toEqual([
      403,
      expect.stringContaining('NOMINATION_NOT_SPONSOR'),
    ]);
    const p = await w.owners[1]!.c('post', `/me/elections/${e.id}/nominations/${id}/consent`, {
      decision: 'CONSENT',
    });
    expect(p.status, code(p)).toBe(200);
    expect(p.body.data.proposer.consent).toBe('CONSENTED');
    const s = await w.owners[2]!.c('post', `/me/elections/${e.id}/nominations/${id}/consent`, {
      decision: 'DECLINE',
    });
    expect(s.body.data.seconder.consent).toBe('DECLINED');
    expect(await audits('governance.election.nomination_consent')).toBe(2);

    const other = await w.owners[1]!.c('post', `/me/elections/${e.id}/nominations/${id}/withdraw`, {});
    expect([other.status, code(other)]).toEqual([404, expect.stringContaining('CANDIDATE_NOT_FOUND')]);
    const wd = await w.owners[0]!.c('post', `/me/elections/${e.id}/nominations/${id}/withdraw`, {});
    expect(wd.status, code(wd)).toBe(200);
    expect(wd.body.data.status).toBe('WITHDRAWN');
    const again = await file(o1, o2, o3);
    expect([again.status, code(again)]).toEqual([409, expect.stringContaining('NOMINATION_DUPLICATE')]);

    const id2 = (await file(o2, o3, o4)).body.data.id;
    await ElectionCandidate.update(
      { status: 'REJECTED', rejectReason: 'Not signed by the candidate' },
      { where: { id: id2 } },
    );
    expect((await file(o2, o3, o4)).status).toBe(201);
    const last = (await ElectionCandidate.findOne({
      where: { electionId: e.id, userId: w.owners[1]!.userId, status: 'SUBMITTED' },
    }))!;
    await shift(146);
    const late = await w.owners[1]!.c('post', `/me/elections/${e.id}/nominations/${last.id}/withdraw`, {});
    expect([late.status, code(late)]).toEqual([422, expect.stringContaining('WITHDRAWAL_DEADLINE_PASSED')]);
  });

  it('paper nomination by an editor needs a signed form; the sponsor picker lists eligible people, not the officer', async () => {
    const picker = await w.c('get', `/elections/${e.id}/sponsors`);
    expect(picker.status, code(picker)).toBe(200);
    expect(picker.body.data.map((x: any) => x.name).sort()).toEqual([
      'Owner Four',
      'Owner One',
      'Owner Three',
      'Owner Two',
    ]);
    expect(picker.body.data[0]).toEqual({
      userId: expect.any(Number),
      name: expect.any(String),
      unitId: expect.any(Number),
      unitLabel: expect.any(String),
      voteId: expect.any(Number),
    });
    expect((await w.c('get', `/elections/${e.id}/sponsors?q=three`)).body.data).toHaveLength(1);
    const noForm = await w.c(
      'post',
      `/elections/${e.id}/nominations`,
      {
        unitId: w.owners[0]!.unitId,
        seatCategoryKey: 'GENERAL',
        proposerUserId: w.owners[1]!.userId,
        seconderUserId: w.owners[2]!.userId,
        candidateUserId: w.owners[0]!.userId,
      },
      { headers: idem() },
    );
    expect(noForm.status).toBe(400);
    const formFileId = putPlaceholderFile({
      societyId: w.sid,
      ownerUserId: w.adminId,
      name: 'form.pdf',
      content: Buffer.from('%PDF-1.4 form'),
      purpose: 'GOVERNANCE_DOCUMENT',
      contentType: 'application/pdf',
    });
    const r = await w.c(
      'post',
      `/elections/${e.id}/nominations`,
      {
        unitId: w.owners[0]!.unitId,
        seatCategoryKey: 'GENERAL',
        proposerUserId: w.owners[1]!.userId,
        seconderUserId: w.owners[2]!.userId,
        candidateUserId: w.owners[0]!.userId,
        formFileId,
      },
      { headers: idem() },
    );
    expect(r.status, code(r)).toBe(201);
    expect(r.body.data).toMatchObject({ filedBy: 'ADMIN', status: 'SUBMITTED', userId: w.owners[0]!.userId });
    expect((await ElectionCandidate.findByPk(r.body.data.id))!.formFileId).toBe(formFileId);
    expect((await w.owners[0]!.c('get', `/elections/${e.id}/sponsors`)).status).toBe(403);
  });
});
