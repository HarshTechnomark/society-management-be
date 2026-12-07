import { Op, type Transaction } from 'sequelize';
import { AgendaItem, Meeting, MeetingAttendee, Resolution } from '../../models';
import { now } from '../../lib/clock';
import type { Ctx } from '../../types/context';
import { governanceSettings, societyIdOf, todayOf } from './governance.shared';
import { localDateOf } from './governance.time';
import { attendeeViews, meetingDetailOf as meetingDetailOf221, userNames } from './governance.meetings.views';
import type {
  ActionItemView,
  AttendeeView,
  MeetingDetail,
  MinutesView,
  QuorumView,
  ResolutionView,
  UserRef,
} from './governance.types';

/**
 * Part 22.2 response mappers (README section 3.2). `MeetingDetail`, `AttendeeView` and user names come from the 22.1 mappers in
 * `governance.meetings.views.ts` (re-exported here so 22.2 callers keep their imports).
 */
const iso = (d: Date | string | null | undefined): string | null => (d ? new Date(d).toISOString() : null);
const n = (v: unknown): number => Number(v);
const nn = (v: unknown): number | null => (v === null || v === undefined ? null : Number(v));

export const userRef = (names: Map<number, string>, id: number | null | undefined): UserRef | null =>
  id ? { id: n(id), name: names.get(n(id)) ?? 'Member' } : null;

// ------------------------------------------------------------------ attendees
export { attendeeViews, userNames };
export const attendeeView = async (row: MeetingAttendee, t?: Transaction): Promise<AttendeeView> =>
  (await attendeeViews([row], t))[0]!;

// ------------------------------------------------------------------ quorum
export function quorumViewOf(m: Meeting, presentCount: number, liveBase: number): QuorumView {
  const required = m.quorumRequired === null || m.quorumRequired === undefined ? null : n(m.quorumRequired);
  return {
    countBasis: m.countBasis,
    eligibleCount: m.eligibleCount === null || m.eligibleCount === undefined ? liveBase : n(m.eligibleCount),
    quorumRequired: required ?? 0,
    presentCount,
    reached:
      required !== null && m.status !== 'PUBLISHED' && m.status !== 'DRAFT' && presentCount >= required,
    reachedAt: iso(m.quorumReachedAt),
  };
}

// ------------------------------------------------------------------ meeting detail (README 3.1)
/** README 3.1 `MeetingDetail` for the run-the-meeting answers: the 22.1 mapper (one copy). */
export async function meetingDetailOf(ctx: Ctx, m: Meeting, t?: Transaction): Promise<MeetingDetail> {
  return meetingDetailOf221(ctx, m, await governanceSettings(societyIdOf(ctx)), t);
}

// ------------------------------------------------------------------ resolutions
export async function resolutionViews(rows: Resolution[], t?: Transaction): Promise<ResolutionView[]> {
  if (!rows.length) return [];
  const meetingIds = [...new Set(rows.map(r => n(r.meetingId)))];
  const meetings = new Map(
    (
      await Meeting.findAll({
        where: { id: meetingIds },
        attributes: ['id', 'meetingNo', 'meetingType', 'title'],
        transaction: t,
        paranoid: false,
      })
    ).map(m => [n(m.id), m]),
  );
  const attIds = [
    ...new Set(
      rows.flatMap(r => [nn(r.proposerAttendeeId), nn(r.seconderAttendeeId)]).filter((x): x is number => !!x),
    ),
  ];
  const atts = attIds.length
    ? new Map(
        (
          await MeetingAttendee.findAll({
            where: { id: attIds },
            attributes: ['id', 'personName'],
            transaction: t,
          })
        ).map(a => [n(a.id), a.personName]),
      )
    : new Map<number, string>();
  const side = (aid: number | null) => (aid ? { attendeeId: aid, personName: atts.get(aid) ?? '' } : null);
  return rows.map(r => {
    const m = meetings.get(n(r.meetingId));
    return {
      id: n(r.id),
      resolutionNo: r.resolutionNo,
      meeting: {
        id: n(r.meetingId),
        meetingNo: m?.meetingNo ?? null,
        meetingType: m?.meetingType ?? 'COMMITTEE',
        title: m?.title ?? '',
      },
      agendaItemId: nn(r.agendaItemId),
      resolutionKind: r.resolutionKind,
      text: r.text,
      proposer: side(nn(r.proposerAttendeeId)),
      seconder: side(nn(r.seconderAttendeeId)),
      voteSource: r.voteSource,
      pollId: nn(r.pollId),
      votesFor: n(r.votesFor),
      votesAgainst: n(r.votesAgainst),
      votesAbstain: n(r.votesAbstain),
      votingPresent: n(r.votingPresent),
      castingVote: r.castingVote ?? null,
      status: r.status,
      withdrawReason: r.withdrawReason ?? null,
      decidedAt: iso(r.decidedAt)!,
      linkedEntityType: r.linkedEntityType ?? null,
      linkedEntityId: nn(r.linkedEntityId),
      amountPaise: nn(r.amountPaise),
      isLocked: !!r.isLocked,
      version: n(r.version),
    };
  });
}

// ------------------------------------------------------------------ action items
export async function actionViews(ctx: Ctx, rows: AgendaItem[], t?: Transaction): Promise<ActionItemView[]> {
  if (!rows.length) return [];
  const today = todayOf(ctx);
  const meetingIds = [...new Set(rows.map(r => n(r.meetingId)))];
  const meetings = new Map(
    (
      await Meeting.findAll({
        where: { id: { [Op.in]: meetingIds } },
        attributes: ['id', 'meetingNo', 'title'],
        transaction: t,
        paranoid: false,
      })
    ).map(m => [n(m.id), m]),
  );
  const names = await userNames(
    rows.map(r => nn(r.ownerUserId)),
    t,
  );
  return rows.map(r => {
    const m = meetings.get(n(r.meetingId));
    const open = r.actionStatus === 'OPEN' || r.actionStatus === 'IN_PROGRESS';
    return {
      id: n(r.id),
      meeting: { id: n(r.meetingId), meetingNo: m?.meetingNo ?? null, title: m?.title ?? '' },
      parentItemId: nn(r.parentItemId),
      title: r.title,
      owner: userRef(names, r.ownerUserId) ?? { id: 0, name: '' },
      dueDate: r.dueDate!,
      actionStatus: r.actionStatus!,
      overdue: open && !!r.dueDate && r.dueDate < today,
      completedAt: iso(r.completedAt),
      completionNote: r.completionNote ?? null,
      cancelReason: r.cancelReason ?? null,
      version: n(r.version),
    };
  });
}

// ------------------------------------------------------------------ minutes
export async function minutesViewOf(m: Meeting, t?: Transaction): Promise<MinutesView> {
  const errata = m.minutesErrata ?? [];
  const names = await userNames([m.minutesApprovedBy, ...errata.map(e => e.by)], t);
  return {
    status: m.minutesStatus,
    text: m.minutesText ?? null,
    approvedAt: iso(m.minutesApprovedAt),
    approvedBy: userRef(names, m.minutesApprovedBy),
    contentHash: m.minutesContentHash ?? null,
    errata: errata.map(e => ({ at: e.at, by: userRef(names, e.by), text: e.text })),
    documentId: nn(m.minutesDocumentId),
    dueBy: m.minutesDueBy ?? null,
    approvalRequestId: nn(m.minutesApprovalRequestId),
    returnComment: m.minutesReturnComment ?? null,
    version: n(m.version),
  };
}

/** Society-local date of an instant for the caller's society. */
export const localYmd = (ctx: Ctx, at: Date = now()): string =>
  localDateOf(at, ctx.society?.timezone || undefined);
