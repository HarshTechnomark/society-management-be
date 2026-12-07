import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  AuditLog,
  InboxItem,
  Meeting,
  MeetingAttendee,
  Notice,
  Notification,
  closeDb,
} from '../../../src/models';
import { setNow } from '../../../src/lib/clock';
import { drainQueues } from '../../../src/lib/queue';
import { committee } from '../../../src/modules/committee/committee.public';
import { governancePortCalls } from '../../../src/modules/governance/governance.ports';
import {
  agmDueFor,
  meetingRemindersFor,
  renderNoticeFor,
} from '../../../src/modules/governance/governance.meetings.jobs';
import { runGovernanceJob } from '../../../src/modules/governance/governance.jobs';
import { JOBS } from '../../../src/modules/governance/governance.constants';
import { setSetting } from '../../helpers/committee';
import { residentUser } from '../../helpers/residents';
import {
  govWorld,
  makeAgendaItem,
  makeAttendee,
  makeMeeting,
  resetGovernance,
  type GovWorld,
} from '../../helpers/governance';

afterAll(closeDb);
afterEach(() => vi.restoreAllMocks());

const notified = async (templateKey: string): Promise<number[]> => {
  const [a, b] = await Promise.all([
    InboxItem.findAll({ where: { templateKey }, attributes: ['userId'] }),
    Notification.findAll({ where: { templateKey }, attributes: ['userId'] }),
  ]);
  return [...new Set([...a, ...b].map(x => x.userId).filter((x): x is number => !!x))].sort((x, y) => x - y);
};
const inbox = (templateKey: string) => InboxItem.count({ where: { templateKey } });
const ist = (ymd: string, time = '19:00') => new Date(`${ymd}T${time}:00+05:30`);
const sorted = (a: number[]) => [...a].sort((x, y) => x - y);

describe('22.1 notice period engine and publish (BR-22-2..6, T22-05..07)', () => {
  let w: GovWorld;
  beforeEach(async () => {
    await resetGovernance();
    w = await govWorld('PREMIUM');
  }, 180_000);

  it('T22-05 AGM: 13 clear days → NOTICE_PERIOD_TOO_SHORT with the earliest date; 14 → published to every owner via module 16', async () => {
    const early = await makeMeeting(w.sid, {
      meetingType: 'AGM',
      scheduledStartAt: ist('2026-12-21', '10:00'),
    });
    await makeAgendaItem(early, { seq: 1 });
    const r1 = await w.c('post', `/meetings/${early.id}/publish`, { version: 1 });
    expect([r1.status, r1.body.code, r1.body.errors?.[0]?.earliestDate]).toEqual([
      422,
      'NOTICE_PERIOD_TOO_SHORT',
      '2026-12-22',
    ]);
    const sn = await w.c('post', `/meetings/${early.id}/publish`, {
      version: 1,
      shortNoticeReason: 'Members asked for it urgently',
    });
    expect(sn.body.code).toBe('SHORT_NOTICE_NOT_ALLOWED'); // never for an AGM (BR-22-3)
    expect((await Meeting.findByPk(early.id))!.meetingNo).toBeNull();

    const agm = await makeMeeting(w.sid, {
      meetingType: 'AGM',
      scheduledStartAt: ist('2026-12-22', '10:00'),
    });
    await makeAgendaItem(agm, { seq: 1, title: 'Adopt the accounts', requiresResolution: true });
    await makeAttendee(agm, w.auditor.userId, { capacity: 'AUDITOR', hasVote: false });
    const r = await w.c('post', `/meetings/${agm.id}/publish`, { version: 1 });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body.message).toBe('Notice issued');
    expect(r.body.data).toMatchObject({
      status: 'PUBLISHED',
      meetingNo: 'MTG/2026-27/000001',
      noticeDaysRequired: 14,
      shortNoticeReason: null,
      earliestValidDate: null,
      inviteeCount: 5,
      version: 2,
    });
    expect(r.body.data.noticePublishedAt).toBe('2026-12-07T04:30:00.000Z');
    const rows = await MeetingAttendee.findAll({ where: { meetingId: agm.id }, order: [['id', 'ASC']] });
    expect(rows.filter(a => a.capacity === 'OWNER').map(a => [a.userId, a.unitId, !!a.hasVote])).toEqual(
      w.owners.map(o => [o.userId, o.unitId, true]),
    );
    expect(rows.find(a => a.userId === w.auditor.userId)!.capacity).toBe('AUDITOR');
    const m = (await Meeting.findByPk(agm.id))!;
    expect(m.quorumRule).toEqual({ rule: 'LOWER_OF', fractionBp: 3333, fixed: 20 });
    const notice = await Notice.findOne({ where: { sourceRefType: 'meeting', sourceRefId: agm.id } });
    expect(notice).not.toBeNull();
    expect(notice!).toMatchObject({
      kind: 'SYSTEM',
      category: 'GOVERNANCE',
      status: 'PUBLISHED',
      audienceRelation: 'OWNERS',
      requiresAck: false,
    });
    expect(notice!.body).toContain('Adopt the accounts');
    expect(m.noticeId).toBe(notice!.id);
    expect(await notified('governance.meeting_notice')).toEqual([]); // general meetings go through the system notice
    expect(
      await AuditLog.count({ where: { action: 'governance.meeting.published', entityId: String(agm.id) } }),
    ).toBe(1);

    // render-notice ran from the queue: PDF, file linked to the meeting, module 23 document
    await drainQueues();
    const after = (await Meeting.findByPk(agm.id))!;
    expect(after.noticeDocumentId).toBeTruthy();
    expect(governancePortCalls.find(c => c.fn === 'documents.fileFromSource')!.input).toMatchObject({
      sourceType: 'MEETING_NOTICE',
      sourceId: agm.id,
      visibility: 'MEMBERS',
      category: 'GOVERNANCE',
    });
    const mine = await w.owners[0]!.c('get', `/me/meetings/${agm.id}`);
    expect(mine.body.data.notice.documentId).toBe(after.noticeDocumentId);
    expect(mine.body.data.notice.downloadUrl).toMatch(/^\/api\/v1\/dev\/files\/\d+$/);

    // gapless numbering: a second published meeting takes the next number; the refused ones took none
    vi.spyOn(committee, 'listSeatedUserIds').mockResolvedValue([w.secretary.userId]);
    const cm = await makeMeeting(w.sid, { scheduledStartAt: ist('2026-12-15') });
    await makeAgendaItem(cm, { seq: 1 });
    expect((await w.c('post', `/meetings/${cm.id}/publish`, { version: 1 })).body.data.meetingNo).toBe(
      'MTG/2026-27/000002',
    );
  });

  it('T22-06 committee short notice: refused without the setting; with it and a reason, published and audited; tenants when allowed', async () => {
    vi.spyOn(committee, 'listSeatedUserIds').mockResolvedValue([w.secretary.userId, w.committee.userId]);
    const m = await makeMeeting(w.sid, { scheduledStartAt: ist('2026-12-09') });
    await makeAgendaItem(m, { seq: 1 });
    const r1 = await w.c('post', `/meetings/${m.id}/publish`, { version: 1 });
    expect([r1.body.code, r1.body.errors[0].earliestDate]).toEqual(['NOTICE_PERIOD_TOO_SHORT', '2026-12-11']);
    const reason = 'Urgent lift repair needs approval';
    expect(
      (await w.c('post', `/meetings/${m.id}/publish`, { version: 1, shortNoticeReason: reason })).body.code,
    ).toBe('SHORT_NOTICE_NOT_ALLOWED');
    expect(
      (await w.c('post', `/meetings/${m.id}/publish`, { version: 1, shortNoticeReason: 'too short' })).status,
    ).toBe(400);
    await setSetting(w.sid, 'governance.shortNoticeCommittee', true);
    const r = await w.c('post', `/meetings/${m.id}/publish`, { version: 1, shortNoticeReason: reason });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body.data).toMatchObject({ shortNoticeReason: reason, noticeDaysRequired: 3, inviteeCount: 2 });
    const audit = await AuditLog.findOne({
      where: { action: 'governance.meeting.published', entityId: String(m.id) },
    });
    expect(audit!.reason).toBe(reason);
    expect(await notified('governance.meeting_notice')).toEqual(
      sorted([w.secretary.userId, w.committee.userId]),
    );
    const item = await InboxItem.findOne({
      where: { templateKey: 'governance.meeting_notice', userId: w.secretary.userId },
    });
    expect(JSON.stringify(item!.get({ plain: true }))).toContain(`/governance/meetings/${m.id}`);

    // with enough notice a reason is ignored
    const ok = await makeMeeting(w.sid, { scheduledStartAt: ist('2026-12-20') });
    await makeAgendaItem(ok, { seq: 1 });
    const r2 = await w.c('post', `/meetings/${ok.id}/publish`, { version: 1, shortNoticeReason: reason });
    expect(r2.body.data.shortNoticeReason).toBeNull();

    // SGM with tenantsMayVote: tenant invited, module 16 audience ANY
    const tenant = await residentUser(w.society, w.emptyUnitId, { relation: 'TENANT', name: 'Tenant Five' });
    await setSetting(w.sid, 'governance.tenantsMayVote', true);
    const sgm = await makeMeeting(w.sid, { meetingType: 'SGM', scheduledStartAt: ist('2027-01-05') });
    await makeAgendaItem(sgm, { seq: 1 });
    expect((await w.c('post', `/meetings/${sgm.id}/publish`, { version: 1 })).status).toBe(200);
    const t = await MeetingAttendee.findOne({ where: { meetingId: sgm.id, userId: tenant.user.id } });
    expect([t!.capacity, t!.unitId]).toEqual(['TENANT', w.emptyUnitId]);
    expect(
      (await Notice.findOne({ where: { sourceRefId: sgm.id, sourceRefType: 'meeting' } }))!.audienceRelation,
    ).toBe('ANY');
  });

  it('BR-22-4 preconditions in order: DRAFT, future start, agenda, venue, link, invitees; failures take no number', async () => {
    const pub = await makeMeeting(w.sid, { status: 'PUBLISHED' });
    expect((await w.c('post', `/meetings/${pub.id}/publish`, { version: 1 })).body.code).toBe(
      'INVALID_STATE',
    );
    const m = await makeMeeting(w.sid, { scheduledStartAt: ist('2026-12-20'), extra: { venue: null } });
    expect((await w.c('post', `/meetings/${m.id}/publish`, { version: 2 })).body.code).toBe('STALE_VERSION');
    expect((await w.c('post', `/meetings/${m.id}/publish`, { version: 1 })).body.code).toBe(
      'MEETING_AGENDA_EMPTY',
    );
    await makeAgendaItem(m, { seq: 1 });
    expect((await w.c('post', `/meetings/${m.id}/publish`, { version: 1 })).body.code).toBe(
      'MEETING_VENUE_REQUIRED',
    );
    await m.update({ mode: 'ONLINE', onlineLink: null } as never);
    expect((await w.c('post', `/meetings/${m.id}/publish`, { version: 1 })).body.code).toBe(
      'MEETING_LINK_REQUIRED',
    );
    await m.update({ onlineLink: 'https://meet.example.com/x' } as never);
    vi.spyOn(committee, 'listSeatedUserIds').mockResolvedValue([]);
    expect((await w.c('post', `/meetings/${m.id}/publish`, { version: 1 })).body.code).toBe(
      'MEETING_NO_INVITEES',
    );
    const past = await makeMeeting(w.sid, { scheduledStartAt: ist('2026-12-07', '09:00') });
    await makeAgendaItem(past, { seq: 1 });
    expect((await w.c('post', `/meetings/${past.id}/publish`, { version: 1 })).body.code).toBe(
      'NOTICE_PERIOD_TOO_SHORT',
    );
    // a sub-committee publishes with its custom invitees
    const sub = await makeMeeting(w.sid, {
      meetingType: 'SUB_COMMITTEE',
      scheduledStartAt: ist('2026-12-20'),
    });
    await makeAgendaItem(sub, { seq: 1 });
    await makeAttendee(sub, w.treasurer.userId);
    const r = await w.c('post', `/meetings/${sub.id}/publish`, { version: 1 });
    expect(r.body.data.meetingNo).toBe('MTG/2026-27/000001');
    expect((await w.committee.c('post', `/meetings/${sub.id}/publish`, { version: 2 })).status).toBe(403); // approve only
  });

  it('BR-22-5 rebuild keeps custom rows and RSVPs, upgrades a guest who is in scope', async () => {
    const agm = await makeMeeting(w.sid, {
      meetingType: 'AGM',
      scheduledStartAt: ist('2027-01-10', '10:00'),
    });
    await makeAgendaItem(agm, { seq: 1 });
    const guest = await makeAttendee(agm, w.owners[0]!.userId, { capacity: 'INVITEE', hasVote: false });
    const r = await w.c('post', `/meetings/${agm.id}/publish`, { version: 1 });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    const g = (await MeetingAttendee.findByPk(guest.id))!;
    expect([g.capacity, !!g.hasVote, g.unitId]).toEqual(['OWNER', true, w.owners[0]!.unitId]);
    expect(await MeetingAttendee.count({ where: { meetingId: agm.id } })).toBe(4);
  });
});

describe('22.1 reschedule and cancel after publish (BR-22-8, BR-22-9, T22-09)', () => {
  let w: GovWorld;
  beforeEach(async () => {
    await resetGovernance();
    w = await govWorld('PREMIUM');
  }, 180_000);

  it('PATCH start of a PUBLISHED meeting re-runs the notice rule; a valid one notifies, audits and re-renders', async () => {
    const m = await makeMeeting(w.sid, {
      meetingType: 'AGM',
      status: 'PUBLISHED',
      scheduledStartAt: ist('2027-01-10', '10:00'),
      extra: { noticeDaysRequired: 14 },
    });
    await makeAgendaItem(m, { seq: 1 });
    await makeAttendee(m, w.owners[0]!.userId, { capacity: 'OWNER', unitId: w.owners[0]!.unitId });
    const bad = await w.c('patch', `/meetings/${m.id}`, {
      version: 1,
      scheduledStartAt: ist('2026-12-20', '10:00').toISOString(),
    });
    expect([bad.status, bad.body.code, bad.body.errors[0].earliestDate]).toEqual([
      422,
      'NOTICE_PERIOD_TOO_SHORT',
      '2026-12-22',
    ]);
    const ok = await w.c('patch', `/meetings/${m.id}`, {
      version: 1,
      scheduledStartAt: ist('2027-01-17', '10:00').toISOString(),
    });
    expect(ok.status, JSON.stringify(ok.body)).toBe(200);
    expect(ok.body.data).toMatchObject({ agendaRevision: 1, version: 2 });
    expect(await notified('governance.meeting_rescheduled')).toEqual([w.owners[0]!.userId]);
    expect(
      await AuditLog.count({ where: { action: 'governance.meeting.rescheduled', entityId: String(m.id) } }),
    ).toBe(1);
    const venue = await w.c('patch', `/meetings/${m.id}`, { version: 2, venue: 'Terrace hall' });
    expect(venue.body.data).toMatchObject({ agendaRevision: 2, venue: 'Terrace hall' });
    expect(await notified('governance.meeting_corrigendum')).toEqual([w.owners[0]!.userId]);
    expect((await w.c('patch', `/meetings/${m.id}`, { version: 3, venue: null })).body.code).toBe(
      'MEETING_VENUE_REQUIRED',
    );
    await drainQueues();
    expect(governancePortCalls.filter(c => c.fn === 'renderer.noticePdf').length).toBeGreaterThanOrEqual(1);
  });

  it('cancelling an AGM recalls its module 16 notice', async () => {
    const agm = await makeMeeting(w.sid, {
      meetingType: 'AGM',
      scheduledStartAt: ist('2027-01-10', '10:00'),
    });
    await makeAgendaItem(agm, { seq: 1 });
    expect((await w.c('post', `/meetings/${agm.id}/publish`, { version: 1 })).status).toBe(200);
    const r = await w.c('post', `/meetings/${agm.id}/cancel`, {
      version: 2,
      reason: 'The venue is not available now',
    });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect((await Notice.findOne({ where: { sourceRefType: 'meeting', sourceRefId: agm.id } }))!.status).toBe(
      'RECALLED',
    );
    expect(await notified('governance.meeting_cancelled')).toEqual(sorted(w.owners.map(o => o.userId)));
  });
});

describe('22.1 jobs: meeting-reminders, agm-due, render-notice (9.1)', () => {
  let w: GovWorld;
  beforeEach(async () => {
    await resetGovernance();
    w = await govWorld('PREMIUM');
  }, 180_000);

  it('BR-22-11 reminders at 24 h and 1 h, not to RSVP NO, never twice; a late publish skips the missed slot', async () => {
    const m = await makeMeeting(w.sid, {
      status: 'PUBLISHED',
      scheduledStartAt: new Date('2026-12-08T02:30:00Z'),
    }); // now + 22 h
    const a = await makeAttendee(m, w.secretary.userId);
    await makeAttendee(m, w.committee.userId, { extra: { rsvp: 'NO' } });
    const c = await makeAttendee(m, w.owners[0]!.userId, { capacity: 'OWNER' });
    expect(await meetingRemindersFor(w.sid)).toBe(2);
    expect(await notified('governance.meeting_reminder')).toEqual(
      sorted([w.secretary.userId, w.owners[0]!.userId]),
    );
    expect((await MeetingAttendee.findByPk(a.id))!.reminderMask).toBe(1);
    expect(await meetingRemindersFor(w.sid)).toBe(0);
    setNow('2026-12-08T01:45:00Z'); // 45 minutes before
    expect(await runGovernanceJob(JOBS.meetingReminders)).toContain(w.sid);
    expect((await MeetingAttendee.findByPk(c.id))!.reminderMask).toBe(3);
    expect(await inbox('governance.meeting_reminder')).toBe(4);
    expect(await meetingRemindersFor(w.sid)).toBe(0);

    // published 2 hours ahead: the 24 h slot is past, only the 1 h one goes (and both bits are set)
    setNow('2026-12-07T04:30:00Z');
    const late = await makeMeeting(w.sid, {
      status: 'PUBLISHED',
      scheduledStartAt: new Date('2026-12-07T06:30:00Z'),
    });
    const l = await makeAttendee(late, w.secretary.userId);
    expect(await meetingRemindersFor(w.sid)).toBe(1);
    expect((await MeetingAttendee.findByPk(l.id))!.reminderMask).toBe(1);
    setNow('2026-12-07T05:45:00Z');
    expect(await meetingRemindersFor(w.sid)).toBe(1);
    expect((await MeetingAttendee.findByPk(l.id))!.reminderMask).toBe(3);
  });

  it('BR-22-12 AGM due: 60 / 30 / 7 days before the due date, once each; none when an AGM is held in the window', async () => {
    setNow('2026-08-01T03:00:00Z'); // due 2026-09-30 for FY 2025-26: 60 days left
    expect(await agmDueFor(w.sid)).toEqual({ dueDate: '2026-09-30', daysLeft: 60 });
    expect(await notified('governance.agm_due')).toEqual(sorted([w.adminId, w.secretary.userId]));
    const first = await inbox('governance.agm_due');
    await agmDueFor(w.sid);
    expect(await inbox('governance.agm_due')).toBe(first); // dedupeKey
    setNow('2026-08-02T03:00:00Z');
    expect(await agmDueFor(w.sid)).toBeNull(); // 59 days: no reminder
    setNow('2026-09-23T03:00:00Z');
    await makeMeeting(w.sid, {
      meetingType: 'AGM',
      status: 'PUBLISHED',
      scheduledStartAt: new Date('2026-09-28T04:30:00Z'),
    });
    expect(await agmDueFor(w.sid)).toBeNull();
    await setSetting(w.sid, 'governance.agmDueMonths', 7); // due 2026-10-31
    setNow('2026-10-01T03:00:00Z');
    expect(await agmDueFor(w.sid)).toBeNull(); // the AGM of 28 Sep is inside the window
  });

  it('render-notice skips drafts and superseded revisions; a new revision replaces the linked file', async () => {
    const d = await makeMeeting(w.sid);
    expect(await renderNoticeFor(w.sid, { meetingId: d.id, revision: 0 })).toBeNull();
    const m = await makeMeeting(w.sid, { status: 'PUBLISHED', extra: { agendaRevision: 2 } });
    await makeAgendaItem(m, { seq: 1 });
    expect(await renderNoticeFor(w.sid, { meetingId: m.id, revision: 1 })).toBeNull();
    const doc = await renderNoticeFor(w.sid, { meetingId: m.id, revision: 2 });
    expect(doc).toBeTruthy();
    await m.update({ agendaRevision: 3 } as never);
    const doc2 = await renderNoticeFor(w.sid, { meetingId: m.id, revision: 3 });
    expect(doc2).not.toBe(doc);
    const calls = governancePortCalls.filter(c => c.fn === 'documents.fileFromSource');
    expect(calls.map(c => (c.input as { visibility: string }).visibility)).toEqual([
      'COMMITTEE',
      'COMMITTEE',
    ]);
    expect(governancePortCalls.filter(c => c.fn === 'files.unlink')).toHaveLength(1);
    expect((await Meeting.findByPk(m.id))!.noticeDocumentId).toBe(doc2);
    // another society's id is ignored
    expect(await renderNoticeFor(w.sid + 999, { meetingId: m.id, revision: 3 })).toBeNull();
  });
});
