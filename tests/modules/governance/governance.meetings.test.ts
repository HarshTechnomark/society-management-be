import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  AgendaItem,
  AuditLog,
  InboxItem,
  Meeting,
  MeetingAttendee,
  Notification,
  closeDb,
} from '../../../src/models';
import { idem, makeSociety, memberUser } from '../../helpers/access';
import { setSetting } from '../../helpers/committee';
import { residentUser } from '../../helpers/residents';
import {
  govWorld,
  makeAgendaItem,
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
afterEach(() => vi.restoreAllMocks());

const notified = async (templateKey: string): Promise<number[]> => {
  const [a, b] = await Promise.all([
    InboxItem.findAll({ where: { templateKey }, attributes: ['userId'] }),
    Notification.findAll({ where: { templateKey }, attributes: ['userId'] }),
  ]);
  return [...new Set([...a, ...b].map(x => x.userId).filter((x): x is number => !!x))].sort((x, y) => x - y);
};
/** 2026-12-07 10:00 IST + days, at 19:00 IST. */
const day = (ymd: string, time = '19:00') => new Date(`${ymd}T${time}:00+05:30`).toISOString();
const body = (o: Record<string, unknown> = {}) => ({
  meetingType: 'COMMITTEE',
  title: 'Monthly committee meeting',
  mode: 'IN_PERSON',
  venue: 'Clubhouse',
  scheduledStartAt: day('2026-12-15'),
  ...o,
});

describe('22.1 meetings (8.2): create, list, detail, edit, delete', () => {
  let w: GovWorld;
  beforeEach(async () => {
    await resetGovernance();
    w = await govWorld('PREMIUM');
  }, 180_000);

  it('POST /meetings: COMMITTEE draft with scope and basis from the type (BR-22-1), audit; past start 400; idempotent', async () => {
    const key = idem();
    const r = await w.c('post', '/meetings', body({ inviteeScope: undefined }), { headers: key });
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    expect(r.body.data).toMatchObject({
      meetingNo: null,
      status: 'DRAFT',
      meetingType: 'COMMITTEE',
      inviteeScope: 'COMMITTEE',
      countBasis: 'MEMBER',
      financialYear: '2026-27',
      version: 1,
      agendaCount: 0,
      inviteeCount: 0,
      earliestValidDate: '2026-12-11',
      rsvpCounts: { PENDING: 0, YES: 0, NO: 0, MAYBE: 0 },
      createdBy: { id: w.adminId },
      parent: null,
      child: null,
    });
    const again = await w.c('post', '/meetings', body({ inviteeScope: undefined }), { headers: key });
    expect(again.body.data.id).toBe(r.body.data.id);
    expect(
      await AuditLog.count({
        where: { action: 'governance.meeting.created', entityId: String(r.body.data.id) },
      }),
    ).toBe(1);
    const scopeSent = await w.c('post', '/meetings', body({ inviteeScope: 'CUSTOM' }), { headers: idem() });
    expect(scopeSent.status).toBe(400); // strict body: the scope is never sent by the client
    const past = await w.c('post', '/meetings', body({ scheduledStartAt: day('2026-12-06') }), {
      headers: idem(),
    });
    expect(past.status).toBe(400);
    expect(past.body.errors[0].field).toBe('scheduledStartAt');
    const tpl = await w.c('post', '/meetings', body({ agendaTemplate: 'AGM_STANDARD' }), { headers: idem() });
    expect(tpl.status).toBe(400); // AGM only
  });

  it('AGM with the standard agenda (BR-22-24) and UNIT basis; SUB_COMMITTEE invitees are voting members, outsiders refused', async () => {
    const agm = await w.c(
      'post',
      '/meetings',
      body({
        meetingType: 'AGM',
        agendaTemplate: 'AGM_STANDARD',
        scheduledStartAt: day('2027-01-10', '10:00'),
      }),
      {
        headers: idem(),
      },
    );
    expect(agm.status, JSON.stringify(agm.body)).toBe(201);
    expect(agm.body.data).toMatchObject({
      inviteeScope: 'ALL_MEMBERS',
      countBasis: 'UNIT',
      agendaCount: 7,
      earliestValidDate: '2026-12-22',
    });
    const items = await AgendaItem.findAll({
      where: { meetingId: agm.body.data.id },
      order: [['seq', 'ASC']],
    });
    expect(items.map(i => i.seq)).toEqual([1, 2, 3, 4, 5, 6, 7]);
    expect(items.filter(i => i.requiresResolution).map(i => i.seq)).toEqual([2, 3, 4]);
    expect(items[1]!.draftResolutionText).toMatch(/^Resolved that/);

    const outsider = await memberUser(await makeSociety('Elsewhere CHS'), 'secretary', { name: 'Outsider' });
    const bad = await w.c(
      'post',
      '/meetings',
      body({ meetingType: 'SUB_COMMITTEE', inviteeUserIds: [w.secretary.userId, outsider.id] }),
      {
        headers: idem(),
      },
    );
    expect(bad.status).toBe(400);
    expect(bad.body.errors[0].field).toBe('inviteeUserIds');
    const none = await w.c('post', '/meetings', body({ meetingType: 'SUB_COMMITTEE' }), { headers: idem() });
    expect(none.status).toBe(400);
    const sub = await w.c(
      'post',
      '/meetings',
      body({ meetingType: 'SUB_COMMITTEE', inviteeUserIds: [w.secretary.userId, w.committee.userId] }),
      { headers: idem() },
    );
    expect(sub.status).toBe(201);
    expect(sub.body.data).toMatchObject({ inviteeScope: 'CUSTOM', countBasis: 'MEMBER', inviteeCount: 2 });
    const rows = await MeetingAttendee.findAll({ where: { meetingId: sub.body.data.id } });
    expect(rows.map(a => [a.capacity, !!a.hasVote, a.personName]).sort()).toEqual([
      ['COMMITTEE', true, 'Committee Member'],
      ['COMMITTEE', true, 'Secretary'],
    ]);
  });

  it('GET /meetings: filters, search, paging, sort; GET /meetings/:id detail with counts', async () => {
    const a = await makeMeeting(w.sid, {
      title: 'Budget review',
      status: 'PUBLISHED',
      scheduledStartAt: new Date(day('2026-12-20')),
    });
    await makeMeeting(w.sid, {
      title: 'AGM 2026',
      meetingType: 'AGM',
      scheduledStartAt: new Date(day('2027-01-20')),
    });
    await makeMeeting(w.sid, {
      title: 'Old meeting',
      status: 'CLOSED',
      scheduledStartAt: new Date(day('2026-11-01')),
    });
    await makeAgendaItem(a, { seq: 1 });
    const del = await makeAgendaItem(a, { seq: 2 });
    await del.destroy();
    await makeAttendee(a, w.secretary.userId, { extra: { rsvp: 'YES' } });
    await makeAttendee(a, w.committee.userId);

    const all = await w.c('get', '/meetings');
    expect(all.status).toBe(200);
    expect(all.body.data.map((m: { title: string }) => m.title)).toEqual([
      'AGM 2026',
      'Budget review',
      'Old meeting',
    ]);
    expect(all.body.pagination).toEqual({ page: 1, limit: 20, total: 3, totalPages: 1 });
    const listed = all.body.data.find((m: { id: number }) => m.id === a.id);
    expect(listed).toMatchObject({
      inviteeCount: 2,
      agendaCount: 1,
      minutesStatus: 'NOT_STARTED',
      parentMeetingId: null,
    });
    expect(Object.keys(listed).sort()).toEqual(
      [
        'id',
        'meetingNo',
        'meetingType',
        'title',
        'mode',
        'venue',
        'scheduledStartAt',
        'scheduledEndAt',
        'status',
        'financialYear',
        'minutesStatus',
        'inviteeCount',
        'agendaCount',
        'parentMeetingId',
      ].sort(),
    );
    const typed = await w.c('get', '/meetings?meetingType=AGM,SGM');
    expect(typed.body.data.map((m: { title: string }) => m.title)).toEqual(['AGM 2026']);
    const status = await w.c(
      'get',
      '/meetings?status=PUBLISHED&status=CLOSED&sortBy=scheduledStartAt&sortOrder=asc',
    );
    expect(status.body.data.map((m: { title: string }) => m.title)).toEqual(['Old meeting', 'Budget review']);
    const ranged = await w.c('get', '/meetings?from=2026-12-01&to=2026-12-31');
    expect(ranged.body.data.map((m: { title: string }) => m.title)).toEqual(['Budget review']);
    const q = await w.c('get', `/meetings?q=${encodeURIComponent(a.meetingNo!)}`);
    expect(q.body.data.map((m: { id: number }) => m.id)).toEqual([a.id]);
    const paged = await w.c('get', '/meetings?limit=1&page=2');
    expect(paged.body.data.length).toBe(1);
    expect(paged.body.pagination).toMatchObject({ total: 3, totalPages: 3 });
    expect((await w.c('get', '/meetings?limit=101')).status).toBe(400);

    const d = await w.c('get', `/meetings/${a.id}`);
    expect(d.status).toBe(200);
    expect(d.body.data).toMatchObject({
      id: a.id,
      rsvpCounts: { PENDING: 1, YES: 1, NO: 0, MAYBE: 0 },
      earliestValidDate: null,
      inviteeScope: 'COMMITTEE',
      version: 1,
    });
  });

  it('PATCH a draft (409 STALE_VERSION, end after start, no-op keeps the version); DELETE only a draft', async () => {
    const m = await makeMeeting(w.sid);
    const stale = await w.c('patch', `/meetings/${m.id}`, { version: 9, title: 'New title' });
    expect(stale.status).toBe(409);
    expect(stale.body.code).toBe('STALE_VERSION');
    const r = await w.c('patch', `/meetings/${m.id}`, {
      version: 1,
      title: 'Renamed meeting',
      scheduledStartAt: day('2027-04-10'),
      mode: 'ONLINE',
      onlineLink: 'https://meet.example.com/x',
    });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body.data).toMatchObject({
      title: 'Renamed meeting',
      version: 2,
      financialYear: '2027-28',
      mode: 'ONLINE',
      agendaRevision: 0,
    });
    const same = await w.c('patch', `/meetings/${m.id}`, { version: 2, title: 'Renamed meeting' });
    expect(same.body.data.version).toBe(2);
    const badEnd = await w.c('patch', `/meetings/${m.id}`, { version: 2, scheduledEndAt: day('2027-04-09') });
    expect(badEnd.status).toBe(400);
    const http = await w.c('patch', `/meetings/${m.id}`, {
      version: 2,
      onlineLink: 'http://insecure.example.com',
    });
    expect(http.status).toBe(400);

    const closed = await makeMeeting(w.sid, { status: 'CLOSED' });
    expect((await w.c('patch', `/meetings/${closed.id}`, { version: 1, title: 'Nope nope' })).body.code).toBe(
      'INVALID_STATE',
    );
    expect((await w.c('delete', `/meetings/${closed.id}`, { version: 1 })).body.code).toBe('INVALID_STATE');
    expect((await w.c('delete', `/meetings/${m.id}`, { version: 1 })).status).toBe(409);
    const gone = await w.c('delete', `/meetings/${m.id}`, { version: 2 });
    expect(gone.status).toBe(204);
    expect((await w.c('get', `/meetings/${m.id}`)).body.code).toBe('MEETING_NOT_FOUND');
    expect(await Meeting.findByPk(m.id, { paranoid: false })).not.toBeNull();
    expect(await AuditLog.count({ where: { action: 'governance.meeting.deleted' } })).toBe(1);
  });

  it('POST /cancel (BR-22-9): PUBLISHED → CANCELLED with a reason, invitees told; DRAFT and IN_PROGRESS refused', async () => {
    const m = await makeMeeting(w.sid, { status: 'PUBLISHED' });
    await makeAttendee(m, w.secretary.userId, { capacity: 'COMMITTEE' });
    await makeAttendee(m, w.owners[0]!.userId, { capacity: 'OWNER', unitId: w.owners[0]!.unitId });
    const short = await w.c('post', `/meetings/${m.id}/cancel`, { version: 1, reason: 'short' });
    expect(short.status).toBe(400);
    const r = await w.c('post', `/meetings/${m.id}/cancel`, {
      version: 1,
      reason: 'The chairman is unwell this week',
    });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body.data).toMatchObject({
      status: 'CANCELLED',
      cancelReason: 'The chairman is unwell this week',
      version: 2,
    });
    expect(r.body.data.cancelledAt).toBeTruthy();
    expect(await notified('governance.meeting_cancelled')).toEqual(
      [w.secretary.userId, w.owners[0]!.userId].sort((a, b) => a - b),
    );
    const draft = await makeMeeting(w.sid);
    expect(
      (await w.c('post', `/meetings/${draft.id}/cancel`, { version: 1, reason: 'Cancel the draft please' }))
        .body.code,
    ).toBe('INVALID_STATE');
    const running = await makeMeeting(w.sid, { status: 'IN_PROGRESS' });
    expect(
      (await w.c('post', `/meetings/${running.id}/cancel`, { version: 1, reason: 'Cancel a running one' }))
        .body.code,
    ).toBe('INVALID_STATE');
    // secretary holds approve; committee member does not
    const cm = await w.committee.c('post', `/meetings/${running.id}/cancel`, {
      version: 1,
      reason: 'Cancel a running one',
    });
    expect(cm.status).toBe(403);
  });
});

describe('22.1 invitees (8.3)', () => {
  let w: GovWorld;
  beforeEach(async () => {
    await resetGovernance();
    w = await govWorld('PREMIUM');
  }, 180_000);

  it('POST attendees: guests without a vote, ALREADY_INVITED / NOT_A_MEMBER skipped; DELETE only custom rows; GET list shape', async () => {
    const m = await makeMeeting(w.sid, { status: 'PUBLISHED' });
    const sec = await makeAttendee(m, w.secretary.userId, { capacity: 'COMMITTEE', personName: 'Secretary' });
    const outsider = await memberUser(await makeSociety('Other CHS'), 'chairman', { name: 'Outsider' });
    const r = await w.c('post', `/meetings/${m.id}/attendees`, {
      userIds: [w.secretary.userId, w.auditor.userId, outsider.id],
    });
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    expect(r.body.data.skipped).toEqual([
      { userId: w.secretary.userId, reason: 'ALREADY_INVITED' },
      { userId: outsider.id, reason: 'NOT_A_MEMBER' },
    ]);
    expect(r.body.data.added).toHaveLength(1);
    expect(r.body.data.added[0]).toMatchObject({
      userId: w.auditor.userId,
      capacity: 'INVITEE',
      hasVote: false,
      personName: 'Auditor',
    });
    expect(await notified('governance.meeting_notice')).toEqual([w.auditor.userId]);
    const aud = await w.c('post', `/meetings/${m.id}/attendees`, {
      userIds: [w.treasurer.userId],
      capacity: 'AUDITOR',
    });
    expect(aud.body.data.added[0]).toMatchObject({ capacity: 'AUDITOR', hasVote: false });

    const list = await w.c('get', `/meetings/${m.id}/attendees`);
    expect(list.status).toBe(200);
    expect(list.body.data).toHaveLength(3);
    expect(list.body.data[0]).toMatchObject({
      id: sec.id,
      hasVote: true,
      rsvp: 'PENDING',
      attendance: 'NOT_MARKED',
      unit: null,
    });
    expect(Object.keys(list.body.data[0]).sort()).toEqual(
      [
        'id',
        'userId',
        'personName',
        'unit',
        'capacity',
        'hasVote',
        'rsvp',
        'rsvpAt',
        'attendance',
        'attendanceMode',
        'attendanceSource',
        'checkedInAt',
        'countsForQuorum',
        'proxy',
        'version',
      ].sort(),
    );
    expect(list.body.data[0].proxy).toEqual({
      status: 'NONE',
      holder: null,
      fileId: null,
      submittedAt: null,
      verifiedAt: null,
      rejectReason: null,
    });

    expect((await w.c('delete', `/meetings/${m.id}/attendees/${sec.id}`)).body.code).toBe('INVALID_STATE');
    const guest = r.body.data.added[0].id;
    expect((await w.c('delete', `/meetings/${m.id}/attendees/${guest}`)).status).toBe(204);
    expect((await w.c('delete', `/meetings/${m.id}/attendees/${guest}`)).body.code).toBe(
      'ATTENDEE_NOT_FOUND',
    );
    const other = await makeMeeting(w.sid);
    expect((await w.c('delete', `/meetings/${other.id}/attendees/${sec.id}`)).body.code).toBe(
      'ATTENDEE_NOT_FOUND',
    );
    const closed = await makeMeeting(w.sid, { status: 'CLOSED' });
    expect(
      (await w.c('post', `/meetings/${closed.id}/attendees`, { userIds: [w.auditor.userId] })).body.code,
    ).toBe('INVALID_STATE');
    // committee members may view but not edit invitees
    expect(
      (await w.committee.c('post', `/meetings/${m.id}/attendees`, { userIds: [w.auditor.userId] })).status,
    ).toBe(403);
  });
});

describe('22.1 resident meetings, RSVP and people pickers', () => {
  let w: GovWorld;
  beforeEach(async () => {
    await resetGovernance();
    w = await govWorld('PREMIUM');
  }, 180_000);

  it('GET /me/meetings lists only meetings the caller is invited to (no drafts); /me/meetings/:id 404 for others (T22-02)', async () => {
    const [o1, o2] = w.owners;
    const agm = await makeMeeting(w.sid, { meetingType: 'AGM', status: 'PUBLISHED', title: 'AGM 2026' });
    await makeAgendaItem(agm, { seq: 1, title: 'Adopt the accounts', requiresResolution: true });
    const mine = await makeAttendee(agm, o1!.userId, {
      capacity: 'OWNER',
      unitId: o1!.unitId,
      personName: o1!.name,
    });
    const committeeOnly = await makeMeeting(w.sid, { status: 'PUBLISHED', title: 'Committee only' });
    await makeAttendee(committeeOnly, w.secretary.userId);
    const draft = await makeMeeting(w.sid, { title: 'Draft one' });
    await makeAttendee(draft, o1!.userId, { capacity: 'OWNER' });

    const list = await o1!.c('get', '/me/meetings');
    expect(list.status, JSON.stringify(list.body)).toBe(200);
    expect(list.body.data.map((m: { id: number }) => m.id)).toEqual([agm.id]);
    expect(list.body.data[0]).toMatchObject({
      myRsvp: 'PENDING',
      myAttendance: 'NOT_MARKED',
      agendaCount: 1,
    });
    expect((await o2!.c('get', '/me/meetings')).body.data).toEqual([]);

    const d = await o1!.c('get', `/me/meetings/${agm.id}`);
    expect(d.status).toBe(200);
    expect(Object.keys(d.body.data).sort()).toEqual([
      'agenda',
      'me',
      'meeting',
      'minutes',
      'notice',
      'resolutions',
    ]);
    expect(d.body.data.meeting).toMatchObject({ id: agm.id, proxyAllowed: false, proxyDeadlineAt: null });
    expect(d.body.data.meeting.eligibleCount).toBeUndefined();
    expect(d.body.data.meeting.createdBy).toBeUndefined();
    expect(d.body.data.meeting.rsvpCounts).toBeUndefined();
    expect(d.body.data.me).toMatchObject({
      id: mine.id,
      capacity: 'OWNER',
      unit: { id: o1!.unitId, label: 'A-101' },
    });
    expect(d.body.data.agenda[0]).toMatchObject({ title: 'Adopt the accounts', requiresResolution: true });
    expect(d.body.data.notice).toEqual({ documentId: null, downloadUrl: null });
    expect(d.body.data.minutes).toBeNull();
    expect(d.body.data.resolutions).toEqual([]);

    expect((await o2!.c('get', `/me/meetings/${agm.id}`)).body.code).toBe('MEETING_NOT_FOUND');
    expect((await o1!.c('get', `/me/meetings/${draft.id}`)).body.code).toBe('MEETING_NOT_FOUND');
    expect((await o1!.c('get', `/me/meetings/${committeeOnly.id}`)).body.code).toBe('MEETING_NOT_FOUND');
  });

  it('proxyAllowed / proxyDeadlineAt follow governance.proxyMeetings; approved minutes and resolutions visible (BR-22-38)', async () => {
    await setSetting(w.sid, 'governance.proxyMeetings', true);
    await setSetting(w.sid, 'governance.proxyDeadlineHours', 48);
    const o1 = w.owners[0]!;
    const agm = await makeMeeting(w.sid, {
      meetingType: 'AGM',
      status: 'CLOSED',
      scheduledStartAt: new Date('2026-12-01T04:30:00Z'),
      extra: { minutesStatus: 'APPROVED', minutesText: '# Minutes\nAll passed.' },
    });
    await makeAttendee(agm, o1.userId, { capacity: 'OWNER', unitId: o1.unitId });
    const res = await makeResolution(agm, { votesFor: 2, votesAgainst: 1, votingPresent: 3 });
    const d = await o1.c('get', `/me/meetings/${agm.id}`);
    expect(d.body.data.meeting).toMatchObject({
      proxyAllowed: true,
      proxyDeadlineAt: '2026-11-29T04:30:00.000Z',
    });
    expect(d.body.data.minutes).toMatchObject({ status: 'APPROVED', text: '# Minutes\nAll passed.' });
    expect(d.body.data.resolutions).toEqual([
      expect.objectContaining({
        id: res.id,
        resolutionNo: res.resolutionNo,
        status: 'PASSED',
        resolutionKind: 'ORDINARY',
        votesFor: 2,
        votesAgainst: 1,
        votesAbstain: 0,
        castingVote: null,
      }),
    ]);
    await setSetting(w.sid, 'governance.minutesVisibleToMembers', false);
    const hidden = await o1.c('get', `/me/meetings/${agm.id}`);
    expect(hidden.body.data.minutes).toMatchObject({ status: 'APPROVED', text: null });
    expect(hidden.body.data.resolutions).toEqual([]);
  });

  it('PUT /me/meetings/:id/rsvp: own row, PUBLISHED only, audited; 404 when not invited', async () => {
    const o1 = w.owners[0]!;
    const m = await makeMeeting(w.sid, { meetingType: 'AGM', status: 'PUBLISHED' });
    const row = await makeAttendee(m, o1.userId, { capacity: 'OWNER', unitId: o1.unitId });
    const r = await o1.c('put', `/me/meetings/${m.id}/rsvp`, { rsvp: 'YES' });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body.data).toEqual({ rsvp: 'YES', rsvpAt: '2026-12-07T04:30:00.000Z' });
    expect((await MeetingAttendee.findByPk(row.id))!.rsvp).toBe('YES');
    expect(await AuditLog.count({ where: { action: 'governance.rsvp.set', entityId: String(row.id) } })).toBe(
      1,
    );
    expect((await o1.c('put', `/me/meetings/${m.id}/rsvp`, { rsvp: 'PENDING' })).status).toBe(400);
    expect((await w.owners[1]!.c('put', `/me/meetings/${m.id}/rsvp`, { rsvp: 'NO' })).body.code).toBe(
      'MEETING_NOT_FOUND',
    );
    const detail = await w.c('get', `/meetings/${m.id}`);
    expect(detail.body.data.rsvpCounts).toMatchObject({ YES: 1, PENDING: 0 });
    const running = await makeMeeting(w.sid, { status: 'IN_PROGRESS' });
    await makeAttendee(running, o1.userId, { capacity: 'OWNER' });
    expect((await o1.c('put', `/me/meetings/${running.id}/rsvp`, { rsvp: 'NO' })).body.code).toBe(
      'INVALID_STATE',
    );
  });

  it('GET /me/governance/people: MEETING_PROXY (voting invitees, not me, not my flat); POLL / ELECTION proxy and sponsor; 404s', async () => {
    const [o1, o2, o3] = w.owners;
    const coOwner = await residentUser(w.society, o1!.unitId, { relation: 'CO_OWNER', name: 'Co Owner One' });
    const m = await makeMeeting(w.sid, { meetingType: 'AGM', status: 'PUBLISHED' });
    await makeAttendee(m, o1!.userId, { capacity: 'OWNER', unitId: o1!.unitId, personName: o1!.name });
    await makeAttendee(m, coOwner.user.id, {
      capacity: 'CO_OWNER',
      unitId: o1!.unitId,
      personName: 'Co Owner One',
    });
    await makeAttendee(m, o2!.userId, { capacity: 'OWNER', unitId: o2!.unitId, personName: o2!.name });
    await makeAttendee(m, o3!.userId, { capacity: 'OWNER', unitId: o3!.unitId, personName: o3!.name });
    await makeAttendee(m, w.auditor.userId, { capacity: 'INVITEE', hasVote: false, personName: 'Auditor' });
    const r = await o1!.c('get', `/me/governance/people?purpose=MEETING_PROXY&refId=${m.id}`);
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body.data).toEqual([
      { userId: o3!.userId, name: 'Owner Three', unitId: o3!.unitId, unitLabel: 'B-101' },
      { userId: o2!.userId, name: 'Owner Two', unitId: o2!.unitId, unitLabel: 'A-102' },
    ]);
    const q = await o1!.c('get', `/me/governance/people?purpose=MEETING_PROXY&refId=${m.id}&q=Two&limit=5`);
    expect(q.body.data.map((p: { userId: number }) => p.userId)).toEqual([o2!.userId]);
    expect(
      (await w.owners[3]!.c('get', `/me/governance/people?purpose=MEETING_PROXY&refId=${m.id}`)).body.code,
    ).toBe('MEETING_NOT_FOUND');

    // poll: UNIT rows of A-101 (o1 + co-owner), A-102 (o2) ELIGIBLE, B-101 INELIGIBLE
    const { poll } = await makePoll(w.sid, { status: 'OPEN' });
    await makePollRollRow(poll, { unitId: o1!.unitId });
    await makePollRollRow(poll, { unitId: o2!.unitId });
    await makePollRollRow(poll, { unitId: o3!.unitId, state: 'INELIGIBLE' });
    const pp = await o1!.c('get', `/me/governance/people?purpose=POLL_PROXY&refId=${poll.id}`);
    expect(pp.status, JSON.stringify(pp.body)).toBe(200);
    expect(pp.body.data).toEqual([
      { userId: o2!.userId, name: 'Owner Two', unitId: o2!.unitId, unitLabel: 'A-102' },
    ]);
    expect(
      (await w.owners[3]!.c('get', `/me/governance/people?purpose=POLL_PROXY&refId=${poll.id}`)).body.code,
    ).toBe('POLL_NOT_FOUND');
    const { poll: draftPoll } = await makePoll(w.sid);
    expect(
      (await o1!.c('get', `/me/governance/people?purpose=POLL_PROXY&refId=${draftPoll.id}`)).body.code,
    ).toBe('POLL_NOT_FOUND');

    // election: officer is o3 (excluded from sponsors); sponsors may share the caller's flat, proxies may not
    const e = await makeElection(w.sid, o3!.userId, { status: 'NOMINATIONS_OPEN' });
    await makeElectionRollRow(e, o1!.unitId);
    await makeElectionRollRow(e, o2!.unitId);
    await makeElectionRollRow(e, o3!.unitId);
    const sp = await o1!.c('get', `/me/governance/people?purpose=ELECTION_SPONSOR&refId=${e.id}`);
    expect(sp.body.data.map((p: { userId: number }) => p.userId).sort()).toEqual(
      [coOwner.user.id, o2!.userId].sort((a, b) => a - b),
    );
    const ep = await o1!.c('get', `/me/governance/people?purpose=ELECTION_PROXY&refId=${e.id}`);
    expect(ep.body.data.map((p: { userId: number }) => p.userId).sort()).toEqual(
      [o2!.userId, o3!.userId].sort((a, b) => a - b),
    );
    expect(
      (await w.owners[3]!.c('get', `/me/governance/people?purpose=ELECTION_PROXY&refId=${e.id}`)).body.code,
    ).toBe('ELECTION_NOT_FOUND');
    const draftE = await makeSociety('Third CHS');
    const foreign = await makeElection(draftE.id!, o3!.userId, { status: 'NOMINATIONS_OPEN' });
    expect(
      (await o1!.c('get', `/me/governance/people?purpose=ELECTION_SPONSOR&refId=${foreign.id}`)).body.code,
    ).toBe('ELECTION_NOT_FOUND');
    expect((await o1!.c('get', `/me/governance/people?purpose=OTHER&refId=1`)).status).toBe(400);
  });

  it('GET /governance/people (admin twin): meetings create or edit holders; q, paging, meetingId leaves out invitees', async () => {
    const m = await makeMeeting(w.sid);
    await makeAttendee(m, w.secretary.userId);
    await memberUser(w.society, 'guard', { name: 'Gate Guard' });
    await memberUser(w.society, 'maintenance_staff', { name: 'Plumber Staff' });
    const r = await w.committee.c('get', '/governance/people?limit=50');
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    const names = r.body.data.map((p: { name: string }) => p.name);
    expect(names).toEqual(expect.arrayContaining(['Secretary', 'Treasurer', 'Auditor', 'Owner One']));
    expect(names).not.toContain('Gate Guard'); // gate / work logins are never invitees (browser test bug 12)
    expect(names).not.toContain('Plumber Staff');
    const one = r.body.data.find((p: { name: string }) => p.name === 'Owner One');
    expect(one).toMatchObject({
      userId: w.owners[0]!.userId,
      unitId: w.owners[0]!.unitId,
      unitLabel: 'A-101',
      roleKey: 'owner',
    });
    expect(Object.keys(one).sort()).toEqual(['name', 'roleKey', 'roleName', 'unitId', 'unitLabel', 'userId']);
    const q = await w.c('get', '/governance/people?q=Secre');
    expect(q.body.data.map((p: { userId: number }) => p.userId)).toEqual([w.secretary.userId]);
    const ex = await w.c('get', `/governance/people?q=Secre&meetingId=${m.id}`);
    expect(ex.body.data).toEqual([]);
    const paged = await w.c('get', '/governance/people?limit=2&page=1');
    expect(paged.body.data).toHaveLength(2);
    expect(paged.body.pagination.total).toBeGreaterThanOrEqual(9);
    expect((await w.treasurer.c('get', '/governance/people')).body.code).toBe('PERMISSION_DENIED'); // elections.view only
    expect((await w.owners[0]!.c('get', '/governance/people')).status).toBe(403);

    // paper-nomination sponsors moved to GET /elections/:id/sponsors (22.4): the purpose is refused here
    expect((await w.c('get', '/governance/people?purpose=ELECTION_SPONSOR&refId=1')).status).toBe(400);
  });
});

describe('22.1 tenant isolation, permissions and plan', () => {
  beforeEach(async () => {
    await resetGovernance();
  }, 180_000);

  it("another society's meeting / item / attendee id is 404 on every 22.1 id route (T22-01)", async () => {
    const w = await govWorld('PREMIUM');
    const other = await makeSociety('Other CHS');
    const om = await makeMeeting(other.id!, { status: 'PUBLISHED' });
    const item = await makeAgendaItem(om, { seq: 1 });
    const att = await makeAttendee(om, w.owners[0]!.userId, { capacity: 'OWNER' });
    const calls: [string, string, unknown?][] = [
      ['get', `/meetings/${om.id}`],
      ['patch', `/meetings/${om.id}`, { version: 1, title: 'Hijack this' }],
      ['delete', `/meetings/${om.id}`, { version: 1 }],
      ['post', `/meetings/${om.id}/publish`, { version: 1 }],
      ['post', `/meetings/${om.id}/cancel`, { version: 1, reason: 'Cancel from elsewhere' }],
      ['get', `/meetings/${om.id}/agenda`],
      ['post', `/meetings/${om.id}/agenda`, { title: 'Injected item' }],
      ['post', `/meetings/${om.id}/agenda/reorder`, { itemIds: [item.id] }],
      ['post', `/meetings/${om.id}/agenda/apply-template`, {}],
      ['patch', `/meetings/${om.id}/agenda/${item.id}`, { version: 1, title: 'Changed' }],
      ['delete', `/meetings/${om.id}/agenda/${item.id}`, { version: 1 }],
      ['get', `/meetings/${om.id}/attendees`],
      ['post', `/meetings/${om.id}/attendees`, { userIds: [w.secretary.userId] }],
      ['delete', `/meetings/${om.id}/attendees/${att.id}`],
    ];
    for (const [method, path, b] of calls) {
      const r = await w.c(
        method as never,
        path,
        b,
        method === 'post' && path.endsWith('/agenda') ? { headers: idem() } : {},
      );
      expect([r.status, r.body.code], `${method} ${path}`).toEqual([404, 'MEETING_NOT_FOUND']);
    }
    const own = await makeMeeting(w.sid, { status: 'PUBLISHED' });
    expect(
      (await w.c('patch', `/meetings/${own.id}/agenda/${item.id}`, { version: 1, title: 'Changed' })).body
        .code,
    ).toBe('AGENDA_ITEM_NOT_FOUND');
    expect((await w.c('delete', `/meetings/${own.id}/attendees/${att.id}`)).body.code).toBe(
      'ATTENDEE_NOT_FOUND',
    );
    const o = w.owners[0]!;
    expect((await o.c('get', `/me/meetings/${om.id}`)).body.code).toBe('MEETING_NOT_FOUND');
    expect((await o.c('put', `/me/meetings/${om.id}/rsvp`, { rsvp: 'YES' })).body.code).toBe(
      'MEETING_NOT_FOUND',
    );
    expect((await o.c('get', `/me/governance/people?purpose=MEETING_PROXY&refId=${om.id}`)).body.code).toBe(
      'MEETING_NOT_FOUND',
    );
  });

  it('permissions: treasurer views only; committee member creates; owners cannot reach admin routes', async () => {
    const w = await govWorld('PREMIUM');
    const m = await makeMeeting(w.sid);
    expect((await w.treasurer.c('get', `/meetings/${m.id}`)).status).toBe(200);
    expect((await w.treasurer.c('post', '/meetings', body(), { headers: idem() })).status).toBe(403);
    expect((await w.committee.c('post', '/meetings', body(), { headers: idem() })).status).toBe(201);
    expect(
      (await w.committee.c('patch', `/meetings/${m.id}`, { version: 1, title: 'Edited title' })).status,
    ).toBe(403);
    expect((await w.committee.c('post', `/meetings/${m.id}/publish`, { version: 1 })).status).toBe(403);
    expect((await w.owners[0]!.c('get', '/meetings')).status).toBe(403);
  });

  it('T22-04 a STANDARD society gets 402 FEATURE_NOT_IN_PLAN', async () => {
    const s = await govWorld('STANDARD');
    for (const [method, path] of [
      ['get', '/meetings'],
      ['get', '/me/meetings'],
      ['get', '/governance/people'],
    ] as const) {
      const r = await (path.startsWith('/me/') ? s.owners[0]!.c : s.c)(method, path);
      expect([r.status, r.body.code], path).toEqual([402, 'FEATURE_NOT_IN_PLAN']);
    }
    const r = await s.c('post', '/meetings', body(), { headers: idem() });
    expect(r.status).toBe(402);
  });
});
