import { Op, type Transaction, type WhereOptions } from 'sequelize';
import type { z } from 'zod';
import { now } from '../../lib/clock';
import { logger } from '../../lib/logger';
import { AgendaItem, Meeting, MeetingAttendee } from '../../models';
import type { Ctx } from '../../types/context';
import { nextNumber, financialYearOf } from '../../utils/numberSequences';
import { notices } from '../communication/communication.public';
import {
  AUDIT,
  ENTITY,
  ERR,
  GENERAL_MEETING_TYPES,
  NOTICE,
  NOTIFY,
  ROOM,
  RT,
  SERIES,
  type AttendeeCapacity,
  type MeetingMode,
} from './governance.constants';
import {
  activeMembers,
  attendeesOf,
  enqueueNoticeRender,
  fieldError,
  localText,
  insertStandardAgenda,
  meetingOf,
  myRowOf,
  n,
  noticeFileOf,
  notifyInvitees,
  personNames,
  rebuildInvitees,
  scopeInvitees,
  scopeOf,
} from './governance.meetings.core';
import type * as s from './governance.meetings.validation';
import {
  agendaViews,
  attendeeViews,
  iso,
  meetingDetailOf,
  meetingListItems,
} from './governance.meetings.views';
import { checkNoticePeriod, noticeDaysFor } from './governance.rules';
import {
  attendeeNotFound,
  auditGov,
  emitAfterCommit,
  governanceSettings,
  govTx,
  invalidState,
  selectRows,
  snapshot,
  societyIdOf,
  todayOf,
  tzOf,
  unprocessable,
  userIdOf,
} from './governance.shared';
import { addDaysYmd, localDateOf, startOfLocalDay } from './governance.time';
import { governancePorts } from './governance.ports';
import type {
  AgendaItemView,
  AttendeeView,
  MeetingDetail,
  MeetingListItem,
  Page,
  ResolutionView,
} from './governance.types';

export {
  addAgendaItem,
  applyAgendaTemplate,
  deleteAgendaItem,
  getAgenda,
  patchAgendaItem,
  reorderAgenda,
} from './governance.meetings.agenda';
export { pickPeople, memberPicker } from './governance.meetings.people';

/**
 * Part 22.1: meetings, notice engine, invitees, RSVP (8.2, 8.3; BR-22-1..9, BR-22-12). Response shapes: README section 3.1. Agenda routes
 * live in `governance.meetings.agenda.ts`, the people pickers in `governance.meetings.people.ts` (both re-exported here).
 */
type I<T extends z.ZodTypeAny> = z.infer<T>;
export type MyMeetingListItem = MeetingListItem & { myRsvp: string; myAttendance: string };
export interface MyMeetingView {
  meeting: Omit<MeetingDetail, 'eligibleCount' | 'createdBy' | 'rsvpCounts'> & {
    /** `governance.proxyMeetings` and the caller has a vote (BR-22-21). */
    proxyAllowed: boolean;
    /** `scheduledStartAt − proxyDeadlineHours`, ISO; null when proxies are not allowed. */
    proxyDeadlineAt: string | null;
  };
  agenda: AgendaItemView[];
  me: AttendeeView;
  /** Notice PDF: short-lived URL (null until rendered). */
  notice: { documentId: number | null; downloadUrl: string | null };
  /** Minutes: text and PDF only when APPROVED and visible to the caller (BR-22-38); otherwise status only. */
  minutes: {
    status: string;
    text: string | null;
    documentId: number | null;
    downloadUrl: string | null;
  } | null;
  /** Resolutions of the meeting, only once the minutes are approved and visible (same rule as the home block). */
  resolutions: Pick<
    ResolutionView,
    | 'id'
    | 'resolutionNo'
    | 'resolutionKind'
    | 'text'
    | 'status'
    | 'decidedAt'
    | 'votesFor'
    | 'votesAgainst'
    | 'votesAbstain'
    | 'castingVote'
  >[];
}

const pageOf = <T>(data: T[], total: number, page: number, limit: number): Page<T> => ({
  data,
  pagination: { page, limit, total, totalPages: Math.ceil(total / limit) },
});
const fyOf = (ctx: Ctx, at: Date) => financialYearOf(localDateOf(at, tzOf(ctx)));

async function detail(ctx: Ctx, id: number): Promise<MeetingDetail> {
  const m = await meetingOf(ctx, id);
  return meetingDetailOf(ctx, m, await governanceSettings(societyIdOf(ctx)));
}

// ------------------------------------------------------------------ list (8.2)
export async function listMeetings(ctx: Ctx, q: I<typeof s.meetingList>): Promise<Page<MeetingListItem>> {
  const tz = tzOf(ctx);
  const where: Record<string | symbol, unknown> = { societyId: societyIdOf(ctx) };
  if (q.status) where.status = q.status;
  if (q.meetingType) where.meetingType = q.meetingType;
  if (q.financialYear) where.financialYear = q.financialYear;
  const range: Record<symbol, Date> = {};
  if (q.from) range[Op.gte] = startOfLocalDay(q.from, tz);
  if (q.to) range[Op.lt] = startOfLocalDay(addDaysYmd(q.to, 1), tz);
  if (q.from || q.to) where.scheduledStartAt = range;
  if (q.q) where[Op.or] = [{ title: { [Op.like]: `%${q.q}%` } }, { meetingNo: { [Op.like]: `%${q.q}%` } }];
  const sortBy = q.sortBy ?? 'scheduledStartAt';
  const dir = (q.sortOrder ?? (sortBy === 'scheduledStartAt' ? 'desc' : 'asc')).toUpperCase();
  const { rows, count } = await Meeting.findAndCountAll({
    where: where as WhereOptions,
    order: [
      [sortBy, dir],
      ['id', 'DESC'],
    ],
    offset: (q.page - 1) * q.limit,
    limit: q.limit,
  });
  return pageOf(await meetingListItems(rows), count, q.page, q.limit);
}

export const meetingDetail = (ctx: Ctx, id: number): Promise<MeetingDetail> => detail(ctx, id);

// ------------------------------------------------------------------ create (8.2, BR-22-1, BR-22-24)
export async function createMeeting(ctx: Ctx, body: I<typeof s.meetingCreate>): Promise<MeetingDetail> {
  const societyId = societyIdOf(ctx);
  const st = await governanceSettings(societyId);
  if (body.scheduledStartAt <= now()) throw fieldError('scheduledStartAt', 'The start must be in the future');
  const scope = scopeOf(body.meetingType, st);
  const invitees = body.inviteeUserIds ?? [];
  const members = await activeMembers(societyId, invitees);
  const outsiders = invitees.filter(u => !members.has(u));
  if (outsiders.length)
    throw fieldError('inviteeUserIds', `Not active members of the society: ${outsiders.join(', ')}`);
  const userId = userIdOf(ctx);
  const id = await govTx(async t => {
    const m = await Meeting.create(
      {
        societyId,
        meetingType: body.meetingType,
        title: body.title,
        description: body.description ?? null,
        mode: body.mode,
        venue: body.venue ?? null,
        onlineLink: body.onlineLink ?? null,
        scheduledStartAt: body.scheduledStartAt,
        scheduledEndAt: body.scheduledEndAt ?? null,
        inviteeScope: scope.inviteeScope,
        countBasis: scope.countBasis,
        agendaTemplate: body.agendaTemplate,
        financialYear: fyOf(ctx, body.scheduledStartAt),
        createdBy: userId,
        updatedBy: userId,
      } as never,
      { transaction: t },
    );
    if (invitees.length) await insertCustom(ctx, m, invitees, undefined, t);
    if (body.agendaTemplate === 'AGM_STANDARD') await insertStandardAgenda(ctx, m, t);
    await auditGov(ctx, t, {
      action: AUDIT.meetingCreated,
      entityType: ENTITY.meeting,
      entityId: n(m.id),
      entityLabel: m.title,
      after: snapshot(m),
    });
    return n(m.id);
  });
  return detail(ctx, id);
}

/**
 * Custom invitees (8.3 `POST /meetings/:id/attendees`, `inviteeUserIds` of a create). A sub-committee (`CUSTOM` scope) invitee is a
 * voting member (`COMMITTEE`, BR-22-1); on the other types a custom invitee is a guest without a vote (`INVITEE`, or `AUDITOR`).
 */
async function insertCustom(
  ctx: Ctx,
  m: Meeting,
  userIds: number[],
  capacity: AttendeeCapacity | undefined,
  t: Transaction,
): Promise<MeetingAttendee[]> {
  const cap: AttendeeCapacity = capacity ?? (m.inviteeScope === 'CUSTOM' ? 'COMMITTEE' : 'INVITEE');
  const hasVote = m.inviteeScope === 'CUSTOM' && cap === 'COMMITTEE';
  const names = await personNames(m.societyId, userIds, t);
  const by = userIdOf(ctx);
  const rows: MeetingAttendee[] = [];
  for (const userId of userIds)
    rows.push(
      await MeetingAttendee.create(
        {
          societyId: m.societyId,
          meetingId: m.id,
          userId,
          personName: names.get(userId) ?? 'Member',
          capacity: cap,
          hasVote,
          createdBy: by,
          updatedBy: by,
        } as never,
        { transaction: t },
      ),
    );
  return rows;
}

// ------------------------------------------------------------------ edit and reschedule (8.2, BR-22-8)
const VENUE_MODES: readonly MeetingMode[] = ['IN_PERSON', 'HYBRID'];
const LINK_MODES: readonly MeetingMode[] = ['ONLINE', 'HYBRID'];
function assertVenueAndLink(mode: MeetingMode, venue: string | null, link: string | null): void {
  if (VENUE_MODES.includes(mode) && !venue)
    throw unprocessable(ERR.meetingVenueRequired, 'An in-person or hybrid meeting needs a venue', 'venue');
  if (LINK_MODES.includes(mode) && !(link && link.startsWith('https://')))
    throw unprocessable(
      ERR.meetingLinkRequired,
      'An online or hybrid meeting needs an https:// link',
      'onlineLink',
    );
}
/** BR-22-2 / BR-22-3 against today (and a start in the future); throws the 422 with `errors[0].earliestDate`. */
function assertNotice(
  ctx: Ctx,
  m: Meeting,
  startAt: Date,
  requiredDays: number,
  shortNoticeCommittee: boolean,
  reason: string | null | undefined,
): { shortNotice: boolean } {
  const check = checkNoticePeriod({
    type: m.meetingType,
    publishYmd: todayOf(ctx),
    meetingYmd: localDateOf(startAt, tzOf(ctx)),
    requiredDays,
    shortNoticeCommittee,
    shortNoticeReason: reason,
  });
  if (check.ok && startAt > now()) return { shortNotice: check.shortNotice };
  const earliestDate = check.ok ? addDaysYmd(todayOf(ctx), 1) : check.earliestDate;
  const code = check.ok ? ERR.noticePeriodTooShort : check.code;
  const message =
    code === ERR.shortNoticeNotAllowed
      ? 'Short notice is not allowed for this meeting'
      : `Too little notice: the earliest valid date is ${earliestDate}`;
  throw unprocessable(code, message, 'scheduledStartAt', { earliestDate });
}

export async function patchMeeting(
  ctx: Ctx,
  id: number,
  body: I<typeof s.meetingPatch>,
): Promise<MeetingDetail> {
  const st = await governanceSettings(societyIdOf(ctx));
  await govTx(async t => {
    const m = await meetingOf(ctx, id, { t, lock: true, version: body.version });
    if (m.status !== 'DRAFT' && m.status !== 'PUBLISHED')
      throw invalidState('Only a draft or published meeting can be edited');
    const fields = [
      'title',
      'description',
      'mode',
      'venue',
      'onlineLink',
      'scheduledStartAt',
      'scheduledEndAt',
    ] as const;
    const patch: Record<string, unknown> = {};
    for (const f of fields) {
      const v = body[f];
      if (v === undefined) continue;
      const cur = m.get(f) as unknown;
      const same =
        v instanceof Date || cur instanceof Date
          ? iso(v as Date | null) === iso(cur as Date | null)
          : (v ?? null) === (cur ?? null);
      if (!same) patch[f] = v ?? null;
    }
    if (!Object.keys(patch).length) return;
    const start = (patch.scheduledStartAt as Date | undefined) ?? new Date(m.scheduledStartAt);
    const end = 'scheduledEndAt' in patch ? (patch.scheduledEndAt as Date | null) : m.scheduledEndAt;
    if (end && new Date(end) <= start) throw fieldError('scheduledEndAt', 'The end must be after the start');
    const rescheduled = 'scheduledStartAt' in patch;
    if (rescheduled && start <= now())
      throw fieldError('scheduledStartAt', 'The start must be in the future');
    const published = m.status === 'PUBLISHED';
    if (published) {
      assertVenueAndLink(
        (patch.mode as MeetingMode | undefined) ?? m.mode,
        'venue' in patch ? (patch.venue as string | null) : (m.venue ?? null),
        'onlineLink' in patch ? (patch.onlineLink as string | null) : (m.onlineLink ?? null),
      );
      if (rescheduled)
        assertNotice(
          ctx,
          m,
          start,
          m.noticeDaysRequired ?? noticeDaysFor(m.meetingType, !!m.parentMeetingId, st),
          st.shortNoticeCommittee,
          m.shortNoticeReason,
        );
    }
    const before = snapshot(m);
    const revision = n(m.agendaRevision) + (published ? 1 : 0);
    await m.update(
      {
        ...patch,
        ...(rescheduled ? { financialYear: fyOf(ctx, start) } : {}),
        agendaRevision: revision,
        version: n(m.version) + 1,
        updatedBy: userIdOf(ctx),
      } as never,
      { transaction: t },
    );
    await auditGov(ctx, t, {
      action: AUDIT.meetingUpdated,
      entityType: ENTITY.meeting,
      entityId: n(m.id),
      entityLabel: m.meetingNo ?? m.title,
      before,
      after: snapshot(m),
    });
    if (!published) return;
    const rows = await attendeesOf(n(m.id), t);
    if (rescheduled) {
      await auditGov(ctx, t, {
        action: AUDIT.meetingRescheduled,
        entityType: ENTITY.meeting,
        entityId: n(m.id),
        entityLabel: m.meetingNo,
        before: { scheduledStartAt: iso(before?.scheduledStartAt as Date) },
        after: { scheduledStartAt: start.toISOString() },
      });
      notifyInvitees(
        t,
        ctx,
        NOTIFY.meetingRescheduled,
        m,
        rows,
        null,
        `meeting-rescheduled:${n(m.id)}:${revision}`,
      );
    } else {
      await auditGov(ctx, t, {
        action: AUDIT.meetingCorrigendum,
        entityType: ENTITY.meeting,
        entityId: n(m.id),
        entityLabel: m.meetingNo,
        after: { agendaRevision: revision, fields: Object.keys(patch) },
      });
      notifyInvitees(
        t,
        ctx,
        NOTIFY.meetingCorrigendum,
        m,
        rows,
        null,
        `meeting-corrigendum:${n(m.id)}:${revision}`,
      );
    }
    enqueueNoticeRender(t, m, revision);
  });
  return detail(ctx, id);
}

// ------------------------------------------------------------------ delete a draft (6.1)
export async function deleteMeeting(ctx: Ctx, id: number, version: number): Promise<void> {
  await govTx(async t => {
    const m = await meetingOf(ctx, id, { t, lock: true, version });
    if (m.status !== 'DRAFT')
      throw invalidState('Only a draft meeting can be deleted; cancel a published one');
    const before = snapshot(m);
    await m.update({ version: n(m.version) + 1, updatedBy: userIdOf(ctx) } as never, { transaction: t });
    await m.destroy({ transaction: t });
    await auditGov(ctx, t, {
      action: AUDIT.meetingDeleted,
      entityType: ENTITY.meeting,
      entityId: n(m.id),
      entityLabel: m.title,
      before,
    });
  });
}

// ------------------------------------------------------------------ publish (BR-22-4, BR-22-5, BR-22-6)
const esc = (v: string) =>
  v.replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);
function noticeHtml(ctx: Ctx, m: Meeting, meetingNo: string, agenda: AgendaItem[]): string {
  const when = localText(new Date(m.scheduledStartAt), tzOf(ctx));
  const where = [m.venue, m.onlineLink ? `online: ${m.onlineLink}` : null].filter(Boolean).join('; ');
  const kind = m.meetingType === 'AGM' ? 'annual general meeting' : 'special general meeting';
  return [
    `<p>Notice is given that the ${kind} of the members (${esc(meetingNo)}) will be held on ${esc(when)} at ${esc(where)}.</p>`,
    '<p>Agenda:</p>',
    `<ol>${agenda.map(a => `<li>${esc(a.title)}</li>`).join('')}</ol>`,
  ].join('');
}

export async function publishMeeting(
  ctx: Ctx,
  id: number,
  body: I<typeof s.meetingPublish>,
): Promise<MeetingDetail> {
  const societyId = societyIdOf(ctx);
  const st = await governanceSettings(societyId);
  await govTx(async t => {
    const m = await meetingOf(ctx, id, { t, lock: true, version: body.version });
    // BR-22-4, in this order: DRAFT, future start, agenda, venue, link, invitees, notice period
    if (m.status !== 'DRAFT') throw invalidState('Only a draft meeting can be published');
    const start = new Date(m.scheduledStartAt);
    const requiredDays = noticeDaysFor(m.meetingType, !!m.parentMeetingId, st);
    if (start <= now())
      assertNotice(ctx, m, start, requiredDays, st.shortNoticeCommittee, body.shortNoticeReason);
    const agenda = await AgendaItem.findAll({
      where: { meetingId: m.id, kind: 'AGENDA' },
      order: [['seq', 'ASC']],
      transaction: t,
    });
    if (!agenda.length)
      throw unprocessable(ERR.meetingAgendaEmpty, 'Add at least one agenda item before publishing');
    assertVenueAndLink(m.mode, m.venue ?? null, m.onlineLink ?? null);
    const wanted = await scopeInvitees(ctx, m.inviteeScope, st, t);
    const existing = await MeetingAttendee.count({ where: { meetingId: m.id }, transaction: t });
    if (!wanted.length && !existing)
      throw unprocessable(ERR.meetingNoInvitees, 'The meeting has no invitees');
    const { shortNotice } = assertNotice(
      ctx,
      m,
      start,
      requiredDays,
      st.shortNoticeCommittee,
      body.shortNoticeReason,
    );
    const meetingNo = await nextNumber(societyId, SERIES.meeting as never, {
      date: localDateOf(start, tzOf(ctx)),
      prefix: 'MTG',
      transaction: t,
    });
    await rebuildInvitees(ctx, m, wanted, t);
    await m.update(
      {
        meetingNo,
        status: 'PUBLISHED',
        noticePublishedAt: now(),
        noticeDaysRequired: requiredDays,
        quorumRule: { ...st.quorumRules[m.meetingType] },
        shortNoticeReason: shortNotice ? body.shortNoticeReason! : null,
        version: n(m.version) + 1,
        updatedBy: userIdOf(ctx),
      } as never,
      { transaction: t },
    );
    await auditGov(ctx, t, {
      action: AUDIT.meetingPublished,
      entityType: ENTITY.meeting,
      entityId: n(m.id),
      entityLabel: meetingNo,
      before: { status: 'DRAFT' },
      after: { status: 'PUBLISHED', meetingNo, noticeDaysRequired: requiredDays, shortNotice },
      reason: shortNotice ? body.shortNoticeReason : null,
    });
    const rows = await attendeesOf(n(m.id), t);
    if (GENERAL_MEETING_TYPES.includes(m.meetingType)) {
      const html = noticeHtml(ctx, m, meetingNo, agenda);
      t.afterCommit(async () => {
        try {
          const { noticeId } = await notices.createSystemNotice(ctx, {
            sourceModule: NOTICE.sourceModule,
            sourceRefType: NOTICE.meetingRef,
            sourceRefId: n(m.id),
            title: `${m.meetingType} notice: ${m.title}`.slice(0, 150),
            body: html,
            category: NOTICE.category as never,
            audience: { type: 'ALL', relation: st.tenantsMayVote ? 'ANY' : 'OWNERS' },
            actions: [{ type: 'LINK', url: `/resident/meetings/${n(m.id)}`, label: 'Agenda and RSVP' }],
            requiresAck: false,
            expiresAt: start,
            channels: ['EMAIL', 'WHATSAPP'],
          });
          await Meeting.update({ noticeId } as never, { where: { id: m.id } });
        } catch (err) {
          logger.error({ err, meetingId: n(m.id) }, 'governance: AGM / SGM system notice failed');
        }
      });
    } else
      notifyInvitees(t, ctx, NOTIFY.meetingNotice, m, rows, m.shortNoticeReason, `meeting-notice:${n(m.id)}`);
    enqueueNoticeRender(t, m, n(m.agendaRevision));
  });
  return detail(ctx, id);
}

// ------------------------------------------------------------------ cancel (BR-22-9)
export async function cancelMeeting(
  ctx: Ctx,
  id: number,
  body: I<typeof s.meetingCancel>,
): Promise<MeetingDetail> {
  await govTx(async t => {
    const m = await meetingOf(ctx, id, { t, lock: true, version: body.version });
    if (m.status === 'DRAFT') throw invalidState('A draft meeting is deleted, not cancelled');
    if (m.status !== 'PUBLISHED')
      throw invalidState('Only a published meeting can be cancelled; adjourn or close a running one');
    await m.update(
      {
        status: 'CANCELLED',
        cancelReason: body.reason,
        cancelledAt: now(),
        version: n(m.version) + 1,
        updatedBy: userIdOf(ctx),
      } as never,
      { transaction: t },
    );
    await auditGov(ctx, t, {
      action: AUDIT.meetingCancelled,
      entityType: ENTITY.meeting,
      entityId: n(m.id),
      entityLabel: m.meetingNo ?? m.title,
      before: { status: 'PUBLISHED' },
      after: { status: 'CANCELLED' },
      reason: body.reason,
    });
    const rows = await attendeesOf(n(m.id), t);
    notifyInvitees(t, ctx, NOTIFY.meetingCancelled, m, rows, body.reason, `meeting-cancelled:${n(m.id)}`);
    emitAfterCommit(t, ROOM.meeting(n(m.id)), RT.meetingChanged, { meetingId: n(m.id), status: 'CANCELLED' });
    if (GENERAL_MEETING_TYPES.includes(m.meetingType))
      t.afterCommit(async () => {
        try {
          await notices.recallBySource(ctx, NOTICE.meetingRef, n(m.id), body.reason);
        } catch (err) {
          logger.error({ err, meetingId: n(m.id) }, 'governance: notice recall failed');
        }
      });
  });
  return detail(ctx, id);
}

// ------------------------------------------------------------------ invitees (8.3)
export async function listAttendees(ctx: Ctx, id: number): Promise<AttendeeView[]> {
  const m = await meetingOf(ctx, id);
  return attendeeViews(await attendeesOf(n(m.id)));
}

const OPEN_FOR_INVITEES = ['DRAFT', 'PUBLISHED', 'IN_PROGRESS'];
export async function addAttendees(
  ctx: Ctx,
  id: number,
  body: I<typeof s.attendeesAdd>,
): Promise<{ added: AttendeeView[]; skipped: { userId: number; reason: string }[] }> {
  const out = await govTx(async t => {
    const m = await meetingOf(ctx, id, { t, lock: true });
    if (!OPEN_FOR_INVITEES.includes(m.status))
      throw invalidState('Invitees cannot be changed after the meeting');
    const members = await activeMembers(m.societyId, body.userIds, t);
    const already = new Set(
      (
        await MeetingAttendee.findAll({ where: { meetingId: m.id, userId: body.userIds }, transaction: t })
      ).map(a => n(a.userId)),
    );
    const skipped: { userId: number; reason: string }[] = [];
    const add: number[] = [];
    for (const u of body.userIds) {
      if (already.has(u)) skipped.push({ userId: u, reason: 'ALREADY_INVITED' });
      else if (!members.has(u)) skipped.push({ userId: u, reason: 'NOT_A_MEMBER' });
      else add.push(u);
    }
    const created = add.length ? await insertCustom(ctx, m, add, body.capacity, t) : [];
    if (created.length) {
      await m.update({ version: n(m.version) + 1, updatedBy: userIdOf(ctx) } as never, { transaction: t });
      await auditGov(ctx, t, {
        action: AUDIT.meetingUpdated,
        entityType: ENTITY.meeting,
        entityId: n(m.id),
        entityLabel: m.meetingNo ?? m.title,
        after: {
          inviteesAdded: created.map(c => ({
            attendeeId: n(c.id),
            userId: n(c.userId),
            capacity: c.capacity,
          })),
        },
      });
      if (m.status !== 'DRAFT')
        notifyInvitees(
          t,
          ctx,
          NOTIFY.meetingNotice,
          m,
          created,
          m.shortNoticeReason,
          `meeting-notice:${n(m.id)}:${n(created[0]!.id)}`,
        );
    }
    return { created, skipped };
  });
  return { added: await attendeeViews(out.created), skipped: out.skipped };
}

/** Removes a hand-added invitee (`INVITEE` / `AUDITOR`, or any row of a sub-committee meeting) before the meeting starts. */
export async function removeAttendee(ctx: Ctx, id: number, attendeeId: number): Promise<void> {
  await govTx(async t => {
    const m = await meetingOf(ctx, id, { t, lock: true });
    const a = await MeetingAttendee.findOne({
      where: { id: attendeeId, meetingId: m.id, societyId: m.societyId },
      transaction: t,
      lock: t.LOCK.UPDATE,
    });
    if (!a) throw attendeeNotFound();
    if (m.status !== 'DRAFT' && m.status !== 'PUBLISHED')
      throw invalidState('Invitees cannot be removed once the meeting started');
    const custom = m.inviteeScope === 'CUSTOM' || a.capacity === 'INVITEE' || a.capacity === 'AUDITOR';
    if (!custom)
      throw invalidState('Only a custom invitee can be removed; the meeting type decides the other invitees');
    const holder = await MeetingAttendee.count({ where: { proxyHolderAttendeeId: a.id }, transaction: t });
    if (holder || a.proxyStatus !== 'NONE') throw invalidState('This invitee is part of a proxy appointment');
    const before = snapshot(a);
    await a.destroy({ transaction: t });
    await m.update({ version: n(m.version) + 1, updatedBy: userIdOf(ctx) } as never, { transaction: t });
    await auditGov(ctx, t, {
      action: AUDIT.meetingUpdated,
      entityType: ENTITY.meeting,
      entityId: n(m.id),
      entityLabel: m.meetingNo ?? m.title,
      after: { inviteeRemoved: before },
    });
  });
}

// ------------------------------------------------------------------ resident (8.1 `/me/meetings`)
export async function myMeetings(ctx: Ctx, q: I<typeof s.myMeetingList>): Promise<Page<MyMeetingListItem>> {
  const userId = userIdOf(ctx) ?? 0;
  const statuses = q.status ?? ['PUBLISHED', 'IN_PROGRESS', 'CLOSED', 'ADJOURNED', 'CANCELLED'];
  const where = {
    societyId: societyIdOf(ctx),
    status: statuses,
    id: {
      [Op.in]: Meeting.sequelize!.literal(
        `(SELECT meetingId FROM meeting_attendees WHERE userId = ${Number(userId)})`,
      ),
    },
  };
  const dir = (q.sortOrder ?? 'desc').toUpperCase();
  const { rows, count } = await Meeting.findAndCountAll({
    where: where as WhereOptions,
    order: [
      ['scheduledStartAt', dir],
      ['id', 'DESC'],
    ],
    offset: (q.page - 1) * q.limit,
    limit: q.limit,
  });
  const items = await meetingListItems(rows);
  const mine = rows.length
    ? await MeetingAttendee.findAll({
        where: { meetingId: rows.map(r => r.id), userId },
        attributes: ['meetingId', 'rsvp', 'attendance'],
      })
    : [];
  const by = new Map(mine.map(a => [n(a.meetingId), a]));
  return pageOf(
    items.map(i => ({
      ...i,
      myRsvp: by.get(i.id)?.rsvp ?? 'PENDING',
      myAttendance: by.get(i.id)?.attendance ?? 'NOT_MARKED',
    })),
    count,
    q.page,
    q.limit,
  );
}

export async function myMeeting(ctx: Ctx, id: number): Promise<MyMeetingView> {
  const { m, me } = await myRowOf(ctx, id);
  const st = await governanceSettings(m.societyId);
  const { eligibleCount: _e, createdBy: _c, rsvpCounts: _r, ...meeting } = await meetingDetailOf(ctx, m, st);
  const proxyAllowed = st.proxyMeetings && !!me.hasVote;
  const agenda = await agendaViews(
    await AgendaItem.findAll({ where: { meetingId: m.id, kind: 'AGENDA' }, order: [['seq', 'ASC']] }),
  );
  const [meView] = await attendeeViews([me]);
  // BR-22-38: approved minutes are visible to members when the setting is on, or to the attendees of a committee meeting
  const committeeMeeting = m.meetingType === 'COMMITTEE' || m.meetingType === 'SUB_COMMITTEE';
  const minutesVisible = m.minutesStatus === 'APPROVED' && (st.minutesVisibleToMembers || committeeMeeting);
  const noticeFile = m.noticeDocumentId ? await noticeFileOf(n(m.id)) : null;
  const noticeUrl = noticeFile ? await governancePorts().files.downloadUrl(noticeFile, 15) : null;
  const resolutions = minutesVisible
    ? await selectRows<{
        id: number | string;
        resolutionNo: string;
        resolutionKind: string;
        text: string;
        status: string;
        decidedAt: Date;
        votesFor: number | string;
        votesAgainst: number | string;
        votesAbstain: number | string;
        castingVote: 'FOR' | 'AGAINST' | null;
      }>(
        'SELECT id, resolutionNo, resolutionKind, text, status, decidedAt, votesFor, votesAgainst, votesAbstain, castingVote FROM resolutions WHERE meetingId = :id ORDER BY resolutionNo',
        { id: n(m.id) },
      )
    : [];
  return {
    meeting: {
      ...meeting,
      proxyAllowed,
      proxyDeadlineAt: proxyAllowed
        ? new Date(new Date(m.scheduledStartAt).getTime() - st.proxyDeadlineHours * 3_600_000).toISOString()
        : null,
    },
    agenda,
    me: meView!,
    notice: {
      documentId: m.noticeDocumentId ? n(m.noticeDocumentId) : null,
      downloadUrl: noticeUrl?.url ?? null,
    },
    minutes:
      m.minutesStatus === 'NOT_STARTED'
        ? null
        : {
            status: m.minutesStatus,
            text: minutesVisible ? (m.minutesText ?? null) : null,
            documentId: minutesVisible && m.minutesDocumentId ? n(m.minutesDocumentId) : null,
            downloadUrl: null, // 22.2 fills the minutes PDF URL (render-minutes)
          },
    resolutions: resolutions.map(r => ({
      id: Number(r.id),
      resolutionNo: r.resolutionNo,
      resolutionKind: r.resolutionKind as never,
      text: r.text,
      status: r.status as never,
      decidedAt: iso(r.decidedAt)!,
      votesFor: Number(r.votesFor),
      votesAgainst: Number(r.votesAgainst),
      votesAbstain: Number(r.votesAbstain),
      castingVote: r.castingVote ?? null,
    })),
  };
}

/** 8.3 RSVP: the caller's own row, only while the meeting is PUBLISHED and has not started. */
export async function setRsvp(
  ctx: Ctx,
  id: number,
  body: I<typeof s.rsvp>,
): Promise<{ rsvp: string; rsvpAt: string }> {
  return govTx(async t => {
    const { m, me } = await myRowOf(ctx, id, t, true);
    if (m.status !== 'PUBLISHED' || new Date(m.scheduledStartAt) <= now())
      throw invalidState('RSVP is open only until the meeting starts');
    const at = now();
    const before = me.rsvp;
    await me.update(
      { rsvp: body.rsvp, rsvpAt: at, version: n(me.version) + 1, updatedBy: userIdOf(ctx) } as never,
      {
        transaction: t,
      },
    );
    await auditGov(ctx, t, {
      action: AUDIT.rsvpSet,
      entityType: ENTITY.attendee,
      entityId: n(me.id),
      entityLabel: m.meetingNo,
      before: { rsvp: before },
      after: { rsvp: body.rsvp },
    });
    return { rsvp: body.rsvp, rsvpAt: at.toISOString() };
  });
}
