import { Op } from 'sequelize';
import type { JobData } from '../../lib/queue';
import { now } from '../../lib/clock';
import { Meeting, MeetingAttendee } from '../../models';
import { notify } from '../communication/communication.public';
import { JOBS, NOTIFY } from './governance.constants';
import { setJobSlot } from './governance.jobs';
import {
  liveAgenda,
  localText,
  n,
  NOTICE_FILE_PREFIX,
  noticeFileOf,
  notifyInvitees,
} from './governance.meetings.core';
import { governancePorts } from './governance.ports';
import { execRows, governanceSettings, govTx, societyCtx, tzOf } from './governance.shared';
import { addDaysYmd, addMonthsYmd, daysBetween, startOfLocalDay, todayIn } from './governance.time';

/** Part 22.1 job slots (9.1): `meeting-reminders` (BR-22-11), `agm-due` (BR-22-12), `render-notice` (BR-22-5, BR-22-7, BR-22-8). */

/**
 * BR-22-11: for each PUBLISHED meeting, the latest reminder slot whose time has come (`start − hours ≤ now < start`) goes to attendees whose
 * RSVP is not NO and whose `reminderMask` bit of that slot is clear. Earlier (larger) slots that were missed are marked sent too, so a
 * meeting published 2 hours ahead never gets a "24 hours" reminder. Bit i = position i of `governance.meetingReminderHours`.
 */
export async function meetingRemindersFor(societyId: number): Promise<number> {
  const st = await governanceSettings(societyId);
  const slots = st.meetingReminderHours.slice(0, 3).map((h, i) => ({ h: Number(h), bit: 1 << i }));
  if (!slots.length) return 0;
  const at = now();
  const maxH = Math.max(...slots.map(x => x.h));
  const meetings = await Meeting.findAll({
    where: {
      societyId,
      status: 'PUBLISHED',
      scheduledStartAt: { [Op.gt]: at, [Op.lte]: new Date(at.getTime() + maxH * 3_600_000) },
    },
  });
  if (!meetings.length) return 0;
  const ctx = await societyCtx(societyId, 'governance-meeting-reminders');
  let sent = 0;
  for (const meeting of meetings) {
    const start = new Date(meeting.scheduledStartAt).getTime();
    const due = slots.filter(x => start - x.h * 3_600_000 <= at.getTime());
    if (!due.length) continue;
    const latest = due.reduce((a, b) => (b.h < a.h ? b : a));
    const mask = due.reduce((acc, x) => acc | x.bit, 0);
    sent += await govTx(async t => {
      const m = await Meeting.findOne({
        where: { id: meeting.id, societyId },
        transaction: t,
        lock: t.LOCK.UPDATE,
      });
      if (!m || m.status !== 'PUBLISHED') return 0;
      const rows = (
        await MeetingAttendee.findAll({
          where: { meetingId: m.id, rsvp: { [Op.ne]: 'NO' } },
          transaction: t,
          lock: t.LOCK.UPDATE,
        })
      ).filter(a => (n(a.reminderMask) & latest.bit) === 0);
      if (!rows.length) return 0;
      await execRows(
        'UPDATE meeting_attendees SET reminderMask = reminderMask | :mask WHERE id IN (:ids)',
        { mask, ids: rows.map(r => n(r.id)) },
        t,
      );
      notifyInvitees(
        t,
        ctx,
        NOTIFY.meetingReminder,
        m,
        rows,
        null,
        `meeting-reminder:${n(m.id)}:${latest.h}`,
      );
      return rows.length;
    });
  }
  return sent;
}

const dateText = (ymd: string) =>
  new Intl.DateTimeFormat('en-GB', {
    timeZone: 'UTC',
    day: '2-digit',
    month: 'short',
    year: 'numeric',
  }).format(new Date(`${ymd}T00:00:00Z`));
export const AGM_DUE_OFFSETS = [60, 30, 7] as const;

/**
 * BR-22-12: the AGM of the financial year that ended on 31 March is due `governance.agmDueMonths` after it. Without a non-cancelled AGM
 * starting between 1 April and the due date, the Chairman and the Secretary are told at 60, 30 and 7 days before (advice only;
 * `dedupeKey` per due date and offset).
 */
export async function agmDueFor(societyId: number): Promise<{ dueDate: string; daysLeft: number } | null> {
  const ctx = await societyCtx(societyId, 'governance-agm-due');
  const tz = tzOf(ctx);
  const st = await governanceSettings(societyId);
  const today = todayIn(now(), tz);
  const year = Number(today.slice(0, 4)) - (Number(today.slice(5, 7)) >= 4 ? 0 : 1);
  const dueDate = addMonthsYmd(`${year}-03-31`, st.agmDueMonths);
  const daysLeft = daysBetween(today, dueDate);
  if (!(AGM_DUE_OFFSETS as readonly number[]).includes(daysLeft)) return null;
  const held = await Meeting.count({
    where: {
      societyId,
      meetingType: 'AGM',
      status: { [Op.ne]: 'CANCELLED' },
      scheduledStartAt: {
        [Op.gte]: startOfLocalDay(`${year}-04-01`, tz),
        [Op.lt]: startOfLocalDay(addDaysYmd(dueDate, 1), tz),
      },
    },
  });
  if (held) return null;
  const financialYear = `${year - 1}-${String(year % 100).padStart(2, '0')}`;
  await notify(
    NOTIFY.agmDue,
    [{ roleKey: 'chairman' }, { roleKey: 'secretary' }],
    { dueDate: dateText(dueDate), daysLeft, financialYear, link: '/governance/meetings' },
    { societyId, dedupeKey: `agm-due:${societyId}:${dueDate}:${daysLeft}` },
  );
  return { dueDate, daysLeft };
}

/**
 * 9.1 `render-notice` (`jobId notice:<meetingId>:<revision>`): renders the notice PDF, stores it as a `GOVERNANCE_DOCUMENT` linked to the
 * meeting (`meeting-notice-<id>-r<revision>.pdf`, the previous one unlinked) and registers it in module 23 (`MEETING_NOTICE`, a new version
 * on every corrigendum). Skips a meeting that is no longer PUBLISHED / IN_PROGRESS or a revision that a newer one replaced.
 */
export async function renderNoticeFor(societyId: number, data: JobData): Promise<number | null> {
  const meetingId = Number(data.meetingId);
  const revision = Number(data.revision ?? 0);
  const m = await Meeting.findOne({ where: { id: meetingId, societyId } });
  if (!m || !['PUBLISHED', 'IN_PROGRESS'].includes(m.status) || revision < n(m.agendaRevision)) return null;
  const ctx = await societyCtx(societyId, 'governance-render-notice');
  const agenda = await liveAgenda(meetingId);
  const ports = governancePorts();
  const pdf = await ports.renderer.noticePdf({
    societyId,
    meetingId,
    model: {
      societyName: ctx.society?.name ?? '',
      meetingNo: m.meetingNo,
      meetingType: m.meetingType,
      title: m.title,
      startsAt: localText(new Date(m.scheduledStartAt), tzOf(ctx)),
      venue: m.venue,
      onlineLink: m.onlineLink,
      shortNoticeReason: m.shortNoticeReason,
      agendaRevision: revision,
      agenda: agenda.map(a => ({
        seq: n(a.seq),
        title: a.title,
        description: a.description,
        resolutionKind: a.requiresResolution ? a.resolutionKind : null,
        draftResolutionText: a.requiresResolution ? a.draftResolutionText : null,
        addedAfterPublish: !!a.addedAfterPublish,
      })),
    },
  });
  const { fileId } = await ports.files.storeSystemFile({
    societyId,
    name: `${NOTICE_FILE_PREFIX}${meetingId}-r${revision}.pdf`,
    content: pdf,
    contentType: 'application/pdf',
    ownerUserId: null,
  });
  const general = m.meetingType === 'AGM' || m.meetingType === 'SGM';
  return govTx(async t => {
    const row = await Meeting.findOne({
      where: { id: meetingId, societyId },
      transaction: t,
      lock: t.LOCK.UPDATE,
    });
    if (!row || revision < n(row.agendaRevision)) return null;
    const previous = await noticeFileOf(meetingId);
    await ports.files.link(ctx, [fileId], 'meeting', meetingId, t, 'notice');
    if (previous) await ports.files.unlink('meeting', meetingId, [previous]);
    const doc = await ports.documents.fileFromSource(
      ctx,
      {
        sourceModule: '22',
        sourceType: 'MEETING_NOTICE',
        sourceId: meetingId,
        title: `${row.meetingNo ?? ''} ${row.title}`.trim().slice(0, 200),
        fileId,
        category: 'GOVERNANCE',
        visibility: general ? 'MEMBERS' : 'COMMITTEE',
      },
      t,
    );
    await row.update({ noticeDocumentId: doc.documentId } as never, { transaction: t, silent: true });
    return doc.documentId;
  });
}

let registered = false;
/** Called once by `registerGovernanceJobs` (line `22.1`). */
export function registerMeetingJobs(): void {
  if (registered) return;
  registered = true;
  setJobSlot(JOBS.meetingReminders, async societyId => void (await meetingRemindersFor(societyId)));
  setJobSlot(JOBS.agmDue, async societyId => void (await agmDueFor(societyId)));
  setJobSlot(JOBS.renderNotice, async (societyId, data) => void (await renderNoticeFor(societyId, data)));
}
