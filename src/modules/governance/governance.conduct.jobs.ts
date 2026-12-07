import { Op } from 'sequelize';
import { AgendaItem, Meeting, Resolution } from '../../models';
import { now } from '../../lib/clock';
import type { JobData } from '../../lib/queue';
import { AUDIT, ENTITY, JOBS, NOTIFY } from './governance.constants';
import { setJobSlot } from './governance.jobs';
import { governancePorts } from './governance.ports';
import { auditGov, governanceSettings, govTx, notifyAfterCommit, societyCtx } from './governance.shared';
import { addDaysYmd, daysBetween, localDateOf, todayIn } from './governance.time';
import { ownerNameOf } from './governance.actions.service';

/**
 * Part 22.2 jobs (9.1): `render-minutes` (on approval and on each erratum), `minutes-reminders` (daily 09:10, BR-22-36) and
 * `action-reminders` (daily 09:00, BR-22-40). Each slot re-reads its rows under lock and keeps its guard columns, so a rerun sends nothing new.
 */
const n = (v: unknown) => Number(v);
const CHAIR_SECRETARY = [{ roleKey: 'chairman' }, { roleKey: 'secretary' }];

// ------------------------------------------------------------------ render-minutes (BR-22-35, BR-22-37, BR-22-38)
export async function renderMinutes(societyId: number, data: JobData): Promise<void> {
  const meetingId = n(data.meetingId);
  const m = await Meeting.findOne({ where: { id: meetingId, societyId } });
  if (!m || m.minutesStatus !== 'APPROVED') return;
  const ctx = await societyCtx(societyId, 'governance-render-minutes');
  const gs = await governanceSettings(societyId);
  const resolutions = await Resolution.findAll({ where: { meetingId }, order: [['resolutionNo', 'ASC']] });
  const ports = governancePorts();
  const pdf = await ports.renderer.minutesPdf({
    societyId,
    meetingId,
    model: {
      societyName: ctx.society?.name ?? '',
      meetingNo: m.meetingNo,
      meetingType: m.meetingType,
      title: m.title,
      heldOn: localDateOf(new Date(m.startedAt ?? m.scheduledStartAt), ctx.society?.timezone || undefined),
      minutesText: m.minutesText ?? '',
      errata: m.minutesErrata ?? [],
      contentHash: m.minutesContentHash,
      resolutions: resolutions.map(r => ({
        resolutionNo: r.resolutionNo,
        text: r.text,
        votesFor: n(r.votesFor),
        votesAgainst: n(r.votesAgainst),
        votesAbstain: n(r.votesAbstain),
        status: r.status,
      })),
    },
  });
  const { fileId } = await ports.files.storeSystemFile({
    societyId,
    name: `minutes-${(m.meetingNo ?? `meeting-${meetingId}`).replace(/[^A-Za-z0-9-]+/g, '-')}.pdf`,
    content: pdf,
    contentType: 'application/pdf',
    ownerUserId: null,
  });
  await govTx(async t => {
    const row = await Meeting.findOne({
      where: { id: meetingId, societyId },
      transaction: t,
      lock: t.LOCK.UPDATE,
    });
    if (!row || row.minutesStatus !== 'APPROVED') return;
    const doc = await ports.documents.fileFromSource(
      ctx,
      {
        sourceModule: '22',
        sourceType: 'MINUTES',
        sourceId: meetingId,
        title: `Minutes · ${row.meetingNo ?? row.title}`.slice(0, 200),
        fileId,
        category: 'GOVERNANCE',
        // Only general body minutes may reach every member; committee minutes stay with the committee.
        visibility:
          (row.meetingType === 'AGM' || row.meetingType === 'SGM') && gs.minutesVisibleToMembers
            ? 'MEMBERS'
            : 'COMMITTEE',
      },
      t,
    );
    await row.update({ minutesDocumentId: doc.documentId }, { transaction: t });
    await auditGov(ctx, t, {
      action: AUDIT.minutesPublished,
      entityType: ENTITY.meeting,
      entityId: meetingId,
      entityLabel: row.meetingNo,
      after: {
        documentId: doc.documentId,
        versionNo: doc.versionNo,
        errata: (row.minutesErrata ?? []).length,
      },
    });
  });
}

// ------------------------------------------------------------------ minutes-reminders (BR-22-36)
/** Reminder days after closing: 7, 14 and `minutesApprovalDays − 5` (deduplicated, positive, ascending). */
export const minutesReminderDays = (approvalDays: number): number[] =>
  [...new Set([7, 14, approvalDays - 5])].filter(d => d > 0).sort((a, b) => a - b);

export async function minutesReminders(societyId: number): Promise<void> {
  const ctx = await societyCtx(societyId, 'governance-minutes-reminders');
  const tz = ctx.society?.timezone || undefined;
  const today = todayIn(now(), tz);
  const gs = await governanceSettings(societyId);
  const slots = minutesReminderDays(gs.minutesApprovalDays);
  const candidates = await Meeting.findAll({
    where: {
      societyId,
      status: 'CLOSED',
      minutesStatus: { [Op.ne]: 'APPROVED' },
      closedAt: { [Op.ne]: null },
    },
    attributes: ['id'],
  });
  for (const c of candidates) {
    await govTx(async t => {
      const m = await Meeting.findOne({
        where: { id: c.id, societyId },
        transaction: t,
        lock: t.LOCK.UPDATE,
      });
      if (!m || m.status !== 'CLOSED' || m.minutesStatus === 'APPROVED' || !m.closedAt) return;
      const day = daysBetween(localDateOf(new Date(m.closedAt), tz), today);
      const last =
        m.lastMinutesReminderDay === null || m.lastMinutesReminderDay === undefined
          ? 0
          : n(m.lastMinutesReminderDay);
      const due = slots.filter(d => d <= day && d > last).pop();
      if (due === undefined) return;
      await m.update({ lastMinutesReminderDay: due }, { transaction: t });
      notifyAfterCommit(
        t,
        NOTIFY.minutesReminder,
        CHAIR_SECRETARY,
        {
          meetingId: n(m.id),
          meetingNo: m.meetingNo ?? '',
          title: m.title,
          dueBy: m.minutesDueBy ?? '',
          link: `/governance/meetings/${n(m.id)}/minutes`,
        },
        { societyId },
      );
    });
  }
}

// ------------------------------------------------------------------ action-reminders (BR-22-40)
export async function actionReminders(societyId: number): Promise<void> {
  const ctx = await societyCtx(societyId, 'governance-action-reminders');
  const today = todayIn(now(), ctx.society?.timezone || undefined);
  const gs = await governanceSettings(societyId);
  const candidates = await AgendaItem.findAll({
    where: {
      societyId,
      kind: 'ACTION',
      actionStatus: ['OPEN', 'IN_PROGRESS'],
      dueDate: { [Op.lte]: addDaysYmd(today, gs.actionReminderDays) },
    },
    attributes: ['id'],
  });
  for (const c of candidates) {
    await govTx(async t => {
      const it = await AgendaItem.findOne({
        where: { id: c.id, societyId },
        transaction: t,
        lock: t.LOCK.UPDATE,
      });
      if (!it || !it.dueDate || !it.ownerUserId || !['OPEN', 'IN_PROGRESS'].includes(it.actionStatus ?? ''))
        return;
      const meeting = await Meeting.findOne({
        where: { id: it.meetingId },
        attributes: ['meetingNo'],
        transaction: t,
      });
      if (!meeting) return; // a soft-deleted draft meeting
      const data = {
        actionItemId: n(it.id),
        title: it.title,
        dueDate: it.dueDate,
        meetingNo: meeting.meetingNo ?? '',
        link: `/governance/action-items/${n(it.id)}`,
      };
      const left = daysBetween(today, it.dueDate);
      const patch: Record<string, unknown> = {};
      const reminderFrom = addDaysYmd(it.dueDate, -gs.actionReminderDays);
      if (left === gs.actionReminderDays && !(it.lastReminderOn && it.lastReminderOn >= reminderFrom)) {
        patch.lastReminderOn = today;
        notifyAfterCommit(t, NOTIFY.actionItemDue, [n(it.ownerUserId)], data, { societyId });
      }
      if (
        today > it.dueDate &&
        (!it.lastOverdueNoticeOn || daysBetween(it.lastOverdueNoticeOn, today) >= 7)
      ) {
        patch.lastOverdueNoticeOn = today;
        notifyAfterCommit(t, NOTIFY.actionItemOverdue, [n(it.ownerUserId)], data, { societyId });
      }
      if (!it.escalatedAt && daysBetween(it.dueDate, today) >= gs.actionEscalationDays) {
        patch.escalatedAt = now();
        notifyAfterCommit(
          t,
          NOTIFY.actionItemEscalated,
          CHAIR_SECRETARY,
          { ...data, ownerName: await ownerNameOf(n(it.ownerUserId)) },
          { societyId },
        );
        await auditGov(ctx, t, {
          action: AUDIT.actionEscalated,
          entityType: ENTITY.actionItem,
          entityId: n(it.id),
          entityLabel: it.title,
          after: { dueDate: it.dueDate, daysOverdue: daysBetween(it.dueDate, today) },
        });
      }
      if (Object.keys(patch).length) await it.update(patch, { transaction: t });
    });
  }
}

/** Fills the 22.2 slots (called once from `registerGovernanceJobs`). */
export function registerConductJobs(): void {
  setJobSlot(JOBS.renderMinutes, renderMinutes);
  setJobSlot(JOBS.minutesReminders, minutesReminders);
  setJobSlot(JOBS.actionReminders, actionReminders);
}
