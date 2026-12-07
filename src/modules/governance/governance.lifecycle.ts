import type { Transaction } from 'sequelize';
import { Meeting, MeetingAttendee, Resolution } from '../../models';
import { now } from '../../lib/clock';
import { registerType } from '../approvals/approvals.public';
import type {
  ApprovalCtx,
  ApprovalDescription,
  ApprovalRequestView,
  TypeHandlers,
} from '../approvals/approvals.types';
import { APPROVAL_TYPE, AUDIT, ENTITY, NOTIFY } from './governance.constants';
import { governancePorts } from './governance.ports';
import { minutesHashOf } from './governance.rules';
import { auditGov, governanceSettings, notifyAfterCommit } from './governance.shared';
import { assertTransition } from './governance.state';
import { localDateOf } from './governance.time';
import { enqueueRenderMinutes } from './governance.minutes.service';

/**
 * Module 14 handlers of `MINUTES` (9.5), registered by `registerGovernance()`. Decisions are part 22.2 (BR-22-35, BR-22-36): each re-reads the
 * meeting under lock and does nothing unless the minutes are IN_APPROVAL (re-delivery safe). `describe` is real so the inbox always renders.
 */
// ------------------------------------------------------------------ decisions (part 22.2, BR-22-31, BR-22-35, BR-22-36)
const n = (v: unknown) => Number(v);
/** BR-22-35: lock, hash, APPROVED, resolutions locked, render-minutes job, AGM → compliance, notify; `t` is the approver's transaction. */
export async function onMinutesApproved(
  ctx: ApprovalCtx,
  req: ApprovalRequestView,
  t: Transaction,
): Promise<void> {
  const m = await Meeting.findOne({
    where: { id: req.entityId, societyId: req.societyId },
    transaction: t,
    lock: t.LOCK.UPDATE,
  });
  if (!m || m.minutesStatus !== 'IN_APPROVAL') return; // re-delivery or a stale request: nothing to do
  assertTransition('minutes', m.minutesStatus, 'APPROVED');
  const [resolutions, present] = await Promise.all([
    Resolution.findAll({
      where: { meetingId: m.id },
      order: [['resolutionNo', 'ASC']],
      transaction: t,
      lock: t.LOCK.UPDATE,
    }),
    MeetingAttendee.count({ where: { meetingId: m.id, attendance: 'PRESENT' }, transaction: t }),
  ]);
  const contentHash = minutesHashOf({
    meetingNo: m.meetingNo ?? null,
    minutesText: m.minutesText ?? '',
    resolutions: resolutions.map(r => ({
      resolutionNo: r.resolutionNo,
      votesFor: n(r.votesFor),
      votesAgainst: n(r.votesAgainst),
      votesAbstain: n(r.votesAbstain),
      status: r.status,
    })),
    present,
  });
  await m.update(
    {
      minutesStatus: 'APPROVED',
      minutesApprovedAt: now(),
      minutesApprovedBy: ctx.approval.actorUserId ?? null,
      minutesContentHash: contentHash,
      minutesApprovalRequestId: req.id,
      minutesReturnComment: null,
      version: n(m.version) + 1,
    },
    { transaction: t },
  );
  for (const r of resolutions)
    if (!r.isLocked) await r.update({ isLocked: true, version: n(r.version) + 1 }, { transaction: t });
  await auditGov(ctx, t, {
    action: AUDIT.minutesApproved,
    entityType: ENTITY.meeting,
    entityId: n(m.id),
    entityLabel: m.meetingNo,
    before: { minutesStatus: 'IN_APPROVAL' },
    after: { minutesStatus: 'APPROVED', contentHash, approvalRequestId: req.id },
  });
  if (resolutions.length)
    await auditGov(ctx, t, {
      action: AUDIT.resolutionLocked,
      entityType: ENTITY.meeting,
      entityId: n(m.id),
      entityLabel: m.meetingNo,
      after: { resolutionIds: resolutions.map(r => n(r.id)) },
    });
  if (m.meetingType === 'AGM') {
    const tz = ctx.society?.timezone || undefined;
    await governancePorts().compliance.completeFromSource(
      ctx,
      {
        itemType: 'AGM',
        completedOn: localDateOf(new Date(m.startedAt ?? m.scheduledStartAt), tz),
        reference: m.meetingNo ?? undefined,
        sourceModule: '22',
      },
      t,
    );
  }
  enqueueRenderMinutes(t, n(m.societyId), n(m.id), 0);
  const gs = await governanceSettings(n(m.societyId));
  const general = m.meetingType === 'AGM' || m.meetingType === 'SGM';
  if (!general || gs.minutesVisibleToMembers) {
    const ids = (
      await MeetingAttendee.findAll({ where: { meetingId: m.id }, attributes: ['userId'], transaction: t })
    ).map(a => n(a.userId));
    notifyAfterCommit(
      t,
      NOTIFY.minutesApproved,
      [...new Set(ids)],
      {
        meetingId: n(m.id),
        meetingNo: m.meetingNo ?? '',
        title: m.title,
        link: general ? `/me/meetings/${n(m.id)}` : `/governance/meetings/${n(m.id)}/minutes`,
      },
      { societyId: n(m.societyId) },
    );
  }
}
/** BR-22-36: back to DRAFT with the comment (`minutesReturnComment`), notify `minutes_returned`. Rejected, changes requested, cancelled, expired. */
export async function onMinutesReturned(
  ctx: ApprovalCtx,
  req: ApprovalRequestView,
  t: Transaction,
  how: 'REJECTED' | 'CHANGES_REQUESTED' | 'CANCELLED' | 'EXPIRED',
): Promise<void> {
  const m = await Meeting.findOne({
    where: { id: req.entityId, societyId: req.societyId },
    transaction: t,
    lock: t.LOCK.UPDATE,
  });
  if (!m || m.minutesStatus !== 'IN_APPROVAL') return;
  if (m.minutesApprovalRequestId && n(m.minutesApprovalRequestId) !== n(req.id)) return; // an older request
  assertTransition('minutes', m.minutesStatus, 'DRAFT');
  const comment = (ctx.approval.reason ?? req.decisionReason ?? how.replace('_', ' ').toLowerCase()).slice(
    0,
    1000,
  );
  await m.update(
    { minutesStatus: 'DRAFT', minutesReturnComment: comment, version: n(m.version) + 1 },
    { transaction: t },
  );
  await auditGov(ctx, t, {
    action: AUDIT.minutesReturned,
    entityType: ENTITY.meeting,
    entityId: n(m.id),
    entityLabel: m.meetingNo,
    before: { minutesStatus: 'IN_APPROVAL' },
    after: { minutesStatus: 'DRAFT', how },
    reason: comment,
  });
  notifyAfterCommit(
    t,
    NOTIFY.minutesReturned,
    [n(req.requesterUserId)],
    {
      meetingId: n(m.id),
      meetingNo: m.meetingNo ?? '',
      title: m.title,
      dueBy: m.minutesDueBy ?? '',
      comment,
      link: `/governance/meetings/${n(m.id)}/minutes`,
    },
    { societyId: n(m.societyId) },
  );
}

// ------------------------------------------------------------------ describe (real)
export async function describeMinutes(req: ApprovalRequestView): Promise<ApprovalDescription> {
  const m = await Meeting.findOne({ where: { id: req.entityId, societyId: req.societyId }, paranoid: false });
  if (!m) return { facts: [{ label: 'Meeting', value: 'Removed', kind: 'text' }], link: null };
  return {
    facts: [
      { label: 'Meeting', value: `${m.meetingNo ?? 'Draft'} · ${m.title}`, kind: 'text' },
      { label: 'Type', value: m.meetingType, kind: 'text' },
      { label: 'Held on', value: new Date(m.scheduledStartAt).toISOString().slice(0, 10), kind: 'date' },
      { label: 'Minutes length', value: `${(m.minutesText ?? '').length} characters`, kind: 'text' },
    ],
    link: `/governance/meetings/${m.id}/minutes`,
  };
}

export const minutesApprovalHandlers: TypeHandlers = {
  onApproved: (ctx, req, t) => onMinutesApproved(ctx, req, t),
  onRejected: (ctx, req, t) => onMinutesReturned(ctx, req, t, 'REJECTED'),
  onChangesRequested: (ctx, req, t) => onMinutesReturned(ctx, req, t, 'CHANGES_REQUESTED'),
  onCancelled: (ctx, req, t) => onMinutesReturned(ctx, req, t, 'CANCELLED'),
  onExpired: (ctx, req, t) => onMinutesReturned(ctx, req, t, 'EXPIRED'),
  describe: req => describeMinutes(req),
};

/** Idempotent (`replace: true`). */
export function registerGovernanceLifecycle(): void {
  registerType(APPROVAL_TYPE.minutes, minutesApprovalHandlers, { replace: true });
}
