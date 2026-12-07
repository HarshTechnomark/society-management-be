import {
  AgendaItem,
  Election,
  ElectionCandidate,
  ElectionVote,
  Meeting,
  MeetingAttendee,
  NotificationTemplate,
  Poll,
  PollOption,
  PollVote,
  Resolution,
  Society,
} from '../../src/models';
import { setNow } from '../../src/lib/clock';
import { dropTemplateCache } from '../../src/modules/communication/communication.templates';
import { placeholderFiles } from '../../src/modules/societies/societies.ports';
import { registerResidents } from '../../src/modules/residents/residents.public';
import {
  NOTIFY,
  type AttendeeCapacity,
  type CountBasis,
  type ElectionStatus,
  type MeetingStatus,
  type MeetingType,
  type PollAudience,
  type PollKind,
  type PollStatus,
  type ResultVisibility,
  type RollState,
} from '../../src/modules/governance/governance.constants';
import {
  setGovernancePorts,
  governancePortCalls,
  placeholderGovernanceLinks,
} from '../../src/modules/governance/governance.ports';
import { registerGovernance } from '../../src/modules/governance/governance.public';
import { labelKeyOf } from '../../src/modules/governance/governance.rules';
import type { Ctx } from '../../src/types/context';
import { as, login, memberUser } from './access';
import { residentUser } from './residents';
import { makeBuilding, makeUnit, resetSetup, setupSociety } from './society-setup';
import { sctx } from './staff';

export { sctx };

/**
 * Module 22 test helpers. `resetGovernance()` in `beforeEach`; `govWorld(plan)` builds a society with towers A and B, four owners with logins
 * (A-101, A-102, B-101, B-102), one empty flat (A-201), the chairman (HTTP + Ctx), a secretary, a treasurer, a committee member and an
 * auditor who can sign in. The clock is frozen at 2026-12-07 10:00 IST (a Monday). Factories insert rows directly (no HTTP, no services)
 * with values that pass every CHECK, so the parts can test in parallel without each other's services.
 */
export async function resetGovernance(): Promise<void> {
  await resetSetup();
  setGovernancePorts();
  governancePortCalls.length = 0;
  placeholderGovernanceLinks.clear();
  placeholderFiles.clear();
  registerResidents(); // resident routes read the unit links through module 09 (ctx.unitIds)
  registerGovernance();
  // resetAll() keeps notification_templates (a platform seed): drop module 22 rows so the lazy path re-creates them from the current definitions
  await NotificationTemplate.destroy({ where: { templateKey: Object.values(NOTIFY) } });
  dropTemplateCache();
  setNow('2026-12-07T04:30:00Z');
}

type Client = ReturnType<typeof as>;
export interface Member {
  userId: number;
  name: string;
  c: Client;
  ctx: Ctx;
}
export interface Owner {
  userId: number;
  name: string;
  c: Client;
  unitId: number;
  residentId: number;
}
export interface GovWorld {
  society: Society;
  sid: number;
  /** The chairman (Ctx). */
  admin: Ctx;
  adminId: number;
  /** The chairman (HTTP). */
  c: Client;
  secretary: Member;
  treasurer: Member;
  committee: Member;
  auditor: Member;
  buildings: { A: number; B: number };
  units: { id: number; label: string }[];
  /** A-101, A-102, B-101, B-102 owners with logins. */
  owners: Owner[];
  /** A-201: no resident. */
  emptyUnitId: number;
}

export async function govWorld(plan: 'STARTER' | 'STANDARD' | 'PREMIUM' = 'PREMIUM'): Promise<GovWorld> {
  const { society, c, user } = await setupSociety({ plan, name: 'Governance CHS' });
  const sid = society.id!;
  const a = await makeBuilding(c, { code: 'A' });
  const b = await makeBuilding(c, { code: 'B' });
  const units = [
    await makeUnit(c, a.id, '101', 1),
    await makeUnit(c, a.id, '102', 1),
    await makeUnit(c, b.id, '101', 1),
    await makeUnit(c, b.id, '102', 1),
    await makeUnit(c, a.id, '201', 2),
  ];
  const member = async (roleKey: string, name: string): Promise<Member> => {
    const u = await memberUser(society, roleKey, { name });
    return { userId: u.id, name, c: as(await login(u)), ctx: sctx(society, u.id, { name }) };
  };
  const secretary = await member('secretary', 'Secretary');
  const treasurer = await member('treasurer', 'Treasurer');
  const committee = await member('committee_member', 'Committee Member');
  const auditor = await member('auditor', 'Auditor');
  const owners: Owner[] = [];
  const names = ['Owner One', 'Owner Two', 'Owner Three', 'Owner Four'];
  for (let i = 0; i < 4; i++) {
    const r = await residentUser(society, units[i]!.id, { name: names[i] });
    owners.push({
      userId: r.user.id,
      name: names[i]!,
      c: r.c,
      unitId: units[i]!.id,
      residentId: r.resident.id!,
    });
  }
  return {
    society,
    sid,
    admin: sctx(society, user.id, { name: 'Chair' }),
    adminId: user.id,
    c,
    secretary,
    treasurer,
    committee,
    auditor,
    buildings: { A: a.id, B: b.id },
    units: units.map(u => ({ id: u.id, label: u.label })),
    owners,
    emptyUnitId: units[4]!.id,
  };
}

// ------------------------------------------------------------------ factories (direct inserts)
let seq = 0;
const next = () => ++seq;
const hours = (h: number, from = Date.parse('2026-12-07T04:30:00Z')) => new Date(from + h * 3_600_000);

export async function makeMeeting(
  societyId: number,
  o: Partial<{
    meetingType: MeetingType;
    status: MeetingStatus;
    title: string;
    scheduledStartAt: Date;
    mode: 'IN_PERSON' | 'ONLINE' | 'HYBRID';
    countBasis: CountBasis;
    createdBy: number | null;
    meetingNo: string | null;
    extra: Record<string, unknown>;
  }> = {},
): Promise<Meeting> {
  const type = o.meetingType ?? 'COMMITTEE';
  const status = o.status ?? 'DRAFT';
  const published = status !== 'DRAFT';
  const n = next();
  return Meeting.create({
    societyId,
    meetingType: type,
    title: o.title ?? `Meeting ${n}`,
    mode: o.mode ?? 'IN_PERSON',
    venue: 'Clubhouse',
    onlineLink: o.mode && o.mode !== 'IN_PERSON' ? 'https://meet.example.com/abc' : null,
    scheduledStartAt: o.scheduledStartAt ?? hours(24 * 20),
    status,
    inviteeScope: type === 'SUB_COMMITTEE' ? 'CUSTOM' : type === 'COMMITTEE' ? 'COMMITTEE' : 'ALL_MEMBERS',
    countBasis: o.countBasis ?? (type === 'AGM' || type === 'SGM' ? 'UNIT' : 'MEMBER'),
    financialYear: '2026-27',
    meetingNo:
      o.meetingNo !== undefined
        ? o.meetingNo
        : published
          ? `MTG/2026-27/${String(n).padStart(4, '0')}`
          : null,
    noticePublishedAt: published ? hours(-24) : null,
    adjournReason: status === 'ADJOURNED' ? 'Quorum was not reached in time' : null,
    cancelReason: status === 'CANCELLED' ? 'Cancelled for the test run' : null,
    startedAt: ['IN_PROGRESS', 'CLOSED', 'ADJOURNED'].includes(status) ? hours(-1) : null,
    closedAt: status === 'CLOSED' ? hours(0) : null,
    createdBy: o.createdBy ?? null,
    updatedBy: null,
    ...(o.extra ?? {}),
  } as never);
}

export async function makeAttendee(
  meeting: Meeting,
  userId: number,
  o: Partial<{
    personName: string;
    capacity: AttendeeCapacity;
    unitId: number | null;
    hasVote: boolean;
    attendance: 'NOT_MARKED' | 'PRESENT' | 'ABSENT' | 'APOLOGY';
    countsForQuorum: boolean;
    extra: Record<string, unknown>;
  }> = {},
): Promise<MeetingAttendee> {
  const present = o.attendance === 'PRESENT';
  return MeetingAttendee.create({
    societyId: meeting.societyId,
    meetingId: meeting.id,
    userId,
    personName: o.personName ?? `Person ${userId}`,
    capacity: o.capacity ?? 'COMMITTEE',
    unitId: o.unitId ?? null,
    hasVote: o.hasVote ?? true,
    attendance: o.attendance ?? 'NOT_MARKED',
    attendanceMode: present ? 'IN_PERSON' : null,
    attendanceSource: present ? 'MANUAL' : null,
    countsForQuorum: o.countsForQuorum ?? (present && (o.hasVote ?? true)),
    ...(o.extra ?? {}),
  } as never);
}

export async function makeAgendaItem(
  meeting: Meeting,
  o: Partial<{
    seq: number;
    title: string;
    requiresResolution: boolean;
    extra: Record<string, unknown>;
  }> = {},
): Promise<AgendaItem> {
  return AgendaItem.create({
    societyId: meeting.societyId,
    meetingId: meeting.id,
    kind: 'AGENDA',
    seq: o.seq ?? next(),
    title: o.title ?? `Agenda item ${seq}`,
    requiresResolution: o.requiresResolution ?? false,
    resolutionKind: o.requiresResolution ? 'ORDINARY' : null,
    draftResolutionText: o.requiresResolution ? 'Resolved that the society approves the item.' : null,
    ...(o.extra ?? {}),
  } as never);
}

export async function makeActionItem(
  meeting: Meeting,
  ownerUserId: number,
  o: Partial<{ title: string; dueDate: string; actionStatus: string; extra: Record<string, unknown> }> = {},
): Promise<AgendaItem> {
  return AgendaItem.create({
    societyId: meeting.societyId,
    meetingId: meeting.id,
    kind: 'ACTION',
    seq: 0,
    title: o.title ?? `Action ${next()}`,
    ownerUserId,
    dueDate: o.dueDate ?? '2026-12-21',
    actionStatus: o.actionStatus ?? 'OPEN',
    ...(o.extra ?? {}),
  } as never);
}

export async function makeResolution(
  meeting: Meeting,
  o: Partial<{
    status: 'PASSED' | 'FAILED' | 'WITHDRAWN';
    agendaItemId: number | null;
    votesFor: number;
    votesAgainst: number;
    votingPresent: number;
    resolutionNo: string;
    extra: Record<string, unknown>;
  }> = {},
): Promise<Resolution> {
  const status = o.status ?? 'PASSED';
  return Resolution.create({
    societyId: meeting.societyId,
    meetingId: meeting.id,
    agendaItemId: o.agendaItemId ?? null,
    resolutionNo: o.resolutionNo ?? `RES/2026-27/${String(next()).padStart(4, '0')}`,
    resolutionKind: 'ORDINARY',
    text: 'Resolved that the society approves the matter placed before it.',
    votesFor: o.votesFor ?? 3,
    votesAgainst: o.votesAgainst ?? 0,
    votesAbstain: 0,
    votingPresent: o.votingPresent ?? 3,
    status,
    withdrawReason: status === 'WITHDRAWN' ? 'Withdrawn by the proposer' : null,
    decidedAt: hours(0),
    ...(o.extra ?? {}),
  } as never);
}

export async function makePoll(
  societyId: number,
  o: Partial<{
    status: PollStatus;
    pollKind: PollKind;
    audience: PollAudience;
    voteBasis: CountBasis;
    isAnonymous: boolean;
    allowVoteChange: boolean;
    resultVisibility: ResultVisibility;
    options: string[];
    opensAt: Date;
    closesAt: Date;
    createdBy: number | null;
    extra: Record<string, unknown>;
  }> = {},
): Promise<{ poll: Poll; options: PollOption[] }> {
  const status = o.status ?? 'DRAFT';
  const poll = await Poll.create({
    societyId,
    title: `Poll ${next()}`,
    pollKind: o.pollKind ?? 'INFORMAL',
    choiceType: 'SINGLE',
    minChoices: 1,
    maxChoices: 1,
    audience: o.audience ?? 'OWNERS',
    voteBasis: o.voteBasis ?? (o.audience === 'COMMITTEE' ? 'MEMBER' : 'UNIT'),
    isAnonymous: o.isAnonymous ?? false,
    allowVoteChange: o.allowVoteChange ?? false,
    resultVisibility: o.resultVisibility ?? 'AFTER_CLOSE',
    passRule: 'NONE',
    status,
    opensAt: o.opensAt ?? (status === 'DRAFT' || status === 'SCHEDULED' ? hours(2) : hours(-2)),
    closesAt: o.closesAt ?? hours(48),
    openedAt: ['OPEN', 'CLOSED', 'CLOSED_INVALID'].includes(status) ? hours(-2) : null,
    closedAt: ['CLOSED', 'CLOSED_INVALID'].includes(status) ? hours(-1) : null,
    cancelReason: status === 'CANCELLED' ? 'Cancelled for the test run' : null,
    createdBy: o.createdBy ?? null,
    updatedBy: null,
    ...(o.extra ?? {}),
  } as never);
  const labels = o.options ?? ['Yes', 'No'];
  const options: PollOption[] = [];
  for (let i = 0; i < labels.length; i++)
    options.push(
      await PollOption.create({
        societyId,
        pollId: poll.id,
        seq: i + 1,
        label: labels[i]!,
        labelKey: labelKeyOf(labels[i]!),
      } as never),
    );
  return { poll, options };
}

/** One poll roll row; `unitId` → `U<unitId>`, else `P<userId>`. */
export async function makePollRollRow(
  poll: Poll,
  o: {
    unitId?: number;
    userId?: number;
    state?: RollState;
    eligibleAs?: 'OWNER' | 'TENANT' | 'COMMITTEE';
    extra?: Record<string, unknown>;
  },
): Promise<PollVote> {
  const state = o.state ?? 'ELIGIBLE';
  return PollVote.create({
    societyId: poll.societyId,
    pollId: poll.id,
    voterKey: o.unitId ? `U${o.unitId}` : `P${o.userId}`,
    unitId: o.unitId ?? null,
    userId: o.unitId ? null : (o.userId ?? null),
    eligibleAs: o.eligibleAs ?? 'OWNER',
    state,
    ineligibleReason: state === 'INELIGIBLE' ? 'NO_LOGIN' : null,
    isAnonymous: poll.isAnonymous,
    castAt: state === 'VOTED' ? hours(-1) : null,
    ...(o.extra ?? {}),
  } as never);
}

export async function makeElection(
  societyId: number,
  officerUserId: number,
  o: Partial<{
    status: ElectionStatus;
    totalSeats: number;
    startHours: number;
    extra: Record<string, unknown>;
  }> = {},
): Promise<Election> {
  const status = o.status ?? 'DRAFT';
  const s = o.startHours ?? 24; // nominations open this many hours from now; then 48-hour stages
  return Election.create({
    societyId,
    title: `Committee election ${next()}`,
    totalSeats: o.totalSeats ?? 3,
    seatCategories: [{ key: 'GENERAL', label: 'General', seats: o.totalSeats ?? 3 }],
    returningOfficerUserId: officerUserId,
    voterRules: { audience: 'OWNERS', voteBasis: 'UNIT', duesCleared: false, maxDuesPaise: 0 },
    candidateRules: {
      ownersOnly: true,
      duesCleared: false,
      maxDuesPaise: 0,
      minOwnershipMonths: 0,
      onePerFlat: true,
      residingOnly: false,
    },
    voteBasis: 'UNIT',
    status,
    nominationsOpenAt: hours(s),
    nominationsCloseAt: hours(s + 48),
    scrutinyEndsAt: hours(s + 96),
    withdrawalDeadlineAt: hours(s + 144),
    pollingOpensAt: hours(s + 192),
    pollingClosesAt: hours(s + 240),
    cancelReason: status === 'CANCELLED' ? 'Cancelled for the test run' : null,
    announcedAt: status === 'DRAFT' ? null : hours(-1),
    createdBy: null,
    updatedBy: null,
    ...(o.extra ?? {}),
  } as never);
}

export async function makeElectionRollRow(
  election: Election,
  unitId: number,
  o: { userId?: number | null; state?: RollState; voterKey?: string; extra?: Record<string, unknown> } = {},
): Promise<ElectionVote> {
  const state = o.state ?? 'ELIGIBLE';
  return ElectionVote.create({
    societyId: election.societyId,
    electionId: election.id,
    voterKey: o.voterKey ?? (o.userId ? `P${o.userId}` : `U${unitId}`),
    unitId,
    userId: o.userId ?? null,
    eligibleAs: 'OWNER',
    state,
    ineligibleReason: state === 'INELIGIBLE' ? 'NO_LOGIN' : state === 'REMOVED' ? 'OFFICER_REMOVED' : null,
    castAt: state === 'VOTED' ? hours(-1) : null,
    ...(o.extra ?? {}),
  } as never);
}

export async function makeCandidate(
  election: Election,
  o: {
    userId: number;
    unitId: number;
    name?: string;
    proposerVoteId: number;
    seconderVoteId: number;
    status?: 'SUBMITTED' | 'ACCEPTED' | 'REJECTED' | 'WITHDRAWN';
    extra?: Record<string, unknown>;
  },
): Promise<ElectionCandidate> {
  const status = o.status ?? 'SUBMITTED';
  return ElectionCandidate.create({
    societyId: election.societyId,
    electionId: election.id,
    userId: o.userId,
    unitId: o.unitId,
    candidateName: o.name ?? `Candidate ${o.userId}`,
    seatCategoryKey: 'GENERAL',
    proposerVoteId: o.proposerVoteId,
    seconderVoteId: o.seconderVoteId,
    proposerConsent: status === 'SUBMITTED' ? 'PENDING' : 'CONSENTED',
    seconderConsent: status === 'SUBMITTED' ? 'PENDING' : 'CONSENTED',
    status,
    filedBy: 'SELF',
    rejectReason: status === 'REJECTED' ? 'Not eligible under the rules' : null,
    ...(o.extra ?? {}),
  } as never);
}
