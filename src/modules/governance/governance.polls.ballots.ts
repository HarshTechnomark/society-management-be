import { QueryTypes, type Transaction } from 'sequelize';
import type { z } from 'zod';
import { sequelize, Poll, Unit } from '../../models';
import { now, nowMs } from '../../lib/clock';
import { ValidationError } from '../../utils/errors';
import type { Ctx } from '../../types/context';
import { committee } from '../committee/committee.public';
import { AUDIT, ENTITY, ERR, ROOM, RT, type RollState } from './governance.constants';
import { governancePorts } from './governance.ports';
import { myVoterUnits } from './governance.roll';
import { resultsVisible, roundCastAt } from './governance.rules';
import {
  assertRecentAuth,
  auditGov,
  conflict,
  emitAfterCommit,
  forbidden,
  governanceSettings,
  govTx,
  invalidState,
  pollNotFound,
  societyIdOf,
  todayOf,
  unprocessable,
  userIdOf,
} from './governance.shared';
import {
  detailOf,
  iso,
  isSecret,
  listItemOf,
  optionsOf,
  proxyFieldsOf,
  resultsOf,
  rollRows,
} from './governance.polls.core';
import type * as s from './governance.polls.validation';
import type { GovernanceSettings, MyPollView, Page, PollListItem } from './governance.types';

/**
 * Part 22.3 resident side: my polls, my poll, the ballot (BR-22-73..79) and poll proxies (6.3, same limits as BR-22-21 / BR-22-72).
 *
 * Ballot secrecy: every query here runs with `logging: false`; the response is `{ cast, castAt }`; the audit row holds the state change and
 * channel only; a secret ballot (anonymous or formal) stores no choice; `castAt` AND `updatedAt` of the roll row are rounded (BR-22-75), so
 * the row never carries the exact time. Lock order (governance.shared): poll → poll option → roll row. The ballot takes the poll row
 * `FOR UPDATE` rather than the spec's `FOR SHARE`: every ballot also updates `polls.ballotsCast`, and two `FOR SHARE` holders upgrading to
 * a write lock deadlock each other; the close job still waits for in-flight ballots (README 22.3 note).
 */
type I<T extends z.ZodTypeAny> = z.infer<T>;
export type MyPollListItem = Omit<PollListItem, 'eligibleCount' | 'ballotsCast'> & {
  eligibleCount: number | null;
  ballotsCast: number | null;
  hasVoted: boolean;
  canVote: boolean;
};

/** Raw queries of this file: never logged (BR-22-76). */
const sel = <T extends object>(sql: string, replacements: Record<string, unknown>, t?: Transaction) =>
  sequelize.query<T>(sql, { replacements, type: QueryTypes.SELECT, transaction: t, logging: false });
const exec = async (sql: string, replacements: Record<string, unknown>, t: Transaction): Promise<number> => {
  const [res] = (await sequelize.query(sql, { replacements, transaction: t, logging: false })) as unknown as [
    { affectedRows?: number },
  ];
  return Number(res?.affectedRows ?? 0);
};
const bool = (v: unknown) => v === true || v === 1 || v === '1';
/** DATETIME(3) literal in UTC for raw replacements (the raw escaper would format a Date in the server's local zone). */
const dbTime = (d: Date): string => d.toISOString().slice(0, 23).replace('T', ' ');

// ------------------------------------------------------------------ who may cast for which row (BR-22-45)
interface Mine {
  userId: number;
  units: { unitId: number; relation: 'OWNER' | 'CO_OWNER' | 'TENANT' }[];
}
async function mineOf(ctx: Ctx, userId = userIdOf(ctx)!, t?: Transaction): Promise<Mine> {
  return { userId, units: await myVoterUnits(societyIdOf(ctx), userId, todayOf(ctx), t) };
}
const keysOf = (m: Mine): string[] => [`P${m.userId}`, ...new Set(m.units.map(u => `U${u.unitId}`))];
/** MEMBER / COMMITTEE row: the person; UNIT row: an OWNER / CO_OWNER link now, or a TENANT link when the row is TENANT. */
function castable(row: { voterKey: string; eligibleAs: string }, m: Mine): boolean {
  if (row.voterKey.startsWith('P')) return row.voterKey === `P${m.userId}`;
  const unitId = Number(row.voterKey.slice(1));
  return m.units.some(u => u.unitId === unitId && (u.relation !== 'TENANT' || row.eligibleAs === 'TENANT'));
}
interface RowLite {
  id: number | string;
  pollId: number | string;
  voterKey: string;
  eligibleAs: string;
  state: RollState;
  castByUserId: number | string | null;
}
const RANK: Record<string, number> = { ELIGIBLE: 0, VOTED: 1, INELIGIBLE: 2, REMOVED: 3 };
/** The caller's row of a poll: ELIGIBLE first, then VOTED, then the rest (lowest id breaks ties). */
const bestOf = <T extends RowLite>(rows: T[]): T | undefined =>
  [...rows].sort((a, b) => RANK[a.state]! - RANK[b.state]! || Number(a.id) - Number(b.id))[0];

/** SCHEDULED polls (roll not frozen yet): would the caller be on the roll by the audience rule (BR-22-44)? */
async function inAudience(
  p: Poll,
  m: Mine,
  st: GovernanceSettings,
  seated: () => Promise<number[]>,
): Promise<boolean> {
  if (p.audience === 'COMMITTEE') return (await seated()).includes(m.userId);
  let units = m.units.filter(
    u => u.relation !== 'TENANT' || (p.audience === 'RESIDENTS' && st.tenantsMayVote),
  );
  if (p.buildingIds?.length && units.length) {
    const inside = await Unit.findAll({
      where: { id: units.map(u => u.unitId), buildingId: p.buildingIds },
      attributes: ['id'],
      logging: false,
    });
    const ok = new Set(inside.map(u => Number(u.id)));
    units = units.filter(u => ok.has(u.unitId));
  }
  return units.length > 0;
}
const inWindow = (p: { status: string; opensAt: Date | null; closesAt: Date | null }) =>
  p.status === 'OPEN' &&
  !!p.opensAt &&
  !!p.closesAt &&
  new Date(p.opensAt).getTime() <= nowMs() &&
  nowMs() < new Date(p.closesAt).getTime();
const voterSees = (p: Poll, st: GovernanceSettings) =>
  resultsVisible({
    status: p.status,
    resultVisibility: p.resultVisibility,
    resultsPublished: !!p.resultsPublishedAt,
    isAnonymous: bool(p.isAnonymous),
    ballotsCast: Number(p.ballotsCast),
    anonymousMinBallots: st.anonymousMinBallots,
    viewer: 'VOTER',
  });
async function recentAuthMissing(ctx: Ctx): Promise<boolean> {
  try {
    await assertRecentAuth(ctx);
    return false;
  } catch {
    return true;
  }
}

// ------------------------------------------------------------------ GET /me/polls
const RECENT_CLOSED_DAYS = 90;
export async function myPolls(ctx: Ctx, q: I<typeof s.myPollList>): Promise<Page<MyPollListItem>> {
  const societyId = societyIdOf(ctx);
  const m = await mineOf(ctx);
  const st = await governanceSettings(societyId);
  const since = new Date(nowMs() - RECENT_CLOSED_DAYS * 86_400_000);
  const rows = (
    await sel<RowLite>(
      `SELECT pv.id, pv.pollId, pv.voterKey, pv.eligibleAs, pv.state, pv.castByUserId
         FROM poll_votes pv JOIN polls p ON p.id = pv.pollId AND p.deletedAt IS NULL
        WHERE pv.societyId = :societyId AND pv.voterKey IN (:keys)
          AND (p.status = 'OPEN' OR (p.status IN ('CLOSED','CLOSED_INVALID') AND p.closedAt >= :since))`,
      { societyId, keys: keysOf(m), since: dbTime(since) },
    )
  ).filter(r => castable(r, m));
  const byPoll = new Map<number, RowLite[]>();
  for (const r of rows) byPoll.set(Number(r.pollId), [...(byPoll.get(Number(r.pollId)) ?? []), r]);
  const polls = byPoll.size ? await Poll.findAll({ where: { societyId, id: [...byPoll.keys()] } }) : [];
  let seatedIds: number[] | null = null;
  const seated = async () => (seatedIds ??= await committee.listSeatedUserIds(societyId));
  for (const p of await Poll.findAll({ where: { societyId, status: 'SCHEDULED' } }))
    if (await inAudience(p, m, st, seated)) polls.push(p);
  const wanted = q.status?.length ? new Set<string>(q.status) : null;
  const items = polls
    .filter(p => !wanted || wanted.has(p.status))
    .sort((a, b) => {
      const open = (p: Poll) => (p.status === 'OPEN' ? 0 : p.status === 'SCHEDULED' ? 1 : 2);
      return (
        open(a) - open(b) ||
        new Date(b.opensAt ?? 0).getTime() - new Date(a.opensAt ?? 0).getTime() ||
        b.id - a.id
      );
    })
    .map(p => {
      const mine = bestOf(byPoll.get(Number(p.id)) ?? []);
      const sees = voterSees(p, st);
      const base = listItemOf(p);
      return {
        ...base,
        eligibleCount: sees ? base.eligibleCount : null,
        ballotsCast: sees ? base.ballotsCast : null,
        hasVoted: mine?.state === 'VOTED',
        canVote: !!mine && mine.state === 'ELIGIBLE' && inWindow(p),
      };
    });
  const total = items.length;
  return {
    data: items.slice((q.page - 1) * q.limit, q.page * q.limit),
    pagination: { page: q.page, limit: q.limit, total, totalPages: Math.max(1, Math.ceil(total / q.limit)) },
  };
}

// ------------------------------------------------------------------ GET /me/polls/:id
export async function myPoll(ctx: Ctx, id: number): Promise<MyPollView> {
  const societyId = societyIdOf(ctx);
  const p = await Poll.findOne({ where: { id, societyId } });
  if (!p || p.status === 'DRAFT') throw pollNotFound();
  const m = await mineOf(ctx);
  const st = await governanceSettings(societyId);
  const candidates = p.rollFrozenAt
    ? (
        await sel<RowLite>(
          `SELECT id, pollId, voterKey, eligibleAs, state, castByUserId FROM poll_votes WHERE pollId = :id AND voterKey IN (:keys)`,
          { id, keys: keysOf(m) },
        )
      ).filter(r => castable(r, m))
    : [];
  const mine = bestOf(candidates);
  if (
    !mine &&
    (p.rollFrozenAt || !(await inAudience(p, m, st, () => committee.listSeatedUserIds(societyId))))
  )
    throw pollNotFound();
  const options = await optionsOf(id);
  const [raw] = mine ? await rollRows('pv.id = :rowId', { rowId: Number(mine.id) }) : [];
  const [choice] = mine
    ? await sel<{ choiceOptionIds: number[] | string | null; castByUserId: number | string | null }>(
        `SELECT choiceOptionIds, castByUserId FROM poll_votes WHERE id = :rowId`,
        { rowId: Number(mine.id) },
      )
    : [];
  const ownChoice =
    !isSecret(p) &&
    mine?.state === 'VOTED' &&
    choice &&
    Number(choice.castByUserId) === m.userId &&
    choice.choiceOptionIds
      ? ((typeof choice.choiceOptionIds === 'string'
          ? JSON.parse(choice.choiceOptionIds)
          : choice.choiceOptionIds) as number[])
      : null;
  const held = candidates.length
    ? await sel<{
        id: number | string;
        voterKey: string;
        state: RollState;
        unitLabel: string | null;
        personName: string | null;
      }>(
        `SELECT pv.id, pv.voterKey, pv.state, u.label AS unitLabel, usr.name AS personName
           FROM poll_votes pv LEFT JOIN units u ON u.id = pv.unitId LEFT JOIN users usr ON usr.id = pv.userId
          WHERE pv.pollId = :id AND pv.proxyStatus = 'VERIFIED' AND pv.proxyHolderVoterId IN (:holders) ORDER BY pv.id`,
        { id, holders: candidates.map(r => Number(r.id)) },
      )
    : [];
  const canVote = !!mine && mine.state === 'ELIGIBLE' && inWindow(p);
  const detail = detailOf(p, options);
  const {
    rollHash: _r,
    resultHash: _h,
    integrityStatus: _i,
    eligibleCount: _e,
    ballotsCast: _b,
    ...poll
  } = detail;
  return {
    poll,
    myRow: raw
      ? {
          id: Number(raw.id),
          voterKey: raw.voterKey,
          state: raw.state,
          myIneligibleReason: raw.ineligibleReason ?? (raw.state === 'REMOVED' ? 'REMOVED' : null),
          castAt: iso(raw.castAt),
          ...proxyFieldsOf(raw),
        }
      : null,
    hasVoted: mine?.state === 'VOTED',
    myChoiceOptionIds: ownChoice,
    canVote,
    needsReauth:
      p.pollKind === 'FORMAL' && st.formalVoteReauth && p.status === 'OPEN' && (await recentAuthMissing(ctx)),
    proxyDeadlineAt:
      p.proxyAllowed && p.closesAt
        ? iso(new Date(new Date(p.closesAt).getTime() - st.proxyDeadlineHours * 3_600_000))
        : null,
    heldProxies: held.map(h => ({
      voteId: Number(h.id),
      voterKey: h.voterKey,
      label: h.unitLabel ?? h.personName ?? h.voterKey,
      state: h.state,
    })),
    results: mine && voterSees(p, st) ? resultsOf(p, options) : null,
  };
}

// ------------------------------------------------------------------ POST /me/polls/:id/votes (BR-22-75)
interface PollLite {
  id: number | string;
  title: string;
  status: string;
  opensAt: Date | null;
  closesAt: Date | null;
  pollKind: string;
  isAnonymous: number | boolean;
  allowVoteChange: number | boolean;
  choiceType: 'SINGLE' | 'MULTIPLE';
  minChoices: number;
  maxChoices: number;
  ballotsCast: number | string;
  eligibleCount: number | string;
}
interface RowFull extends RowLite {
  castChannel: 'SELF' | 'PROXY' | null;
  proxyStatus: string;
  proxyHolderVoterId: number | string | null;
  choiceOptionIds: number[] | string | null;
}
const ROW_COLS =
  'id, pollId, voterKey, eligibleAs, state, castByUserId, castChannel, proxyStatus, proxyHolderVoterId, choiceOptionIds';
const lastTurnout = new Map<number, number>();

export async function castPollVote(
  ctx: Ctx,
  id: number,
  b: I<typeof s.ballot>,
): Promise<{ cast: true; castAt: string }> {
  const societyId = societyIdOf(ctx);
  const userId = userIdOf(ctx)!;
  const st = await governanceSettings(societyId);
  const m = await mineOf(ctx);
  return govTx(async t => {
    // (1) the poll, locked (see the file note on FOR UPDATE)
    const [p] = await sel<PollLite>(
      `SELECT id, title, status, opensAt, closesAt, pollKind, isAnonymous, allowVoteChange, choiceType, minChoices, maxChoices, ballotsCast,
              eligibleCount
         FROM polls WHERE id = :id AND societyId = :societyId AND deletedAt IS NULL FOR UPDATE`,
      { id, societyId },
      t,
    );
    if (!p || p.status === 'DRAFT') throw pollNotFound();
    // (3) the roll row(s) of the caller, locked
    let row: RowFull | undefined;
    let channel: 'SELF' | 'PROXY' = 'SELF';
    if (b.onBehalfOfVoteId) {
      const [principal] = await sel<RowFull>(
        `SELECT ${ROW_COLS} FROM poll_votes WHERE id = :vid AND pollId = :id FOR UPDATE`,
        { vid: b.onBehalfOfVoteId, id },
        t,
      );
      if (!principal) throw pollNotFound();
      const [holder] = principal.proxyHolderVoterId
        ? await sel<RowFull>(
            `SELECT ${ROW_COLS} FROM poll_votes WHERE id = :hid`,
            { hid: principal.proxyHolderVoterId },
            t,
          )
        : [];
      if (principal.proxyStatus !== 'VERIFIED' || !holder || !castable(holder, m))
        throw forbidden(ERR.pollNotEligible, 'You do not hold a verified proxy for this voter');
      row = principal;
      channel = 'PROXY';
    } else {
      const mineRows = await sel<RowFull>(
        `SELECT ${ROW_COLS} FROM poll_votes WHERE pollId = :id AND voterKey IN (:keys) ORDER BY id FOR UPDATE`,
        { id, keys: keysOf(m) },
        t,
      );
      if (!mineRows.length) throw pollNotFound();
      row = bestOf(mineRows.filter(r => castable(r, m)));
      if (!row) throw forbidden(ERR.pollNotEligible, 'You cannot vote in this poll');
    }
    // (2) open and inside the window (server time, BR-22-82)
    if (!inWindow(p)) throw conflict(ERR.pollNotOpen, 'This poll is not open for voting');
    const secret = isSecret({ isAnonymous: p.isAnonymous, pollKind: p.pollKind });
    const changeAllowed = !secret && p.pollKind === 'INFORMAL' && bool(p.allowVoteChange);
    // (4) the row may vote
    if (row.state === 'VOTED') {
      const own = channel === 'SELF' && row.castChannel === 'SELF' && Number(row.castByUserId) === userId;
      if (!changeAllowed || !own) {
        if (b.change)
          throw conflict(ERR.pollVoteChangeNotAllowed, 'This poll does not allow changing a vote');
        throw conflict(ERR.pollAlreadyVoted, 'A vote has already been cast for this roll entry');
      }
    } else if (row.state !== 'ELIGIBLE')
      throw forbidden(ERR.pollNotEligible, 'You are not eligible to vote in this poll');
    if (p.pollKind === 'FORMAL' && st.formalVoteReauth) await assertRecentAuth(ctx);
    // (5) the choice
    const options = await sel<{ id: number | string; isAbstain: number | boolean }>(
      `SELECT id, isAbstain FROM poll_options WHERE pollId = :id`,
      { id },
      t,
    );
    const known = new Map(options.map(o => [Number(o.id), bool(o.isAbstain)]));
    const chosen = [...b.optionIds].sort((x, y) => x - y);
    const bad = (message: string) => new ValidationError([{ field: 'optionIds', message }]);
    if (chosen.some(o => !known.has(o))) throw bad('An option is not part of this poll');
    if (chosen.length < Number(p.minChoices) || chosen.length > Number(p.maxChoices))
      throw bad(
        p.choiceType === 'SINGLE'
          ? 'Choose exactly one option'
          : `Choose ${p.minChoices} to ${p.maxChoices} options`,
      );
    if (chosen.length > 1 && chosen.some(o => known.get(o)))
      throw bad('Abstain cannot be combined with another option');
    const at = roundCastAt(now(), secret);
    if (row.state === 'VOTED') {
      // BR-22-50: named informal poll with vote change; counters corrected in the same transaction
      const old = (
        typeof row.choiceOptionIds === 'string' ? JSON.parse(row.choiceOptionIds) : row.choiceOptionIds
      ) as number[];
      const n = await exec(
        `UPDATE poll_votes SET choiceOptionIds = :choice, castAt = :at, version = version + 1, updatedBy = :userId, updatedAt = :at
          WHERE id = :rid AND state = 'VOTED'`,
        { choice: JSON.stringify(chosen), at: dbTime(at), userId, rid: Number(row.id) },
        t,
      );
      if (n !== 1) throw conflict(ERR.pollAlreadyVoted, 'A vote has already been cast for this roll entry');
      if (old?.length)
        await exec(
          `UPDATE poll_options SET voteCount = voteCount - 1 WHERE pollId = :id AND id IN (:ids)`,
          { id, ids: old },
          t,
        );
      await exec(
        `UPDATE poll_options SET voteCount = voteCount + 1 WHERE pollId = :id AND id IN (:ids)`,
        { id, ids: chosen },
        t,
      );
      await auditGov(ctx, t, {
        action: AUDIT.pollVoteChanged,
        entityType: ENTITY.pollVote,
        entityId: Number(row.id),
        before: { state: 'VOTED' },
        after: { state: 'VOTED', channel },
      });
      return { cast: true as const, castAt: at.toISOString() };
    }
    // (6) the roll row: ELIGIBLE → VOTED (BR-22-73); a self vote voids an open proxy (6.3); updatedAt is the rounded time too
    const voidProxy =
      channel === 'SELF' && (row.proxyStatus === 'PENDING_VERIFICATION' || row.proxyStatus === 'VERIFIED');
    const n = await exec(
      `UPDATE poll_votes
          SET state = 'VOTED', castAt = :at, castByUserId = :userId, userId = COALESCE(userId, :userId), castChannel = :channel,
              onBehalfOfVoterId = :behalf, choiceOptionIds = :choice, proxyStatus = IF(:voidProxy, 'VOID', proxyStatus),
              version = version + 1, updatedBy = :userId, updatedAt = :at
        WHERE id = :rid AND state = 'ELIGIBLE'`,
      {
        at: dbTime(at),
        userId,
        channel,
        behalf: channel === 'PROXY' ? Number(row.id) : null,
        choice: secret ? null : JSON.stringify(chosen),
        voidProxy: voidProxy ? 1 : 0,
        rid: Number(row.id),
      },
      t,
    );
    if (n !== 1) throw conflict(ERR.pollAlreadyVoted, 'A vote has already been cast for this roll entry');
    // (7) counters (raw, `updatedAt` untouched) and (8) ballotsCast
    await exec(
      `UPDATE poll_options SET voteCount = voteCount + 1 WHERE pollId = :id AND id IN (:ids)`,
      { id, ids: chosen },
      t,
    );
    await exec(`UPDATE polls SET ballotsCast = ballotsCast + 1 WHERE id = :id`, { id }, t);
    // (9) audit: state change and channel only (BR-22-79)
    await auditGov(ctx, t, {
      action: AUDIT.pollVoteCast,
      entityType: ENTITY.pollVote,
      entityId: Number(row.id),
      before: { state: 'ELIGIBLE' },
      after: { state: 'VOTED', channel },
    });
    if (voidProxy)
      await auditGov(ctx, t, {
        action: AUDIT.proxyVoided,
        entityType: ENTITY.pollVote,
        entityId: Number(row.id),
        before: { proxyStatus: row.proxyStatus },
        after: { proxyStatus: 'VOID' },
        reason: 'The voter voted in person',
      });
    // realtime turnout at most once a second per poll (9.4), never counters of options
    const ms = nowMs();
    if (ms - (lastTurnout.get(id) ?? 0) >= 1000) {
      lastTurnout.set(id, ms);
      emitAfterCommit(t, ROOM.poll(id), RT.pollTurnout, {
        pollId: id,
        ballotsCast: Number(p.ballotsCast) + 1,
        eligibleCount: Number(p.eligibleCount),
      });
    }
    return { cast: true as const, castAt: at.toISOString() };
  });
}

// ------------------------------------------------------------------ POST, DELETE /me/polls/:id/proxy (6.3)
type MyRow = NonNullable<MyPollView['myRow']>;
async function myRowById(rowId: number, t: Transaction): Promise<MyRow> {
  const [raw] = await rollRows('pv.id = :rowId', { rowId }, '', t);
  return {
    id: Number(raw!.id),
    voterKey: raw!.voterKey,
    state: raw!.state,
    myIneligibleReason: raw!.ineligibleReason ?? null,
    castAt: iso(raw!.castAt),
    ...proxyFieldsOf(raw!),
  };
}
async function lockedPollForProxy(societyId: number, id: number, t: Transaction): Promise<Poll> {
  const p = await Poll.findOne({
    where: { id, societyId },
    transaction: t,
    lock: t.LOCK.UPDATE,
    logging: false,
  });
  if (!p || p.status === 'DRAFT') throw pollNotFound();
  return p;
}
/** The caller's (principal's) castable rows, locked. */
async function principalRows(id: number, m: Mine, t: Transaction): Promise<RowFull[]> {
  const rows = await sel<RowFull>(
    `SELECT ${ROW_COLS} FROM poll_votes WHERE pollId = :id AND voterKey IN (:keys) ORDER BY id FOR UPDATE`,
    { id, keys: keysOf(m) },
    t,
  );
  if (!rows.length) throw pollNotFound();
  return rows.filter(r => castable(r, m));
}

export async function appointPollProxy(
  ctx: Ctx,
  id: number,
  b: { holderUserId: number; proxyFileId?: number },
): Promise<MyRow> {
  const societyId = societyIdOf(ctx);
  const userId = userIdOf(ctx)!;
  const st = await governanceSettings(societyId);
  const m = await mineOf(ctx);
  const hm = await mineOf(ctx, b.holderUserId);
  return govTx(async t => {
    const p = await lockedPollForProxy(societyId, id, t);
    const rows = await principalRows(id, m, t);
    if (!rows.length) throw forbidden(ERR.pollNotEligible, 'You cannot vote in this poll');
    if (p.status !== 'OPEN')
      throw conflict(ERR.pollNotOpen, 'A proxy can be appointed only while the poll is open');
    if (!p.proxyAllowed) throw unprocessable(ERR.proxyNotAllowed, 'Proxies are not allowed in this poll');
    if (nowMs() > new Date(p.closesAt!).getTime() - st.proxyDeadlineHours * 3_600_000)
      throw unprocessable(ERR.proxyDeadlinePassed, 'The deadline to appoint a proxy has passed');
    const principal = bestOf(rows)!;
    if (principal.state === 'VOTED')
      throw conflict(ERR.pollAlreadyVoted, 'A vote has already been cast for this roll entry');
    if (principal.state !== 'ELIGIBLE')
      throw forbidden(ERR.pollNotEligible, 'You are not eligible to vote in this poll');
    if (b.holderUserId === userId)
      throw unprocessable(ERR.proxySelf, 'You cannot appoint yourself', 'holderUserId');
    // the holder: on this roll (ELIGIBLE or VOTED), for a different roll row (another flat / person)
    const holders = (
      await sel<RowFull>(
        `SELECT ${ROW_COLS} FROM poll_votes WHERE pollId = :id AND voterKey IN (:keys) AND state IN ('ELIGIBLE','VOTED')
          ORDER BY id FOR UPDATE`,
        { id, keys: keysOf(hm) },
        t,
      )
    ).filter(r => castable(r, hm) && Number(r.id) !== Number(principal.id));
    const holder = bestOf(holders);
    if (!holder)
      throw unprocessable(
        ERR.proxyHolderInvalid,
        'The proxy holder must be another voter on this roll',
        'holderUserId',
      );
    if (principal.proxyStatus === 'PENDING_VERIFICATION' || principal.proxyStatus === 'VERIFIED')
      throw conflict(ERR.proxyAlreadyExists, 'You already have a proxy for this poll');
    const [held] = await sel<{ n: number | string }>(
      `SELECT COUNT(*) AS n FROM poll_votes WHERE pollId = :id AND proxyHolderVoterId = :hid
          AND proxyStatus IN ('PENDING_VERIFICATION','VERIFIED')`,
      { id, hid: Number(holder.id) },
      t,
    );
    if (Number(held?.n ?? 0) >= st.proxyMaxPerHolder)
      throw unprocessable(
        ERR.proxyLimitReached,
        'This person already holds the most proxies allowed',
        'holderUserId',
      );
    if (b.proxyFileId)
      await governancePorts().files.link(
        ctx,
        [b.proxyFileId],
        'poll_vote',
        Number(principal.id),
        t,
        'proxyFileId',
      );
    await exec(
      `UPDATE poll_votes SET proxyStatus = 'PENDING_VERIFICATION', proxyHolderVoterId = :hid, proxyFileId = :fid,
              proxySubmittedAt = :at, proxyVerifiedAt = NULL, proxyVerifiedBy = NULL, proxyRejectReason = NULL,
              version = version + 1, updatedBy = :userId, updatedAt = :at
        WHERE id = :rid`,
      {
        hid: Number(holder.id),
        fid: b.proxyFileId ?? null,
        at: dbTime(now()),
        userId,
        rid: Number(principal.id),
      },
      t,
    );
    await auditGov(ctx, t, {
      action: AUDIT.proxySubmitted,
      entityType: ENTITY.pollVote,
      entityId: Number(principal.id),
      entityLabel: principal.voterKey,
      before: { proxyStatus: principal.proxyStatus },
      after: {
        proxyStatus: 'PENDING_VERIFICATION',
        proxyHolderVoterId: Number(holder.id),
        proxyFileId: b.proxyFileId ?? null,
      },
    });
    return myRowById(Number(principal.id), t);
  });
}

export async function withdrawPollProxy(ctx: Ctx, id: number): Promise<MyRow> {
  const societyId = societyIdOf(ctx);
  const userId = userIdOf(ctx)!;
  const m = await mineOf(ctx);
  return govTx(async t => {
    const p = await lockedPollForProxy(societyId, id, t);
    const rows = await principalRows(id, m, t);
    const open = rows.find(r => r.proxyStatus === 'PENDING_VERIFICATION' || r.proxyStatus === 'VERIFIED');
    if (!open) throw invalidState('There is no open proxy to withdraw');
    if (p.status !== 'OPEN') throw conflict(ERR.pollNotOpen, 'The poll is not open');
    await exec(
      `UPDATE poll_votes SET proxyStatus = 'VOID', version = version + 1, updatedBy = :userId, updatedAt = :at WHERE id = :rid`,
      { userId, at: dbTime(now()), rid: Number(open.id) },
      t,
    );
    await auditGov(ctx, t, {
      action: AUDIT.proxyVoided,
      entityType: ENTITY.pollVote,
      entityId: Number(open.id),
      entityLabel: open.voterKey,
      before: { proxyStatus: open.proxyStatus },
      after: { proxyStatus: 'VOID' },
      reason: 'Withdrawn by the voter',
    });
    return myRowById(Number(open.id), t);
  });
}
