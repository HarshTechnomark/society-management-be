import type { Transaction } from 'sequelize';
import type { z } from 'zod';
import { now } from '../../lib/clock';
import { enqueueAfterCommit } from '../../lib/queue';
import { Election, ElectionCandidate, ElectionVote, Unit } from '../../models';
import type { Ctx } from '../../types/context';
import type { Recipient } from '../communication/communication.public';
import { committee } from '../committee/committee.public';
import {
  AUDIT,
  ENTITY,
  ERR,
  GOVERNANCE_QUEUE,
  JOB_ID,
  JOBS,
  NOTIFY,
  PERM,
  ROOM,
  RT,
} from './governance.constants';
import {
  auditGov,
  candidateNotFound,
  committeeRules,
  conflict,
  electionNotFound,
  emitAfterCommit,
  governanceSettings,
  govTx,
  invalidState,
  lockRow,
  notOfficer,
  notifyAfterCommit,
  rollEntryNotFound,
  snapshot,
  societyIdOf,
  todayOf,
  tzOf,
  unprocessable,
  userIdOf,
} from './governance.shared';
import { buildRoll } from './governance.roll';
import { drawOfLots, resultHashOf, rollHashOf } from './governance.rules';
import { assertTransition } from './governance.state';
import { addDaysYmd, addYearsYmd, localDateOf } from './governance.time';
import type * as s from './governance.elections.validation';
import type { CandidateView, ElectionDetail, ElectionTally } from './governance.types';
import { candidateEligibility } from './governance.elections.eligibility';
import {
  countCategories,
  electionData,
  systemNotice,
  tallyOf,
  toCandidates,
  toDetail,
  toRollRows,
  type ElectionRollRow,
} from './governance.elections.views';

/**
 * Part 22.4 officer desk (BR-22-61, BR-22-65..70, BR-22-72): only the assigned returning officer (`403 NOT_RETURNING_OFFICER`, README D16).
 * Also the roll writer used by announce.
 */
type I<T extends z.ZodTypeAny> = z.infer<T>;
const n = (v: unknown) => Number(v);

function assertOfficer(ctx: Ctx, e: Election): void {
  if (userIdOf(ctx) !== n(e.returningOfficerUserId)) throw notOfficer();
}
async function officerElection(ctx: Ctx, id: number, t: Transaction): Promise<Election> {
  const e = await lockRow(Election, societyIdOf(ctx), id, t, electionNotFound);
  assertOfficer(ctx, e);
  return e;
}
const PRE_POLLING = ['ANNOUNCED', 'NOMINATIONS_OPEN', 'SCRUTINY', 'WITHDRAWAL'];
/** BR-22-70: roll edits until polling opens (`409 ELECTION_ROLL_LOCKED` after). */
function assertRollOpen(e: Election): void {
  if (
    e.rollFrozenAt ||
    ['POLLING', 'COUNTING', 'RESULTS_DECLARED'].includes(e.status) ||
    now() >= new Date(e.pollingOpensAt)
  )
    throw conflict(ERR.electionRollLocked, 'The voter roll is frozen once polling opens');
  if (!PRE_POLLING.includes(e.status))
    throw invalidState('The voter roll can change only between the announcement and polling');
}
/** Who hears about a roll row: the person (MEMBER basis) or the flat's owners (UNIT basis; anyone on a TENANT row). */
export const rowRecipient = (r: ElectionVote): Recipient =>
  r.voterKey.startsWith('P') && r.userId
    ? n(r.userId)
    : { unitId: n(r.unitId), relation: r.eligibleAs === 'TENANT' ? 'ANY' : 'OWNERS' };

// ------------------------------------------------------------------ roll (BR-22-58, BR-22-70)
async function rollSpec(ctx: Ctx, e: Election) {
  const g = await governanceSettings(societyIdOf(ctx));
  return {
    audience: e.voterRules.audience,
    voteBasis: e.voteBasis,
    tenantsMayVote: g.tenantsMayVote,
    duesCleared: e.voterRules.duesCleared,
    maxDuesPaise: e.voterRules.maxDuesPaise,
    today: todayOf(ctx),
  };
}
/** Current counts and hash of the stored roll (`rollHash` over every row's voter key, BR-22-46). */
export async function rollStats(
  e: Election,
  t: Transaction,
): Promise<{ eligible: number; ineligible: number; rollHash: string }> {
  const rows = await ElectionVote.findAll({
    where: { electionId: e.id },
    attributes: ['voterKey', 'state'],
    transaction: t,
  });
  return {
    eligible: rows.filter(r => r.state === 'ELIGIBLE' || r.state === 'VOTED').length,
    ineligible: rows.filter(r => r.state === 'INELIGIBLE').length,
    rollHash: rollHashOf(rows.map(r => r.voterKey)),
  };
}
/** Announce: build the roll and insert it (the election has no rows yet). */
export async function writeRoll(
  ctx: Ctx,
  e: Election,
  t: Transaction,
): Promise<{ eligible: number; ineligible: number; rollHash: string }> {
  const built = await buildRoll(societyIdOf(ctx), await rollSpec(ctx, e), t);
  const userId = userIdOf(ctx);
  if (built.rows.length)
    await ElectionVote.bulkCreate(
      built.rows.map(r => ({
        societyId: n(e.societyId),
        electionId: n(e.id),
        voterKey: r.voterKey,
        unitId: n(r.unitId),
        userId: r.voterKey.startsWith('P') ? r.userId : null,
        eligibleAs: r.eligibleAs === 'TENANT' ? 'TENANT' : 'OWNER',
        state: r.state,
        ineligibleReason: r.ineligibleReason,
        createdBy: userId,
        updatedBy: userId,
      })) as never,
      { transaction: t },
    );
  return rollStats(e, t);
}

export async function officerRefreshRoll(
  ctx: Ctx,
  id: number,
): Promise<{ eligible: number; ineligible: number; added: number; removed: number; rollHash: string }> {
  return govTx(async t => {
    const e = await officerElection(ctx, id, t);
    assertRollOpen(e);
    const built = await buildRoll(societyIdOf(ctx), await rollSpec(ctx, e), t);
    const current = await ElectionVote.findAll({
      where: { electionId: e.id },
      transaction: t,
      lock: t.LOCK.UPDATE,
    });
    const byKey = new Map(current.map(r => [r.voterKey, r]));
    const builtKeys = new Set(built.rows.map(r => r.voterKey));
    const userId = userIdOf(ctx);
    let added = 0;
    let removed = 0;
    for (const b of built.rows) {
      const r = byKey.get(b.voterKey);
      if (!r) {
        await ElectionVote.create(
          {
            societyId: n(e.societyId),
            electionId: n(e.id),
            voterKey: b.voterKey,
            unitId: n(b.unitId),
            userId: b.voterKey.startsWith('P') ? b.userId : null,
            eligibleAs: b.eligibleAs === 'TENANT' ? 'TENANT' : 'OWNER',
            state: b.state,
            ineligibleReason: b.ineligibleReason,
            createdBy: userId,
            updatedBy: userId,
          } as never,
          { transaction: t },
        );
        added++;
        continue;
      }
      // officer edits (rollNote) are kept; VOTED never changes
      if (r.rollNote || r.state === 'VOTED') continue;
      if (r.state !== b.state || r.ineligibleReason !== b.ineligibleReason) {
        r.set({
          state: b.state,
          ineligibleReason: b.ineligibleReason,
          version: n(r.version) + 1,
          updatedBy: userId,
        } as never);
        await r.save({ transaction: t });
      }
    }
    for (const r of current)
      if (!builtKeys.has(r.voterKey) && r.state !== 'REMOVED' && r.state !== 'VOTED' && !r.rollNote) {
        r.set({
          state: 'REMOVED',
          ineligibleReason: 'OWNERSHIP_ENDED',
          version: n(r.version) + 1,
          updatedBy: userId,
        } as never);
        await r.save({ transaction: t });
        removed++;
      }
    const stats = await rollStats(e, t);
    const before = { rollHash: e.rollHash, eligibleCount: e.eligibleCount };
    e.set({ rollHash: stats.rollHash, eligibleCount: stats.eligible, version: n(e.version) + 1 } as never);
    await e.save({ transaction: t });
    await auditGov(ctx, t, {
      action: AUDIT.electionRollRefreshed,
      entityType: ENTITY.election,
      entityId: n(e.id),
      entityLabel: e.title,
      before,
      after: { rollHash: stats.rollHash, eligibleCount: stats.eligible, added, removed },
    });
    return {
      eligible: stats.eligible,
      ineligible: stats.ineligible,
      added,
      removed,
      rollHash: stats.rollHash,
    };
  });
}

async function afterRollEdit(
  ctx: Ctx,
  e: Election,
  r: ElectionVote,
  t: Transaction,
  action: string,
  before: unknown,
  reason: string,
) {
  const stats = await rollStats(e, t);
  e.set({ rollHash: stats.rollHash, eligibleCount: stats.eligible, version: n(e.version) + 1 } as never);
  await e.save({ transaction: t });
  await auditGov(ctx, t, {
    action: AUDIT.electionRollEdited,
    entityType: ENTITY.electionVote,
    entityId: n(r.id),
    entityLabel: r.voterKey,
    before,
    after: { action, state: r.state, ineligibleReason: r.ineligibleReason },
    reason,
  });
  return (await toRollRows(ctx, [r], t))[0]!;
}

/** `POST /elections/:id/officer/roll` `{ unitId, reason }` (README D23): add a flat (UNIT) or its first owner with a login (MEMBER). */
export async function officerAddRoll(
  ctx: Ctx,
  id: number,
  body: I<typeof s.rollAdd>,
): Promise<ElectionRollRow> {
  const societyId = societyIdOf(ctx);
  return govTx(async t => {
    const e = await officerElection(ctx, id, t);
    assertRollOpen(e);
    const unit = await Unit.findOne({ where: { id: body.unitId, societyId }, transaction: t });
    if (!unit) throw unprocessable(ERR.unitNotFound, 'Flat not found', 'unitId');
    const links = await ElectionVote.sequelize!.query<{
      userId: number | null;
      relation: string;
      canLogin: number;
    }>(
      `SELECT r.userId, ur.relation, ur.canLogin FROM unit_residents ur JOIN residents r ON r.id = ur.residentId AND r.deletedAt IS NULL
        WHERE ur.societyId = :societyId AND ur.unitId = :unitId AND ur.relation IN ('OWNER','CO_OWNER','TENANT')
          AND ur.fromDate <= :today AND (ur.toDate IS NULL OR ur.toDate >= :today) ORDER BY FIELD(ur.relation,'OWNER','CO_OWNER','TENANT'), ur.id`,
      {
        replacements: { societyId, unitId: body.unitId, today: todayOf(ctx) },
        type: 'SELECT' as never,
        transaction: t,
      },
    );
    const eligibleAs = links.some(l => l.relation !== 'TENANT') ? 'OWNER' : links.length ? 'TENANT' : 'OWNER';
    let voterKey = `U${body.unitId}`;
    let userId: number | null = null;
    if (e.voteBasis === 'MEMBER') {
      const keys = new Set(
        (
          await ElectionVote.findAll({
            where: { electionId: e.id },
            attributes: ['voterKey'],
            transaction: t,
          })
        ).map(r => r.voterKey),
      );
      const person = links.find(l => l.userId && Number(l.canLogin) === 1 && !keys.has(`P${l.userId}`));
      if (!person)
        throw unprocessable(
          ERR.validation,
          'No member of this flat with a login is missing from the roll',
          'unitId',
        );
      userId = n(person.userId);
      voterKey = `P${userId}`;
    }
    const exists = await ElectionVote.findOne({ where: { electionId: e.id, voterKey }, transaction: t });
    if (exists) throw invalidState('This flat is already on the roll; restore its entry instead');
    const r = await ElectionVote.create(
      {
        societyId,
        electionId: n(e.id),
        voterKey,
        unitId: body.unitId,
        userId,
        eligibleAs,
        state: 'ELIGIBLE',
        rollNote: body.reason,
        createdBy: userIdOf(ctx),
        updatedBy: userIdOf(ctx),
      } as never,
      { transaction: t },
    );
    return afterRollEdit(ctx, e, r, t, 'ADD', null, body.reason);
  });
}

export async function officerEditRoll(
  ctx: Ctx,
  id: number,
  voteId: number,
  body: I<typeof s.rollEdit>,
): Promise<ElectionRollRow> {
  return govTx(async t => {
    const e = await officerElection(ctx, id, t);
    const r = await lockRow(ElectionVote, societyIdOf(ctx), voteId, t, rollEntryNotFound);
    if (n(r.electionId) !== n(e.id)) throw rollEntryNotFound();
    assertRollOpen(e);
    const before = { state: r.state, ineligibleReason: r.ineligibleReason };
    if (body.action === 'REMOVE') {
      if (r.state !== 'ELIGIBLE' && r.state !== 'INELIGIBLE')
        throw invalidState('Only an eligible or ineligible entry can be removed');
      r.set({ state: 'REMOVED', ineligibleReason: 'OFFICER_REMOVED' } as never);
    } else {
      if (r.state !== 'REMOVED' && r.state !== 'INELIGIBLE')
        throw invalidState('Only a removed or ineligible entry can be restored');
      r.set({ state: 'ELIGIBLE', ineligibleReason: null } as never);
    }
    r.set({ rollNote: body.reason, version: n(r.version) + 1, updatedBy: userIdOf(ctx) } as never);
    await r.save({ transaction: t });
    return afterRollEdit(ctx, e, r, t, body.action, before, body.reason);
  });
}

// ------------------------------------------------------------------ scrutiny (BR-22-61)
export async function officerScrutinise(
  ctx: Ctx,
  id: number,
  candidateId: number,
  body: I<typeof s.scrutinise>,
): Promise<CandidateView> {
  return govTx(async t => {
    const e = await officerElection(ctx, id, t);
    const c = await lockRow(ElectionCandidate, societyIdOf(ctx), candidateId, t, candidateNotFound);
    if (n(c.electionId) !== n(e.id)) throw candidateNotFound();
    if (e.status !== 'SCRUTINY') throw invalidState('Nominations are scrutinised during the scrutiny stage');
    const target = body.decision === 'ACCEPT' ? 'ACCEPTED' : 'REJECTED';
    assertTransition('nomination', c.status, target);
    const before = snapshot(c);
    const at = now();
    if (body.decision === 'ACCEPT') {
      if (c.proposerConsent !== 'CONSENTED' || c.seconderConsent !== 'CONSENTED')
        throw conflict(ERR.nominationConsentPending, 'Both the proposer and the seconder must consent first');
      const check = await candidateEligibility(
        ctx,
        e,
        { userId: n(c.userId), unitId: n(c.unitId), exceptCandidateId: n(c.id) },
        t,
      );
      if (check.reasons.length)
        throw unprocessable(
          ERR.nominationNotEligible,
          'The candidate does not meet the candidate rules',
          'candidate',
          {
            code: check.reasons[0],
            reasons: check.reasons,
          } as never,
        );
      c.set({ eligibilityCheck: { ...(c.eligibilityCheck ?? {}), scrutiny: check } } as never);
    }
    c.set({
      status: target,
      rejectReason: body.decision === 'REJECT' ? body.reason : null,
      scrutinisedAt: at,
      scrutinisedBy: userIdOf(ctx),
      version: n(c.version) + 1,
      updatedBy: userIdOf(ctx),
    } as never);
    await c.save({ transaction: t });
    await auditGov(ctx, t, {
      action: AUDIT.nominationScrutinised,
      entityType: ENTITY.candidate,
      entityId: n(c.id),
      entityLabel: c.candidateName,
      before: { status: before?.status },
      after: { status: c.status, decision: body.decision },
      reason: body.reason ?? null,
    });
    notifyAfterCommit(
      t,
      NOTIFY.nominationDecision,
      [n(c.userId)],
      {
        ...electionData(ctx, e),
        candidateId: n(c.id),
        candidateName: c.candidateName,
        decision: c.status === 'ACCEPTED' ? 'accepted' : 'rejected',
        reason: body.reason ?? '',
        link: `/me/elections/${n(e.id)}/nominations/${n(c.id)}`,
      },
      ctx,
    );
    return (await toCandidates(ctx, e, [c], { full: true }, t))[0]!;
  });
}

// ------------------------------------------------------------------ proxies (BR-22-72)
export async function officerVerifyProxy(
  ctx: Ctx,
  id: number,
  voteId: number,
  body: { decision: 'APPROVE' | 'REJECT'; reason?: string },
): Promise<ElectionRollRow> {
  return govTx(async t => {
    const e = await officerElection(ctx, id, t);
    const r = await lockRow(ElectionVote, societyIdOf(ctx), voteId, t, rollEntryNotFound);
    if (n(r.electionId) !== n(e.id)) throw rollEntryNotFound();
    if (!e.proxyAllowed) throw unprocessable(ERR.proxyNotAllowed, 'Proxies are not allowed in this election');
    if (r.proxyStatus !== 'PENDING_VERIFICATION')
      throw conflict(ERR.proxyNotPending, 'This proxy is already decided');
    const status = body.decision === 'APPROVE' ? 'VERIFIED' : 'REJECTED';
    assertTransition('proxy', r.proxyStatus, status);
    r.set({
      proxyStatus: status,
      proxyVerifiedAt: now(),
      proxyVerifiedBy: userIdOf(ctx),
      proxyRejectReason: body.decision === 'REJECT' ? body.reason : null,
      version: n(r.version) + 1,
      updatedBy: userIdOf(ctx),
    } as never);
    await r.save({ transaction: t });
    await auditGov(ctx, t, {
      action: status === 'VERIFIED' ? AUDIT.proxyVerified : AUDIT.proxyRejected,
      entityType: ENTITY.electionVote,
      entityId: n(r.id),
      entityLabel: r.voterKey,
      before: { proxyStatus: 'PENDING_VERIFICATION' },
      after: { proxyStatus: status },
      reason: body.reason ?? null,
    });
    const holder = r.proxyHolderVoterId
      ? await ElectionVote.findByPk(r.proxyHolderVoterId, { transaction: t })
      : null;
    notifyAfterCommit(
      t,
      NOTIFY.proxyDecision,
      [rowRecipient(r), ...(holder ? [rowRecipient(holder)] : [])],
      {
        kind: 'ELECTION',
        refId: n(e.id),
        title: e.title,
        decision: status,
        reason: body.reason ?? '',
        link: `/me/elections/${n(e.id)}`,
      },
      ctx,
    );
    return (await toRollRows(ctx, [r], t))[0]!;
  });
}

// ------------------------------------------------------------------ count, draw, declare (BR-22-65..67)
export async function officerCount(ctx: Ctx, id: number): Promise<ElectionTally> {
  return govTx(async t => {
    const e = await officerElection(ctx, id, t);
    if (e.status !== 'COUNTING')
      throw conflict(ERR.electionCountNotReady, 'The count opens once polling has closed');
    if (e.countFinalisedAt) return tallyOf(e, t); // the count is sealed once (BR-22-83)
    const voted = await ElectionVote.count({ where: { electionId: e.id, state: 'VOTED' }, transaction: t });
    if (voted !== n(e.ballotsCast))
      throw conflict(
        ERR.electionCountNotReady,
        'The roll and the ballot counter do not agree; the count cannot start',
      );
    const cands = await ElectionCandidate.findAll({
      where: { electionId: e.id, status: 'ACCEPTED' },
      transaction: t,
      lock: t.LOCK.UPDATE,
    });
    const cats = countCategories(e, cands);
    for (const cat of cats)
      for (const r of cat.ranked.ranked) {
        const c = cat.candidates.find(x => n(x.id) === r.id)!;
        c.set({
          finalRank: r.rank,
          tieFlag: cat.ranked.tied.includes(r.id),
          version: n(c.version) + 1,
        } as never);
        await c.save({ transaction: t });
      }
    const finalTally = {
      categories: cats.map(c => ({
        key: c.cat.key,
        seats: c.cat.seats,
        candidates: c.ranked.ranked.map(r => ({ id: r.id, voteCount: r.voteCount })),
      })),
      ballotsCast: n(e.ballotsCast),
      blankBallots: n(e.blankBallots),
    };
    e.set({
      finalTally,
      resultHash: resultHashOf(finalTally, e.rollHash ?? null),
      countFinalisedAt: now(),
      version: n(e.version) + 1,
      updatedBy: userIdOf(ctx),
    } as never);
    await e.save({ transaction: t });
    await auditGov(ctx, t, {
      action: AUDIT.electionCounted,
      entityType: ENTITY.election,
      entityId: n(e.id),
      entityLabel: e.title,
      after: { resultHash: e.resultHash, ballotsCast: n(e.ballotsCast), blankBallots: n(e.blankBallots) },
    });
    return tallyOf(e, t);
  });
}

export async function officerTieBreak(
  ctx: Ctx,
  id: number,
  body: I<typeof s.tieBreak>,
): Promise<ElectionTally> {
  return govTx(async t => {
    const e = await officerElection(ctx, id, t);
    if (e.status !== 'COUNTING' || !e.countFinalisedAt)
      throw conflict(ERR.electionCountNotReady, 'Run the count before the draw of lots');
    const cands = await ElectionCandidate.findAll({
      where: { electionId: e.id, status: 'ACCEPTED' },
      transaction: t,
      lock: t.LOCK.UPDATE,
    });
    const cat = countCategories(e, cands).find(c => c.cat.key === body.categoryKey);
    if (!cat) throw unprocessable(ERR.validation, 'Unknown seat category', 'categoryKey');
    if (cat.draw) throw invalidState('The draw of lots for this category is already recorded');
    if (!cat.ranked.tied.length) throw invalidState('There is no tie for the last seat in this category');
    const draw = drawOfLots(cat.ranked.tied, cat.ranked.drawSeats);
    for (const [i, cid] of draw.order.entries()) {
      const c = cat.candidates.find(x => n(x.id) === cid)!;
      c.set({ drawOrder: i + 1, version: n(c.version) + 1 } as never);
      await c.save({ transaction: t });
    }
    const entry = {
      categoryKey: body.categoryKey,
      method: 'DRAW_OF_LOTS',
      witnessName: body.witnessName,
      candidateIds: cat.ranked.tied,
      order: draw.order,
      elected: draw.elected,
      at: now().toISOString(),
      byUserId: userIdOf(ctx),
    };
    e.set({
      tieBreakJson: [...((e.tieBreakJson ?? []) as object[]), entry],
      version: n(e.version) + 1,
      updatedBy: userIdOf(ctx),
    } as never);
    await e.save({ transaction: t });
    await auditGov(ctx, t, {
      action: AUDIT.electionTieBroken,
      entityType: ENTITY.election,
      entityId: n(e.id),
      entityLabel: e.title,
      after: entry,
    });
    return tallyOf(e, t);
  });
}

/** Term dates for module 10: the stored ones, else the day after polling closes for `committee.maxTermYears` years. */
async function termDates(ctx: Ctx, e: Election): Promise<{ termStartDate: string; termEndDate: string }> {
  const start = e.termStartDate ?? addDaysYmd(localDateOf(new Date(e.pollingClosesAt), tzOf(ctx)), 1);
  if (e.termEndDate) return { termStartDate: start, termEndDate: e.termEndDate };
  const { maxTermYears } = await committeeRules(societyIdOf(ctx));
  return { termStartDate: start, termEndDate: addDaysYmd(addYearsYmd(start, maxTermYears), -1) };
}

export async function officerDeclare(ctx: Ctx, id: number): Promise<ElectionDetail> {
  return govTx(async t => {
    const e = await officerElection(ctx, id, t);
    if (e.status !== 'COUNTING' || !e.countFinalisedAt)
      throw conflict(ERR.electionCountNotReady, 'Run the count before declaring the result');
    const cands = await ElectionCandidate.findAll({
      where: { electionId: e.id, status: 'ACCEPTED' },
      transaction: t,
      lock: t.LOCK.UPDATE,
    });
    const cats = countCategories(e, cands);
    if (cats.some(c => c.tiePending))
      throw conflict(
        ERR.electionTiePending,
        'A tie for the last seat must be settled by the draw of lots first',
      );
    const winners = cats.flatMap(c =>
      c.winners.map(id => ({ cat: c, c: c.candidates.find(x => n(x.id) === id)! })),
    );
    if (!winners.length)
      throw unprocessable(ERR.electionNoWinners, 'No candidate is elected; cancel the election instead');
    const winnerIds = new Set(winners.map(w => n(w.c.id)));
    for (const c of cands) {
      c.set({
        status: winnerIds.has(n(c.id)) ? 'ELECTED' : 'NOT_ELECTED',
        version: n(c.version) + 1,
      } as never);
      await c.save({ transaction: t });
    }
    const at = now();
    const before = snapshot(e);
    const resultSummary = {
      categories: cats.map(c => ({
        key: c.cat.key,
        label: c.cat.label,
        seats: c.cat.seats,
        elected: c.winners.map(id => {
          const x = c.candidates.find(k => n(k.id) === id)!;
          return { candidateId: id, userId: n(x.userId), name: x.candidateName };
        }),
        vacant: c.cat.seats - c.winners.length,
      })),
      ballotsCast: n(e.ballotsCast),
      blankBallots: n(e.blankBallots),
    };
    const dates = await termDates(ctx, e);
    const { termId } = await committee.createDraftFromElection(
      ctx,
      {
        societyId: societyIdOf(ctx),
        electionId: n(e.id),
        resultsDeclaredAt: at,
        ...dates,
        strength: n(e.totalSeats),
        winners: winners.map(w => ({ userId: n(w.c.userId), unitId: n(w.c.unitId) })),
      },
      t,
    );
    assertTransition('election', e.status, 'RESULTS_DECLARED');
    e.set({
      status: 'RESULTS_DECLARED',
      resultSummary,
      resultsDeclaredAt: at,
      committeeTermId: termId,
      version: n(e.version) + 1,
      updatedBy: userIdOf(ctx),
    } as never);
    await e.save({ transaction: t });
    await auditGov(ctx, t, {
      action: AUDIT.electionDeclared,
      entityType: ENTITY.election,
      entityId: n(e.id),
      entityLabel: e.title,
      before: { status: before?.status },
      after: { status: e.status, committeeTermId: termId, elected: winners.map(w => n(w.c.id)) },
    });
    emitAfterCommit(t, ROOM.election(n(e.id)), RT.electionChanged, { electionId: n(e.id), status: e.status });
    notifyAfterCommit(
      t,
      NOTIFY.electionResults,
      [{ permission: PERM.residentView }, { permission: PERM.electionsView }],
      electionData(ctx, e),
      ctx,
    );
    t.afterCommit(() => systemNotice(ctx, e, 'results'));
    enqueueAfterCommit(
      t,
      GOVERNANCE_QUEUE,
      JOBS.renderElectionReport,
      { societyId: societyIdOf(ctx), electionId: n(e.id) },
      { jobId: JOB_ID.electionReport(n(e.id)) },
    );
    return toDetail(ctx, e, t);
  });
}
