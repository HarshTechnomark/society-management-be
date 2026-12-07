import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import {
  ApprovalRequest,
  AuditLog,
  closeDb,
  InboxItem,
  Meeting,
  Notification,
  Resolution,
  User,
} from '../../../src/models';
import { drainQueues } from '../../../src/lib/queue';
import { JOBS } from '../../../src/modules/governance/governance.constants';
import { runGovernanceJob } from '../../../src/modules/governance/governance.jobs';
import { governancePortCalls } from '../../../src/modules/governance/governance.ports';
import { minutesHashOf } from '../../../src/modules/governance/governance.rules';
import { committeeApprove, committeeChanges, committeeReject } from '../../helpers/approvals-decide';
import {
  govWorld,
  makeActionItem,
  makeAgendaItem,
  makeAttendee,
  makeMeeting,
  makeResolution,
  resetGovernance,
  type GovWorld,
} from '../../helpers/governance';

afterAll(closeDb);

const audits = (action: string) => AuditLog.count({ where: { action } });
const notified = async (templateKey: string): Promise<number[]> => {
  const [a, b] = await Promise.all([
    InboxItem.findAll({ where: { templateKey }, attributes: ['userId'] }),
    Notification.findAll({ where: { templateKey }, attributes: ['userId'] }),
  ]);
  return [...new Set([...a, ...b].map(x => x.userId).filter((x): x is number => !!x))].sort((x, y) => x - y);
};
const requestOf = (meetingId: number) =>
  ApprovalRequest.findOne({ where: { type: 'MINUTES', entityId: meetingId }, order: [['id', 'DESC']] });

describe('module 22 part 22.2: minutes (BR-22-32..38)', () => {
  let w: GovWorld;
  beforeEach(async () => {
    await resetGovernance();
    w = await govWorld();
  });

  /** A CLOSED committee meeting with attendance, an agenda item with notes, a resolution and an action item. */
  async function closedMeeting(o: Parameters<typeof makeMeeting>[1] = {}) {
    const m = await makeMeeting(w.sid, { status: 'CLOSED', title: 'December committee meeting', ...o });
    await makeAttendee(m, w.adminId, { personName: 'Chair', attendance: 'PRESENT' });
    await makeAttendee(m, w.secretary.userId, { personName: 'Secretary', attendance: 'PRESENT' });
    await makeAttendee(m, w.treasurer.userId, { personName: 'Treasurer', attendance: 'APOLOGY' });
    const item = await makeAgendaItem(m, {
      seq: 1,
      title: 'Painting quotes',
      extra: { notes: 'Three quotes were compared.', outcome: 'RESOLVED' },
    });
    await makeResolution(m, {
      agendaItemId: item.id,
      resolutionNo: 'RES/2026-27/000011',
      votesFor: 2,
      votesAgainst: 0,
      votingPresent: 2,
    });
    await makeActionItem(m, w.secretary.userId, { title: 'Issue the work order', dueDate: '2026-12-21' });
    return m;
  }
  const sec = () => w.secretary.c;

  it('BR-22-32 / 33: generate-draft from the meeting; replace only on request; PUT strips HTML', async () => {
    const live = await makeMeeting(w.sid, { status: 'IN_PROGRESS' });
    const early = await sec()('post', `/meetings/${live.id}/minutes/generate-draft`, {});
    expect([early.status, early.body.code]).toEqual([409, 'INVALID_STATE']);
    const m = await closedMeeting();
    const g = await sec()('post', `/meetings/${m.id}/minutes/generate-draft`, {});
    expect(g.status, JSON.stringify(g.body)).toBe(200);
    expect(g.body.data).toMatchObject({
      status: 'DRAFT',
      approvedAt: null,
      contentHash: null,
      errata: [],
      version: 2,
    });
    const text: string = g.body.data.text;
    expect(text).toContain('# Governance CHS');
    expect(text).toContain(`Minutes of the Managing committee meeting ${m.meetingNo}`);
    expect(text).toContain('- Present: Chair, Secretary');
    expect(text).toContain('- Apologies: Treasurer');
    expect(text).toContain('### 1. Painting quotes');
    expect(text).toContain('Three quotes were compared.');
    expect(text).toContain('### RES/2026-27/000011 (ordinary)');
    expect(text).toContain('For 2, against 0, abstained 0: **PASSED**');
    expect(text).toContain('- Issue the work order: Secretary, due 21 Dec 2026');
    expect(text).toMatch(/\*\*Date:\*\* \d{1,2} [A-Z][a-z]{2} \d{4}, \d{1,2}:\d{2} (am|pm)/);
    const again = await sec()('post', `/meetings/${m.id}/minutes/generate-draft`, {});
    expect([again.status, again.body.code]).toEqual([409, 'INVALID_STATE']);
    expect(
      (await sec()('post', `/meetings/${m.id}/minutes/generate-draft`, { replace: true })).body.data.version,
    ).toBe(3);
    const put = await sec()('put', `/meetings/${m.id}/minutes`, {
      version: 3,
      minutesText: '## Minutes\n\n<script>x</script>**Approved** the quotes.',
    });
    expect(put.status, JSON.stringify(put.body)).toBe(200);
    expect(put.body.data.text).toBe('## Minutes\n\nx**Approved** the quotes.');
    const empty = await sec()('put', `/meetings/${m.id}/minutes`, { version: 4, minutesText: '<b></b>' });
    expect([empty.status, empty.body.code]).toEqual([422, 'MINUTES_EMPTY']);
    const stale = await sec()('put', `/meetings/${m.id}/minutes`, { version: 1, minutesText: 'Text' });
    expect(stale.body.code).toBe('STALE_VERSION');
    expect(await audits('governance.minutes.drafted')).toBe(2);
    expect(await audits('governance.minutes.saved')).toBe(1);
    const get = await w.c('get', `/meetings/${m.id}/minutes`);
    expect(get.body.data).toMatchObject({
      status: 'DRAFT',
      text: '## Minutes\n\nx**Approved** the quotes.',
      dueBy: null,
      version: 4,
    });
  });

  it('BR-22-34 / 35 / 31: submit → module 14 → approved: hash, resolutions locked, PDF rendered, AGM compliance (T22-18)', async () => {
    const m = await closedMeeting({ meetingType: 'AGM', countBasis: 'UNIT' });
    expect((await sec()('post', `/meetings/${m.id}/minutes/submit`, { version: 1 })).body.code).toBe(
      'MINUTES_EMPTY',
    );
    await sec()('post', `/meetings/${m.id}/minutes/generate-draft`, {});
    const s = await sec()('post', `/meetings/${m.id}/minutes/submit`, { version: 2 });
    expect(s.status, JSON.stringify(s.body)).toBe(200);
    const req = (await requestOf(m.id))!;
    expect(req).toMatchObject({
      entityType: 'meeting',
      status: 'PENDING',
      requesterUserId: w.secretary.userId,
    });
    expect(s.body.data).toMatchObject({
      status: 'IN_APPROVAL',
      approvalRequestId: Number(req.id),
      version: 3,
    });
    const edit = await sec()('put', `/meetings/${m.id}/minutes`, { version: 3, minutesText: 'Changed' });
    expect([edit.status, edit.body.code]).toEqual([409, 'INVALID_STATE']);
    expect((await sec()('post', `/meetings/${m.id}/minutes/submit`, { version: 3 })).body.code).toBe(
      'INVALID_STATE',
    );
    await committeeApprove(Number(req.id));
    const after = (await Meeting.findByPk(m.id))!;
    expect(after).toMatchObject({ minutesStatus: 'APPROVED', minutesApprovalRequestId: Number(req.id) });
    expect(after.minutesApprovedBy).not.toBe(w.secretary.userId);
    expect(after.minutesContentHash).toBe(
      minutesHashOf({
        meetingNo: m.meetingNo,
        minutesText: after.minutesText!,
        resolutions: [
          {
            resolutionNo: 'RES/2026-27/000011',
            votesFor: 2,
            votesAgainst: 0,
            votesAbstain: 0,
            status: 'PASSED',
          },
        ],
        present: 2,
      }),
    );
    expect((await Resolution.findOne({ where: { meetingId: m.id } }))!.isLocked).toBe(true);
    expect(governancePortCalls.find(c => c.fn === 'compliance.completeFromSource')?.input).toMatchObject({
      itemType: 'AGM',
      reference: m.meetingNo,
      sourceModule: '22',
    });
    expect(await audits('governance.minutes.approved')).toBe(1);
    expect(await audits('governance.resolution.locked')).toBe(1);
    await drainQueues();
    const rendered = (await Meeting.findByPk(m.id))!;
    expect(rendered.minutesDocumentId).toEqual(expect.any(Number));
    expect(governancePortCalls.find(c => c.fn === 'documents.fileFromSource')?.input).toMatchObject({
      sourceType: 'MINUTES',
      sourceId: m.id,
      visibility: 'MEMBERS',
    });
    expect(await audits('governance.minutes.published')).toBe(1);
    const url = await w.c('get', `/meetings/${m.id}/minutes/download-url`);
    expect(url.status, JSON.stringify(url.body)).toBe(200);
    expect(url.body.data.url).toMatch(/^\/api\/v1\/dev\/files\/\d+$/);
    expect(await notified('governance.minutes_approved')).toEqual(
      [w.adminId, w.secretary.userId, w.treasurer.userId].sort((a, b) => a - b),
    );
    // after approval: text locked, attendance locked, errata allowed
    const locked = await sec()('put', `/meetings/${m.id}/minutes`, {
      version: rendered.version,
      minutesText: 'Changed',
    });
    expect([locked.status, locked.body.code]).toEqual([409, 'MINUTES_LOCKED']);
    expect(
      (await sec()('post', `/meetings/${m.id}/minutes/generate-draft`, { replace: true })).body.code,
    ).toBe('MINUTES_LOCKED');
  });

  it('BR-22-37: errata after approval only, approve permission, at most 50; hash unchanged; PDF re-rendered', async () => {
    const m = await closedMeeting();
    const before = await w.c('post', `/meetings/${m.id}/minutes/errata`, {
      text: 'Item 1: the amount is Rs 1,20,000.',
    });
    expect([before.status, before.body.code]).toEqual([409, 'INVALID_STATE']);
    await Meeting.update(
      {
        minutesStatus: 'APPROVED',
        minutesText: 'Approved text',
        minutesContentHash: 'a'.repeat(64),
        minutesDocumentId: null,
      },
      { where: { id: m.id } },
    );
    expect(
      (await w.treasurer.c('post', `/meetings/${m.id}/minutes/errata`, { text: 'Treasurer erratum' })).status,
    ).toBe(403);
    const e1 = await w.c('post', `/meetings/${m.id}/minutes/errata`, {
      text: 'Item 1: the amount is Rs 1,20,000.',
    });
    expect(e1.status, JSON.stringify(e1.body)).toBe(200);
    expect(e1.body.data.errata).toEqual([
      {
        at: '2026-12-07T04:30:00.000Z',
        by: { id: w.adminId, name: (await User.findByPk(w.adminId))!.name },
        text: 'Item 1: the amount is Rs 1,20,000.',
      },
    ]);
    expect(e1.body.data.contentHash).toBe('a'.repeat(64));
    expect(await audits('governance.minutes.erratum_added')).toBe(1);
    await drainQueues();
    expect(governancePortCalls.filter(c => c.fn === 'renderer.minutesPdf')).toHaveLength(1);
    // committee minutes stay with the committee even when general body minutes go to members
    expect(governancePortCalls.find(c => c.fn === 'documents.fileFromSource')?.input).toMatchObject({
      sourceType: 'MINUTES',
      visibility: 'COMMITTEE',
    });
    await Meeting.update(
      {
        minutesErrata: Array.from({ length: 50 }, () => ({
          at: '2026-12-07T04:30:00.000Z',
          by: null,
          text: 'x',
        })),
      },
      { where: { id: m.id } },
    );
    const full = await w.c('post', `/meetings/${m.id}/minutes/errata`, { text: 'One too many' });
    expect([full.status, full.body.code]).toEqual([422, 'ERRATA_LIMIT_REACHED']);
  });

  it('BR-22-35: rejected / changes requested return the minutes to DRAFT with the comment; resubmit reuses the request', async () => {
    const m = await closedMeeting();
    await sec()('post', `/meetings/${m.id}/minutes/generate-draft`, {});
    await sec()('post', `/meetings/${m.id}/minutes/submit`, { version: 2 });
    const req = (await requestOf(m.id))!;
    await committeeChanges(Number(req.id), 'Add the treasurer report please');
    const back = await w.c('get', `/meetings/${m.id}/minutes`);
    expect(back.body.data).toMatchObject({
      status: 'DRAFT',
      returnComment: 'Add the treasurer report please',
      version: 4,
    });
    expect(await notified('governance.minutes_returned')).toEqual([w.secretary.userId]);
    const re = await sec()('post', `/meetings/${m.id}/minutes/submit`, { version: 4 });
    expect(re.body.data).toMatchObject({
      status: 'IN_APPROVAL',
      approvalRequestId: Number(req.id),
      returnComment: null,
    });
    expect((await ApprovalRequest.findByPk(req.id))!.status).toBe('PENDING');
    await committeeReject(Number(req.id), 'The attendance is wrong here');
    expect(await Meeting.findByPk(m.id)).toMatchObject({
      minutesStatus: 'DRAFT',
      minutesReturnComment: 'The attendance is wrong here',
    });
    const fresh = await sec()('post', `/meetings/${m.id}/minutes/submit`, { version: 6 });
    expect(fresh.status, JSON.stringify(fresh.body)).toBe(200);
    expect(fresh.body.data.approvalRequestId).not.toBe(Number(req.id));
    expect(await audits('governance.minutes.returned')).toBe(2);
  });

  it('minutes-reminders job: day 7, 14 and approvalDays − 5 after closing, once each (BR-22-36)', async () => {
    const m = await closedMeeting({
      extra: { closedAt: new Date('2026-11-30T10:00:00Z'), minutesDueBy: '2026-12-30' },
    });
    await runGovernanceJob(JOBS.minutesReminders, { societyId: w.sid }); // day 7
    await runGovernanceJob(JOBS.minutesReminders, { societyId: w.sid });
    expect((await Meeting.findByPk(m.id))!.lastMinutesReminderDay).toBe(7);
    const sent = await notified('governance.minutes_reminder');
    expect(sent).toContain(w.adminId);
    expect(sent).toContain(w.secretary.userId);
    const count = await InboxItem.count({ where: { templateKey: 'governance.minutes_reminder' } });
    const { setNow } = await import('../../../src/lib/clock.js');
    setNow('2026-12-23T04:30:00Z'); // day 23: catches up to 14 only once, not 25
    await runGovernanceJob(JOBS.minutesReminders, { societyId: w.sid });
    expect((await Meeting.findByPk(m.id))!.lastMinutesReminderDay).toBe(14);
    setNow('2026-12-25T04:30:00Z'); // day 25 = 30 − 5
    await runGovernanceJob(JOBS.minutesReminders, { societyId: w.sid });
    expect((await Meeting.findByPk(m.id))!.lastMinutesReminderDay).toBe(25);
    expect(await InboxItem.count({ where: { templateKey: 'governance.minutes_reminder' } })).toBe(count * 3);
  });

  it("T22-01 / download: another society's meeting is 404; no PDF yet is 404 NOT_FOUND", async () => {
    const other = await govWorld();
    const om = await makeMeeting(other.sid, { status: 'CLOSED' });
    for (const [method, path, body] of [
      ['get', `/meetings/${om.id}/minutes`, undefined],
      ['post', `/meetings/${om.id}/minutes/generate-draft`, {}],
      ['put', `/meetings/${om.id}/minutes`, { version: 1, minutesText: 'x' }],
      ['post', `/meetings/${om.id}/minutes/submit`, { version: 1 }],
      ['post', `/meetings/${om.id}/minutes/errata`, { text: 'x' }],
      ['get', `/meetings/${om.id}/minutes/download-url`, undefined],
    ] as const) {
      const r = await w.c(method, path, body);
      expect([path, r.status, r.body.code]).toEqual([path, 404, 'MEETING_NOT_FOUND']);
    }
    const m = await closedMeeting();
    const r = await w.c('get', `/meetings/${m.id}/minutes/download-url`);
    expect([r.status, r.body.code]).toEqual([404, 'NOT_FOUND']);
  });
});
