import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { AgendaItem, AuditLog, closeDb, InboxItem, Notification } from '../../../src/models';
import { setNow } from '../../../src/lib/clock';
import { JOBS } from '../../../src/modules/governance/governance.constants';
import { runGovernanceJob } from '../../../src/modules/governance/governance.jobs';
import { idem } from '../../helpers/access';
import { makeUser } from '../../helpers/auth';
import {
  govWorld,
  makeActionItem,
  makeAgendaItem,
  makeMeeting,
  resetGovernance,
  type GovWorld,
} from '../../helpers/governance';

afterAll(closeDb);

const audits = (action: string) => AuditLog.count({ where: { action } });
const sent = async (templateKey: string): Promise<number> =>
  (await InboxItem.count({ where: { templateKey } })) ||
  (await Notification.count({ where: { templateKey } }));
const recipients = async (templateKey: string): Promise<number[]> => {
  const [a, b] = await Promise.all([
    InboxItem.findAll({ where: { templateKey }, attributes: ['userId'] }),
    Notification.findAll({ where: { templateKey }, attributes: ['userId'] }),
  ]);
  return [...new Set([...a, ...b].map(x => x.userId).filter((x): x is number => !!x))].sort((x, y) => x - y);
};

describe('module 22 part 22.2: action items (BR-22-39, BR-22-40)', () => {
  let w: GovWorld;
  beforeEach(async () => {
    await resetGovernance();
    w = await govWorld();
  });
  const create = (meetingId: number, body: Record<string, unknown>) =>
    w.c(
      'post',
      `/meetings/${meetingId}/action-items`,
      { title: 'Get three painting quotes', dueDate: '2026-12-21', ...body },
      { headers: idem() },
    );

  it('BR-22-39 create: meeting started, owner an active member, due date from today to +730 days (T22-20)', async () => {
    const draft = await makeMeeting(w.sid, { status: 'PUBLISHED' });
    expect((await create(draft.id, { ownerUserId: w.secretary.userId })).body.code).toBe('INVALID_STATE');
    const m = await makeMeeting(w.sid, { status: 'IN_PROGRESS' });
    const stranger = await makeUser({ name: 'Not a member' });
    const bad = await create(m.id, { ownerUserId: stranger.id });
    expect([bad.status, bad.body.code]).toEqual([422, 'ACTION_OWNER_INVALID']);
    const past = await create(m.id, { ownerUserId: w.secretary.userId, dueDate: '2026-12-06' });
    expect([past.status, past.body.code]).toEqual([422, 'ACTION_DUE_PAST']);
    expect((await create(m.id, { ownerUserId: w.secretary.userId, dueDate: '2028-12-07' })).status).toBe(400);
    const item = await makeAgendaItem(m, { seq: 1 });
    const other = await makeMeeting(w.sid, { status: 'IN_PROGRESS' });
    const foreignItem = await makeAgendaItem(other, { seq: 1 });
    expect(
      (await create(m.id, { ownerUserId: w.secretary.userId, parentItemId: foreignItem.id })).body.code,
    ).toBe('AGENDA_ITEM_NOT_FOUND');
    const r = await create(m.id, {
      ownerUserId: w.secretary.userId,
      parentItemId: item.id,
      dueDate: '2026-12-07',
    });
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    expect(r.body.data).toMatchObject({
      meeting: { id: m.id, meetingNo: m.meetingNo, title: m.title },
      parentItemId: item.id,
      title: 'Get three painting quotes',
      owner: { id: w.secretary.userId, name: 'Secretary' },
      dueDate: '2026-12-07',
      actionStatus: 'OPEN',
      overdue: false,
      completedAt: null,
      version: 1,
    });
    expect(await audits('governance.action_item.created')).toBe(1);
    expect(await recipients('governance.action_item_assigned')).toEqual([w.secretary.userId]);
    // after the minutes lock action items can still be added
    const approved = await makeMeeting(w.sid, { status: 'CLOSED', extra: { minutesStatus: 'APPROVED' } });
    expect((await create(approved.id, { ownerUserId: w.treasurer.userId })).status).toBe(201);
  });

  it('6.4 flow: owner completes; editor cancels / reopens; DONE and CANCELLED are closed (D17)', async () => {
    const m = await makeMeeting(w.sid, { status: 'CLOSED' });
    const a = await makeActionItem(m, w.treasurer.userId);
    const b = await makeActionItem(m, w.treasurer.userId);
    // the auditor (view only, not the owner) cannot complete; the owner can
    const no = await w.auditor.c('post', `/action-items/${a.id}/complete`, { version: 1 });
    expect([no.status, no.body.code]).toEqual([403, 'PERMISSION_DENIED']);
    const stale = await w.treasurer.c('post', `/action-items/${a.id}/complete`, { version: 7 });
    expect(stale.body.code).toBe('STALE_VERSION');
    const done = await w.treasurer.c('post', `/action-items/${a.id}/complete`, {
      version: 1,
      completionNote: 'Quotes received',
    });
    expect(done.status, JSON.stringify(done.body)).toBe(200);
    expect(done.body.data).toMatchObject({
      actionStatus: 'DONE',
      completionNote: 'Quotes received',
      completedAt: '2026-12-07T04:30:00.000Z',
      version: 2,
    });
    expect((await w.treasurer.c('post', `/action-items/${a.id}/complete`, { version: 2 })).body.code).toBe(
      'ACTION_ITEM_CLOSED',
    );
    // owner without edit cannot reopen or cancel
    expect((await w.treasurer.c('post', `/action-items/${a.id}/reopen`, {})).status).toBe(403);
    const re = await w.c('post', `/action-items/${a.id}/reopen`, {});
    expect(re.body.data).toMatchObject({ actionStatus: 'OPEN', completedAt: null, version: 3 });
    expect((await w.c('post', `/action-items/${b.id}/reopen`, {})).body.code).toBe('INVALID_STATE');
    expect(
      (await w.treasurer.c('post', `/action-items/${b.id}/cancel`, { reason: 'No longer needed now' }))
        .status,
    ).toBe(403);
    const c = await w.c('post', `/action-items/${b.id}/cancel`, { reason: 'No longer needed now' });
    expect(c.body.data).toMatchObject({ actionStatus: 'CANCELLED', cancelReason: 'No longer needed now' });
    expect((await w.c('post', `/action-items/${b.id}/reopen`, {})).body.code).toBe('ACTION_ITEM_CLOSED');
    expect(
      (await w.c('patch', `/action-items/${b.id}`, { version: 2, title: 'Changed title' })).body.code,
    ).toBe('ACTION_ITEM_CLOSED');
    expect(await audits('governance.action_item.completed')).toBe(1);
    expect(await audits('governance.action_item.reopened')).toBe(1);
    expect(await audits('governance.action_item.cancelled')).toBe(1);
  });

  it('PATCH: title, owner (notified), due date, a progress note moves OPEN to IN_PROGRESS', async () => {
    const m = await makeMeeting(w.sid, { status: 'CLOSED' });
    const a = await makeActionItem(m, w.treasurer.userId, { extra: { lastReminderOn: '2026-12-05' } });
    const p = await w.c('patch', `/action-items/${a.id}`, {
      version: 1,
      title: 'Collect four quotes',
      ownerUserId: w.committee.userId,
      dueDate: '2026-12-31',
      note: 'Two quotes in hand',
    });
    expect(p.status, JSON.stringify(p.body)).toBe(200);
    expect(p.body.data).toMatchObject({
      title: 'Collect four quotes',
      owner: { id: w.committee.userId },
      dueDate: '2026-12-31',
      actionStatus: 'IN_PROGRESS',
      completionNote: 'Two quotes in hand',
      version: 2,
    });
    expect((await AgendaItem.findByPk(a.id))!.lastReminderOn).toBeNull();
    expect(await recipients('governance.action_item_assigned')).toEqual([w.committee.userId]);
    expect(
      (await w.c('patch', `/action-items/${a.id}`, { version: 2, dueDate: '2026-12-01' })).body.code,
    ).toBe('ACTION_DUE_PAST');
    expect(
      (await w.treasurer.c('patch', `/action-items/${a.id}`, { version: 2, title: 'By the treasurer' }))
        .status,
    ).toBe(403); // the treasurer is no longer the owner and has no edit
  });

  it('BR-22-39 owner without edit: a progress note moves OPEN to IN_PROGRESS; other fields and non-owners are 403 (D17)', async () => {
    const m = await makeMeeting(w.sid, { status: 'CLOSED' });
    const a = await makeActionItem(m, w.treasurer.userId);
    const url = `/action-items/${a.id}`;
    // the owner (treasurer: view, no edit) cannot touch title, owner or due date
    for (const extra of [
      { title: 'Owner renames it' },
      { ownerUserId: w.committee.userId },
      { dueDate: '2026-12-31' },
    ]) {
      const r = await w.treasurer.c('patch', url, { version: 1, note: 'Started', ...extra });
      expect([Object.keys(extra)[0], r.status, r.body.code]).toEqual([
        Object.keys(extra)[0],
        403,
        'PERMISSION_DENIED',
      ]);
    }
    // a non-owner without edit (auditor) is refused even for a note
    const no = await w.auditor.c('patch', url, { version: 1, note: 'Not my item' });
    expect([no.status, no.body.code]).toEqual([403, 'PERMISSION_DENIED']);
    // a resident (no governance.meetings.view) is refused at the route
    expect((await w.owners[0]!.c('patch', url, { version: 1, note: 'x' })).status).toBe(403);
    expect((await AgendaItem.findByPk(a.id))!.version).toBe(1);
    // optimistic locking still applies to the owner
    expect((await w.treasurer.c('patch', url, { version: 9, note: 'Started' })).body.code).toBe(
      'STALE_VERSION',
    );
    const p = await w.treasurer.c('patch', url, { version: 1, note: 'Two quotes in hand' });
    expect(p.status, JSON.stringify(p.body)).toBe(200);
    expect(p.body.data).toMatchObject({
      title: a.title,
      owner: { id: w.treasurer.userId },
      actionStatus: 'IN_PROGRESS',
      completionNote: 'Two quotes in hand',
      version: 2,
    });
    expect(await audits('governance.action_item.updated')).toBe(1);
    // `status: 'IN_PROGRESS'` without a note (FE "Start") also works for the owner
    const b = await makeActionItem(m, w.treasurer.userId);
    const st = await w.treasurer.c('patch', `/action-items/${b.id}`, { version: 1, status: 'IN_PROGRESS' });
    expect(st.body.data).toMatchObject({ actionStatus: 'IN_PROGRESS', completionNote: null, version: 2 });
    expect(
      (await w.treasurer.c('patch', `/action-items/${b.id}`, { version: 2, status: 'DONE' })).status,
    ).toBe(400);
    // the owner then completes it (IN_PROGRESS → DONE) and cannot patch a closed item
    const done = await w.treasurer.c('post', `${url}/complete`, { version: 2 });
    expect(done.body.data).toMatchObject({ actionStatus: 'DONE', version: 3 });
    expect((await w.treasurer.c('patch', url, { version: 3, note: 'More' })).body.code).toBe(
      'ACTION_ITEM_CLOSED',
    );
  });

  it('lists: GET /action-items filters (status, owner, meeting, overdue) and GET /me/action-items for the owner', async () => {
    const m1 = await makeMeeting(w.sid, { status: 'CLOSED' });
    const m2 = await makeMeeting(w.sid, { status: 'CLOSED' });
    const late = await makeActionItem(m1, w.secretary.userId, { dueDate: '2026-12-01' });
    const soon = await makeActionItem(m1, w.secretary.userId, { dueDate: '2026-12-10' });
    const done = await makeActionItem(m2, w.treasurer.userId, {
      dueDate: '2026-11-01',
      actionStatus: 'DONE',
    });
    const ownerOnly = await makeActionItem(m2, w.owners[0]!.userId, { dueDate: '2026-12-15' });
    const ids = (r: { body: { data: { id: number }[] } }) => r.body.data.map(x => x.id);
    const all = await w.c('get', '/action-items');
    expect(ids(all)).toEqual([done.id, late.id, soon.id, ownerOnly.id]);
    expect(all.body.data.find((x: { id: number }) => x.id === late.id).overdue).toBe(true);
    expect(all.body.data.find((x: { id: number }) => x.id === done.id).overdue).toBe(false);
    const q = (query: Record<string, string>) => w.c('get', '/action-items', undefined, { query });
    expect(ids(await q({ overdue: 'true' }))).toEqual([late.id]);
    expect(ids(await q({ overdue: 'false' }))).toEqual([done.id, soon.id, ownerOnly.id]);
    expect(ids(await q({ status: 'DONE' }))).toEqual([done.id]);
    expect(
      ids(await q({ ownerUserId: String(w.secretary.userId), sortBy: 'dueDate', sortOrder: 'desc' })),
    ).toEqual([soon.id, late.id]);
    expect(ids(await q({ meetingId: String(m2.id) }))).toEqual([done.id, ownerOnly.id]);
    const mine = await w.owners[0]!.c('get', '/me/action-items');
    expect(mine.status, JSON.stringify(mine.body)).toBe(200);
    expect(ids(mine)).toEqual([ownerOnly.id]);
    expect(mine.body.pagination).toMatchObject({ total: 1 });
    // the resident owner cannot reach the admin list
    expect((await w.owners[0]!.c('get', '/action-items')).status).toBe(403);
  });

  it('action-reminders job: due, weekly overdue, escalation once (BR-22-40, T22-21)', async () => {
    const m = await makeMeeting(w.sid, { status: 'CLOSED' });
    const due = await makeActionItem(m, w.secretary.userId, { dueDate: '2026-12-09' }); // in 2 days
    const late = await makeActionItem(m, w.treasurer.userId, { dueDate: '2026-11-30' }); // 7 days late
    await makeActionItem(m, w.treasurer.userId, { dueDate: '2026-11-01', actionStatus: 'DONE' });
    await runGovernanceJob(JOBS.actionReminders, { societyId: w.sid });
    await runGovernanceJob(JOBS.actionReminders, { societyId: w.sid });
    expect(await recipients('governance.action_item_due')).toEqual([w.secretary.userId]);
    expect(await sent('governance.action_item_due')).toBe(1);
    expect(await recipients('governance.action_item_overdue')).toEqual([w.treasurer.userId]);
    expect(await sent('governance.action_item_overdue')).toBe(1);
    const esc = await recipients('governance.action_item_escalated');
    expect(esc).toEqual(expect.arrayContaining([w.adminId, w.secretary.userId]));
    const escCount = await sent('governance.action_item_escalated');
    expect(await audits('governance.action_item.escalated')).toBe(1);
    expect((await AgendaItem.findByPk(due.id))!.lastReminderOn).toBe('2026-12-07');
    expect((await AgendaItem.findByPk(late.id))!.lastOverdueNoticeOn).toBe('2026-12-07');
    // six days later: no new overdue notice; seven days later: one more; never a second escalation
    setNow('2026-12-13T04:30:00Z');
    await runGovernanceJob(JOBS.actionReminders, { societyId: w.sid });
    expect(await sent('governance.action_item_overdue')).toBe(2); // the "due" item is now overdue too (first notice)
    setNow('2026-12-14T04:30:00Z');
    await runGovernanceJob(JOBS.actionReminders, { societyId: w.sid });
    expect(await sent('governance.action_item_overdue')).toBe(3);
    expect(await sent('governance.action_item_escalated')).toBe(escCount);
  });

  it("T22-01: another society's action item or meeting is 404", async () => {
    const other = await govWorld();
    const om = await makeMeeting(other.sid, { status: 'CLOSED' });
    const oa = await makeActionItem(om, other.secretary.userId);
    const post = await create(om.id, { ownerUserId: w.secretary.userId });
    expect([post.status, post.body.code]).toEqual([404, 'MEETING_NOT_FOUND']);
    for (const [method, path, body] of [
      ['patch', `/action-items/${oa.id}`, { version: 1, title: 'Not mine' }],
      ['post', `/action-items/${oa.id}/complete`, { version: 1 }],
      ['post', `/action-items/${oa.id}/cancel`, { reason: 'Not mine to cancel' }],
      ['post', `/action-items/${oa.id}/reopen`, {}],
    ] as const) {
      const r = await w.c(method, path, body);
      expect([path, r.status, r.body.code]).toEqual([path, 404, 'ACTION_ITEM_NOT_FOUND']);
    }
    // an agenda item id is not an action item
    const m = await makeMeeting(w.sid, { status: 'CLOSED' });
    const ag = await makeAgendaItem(m, { seq: 1 });
    expect((await w.c('post', `/action-items/${ag.id}/reopen`, {})).body.code).toBe('ACTION_ITEM_NOT_FOUND');
    expect((await w.c('get', '/action-items')).body.data).toEqual([]);
  });
});
