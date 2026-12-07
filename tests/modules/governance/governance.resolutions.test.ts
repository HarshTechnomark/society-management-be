import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { AgendaItem, AuditLog, closeDb, PollOption, Resolution, sequelize } from '../../../src/models';
import { resolutions } from '../../../src/modules/governance/governance.public';
import { idem } from '../../helpers/access';
import {
  govWorld,
  makeAgendaItem,
  makeAttendee,
  makeMeeting,
  makePoll,
  makeResolution,
  resetGovernance,
  type GovWorld,
} from '../../helpers/governance';

afterAll(closeDb);

const audits = (action: string) => AuditLog.count({ where: { action } });

describe('module 22 part 22.2: resolutions (BR-22-18, 22, 25..31)', () => {
  let w: GovWorld;
  beforeEach(async () => {
    await resetGovernance();
    w = await govWorld();
  });

  /** An IN_PROGRESS committee meeting (MEMBER basis, quorum 3 of 4) with `present` members present. */
  async function liveMeeting(present = 3, o: Parameters<typeof makeMeeting>[1] = {}) {
    const m = await makeMeeting(w.sid, {
      status: 'IN_PROGRESS',
      ...o,
      extra: { eligibleCount: 4, quorumRequired: 3, ...(o.extra ?? {}) },
    });
    const ids = [w.adminId, w.secretary.userId, w.treasurer.userId, w.committee.userId];
    const rows = [];
    for (let i = 0; i < ids.length; i++)
      rows.push(
        await makeAttendee(m, ids[i]!, {
          personName: `Member ${i + 1}`,
          attendance: i < present ? 'PRESENT' : 'NOT_MARKED',
        }),
      );
    return { m, rows };
  }
  const record = (meetingId: number, body: Record<string, unknown>) =>
    w.c(
      'post',
      `/meetings/${meetingId}/resolutions`,
      { resolutionKind: 'ORDINARY', text: 'Resolved that the painting work is approved.', ...body },
      { headers: idem() },
    );

  it('BR-22-18 / 26 / 27: quorum needed; numbered RES/…; outcome computed by the server (T22-14)', async () => {
    const { m: short } = await liveMeeting(2);
    const r0 = await record(short.id, { votesFor: 2, votesAgainst: 0 });
    expect([r0.status, r0.body.code]).toEqual([422, 'QUORUM_NOT_REACHED']);
    const { m, rows } = await liveMeeting(3);
    const r1 = await record(m.id, {
      votesFor: 2,
      votesAgainst: 1,
      proposerAttendeeId: rows[0]!.id,
      seconderAttendeeId: rows[1]!.id,
    });
    expect(r1.status, JSON.stringify(r1.body)).toBe(201);
    expect(r1.body.data).toMatchObject({
      resolutionNo: 'RES/2026-27/000001',
      meeting: { id: m.id, meetingType: 'COMMITTEE', title: m.title },
      status: 'PASSED',
      votesFor: 2,
      votesAgainst: 1,
      votesAbstain: 0,
      votingPresent: 3,
      voteSource: 'MANUAL',
      proposer: { attendeeId: rows[0]!.id, personName: 'Member 1' },
      seconder: { attendeeId: rows[1]!.id, personName: 'Member 2' },
      isLocked: false,
      version: 1,
    });
    const special = await record(m.id, { resolutionKind: 'SPECIAL', votesFor: 2, votesAgainst: 1 });
    expect(special.body.data).toMatchObject({ resolutionNo: 'RES/2026-27/000002', status: 'PASSED' }); // 6 ≥ 6
    const fail = await record(m.id, {
      resolutionKind: 'SPECIAL',
      votesFor: 1,
      votesAgainst: 1,
      votesAbstain: 1,
    });
    expect(fail.body.data.status).toBe('FAILED');
    const zero = await record(m.id, { votesFor: 0, votesAgainst: 0, votesAbstain: 3 });
    expect(zero.body.data).toMatchObject({ status: 'FAILED', resolutionNo: 'RES/2026-27/000004' });
    expect(await audits('governance.resolution.recorded')).toBe(4);
  });

  it('BR-22-22 / 28: votes above those present; casting vote only on a committee ordinary tie (T22-15, T22-16)', async () => {
    const { m, rows } = await liveMeeting(3);
    const over = await record(m.id, { votesFor: 2, votesAgainst: 1, votesAbstain: 1 });
    expect([over.status, over.body.code]).toEqual([422, 'RESOLUTION_VOTES_INVALID']);
    const tie = await record(m.id, { votesFor: 1, votesAgainst: 1, castingVote: 'FOR' });
    expect(tie.body.data).toMatchObject({
      status: 'PASSED',
      votesFor: 1,
      votesAgainst: 1,
      castingVote: 'FOR',
    });
    const notTie = await record(m.id, { votesFor: 2, votesAgainst: 1, castingVote: 'AGAINST' });
    expect(notTie.body.code).toBe('RESOLUTION_VOTES_INVALID');
    const special = await record(m.id, {
      resolutionKind: 'SPECIAL',
      votesFor: 1,
      votesAgainst: 1,
      castingVote: 'FOR',
    });
    expect(special.body.code).toBe('RESOLUTION_VOTES_INVALID');
    const same = await record(m.id, {
      votesFor: 2,
      votesAgainst: 0,
      proposerAttendeeId: rows[0]!.id,
      seconderAttendeeId: rows[0]!.id,
    });
    expect(same.status).toBe(400);
    const other = await liveMeeting(3);
    const foreign = await record(m.id, {
      votesFor: 2,
      votesAgainst: 0,
      proposerAttendeeId: other.rows[0]!.id,
    });
    expect([foreign.status, foreign.body.code]).toEqual([404, 'ATTENDEE_NOT_FOUND']);
    const closed = await makeMeeting(w.sid, { status: 'CLOSED' });
    expect((await record(closed.id, { votesFor: 1, votesAgainst: 0 })).body.code).toBe('INVALID_STATE');
  });

  it('agenda item: one live resolution per item; the item becomes RESOLVED; again after a withdrawal', async () => {
    const { m } = await liveMeeting(3);
    const item = await makeAgendaItem(m, { seq: 1, requiresResolution: true });
    const r1 = await record(m.id, { agendaItemId: item.id, votesFor: 3, votesAgainst: 0 });
    expect(r1.body.data.agendaItemId).toBe(item.id);
    expect((await AgendaItem.findByPk(item.id))!.outcome).toBe('RESOLVED');
    expect((await record(m.id, { agendaItemId: item.id, votesFor: 3, votesAgainst: 0 })).body.code).toBe(
      'INVALID_STATE',
    );
    const wd = await w.c('post', `/resolutions/${r1.body.data.id}/withdraw`, {
      version: 1,
      reason: 'Recorded against the wrong item',
    });
    expect(wd.body.data).toMatchObject({
      status: 'WITHDRAWN',
      withdrawReason: 'Recorded against the wrong item',
      version: 2,
    });
    expect((await record(m.id, { agendaItemId: item.id, votesFor: 3, votesAgainst: 0 })).status).toBe(201);
    const other = await makeMeeting(w.sid, { status: 'DRAFT' });
    const foreignItem = await makeAgendaItem(other, { seq: 1 });
    expect(
      (await record(m.id, { agendaItemId: foreignItem.id, votesFor: 1, votesAgainst: 0 })).body.code,
    ).toBe('AGENDA_ITEM_NOT_FOUND');
  });

  it('BR-22-29: counts from a CLOSED poll of the same meeting and item (T22-36)', async () => {
    const m = await makeMeeting(w.sid, {
      status: 'IN_PROGRESS',
      meetingType: 'AGM',
      extra: { eligibleCount: 4, quorumRequired: 1 },
    });
    for (const o of w.owners)
      await makeAttendee(m, o.userId, { capacity: 'OWNER', unitId: o.unitId, attendance: 'PRESENT' });
    const item = await makeAgendaItem(m, { seq: 1, requiresResolution: true });
    const mk = (status: 'OPEN' | 'CLOSED') =>
      makePoll(w.sid, {
        status,
        options: ['Yes', 'No', 'Abstain'],
        extra: { meetingId: m.id, agendaItemId: item.id },
      });
    const open = await mk('OPEN');
    const r0 = await record(m.id, { agendaItemId: item.id, voteSource: 'POLL', pollId: open.poll.id });
    expect([r0.status, r0.body.code]).toEqual([422, 'RESOLUTION_POLL_NOT_CLOSED']);
    // uq_polls_agenda: one poll per agenda item, so the open one goes first
    await sequelize.query('DELETE FROM poll_options WHERE pollId = ?', { replacements: [open.poll.id] });
    await sequelize.query('DELETE FROM polls WHERE id = ?', { replacements: [open.poll.id] });
    const { poll, options } = await mk('CLOSED');
    const r1 = await record(m.id, { agendaItemId: item.id, voteSource: 'POLL', pollId: poll.id });
    expect(r1.body.code).toBe('RESOLUTION_VOTES_INVALID'); // no pass option yet
    // the option counters are stale on purpose: 22.3's frozen `finalTally` is what counts
    await sequelize.transaction(async t => {
      await PollOption.update({ isPassOption: true }, { where: { id: options[0]!.id }, transaction: t });
      await PollOption.update({ isAbstain: true }, { where: { id: options[2]!.id }, transaction: t });
      await poll.update(
        {
          finalTally: {
            ballotsCast: 6,
            blankBallots: 0,
            options: [
              { id: options[0]!.id, voteCount: 3 },
              { id: options[1]!.id, voteCount: 1 },
              { id: options[2]!.id, voteCount: 2 },
            ],
          },
        },
        { transaction: t },
      );
    });
    const r2 = await record(m.id, { agendaItemId: item.id, voteSource: 'POLL', pollId: poll.id });
    expect(r2.status, JSON.stringify(r2.body)).toBe(201);
    expect(r2.body.data).toMatchObject({
      voteSource: 'POLL',
      pollId: poll.id,
      votesFor: 3,
      votesAgainst: 1,
      votesAbstain: 2,
      status: 'PASSED',
    });
    const manualOnPoll = await w.c('patch', `/resolutions/${r2.body.data.id}`, { version: 1, votesFor: 4 });
    expect(manualOnPoll.body.code).toBe('RESOLUTION_VOTES_INVALID');
    const noCounts = await record(m.id, {
      voteSource: 'POLL',
      pollId: poll.id,
      votesFor: 1,
      votesAgainst: 0,
    });
    expect(noCounts.status).toBe(400);
  });

  it('BR-22-25 / 31: PATCH recomputes; withdraw; everything locked after approval (RESOLUTION_LOCKED)', async () => {
    const { m } = await liveMeeting(3);
    const r = (await record(m.id, { votesFor: 2, votesAgainst: 1 })).body.data;
    const stale = await w.c('patch', `/resolutions/${r.id}`, { version: 9, votesFor: 1 });
    expect([stale.status, stale.body.code]).toEqual([409, 'STALE_VERSION']);
    const p = await w.c('patch', `/resolutions/${r.id}`, {
      version: 1,
      votesFor: 1,
      votesAgainst: 2,
      text: 'Resolved that the work is not approved.',
    });
    expect(p.status, JSON.stringify(p.body)).toBe(200);
    expect(p.body.data).toMatchObject({
      status: 'FAILED',
      votesFor: 1,
      votesAgainst: 2,
      text: 'Resolved that the work is not approved.',
      version: 2,
    });
    expect(
      (await w.c('patch', `/resolutions/${r.id}`, { version: 2, votesAbstain: 1, votesFor: 2 })).body.code,
    ).toBe('RESOLUTION_VOTES_INVALID');
    const wd = await w.c('post', `/resolutions/${r.id}/withdraw`, {
      version: 2,
      reason: 'Only a passed one can be withdrawn',
    });
    expect(wd.body.code).toBe('INVALID_STATE');
    const passed = (await record(m.id, { votesFor: 3, votesAgainst: 0 })).body.data;
    await Resolution.update({ isLocked: true }, { where: { id: passed.id } });
    for (const [method, path, body] of [
      ['patch', `/resolutions/${passed.id}`, { version: 1, votesFor: 2 }],
      ['post', `/resolutions/${passed.id}/withdraw`, { version: 1, reason: 'Withdrawn after the lock' }],
      ['post', `/resolutions/${passed.id}/link`, { linkedEntityType: 'OTHER', linkedEntityId: 5 }],
    ] as const) {
      const x = await w.c(method, path, body);
      expect([path, x.status, x.body.code]).toEqual([path, 409, 'RESOLUTION_LOCKED']);
    }
    expect(await audits('governance.resolution.updated')).toBe(1);
  });

  it('BR-22-30: link only a PASSED resolution to an existing record; resolutions.linkEntity works after the lock', async () => {
    const { m } = await liveMeeting(3);
    const passed = (await record(m.id, { votesFor: 3, votesAgainst: 0 })).body.data;
    const failed = (await record(m.id, { votesFor: 0, votesAgainst: 3 })).body.data;
    expect(
      (await w.c('post', `/resolutions/${failed.id}/link`, { linkedEntityType: 'OTHER', linkedEntityId: 1 }))
        .body.code,
    ).toBe('INVALID_STATE');
    const missing = await w.c('post', `/resolutions/${passed.id}/link`, {
      linkedEntityType: 'EXPENSE',
      linkedEntityId: 999999,
    });
    expect([missing.status, missing.body.code]).toEqual([404, 'NOT_FOUND']);
    const ok = await w.c('post', `/resolutions/${passed.id}/link`, {
      linkedEntityType: 'OTHER',
      linkedEntityId: 42,
      amountPaise: 1500000,
    });
    expect(ok.body.data).toMatchObject({
      linkedEntityType: 'OTHER',
      linkedEntityId: 42,
      amountPaise: 1500000,
      version: 2,
    });
    // a passed resolution cannot be edited into FAILED while linked
    expect(
      (await w.c('patch', `/resolutions/${passed.id}`, { version: 2, votesFor: 0, votesAgainst: 3 })).body
        .code,
    ).toBe('INVALID_STATE');
    await Resolution.update({ isLocked: true }, { where: { id: passed.id } });
    await sequelize.transaction(t =>
      resolutions.linkEntity(
        w.admin,
        { resolutionNo: passed.resolutionNo, linkedEntityType: 'OTHER', linkedEntityId: 7, amountPaise: 10 },
        t,
      ),
    );
    expect(await Resolution.findByPk(passed.id)).toMatchObject({ linkedEntityId: 7, amountPaise: 10 });
    await expect(
      sequelize.transaction(t =>
        resolutions.linkEntity(
          w.admin,
          { resolutionNo: 'RES/2026-27/999999', linkedEntityType: 'OTHER', linkedEntityId: 7 },
          t,
        ),
      ),
    ).rejects.toMatchObject({ code: 'RESOLUTION_NOT_FOUND' });
    expect(await audits('governance.resolution.linked')).toBe(2);
  });

  it('register: GET /resolutions filters and pages; GET /meetings/:id/resolutions; GET /resolutions/:id', async () => {
    const { m } = await liveMeeting(3);
    const a = (
      await record(m.id, { votesFor: 3, votesAgainst: 0, text: 'Resolved to repaint the building.' })
    ).body.data;
    const b = (await record(m.id, { votesFor: 0, votesAgainst: 3, text: 'Resolved to buy a new lift.' })).body
      .data;
    const older = await makeMeeting(w.sid, { status: 'CLOSED', extra: { financialYear: '2025-26' } });
    await makeResolution(older, { resolutionNo: 'RES/2025-26/000009' });
    const all = await w.c('get', '/resolutions');
    expect(all.body.pagination).toMatchObject({ total: 3, page: 1 });
    expect(all.body.data[0].id).toBeGreaterThan(0);
    const q = (query: Record<string, string>) => w.c('get', '/resolutions', undefined, { query });
    expect((await q({ status: 'FAILED' })).body.data.map((x: { id: number }) => x.id)).toEqual([b.id]);
    expect((await q({ q: 'lift' })).body.data.map((x: { id: number }) => x.id)).toEqual([b.id]);
    expect(
      (await q({ financialYear: '2025-26' })).body.data.map((x: { resolutionNo: string }) => x.resolutionNo),
    ).toEqual(['RES/2025-26/000009']);
    expect(
      (await q({ meetingId: String(m.id), sortBy: 'resolutionNo', sortOrder: 'asc' })).body.data.map(
        (x: { id: number }) => x.id,
      ),
    ).toEqual([a.id, b.id]);
    expect((await q({ limit: '1', page: '2' })).body.pagination).toEqual({
      page: 2,
      limit: 1,
      total: 3,
      totalPages: 3,
    });
    const mine = await w.c('get', `/meetings/${m.id}/resolutions`);
    expect(mine.body.data.map((x: { id: number }) => x.id)).toEqual([a.id, b.id]);
    const one = await w.c('get', `/resolutions/${a.id}`);
    expect(one.body.data).toEqual(mine.body.data[0]);
    // read-only roles: the auditor reads the register, cannot record
    expect((await w.auditor.c('get', `/resolutions/${a.id}`)).status).toBe(200);
    expect(
      (
        await w.auditor.c(
          'post',
          `/meetings/${m.id}/resolutions`,
          { resolutionKind: 'ORDINARY', text: 'Resolved that x is approved.', votesFor: 1, votesAgainst: 0 },
          { headers: idem() },
        )
      ).status,
    ).toBe(403);
  });

  it("T22-01: another society's resolution or meeting is 404; lists never leak", async () => {
    const other = await govWorld();
    const om = await makeMeeting(other.sid, { status: 'IN_PROGRESS', extra: { quorumRequired: 0 } });
    const or = await makeResolution(om, {});
    for (const [method, path, body, code] of [
      ['get', `/resolutions/${or.id}`, undefined, 'RESOLUTION_NOT_FOUND'],
      ['patch', `/resolutions/${or.id}`, { version: 1, votesFor: 1 }, 'RESOLUTION_NOT_FOUND'],
      [
        'post',
        `/resolutions/${or.id}/withdraw`,
        { version: 1, reason: 'Withdrawing another society' },
        'RESOLUTION_NOT_FOUND',
      ],
      [
        'post',
        `/resolutions/${or.id}/link`,
        { linkedEntityType: 'OTHER', linkedEntityId: 1 },
        'RESOLUTION_NOT_FOUND',
      ],
      ['get', `/meetings/${om.id}/resolutions`, undefined, 'MEETING_NOT_FOUND'],
    ] as const) {
      const r = await w.c(method, path, body);
      expect([path, r.status, r.body.code]).toEqual([path, 404, code]);
    }
    const post = await record(om.id, { votesFor: 1, votesAgainst: 0 });
    expect([post.status, post.body.code]).toEqual([404, 'MEETING_NOT_FOUND']);
    expect((await w.c('get', '/resolutions')).body.data).toEqual([]);
  });
});
