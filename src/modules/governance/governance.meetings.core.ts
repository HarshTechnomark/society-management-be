import { Op, type Transaction } from 'sequelize';
import { enqueueAfterCommit } from '../../lib/queue';
import { AgendaItem, Meeting, MeetingAttendee } from '../../models';
import type { Ctx } from '../../types/context';
import { ValidationError } from '../../utils/errors';
import { committee } from '../committee/committee.public';
import {
  AGM_STANDARD_AGENDA,
  GOVERNANCE_QUEUE,
  JOB_ID,
  JOBS,
  type AttendeeCapacity,
  type InviteeScope,
  type MeetingType,
} from './governance.constants';
import {
  meetingNotFound,
  notifyAfterCommit,
  selectRows,
  societyIdOf,
  stale,
  todayOf,
  tzOf,
  userIdOf,
} from './governance.shared';
import type { GovernanceSettings } from './governance.types';
import { governancePorts } from './governance.ports';

/** Part 22.1 internals shared by the meeting, agenda and resident services and the jobs (no routes here). */

export const n = (v: unknown): number => Number(v);
export const RESIDENT_CAPACITIES: readonly AttendeeCapacity[] = ['OWNER', 'CO_OWNER', 'TENANT'];

/** BR-22-1: invitee scope and count basis come from the type, never from the client. */
export function scopeOf(
  type: MeetingType,
  s: GovernanceSettings,
): { inviteeScope: InviteeScope; countBasis: 'MEMBER' | 'UNIT' } {
  if (type === 'COMMITTEE') return { inviteeScope: 'COMMITTEE', countBasis: 'MEMBER' };
  if (type === 'SUB_COMMITTEE') return { inviteeScope: 'CUSTOM', countBasis: 'MEMBER' };
  return { inviteeScope: 'ALL_MEMBERS', countBasis: s.defaultVoteBasis };
}

/** A meeting of the caller's society (soft-deleted drafts are invisible), optionally `FOR UPDATE` with a version check. */
export async function meetingOf(
  ctx: Ctx,
  id: number,
  o: { t?: Transaction; lock?: boolean; version?: number } = {},
): Promise<Meeting> {
  const m = await Meeting.findOne({
    where: { id, societyId: societyIdOf(ctx) },
    transaction: o.t,
    ...(o.lock && o.t ? { lock: o.t.LOCK.UPDATE } : {}),
  });
  if (!m) throw meetingNotFound();
  if (o.version !== undefined && n(m.version) !== o.version) throw stale();
  return m;
}

/** Live AGENDA items of a meeting in `seq` order. */
export const liveAgenda = (meetingId: number, t?: Transaction, lock = false) =>
  AgendaItem.findAll({
    where: { meetingId, kind: 'AGENDA' },
    order: [['seq', 'ASC']],
    transaction: t,
    ...(lock && t ? { lock: t.LOCK.UPDATE } : {}),
  });

/** ACTIVE society members among `userIds`. */
export async function activeMembers(
  societyId: number,
  userIds: number[],
  t?: Transaction,
): Promise<Set<number>> {
  if (!userIds.length) return new Set();
  const rows = await selectRows<{ userId: number | string }>(
    `SELECT DISTINCT userId FROM society_members WHERE societyId = :societyId AND status = 'ACTIVE' AND userId IN (:userIds)`,
    { societyId, userIds },
    t,
  );
  return new Set(rows.map(r => Number(r.userId)));
}

export interface InviteeSpec {
  userId: number;
  unitId: number | null;
  personName: string;
  capacity: AttendeeCapacity;
  hasVote: boolean;
}

/** Display names (`users.name`, else the resident name) of users. */
export async function personNames(
  societyId: number,
  userIds: number[],
  t?: Transaction,
): Promise<Map<number, string>> {
  if (!userIds.length) return new Map();
  const rows = await selectRows<{ id: number | string; name: string | null; rname: string | null }>(
    `SELECT u.id, u.name,
            (SELECT r.name FROM residents r WHERE r.userId = u.id AND r.societyId = :societyId AND r.deletedAt IS NULL LIMIT 1) AS rname
       FROM users u WHERE u.id IN (:userIds)`,
    { societyId, userIds },
    t,
  );
  return new Map(rows.map(r => [Number(r.id), (r.name || r.rname || 'Member').slice(0, 150)]));
}

/**
 * BR-22-1 / BR-22-5: the invitees a scope gives today. COMMITTEE: the seated committee of module 10 (`capacity COMMITTEE`, vote).
 * ALL_MEMBERS: every person with a login (`userId`) and an active OWNER / CO_OWNER link on an active unit, plus TENANT links when
 * `governance.tenantsMayVote`; one row per person (their first such flat, owner links first). CUSTOM: none (invitees are added by hand).
 */
export async function scopeInvitees(
  ctx: Ctx,
  scope: InviteeScope,
  s: GovernanceSettings,
  t?: Transaction,
): Promise<InviteeSpec[]> {
  const societyId = societyIdOf(ctx);
  if (scope === 'CUSTOM') return [];
  if (scope === 'COMMITTEE') {
    const seated = await committee.listSeatedUserIds(societyId);
    const names = await personNames(societyId, seated, t);
    return seated.map(userId => ({
      userId,
      unitId: null,
      personName: names.get(userId) ?? 'Member',
      capacity: 'COMMITTEE',
      hasVote: true,
    }));
  }
  const relations = ['OWNER', 'CO_OWNER', ...(s.tenantsMayVote ? ['TENANT'] : [])];
  const rows = await selectRows<{
    unitId: number | string;
    relation: 'OWNER' | 'CO_OWNER' | 'TENANT';
    userId: number | string;
    name: string;
  }>(
    `SELECT ur.unitId, ur.relation, r.userId, COALESCE(NULLIF(u.name, ''), r.name) AS name
       FROM unit_residents ur
       JOIN residents r ON r.id = ur.residentId AND r.deletedAt IS NULL AND r.status = 'ACTIVE' AND r.userId IS NOT NULL
       JOIN users u ON u.id = r.userId
       JOIN units un ON un.id = ur.unitId AND un.status = 'ACTIVE'
      WHERE ur.societyId = :societyId AND ur.relation IN (:relations)
        AND ur.fromDate <= :today AND (ur.toDate IS NULL OR ur.toDate >= :today)
      ORDER BY FIELD(ur.relation, 'OWNER', 'CO_OWNER', 'TENANT'), ur.unitId, ur.id`,
    { societyId, relations, today: todayOf(ctx) },
    t,
  );
  const out = new Map<number, InviteeSpec>();
  for (const r of rows) {
    const userId = Number(r.userId);
    if (out.has(userId)) continue;
    out.set(userId, {
      userId,
      unitId: Number(r.unitId),
      personName: (r.name || 'Member').slice(0, 150),
      capacity: r.relation,
      hasVote: true,
    });
  }
  return [...out.values()];
}

/**
 * BR-22-5 rebuild at publish: scope rows that left the scope and still have no RSVP are removed, new ones inserted; custom rows
 * (INVITEE / AUDITOR) and rows with an RSVP are kept. A custom row of a person who is now in scope becomes a voting row.
 */
export async function rebuildInvitees(
  ctx: Ctx,
  m: Meeting,
  wanted: InviteeSpec[],
  t: Transaction,
): Promise<void> {
  if (m.inviteeScope === 'CUSTOM') return;
  const existing = await MeetingAttendee.findAll({
    where: { meetingId: m.id },
    transaction: t,
    lock: t.LOCK.UPDATE,
  });
  const byUser = new Map(existing.map(a => [n(a.userId), a]));
  const want = new Map(wanted.map(w => [w.userId, w]));
  const drop = existing.filter(
    a =>
      !want.has(n(a.userId)) && a.capacity !== 'INVITEE' && a.capacity !== 'AUDITOR' && a.rsvp === 'PENDING',
  );
  if (drop.length) await MeetingAttendee.destroy({ where: { id: drop.map(a => a.id) }, transaction: t });
  const userId = ctx.user?.id ?? null;
  const add = wanted.filter(w => !byUser.has(w.userId));
  if (add.length)
    await MeetingAttendee.bulkCreate(
      add.map(w => ({
        societyId: m.societyId,
        meetingId: m.id,
        ...w,
        createdBy: userId,
        updatedBy: userId,
      })) as never,
      { transaction: t },
    );
  for (const a of existing) {
    const w = want.get(n(a.userId));
    if (w && (a.capacity === 'INVITEE' || a.capacity === 'AUDITOR') && !a.hasVote)
      await a.update(
        {
          capacity: w.capacity,
          hasVote: true,
          unitId: w.unitId,
          version: n(a.version) + 1,
          updatedBy: userId,
        },
        { transaction: t },
      );
  }
}

/** All attendee rows of a meeting (no paging; README 3.1). */
export const attendeesOf = (meetingId: number, t?: Transaction) =>
  MeetingAttendee.findAll({
    where: { meetingId },
    order: [
      ['hasVote', 'DESC'],
      ['personName', 'ASC'],
      ['id', 'ASC'],
    ],
    transaction: t,
  });

// ------------------------------------------------------------------ notifications (README 3.6)
/** `21 Dec 2026, 19:00` in the society time zone. */
export function localText(at: Date, tz: string): string {
  const p = Object.fromEntries(
    new Intl.DateTimeFormat('en-GB', {
      timeZone: tz,
      day: '2-digit',
      month: 'short',
      year: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
      hourCycle: 'h23',
    })
      .formatToParts(at)
      .map(x => [x.type, x.value]),
  );
  return `${p.day} ${p.month} ${p.year}, ${p.hour}:${p.minute}`;
}
export function meetingNotifyData(ctx: Ctx, m: Meeting, reason?: string | null): Record<string, unknown> {
  return {
    meetingId: n(m.id),
    meetingNo: m.meetingNo ?? '',
    title: m.title,
    meetingType: m.meetingType,
    startsAt: localText(new Date(m.scheduledStartAt), tzOf(ctx)),
    venue: m.venue || (m.mode === 'ONLINE' ? 'online' : ''),
    ...(reason ? { reason: reason.slice(0, 300) } : {}),
  };
}
/**
 * One `notify` per app (README 3.6): residents (OWNER / CO_OWNER / TENANT rows) get `/me/meetings/<id>`, members (committee,
 * invitees, auditors) get `/governance/meetings/<id>`.
 */
export function notifyInvitees(
  t: Transaction,
  ctx: Ctx,
  key: string,
  m: Meeting,
  rows: { userId: number; capacity: AttendeeCapacity }[],
  reason?: string | null,
  dedupeKey?: string,
): void {
  const data = meetingNotifyData(ctx, m, reason);
  const residents = [
    ...new Set(rows.filter(r => RESIDENT_CAPACITIES.includes(r.capacity)).map(r => n(r.userId))),
  ];
  const members = [
    ...new Set(rows.filter(r => !RESIDENT_CAPACITIES.includes(r.capacity)).map(r => n(r.userId))),
  ].filter(u => !residents.includes(u));
  const opts = { societyId: societyIdOf(ctx) };
  notifyAfterCommit(
    t,
    key,
    residents,
    { ...data, link: `/me/meetings/${n(m.id)}` },
    {
      ...opts,
      ...(dedupeKey ? { dedupeKey: `${dedupeKey}:r` } : {}),
    },
  );
  notifyAfterCommit(
    t,
    key,
    members,
    { ...data, link: `/governance/meetings/${n(m.id)}` },
    {
      ...opts,
      ...(dedupeKey ? { dedupeKey: `${dedupeKey}:m` } : {}),
    },
  );
}

/** 9.1 `render-notice` after commit (`jobId = notice:<meetingId>:<agendaRevision>`). */
export function enqueueNoticeRender(
  t: Transaction,
  m: { id: number; societyId: number },
  revision: number,
): void {
  enqueueAfterCommit(
    t,
    GOVERNANCE_QUEUE,
    JOBS.renderNotice,
    { societyId: n(m.societyId), meetingId: n(m.id), revision },
    { jobId: JOB_ID.notice(n(m.id), revision) },
  );
}

/** `400 VALIDATION_FAILED` on one field. */
export const fieldError = (field: string, message: string) => new ValidationError([{ field, message }]);

/** Validates user ids that must be active members (presenter): `400 VALIDATION_FAILED` otherwise. */
export async function assertMember(
  societyId: number,
  userId: number | null | undefined,
  field: string,
  t?: Transaction,
) {
  if (!userId) return;
  if (!(await activeMembers(societyId, [userId], t)).has(userId))
    throw fieldError(field, 'Pick an active member of the society');
}

/** The current notice PDF file of a meeting (render-notice links it to the meeting under the name `meeting-notice-<id>-r<rev>.pdf`). */
export async function noticeFileOf(meetingId: number): Promise<number | null> {
  const files = governancePorts().files;
  const ids = files.list('meeting', meetingId);
  if (!ids.length) return null;
  const meta = await files.meta(ids);
  const notice = meta.filter(f => f.name.startsWith(NOTICE_FILE_PREFIX)).map(f => Number(f.id));
  return notice.length ? Math.max(...notice) : null;
}
export const NOTICE_FILE_PREFIX = 'meeting-notice-';

/** BR-22-24: the standard AGM agenda (resolution items get an ordinary draft text the secretary edits). */
export async function insertStandardAgenda(ctx: Ctx, m: Meeting, t: Transaction): Promise<void> {
  const by = userIdOf(ctx);
  await AgendaItem.bulkCreate(
    AGM_STANDARD_AGENDA.map((a, i) => ({
      societyId: m.societyId,
      meetingId: m.id,
      kind: 'AGENDA',
      seq: i + 1,
      title: a.title,
      requiresResolution: a.requiresResolution,
      resolutionKind: a.resolutionKind ?? null,
      draftResolutionText: a.requiresResolution
        ? `Resolved that the general body approves: ${a.title.charAt(0).toLowerCase()}${a.title.slice(1)}.`
        : null,
      createdBy: by,
      updatedBy: by,
    })) as never,
    { transaction: t },
  );
}

/** The caller's attendee row of a non-draft meeting, or `404 MEETING_NOT_FOUND` (BR-22-15, 13.1). */
export async function myRowOf(
  ctx: Ctx,
  id: number,
  t?: Transaction,
  lock = false,
): Promise<{ m: Meeting; me: MeetingAttendee }> {
  const m = await Meeting.findOne({
    where: { id, societyId: societyIdOf(ctx), status: { [Op.ne]: 'DRAFT' } },
    transaction: t,
  });
  const me = m
    ? await MeetingAttendee.findOne({
        where: { meetingId: m.id, userId: userIdOf(ctx) ?? 0 },
        transaction: t,
        ...(lock && t ? { lock: t.LOCK.UPDATE } : {}),
      })
    : null;
  if (!m || !me) throw meetingNotFound();
  return { m, me };
}
