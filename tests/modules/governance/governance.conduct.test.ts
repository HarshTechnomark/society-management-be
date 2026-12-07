import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { AgendaItem, AuditLog, closeDb, Meeting, MeetingAttendee, sequelize } from '../../../src/models';
import { setNow } from '../../../src/lib/clock';
import { systemCtx } from '../../../src/types/context';
import { settings } from '../../../src/modules/society-setup/society-setup.public';
import { qrTokenFor, qrWindowOf } from '../../../src/modules/governance/governance.rules';
import { idem } from '../../helpers/access';
import {
  govWorld,
  makeAgendaItem,
  makeAttendee,
  makeMeeting,
  resetGovernance,
  type GovWorld,
} from '../../helpers/governance';

afterAll(closeDb);

const NOW = Date.parse('2026-12-07T04:30:00Z');
const at = (minutes: number) => new Date(NOW + minutes * 60_000);
const audits = (action: string) => AuditLog.count({ where: { action } });
const setting = (sid: number, key: string, value: unknown) =>
  sequelize.transaction(t => settings.set(systemCtx('test'), sid, key as never, value as never, t));

describe('module 22 part 22.2: running a meeting (BR-22-10..21)', () => {
  let w: GovWorld;
  beforeEach(async () => {
    await resetGovernance();
    w = await govWorld();
  });

  /** A PUBLISHED committee meeting starting in `startsIn` minutes with the four committee members invited (MEMBER basis). */
  async function committeeMeeting(startsIn = 20, o: Parameters<typeof makeMeeting>[1] = {}) {
    const m = await makeMeeting(w.sid, { status: 'PUBLISHED', scheduledStartAt: at(startsIn), ...o });
    const rows = [];
    for (const [uid, name] of [
      [w.adminId, 'Chair'],
      [w.secretary.userId, 'Secretary'],
      [w.treasurer.userId, 'Treasurer'],
      [w.committee.userId, 'Committee Member'],
    ] as const)
      rows.push(await makeAttendee(m, uid, { personName: name }));
    return { m, rows };
  }
  /** A PUBLISHED AGM (UNIT basis) with the four owners invited, one row per flat. */
  async function agm(startsIn = 20, o: Parameters<typeof makeMeeting>[1] = {}) {
    const m = await makeMeeting(w.sid, {
      status: 'PUBLISHED',
      meetingType: 'AGM',
      scheduledStartAt: at(startsIn),
      ...o,
    });
    const rows = [];
    for (const ow of w.owners)
      rows.push(
        await makeAttendee(m, ow.userId, { personName: ow.name, capacity: 'OWNER', unitId: ow.unitId }),
      );
    return { m, rows };
  }
  const start = (id: number, version = 1) => w.c('post', `/meetings/${id}/start`, { version });

  it('BR-22-10 / 17: start from 30 minutes before; eligible count and quorum are fixed at start (T22-10)', async () => {
    const { m } = await committeeMeeting(31);
    const early = await start(m.id);
    expect([early.status, early.body.code]).toEqual([422, 'MEETING_TOO_EARLY']);
    setNow(at(1));
    const r = await start(m.id);
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body.data).toMatchObject({
      id: m.id,
      status: 'IN_PROGRESS',
      eligibleCount: 4,
      quorumRequired: 3, // MAJORITY of 4
      inviteeCount: 4,
      version: 2,
    });
    expect(r.body.data.startedAt).toBe(at(1).toISOString());
    expect(r.body.data.rsvpCounts).toEqual({ PENDING: 4, YES: 0, NO: 0, MAYBE: 0 });
    expect(await audits('governance.meeting.started')).toBe(1);
    const again = await start(m.id, 2);
    expect([again.status, again.body.code]).toEqual([409, 'INVALID_STATE']);
    const stale = await w.c('post', `/meetings/${m.id}/close`, { version: 1 });
    expect([stale.status, stale.body.code]).toEqual([409, 'STALE_VERSION']);
  });

  it('BR-22-17: AGM LOWER_OF quorum on UNIT basis; an adjourned continuation with adjournedQuorum NONE needs 0', async () => {
    const { m } = await agm();
    const r = await start(m.id);
    expect(r.body.data).toMatchObject({ eligibleCount: 4, quorumRequired: 2 }); // ceil(4 × 0.3333) = 2, min(2, 20)
    await setting(w.sid, 'governance.adjournedQuorum', 'NONE');
    const parent = await makeMeeting(w.sid, { status: 'ADJOURNED', meetingType: 'AGM' });
    const child = await makeMeeting(w.sid, {
      status: 'PUBLISHED',
      meetingType: 'AGM',
      scheduledStartAt: at(10),
      extra: { parentMeetingId: parent.id },
    });
    await makeAttendee(child, w.owners[0]!.userId, { capacity: 'OWNER', unitId: w.owners[0]!.unitId });
    const c2 = await start(child.id);
    expect(c2.body.data).toMatchObject({ quorumRequired: 0, parent: { id: parent.id } });
  });

  it('BR-22-13 / 16 / 18: attendance marks move the live quorum; corrections after close; locked after approval', async () => {
    const { m, rows } = await committeeMeeting();
    const before = await w.c('post', `/meetings/${m.id}/attendance`, {
      marks: [{ attendeeId: rows[0]!.id, attendance: 'PRESENT' }],
    });
    expect([before.status, before.body.code]).toEqual([409, 'INVALID_STATE']);
    await start(m.id);
    const mark = (marks: unknown[]) => w.c('post', `/meetings/${m.id}/attendance`, { marks });
    const r1 = await mark([
      { attendeeId: rows[0]!.id, attendance: 'PRESENT' },
      { attendeeId: rows[1]!.id, attendance: 'PRESENT', attendanceMode: 'ONLINE' },
      { attendeeId: rows[2]!.id, attendance: 'APOLOGY' },
    ]);
    expect(r1.status, JSON.stringify(r1.body)).toBe(200);
    expect(r1.body.data.quorum).toEqual({
      countBasis: 'MEMBER',
      eligibleCount: 4,
      quorumRequired: 3,
      presentCount: 2,
      reached: false,
      reachedAt: null,
    });
    expect(r1.body.data.attendees).toHaveLength(3);
    expect(r1.body.data.attendees[1]).toMatchObject({
      attendance: 'PRESENT',
      attendanceMode: 'ONLINE',
      attendanceSource: 'MANUAL',
      countsForQuorum: true,
    });
    const r2 = await mark([{ attendeeId: rows[3]!.id, attendance: 'PRESENT' }]);
    expect(r2.body.data.quorum).toMatchObject({
      presentCount: 3,
      reached: true,
      reachedAt: at(0).toISOString(),
    });
    const q = await w.c('get', `/meetings/${m.id}/quorum`);
    expect(q.body.data).toMatchObject({ presentCount: 3, reached: true });
    expect(await audits('governance.attendance.marked')).toBe(4);
    // a mark of another meeting's attendee is 404; PROXY cannot be marked by hand
    const other = await makeMeeting(w.sid, { status: 'IN_PROGRESS' });
    const stranger = await makeAttendee(other, w.owners[0]!.userId);
    expect((await mark([{ attendeeId: stranger.id, attendance: 'PRESENT' }])).body.code).toBe(
      'ATTENDEE_NOT_FOUND',
    );
    expect(
      (await mark([{ attendeeId: rows[2]!.id, attendance: 'PRESENT', attendanceMode: 'PROXY' }])).status,
    ).toBe(400);
    // corrections after close, then locked once minutes are approved
    await Meeting.update({ status: 'CLOSED', closedAt: at(60) }, { where: { id: m.id } });
    expect((await mark([{ attendeeId: rows[2]!.id, attendance: 'PRESENT' }])).status).toBe(200);
    await Meeting.update({ minutesStatus: 'APPROVED' }, { where: { id: m.id } });
    const locked = await mark([{ attendeeId: rows[2]!.id, attendance: 'ABSENT' }]);
    expect([locked.status, locked.body.code]).toEqual([409, 'MINUTES_LOCKED']);
  });

  it('BR-22-16: UNIT basis counts one row per flat; three present co-owners of one flat count once (T22-13)', async () => {
    const { m, rows } = await agm();
    const flat = w.owners[0]!.unitId;
    const co1 = await makeAttendee(m, w.secretary.userId, { capacity: 'CO_OWNER', unitId: flat });
    const co2 = await makeAttendee(m, w.treasurer.userId, { capacity: 'CO_OWNER', unitId: flat });
    const guest = await makeAttendee(m, w.auditor.userId, { capacity: 'AUDITOR', hasVote: false });
    await start(m.id);
    const r = await w.c('post', `/meetings/${m.id}/attendance`, {
      marks: [rows[0]!.id, co1.id, co2.id, guest.id].map(attendeeId => ({
        attendeeId,
        attendance: 'PRESENT',
      })),
    });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body.data.quorum).toMatchObject({
      countBasis: 'UNIT',
      eligibleCount: 4,
      presentCount: 1,
      reached: false,
    });
    const flags = await MeetingAttendee.findAll({ where: { meetingId: m.id }, order: [['id', 'ASC']] });
    expect(flags.filter(f => f.countsForQuorum).map(f => f.id)).toEqual([rows[0]!.id]);
    // the first counting row leaves: the next co-owner of the flat takes over
    const r2 = await w.c('post', `/meetings/${m.id}/attendance`, {
      marks: [{ attendeeId: rows[0]!.id, attendance: 'ABSENT' }],
    });
    expect(r2.status, JSON.stringify(r2.body)).toBe(200);
    expect(r2.body.data.quorum.presentCount).toBe(1);
    expect((await MeetingAttendee.findByPk(co1.id))!.countsForQuorum).toBe(true);
  });

  it('BR-22-14 / 15: venue QR token, self check-in (idempotent), invitees only (T22-12)', async () => {
    const { m } = await agm(20, { mode: 'HYBRID' });
    const early = await w.c('get', `/meetings/${m.id}/qr`);
    expect([early.status, early.body.code]).toEqual([409, 'INVALID_STATE']);
    await start(m.id);
    const qr = await w.c('get', `/meetings/${m.id}/qr`);
    expect(qr.status).toBe(200);
    expect(qr.headers['cache-control']).toBe('no-store');
    expect(qr.body.data.url).toBe(
      `https://my.societyapp.in/resident/meetings/${m.id}/check-in?token=${encodeURIComponent(qr.body.data.token)}`,
    );
    expect(qr.body.data.validUntil).toBe(new Date((qrWindowOf(at(0), 60) + 2) * 60_000).toISOString());
    const owner = w.owners[0]!;
    const bad = await owner.c('post', `/me/meetings/${m.id}/check-in`, { token: 'nope' });
    expect([bad.status, bad.body.code]).toEqual([422, 'QR_TOKEN_INVALID']);
    const c1 = await owner.c('post', `/me/meetings/${m.id}/check-in`, { token: qr.body.data.token });
    expect(c1.status, JSON.stringify(c1.body)).toBe(200);
    expect(c1.body.data).toEqual({
      attendance: 'PRESENT',
      attendanceMode: 'IN_PERSON',
      checkedInAt: at(0).toISOString(),
      alreadyCheckedIn: false,
    });
    // the previous window is still accepted; two windows back is not
    setNow(at(1));
    const c2 = await owner.c('post', `/me/meetings/${m.id}/check-in`, { token: qr.body.data.token });
    expect(c2.body.data).toMatchObject({ alreadyCheckedIn: true, checkedInAt: at(0).toISOString() });
    setNow(at(2));
    const old = await w.owners[1]!.c('post', `/me/meetings/${m.id}/check-in`, { token: qr.body.data.token });
    expect(old.body.code).toBe('QR_TOKEN_INVALID');
    const row = await MeetingAttendee.findOne({ where: { meetingId: m.id, userId: owner.userId } });
    expect(row).toMatchObject({ attendance: 'PRESENT', attendanceSource: 'QR', countsForQuorum: true });
    expect(await audits('governance.attendance.checked_in')).toBe(1);
    // a person without an attendee row: 404 MEETING_NOT_FOUND
    const fresh = qrTokenFor(m.id, qrWindowOf(at(2), 60));
    await MeetingAttendee.destroy({ where: { meetingId: m.id, userId: w.owners[3]!.userId } });
    const outsider = await w.owners[3]!.c('post', `/me/meetings/${m.id}/check-in`, { token: fresh });
    expect([outsider.status, outsider.body.code]).toEqual([404, 'MEETING_NOT_FOUND']);
    // online join (HYBRID)
    const j = await w.owners[2]!.c('post', `/me/meetings/${m.id}/join`, {});
    expect(j.status, JSON.stringify(j.body)).toBe(200);
    expect(j.body.data).toEqual({
      onlineLink: 'https://meet.example.com/abc',
      checkedInAt: at(2).toISOString(),
    });
    expect(
      await MeetingAttendee.findOne({ where: { meetingId: m.id, userId: w.owners[2]!.userId } }),
    ).toMatchObject({
      attendanceMode: 'ONLINE',
      attendanceSource: 'ONLINE_JOIN',
    });
    const q = await w.c('get', `/meetings/${m.id}/quorum`);
    expect(q.body.data).toMatchObject({ presentCount: 2, quorumRequired: 2, reached: true });
  });

  it('T22-12: parallel check-ins of different attendees and the same attendee twice', async () => {
    const { m } = await agm();
    await start(m.id);
    const token = qrTokenFor(m.id, qrWindowOf(at(0), 60));
    const calls = [...w.owners, w.owners[0]!].map(o =>
      o.c('post', `/me/meetings/${m.id}/check-in`, { token }),
    );
    const res = await Promise.all(calls);
    expect(res.map(r => r.status)).toEqual([200, 200, 200, 200, 200]);
    expect(res.filter(r => r.body.data.alreadyCheckedIn).length).toBe(1);
    expect(await MeetingAttendee.count({ where: { meetingId: m.id, attendance: 'PRESENT' } })).toBe(4);
    expect((await w.c('get', `/meetings/${m.id}/quorum`)).body.data.presentCount).toBe(4);
  });

  it('join: an IN_PERSON meeting has no online attendance', async () => {
    const { m } = await agm();
    await start(m.id);
    const j = await w.owners[0]!.c('post', `/me/meetings/${m.id}/join`, {});
    expect([j.status, j.body.code]).toEqual([409, 'INVALID_STATE']);
  });

  it('BR-22-21: meeting proxy rules: off by default, self, same flat, deadline, holder limit (T22-22)', async () => {
    const { m } = await agm(48 * 60);
    const [o1, o2, o3, o4] = w.owners;
    const appoint = (o: typeof o1, holderUserId: number) =>
      o!.c('post', `/me/meetings/${m.id}/proxy`, { holderUserId }, { headers: idem() });
    expect((await appoint(o1, o2!.userId)).body.code).toBe('PROXY_NOT_ALLOWED');
    await setting(w.sid, 'governance.proxyMeetings', true);
    await setting(w.sid, 'governance.proxyMaxPerHolder', 1);
    expect((await appoint(o1, o1!.userId)).body.code).toBe('PROXY_SELF');
    const coOwner = await makeAttendee(m, w.secretary.userId, { capacity: 'CO_OWNER', unitId: o1!.unitId });
    expect((await appoint(o1, coOwner.userId)).body.code).toBe('PROXY_HOLDER_INVALID');
    expect((await appoint(o1, w.treasurer.userId)).body.code).toBe('PROXY_HOLDER_INVALID'); // not invited
    const ok = await appoint(o1, o2!.userId);
    expect(ok.status, JSON.stringify(ok.body)).toBe(200);
    expect(ok.body.data).toMatchObject({
      userId: o1!.userId,
      proxy: {
        status: 'PENDING_VERIFICATION',
        holder: { personName: o2!.name },
        submittedAt: at(0).toISOString(),
      },
      version: 2,
    });
    expect((await appoint(o1, o3!.userId)).body.code).toBe('PROXY_ALREADY_EXISTS');
    expect((await appoint(o3, o2!.userId)).body.code).toBe('PROXY_LIMIT_REACHED');
    await Meeting.update({ scheduledStartAt: at(23 * 60) }, { where: { id: m.id } }); // inside the 24 h deadline
    expect((await appoint(o4, o3!.userId)).body.code).toBe('PROXY_DEADLINE_PASSED');
    expect(await audits('governance.proxy.submitted')).toBe(1);
    // withdraw, then nothing open
    const wd = await o1!.c('delete', `/me/meetings/${m.id}/proxy`);
    expect(wd.body.data.proxy.status).toBe('VOID');
    expect((await o1!.c('delete', `/me/meetings/${m.id}/proxy`)).body.code).toBe('PROXY_NOT_PENDING');
  });

  it('BR-22-21: verify, the holder present carries the principal; the principal in person voids it; close ends proxies', async () => {
    await setting(w.sid, 'governance.proxyMeetings', true);
    await setting(w.sid, 'governance.proxyCountsForQuorum', true);
    const { m, rows } = await agm(48 * 60);
    const [o1, o2, o3] = w.owners;
    await o1!.c('post', `/me/meetings/${m.id}/proxy`, { holderUserId: o2!.userId });
    await o3!.c('post', `/me/meetings/${m.id}/proxy`, { holderUserId: o2!.userId });
    const verify = (attendeeId: number, body: unknown) =>
      w.c('post', `/meetings/${m.id}/attendees/${attendeeId}/proxy/verify`, body);
    const bad = await verify(rows[0]!.id, { decision: 'REJECT' });
    expect(bad.status).toBe(400);
    const v1 = await verify(rows[0]!.id, { decision: 'APPROVE' });
    expect(v1.status, JSON.stringify(v1.body)).toBe(200);
    expect(v1.body.data.proxy).toMatchObject({ status: 'VERIFIED', verifiedAt: at(0).toISOString() });
    expect((await verify(rows[0]!.id, { decision: 'APPROVE' })).body.code).toBe('PROXY_NOT_PENDING');
    const v3 = await verify(rows[2]!.id, { decision: 'REJECT', reason: 'The proxy form is not signed' });
    expect(v3.body.data.proxy).toMatchObject({
      status: 'REJECTED',
      rejectReason: 'The proxy form is not signed',
    });
    expect(await audits('governance.proxy.verified')).toBe(1);
    expect(await audits('governance.proxy.rejected')).toBe(1);
    await Meeting.update({ scheduledStartAt: at(0) }, { where: { id: m.id } });
    await start(m.id);
    const mk = await w.c('post', `/meetings/${m.id}/attendance`, {
      marks: [{ attendeeId: rows[1]!.id, attendance: 'PRESENT' }],
    });
    expect(mk.body.data.quorum).toMatchObject({ presentCount: 2, reached: true });
    const principal = mk.body.data.attendees.find((a: { id: number }) => a.id === rows[0]!.id);
    expect(principal).toMatchObject({
      attendance: 'PRESENT',
      attendanceMode: 'PROXY',
      attendanceSource: 'PROXY',
    });
    // the holder leaves: the principal reverts
    const away = await w.c('post', `/meetings/${m.id}/attendance`, {
      marks: [{ attendeeId: rows[1]!.id, attendance: 'ABSENT' }],
    });
    expect(away.body.data.quorum.presentCount).toBe(0);
    await w.c('post', `/meetings/${m.id}/attendance`, {
      marks: [{ attendeeId: rows[1]!.id, attendance: 'PRESENT' }],
    });
    // the principal comes in person: the proxy is void
    const token = qrTokenFor(m.id, qrWindowOf(at(0), 60));
    await o1!.c('post', `/me/meetings/${m.id}/check-in`, { token });
    expect(await MeetingAttendee.findByPk(rows[0]!.id)).toMatchObject({
      proxyStatus: 'VOID',
      attendanceMode: 'IN_PERSON',
      attendanceSource: 'QR',
    });
    expect(await audits('governance.proxy.voided')).toBe(1);
  });

  it('BR-22-19: adjourn needs no quorum and the waiting time; the child draft copies the agenda', async () => {
    const { m, rows } = await agm(0, { meetingType: 'SGM' });
    await makeAgendaItem(m, { seq: 1, title: 'Repair the terrace', requiresResolution: true });
    await makeAgendaItem(m, { seq: 2, title: 'Any other matter' });
    await start(m.id);
    const body = (version: number) => ({
      version,
      reason: 'Quorum was not present after the wait',
      newStartAt: '2026-12-28T12:30:00.000Z',
    });
    const early = await w.c('post', `/meetings/${m.id}/adjourn`, body(2));
    expect([early.status, early.body.code]).toEqual([422, 'QUORUM_WAIT_NOT_ELAPSED']);
    expect(early.body.message).toMatch(
      /^You can adjourn for want of quorum from \d{1,2} [A-Z][a-z]{2} \d{4}, \d{1,2}:\d{2} (am|pm) \(the scheduled start plus the \d+-minute wait\)$/,
    );
    await Meeting.update({ scheduledStartAt: at(-30) }, { where: { id: m.id } }); // the wait has passed
    await w.c('post', `/meetings/${m.id}/attendance`, {
      marks: [rows[0]!.id, rows[1]!.id].map(attendeeId => ({ attendeeId, attendance: 'PRESENT' })),
    });
    const quorate = await w.c('post', `/meetings/${m.id}/adjourn`, body(2));
    expect([quorate.status, quorate.body.code]).toEqual([409, 'INVALID_STATE']);
    await w.c('post', `/meetings/${m.id}/attendance`, {
      marks: [{ attendeeId: rows[1]!.id, attendance: 'ABSENT' }],
    });
    const r = await w.c('post', `/meetings/${m.id}/adjourn`, body(2));
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body.data).toMatchObject({
      status: 'ADJOURNED',
      adjournReason: 'Quorum was not present after the wait',
    });
    expect(r.body.data.child).toMatchObject({ status: 'DRAFT' });
    const child = (await Meeting.findByPk(r.body.data.child.id))!;
    expect(child).toMatchObject({
      parentMeetingId: m.id,
      meetingType: 'SGM',
      status: 'DRAFT',
      meetingNo: null,
      financialYear: '2026-27',
    });
    const items = await AgendaItem.findAll({ where: { meetingId: child.id }, order: [['seq', 'ASC']] });
    expect(items.map(i => [i.seq, i.title, i.outcome, i.requiresResolution])).toEqual([
      [1, 'Repair the terrace', 'PENDING', true],
      [2, 'Any other matter', 'PENDING', false],
    ]);
    expect(await audits('governance.meeting.adjourned')).toBe(1);
    expect(await audits('governance.meeting.created')).toBe(1);
  });

  it('BR-22-20: close lists agenda items still needing a resolution; then sets minutesDueBy (T22-17)', async () => {
    const { m } = await committeeMeeting();
    const it1 = await makeAgendaItem(m, {
      seq: 1,
      title: 'Approve painting quotes',
      requiresResolution: true,
    });
    await makeAgendaItem(m, {
      seq: 2,
      title: 'Deferred item',
      requiresResolution: true,
      extra: { outcome: 'DEFERRED' },
    });
    await start(m.id);
    const r1 = await w.c('post', `/meetings/${m.id}/close`, { version: 2 });
    expect([r1.status, r1.body.code]).toEqual([422, 'AGENDA_ITEMS_PENDING']);
    expect(r1.body.errors).toEqual([expect.objectContaining({ agendaItemId: it1.id })]);
    await it1.update({ outcome: 'NOT_TAKEN' });
    const r2 = await w.c('post', `/meetings/${m.id}/close`, { version: 2 });
    expect(r2.status, JSON.stringify(r2.body)).toBe(200);
    expect(r2.body.data).toMatchObject({
      status: 'CLOSED',
      closedAt: at(0).toISOString(),
      minutesDueBy: '2027-01-06',
    });
    expect(await audits('governance.meeting.closed')).toBe(1);
  });

  it("T22-01: another society's meeting or attendee is 404 on every conduct route", async () => {
    const other = await govWorld();
    const m = await makeMeeting(other.sid, { status: 'IN_PROGRESS' });
    const a = await makeAttendee(m, other.owners[0]!.userId, {
      unitId: other.owners[0]!.unitId,
      capacity: 'OWNER',
    });
    const cases: [string, string, unknown][] = [
      ['post', `/meetings/${m.id}/start`, { version: 1 }],
      [
        'post',
        `/meetings/${m.id}/adjourn`,
        { version: 1, reason: 'No quorum after waiting', newStartAt: '2026-12-28T12:30:00.000Z' },
      ],
      ['post', `/meetings/${m.id}/close`, { version: 1 }],
      ['post', `/meetings/${m.id}/attendance`, { marks: [{ attendeeId: a.id, attendance: 'PRESENT' }] }],
      ['get', `/meetings/${m.id}/quorum`, undefined],
      ['get', `/meetings/${m.id}/qr`, undefined],
      ['post', `/meetings/${m.id}/attendees/${a.id}/proxy/verify`, { decision: 'APPROVE' }],
    ];
    for (const [method, path, body] of cases) {
      const r = await w.c(method as 'get', path, body);
      expect([path, r.status, r.body.code]).toEqual([path, 404, 'MEETING_NOT_FOUND']);
    }
    for (const [method, path, body] of [
      ['post', `/me/meetings/${m.id}/check-in`, { token: 'x' }],
      ['post', `/me/meetings/${m.id}/join`, {}],
      ['post', `/me/meetings/${m.id}/proxy`, { holderUserId: w.owners[1]!.userId }],
      ['delete', `/me/meetings/${m.id}/proxy`, undefined],
    ] as const) {
      const r = await w.owners[0]!.c(method, path, body);
      expect([path, r.status, r.body.code]).toEqual([path, 404, 'MEETING_NOT_FOUND']);
    }
    // own meeting, another meeting's attendee id
    const { m: mine } = await committeeMeeting();
    const v = await w.c('post', `/meetings/${mine.id}/attendees/${a.id}/proxy/verify`, {
      decision: 'APPROVE',
    });
    expect([v.status, v.body.code]).toEqual([404, 'ATTENDEE_NOT_FOUND']);
  });

  it('T22-04: a society below Premium gets 402 on the conduct routes', async () => {
    const std = await govWorld('STANDARD');
    const m = await makeMeeting(std.sid, { status: 'PUBLISHED', scheduledStartAt: at(10) });
    const r = await std.c('post', `/meetings/${m.id}/start`, { version: 1 });
    expect([r.status, r.body.code]).toEqual([402, 'FEATURE_NOT_IN_PLAN']);
  });
});
