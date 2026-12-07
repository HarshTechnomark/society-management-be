import type { Transaction } from 'sequelize';
import { AgendaItem, Meeting, MeetingAttendee, Resolution } from '../../models';
import { now } from '../../lib/clock';
import { enqueueAfterCommit } from '../../lib/queue';
import type { Ctx } from '../../types/context';
import { NotFoundError } from '../../utils/errors';
import * as approvals from '../approvals/approvals.public';
import {
  APPROVAL_TYPE,
  AUDIT,
  ENTITY,
  ERR,
  GOVERNANCE_QUEUE,
  JOB_ID,
  JOBS,
  LIMITS,
} from './governance.constants';
import { governancePorts } from './governance.ports';
import { stripHtml } from './governance.rules';
import {
  auditGov,
  conflict,
  findRow,
  govTx,
  invalidState,
  lockRow,
  meetingNotFound,
  societyIdOf,
  unprocessable,
  userIdOf,
} from './governance.shared';
import { assertTransition } from './governance.state';
import { actionViews, minutesViewOf } from './governance.conduct.view';
import type { MinutesView } from './governance.types';

/** Part 22.2: minutes draft, approval through module 14 `MINUTES`, errata, PDF (BR-22-32..38). README section 3.2. */
const n = (v: unknown) => Number(v);
const bump = (row: { version: number }) => n(row.version) + 1;
const TYPE_LABEL = {
  COMMITTEE: 'Managing committee',
  SUB_COMMITTEE: 'Sub-committee',
  AGM: 'Annual general',
  SGM: 'Special general',
};

/** `2026-12-21` → `21 Dec 2026` (minutes text, browser test bug 10). */
const dayText = (ymd: string): string =>
  new Intl.DateTimeFormat('en-IN', { timeZone: 'UTC', dateStyle: 'medium' }).format(
    new Date(`${ymd}T00:00:00Z`),
  );

export async function getMinutes(ctx: Ctx, id: number): Promise<MinutesView> {
  return minutesViewOf(await findRow(Meeting, societyIdOf(ctx), id, meetingNotFound));
}

/** BR-22-32: minutes exist for CLOSED or ADJOURNED meetings; APPROVED text never changes; IN_APPROVAL text cannot be edited. */
function assertEditable(m: Meeting): void {
  if (m.status !== 'CLOSED' && m.status !== 'ADJOURNED')
    throw invalidState('Minutes can be written once the meeting is closed or adjourned');
  if (m.minutesStatus === 'APPROVED')
    throw conflict(ERR.minutesLocked, 'The minutes are approved: add an erratum instead');
  if (m.minutesStatus === 'IN_APPROVAL')
    throw invalidState('The minutes are waiting for approval and cannot be edited');
}

/** BR-22-32: the draft text (Markdown subset, BR-22-33). Committee meetings list names; general meetings list counts. */
export async function buildMinutesDraft(ctx: Ctx, m: Meeting, t?: Transaction): Promise<string> {
  const tz = ctx.society?.timezone || undefined;
  const at = new Date(m.startedAt ?? m.scheduledStartAt);
  const [attendees, items, resolutions, actions] = await Promise.all([
    MeetingAttendee.findAll({ where: { meetingId: m.id }, order: [['personName', 'ASC']], transaction: t }),
    AgendaItem.findAll({
      where: { meetingId: m.id, kind: 'AGENDA' },
      order: [['seq', 'ASC']],
      transaction: t,
    }),
    Resolution.findAll({ where: { meetingId: m.id }, order: [['resolutionNo', 'ASC']], transaction: t }),
    AgendaItem.findAll({
      where: { meetingId: m.id, kind: 'ACTION' },
      order: [['dueDate', 'ASC']],
      transaction: t,
    }),
  ]);
  const clean = (s: string | null | undefined) => stripHtml(s ?? '').trim();
  const lines: string[] = [];
  lines.push(`# ${clean(ctx.society?.name) || 'Society'}`, '');
  lines.push(
    `## Minutes of the ${TYPE_LABEL[m.meetingType]} meeting${m.meetingNo ? ` ${m.meetingNo}` : ''}`,
    '',
  );
  lines.push(`**Title:** ${clean(m.title)}`, '');
  lines.push(
    `**Date:** ${new Intl.DateTimeFormat('en-IN', { timeZone: tz, dateStyle: 'medium', timeStyle: 'short' }).format(at)}`,
    '',
  );
  const place = [m.venue ? clean(m.venue) : null, m.mode !== 'IN_PERSON' ? 'online' : null]
    .filter(Boolean)
    .join(' and ');
  if (place) lines.push(`**Venue:** ${place}`, '');
  if (m.status === 'ADJOURNED') lines.push(`**Adjourned:** ${clean(m.adjournReason)}`, '');
  lines.push('## Attendance', '');
  const by = (mark: string) => attendees.filter(a => a.attendance === mark);
  const present = by('PRESENT');
  if (m.meetingType === 'AGM' || m.meetingType === 'SGM') {
    const flats = new Set(present.filter(a => a.hasVote).map(a => a.unitId ?? `P${a.id}`)).size;
    lines.push(`- Present: ${present.length} members from ${flats} flats`);
    lines.push(`- Present through a proxy: ${present.filter(a => a.attendanceMode === 'PROXY').length}`);
    lines.push(`- Quorum required: ${n(m.quorumRequired ?? 0)}`, '');
  } else {
    const names = (list: MeetingAttendee[]) => list.map(a => clean(a.personName)).join(', ') || 'None';
    lines.push(`- Present: ${names(present)}`);
    lines.push(`- Apologies: ${names(by('APOLOGY'))}`);
    lines.push(
      `- Absent: ${names(attendees.filter(a => a.attendance === 'ABSENT' || a.attendance === 'NOT_MARKED'))}`,
      '',
    );
  }
  lines.push('## Agenda', '');
  for (const it of items) {
    lines.push(`### ${it.seq}. ${clean(it.title)}`, '');
    if (it.notes) lines.push(clean(it.notes), '');
    lines.push(`Outcome: ${it.outcome.replace('_', ' ').toLowerCase()}`, '');
  }
  lines.push('## Resolutions', '');
  if (!resolutions.length) lines.push('No resolutions were recorded.', '');
  for (const r of resolutions) {
    lines.push(`### ${r.resolutionNo} (${r.resolutionKind.toLowerCase()})`, '', clean(r.text), '');
    lines.push(
      `For ${n(r.votesFor)}, against ${n(r.votesAgainst)}, abstained ${n(r.votesAbstain)}${r.castingVote ? `, casting vote ${r.castingVote.toLowerCase()}` : ''}: **${r.status}**`,
      '',
    );
  }
  lines.push('## Action items', '');
  if (!actions.length) lines.push('No action items.', '');
  for (const a of await actionViews(ctx, actions, t))
    lines.push(`- ${clean(a.title)}: ${clean(a.owner.name)}, due ${dayText(a.dueDate)}`);
  return lines.join('\n').trim().slice(0, LIMITS.minutesMax);
}

export async function generateMinutesDraft(
  ctx: Ctx,
  id: number,
  body: { replace?: boolean },
): Promise<MinutesView> {
  return govTx(async t => {
    const m = await lockRow(Meeting, societyIdOf(ctx), id, t, meetingNotFound);
    assertEditable(m);
    if (m.minutesText && !body.replace)
      throw invalidState('Minutes text already exists: send replace = true to rebuild it');
    const text = await buildMinutesDraft(ctx, m, t);
    const from = m.minutesStatus;
    assertTransition('minutes', from, 'DRAFT');
    await m.update(
      { minutesText: text, minutesStatus: 'DRAFT', version: bump(m), updatedBy: userIdOf(ctx) },
      { transaction: t },
    );
    await auditGov(ctx, t, {
      action: AUDIT.minutesDrafted,
      entityType: ENTITY.meeting,
      entityId: id,
      entityLabel: m.meetingNo,
      before: { minutesStatus: from },
      after: { minutesStatus: 'DRAFT', length: text.length, replaced: !!body.replace },
    });
    return minutesViewOf(m, t);
  });
}

export async function saveMinutes(
  ctx: Ctx,
  id: number,
  body: { version: number; minutesText: string },
): Promise<MinutesView> {
  return govTx(async t => {
    const m = await lockRow(Meeting, societyIdOf(ctx), id, t, meetingNotFound, { version: body.version });
    assertEditable(m);
    const text = stripHtml(body.minutesText).trim();
    if (!text) throw unprocessable(ERR.minutesEmpty, 'The minutes are empty', 'minutesText');
    const from = m.minutesStatus;
    assertTransition('minutes', from, 'DRAFT');
    await m.update(
      { minutesText: text, minutesStatus: 'DRAFT', version: bump(m), updatedBy: userIdOf(ctx) },
      { transaction: t },
    );
    await auditGov(ctx, t, {
      action: AUDIT.minutesSaved,
      entityType: ENTITY.meeting,
      entityId: id,
      entityLabel: m.meetingNo,
      before: { minutesStatus: from },
      after: { minutesStatus: 'DRAFT', length: text.length },
    });
    return minutesViewOf(m, t);
  });
}

/** BR-22-34: module 14 `MINUTES` request (or resubmit of the open CHANGES_REQUESTED one by the same requester). */
export async function submitMinutes(ctx: Ctx, id: number, version: number): Promise<MinutesView> {
  const societyId = societyIdOf(ctx);
  return govTx(async t => {
    const m = await lockRow(Meeting, societyId, id, t, meetingNotFound, { version });
    if (m.minutesStatus === 'APPROVED') throw conflict(ERR.minutesLocked, 'The minutes are already approved');
    if (m.minutesStatus === 'IN_APPROVAL') throw invalidState('The minutes are already waiting for approval');
    if (m.status !== 'CLOSED' && m.status !== 'ADJOURNED') throw invalidState();
    if (m.minutesStatus !== 'DRAFT' || !(m.minutesText ?? '').trim())
      throw unprocessable(ERR.minutesEmpty, 'Write the minutes before sending them for approval');
    assertTransition('minutes', 'DRAFT', 'IN_APPROVAL');
    const title = `Minutes · ${m.meetingNo ?? m.title}`.slice(0, 200);
    const payload = { meetingId: id, meetingNo: m.meetingNo, length: (m.minutesText ?? '').length };
    const open = await approvals.getOpenForEntity(societyId, APPROVAL_TYPE.minutes, id);
    const resubmit =
      !!open && open.status === 'CHANGES_REQUESTED' && n(open.requesterUserId) === userIdOf(ctx);
    // another drafter: close the old request while the minutes are still DRAFT (its `onCancelled` then changes nothing)
    if (open && !resubmit)
      await approvals.cancel(ctx, n(open.id), 'Minutes resubmitted by another member', t);
    // IN_APPROVAL before the request: an auto-approval runs `onApproved` inside `approvals.request` and expects it
    await m.update(
      {
        minutesStatus: 'IN_APPROVAL',
        minutesReturnComment: null,
        version: bump(m),
        updatedBy: userIdOf(ctx),
      },
      { transaction: t },
    );
    let requestId: number;
    if (resubmit) {
      await approvals.resubmit(ctx, n(open!.id), { title, payload }, t);
      requestId = n(open!.id);
    } else {
      const req = await approvals.request(
        ctx,
        { type: APPROVAL_TYPE.minutes, entityType: ENTITY.meeting, entityId: id, title, payload },
        t,
      );
      requestId = n(req.id);
    }
    await m.reload({ transaction: t });
    if (n(m.minutesApprovalRequestId) !== requestId)
      await m.update({ minutesApprovalRequestId: requestId }, { transaction: t });
    await auditGov(ctx, t, {
      action: AUDIT.minutesSubmitted,
      entityType: ENTITY.meeting,
      entityId: id,
      entityLabel: m.meetingNo,
      before: { minutesStatus: 'DRAFT' },
      after: { minutesStatus: m.minutesStatus, approvalRequestId: requestId },
    });
    return minutesViewOf(m, t);
  });
}

/** BR-22-37: append an erratum (APPROVED only, at most 50); the PDF is re-rendered; the content hash stays. */
export async function addErratum(ctx: Ctx, id: number, body: { text: string }): Promise<MinutesView> {
  const societyId = societyIdOf(ctx);
  return govTx(async t => {
    const m = await lockRow(Meeting, societyId, id, t, meetingNotFound);
    if (m.minutesStatus !== 'APPROVED')
      throw invalidState('Errata can be added once the minutes are approved');
    const errata = [...(m.minutesErrata ?? [])];
    if (errata.length >= LIMITS.errataMax)
      throw unprocessable(ERR.errataLimitReached, `At most ${LIMITS.errataMax} errata can be added`);
    const text = stripHtml(body.text).trim();
    errata.push({ at: now().toISOString(), by: userIdOf(ctx), text });
    await m.update({ minutesErrata: errata, version: bump(m), updatedBy: userIdOf(ctx) }, { transaction: t });
    await auditGov(ctx, t, {
      action: AUDIT.minutesErratum,
      entityType: ENTITY.meeting,
      entityId: id,
      entityLabel: m.meetingNo,
      after: { erratum: errata.length, text },
    });
    enqueueRenderMinutes(t, societyId, id, errata.length);
    return minutesViewOf(m, t);
  });
}

export function enqueueRenderMinutes(
  t: Transaction,
  societyId: number,
  meetingId: number,
  errataCount: number,
): void {
  enqueueAfterCommit(
    t,
    GOVERNANCE_QUEUE,
    JOBS.renderMinutes,
    { societyId, meetingId },
    { jobId: JOB_ID.minutes(meetingId, errataCount) },
  );
}

export async function minutesDownloadUrl(ctx: Ctx, id: number): Promise<{ url: string; expiresAt: string }> {
  const m = await findRow(Meeting, societyIdOf(ctx), id, meetingNotFound);
  const missing = () => new NotFoundError(ERR.notFound, 'The minutes PDF is not ready yet');
  if (!m.minutesDocumentId) throw missing();
  const u = await governancePorts().documents.downloadUrl(n(m.minutesDocumentId), 10);
  if (!u) throw missing();
  return { url: u.url, expiresAt: u.expiresAt.toISOString() };
}
