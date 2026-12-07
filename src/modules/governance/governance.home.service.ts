import { Op, type WhereOptions } from 'sequelize';
import { now } from '../../lib/clock';
import { logger } from '../../lib/logger';
import { AgendaItem, Election, ElectionVote, Meeting, MeetingAttendee, Poll, PollVote } from '../../models';
import type { Ctx } from '../../types/context';
import { entitlements } from '../subscriptions/subscriptions.public';
import { ENT, FINISHED_ELECTION_STATUSES, type GovernanceEntitlement } from './governance.constants';
import { myVoterUnits } from './governance.roll';
import { nextDeadlineOf } from './governance.rules';
import { governanceSettings, selectRows, societyIdOf, todayOf, userIdOf } from './governance.shared';
import type { GovernanceHome } from './governance.types';

/**
 * Part 22.5: resident governance home (8.8, README 3.5). Five blocks, at most 5 rows each; each block runs alone: a failure leaves the block
 * empty (`[]` / `null`) and names it in `errors`. A block whose feature is off for the plan is empty (not an error). Reads only; every query
 * filters by the caller's society and by the caller (attendee row, roll rows the caller may cast for, owned action items).
 */
const MAX = 5;
const TEXT_MAX = 140;
/** A declared election stays on the home for this many days. */
const DECLARED_DAYS = 30;

const iso = (d: Date | string | null | undefined): string | null => (d ? new Date(d).toISOString() : null);
const n = (v: unknown): number => Number(v);

type Block = keyof Omit<GovernanceHome, 'errors'>;
interface Caller {
  societyId: number;
  userId: number;
  today: string;
}

export async function governanceHome(ctx: Ctx): Promise<GovernanceHome> {
  const societyId = societyIdOf(ctx);
  const userId = userIdOf(ctx);
  const errors: string[] = [];
  const block = async <T>(
    name: Block,
    feature: GovernanceEntitlement,
    empty: T,
    fn: () => Promise<T>,
  ): Promise<T> => {
    try {
      if (!userId || !(await entitlements.isFeatureOn(societyId, feature as never))) return empty;
      return await fn();
    } catch (err) {
      logger.error({ err, block: name, societyId }, 'governance home block failed');
      errors.push(name);
      return empty;
    }
  };
  const c: Caller = { societyId, userId: userId ?? 0, today: todayOf(ctx) };
  const [upcomingMeetings, openPolls, election, latestResolutions, myActionItems] = await Promise.all([
    block('upcomingMeetings', ENT.meetingScheduler, [], () => homeBlocks.upcomingMeetings(c)),
    block('openPolls', ENT.polls, [], () => homeBlocks.openPolls(c)),
    block('election', ENT.elections, null, () => homeBlocks.election(c)),
    block('latestResolutions', ENT.resolutions, [], () => homeBlocks.latestResolutions(c)),
    block('myActionItems', ENT.actionItems, [], () => homeBlocks.myActionItems(c)),
  ]);
  return { upcomingMeetings, openPolls, election, latestResolutions, myActionItems, errors };
}

/** Published or running meetings the caller is invited to (own attendee row), soonest first. */
async function upcomingMeetingsOf(c: Caller): Promise<GovernanceHome['upcomingMeetings']> {
  const rows = await MeetingAttendee.findAll({
    where: { societyId: c.societyId, userId: c.userId },
    attributes: ['meetingId', 'rsvp'],
  });
  if (!rows.length) return [];
  const rsvp = new Map(rows.map(r => [n(r.meetingId), r.rsvp]));
  const meetings = await Meeting.findAll({
    where: { societyId: c.societyId, id: [...rsvp.keys()], status: ['PUBLISHED', 'IN_PROGRESS'] },
    order: [
      ['scheduledStartAt', 'ASC'],
      ['id', 'ASC'],
    ],
    limit: MAX,
  });
  return meetings.map(m => ({
    id: n(m.id),
    title: m.title,
    meetingType: m.meetingType,
    scheduledStartAt: iso(m.scheduledStartAt)!,
    mode: m.mode,
    myRsvp: rsvp.get(n(m.id)) ?? 'PENDING',
  }));
}

/** Roll rows the caller may cast for (BR-22-45): the member row `P<userId>` or a unit row of an active qualifying link. */
async function rollFilter(c: Caller): Promise<WhereOptions> {
  const units = await myVoterUnits(c.societyId, c.userId, c.today);
  const owner = units.filter(u => u.relation !== 'TENANT').map(u => u.unitId);
  const tenant = units.filter(u => u.relation === 'TENANT').map(u => u.unitId);
  const or: object[] = [{ voterKey: `P${c.userId}` }];
  if (owner.length) or.push({ voterKey: { [Op.like]: 'U%' }, unitId: owner });
  if (tenant.length) or.push({ voterKey: { [Op.like]: 'U%' }, unitId: tenant, eligibleAs: 'TENANT' });
  return { [Op.or]: or } as WhereOptions;
}

/** OPEN polls the caller is on the roll of, closing soonest first; `hasVoted` when any of the caller's rows is VOTED. */
async function openPollsOf(c: Caller): Promise<GovernanceHome['openPolls']> {
  const rows = await PollVote.findAll({
    where: { societyId: c.societyId, ...(await rollFilter(c)) } as WhereOptions,
    attributes: ['pollId', 'state'],
  });
  if (!rows.length) return [];
  const voted = new Map<number, boolean>();
  for (const r of rows) voted.set(n(r.pollId), (voted.get(n(r.pollId)) ?? false) || r.state === 'VOTED');
  const polls = await Poll.findAll({
    where: { societyId: c.societyId, id: [...voted.keys()], status: 'OPEN' },
    order: [
      ['closesAt', 'ASC'],
      ['id', 'ASC'],
    ],
    limit: MAX,
  });
  return polls.map(p => ({
    id: n(p.id),
    title: p.title,
    closesAt: iso(p.closesAt),
    hasVoted: voted.get(n(p.id)) ?? false,
  }));
}

/**
 * The caller's election: the unfinished one they are on the roll of; else one declared in the last 30 days. DRAFT and CANCELLED elections
 * never show. `canVote`: POLLING, inside the window, and an ELIGIBLE row the caller may cast for.
 */
async function electionOf(c: Caller): Promise<GovernanceHome['election']> {
  const at = now();
  const since = new Date(at.getTime() - DECLARED_DAYS * 86_400_000);
  const list = await Election.findAll({
    where: {
      societyId: c.societyId,
      [Op.or]: [
        { status: { [Op.notIn]: ['DRAFT', ...FINISHED_ELECTION_STATUSES] } },
        { status: 'RESULTS_DECLARED', resultsDeclaredAt: { [Op.gte]: since } },
      ],
    } as WhereOptions,
    order: [['id', 'DESC']],
  });
  const ordered = [
    ...list.filter(e => e.status !== 'RESULTS_DECLARED'),
    ...list.filter(e => e.status === 'RESULTS_DECLARED'),
  ];
  if (!ordered.length) return null;
  const filter = await rollFilter(c);
  for (const e of ordered) {
    const rows = await ElectionVote.findAll({
      where: { societyId: c.societyId, electionId: e.id, ...filter } as WhereOptions,
      attributes: ['state'],
    });
    if (!rows.length) continue;
    const polling =
      e.status === 'POLLING' && at >= new Date(e.pollingOpensAt) && at < new Date(e.pollingClosesAt);
    return {
      id: n(e.id),
      title: e.title,
      status: e.status,
      nextDeadlineAt: nextDeadlineOf(e, at),
      canVote: polling && rows.some(r => r.state === 'ELIGIBLE'),
      hasVoted: rows.some(r => r.state === 'VOTED'),
    };
  }
  return null;
}

/**
 * Latest resolutions of meetings whose minutes are APPROVED and visible to the caller (BR-22-38): every such meeting when
 * `governance.minutesVisibleToMembers` is on, else only meetings the caller was invited to. Text cut to 140 characters.
 */
async function latestResolutionsOf(c: Caller): Promise<GovernanceHome['latestResolutions']> {
  const visibleToMembers = (await governanceSettings(c.societyId)).minutesVisibleToMembers;
  const rows = await selectRows<{
    resolutionNo: string;
    text: string;
    status: GovernanceHome['latestResolutions'][number]['status'];
    decidedAt: Date | string;
  }>(
    `SELECT r.resolutionNo, r.text, r.status, r.decidedAt
       FROM resolutions r
       JOIN meetings m ON m.id = r.meetingId AND m.societyId = r.societyId AND m.deletedAt IS NULL
      WHERE r.societyId = :societyId AND m.minutesStatus = 'APPROVED'
        ${visibleToMembers ? '' : 'AND EXISTS (SELECT 1 FROM meeting_attendees a WHERE a.meetingId = m.id AND a.userId = :userId)'}
      ORDER BY r.decidedAt DESC, r.id DESC
      LIMIT ${MAX}`,
    { societyId: c.societyId, userId: c.userId },
  );
  return rows.map(r => ({
    resolutionNo: r.resolutionNo,
    text: r.text.length > TEXT_MAX ? r.text.slice(0, TEXT_MAX) : r.text,
    status: r.status,
    decidedAt: iso(r.decidedAt)!,
  }));
}

/** Open action items the caller owns, earliest due first; `overdue` when the due date is before today (society time). */
async function myActionItemsOf(c: Caller): Promise<GovernanceHome['myActionItems']> {
  const items = await AgendaItem.findAll({
    where: {
      societyId: c.societyId,
      kind: 'ACTION',
      ownerUserId: c.userId,
      actionStatus: ['OPEN', 'IN_PROGRESS'],
    },
    order: [
      ['dueDate', 'ASC'],
      ['id', 'ASC'],
    ],
    limit: MAX,
  });
  return items.map(i => {
    const dueDate = String(i.dueDate).slice(0, 10);
    return {
      id: n(i.id),
      title: i.title,
      dueDate,
      actionStatus: i.actionStatus!,
      overdue: dueDate < c.today,
    };
  });
}

/** The block readers (an object so tests can make one fail and prove the others still answer). */
export const homeBlocks = {
  upcomingMeetings: upcomingMeetingsOf,
  openPolls: openPollsOf,
  election: electionOf,
  latestResolutions: latestResolutionsOf,
  myActionItems: myActionItemsOf,
};
