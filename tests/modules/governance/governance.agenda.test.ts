import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { AgendaItem, AuditLog, InboxItem, Meeting, Notification, closeDb } from '../../../src/models';
import { drainQueues } from '../../../src/lib/queue';
import { putPlaceholderFile } from '../../../src/modules/society-setup/society-setup.ports';
import { governancePortCalls } from '../../../src/modules/governance/governance.ports';
import { idem, makeSociety } from '../../helpers/access';
import {
  govWorld,
  makeActionItem,
  makeAgendaItem,
  makeAttendee,
  makeMeeting,
  makePoll,
  resetGovernance,
  type GovWorld,
} from '../../helpers/governance';

afterAll(closeDb);

const notified = async (templateKey: string): Promise<number[]> => {
  const [a, b] = await Promise.all([
    InboxItem.findAll({ where: { templateKey }, attributes: ['userId'] }),
    Notification.findAll({ where: { templateKey }, attributes: ['userId'] }),
  ]);
  return [...new Set([...a, ...b].map(x => x.userId).filter((x): x is number => !!x))].sort((x, y) => x - y);
};
const seqs = async (meetingId: number) =>
  (await AgendaItem.findAll({ where: { meetingId, kind: 'AGENDA' }, order: [['seq', 'ASC']] })).map(i => [
    i.seq,
    i.title,
  ]);
const pdf = (sid: number, userId: number, name = 'budget.pdf') =>
  putPlaceholderFile({
    societyId: sid,
    ownerUserId: userId,
    name,
    purpose: 'GOVERNANCE_DOCUMENT',
    contentType: 'application/pdf',
    content: Buffer.from('%PDF-1.4 budget'),
  });

describe('22.1 agenda builder (8.3, BR-22-23, BR-22-24)', () => {
  let w: GovWorld;
  beforeEach(async () => {
    await resetGovernance();
    w = await govWorld('PREMIUM');
  }, 180_000);

  it('POST agenda: append, insert at seq (shifts without clashes), resolution rule, presenter, attachments; GET agenda + action items', async () => {
    const m = await makeMeeting(w.sid);
    const add = (b: Record<string, unknown>) =>
      w.c('post', `/meetings/${m.id}/agenda`, b, { headers: idem() });
    const first = await add({ title: 'Opening remarks' });
    expect(first.status, JSON.stringify(first.body)).toBe(201);
    expect(first.body.data).toMatchObject({
      seq: 1,
      title: 'Opening remarks',
      outcome: 'PENDING',
      addedAfterPublish: false,
      version: 1,
    });
    expect(Object.keys(first.body.data).sort()).toEqual(
      [
        'id',
        'seq',
        'title',
        'description',
        'presenter',
        'notes',
        'outcome',
        'requiresResolution',
        'resolutionKind',
        'draftResolutionText',
        'addedAfterPublish',
        'attachments',
        'durationMinutes',
        'resolution',
        'poll',
        'version',
      ].sort(),
    );
    await add({ title: 'Any other business' });
    const fileId = pdf(w.sid, w.adminId);
    const mid = await add({
      title: 'Approve the <b>budget</b>',
      seq: 2,
      requiresResolution: true,
      resolutionKind: 'ORDINARY',
      draftResolutionText: 'Resolved that the budget is approved.',
      presenterUserId: w.treasurer.userId,
      durationMinutes: 20,
      attachmentFileIds: [fileId],
    });
    expect(mid.status, JSON.stringify(mid.body)).toBe(201);
    expect(mid.body.data).toMatchObject({
      seq: 2,
      title: 'Approve the budget',
      presenter: { id: w.treasurer.userId, name: 'Treasurer' },
      attachments: [{ id: fileId, name: 'budget.pdf', contentType: 'application/pdf' }],
      durationMinutes: 20,
      requiresResolution: true,
    });
    expect(await seqs(m.id)).toEqual([
      [1, 'Opening remarks'],
      [2, 'Approve the budget'],
      [3, 'Any other business'],
    ]);
    expect(governancePortCalls.some(c => c.fn === 'files.link')).toBe(true);
    expect((await add({ title: 'Needs kind', requiresResolution: true })).status).toBe(400);
    const outsider = await add({ title: 'Bad presenter', presenterUserId: w.owners[0]!.userId + 9999 });
    expect([outsider.status, outsider.body.errors?.[0]?.field]).toEqual([400, 'presenterUserId']);
    expect((await add({ title: 'Stolen file', attachmentFileIds: [fileId] })).body.code).toBe(
      'FILE_NOT_LINKABLE',
    );

    await makeActionItem(m, w.secretary.userId, { title: 'Get quotes', dueDate: '2026-12-01' });
    await makeActionItem(m, w.secretary.userId, { title: 'Call the plumber', dueDate: '2026-12-20' });
    const g = await w.c('get', `/meetings/${m.id}/agenda`);
    expect(g.status).toBe(200);
    expect(g.body.data.items.map((i: { seq: number }) => i.seq)).toEqual([1, 2, 3]);
    expect(
      g.body.data.actionItems.map((a: { title: string; overdue: boolean }) => [a.title, a.overdue]),
    ).toEqual([
      ['Get quotes', true],
      ['Call the plumber', false],
    ]);
    expect(g.body.data.actionItems[0]).toMatchObject({
      owner: { id: w.secretary.userId, name: 'Secretary' },
      meeting: { id: m.id },
    });
    expect(await AuditLog.count({ where: { action: 'governance.agenda_item.created' } })).toBe(3);
  });

  it('60 items at most (AGENDA_LIMIT_REACHED); closed meeting refuses structural changes', async () => {
    const m = await makeMeeting(w.sid);
    for (let i = 1; i <= 60; i++) await makeAgendaItem(m, { seq: i });
    const r = await w.c('post', `/meetings/${m.id}/agenda`, { title: 'One too many' }, { headers: idem() });
    expect([r.status, r.body.code]).toEqual([422, 'AGENDA_LIMIT_REACHED']);
    const closed = await makeMeeting(w.sid, { status: 'CLOSED' });
    expect(
      (await w.c('post', `/meetings/${closed.id}/agenda`, { title: 'Late item' }, { headers: idem() })).body
        .code,
    ).toBe('INVALID_STATE');
  });

  it('PATCH: version, resolution fields, notes / outcome only once the meeting runs, MINUTES_LOCKED after approval', async () => {
    const m = await makeMeeting(w.sid);
    const item = await makeAgendaItem(m, { seq: 1, requiresResolution: true });
    expect(
      (await w.c('patch', `/meetings/${m.id}/agenda/${item.id}`, { version: 5, title: 'Xyz abc' })).body.code,
    ).toBe('STALE_VERSION');
    const r = await w.c('patch', `/meetings/${m.id}/agenda/${item.id}`, {
      version: 1,
      requiresResolution: false,
      title: 'Just a discussion',
    });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body.data).toMatchObject({
      requiresResolution: false,
      resolutionKind: null,
      draftResolutionText: null,
      version: 2,
      addedAfterPublish: false,
    });
    expect(
      (await w.c('patch', `/meetings/${m.id}/agenda/${item.id}`, { version: 2, requiresResolution: true }))
        .status,
    ).toBe(400);
    expect(
      (await w.c('patch', `/meetings/${m.id}/agenda/${item.id}`, { version: 2, notes: 'Discussed' })).body
        .code,
    ).toBe('INVALID_STATE');
    expect((await Meeting.findByPk(m.id))!.agendaRevision).toBe(0); // draft edits are not corrigenda

    const running = await makeMeeting(w.sid, { status: 'IN_PROGRESS' });
    const ri = await makeAgendaItem(running, { seq: 1 });
    const n1 = await w.c('patch', `/meetings/${running.id}/agenda/${ri.id}`, {
      version: 1,
      notes: 'Members agreed.',
      outcome: 'DISCUSSED',
    });
    expect(n1.body.data).toMatchObject({ notes: 'Members agreed.', outcome: 'DISCUSSED', version: 2 });
    expect(
      (await w.c('patch', `/meetings/${running.id}/agenda/${ri.id}`, { version: 2, title: 'Changed title' }))
        .body.code,
    ).toBe('INVALID_STATE');
    expect(
      (await w.c('patch', `/meetings/${running.id}/agenda/${ri.id}`, { version: 2, outcome: 'BOGUS' }))
        .status,
    ).toBe(400);

    const locked = await makeMeeting(w.sid, { status: 'CLOSED', extra: { minutesStatus: 'APPROVED' } });
    const li = await makeAgendaItem(locked, { seq: 1 });
    expect(
      (await w.c('patch', `/meetings/${locked.id}/agenda/${li.id}`, { version: 1, notes: 'Late note' })).body
        .code,
    ).toBe('MINUTES_LOCKED');
    const closedOpen = await makeMeeting(w.sid, { status: 'CLOSED' });
    const ci = await makeAgendaItem(closedOpen, { seq: 1 });
    expect(
      (await w.c('patch', `/meetings/${closedOpen.id}/agenda/${ci.id}`, { version: 1, outcome: 'DEFERRED' }))
        .status,
    ).toBe(200);
    // committee members (create, no edit) cannot patch
    expect(
      (await w.committee.c('patch', `/meetings/${m.id}/agenda/${item.id}`, { version: 2, title: 'Xyz abcd' }))
        .status,
    ).toBe(403);
  });

  it('DELETE renumbers; reorder rewrites seq (all live items exactly once); a live poll blocks delete', async () => {
    const m = await makeMeeting(w.sid);
    const a = await makeAgendaItem(m, { seq: 1, title: 'A item' });
    const b = await makeAgendaItem(m, { seq: 2, title: 'B item' });
    const c = await makeAgendaItem(m, { seq: 3, title: 'C item' });
    expect((await w.c('delete', `/meetings/${m.id}/agenda/${a.id}`, { version: 1 })).status).toBe(204);
    expect(await seqs(m.id)).toEqual([
      [1, 'B item'],
      [2, 'C item'],
    ]);
    expect((await w.c('delete', `/meetings/${m.id}/agenda/${a.id}`, { version: 2 })).body.code).toBe(
      'AGENDA_ITEM_NOT_FOUND',
    );
    const bad = await w.c('post', `/meetings/${m.id}/agenda/reorder`, { itemIds: [c.id] });
    expect(bad.status).toBe(400);
    expect((await w.c('post', `/meetings/${m.id}/agenda/reorder`, { itemIds: [c.id, a.id] })).status).toBe(
      400,
    );
    const r = await w.c('post', `/meetings/${m.id}/agenda/reorder`, { itemIds: [c.id, b.id] });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body.data.items.map((i: { id: number; seq: number }) => [i.id, i.seq])).toEqual([
      [c.id, 1],
      [b.id, 2],
    ]);
    expect(await AuditLog.count({ where: { action: 'governance.agenda_item.reordered' } })).toBe(1);

    const { poll } = await makePoll(w.sid, {
      status: 'SCHEDULED',
      extra: { meetingId: m.id, agendaItemId: b.id },
    });
    const del = await w.c('delete', `/meetings/${m.id}/agenda/${b.id}`, {
      version: r.body.data.items[1].version,
    });
    expect(del.body.code).toBe('INVALID_STATE');
    const g = await w.c('get', `/meetings/${m.id}/agenda`);
    expect(g.body.data.items[1].poll).toEqual({ id: poll.id, status: 'SCHEDULED' });
  });

  it('apply-template: AGM drafts with an empty agenda only', async () => {
    const agm = await makeMeeting(w.sid, { meetingType: 'AGM' });
    const r = await w.c('post', `/meetings/${agm.id}/agenda/apply-template`, {});
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body.data.items).toHaveLength(7);
    expect(r.body.data.items[1]).toMatchObject({
      seq: 2,
      requiresResolution: true,
      resolutionKind: 'ORDINARY',
    });
    expect((await Meeting.findByPk(agm.id))!.agendaTemplate).toBe('AGM_STANDARD');
    expect((await w.c('post', `/meetings/${agm.id}/agenda/apply-template`, {})).body.code).toBe(
      'INVALID_STATE',
    );
    const cm = await makeMeeting(w.sid);
    expect((await w.c('post', `/meetings/${cm.id}/agenda/apply-template`, {})).body.code).toBe(
      'INVALID_STATE',
    );
  });
});

describe('22.1 agenda after publish: corrigendum (BR-22-7, T22-08)', () => {
  let w: GovWorld;
  beforeEach(async () => {
    await resetGovernance();
    w = await govWorld('PREMIUM');
  }, 180_000);

  it('AGM with notice days left: add → addedAfterPublish, revision + 1, corrigendum to invitees, notice re-rendered', async () => {
    const agm = await makeMeeting(w.sid, {
      meetingType: 'AGM',
      status: 'PUBLISHED',
      scheduledStartAt: new Date('2027-01-10T04:30:00Z'),
      extra: { noticeDaysRequired: 14 },
    });
    await makeAgendaItem(agm, { seq: 1 });
    await makeAttendee(agm, w.owners[0]!.userId, { capacity: 'OWNER', unitId: w.owners[0]!.unitId });
    await makeAttendee(agm, w.secretary.userId, { capacity: 'INVITEE', hasVote: false });
    const r = await w.c(
      'post',
      `/meetings/${agm.id}/agenda`,
      { title: 'Approve the new parking policy' },
      { headers: idem() },
    );
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    expect(r.body.data).toMatchObject({ seq: 2, addedAfterPublish: true });
    const m1 = (await Meeting.findByPk(agm.id))!;
    expect([m1.agendaRevision, m1.version]).toEqual([1, 2]);
    expect(await notified('governance.meeting_corrigendum')).toEqual(
      [w.owners[0]!.userId, w.secretary.userId].sort((a, b) => a - b),
    );
    expect(
      await AuditLog.count({
        where: { action: 'governance.meeting.corrigendum_issued', entityId: String(agm.id) },
      }),
    ).toBe(1);
    await drainQueues();
    expect(governancePortCalls.filter(c => c.fn === 'renderer.noticePdf')).toHaveLength(1);
    expect((await Meeting.findByPk(agm.id))!.noticeDocumentId).toBeTruthy();
  });

  it('AGM inside the notice window: add / re-word refused (AGENDA_AMENDMENT_TOO_LATE); delete and a presenter change still allowed', async () => {
    const agm = await makeMeeting(w.sid, {
      meetingType: 'AGM',
      status: 'PUBLISHED',
      scheduledStartAt: new Date('2026-12-17T04:30:00Z'),
      extra: { noticeDaysRequired: 14 },
    });
    const a = await makeAgendaItem(agm, { seq: 1 });
    const b = await makeAgendaItem(agm, { seq: 2 });
    const add = await w.c(
      'post',
      `/meetings/${agm.id}/agenda`,
      { title: 'Late addition' },
      { headers: idem() },
    );
    expect([add.status, add.body.code]).toEqual([422, 'AGENDA_AMENDMENT_TOO_LATE']);
    expect(
      (await w.c('patch', `/meetings/${agm.id}/agenda/${a.id}`, { version: 1, title: 'Re-worded' })).body
        .code,
    ).toBe('AGENDA_AMENDMENT_TOO_LATE');
    const p = await w.c('patch', `/meetings/${agm.id}/agenda/${a.id}`, {
      version: 1,
      presenterUserId: w.secretary.userId,
    });
    expect(p.body.data).toMatchObject({ addedAfterPublish: true, presenter: { id: w.secretary.userId } });
    expect((await w.c('delete', `/meetings/${agm.id}/agenda/${b.id}`, { version: 1 })).status).toBe(204);
    expect((await Meeting.findByPk(agm.id))!.agendaRevision).toBe(2);
    // a committee meeting has no such window
    const cm = await makeMeeting(w.sid, {
      status: 'PUBLISHED',
      scheduledStartAt: new Date('2026-12-08T13:30:00Z'),
    });
    await makeAgendaItem(cm, { seq: 1 });
    expect(
      (await w.c('post', `/meetings/${cm.id}/agenda`, { title: 'Short notice item' }, { headers: idem() }))
        .status,
    ).toBe(201);
    // after the start nothing structural changes
    const started = await makeMeeting(w.sid, {
      status: 'PUBLISHED',
      scheduledStartAt: new Date('2026-12-07T04:00:00Z'),
    });
    expect(
      (await w.c('post', `/meetings/${started.id}/agenda`, { title: 'Too late now' }, { headers: idem() }))
        .body.code,
    ).toBe('INVALID_STATE');
  });

  it("another meeting's item is AGENDA_ITEM_NOT_FOUND; another society's meeting is MEETING_NOT_FOUND", async () => {
    const m1 = await makeMeeting(w.sid);
    const m2 = await makeMeeting(w.sid);
    const i2 = await makeAgendaItem(m2, { seq: 1 });
    expect(
      (await w.c('patch', `/meetings/${m1.id}/agenda/${i2.id}`, { version: 1, title: 'Moved' })).body.code,
    ).toBe('AGENDA_ITEM_NOT_FOUND');
    expect((await w.c('delete', `/meetings/${m1.id}/agenda/${i2.id}`, { version: 1 })).body.code).toBe(
      'AGENDA_ITEM_NOT_FOUND',
    );
    const other = await makeSociety('Elsewhere CHS');
    const om = await makeMeeting(other.id!);
    expect((await w.c('get', `/meetings/${om.id}/agenda`)).body.code).toBe('MEETING_NOT_FOUND');
  });
});
