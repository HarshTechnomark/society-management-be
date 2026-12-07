import { QueryTypes, type Transaction } from 'sequelize';
import type { z } from 'zod';
import { AgendaItem, Meeting, MeetingAttendee, sequelize } from '../../models';
import { addHours, addMinutes, now } from '../../lib/clock';
import type { Ctx } from '../../types/context';
import { appUrl } from '../auth/auth.apps';
import { UnprocessableError, ValidationError } from '../../utils/errors';
import { financialYearOf } from '../../utils/numberSequences';
import { AUDIT, ENTITY, ERR, NOTIFY, ROOM, RT } from './governance.constants';
import { governancePorts } from './governance.ports';
import { qrTokenFor, qrTokenValid, qrValidUntil, qrWindowOf, quorumRequired } from './governance.rules';
import {
  attendeeNotFound,
  auditGov,
  conflict,
  emitAfterCommit,
  findRow,
  governanceSettings,
  govTx,
  invalidState,
  lockRow,
  meetingNotFound,
  notifyAfterCommit,
  snapshot,
  societyIdOf,
  tzOf,
  unprocessable,
  userIdOf,
} from './governance.shared';
import { assertTransition } from './governance.state';
import { addDaysYmd } from './governance.time';
import { localText } from './governance.polls.core';
import type * as s from './governance.conduct.validation';
import {
  attendeeView,
  attendeeViews,
  localYmd,
  meetingDetailOf,
  quorumViewOf,
} from './governance.conduct.view';
import type { AttendeeView, GovernanceSettings, MeetingDetail, QuorumView } from './governance.types';

/** Part 22.2: running a meeting, attendance, quorum, QR / online check-in, meeting proxies (BR-22-13..21). README section 3.2. */
type I<T extends z.ZodTypeAny> = z.infer<T>;

/**
 * Resident app origin for the venue QR url (README Q-FE2): `RESIDENT_APP_URL` when set, else the resident (`my.`) origin of
 * `APP_ORIGINS` (or the single sign-in address), the same rule as the links of other modules (`auth.apps.appUrl`).
 */
export const residentAppUrl = (): string =>
  (process.env.RESIDENT_APP_URL || appUrl('RESIDENT', '')).replace(/\/+$/, '');
const OPEN_PROXY = ['PENDING_VERIFICATION', 'VERIFIED'] as const;
const isOpenProxy = (st: string) => (OPEN_PROXY as readonly string[]).includes(st);
const n = (v: unknown) => Number(v);
const bump = (row: { version: number }) => n(row.version) + 1;

// ------------------------------------------------------------------ attendance engine (BR-22-16, BR-22-17, BR-22-21, BR-22-22)
export interface AttendanceTally {
  rows: MeetingAttendee[];
  /** BR-22-16 counting rows (MEMBER: every present voting row; UNIT: one per flat). */
  presentCount: number;
  /** BR-22-17 base: distinct flats (UNIT) or voting rows (MEMBER). */
  base: number;
  /** BR-22-22: distinct flats (UNIT) or rows (MEMBER) PRESENT with a vote, PROXY rows included. */
  votingPresent: number;
  /** Ids of rows whose attendance changed through a proxy. */
  proxyChanged: Set<number>;
}
const keyOf = (r: MeetingAttendee) => (r.unitId ? `U${n(r.unitId)}` : `P${n(r.id)}`);
const distinctOf = (basis: string, list: MeetingAttendee[]) =>
  basis === 'UNIT' ? new Set(list.map(keyOf)).size : list.length;
const countsFor = (gs: GovernanceSettings) => (r: MeetingAttendee) =>
  r.attendance === 'PRESENT' && !!r.hasVote && (r.attendanceMode !== 'PROXY' || gs.proxyCountsForQuorum);

/**
 * Re-reads every attendee row of the meeting `FOR UPDATE` (the meeting row must already be locked), applies the proxy rule (a VERIFIED
 * proxy whose holder is present in person makes the principal PRESENT / PROXY; it reverts when the holder is no longer present) and
 * recomputes `countsForQuorum`. The stored flag is one row per flat (the lowest id) because `uq_ma_quorum_unit` allows one counting row per
 * unit; with MEMBER basis the present count still counts every present voting row (README part 22.2 note).
 */
export async function settleAttendance(
  m: Meeting,
  gs: GovernanceSettings,
  t: Transaction,
): Promise<AttendanceTally> {
  const rows = await MeetingAttendee.findAll({
    where: { meetingId: m.id },
    order: [['id', 'ASC']],
    transaction: t,
    lock: t.LOCK.UPDATE,
  });
  const byId = new Map(rows.map(r => [n(r.id), r]));
  const proxyChanged = new Set<number>();
  if (m.status === 'IN_PROGRESS')
    for (const r of rows) {
      const holder = r.proxyHolderAttendeeId ? byId.get(n(r.proxyHolderAttendeeId)) : undefined;
      const holderPresent = !!holder && holder.attendance === 'PRESENT' && holder.attendanceMode !== 'PROXY';
      if (r.proxyStatus === 'VERIFIED' && holderPresent && r.attendance !== 'PRESENT') {
        await r.update(
          { attendance: 'PRESENT', attendanceMode: 'PROXY', attendanceSource: 'PROXY', checkedInAt: now() },
          { transaction: t },
        );
        proxyChanged.add(n(r.id));
      } else if (r.attendanceMode === 'PROXY' && (r.proxyStatus !== 'VERIFIED' || !holderPresent)) {
        await r.update(
          {
            attendance: 'NOT_MARKED',
            attendanceMode: null,
            attendanceSource: null,
            checkedInAt: null,
            countsForQuorum: false,
          },
          { transaction: t },
        );
        proxyChanged.add(n(r.id));
      }
    }
  const counts = countsFor(gs);
  const flagged = new Set<number>();
  const seenUnit = new Set<number>();
  for (const r of rows) {
    if (!counts(r)) continue;
    if (r.unitId) {
      if (seenUnit.has(n(r.unitId))) continue;
      seenUnit.add(n(r.unitId));
    }
    flagged.add(n(r.id));
  }
  // flags off first so `uq_ma_quorum_unit` never clashes
  for (const r of rows)
    if (r.countsForQuorum && !flagged.has(n(r.id)))
      await r.update({ countsForQuorum: false }, { transaction: t });
  for (const r of rows)
    if (!r.countsForQuorum && flagged.has(n(r.id)))
      await r.update({ countsForQuorum: true }, { transaction: t });
  const voters = rows.filter(r => r.hasVote);
  return {
    rows,
    presentCount: distinctOf(m.countBasis, rows.filter(counts)),
    base: distinctOf(m.countBasis, voters),
    votingPresent: distinctOf(
      m.countBasis,
      voters.filter(r => r.attendance === 'PRESENT'),
    ),
    proxyChanged,
  };
}

/** After a change: `quorumReachedAt` (first time, informational, BR-22-18) and the realtime event. */
async function afterAttendance(m: Meeting, tally: AttendanceTally, t: Transaction): Promise<QuorumView> {
  const required = m.quorumRequired === null || m.quorumRequired === undefined ? null : n(m.quorumRequired);
  if (m.status === 'IN_PROGRESS' && required !== null && tally.presentCount >= required && !m.quorumReachedAt)
    await m.update({ quorumReachedAt: now() }, { transaction: t });
  const q = quorumViewOf(m, tally.presentCount, tally.base);
  emitAfterCommit(t, ROOM.meeting(n(m.id)), RT.quorumChanged, {
    meetingId: n(m.id),
    presentCount: q.presentCount,
    quorumRequired: q.quorumRequired,
    reached: q.reached,
  });
  return q;
}

const meetingChanged = (t: Transaction, m: Meeting) =>
  emitAfterCommit(t, ROOM.meeting(n(m.id)), RT.meetingChanged, { meetingId: n(m.id), status: m.status });

/** Void every open proxy of the meeting (meeting closed or adjourned, BR-22-21). */
async function voidAllProxies(ctx: Ctx, m: Meeting, t: Transaction): Promise<void> {
  const rows = await MeetingAttendee.findAll({
    where: { meetingId: m.id, proxyStatus: [...OPEN_PROXY] },
    transaction: t,
    lock: t.LOCK.UPDATE,
  });
  for (const r of rows) {
    await r.update({ proxyStatus: 'VOID', version: bump(r), updatedBy: userIdOf(ctx) }, { transaction: t });
    await auditGov(ctx, t, {
      action: AUDIT.proxyVoided,
      entityType: ENTITY.attendee,
      entityId: n(r.id),
      after: { meetingId: n(m.id), proxyStatus: 'VOID' },
      reason: `Meeting ${m.status.toLowerCase()}`,
    });
  }
}

// ------------------------------------------------------------------ start, adjourn, close (BR-22-10, BR-22-17, BR-22-19, BR-22-20)
export async function startMeeting(ctx: Ctx, id: number, version: number): Promise<MeetingDetail> {
  const societyId = societyIdOf(ctx);
  const gs = await governanceSettings(societyId);
  return govTx(async t => {
    const m = await lockRow(Meeting, societyId, id, t, meetingNotFound, { version });
    assertTransition('meeting', m.status, 'IN_PROGRESS');
    if (now().getTime() < addMinutes(new Date(m.scheduledStartAt), -30).getTime())
      throw unprocessable(
        ERR.meetingTooEarly,
        'The meeting can be started from 30 minutes before its start time',
      );
    const before = snapshot(m);
    const voters = await MeetingAttendee.findAll({ where: { meetingId: id, hasVote: true }, transaction: t });
    const base = distinctOf(m.countBasis, voters);
    const rule = (m.quorumRule as never) ?? gs.quorumRules[m.meetingType];
    const required =
      base === 0
        ? 0
        : quorumRequired(base, rule, { adjournedNone: !!m.parentMeetingId && gs.adjournedQuorum === 'NONE' });
    await m.update(
      {
        status: 'IN_PROGRESS',
        startedAt: now(),
        eligibleCount: base,
        quorumRequired: required,
        quorumRule: rule as never,
        version: bump(m),
        updatedBy: userIdOf(ctx),
      },
      { transaction: t },
    );
    const tally = await settleAttendance(m, gs, t);
    await afterAttendance(m, tally, t);
    await auditGov(ctx, t, {
      action: AUDIT.meetingStarted,
      entityType: ENTITY.meeting,
      entityId: id,
      entityLabel: m.meetingNo,
      before,
      after: snapshot(m),
    });
    meetingChanged(t, m);
    return meetingDetailOf(ctx, m, t);
  });
}

export async function adjournMeeting(
  ctx: Ctx,
  id: number,
  body: I<typeof s.meetingAdjourn>,
): Promise<MeetingDetail> {
  const societyId = societyIdOf(ctx);
  const gs = await governanceSettings(societyId);
  return govTx(async t => {
    const m = await lockRow(Meeting, societyId, id, t, meetingNotFound, { version: body.version });
    assertTransition('meeting', m.status, 'ADJOURNED');
    const tally = await settleAttendance(m, gs, t);
    if (tally.presentCount >= n(m.quorumRequired ?? 0))
      throw invalidState('Quorum is present: close the meeting instead of adjourning it');
    const adjournFrom = addMinutes(new Date(m.scheduledStartAt), gs.quorumWaitMinutes);
    if (now().getTime() < adjournFrom.getTime())
      throw unprocessable(
        ERR.quorumWaitNotElapsed,
        // browser test bug 15: say when (the scheduled start plus the wait), not only the wait (0 minutes read oddly)
        `You can adjourn for want of quorum from ${localText(adjournFrom, tzOf(ctx))} (the scheduled start${
          gs.quorumWaitMinutes ? ` plus the ${gs.quorumWaitMinutes}-minute wait` : ''
        })`,
      );
    const newStart = new Date(body.newStartAt);
    if (newStart.getTime() <= now().getTime())
      throw new ValidationError([{ field: 'newStartAt', message: 'The new start must be in the future' }]);
    const before = snapshot(m);
    await m.update(
      {
        status: 'ADJOURNED',
        adjournedAt: now(),
        adjournReason: body.reason,
        version: bump(m),
        updatedBy: userIdOf(ctx),
      },
      { transaction: t },
    );
    await voidAllProxies(ctx, m, t);
    const span = m.scheduledEndAt
      ? new Date(m.scheduledEndAt).getTime() - new Date(m.scheduledStartAt).getTime()
      : null;
    const child = await Meeting.create(
      {
        societyId,
        meetingType: m.meetingType,
        title: m.title,
        description: m.description ?? null,
        mode: m.mode,
        venue: m.venue ?? null,
        onlineLink: m.onlineLink ?? null,
        scheduledStartAt: newStart,
        scheduledEndAt: span ? new Date(newStart.getTime() + span) : null,
        status: 'DRAFT',
        inviteeScope: m.inviteeScope,
        countBasis: m.countBasis,
        parentMeetingId: id,
        agendaTemplate: m.agendaTemplate,
        financialYear: financialYearOf(newStart),
        createdBy: userIdOf(ctx),
        updatedBy: userIdOf(ctx),
      },
      { transaction: t },
    );
    const items = await AgendaItem.findAll({
      where: { meetingId: id, kind: 'AGENDA' },
      order: [['seq', 'ASC']],
      transaction: t,
    });
    for (const it of items)
      await AgendaItem.create(
        {
          societyId,
          meetingId: child.id,
          kind: 'AGENDA',
          seq: it.seq,
          title: it.title,
          description: it.description ?? null,
          presenterUserId: it.presenterUserId ?? null,
          outcome: 'PENDING',
          requiresResolution: it.requiresResolution,
          resolutionKind: it.resolutionKind ?? null,
          draftResolutionText: it.draftResolutionText ?? null,
          durationMinutes: it.durationMinutes ?? null,
          createdBy: userIdOf(ctx),
          updatedBy: userIdOf(ctx),
        },
        { transaction: t },
      );
    if (m.inviteeScope === 'CUSTOM') {
      // CUSTOM invitees are kept at publish (BR-22-5); COMMITTEE and ALL_MEMBERS rows are rebuilt when the child is published
      const invitees = await MeetingAttendee.findAll({ where: { meetingId: id }, transaction: t });
      for (const a of invitees)
        await MeetingAttendee.create(
          {
            societyId,
            meetingId: child.id,
            userId: a.userId,
            unitId: a.unitId ?? null,
            personName: a.personName,
            capacity: a.capacity,
            hasVote: a.hasVote,
            createdBy: userIdOf(ctx),
            updatedBy: userIdOf(ctx),
          },
          { transaction: t },
        );
    }
    await auditGov(ctx, t, {
      action: AUDIT.meetingAdjourned,
      entityType: ENTITY.meeting,
      entityId: id,
      entityLabel: m.meetingNo,
      before,
      after: { ...snapshot(m), childMeetingId: n(child.id) },
      reason: body.reason,
    });
    await auditGov(ctx, t, {
      action: AUDIT.meetingCreated,
      entityType: ENTITY.meeting,
      entityId: n(child.id),
      after: { ...snapshot(child), agendaItems: items.length },
      reason: `Continuation of ${m.meetingNo ?? `meeting ${id}`}`,
    });
    meetingChanged(t, m);
    return meetingDetailOf(ctx, m, t);
  });
}

export async function closeMeeting(ctx: Ctx, id: number, version: number): Promise<MeetingDetail> {
  const societyId = societyIdOf(ctx);
  const gs = await governanceSettings(societyId);
  return govTx(async t => {
    const m = await lockRow(Meeting, societyId, id, t, meetingNotFound, { version });
    assertTransition('meeting', m.status, 'CLOSED');
    const pending = await sequelize.query<{ id: number; title: string }>(
      `SELECT ai.id, ai.title FROM agenda_items ai
        WHERE ai.meetingId = :id AND ai.kind = 'AGENDA' AND ai.deletedAt IS NULL AND ai.requiresResolution = 1
          AND ai.outcome NOT IN ('DEFERRED','NOT_TAKEN')
          AND NOT EXISTS (SELECT 1 FROM resolutions r WHERE r.agendaItemId = ai.id AND r.status <> 'WITHDRAWN')
        ORDER BY ai.seq`,
      { replacements: { id }, type: QueryTypes.SELECT, transaction: t },
    );
    if (pending.length)
      throw new UnprocessableError(
        ERR.agendaItemsPending,
        'Record a resolution for each item, or mark it deferred or not taken',
        pending.map(i => ({
          field: 'agendaItemIds',
          message: `${i.title}: no resolution recorded`,
          agendaItemId: n(i.id),
        })),
      );
    const before = snapshot(m);
    await m.update(
      {
        status: 'CLOSED',
        closedAt: now(),
        minutesDueBy: addDaysYmd(localYmd(ctx), gs.minutesApprovalDays),
        version: bump(m),
        updatedBy: userIdOf(ctx),
      },
      { transaction: t },
    );
    await voidAllProxies(ctx, m, t);
    await auditGov(ctx, t, {
      action: AUDIT.meetingClosed,
      entityType: ENTITY.meeting,
      entityId: id,
      entityLabel: m.meetingNo,
      before,
      after: snapshot(m),
    });
    meetingChanged(t, m);
    return meetingDetailOf(ctx, m, t);
  });
}

// ------------------------------------------------------------------ attendance (BR-22-13, 8.3)
export async function markAttendance(
  ctx: Ctx,
  id: number,
  body: I<typeof s.attendance>,
): Promise<{ attendees: AttendeeView[]; quorum: QuorumView }> {
  const societyId = societyIdOf(ctx);
  const gs = await governanceSettings(societyId);
  return govTx(async t => {
    const m = await lockRow(Meeting, societyId, id, t, meetingNotFound);
    if (m.minutesStatus === 'APPROVED')
      throw conflict(ERR.minutesLocked, 'The minutes are approved: attendance is locked');
    if (m.status !== 'IN_PROGRESS' && m.status !== 'CLOSED')
      throw invalidState(
        'Attendance can be marked while the meeting is in progress, and corrected after it closes',
      );
    const rows = await MeetingAttendee.findAll({
      where: { meetingId: id, id: body.marks.map(x => x.attendeeId) },
      transaction: t,
      lock: t.LOCK.UPDATE,
    });
    const byId = new Map(rows.map(r => [n(r.id), r]));
    const changed = new Set<number>();
    for (const [i, mark] of body.marks.entries()) {
      const r = byId.get(mark.attendeeId);
      if (!r) throw attendeeNotFound();
      const present = mark.attendance === 'PRESENT';
      const mode = present ? (mark.attendanceMode ?? 'IN_PERSON') : null;
      if (mode === 'PROXY')
        throw new ValidationError([
          {
            field: `marks.${i}.attendanceMode`,
            message: 'Proxy attendance follows the holder: mark the holder present instead',
          },
        ]);
      const before = snapshot(r);
      const voidProxy = present && isOpenProxy(r.proxyStatus); // BR-22-21: the principal attends in person
      await r.update(
        {
          attendance: mark.attendance,
          attendanceMode: mode,
          attendanceSource: present ? 'MANUAL' : null,
          checkedInAt: present ? (r.attendance === 'PRESENT' && r.checkedInAt ? r.checkedInAt : now()) : null,
          ...(voidProxy ? { proxyStatus: 'VOID' as const } : {}),
          ...(present ? {} : { countsForQuorum: false }), // ck_ma_quorum_present
          version: bump(r),
          updatedBy: userIdOf(ctx),
        },
        { transaction: t },
      );
      changed.add(n(r.id));
      await auditGov(ctx, t, {
        action: AUDIT.attendanceMarked,
        entityType: ENTITY.attendee,
        entityId: n(r.id),
        entityLabel: r.personName,
        before,
        after: snapshot(r),
      });
      if (voidProxy)
        await auditGov(ctx, t, {
          action: AUDIT.proxyVoided,
          entityType: ENTITY.attendee,
          entityId: n(r.id),
          after: { meetingId: id, proxyStatus: 'VOID' },
          reason: 'The principal attended in person',
        });
    }
    const tally = await settleAttendance(m, gs, t);
    const quorum = await afterAttendance(m, tally, t);
    const out = tally.rows.filter(r => changed.has(n(r.id)) || tally.proxyChanged.has(n(r.id)));
    return { attendees: await attendeeViews(out, t), quorum };
  });
}

export async function meetingQuorum(ctx: Ctx, id: number): Promise<QuorumView> {
  const societyId = societyIdOf(ctx);
  const m = await findRow(Meeting, societyId, id, meetingNotFound);
  const rows = await MeetingAttendee.findAll({ where: { meetingId: id } });
  const gs = await governanceSettings(societyId);
  return quorumViewOf(
    m,
    distinctOf(m.countBasis, rows.filter(countsFor(gs))),
    distinctOf(
      m.countBasis,
      rows.filter(r => r.hasVote),
    ),
  );
}

/** Live counts for a resolution (BR-22-18, BR-22-22); the meeting row must be locked by the caller. */
export async function liveCounts(
  m: Meeting,
  t: Transaction,
): Promise<{ presentCount: number; votingPresent: number; quorumRequired: number }> {
  const gs = await governanceSettings(n(m.societyId));
  const tally = await settleAttendance(m, gs, t);
  return {
    presentCount: tally.presentCount,
    votingPresent: tally.votingPresent,
    quorumRequired: n(m.quorumRequired ?? 0),
  };
}

// ------------------------------------------------------------------ venue QR and self check-in (BR-22-14, BR-22-15)
export async function meetingQr(
  ctx: Ctx,
  id: number,
): Promise<{ token: string; validUntil: string; url: string }> {
  const societyId = societyIdOf(ctx);
  const m = await findRow(Meeting, societyId, id, meetingNotFound);
  if (m.status !== 'IN_PROGRESS')
    throw invalidState('The venue QR is available while the meeting is in progress');
  const { qrTokenSeconds } = await governanceSettings(societyId);
  const at = now();
  const token = qrTokenFor(id, qrWindowOf(at, qrTokenSeconds));
  return {
    token,
    validUntil: qrValidUntil(at, qrTokenSeconds).toISOString(),
    url: `${residentAppUrl()}/resident/meetings/${id}/check-in?token=${encodeURIComponent(token)}`,
  };
}

/** The caller's attendee row; a caller without one (or a DRAFT meeting) gets `404 MEETING_NOT_FOUND` (BR-22-15). */
async function myRow(
  ctx: Ctx,
  meetingId: number,
  t?: Transaction,
): Promise<{ m: Meeting; me: MeetingAttendee }> {
  const societyId = societyIdOf(ctx);
  const m = t
    ? await lockRow(Meeting, societyId, meetingId, t, meetingNotFound)
    : await findRow(Meeting, societyId, meetingId, meetingNotFound);
  if (m.status === 'DRAFT') throw meetingNotFound();
  const me = await MeetingAttendee.findOne({
    where: { meetingId, userId: userIdOf(ctx) ?? 0 },
    transaction: t,
    lock: t ? t.LOCK.UPDATE : undefined,
  });
  if (!me) throw meetingNotFound();
  return { m, me };
}

async function markPresent(
  ctx: Ctx,
  m: Meeting,
  me: MeetingAttendee,
  mode: 'IN_PERSON' | 'ONLINE',
  source: 'QR' | 'ONLINE_JOIN',
  gs: GovernanceSettings,
  t: Transaction,
): Promise<void> {
  const before = snapshot(me);
  const voidProxy = isOpenProxy(me.proxyStatus);
  await me.update(
    {
      attendance: 'PRESENT',
      attendanceMode: mode,
      attendanceSource: source,
      checkedInAt: now(),
      ...(voidProxy ? { proxyStatus: 'VOID' as const } : {}),
      version: bump(me),
      updatedBy: userIdOf(ctx),
    },
    { transaction: t },
  );
  await auditGov(ctx, t, {
    action: AUDIT.attendanceCheckedIn,
    entityType: ENTITY.attendee,
    entityId: n(me.id),
    entityLabel: me.personName,
    before,
    after: snapshot(me),
  });
  if (voidProxy)
    await auditGov(ctx, t, {
      action: AUDIT.proxyVoided,
      entityType: ENTITY.attendee,
      entityId: n(me.id),
      after: { meetingId: n(m.id), proxyStatus: 'VOID' },
      reason: 'The principal attended',
    });
  const tally = await settleAttendance(m, gs, t);
  await afterAttendance(m, tally, t);
}

export async function checkIn(
  ctx: Ctx,
  id: number,
  body: I<typeof s.checkIn>,
): Promise<{
  attendance: 'PRESENT';
  attendanceMode: 'IN_PERSON';
  checkedInAt: string;
  alreadyCheckedIn: boolean;
}> {
  const gs = await governanceSettings(societyIdOf(ctx));
  await myRow(ctx, id); // 404 for a non-invitee before anything else
  return govTx(async t => {
    const { m, me } = await myRow(ctx, id, t);
    if (m.status !== 'IN_PROGRESS') throw invalidState('Check-in opens when the meeting starts');
    if (!qrTokenValid(body.token, id, now(), gs.qrTokenSeconds))
      throw unprocessable(
        ERR.qrTokenInvalid,
        'This QR code has expired. Scan the code shown at the venue again',
      );
    const already = me.attendance === 'PRESENT' && me.attendanceMode !== 'PROXY';
    if (!already) await markPresent(ctx, m, me, 'IN_PERSON', 'QR', gs, t);
    return {
      attendance: 'PRESENT' as const,
      attendanceMode: 'IN_PERSON' as const,
      checkedInAt: new Date(me.checkedInAt ?? now()).toISOString(),
      alreadyCheckedIn: already,
    };
  });
}

export async function joinOnline(ctx: Ctx, id: number): Promise<{ onlineLink: string; checkedInAt: string }> {
  const gs = await governanceSettings(societyIdOf(ctx));
  await myRow(ctx, id);
  return govTx(async t => {
    const { m, me } = await myRow(ctx, id, t);
    if (m.mode !== 'ONLINE' && m.mode !== 'HYBRID')
      throw invalidState('This meeting has no online attendance');
    if (m.status !== 'IN_PROGRESS') throw invalidState('The online meeting opens when the meeting starts');
    if (!(me.attendance === 'PRESENT' && me.attendanceMode !== 'PROXY'))
      await markPresent(ctx, m, me, 'ONLINE', 'ONLINE_JOIN', gs, t);
    return { onlineLink: m.onlineLink ?? '', checkedInAt: new Date(me.checkedInAt ?? now()).toISOString() };
  });
}

// ------------------------------------------------------------------ meeting proxies (BR-22-21, 6.3)
export async function appointMeetingProxy(
  ctx: Ctx,
  id: number,
  body: { holderUserId: number; proxyFileId?: number },
): Promise<AttendeeView> {
  const gs = await governanceSettings(societyIdOf(ctx));
  await myRow(ctx, id);
  return govTx(async t => {
    const { m, me } = await myRow(ctx, id, t);
    if (!gs.proxyMeetings || !me.hasVote)
      throw unprocessable(ERR.proxyNotAllowed, 'Proxies are not allowed for this meeting');
    if (m.status !== 'PUBLISHED')
      throw invalidState('A proxy can be appointed only before the meeting starts');
    if (body.holderUserId === userIdOf(ctx))
      throw unprocessable(ERR.proxySelf, 'You cannot appoint yourself', 'holderUserId');
    if (now().getTime() > addHours(new Date(m.scheduledStartAt), -gs.proxyDeadlineHours).getTime())
      throw unprocessable(
        ERR.proxyDeadlinePassed,
        `Proxies must be submitted at least ${gs.proxyDeadlineHours} hours before the meeting`,
      );
    if (isOpenProxy(me.proxyStatus))
      throw conflict(ERR.proxyAlreadyExists, 'You already have a proxy for this meeting');
    const holder = await MeetingAttendee.findOne({
      where: { meetingId: id, userId: body.holderUserId },
      transaction: t,
      lock: t.LOCK.UPDATE,
    });
    if (!holder || !holder.hasVote || (!!holder.unitId && !!me.unitId && n(holder.unitId) === n(me.unitId)))
      throw unprocessable(
        ERR.proxyHolderInvalid,
        'The proxy holder must be another voting member of this meeting from a different flat',
        'holderUserId',
      );
    assertTransition('proxy', me.proxyStatus, 'PENDING_VERIFICATION');
    const held = await MeetingAttendee.count({
      where: { meetingId: id, proxyHolderAttendeeId: holder.id, proxyStatus: [...OPEN_PROXY] },
      transaction: t,
    });
    if (held >= gs.proxyMaxPerHolder)
      throw unprocessable(
        ERR.proxyLimitReached,
        `This person already holds ${gs.proxyMaxPerHolder} proxies for this meeting`,
        'holderUserId',
      );
    if (body.proxyFileId)
      await governancePorts().files.link(
        ctx,
        [body.proxyFileId],
        'meeting_attendee',
        n(me.id),
        t,
        'proxyFileId',
      );
    const before = snapshot(me);
    await me.update(
      {
        proxyStatus: 'PENDING_VERIFICATION',
        proxyHolderAttendeeId: holder.id,
        proxyFileId: body.proxyFileId ?? null,
        proxySubmittedAt: now(),
        proxyVerifiedAt: null,
        proxyVerifiedBy: null,
        proxyRejectReason: null,
        version: bump(me),
        updatedBy: userIdOf(ctx),
      },
      { transaction: t },
    );
    await auditGov(ctx, t, {
      action: AUDIT.proxySubmitted,
      entityType: ENTITY.attendee,
      entityId: n(me.id),
      entityLabel: me.personName,
      before,
      after: snapshot(me),
    });
    return attendeeView(me, t);
  });
}

export async function withdrawMeetingProxy(ctx: Ctx, id: number): Promise<AttendeeView> {
  const gs = await governanceSettings(societyIdOf(ctx));
  await myRow(ctx, id);
  return govTx(async t => {
    const { m, me } = await myRow(ctx, id, t);
    if (!isOpenProxy(me.proxyStatus))
      throw conflict(ERR.proxyNotPending, 'You have no open proxy for this meeting');
    if (m.status !== 'PUBLISHED' && m.status !== 'IN_PROGRESS') throw invalidState();
    const before = snapshot(me);
    await me.update({ proxyStatus: 'VOID', version: bump(me), updatedBy: userIdOf(ctx) }, { transaction: t });
    await auditGov(ctx, t, {
      action: AUDIT.proxyVoided,
      entityType: ENTITY.attendee,
      entityId: n(me.id),
      before,
      after: snapshot(me),
      reason: 'Withdrawn by the member',
    });
    if (m.status === 'IN_PROGRESS') {
      await afterAttendance(m, await settleAttendance(m, gs, t), t);
      await me.reload({ transaction: t });
    }
    return attendeeView(me, t);
  });
}

export async function verifyMeetingProxy(
  ctx: Ctx,
  id: number,
  attendeeId: number,
  body: { decision: 'APPROVE' | 'REJECT'; reason?: string },
): Promise<AttendeeView> {
  const societyId = societyIdOf(ctx);
  const gs = await governanceSettings(societyId);
  return govTx(async t => {
    const m = await lockRow(Meeting, societyId, id, t, meetingNotFound);
    const r = await MeetingAttendee.findOne({
      where: { id: attendeeId, meetingId: id },
      transaction: t,
      lock: t.LOCK.UPDATE,
    });
    if (!r) throw attendeeNotFound();
    if (r.proxyStatus !== 'PENDING_VERIFICATION')
      throw conflict(ERR.proxyNotPending, 'This proxy is already decided');
    if (m.status !== 'PUBLISHED' && m.status !== 'IN_PROGRESS') throw invalidState();
    const to = body.decision === 'APPROVE' ? ('VERIFIED' as const) : ('REJECTED' as const);
    assertTransition('proxy', r.proxyStatus, to);
    const before = snapshot(r);
    await r.update(
      {
        proxyStatus: to,
        proxyVerifiedAt: now(),
        proxyVerifiedBy: userIdOf(ctx),
        proxyRejectReason: to === 'REJECTED' ? (body.reason ?? null) : null,
        version: bump(r),
        updatedBy: userIdOf(ctx),
      },
      { transaction: t },
    );
    await auditGov(ctx, t, {
      action: to === 'VERIFIED' ? AUDIT.proxyVerified : AUDIT.proxyRejected,
      entityType: ENTITY.attendee,
      entityId: n(r.id),
      entityLabel: r.personName,
      before,
      after: snapshot(r),
      reason: body.reason ?? null,
    });
    if (m.status === 'IN_PROGRESS') {
      await afterAttendance(m, await settleAttendance(m, gs, t), t);
      await r.reload({ transaction: t });
    }
    const holder = r.proxyHolderAttendeeId
      ? await MeetingAttendee.findOne({ where: { id: r.proxyHolderAttendeeId }, transaction: t })
      : null;
    notifyAfterCommit(
      t,
      NOTIFY.proxyDecision,
      [n(r.userId), ...(holder ? [n(holder.userId)] : [])],
      {
        kind: 'MEETING',
        refId: id,
        title: m.title,
        decision: to,
        reason: to === 'REJECTED' ? (body.reason ?? '') : '',
        link: `/me/meetings/${id}`,
      },
      ctx,
    );
    return attendeeView(r, t);
  });
}
