import { Op } from 'sequelize';
import type { z } from 'zod';
import { now, nowMs } from '../../lib/clock';
import { emitToRoom } from '../../lib/realtime';
import { Election, ElectionCandidate, ElectionVote } from '../../models';
import type { Ctx } from '../../types/context';
import { AUDIT, ENTITY, ERR, ROOM, RT } from './governance.constants';
import {
  assertRecentAuth,
  auditGov,
  conflict,
  electionNotFound,
  execRows,
  findRow,
  forbidden,
  governanceSettings,
  govTx,
  invalidState,
  lockRow,
  societyIdOf,
  todayOf,
  unprocessable,
  userIdOf,
} from './governance.shared';
import { governancePorts } from './governance.ports';
import { ballotProblems, nextDeadlineOf, roundCastAt } from './governance.rules';
import { assertTransition } from './governance.state';
import type * as s from './governance.elections.validation';
import type {
  CandidateView,
  ElectionDetail,
  ElectionListItem,
  ElectionTally,
  Page,
} from './governance.types';
import {
  callerRows,
  contestedOf,
  iso,
  rowOfUser,
  sponsorsOf,
  tallyOf,
  toCandidates,
  toDetail,
  toListItem,
  toMyRow,
  userNames,
  type MyElectionRow,
} from './governance.elections.views';

/**
 * Part 22.4 resident side: my elections, the secret ballot (BR-22-64, BR-22-73..79, BR-22-81) and election proxies (BR-22-72).
 *
 * Ballot secrecy: the roll row gets the state, the rounded cast time, the caster and the channel; the choice only increments candidate
 * counters and `blankBallots` in raw UPDATEs that never log (`execRows`). Nothing returned, audited, emitted or logged holds the choice.
 */
type I<T extends z.ZodTypeAny> = z.infer<T>;
const n = (v: unknown) => Number(v);

export interface MyElectionView {
  election: Omit<ElectionDetail, 'rollHash'>;
  myRow: MyElectionRow;
  hasVoted: boolean;
  canVote: boolean;
  /** Ballot needs re-auth now (`formalVoteReauth` and no recent authentication). */
  needsReauth: boolean;
  candidates: CandidateView[];
  mySponsorRequests: {
    candidateId: number;
    candidateName: string;
    seatCategoryKey: string;
    seatCategoryLabel: string;
    role: 'PROPOSER' | 'SECONDER';
    consent: string;
  }[];
  myNomination: CandidateView | null;
  results: ElectionTally | null;
}

/** `GET /me/elections` row (README 3.4, coordinator request): list item + the full timeline + the next stage boundary. */
export type MyElectionListItem = ElectionListItem & {
  nominationsOpenAt: string;
  nominationsCloseAt: string;
  scrutinyEndsAt: string;
  withdrawalDeadlineAt: string;
  nextDeadlineAt: string | null;
  hasVoted: boolean;
  canVote: boolean;
};
/** `YYYY-MM-DD HH:mm:ss.SSS` in UTC for raw queries. */
const utcSql = (d: Date): string => d.toISOString().replace('T', ' ').replace('Z', '');

const pollingNow = (e: Election) => {
  const at = now();
  return e.status === 'POLLING' && at >= new Date(e.pollingOpensAt) && at < new Date(e.pollingClosesAt);
};

/** "Elections I am on the roll of" (8.1): any roll row the caller may cast for, any state; never a DRAFT. */
export async function myElections(
  ctx: Ctx,
  q: I<typeof s.myElectionList>,
): Promise<Page<MyElectionListItem>> {
  const list = await Election.findAll({
    where: { societyId: societyIdOf(ctx), status: { [Op.ne]: 'DRAFT' } },
    order: [
      ['pollingOpensAt', q.sortOrder === 'asc' ? 'ASC' : 'DESC'],
      ['id', 'DESC'],
    ],
  });
  const mine: { e: Election; hasVoted: boolean; canVote: boolean }[] = [];
  for (const e of list) {
    const rows = await callerRows(ctx, n(e.id));
    if (!rows.length) continue;
    mine.push({
      e,
      hasVoted: rows.some(r => r.state === 'VOTED'),
      canVote: pollingNow(e) && rows.some(r => r.state === 'ELIGIBLE'),
    });
  }
  const page = mine.slice((q.page - 1) * q.limit, q.page * q.limit);
  const names = await userNames(page.map(x => x.e.returningOfficerUserId));
  return {
    data: page.map(x => ({
      ...toListItem(x.e, names),
      nominationsOpenAt: iso(x.e.nominationsOpenAt)!,
      nominationsCloseAt: iso(x.e.nominationsCloseAt)!,
      scrutinyEndsAt: iso(x.e.scrutinyEndsAt)!,
      withdrawalDeadlineAt: iso(x.e.withdrawalDeadlineAt)!,
      nextDeadlineAt: nextDeadlineOf(x.e, now()),
      hasVoted: x.hasVoted,
      canVote: x.canVote,
    })),
    pagination: {
      page: q.page,
      limit: q.limit,
      total: mine.length,
      totalPages: Math.ceil(mine.length / q.limit),
    },
  };
}

async function needsReauth(ctx: Ctx): Promise<boolean> {
  if (!(await governanceSettings(societyIdOf(ctx))).formalVoteReauth) return false;
  try {
    await assertRecentAuth(ctx);
    return false;
  } catch {
    return true;
  }
}

export async function myElection(ctx: Ctx, id: number): Promise<MyElectionView> {
  const e = await findRow(Election, societyIdOf(ctx), id, electionNotFound);
  if (e.status === 'DRAFT') throw electionNotFound();
  const rows = await callerRows(ctx, n(e.id));
  if (!rows.length) throw electionNotFound();
  const me = userIdOf(ctx)!;
  const declared = e.status === 'RESULTS_DECLARED';
  const all = await ElectionCandidate.findAll({
    where: { electionId: e.id },
    order: [
      ['candidateName', 'ASC'],
      ['id', 'ASC'],
    ],
  });
  const shown = all.filter(c => (declared ? ['ELECTED', 'NOT_ELECTED'] : ['ACCEPTED']).includes(c.status));
  const mine = all.filter(c => n(c.userId) === me).sort((a, b) => n(b.id) - n(a.id))[0] ?? null;
  const label = (key: string) => e.seatCategories.find(c => c.key === key)?.label ?? key;
  const requests: MyElectionView['mySponsorRequests'] = [];
  for (const c of all) {
    const sp = sponsorsOf(c);
    if (!sp || !['SUBMITTED', 'ACCEPTED', 'ELECTED', 'NOT_ELECTED'].includes(c.status)) continue;
    for (const [role, uid, consent] of [
      ['PROPOSER', sp.proposerUserId, c.proposerConsent],
      ['SECONDER', sp.seconderUserId, c.seconderConsent],
    ] as const)
      if (uid === me)
        requests.push({
          candidateId: n(c.id),
          candidateName: c.candidateName,
          seatCategoryKey: c.seatCategoryKey,
          seatCategoryLabel: label(c.seatCategoryKey),
          role,
          consent,
        });
  }
  const { rollHash: _hidden, ...election } = await toDetail(ctx, e);
  const myRow = rows[0]!;
  return {
    election,
    myRow: toMyRow(myRow),
    hasVoted: rows.some(r => r.state === 'VOTED'),
    canVote: pollingNow(e) && rows.some(r => r.state === 'ELIGIBLE'),
    needsReauth: await needsReauth(ctx),
    candidates: await toCandidates(ctx, e, shown, { full: false }),
    mySponsorRequests: requests,
    myNomination: mine ? ((await toCandidates(ctx, e, [mine], { full: true }))[0] ?? null) : null,
    results: declared ? await tallyOf(e) : null,
  };
}

// ------------------------------------------------------------------ ballot (BR-22-75)
const lastTurnout = new Map<number, number>();
/** `governance.election.turnout` at most once a second per election (9.4); counts only. */
function emitTurnout(electionId: number, ballotsCast: number, eligibleCount: number): void {
  const at = nowMs();
  if (at - (lastTurnout.get(electionId) ?? 0) < 1000) return;
  lastTurnout.set(electionId, at);
  emitToRoom(ROOM.election(electionId), RT.electionTurnout, { electionId, ballotsCast, eligibleCount });
}

export async function castElectionBallot(
  ctx: Ctx,
  id: number,
  body: I<typeof s.ballot>,
): Promise<{ cast: true; castAt: string }> {
  const societyId = societyIdOf(ctx);
  const me = userIdOf(ctx)!;
  if ((await governanceSettings(societyId)).formalVoteReauth) await assertRecentAuth(ctx);
  return govTx(async t => {
    // BR-22-75 (1): the election row locked FOR UPDATE (README deviation: serialises ballots of one election instead of FOR SHARE, so two
    // ballots never deadlock on the ballotsCast update; the advance job waits for in-flight ballots either way)
    const e = await lockRow(Election, societyId, id, t, electionNotFound);
    if (e.status === 'DRAFT') throw electionNotFound();
    if (!pollingNow(e)) throw conflict(ERR.electionNotPolling, 'Voting is not open for this election');
    // (3)-(4): the roll row, and whether the caller may cast for it (BR-22-45, BR-22-72)
    let row: ElectionVote;
    let channel: 'SELF' | 'PROXY' = 'SELF';
    let behalfOf: number | null = null;
    if (body.onBehalfOfVoteId) {
      const r = await ElectionVote.findOne({
        where: { id: body.onBehalfOfVoteId, societyId, electionId: e.id },
        transaction: t,
        lock: t.LOCK.UPDATE,
      });
      const holder = r?.proxyHolderVoterId
        ? await ElectionVote.findByPk(r.proxyHolderVoterId, { transaction: t })
        : null;
      const myRows = holder ? await callerRows(ctx, n(e.id), t) : [];
      if (!r || !holder || r.proxyStatus !== 'VERIFIED' || !myRows.some(m => n(m.id) === n(holder.id)))
        throw forbidden(ERR.electionNotEligible, 'You do not hold a verified proxy for this voter');
      row = r;
      channel = 'PROXY';
      behalfOf = n(holder.id);
    } else {
      const rows = await callerRows(ctx, n(e.id), t, true);
      if (!rows.length)
        throw forbidden(ERR.electionNotEligible, 'You are not on the voter roll of this election');
      row = rows[0]!;
    }
    if (row.state === 'VOTED')
      throw conflict(ERR.electionAlreadyVoted, 'A ballot has already been cast for this vote');
    if (row.state !== 'ELIGIBLE')
      throw forbidden(ERR.electionNotEligible, 'You are not eligible to vote in this election');
    // (5): the choice
    const accepted = await ElectionCandidate.findAll({
      where: { electionId: e.id, status: 'ACCEPTED' },
      attributes: ['id', 'seatCategoryKey', 'candidateName', 'status', 'voteCount'],
      transaction: t,
      logging: false,
    });
    const contested = new Map(
      contestedOf(e, accepted).map(c => [
        c.cat.key,
        { seats: c.cat.seats, candidateIds: new Set(c.candidates.map(x => n(x.id))) },
      ]),
    );
    const problems = ballotProblems(body.choices, contested);
    if (problems.length)
      throw unprocessable(ERR.electionBallotInvalid, 'This ballot is not valid', 'choices');
    const chosen = body.choices.flatMap(c => c.candidateIds);
    // (6): the roll row ELIGIBLE → VOTED (conditional update, BR-22-73)
    const castAt = roundCastAt(now(), true);
    const voidProxy = channel === 'SELF' && ['PENDING_VERIFICATION', 'VERIFIED'].includes(row.proxyStatus);
    const changed = await execRows(
      `UPDATE election_votes SET state = 'VOTED', castAt = :castAt, castByUserId = :me, castChannel = :channel,
              onBehalfOfVoterId = :behalfOf, proxyStatus = IF(:voidProxy, 'VOID', proxyStatus), version = version + 1,
              updatedBy = :me, updatedAt = :at
        WHERE id = :id AND state = 'ELIGIBLE'`,
      // UTC strings: a JS Date in a raw query is written in local time on this stack; updatedAt keeps the rounded time too (no exact
      // cast time anywhere on a secret ballot, BR-22-75)
      {
        castAt: utcSql(castAt),
        me,
        channel,
        behalfOf,
        voidProxy: voidProxy ? 1 : 0,
        id: row.id,
        at: utcSql(castAt),
      },
      t,
    );
    if (changed !== 1)
      throw conflict(ERR.electionAlreadyVoted, 'A ballot has already been cast for this vote');
    // (7)-(8): counters only (never logged); a blank ballot counts for turnout and blankBallots
    if (chosen.length)
      await execRows(
        'UPDATE election_candidates SET voteCount = voteCount + 1 WHERE electionId = :electionId AND id IN (:ids)',
        { electionId: e.id, ids: chosen },
        t,
      );
    await execRows(
      'UPDATE elections SET ballotsCast = ballotsCast + 1, blankBallots = blankBallots + :blank WHERE id = :id',
      { blank: chosen.length ? 0 : 1, id: e.id },
      t,
    );
    // (9): audit without the choice (BR-22-79)
    await auditGov(ctx, t, {
      action: AUDIT.electionBallotCast,
      entityType: ENTITY.electionVote,
      entityId: n(row.id),
      before: { state: 'ELIGIBLE' },
      after: { state: 'VOTED', channel },
    });
    if (voidProxy)
      await auditGov(ctx, t, {
        action: AUDIT.proxyVoided,
        entityType: ENTITY.electionVote,
        entityId: n(row.id),
        before: { proxyStatus: row.proxyStatus },
        after: { proxyStatus: 'VOID' },
        reason: 'The voter voted in person',
      });
    const ballotsCast = n(e.ballotsCast) + 1;
    const eligibleCount = n(e.eligibleCount);
    t.afterCommit(() => emitTurnout(n(e.id), ballotsCast, eligibleCount));
    return { cast: true as const, castAt: iso(castAt)! };
  });
}

// ------------------------------------------------------------------ proxies (BR-22-72 with BR-22-21 limits)
export async function appointElectionProxy(
  ctx: Ctx,
  id: number,
  body: { holderUserId: number; proxyFileId?: number },
): Promise<MyElectionRow> {
  const societyId = societyIdOf(ctx);
  const settings = await governanceSettings(societyId);
  return govTx(async t => {
    const e = await lockRow(Election, societyId, id, t, electionNotFound);
    if (e.status === 'DRAFT') throw electionNotFound();
    const rows = await callerRows(ctx, n(e.id), t, true);
    if (!rows.length) throw electionNotFound();
    if (!e.proxyAllowed) throw unprocessable(ERR.proxyNotAllowed, 'Proxies are not allowed in this election');
    if (!['ANNOUNCED', 'NOMINATIONS_OPEN', 'SCRUTINY', 'WITHDRAWAL'].includes(e.status))
      throw unprocessable(ERR.proxyDeadlinePassed, 'Proxies can no longer be appointed for this election');
    if (now().getTime() > new Date(e.pollingOpensAt).getTime() - settings.proxyDeadlineHours * 3_600_000)
      throw unprocessable(
        ERR.proxyDeadlinePassed,
        `A proxy must be appointed ${settings.proxyDeadlineHours} hours before voting opens`,
      );
    const row = rows[0]!;
    if (row.state !== 'ELIGIBLE')
      throw forbidden(ERR.electionNotEligible, 'You are not eligible to vote in this election');
    if (body.holderUserId === userIdOf(ctx))
      throw unprocessable(ERR.proxySelf, 'You cannot appoint yourself', 'holderUserId');
    if (['PENDING_VERIFICATION', 'VERIFIED'].includes(row.proxyStatus))
      throw conflict(ERR.proxyAlreadyExists, 'You already have a proxy for this election; withdraw it first');
    const holder = await rowOfUser(societyId, e, body.holderUserId, todayOf(ctx), t);
    if (
      !holder ||
      holder.state !== 'ELIGIBLE' ||
      n(holder.id) === n(row.id) ||
      n(holder.unitId) === n(row.unitId)
    )
      throw unprocessable(
        ERR.proxyHolderInvalid,
        'The proxy holder must be an eligible voter of another flat',
        'holderUserId',
      );
    await ElectionVote.findOne({ where: { id: holder.id }, transaction: t, lock: t.LOCK.UPDATE });
    const held = await ElectionVote.count({
      where: {
        electionId: e.id,
        proxyHolderVoterId: holder.id,
        proxyStatus: ['PENDING_VERIFICATION', 'VERIFIED'],
      },
      transaction: t,
    });
    if (held >= settings.proxyMaxPerHolder)
      throw unprocessable(
        ERR.proxyLimitReached,
        'This person already holds the most proxies allowed',
        'holderUserId',
      );
    assertTransition('proxy', row.proxyStatus, 'PENDING_VERIFICATION');
    const before = { proxyStatus: row.proxyStatus };
    row.set({
      proxyStatus: 'PENDING_VERIFICATION',
      proxyHolderVoterId: n(holder.id),
      proxyFileId: body.proxyFileId ?? null,
      proxySubmittedAt: now(),
      proxyVerifiedAt: null,
      proxyVerifiedBy: null,
      proxyRejectReason: null,
      version: n(row.version) + 1,
      updatedBy: userIdOf(ctx),
    } as never);
    await row.save({ transaction: t });
    if (body.proxyFileId)
      await governancePorts().files.link(
        ctx,
        [body.proxyFileId],
        'election_vote',
        n(row.id),
        t,
        'proxyFileId',
      );
    await auditGov(ctx, t, {
      action: AUDIT.proxySubmitted,
      entityType: ENTITY.electionVote,
      entityId: n(row.id),
      entityLabel: row.voterKey,
      before,
      after: { proxyStatus: 'PENDING_VERIFICATION', proxyHolderVoterId: n(holder.id) },
    });
    return toMyRow(row);
  });
}

export async function withdrawElectionProxy(ctx: Ctx, id: number): Promise<MyElectionRow> {
  const societyId = societyIdOf(ctx);
  return govTx(async t => {
    const e = await lockRow(Election, societyId, id, t, electionNotFound);
    if (e.status === 'DRAFT') throw electionNotFound();
    const rows = await callerRows(ctx, n(e.id), t, true);
    if (!rows.length) throw electionNotFound();
    const row = rows.find(r => ['PENDING_VERIFICATION', 'VERIFIED'].includes(r.proxyStatus));
    if (!row) throw invalidState('You have no open proxy in this election');
    if (row.state === 'VOTED') throw invalidState('The ballot has already been cast');
    const before = { proxyStatus: row.proxyStatus };
    row.set({ proxyStatus: 'VOID', version: n(row.version) + 1, updatedBy: userIdOf(ctx) } as never);
    await row.save({ transaction: t });
    await auditGov(ctx, t, {
      action: AUDIT.proxyVoided,
      entityType: ENTITY.electionVote,
      entityId: n(row.id),
      entityLabel: row.voterKey,
      before,
      after: { proxyStatus: 'VOID' },
      reason: 'Withdrawn by the voter',
    });
    return toMyRow(row);
  });
}
