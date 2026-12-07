import { Op, UniqueConstraintError, type Transaction, type WhereOptions } from 'sequelize';
import type { z } from 'zod';
import { now } from '../../lib/clock';
import { Election, ElectionCandidate, ElectionVote } from '../../models';
import type { Ctx } from '../../types/context';
import { permissionsOf } from '../access-control/access-control.access';
import { entitlements } from '../subscriptions/subscriptions.public';
import type { FeatureKey } from '../subscriptions/subscriptions.catalogue';
import {
  AUDIT,
  AUDIT_ELECTIONS,
  ENT,
  ENTITY,
  ERR,
  ERR_ELECTIONS,
  NOTIFY,
  PERM,
  ROOM,
  RT,
  type CandidateRules,
  type VoterRules,
} from './governance.constants';
import {
  auditGov,
  conflict,
  committeeRules,
  electionNotFound,
  emitAfterCommit,
  findRow,
  forbidden,
  governanceSettings,
  govTx,
  invalidState,
  lockRow,
  notifyAfterCommit,
  snapshot,
  societyIdOf,
  todayOf,
  tzOf,
  unprocessable,
  userIdOf,
} from './governance.shared';
import { seatProblems, timelineProblems, TIMELINE_KEYS, type ElectionTimeline } from './governance.rules';
import { assertTransition } from './governance.state';
import { castersOfUnit } from './governance.roll';
import { addDaysYmd, addYearsYmd, localDateOf } from './governance.time';
import type * as s from './governance.elections.validation';
import type {
  CandidateView,
  ElectionDetail,
  ElectionListItem,
  ElectionTally,
  Page,
} from './governance.types';
import {
  systemNotice,
  electionData,
  sponsorsOf,
  tallyOf,
  toCandidates,
  toDetail,
  toListItem,
  toRollRows,
  unitLabels,
  userNames,
  type ElectionRollRow,
} from './governance.elections.views';
import { writeRoll } from './governance.elections.officer';
import { fileNomination } from './governance.elections.nominations';

export type { ElectionRollRow, MyElectionRow } from './governance.elections.views';
export type { MyElectionView } from './governance.elections.ballots';
export {
  officerRefreshRoll,
  officerAddRoll,
  officerEditRoll,
  officerScrutinise,
  officerVerifyProxy,
  officerCount,
  officerTieBreak,
  officerDeclare,
} from './governance.elections.officer';
export { myNominate, sponsorConsent, withdrawNomination } from './governance.elections.nominations';
export {
  myElections,
  myElection,
  castElectionBallot,
  appointElectionProxy,
  withdrawElectionProxy,
} from './governance.elections.ballots';

/**
 * Part 22.4: elections (BR-22-55..72), officer desk (BR-22-69; route permission `governance.elections.view` + assignment, README D16) and
 * ballots (BR-22-73..79). README section 3.4. This file: admin CRUD, announce, cancel, admin reads, paper nominations; the officer desk,
 * nominations and resident / ballot services live in `governance.elections.{officer,nominations,ballots}.ts` and are re-exported here.
 */
type I<T extends z.ZodTypeAny> = z.infer<T>;
const n = (v: unknown) => Number(v);
const escLike = (q: string) => `%${q.replace(/[%_\\]/g, m => `\\${m}`)}%`;

// ------------------------------------------------------------------ rules (BR-22-56, BR-22-57, BR-22-68)
async function defaultRules(societyId: number): Promise<{ voter: VoterRules; candidate: CandidateRules }> {
  const [g, c] = await Promise.all([governanceSettings(societyId), committeeRules(societyId)]);
  return {
    voter: {
      audience: 'OWNERS',
      voteBasis: g.defaultVoteBasis,
      duesCleared: true,
      maxDuesPaise: g.maxDuesPaise,
    },
    candidate: {
      ownersOnly: c.ownersOnly,
      duesCleared: true,
      maxDuesPaise: g.maxDuesPaise,
      minOwnershipMonths: 0,
      onePerFlat: true,
      residingOnly: false,
    },
  };
}
const sameRules = (a: object, b: object) =>
  Object.keys(b).every(k => (a as Record<string, unknown>)[k] === (b as Record<string, unknown>)[k]);

/** README D16: an active member whose role holds `governance.elections.view` (422 ELECTION_OFFICER_INVALID). */
export async function assertOfficerValid(societyId: number, userId: number): Promise<void> {
  const perms = await permissionsOf(userId, societyId).catch(() => [] as string[]);
  if (!perms.includes(PERM.electionsView))
    throw unprocessable(
      ERR.electionOfficerInvalid,
      'The returning officer must be an active member of the society who can open elections',
      'returningOfficerUserId',
    );
}
/** BR-22-68: the officer is not a candidate, proposer or seconder of this election. */
async function assertOfficerNotInvolved(e: Election, userId: number, t?: Transaction): Promise<void> {
  const live = await ElectionCandidate.findAll({
    where: { electionId: e.id, status: { [Op.in]: ['SUBMITTED', 'ACCEPTED', 'ELECTED', 'NOT_ELECTED'] } },
    transaction: t,
  });
  const involved = live.some(c => {
    const sp = sponsorsOf(c);
    return n(c.userId) === userId || sp?.proposerUserId === userId || sp?.seconderUserId === userId;
  });
  if (involved)
    throw unprocessable(
      ERR.electionConflictOfInterest,
      'The returning officer cannot be a candidate, proposer or seconder',
      'returningOfficerUserId',
    );
}

interface ElectionShape extends ElectionTimeline {
  totalSeats: number;
  seatCategories: { key: string; label: string; seats: number }[];
  termStartDate?: string | null;
  termEndDate?: string | null;
}
const asDates = (v: ElectionShape): ElectionShape => ({
  ...v,
  ...Object.fromEntries(TIMELINE_KEYS.map(k => [k, new Date(v[k])])),
});
async function assertShape(ctx: Ctx, raw: ElectionShape, announceAt: Date): Promise<void> {
  const v = asDates(raw);
  const societyId = societyIdOf(ctx);
  const [g, c] = await Promise.all([governanceSettings(societyId), committeeRules(societyId)]);
  const seats = seatProblems(v.totalSeats, v.seatCategories, c);
  if (seats.length) throw unprocessable(ERR.electionSeatsInvalid, seats.join('. '), 'seatCategories');
  const tl = timelineProblems(v, g.electionMinStageHours, announceAt);
  if (tl.length)
    throw unprocessable(
      ERR.electionTimelineInvalid,
      `The stages must be in order and at least ${g.electionMinStageHours} hours apart (polling at least 6 hours); nominations open at least ${g.electionMinStageHours} hours after the announcement`,
      tl[0],
    );
  if (v.termStartDate) {
    const pollDay = localDateOf(v.pollingClosesAt, tzOf(ctx));
    if (v.termStartDate <= pollDay)
      throw unprocessable(
        ERR.electionTimelineInvalid,
        'The new term must start after the polling date',
        'termStartDate',
      );
    if (v.termEndDate && v.termEndDate > addDaysYmd(addYearsYmd(v.termStartDate, c.maxTermYears), -1))
      throw unprocessable(
        ERR.electionTimelineInvalid,
        `The term lasts at most ${c.maxTermYears} years`,
        'termEndDate',
      );
  }
}

// ------------------------------------------------------------------ reads
export async function listElections(ctx: Ctx, q: I<typeof s.electionList>): Promise<Page<ElectionListItem>> {
  const where: Record<string, unknown> = { societyId: societyIdOf(ctx) };
  if (q.status) where.status = q.status;
  if (q.q) where.title = { [Op.like]: escLike(q.q) };
  const sortBy = q.sortBy ?? 'createdAt';
  const { rows, count } = await Election.findAndCountAll({
    where: where as WhereOptions,
    order: [
      [sortBy, (q.sortOrder ?? 'desc').toUpperCase()],
      ['id', 'DESC'],
    ],
    limit: q.limit,
    offset: (q.page - 1) * q.limit,
  });
  const names = await userNames(rows.map(r => r.returningOfficerUserId));
  return {
    data: rows.map(r => toListItem(r, names)),
    pagination: { page: q.page, limit: q.limit, total: count, totalPages: Math.ceil(count / q.limit) },
  };
}

export async function electionDetail(ctx: Ctx, id: number): Promise<ElectionDetail> {
  return toDetail(ctx, await findRow(Election, societyIdOf(ctx), id, electionNotFound));
}

export async function electionRoll(
  ctx: Ctx,
  id: number,
  q: I<typeof s.rollList>,
): Promise<Page<ElectionRollRow> & { turnout: { eligible: number; voted: number } }> {
  const societyId = societyIdOf(ctx);
  const e = await findRow(Election, societyId, id, electionNotFound);
  const where: Record<string | symbol, unknown> = { societyId, electionId: e.id };
  if (q.state) where.state = q.state;
  if (q.q) {
    const sq = ElectionVote.sequelize!;
    const like = sq.escape(escLike(q.q));
    where[Op.or] = [
      { voterKey: { [Op.like]: escLike(q.q) } },
      {
        unitId: {
          [Op.in]: sq.literal(
            `(SELECT id FROM units WHERE societyId = ${n(societyId)} AND label LIKE ${like})`,
          ),
        },
      },
      {
        unitId: {
          [Op.in]: sq.literal(
            `(SELECT ur.unitId FROM unit_residents ur JOIN residents r ON r.id = ur.residentId WHERE ur.societyId = ${n(societyId)} AND r.name LIKE ${like})`,
          ),
        },
      },
    ];
  }
  const { rows, count } = await ElectionVote.findAndCountAll({
    where: where as WhereOptions,
    // by flat label like the poll roll (browser test bug 17); voterKey breaks ties (person rows)
    order: [
      [
        ElectionVote.sequelize!.literal(
          '(SELECT un.label FROM units un WHERE un.id = `ElectionVote`.`unitId`)',
        ),
        q.sortOrder === 'desc' ? 'DESC' : 'ASC',
      ],
      ['voterKey', q.sortOrder === 'desc' ? 'DESC' : 'ASC'],
    ],
    limit: q.limit,
    offset: (q.page - 1) * q.limit,
  });
  const [eligible, voted] = await Promise.all([
    ElectionVote.count({ where: { electionId: e.id, state: { [Op.in]: ['ELIGIBLE', 'VOTED'] } } }),
    ElectionVote.count({ where: { electionId: e.id, state: 'VOTED' } }),
  ]);
  return {
    data: await toRollRows(ctx, rows),
    pagination: { page: q.page, limit: q.limit, total: count, totalPages: Math.ceil(count / q.limit) },
    turnout: { eligible, voted },
  };
}

export async function electionCandidates(ctx: Ctx, id: number): Promise<CandidateView[]> {
  const e = await findRow(Election, societyIdOf(ctx), id, electionNotFound);
  const list = await ElectionCandidate.findAll({
    where: { electionId: e.id },
    order: [
      ['seatCategoryKey', 'ASC'],
      ['candidateName', 'ASC'],
      ['id', 'ASC'],
    ],
  });
  return toCandidates(ctx, e, list, { full: true });
}

/** BR-22-65: after the declaration for every viewer; for the officer once counted; else `403 ELECTION_RESULTS_HIDDEN`. */
export async function electionResults(ctx: Ctx, id: number): Promise<ElectionTally> {
  const e = await findRow(Election, societyIdOf(ctx), id, electionNotFound);
  const officer = userIdOf(ctx) === n(e.returningOfficerUserId);
  if (e.status !== 'RESULTS_DECLARED' && !(officer && e.countFinalisedAt))
    throw forbidden(ERR_ELECTIONS.electionResultsHidden, 'The results are not available yet');
  return tallyOf(e);
}

/**
 * 22.4 addition (admin paper nominations, coordinator request): people who may propose or second: ELIGIBLE roll rows, expanded to the
 * persons who may cast for them (UNIT basis), never the returning officer. `[{ userId, name, unitId, unitLabel, voteId }]` (`unitId`
 * added after the browser test: the paper-nomination form takes the candidate's flat from the picked row).
 */
export async function electionSponsors(
  ctx: Ctx,
  id: number,
  q: I<typeof s.sponsorList>,
): Promise<
  { userId: number; name: string; unitId: number | null; unitLabel: string | null; voteId: number }[]
> {
  const societyId = societyIdOf(ctx);
  const e = await findRow(Election, societyId, id, electionNotFound);
  const rows = await ElectionVote.findAll({
    where: { electionId: e.id, state: 'ELIGIBLE' },
    order: [['voterKey', 'ASC']],
  });
  const today = todayOf(ctx);
  const people: { userId: number; unitId: number; voteId: number }[] = [];
  for (const r of rows) {
    const ids = r.voterKey.startsWith('P')
      ? [n(r.userId)]
      : await castersOfUnit(societyId, n(r.unitId), r.eligibleAs, today);
    for (const uid of ids)
      if (uid !== n(e.returningOfficerUserId))
        people.push({ userId: uid, unitId: n(r.unitId), voteId: n(r.id) });
  }
  const [names, labels] = await Promise.all([
    userNames(people.map(p => p.userId)),
    unitLabels(people.map(p => p.unitId)),
  ]);
  const needle = q.q?.toLocaleLowerCase('en-IN');
  return people
    .map(p => ({
      userId: p.userId,
      name: names.get(p.userId) ?? '',
      unitId: p.unitId || null,
      unitLabel: labels.get(p.unitId) ?? null,
      voteId: p.voteId,
    }))
    .filter(p => !needle || `${p.name} ${p.unitLabel ?? ''}`.toLocaleLowerCase('en-IN').includes(needle))
    .slice(0, q.limit);
}

// ------------------------------------------------------------------ writes
const activeConflict = () =>
  conflict(ERR.electionAlreadyActive, 'Another election of this society is not finished yet');

export async function createElection(ctx: Ctx, body: I<typeof s.electionCreate>): Promise<ElectionDetail> {
  const societyId = societyIdOf(ctx);
  const defaults = await defaultRules(societyId);
  const voterRules: VoterRules = { ...defaults.voter, ...(body.voterRules ?? {}) };
  const candidateRules: CandidateRules = { ...defaults.candidate, ...(body.candidateRules ?? {}) };
  if (!sameRules(voterRules, defaults.voter) || !sameRules(candidateRules, defaults.candidate))
    await entitlements.assertFeature(ctx, ENT.eligibilityRules as FeatureKey);
  await assertShape(ctx, body, now());
  await assertOfficerValid(societyId, body.returningOfficerUserId);
  const userId = userIdOf(ctx);
  try {
    return await govTx(async t => {
      const active = await Election.findOne({
        where: { societyId, status: { [Op.notIn]: ['RESULTS_DECLARED', 'CANCELLED'] } },
        transaction: t,
      });
      if (active) throw activeConflict();
      const e = await Election.create(
        {
          societyId,
          title: body.title,
          description: body.description ?? null,
          totalSeats: body.totalSeats,
          seatCategories: body.seatCategories,
          returningOfficerUserId: body.returningOfficerUserId,
          voterRules,
          candidateRules,
          voteBasis: voterRules.voteBasis,
          termStartDate: body.termStartDate ?? null,
          termEndDate: body.termEndDate ?? null,
          ...Object.fromEntries(TIMELINE_KEYS.map(k => [k, body[k]])),
          createdBy: userId,
          updatedBy: userId,
        } as never,
        { transaction: t },
      );
      await auditGov(ctx, t, {
        action: AUDIT.electionCreated,
        entityType: ENTITY.election,
        entityId: n(e.id),
        entityLabel: e.title,
        after: snapshot(e),
      });
      return toDetail(ctx, e, t);
    });
  } catch (err) {
    if (err instanceof UniqueConstraintError) throw activeConflict();
    throw err;
  }
}

/** PATCH: everything while DRAFT; once ANNOUNCED (before NOMINATIONS_OPEN) only the timeline and the officer (8.7, BR-22-68). */
const AFTER_ANNOUNCE = new Set<string>([...TIMELINE_KEYS, 'returningOfficerUserId']);
export async function patchElection(
  ctx: Ctx,
  id: number,
  body: I<typeof s.electionPatch>,
): Promise<ElectionDetail> {
  const societyId = societyIdOf(ctx);
  return govTx(async t => {
    const e = await lockRow(Election, societyId, id, t, electionNotFound, { version: body.version });
    const patch: Record<string, unknown> = Object.fromEntries(
      Object.entries(body).filter(([k, v]) => k !== 'version' && v !== undefined),
    );
    if (e.status !== 'DRAFT') {
      if (e.status !== 'ANNOUNCED') throw invalidState('This election can no longer be edited');
      if (Object.keys(patch).some(k => !AFTER_ANNOUNCE.has(k)))
        throw invalidState('After the announcement only the timeline and the returning officer can change');
    }
    const before = snapshot(e);
    const defaults = await defaultRules(societyId);
    if (patch.voterRules) patch.voterRules = { ...e.voterRules, ...(patch.voterRules as object) };
    if (patch.candidateRules)
      patch.candidateRules = { ...e.candidateRules, ...(patch.candidateRules as object) };
    const merged = { ...(e.get({ plain: true }) as object), ...patch } as unknown as Election & ElectionShape;
    if (
      (patch.voterRules && !sameRules(merged.voterRules, defaults.voter)) ||
      (patch.candidateRules && !sameRules(merged.candidateRules, defaults.candidate))
    )
      await entitlements.assertFeature(ctx, ENT.eligibilityRules as FeatureKey);
    await assertShape(ctx, merged, e.announcedAt ? new Date(e.announcedAt) : now());
    if (
      patch.returningOfficerUserId !== undefined &&
      n(patch.returningOfficerUserId) !== n(e.returningOfficerUserId)
    ) {
      await assertOfficerValid(societyId, n(patch.returningOfficerUserId));
      await assertOfficerNotInvolved(e, n(patch.returningOfficerUserId), t);
    }
    if (patch.voterRules) patch.voteBasis = (patch.voterRules as VoterRules).voteBasis;
    e.set({ ...patch, version: n(e.version) + 1, updatedBy: userIdOf(ctx) } as never);
    await e.save({ transaction: t });
    await auditGov(ctx, t, {
      action: AUDIT.electionUpdated,
      entityType: ENTITY.election,
      entityId: n(e.id),
      entityLabel: e.title,
      before,
      after: snapshot(e),
    });
    return toDetail(ctx, e, t);
  });
}

export async function deleteElection(ctx: Ctx, id: number, version: number): Promise<void> {
  await govTx(async t => {
    const e = await lockRow(Election, societyIdOf(ctx), id, t, electionNotFound, { version });
    if (e.status !== 'DRAFT') throw invalidState('Only a draft election can be deleted; cancel it instead');
    const before = snapshot(e);
    await e.destroy({ transaction: t });
    await auditGov(ctx, t, {
      action: AUDIT_ELECTIONS.electionDeleted,
      entityType: ENTITY.election,
      entityId: n(e.id),
      entityLabel: e.title,
      before,
    });
  });
}

/** 8.7 announce (step-up): BR-22-56 re-check, roll built and stored (BR-22-58), `proxyAllowed` copied (BR-22-72), notice and notification. */
export async function announceElection(ctx: Ctx, id: number, version: number): Promise<ElectionDetail> {
  const societyId = societyIdOf(ctx);
  const settings = await governanceSettings(societyId);
  return govTx(async t => {
    const e = await lockRow(Election, societyId, id, t, electionNotFound, { version });
    assertTransition('election', e.status, 'ANNOUNCED');
    const at = now();
    await assertShape(ctx, e.get({ plain: true }) as unknown as ElectionShape, at);
    await assertOfficerValid(societyId, n(e.returningOfficerUserId));
    const before = snapshot(e);
    const roll = await writeRoll(ctx, e, t);
    if (!roll.eligible)
      throw unprocessable(ERR.electionRollEmpty, 'No member is eligible to vote under the voter rules');
    e.set({
      status: 'ANNOUNCED',
      announcedAt: at,
      proxyAllowed: settings.proxyElections,
      rollHash: roll.rollHash,
      eligibleCount: roll.eligible,
      version: n(e.version) + 1,
      updatedBy: userIdOf(ctx),
    } as never);
    await e.save({ transaction: t });
    await auditGov(ctx, t, {
      action: AUDIT.electionAnnounced,
      entityType: ENTITY.election,
      entityId: n(e.id),
      entityLabel: e.title,
      before,
      after: { ...snapshot(e), roll: { eligible: roll.eligible, ineligible: roll.ineligible } },
    });
    emitAfterCommit(t, ROOM.election(n(e.id)), RT.electionChanged, { electionId: n(e.id), status: e.status });
    notifyAfterCommit(
      t,
      NOTIFY.electionAnnounced,
      [{ permission: PERM.residentView }],
      electionData(ctx, e),
      ctx,
    );
    t.afterCommit(() => systemNotice(ctx, e, 'announce'));
    return toDetail(ctx, e, t);
  });
}

export async function cancelElection(
  ctx: Ctx,
  id: number,
  body: { reason: string },
): Promise<ElectionDetail> {
  return govTx(async t => {
    const e = await lockRow(Election, societyIdOf(ctx), id, t, electionNotFound);
    assertTransition('election', e.status, 'CANCELLED');
    const before = snapshot(e);
    e.set({
      status: 'CANCELLED',
      cancelReason: body.reason,
      cancelledAt: now(),
      version: n(e.version) + 1,
      updatedBy: userIdOf(ctx),
    } as never);
    await e.save({ transaction: t });
    await auditGov(ctx, t, {
      action: AUDIT.electionCancelled,
      entityType: ENTITY.election,
      entityId: n(e.id),
      entityLabel: e.title,
      before,
      after: snapshot(e),
      reason: body.reason,
    });
    emitAfterCommit(t, ROOM.election(n(e.id)), RT.electionChanged, { electionId: n(e.id), status: e.status });
    return toDetail(ctx, e, t);
  });
}

/** 8.7 paper nomination by `governance.elections.edit` (signed form mandatory, `filedBy = 'ADMIN'`). */
export async function paperNomination(
  ctx: Ctx,
  id: number,
  body: I<typeof s.paperNomination>,
): Promise<CandidateView> {
  return fileNomination(ctx, id, { ...body, filedBy: 'ADMIN' });
}
