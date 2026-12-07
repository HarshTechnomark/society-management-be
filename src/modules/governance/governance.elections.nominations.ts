import { Op, UniqueConstraintError } from 'sequelize';
import type { z } from 'zod';
import { now } from '../../lib/clock';
import { Election, ElectionCandidate, Resident, User } from '../../models';
import type { Ctx } from '../../types/context';
import { AUDIT, ENTITY, ERR, NOTIFY, ROOM, RT } from './governance.constants';
import {
  auditGov,
  candidateNotFound,
  conflict,
  electionNotFound,
  emitAfterCommit,
  forbidden,
  govTx,
  invalidState,
  lockRow,
  notifyAfterCommit,
  societyIdOf,
  todayOf,
  unprocessable,
  userIdOf,
} from './governance.shared';
import { governancePorts } from './governance.ports';
import { assertTransition } from './governance.state';
import type * as s from './governance.elections.validation';
import type { CandidateView } from './governance.types';
import { candidateEligibility } from './governance.elections.eligibility';
import { electionData, rowOfUser, sponsorsOf, toCandidates } from './governance.elections.views';

/** Part 22.4 nominations (BR-22-59, BR-22-60, BR-22-62): filing (member or paper), sponsor consent, withdrawal. */
type I<T extends z.ZodTypeAny> = z.infer<T>;
const n = (v: unknown) => Number(v);
const LIVE = ['SUBMITTED', 'ACCEPTED'] as const;

type FilingInput = I<typeof s.myNomination> & {
  candidateUserId?: number;
  formFileId?: number;
  filedBy: 'SELF' | 'ADMIN';
};

const sponsorInvalid = (field: string, message: string) =>
  unprocessable(ERR.nominationSponsorInvalid, message, field);

/** Filing shared by `POST /me/elections/:id/nominations` (self) and `POST /elections/:id/nominations` (paper). */
export async function fileNomination(ctx: Ctx, id: number, body: FilingInput): Promise<CandidateView> {
  const societyId = societyIdOf(ctx);
  const candidateUserId = body.filedBy === 'SELF' ? userIdOf(ctx)! : body.candidateUserId!;
  try {
    return await govTx(async t => {
      const e = await lockRow(Election, societyId, id, t, electionNotFound);
      const at = now();
      if (
        e.status !== 'NOMINATIONS_OPEN' ||
        at < new Date(e.nominationsOpenAt) ||
        at >= new Date(e.nominationsCloseAt)
      )
        throw unprocessable(ERR.nominationWindowClosed, 'Nominations are not open for this election');
      if (!e.seatCategories.some(c => c.key === body.seatCategoryKey))
        throw unprocessable(ERR.validation, 'Unknown seat category', 'seatCategoryKey');
      const officer = n(e.returningOfficerUserId);
      if (candidateUserId === officer)
        throw unprocessable(
          ERR.electionConflictOfInterest,
          'The returning officer cannot stand as a candidate',
          'candidateUserId',
        );
      if (body.proposerUserId === officer || body.seconderUserId === officer)
        throw unprocessable(
          ERR.electionConflictOfInterest,
          'The returning officer cannot propose or second a candidate',
          body.proposerUserId === officer ? 'proposerUserId' : 'seconderUserId',
        );
      // BR-22-60: one filing per person; a REJECTED one may be filed again, a WITHDRAWN one never
      const previous = await ElectionCandidate.findOne({
        where: { electionId: e.id, userId: candidateUserId, status: { [Op.ne]: 'REJECTED' } },
        transaction: t,
      });
      if (previous)
        throw conflict(
          ERR.nominationDuplicate,
          'This person has already filed a nomination in this election',
        );
      const check = await candidateEligibility(ctx, e, { userId: candidateUserId, unitId: body.unitId }, t);
      if (check.reasons.length)
        throw unprocessable(
          ERR.nominationNotEligible,
          'The candidate does not meet the candidate rules',
          'unitId',
          {
            code: check.reasons[0],
            reasons: check.reasons,
          },
        );
      // sponsors: two different people on the roll in ELIGIBLE, neither the candidate, each sponsoring one candidate per category
      const today = todayOf(ctx);
      const rows = [];
      for (const [field, uid] of [
        ['proposerUserId', body.proposerUserId],
        ['seconderUserId', body.seconderUserId],
      ] as const) {
        if (uid === candidateUserId)
          throw sponsorInvalid(field, 'The candidate cannot propose or second their own nomination');
        const r = await rowOfUser(societyId, e, uid, today, t);
        if (!r || r.state !== 'ELIGIBLE')
          throw sponsorInvalid(field, 'The proposer and seconder must be eligible voters on the roll');
        rows.push(r);
      }
      if (n(rows[0]!.id) === n(rows[1]!.id))
        throw sponsorInvalid(
          'seconderUserId',
          'The proposer and seconder must stand on different roll entries',
        );
      const used = await ElectionCandidate.findAll({
        where: {
          electionId: e.id,
          seatCategoryKey: body.seatCategoryKey,
          status: { [Op.in]: [...LIVE] },
          [Op.or]: [{ proposerVoteId: rows.map(r => r.id) }, { seconderVoteId: rows.map(r => r.id) }],
        },
        transaction: t,
      });
      if (used.length) {
        const taken = new Set(used.flatMap(c => [n(c.proposerVoteId), n(c.seconderVoteId)]));
        throw sponsorInvalid(
          taken.has(n(rows[0]!.id)) ? 'proposerUserId' : 'seconderUserId',
          'A proposer or seconder may support only one candidate per seat category',
        );
      }
      const user = await User.findByPk(candidateUserId, { attributes: ['id', 'name'], transaction: t });
      const resident = await Resident.findOne({
        where: { societyId, userId: candidateUserId },
        attributes: ['id', 'name'],
        transaction: t,
      });
      const c = await ElectionCandidate.create(
        {
          societyId,
          electionId: n(e.id),
          userId: candidateUserId,
          residentId: resident?.id ?? null,
          unitId: body.unitId,
          candidateName: (resident?.name ?? user?.name ?? `Member ${candidateUserId}`).slice(0, 150),
          seatCategoryKey: body.seatCategoryKey,
          proposerVoteId: n(rows[0]!.id),
          seconderVoteId: n(rows[1]!.id),
          filedBy: body.filedBy,
          formFileId: body.formFileId ?? null,
          manifesto: body.manifesto ?? null,
          photoFileId: body.photoFileId ?? null,
          eligibilityCheck: {
            filing: check,
            sponsors: { proposerUserId: body.proposerUserId, seconderUserId: body.seconderUserId },
          },
          createdBy: userIdOf(ctx),
          updatedBy: userIdOf(ctx),
        } as never,
        { transaction: t },
      );
      if (body.formFileId)
        await governancePorts().files.link(
          ctx,
          [body.formFileId],
          'election_candidate',
          n(c.id),
          t,
          'formFileId',
        );
      await auditGov(ctx, t, {
        action: AUDIT.nominationFiled,
        entityType: ENTITY.candidate,
        entityId: n(c.id),
        entityLabel: c.candidateName,
        after: {
          status: c.status,
          filedBy: c.filedBy,
          seatCategoryKey: c.seatCategoryKey,
          unitId: c.unitId,
          proposerVoteId: c.proposerVoteId,
          seconderVoteId: c.seconderVoteId,
        },
      });
      for (const [role, uid] of [
        ['PROPOSER', body.proposerUserId],
        ['SECONDER', body.seconderUserId],
      ] as const) {
        notifyAfterCommit(
          t,
          NOTIFY.nominationConsentRequest,
          [uid],
          {
            ...electionData(ctx, e),
            candidateId: n(c.id),
            candidateName: c.candidateName,
            role,
            link: `/me/elections/${n(e.id)}/nominations/${n(c.id)}`,
          },
          ctx,
        );
        emitAfterCommit(t, ROOM.user(uid), RT.consentRequested, {
          electionId: n(e.id),
          candidateId: n(c.id),
        });
      }
      return (await toCandidates(ctx, e, [c], { full: true }, t))[0]!;
    });
  } catch (err) {
    if (err instanceof UniqueConstraintError)
      throw conflict(ERR.nominationDuplicate, 'This person has already filed a nomination in this election');
    throw err;
  }
}

export async function myNominate(
  ctx: Ctx,
  id: number,
  body: I<typeof s.myNomination>,
): Promise<CandidateView> {
  return fileNomination(ctx, id, { ...body, filedBy: 'SELF' });
}

async function lockCandidate(
  ctx: Ctx,
  electionId: number,
  candidateId: number,
  t: Parameters<typeof lockRow>[3],
) {
  const societyId = societyIdOf(ctx);
  const e = await lockRow(Election, societyId, electionId, t, electionNotFound, { share: true });
  const c = await lockRow(ElectionCandidate, societyId, candidateId, t, candidateNotFound);
  if (n(c.electionId) !== n(e.id)) throw candidateNotFound();
  return { e, c };
}

/** 8.7 consent by the named proposer or seconder (`403 NOMINATION_NOT_SPONSOR`), while the nomination is SUBMITTED. */
export async function sponsorConsent(
  ctx: Ctx,
  id: number,
  candidateId: number,
  body: I<typeof s.consent>,
): Promise<CandidateView> {
  return govTx(async t => {
    const { e, c } = await lockCandidate(ctx, id, candidateId, t);
    const me = userIdOf(ctx);
    const sp = sponsorsOf(c);
    const role = sp?.proposerUserId === me ? 'proposer' : sp?.seconderUserId === me ? 'seconder' : null;
    if (!role)
      throw forbidden(
        ERR.nominationNotSponsor,
        'Only the named proposer or seconder can answer this request',
      );
    if (c.status !== 'SUBMITTED' || !['NOMINATIONS_OPEN', 'SCRUTINY'].includes(e.status))
      throw invalidState('This nomination no longer takes consent');
    const value = body.decision === 'CONSENT' ? 'CONSENTED' : 'DECLINED';
    const key = role === 'proposer' ? 'proposerConsent' : 'seconderConsent';
    const before = { [key]: c[key] };
    c.set({ [key]: value, version: n(c.version) + 1, updatedBy: me } as never);
    await c.save({ transaction: t });
    await auditGov(ctx, t, {
      action: AUDIT.nominationConsent,
      entityType: ENTITY.candidate,
      entityId: n(c.id),
      entityLabel: c.candidateName,
      before,
      after: { [key]: value, role: role.toUpperCase() },
    });
    return (await toCandidates(ctx, e, [c], { full: true }, t))[0]!;
  });
}

/** BR-22-62: the candidate withdraws a SUBMITTED or ACCEPTED nomination until `withdrawalDeadlineAt`. */
export async function withdrawNomination(ctx: Ctx, id: number, candidateId: number): Promise<CandidateView> {
  return govTx(async t => {
    const { e, c } = await lockCandidate(ctx, id, candidateId, t);
    if (n(c.userId) !== userIdOf(ctx)) throw candidateNotFound();
    if (now() >= new Date(e.withdrawalDeadlineAt))
      throw unprocessable(ERR.withdrawalDeadlinePassed, 'The withdrawal deadline has passed');
    if (!['NOMINATIONS_OPEN', 'SCRUTINY', 'WITHDRAWAL'].includes(e.status))
      throw invalidState('Nominations cannot be withdrawn now');
    assertTransition('nomination', c.status, 'WITHDRAWN');
    const before = { status: c.status };
    c.set({
      status: 'WITHDRAWN',
      withdrawnAt: now(),
      version: n(c.version) + 1,
      updatedBy: userIdOf(ctx),
    } as never);
    await c.save({ transaction: t });
    await auditGov(ctx, t, {
      action: AUDIT.nominationWithdrawn,
      entityType: ENTITY.candidate,
      entityId: n(c.id),
      entityLabel: c.candidateName,
      before,
      after: { status: c.status },
    });
    return (await toCandidates(ctx, e, [c], { full: true }, t))[0]!;
  });
}
