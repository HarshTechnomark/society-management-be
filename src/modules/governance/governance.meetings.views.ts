import type { Transaction } from 'sequelize';
import type { AgendaItem, Meeting, MeetingAttendee } from '../../models';
import { governancePorts } from './governance.ports';
import type { MeetingStatus, QuorumRule, Rsvp } from './governance.constants';
import { earliestMeetingDate, noticeDaysFor } from './governance.rules';
import { selectRows, todayOf } from './governance.shared';
import type {
  ActionItemView,
  AgendaItemView,
  AttendeeView,
  GovernanceSettings,
  MeetingDetail,
  MeetingListItem,
  UserRef,
} from './governance.types';
import type { Ctx } from '../../types/context';

/** Part 22.1 response mappers (README 3.1). Batched lookups: one query per kind of related row, never one per row. */

export const iso = (d: Date | string | null | undefined): string | null =>
  d ? new Date(d).toISOString() : null;
const num = (v: unknown): number => Number(v);
const numOrNull = (v: unknown): number | null => (v === null || v === undefined ? null : Number(v));
const inList = (ids: number[]) => (ids.length ? ids : [0]);

/** `users.name` of the given ids (missing names become 'Member'). */
export async function userNames(
  ids: (number | null | undefined)[],
  t?: Transaction,
): Promise<Map<number, string>> {
  const wanted = [...new Set(ids.filter((x): x is number => !!x).map(Number))];
  if (!wanted.length) return new Map();
  const rows = await selectRows<{ id: number | string; name: string | null }>(
    'SELECT id, name FROM users WHERE id IN (:ids)',
    { ids: wanted },
    t,
  );
  return new Map(rows.map(r => [Number(r.id), r.name ?? 'Member']));
}
const ref = (names: Map<number, string>, id: number | null | undefined): UserRef | null =>
  id ? { id: Number(id), name: names.get(Number(id)) ?? 'Member' } : null;

export async function unitLabels(
  ids: (number | null | undefined)[],
  t?: Transaction,
): Promise<Map<number, string>> {
  const wanted = [...new Set(ids.filter((x): x is number => !!x).map(Number))];
  if (!wanted.length) return new Map();
  const rows = await selectRows<{ id: number | string; label: string }>(
    'SELECT id, label FROM units WHERE id IN (:ids)',
    { ids: wanted },
    t,
  );
  return new Map(rows.map(r => [Number(r.id), r.label]));
}

// ------------------------------------------------------------------ meetings
interface MeetingCounts {
  invitees: Map<number, number>;
  agenda: Map<number, number>;
}
async function meetingCounts(ids: number[], t?: Transaction): Promise<MeetingCounts> {
  const [inv, ag] = await Promise.all([
    selectRows<{ meetingId: number | string; n: number | string }>(
      'SELECT meetingId, COUNT(*) AS n FROM meeting_attendees WHERE meetingId IN (:ids) GROUP BY meetingId',
      { ids: inList(ids) },
      t,
    ),
    selectRows<{ meetingId: number | string; n: number | string }>(
      `SELECT meetingId, COUNT(*) AS n FROM agenda_items WHERE meetingId IN (:ids) AND kind = 'AGENDA' AND deletedAt IS NULL
        GROUP BY meetingId`,
      { ids: inList(ids) },
      t,
    ),
  ]);
  return {
    invitees: new Map(inv.map(r => [Number(r.meetingId), Number(r.n)])),
    agenda: new Map(ag.map(r => [Number(r.meetingId), Number(r.n)])),
  };
}

function listItem(m: Meeting, c: MeetingCounts): MeetingListItem {
  const id = num(m.id);
  return {
    id,
    meetingNo: m.meetingNo ?? null,
    meetingType: m.meetingType,
    title: m.title,
    mode: m.mode,
    venue: m.venue ?? null,
    scheduledStartAt: iso(m.scheduledStartAt)!,
    scheduledEndAt: iso(m.scheduledEndAt),
    status: m.status,
    financialYear: m.financialYear,
    minutesStatus: m.minutesStatus,
    inviteeCount: c.invitees.get(id) ?? 0,
    agendaCount: c.agenda.get(id) ?? 0,
    parentMeetingId: numOrNull(m.parentMeetingId),
  };
}
export async function meetingListItems(rows: Meeting[], t?: Transaction): Promise<MeetingListItem[]> {
  const c = await meetingCounts(
    rows.map(r => num(r.id)),
    t,
  );
  return rows.map(r => listItem(r, c));
}

/** BR-22-2: the earliest valid date if the draft were published today (null once published). */
export function earliestValidDateOf(ctx: Ctx, m: Meeting, s: GovernanceSettings): string | null {
  if (m.status !== 'DRAFT') return null;
  return earliestMeetingDate(todayOf(ctx), noticeDaysFor(m.meetingType, !!m.parentMeetingId, s));
}

export async function meetingDetailOf(
  ctx: Ctx,
  m: Meeting,
  s: GovernanceSettings,
  t?: Transaction,
): Promise<MeetingDetail> {
  const id = num(m.id);
  const [c, rsvp, family, names] = await Promise.all([
    meetingCounts([id], t),
    selectRows<{ rsvp: Rsvp; n: number | string }>(
      'SELECT rsvp, COUNT(*) AS n FROM meeting_attendees WHERE meetingId = :id GROUP BY rsvp',
      { id },
      t,
    ),
    selectRows<{
      id: number | string;
      meetingNo: string | null;
      status: MeetingStatus;
      parentMeetingId: number | string | null;
    }>(
      `SELECT id, meetingNo, status, parentMeetingId FROM meetings
        WHERE societyId = :sid AND (id = :parent OR parentMeetingId = :id) AND deletedAt IS NULL ORDER BY id`,
      { sid: m.societyId, parent: m.parentMeetingId ?? 0, id },
      t,
    ),
    userNames([m.createdBy], t),
  ]);
  const rsvpCounts: Record<Rsvp, number> = { PENDING: 0, YES: 0, NO: 0, MAYBE: 0 };
  for (const r of rsvp) rsvpCounts[r.rsvp] = Number(r.n);
  const parent = family.find(f => Number(f.id) === Number(m.parentMeetingId));
  const child = family.find(f => Number(f.parentMeetingId) === id);
  return {
    ...listItem(m, c),
    description: m.description ?? null,
    onlineLink: m.onlineLink ?? null,
    inviteeScope: m.inviteeScope,
    countBasis: m.countBasis,
    agendaTemplate: m.agendaTemplate,
    quorumRule: (m.quorumRule as QuorumRule | null) ?? s.quorumRules?.[m.meetingType] ?? null,
    agendaRevision: num(m.agendaRevision),
    noticeDaysRequired: numOrNull(m.noticeDaysRequired),
    shortNoticeReason: m.shortNoticeReason ?? null,
    noticePublishedAt: iso(m.noticePublishedAt),
    noticeId: numOrNull(m.noticeId),
    noticeDocumentId: numOrNull(m.noticeDocumentId),
    earliestValidDate: earliestValidDateOf(ctx, m, s),
    startedAt: iso(m.startedAt),
    closedAt: iso(m.closedAt),
    adjournedAt: iso(m.adjournedAt),
    cancelledAt: iso(m.cancelledAt),
    adjournReason: m.adjournReason ?? null,
    cancelReason: m.cancelReason ?? null,
    eligibleCount: numOrNull(m.eligibleCount),
    quorumRequired: numOrNull(m.quorumRequired),
    quorumReachedAt: iso(m.quorumReachedAt),
    minutesDueBy: m.minutesDueBy ?? null,
    parent: parent ? { id: Number(parent.id), meetingNo: parent.meetingNo } : null,
    child: child ? { id: Number(child.id), status: child.status } : null,
    rsvpCounts,
    createdBy: ref(names, m.createdBy),
    version: num(m.version),
  };
}

// ------------------------------------------------------------------ agenda
export async function agendaViews(items: AgendaItem[], t?: Transaction): Promise<AgendaItemView[]> {
  const ids = items.map(i => num(i.id));
  const fileIds = [...new Set(items.flatMap(i => (i.attachmentFileIds ?? []).map(Number)))];
  const [names, files, resolutions, polls] = await Promise.all([
    userNames(
      items.map(i => i.presenterUserId),
      t,
    ),
    fileIds.length ? governancePorts().files.meta(fileIds) : Promise.resolve([]),
    selectRows<{ id: number | string; agendaItemId: number | string; resolutionNo: string; status: string }>(
      `SELECT id, agendaItemId, resolutionNo, status FROM resolutions WHERE agendaItemId IN (:ids) ORDER BY id`,
      { ids: inList(ids) },
      t,
    ),
    selectRows<{ id: number | string; agendaItemId: number | string; status: string }>(
      `SELECT id, agendaItemId, status FROM polls WHERE agendaItemId IN (:ids) AND deletedAt IS NULL AND status <> 'CANCELLED'
        ORDER BY id`,
      { ids: inList(ids) },
      t,
    ),
  ]);
  const fileById = new Map(files.map(f => [Number(f.id), f]));
  const resBy = new Map<number, (typeof resolutions)[number]>();
  for (const r of resolutions)
    if (r.status !== 'WITHDRAWN' || !resBy.has(Number(r.agendaItemId))) resBy.set(Number(r.agendaItemId), r);
  const pollBy = new Map(polls.map(p => [Number(p.agendaItemId), p]));
  return items.map(i => {
    const id = num(i.id);
    const r = resBy.get(id);
    const p = pollBy.get(id);
    return {
      id,
      seq: num(i.seq),
      title: i.title,
      description: i.description ?? null,
      presenter: ref(names, i.presenterUserId),
      notes: i.notes ?? null,
      outcome: i.outcome,
      requiresResolution: !!i.requiresResolution,
      resolutionKind: i.resolutionKind ?? null,
      draftResolutionText: i.draftResolutionText ?? null,
      addedAfterPublish: !!i.addedAfterPublish,
      attachments: (i.attachmentFileIds ?? [])
        .map(f => fileById.get(Number(f)))
        .filter((f): f is NonNullable<typeof f> => !!f)
        .map(f => ({ id: Number(f.id), name: f.name, contentType: f.contentType })),
      durationMinutes: numOrNull(i.durationMinutes),
      resolution: r ? { id: Number(r.id), resolutionNo: r.resolutionNo, status: r.status as never } : null,
      poll: p ? { id: Number(p.id), status: p.status as never } : null,
      version: num(i.version),
    };
  });
}

export async function actionItemViews(
  m: Meeting,
  items: AgendaItem[],
  today: string,
  t?: Transaction,
): Promise<ActionItemView[]> {
  const names = await userNames(
    items.map(i => i.ownerUserId),
    t,
  );
  return items.map(i => ({
    id: num(i.id),
    meeting: { id: num(m.id), meetingNo: m.meetingNo ?? null, title: m.title },
    parentItemId: numOrNull(i.parentItemId),
    title: i.title,
    owner: ref(names, i.ownerUserId)!,
    dueDate: i.dueDate!,
    actionStatus: i.actionStatus!,
    overdue:
      (i.actionStatus === 'OPEN' || i.actionStatus === 'IN_PROGRESS') && !!i.dueDate && i.dueDate < today,
    completedAt: iso(i.completedAt),
    completionNote: i.completionNote ?? null,
    cancelReason: i.cancelReason ?? null,
    version: num(i.version),
  }));
}

// ------------------------------------------------------------------ attendees
export async function attendeeViews(rows: MeetingAttendee[], t?: Transaction): Promise<AttendeeView[]> {
  const labels = await unitLabels(
    rows.map(r => r.unitId),
    t,
  );
  const holderIds = rows.map(r => r.proxyHolderAttendeeId).filter((x): x is number => !!x);
  const known = new Map(rows.map(r => [num(r.id), r.personName]));
  const missing = holderIds.filter(h => !known.has(Number(h)));
  if (missing.length) {
    const extra = await selectRows<{ id: number | string; personName: string }>(
      'SELECT id, personName FROM meeting_attendees WHERE id IN (:ids)',
      { ids: missing },
      t,
    );
    for (const e of extra) known.set(Number(e.id), e.personName);
  }
  return rows.map(r => ({
    id: num(r.id),
    userId: num(r.userId),
    personName: r.personName,
    unit: r.unitId ? { id: Number(r.unitId), label: labels.get(Number(r.unitId)) ?? '' } : null,
    capacity: r.capacity,
    hasVote: !!r.hasVote,
    rsvp: r.rsvp,
    rsvpAt: iso(r.rsvpAt),
    attendance: r.attendance,
    attendanceMode: r.attendanceMode ?? null,
    attendanceSource: r.attendanceSource ?? null,
    checkedInAt: iso(r.checkedInAt),
    countsForQuorum: !!r.countsForQuorum,
    proxy: {
      status: r.proxyStatus,
      holder: r.proxyHolderAttendeeId
        ? {
            attendeeId: Number(r.proxyHolderAttendeeId),
            personName: known.get(Number(r.proxyHolderAttendeeId)) ?? '',
          }
        : null,
      fileId: numOrNull(r.proxyFileId),
      submittedAt: iso(r.proxySubmittedAt),
      verifiedAt: iso(r.proxyVerifiedAt),
      rejectReason: r.proxyRejectReason ?? null,
    },
    version: num(r.version),
  }));
}
