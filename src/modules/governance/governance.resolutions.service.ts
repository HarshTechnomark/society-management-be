import { Op, QueryTypes, type Transaction, type WhereOptions } from 'sequelize';
import type { z } from 'zod';
import { AgendaItem, Meeting, MeetingAttendee, Poll, PollOption, Resolution, sequelize } from '../../models';
import { now } from '../../lib/clock';
import type { Ctx } from '../../types/context';
import { NotFoundError, ValidationError } from '../../utils/errors';
import { pageMeta } from '../../utils/pagination';
import { nextNumber } from '../../utils/numberSequences';
import { AUDIT, ENTITY, ERR, SERIES, type LinkedEntityType } from './governance.constants';
import { castingVoteAllowed, resolutionOutcome, votesWithinPresent } from './governance.rules';
import {
  agendaItemNotFound,
  attendeeNotFound,
  auditGov,
  conflict,
  findRow,
  governanceSettings,
  govTx,
  invalidState,
  lockRow,
  meetingNotFound,
  pollNotFound,
  resolutionNotFound,
  snapshot,
  societyIdOf,
  unprocessable,
  userIdOf,
} from './governance.shared';
import { localDateOf } from './governance.time';
import type * as s from './governance.conduct.validation';
import { liveCounts } from './governance.conduct.service';
import { resolutionViews } from './governance.conduct.view';
import type { Page, ResolutionView } from './governance.types';

/** Part 22.2: resolutions register (BR-22-18, BR-22-22, BR-22-25..31). README section 3.2. */
type I<T extends z.ZodTypeAny> = z.infer<T>;
const n = (v: unknown) => Number(v);
const bump = (row: { version: number }) => n(row.version) + 1;
const view = async (r: Resolution, t?: Transaction) => (await resolutionViews([r], t))[0]!;
const votesInvalid = (message: string, field?: string) =>
  unprocessable(ERR.resolutionVotesInvalid, message, field);
const CASTING_MSG =
  'A casting vote is allowed only on a tie of an ordinary resolution in a committee meeting';

export async function listMeetingResolutions(ctx: Ctx, meetingId: number): Promise<ResolutionView[]> {
  const societyId = societyIdOf(ctx);
  await findRow(Meeting, societyId, meetingId, meetingNotFound);
  const rows = await Resolution.findAll({
    where: { societyId, meetingId },
    order: [
      ['decidedAt', 'ASC'],
      ['id', 'ASC'],
    ],
  });
  return resolutionViews(rows);
}

/** `GET /resolutions/:id` (coordinator request: the register opens one resolution from `?open=<id>` links). Same shape as the list. */
export async function getResolution(ctx: Ctx, id: number): Promise<ResolutionView> {
  return view(await findRow(Resolution, societyIdOf(ctx), id, resolutionNotFound));
}

export async function listResolutions(
  ctx: Ctx,
  q: I<typeof s.resolutionList>,
): Promise<Page<ResolutionView>> {
  const societyId = societyIdOf(ctx);
  const where: string[] = ['r.societyId = :societyId'];
  const rep: Record<string, unknown> = { societyId };
  const add = (sql: string, k: string, v: unknown) => {
    where.push(sql);
    rep[k] = v;
  };
  if (q.meetingId) add('r.meetingId = :meetingId', 'meetingId', q.meetingId);
  if (q.status?.length) add('r.status IN (:status)', 'status', q.status);
  if (q.kind) add('r.resolutionKind = :kind', 'kind', q.kind);
  if (q.financialYear) add('m.financialYear = :fy', 'fy', q.financialYear);
  if (q.q) add('(r.resolutionNo LIKE :q OR r.text LIKE :q)', 'q', `%${q.q.replace(/[\\%_]/g, '\\$&')}%`);
  const col = q.sortBy === 'resolutionNo' ? 'r.resolutionNo' : 'r.decidedAt';
  const dir = q.sortOrder === 'asc' ? 'ASC' : 'DESC';
  const base = `FROM resolutions r JOIN meetings m ON m.id = r.meetingId WHERE ${where.join(' AND ')}`;
  const [row] = await sequelize.query<{ total: number }>(`SELECT COUNT(*) AS total ${base}`, {
    replacements: rep,
    type: QueryTypes.SELECT,
  });
  const ids = await sequelize.query<{ id: number }>(
    `SELECT r.id ${base} ORDER BY ${col} ${dir}, r.id ${dir} LIMIT :limit OFFSET :offset`,
    { replacements: { ...rep, limit: q.limit, offset: (q.page - 1) * q.limit }, type: QueryTypes.SELECT },
  );
  const rows = ids.length ? await Resolution.findAll({ where: { id: ids.map(x => n(x.id)) } }) : [];
  const byId = new Map(rows.map(r => [n(r.id), r]));
  return {
    data: await resolutionViews(ids.map(x => byId.get(n(x.id))).filter((r): r is Resolution => !!r)),
    pagination: pageMeta(q.page, q.limit, n(row?.total ?? 0)),
  };
}

/** Proposer / seconder must be attendees of the meeting. */
async function assertSides(
  meetingId: number,
  ids: (number | null | undefined)[],
  t: Transaction,
): Promise<void> {
  const want = [...new Set(ids.filter((x): x is number => !!x))];
  if (!want.length) return;
  const found = await MeetingAttendee.count({ where: { meetingId, id: want }, transaction: t });
  if (found !== want.length) throw attendeeNotFound();
}

/** BR-22-29: counts of a CLOSED poll attached to the same meeting and agenda item. */
async function countsFromPoll(
  societyId: number,
  m: Meeting,
  agendaItemId: number | undefined,
  pollId: number,
  t: Transaction,
): Promise<{ votesFor: number; votesAgainst: number; votesAbstain: number }> {
  const p = await lockRow(Poll, societyId, pollId, t, pollNotFound, { share: true });
  if (p.status !== 'CLOSED')
    throw unprocessable(
      ERR.resolutionPollNotClosed,
      'The poll must be closed (and valid) before its result is recorded',
      'pollId',
    );
  if (n(p.meetingId) !== n(m.id) || !agendaItemId || n(p.agendaItemId) !== agendaItemId)
    throw votesInvalid('The poll must be attached to this meeting and agenda item', 'pollId');
  if (p.choiceType !== 'SINGLE' || p.voteBasis !== m.countBasis)
    throw votesInvalid('The poll must be single choice and use the same vote basis as the meeting', 'pollId');
  const opts = await PollOption.findAll({ where: { pollId: p.id }, transaction: t });
  const pass = opts.filter(o => o.isPassOption);
  const abstain = opts.filter(o => o.isAbstain);
  if (pass.length !== 1 || abstain.length > 1)
    throw votesInvalid('The poll needs exactly one pass option and at most one abstain option', 'pollId');
  // 22.3 freezes the result in `finalTally = {ballotsCast, blankBallots, options: [{id, voteCount}]}` at close; the option counter is the fallback
  const tally = (p.finalTally as { options?: { id: number; voteCount: number }[] } | null)?.options;
  const frozen = tally ? new Map(tally.map(o => [n(o.id), n(o.voteCount)])) : null;
  const countOf = (o: PollOption) => (frozen ? (frozen.get(n(o.id)) ?? 0) : n(o.voteCount));
  const sum = (list: PollOption[]) => list.reduce((a, o) => a + countOf(o), 0);
  return {
    votesFor: sum(pass),
    votesAbstain: sum(abstain),
    votesAgainst: sum(opts.filter(o => !o.isPassOption && !o.isAbstain)),
  };
}

export async function recordResolution(
  ctx: Ctx,
  meetingId: number,
  body: I<typeof s.resolutionCreate>,
): Promise<ResolutionView> {
  const societyId = societyIdOf(ctx);
  const gs = await governanceSettings(societyId);
  return govTx(async t => {
    const m = await lockRow(Meeting, societyId, meetingId, t, meetingNotFound);
    if (m.status !== 'IN_PROGRESS')
      throw invalidState('Resolutions are recorded while the meeting is in progress');
    let item: AgendaItem | null = null;
    if (body.agendaItemId) {
      item = await AgendaItem.findOne({
        where: { id: body.agendaItemId, meetingId, kind: 'AGENDA' },
        transaction: t,
        lock: t.LOCK.UPDATE,
      });
      if (!item) throw agendaItemNotFound();
      const live = await Resolution.count({
        where: { meetingId, agendaItemId: item.id, status: { [Op.ne]: 'WITHDRAWN' } },
        transaction: t,
      });
      if (live) throw invalidState('This agenda item already has a resolution');
    }
    await assertSides(meetingId, [body.proposerAttendeeId, body.seconderAttendeeId], t);
    const counts = await liveCounts(m, t);
    if (counts.presentCount < counts.quorumRequired)
      throw unprocessable(
        ERR.quorumNotReached,
        `Quorum is not present: ${counts.presentCount} of ${counts.quorumRequired} needed`,
      );
    const votes =
      body.voteSource === 'POLL'
        ? await countsFromPoll(societyId, m, body.agendaItemId, body.pollId!, t)
        : {
            votesFor: body.votesFor!,
            votesAgainst: body.votesAgainst!,
            votesAbstain: body.votesAbstain ?? 0,
          };
    if (
      body.voteSource === 'MANUAL' &&
      !votesWithinPresent(
        { for: votes.votesFor, against: votes.votesAgainst, abstain: votes.votesAbstain },
        counts.votingPresent,
      )
    )
      throw votesInvalid(
        `At most ${counts.votingPresent} votes can be recorded: that many are present`,
        'votesFor',
      );
    const castingVote = body.castingVote ?? null;
    if (
      castingVote &&
      !castingVoteAllowed({
        chairCastingVote: gs.chairCastingVote,
        meetingType: m.meetingType,
        kind: body.resolutionKind,
        votesFor: votes.votesFor,
        votesAgainst: votes.votesAgainst,
      })
    )
      throw votesInvalid(CASTING_MSG, 'castingVote');
    const status = resolutionOutcome({
      kind: body.resolutionKind,
      votesFor: votes.votesFor,
      votesAgainst: votes.votesAgainst,
      specialMajority: gs.specialMajority,
      castingVote,
    });
    const resolutionNo = await nextNumber(societyId, SERIES.resolution, {
      date: localDateOf(new Date(m.scheduledStartAt), ctx.society?.timezone || undefined),
      prefix: 'RES',
      transaction: t,
    });
    const r = await Resolution.create(
      {
        societyId,
        meetingId,
        agendaItemId: item ? item.id : null,
        resolutionNo,
        resolutionKind: body.resolutionKind,
        text: body.text,
        proposerAttendeeId: body.proposerAttendeeId ?? null,
        seconderAttendeeId: body.seconderAttendeeId ?? null,
        voteSource: body.voteSource,
        pollId: body.voteSource === 'POLL' ? body.pollId! : null,
        ...votes,
        votingPresent: counts.votingPresent,
        castingVote,
        status,
        decidedAt: now(),
        createdBy: userIdOf(ctx),
        updatedBy: userIdOf(ctx),
      },
      { transaction: t },
    );
    if (item && (item.outcome === 'PENDING' || item.outcome === 'DISCUSSED'))
      await item.update(
        { outcome: 'RESOLVED', version: bump(item), updatedBy: userIdOf(ctx) },
        { transaction: t },
      );
    await auditGov(ctx, t, {
      action: AUDIT.resolutionRecorded,
      entityType: ENTITY.resolution,
      entityId: n(r.id),
      entityLabel: resolutionNo,
      after: snapshot(r),
    });
    return view(r, t);
  });
}

/** Lock meeting → resolution (module lock order) and refuse after the lock (BR-22-31). */
async function lockForEdit(ctx: Ctx, id: number, version: number | undefined, t: Transaction) {
  const societyId = societyIdOf(ctx);
  const probe = await findRow(Resolution, societyId, id, resolutionNotFound, t);
  const m = await lockRow(Meeting, societyId, n(probe.meetingId), t, meetingNotFound);
  const r = await lockRow(Resolution, societyId, id, t, resolutionNotFound, { version });
  if (r.isLocked || m.minutesStatus === 'APPROVED')
    throw conflict(ERR.resolutionLocked, 'The minutes are approved: add an erratum instead');
  return { m, r };
}

export async function patchResolution(
  ctx: Ctx,
  id: number,
  body: I<typeof s.resolutionPatch>,
): Promise<ResolutionView> {
  const gs = await governanceSettings(societyIdOf(ctx));
  return govTx(async t => {
    const { m, r } = await lockForEdit(ctx, id, body.version, t);
    if (r.status === 'WITHDRAWN') throw invalidState('A withdrawn resolution cannot be edited');
    const touchesVotes =
      body.votesFor !== undefined || body.votesAgainst !== undefined || body.votesAbstain !== undefined;
    if (touchesVotes && r.voteSource === 'POLL')
      throw votesInvalid('The counts of a poll resolution come from the poll', 'votesFor');
    const proposer = body.proposerAttendeeId !== undefined ? body.proposerAttendeeId : r.proposerAttendeeId;
    const seconder = body.seconderAttendeeId !== undefined ? body.seconderAttendeeId : r.seconderAttendeeId;
    if (proposer && seconder && n(proposer) === n(seconder))
      throw new ValidationError([
        { field: 'seconderAttendeeId', message: 'The proposer and the seconder must be different people' },
      ]);
    await assertSides(n(m.id), [body.proposerAttendeeId, body.seconderAttendeeId], t);
    const v = {
      votesFor: body.votesFor ?? n(r.votesFor),
      votesAgainst: body.votesAgainst ?? n(r.votesAgainst),
      votesAbstain: body.votesAbstain ?? n(r.votesAbstain),
    };
    if (
      touchesVotes &&
      !votesWithinPresent(
        { for: v.votesFor, against: v.votesAgainst, abstain: v.votesAbstain },
        n(r.votingPresent),
      )
    )
      throw votesInvalid(
        `At most ${n(r.votingPresent)} votes can be recorded: that many were present`,
        'votesFor',
      );
    const castingVote = body.castingVote !== undefined ? body.castingVote : (r.castingVote ?? null);
    if (
      castingVote &&
      !castingVoteAllowed({
        chairCastingVote: gs.chairCastingVote,
        meetingType: m.meetingType,
        kind: r.resolutionKind,
        votesFor: v.votesFor,
        votesAgainst: v.votesAgainst,
      })
    )
      throw votesInvalid(CASTING_MSG, 'castingVote');
    const status = resolutionOutcome({
      kind: r.resolutionKind,
      votesFor: v.votesFor,
      votesAgainst: v.votesAgainst,
      specialMajority: gs.specialMajority,
      castingVote,
    });
    if (status !== 'PASSED' && r.linkedEntityType)
      throw invalidState('This resolution is linked to a record, so it must stay passed');
    const before = snapshot(r);
    await r.update(
      {
        ...(body.text !== undefined ? { text: body.text } : {}),
        ...v,
        proposerAttendeeId: proposer ?? null,
        seconderAttendeeId: seconder ?? null,
        castingVote,
        status,
        version: bump(r),
        updatedBy: userIdOf(ctx),
      },
      { transaction: t },
    );
    await auditGov(ctx, t, {
      action: AUDIT.resolutionUpdated,
      entityType: ENTITY.resolution,
      entityId: id,
      entityLabel: r.resolutionNo,
      before,
      after: snapshot(r),
    });
    return view(r, t);
  });
}

export async function withdrawResolution(
  ctx: Ctx,
  id: number,
  body: { version: number; reason: string },
): Promise<ResolutionView> {
  return govTx(async t => {
    const { r } = await lockForEdit(ctx, id, body.version, t);
    if (r.status !== 'PASSED') throw invalidState('Only a passed resolution can be withdrawn');
    const before = snapshot(r);
    await r.update(
      { status: 'WITHDRAWN', withdrawReason: body.reason, version: bump(r), updatedBy: userIdOf(ctx) },
      { transaction: t },
    );
    await auditGov(ctx, t, {
      action: AUDIT.resolutionWithdrawn,
      entityType: ENTITY.resolution,
      entityId: id,
      entityLabel: r.resolutionNo,
      before,
      after: snapshot(r),
      reason: body.reason,
    });
    return view(r, t);
  });
}

/** Tables that back the link types (BR-22-30; `OTHER` is not checked). */
const LINK_TABLE: Partial<Record<LinkedEntityType, string>> = {
  EXPENSE: 'expenses',
  PURCHASE_ORDER: 'purchase_orders',
  COLLECTION: 'collections',
  APPROVAL_REQUEST: 'approval_requests',
  BILLING_RULE: 'billing_rules',
};
async function assertLinkTarget(
  societyId: number,
  type: LinkedEntityType,
  id: number,
  t: Transaction,
): Promise<void> {
  const table = LINK_TABLE[type];
  if (!table) return;
  const rows = await sequelize.query(
    `SELECT id FROM ${table} WHERE id = :id AND societyId = :societyId LIMIT 1`,
    {
      replacements: { id, societyId },
      type: QueryTypes.SELECT,
      transaction: t,
    },
  );
  if (!rows.length) throw new NotFoundError(ERR.notFound, 'The linked record was not found');
}

async function applyLink(
  ctx: Ctx,
  r: Resolution,
  body: { linkedEntityType: LinkedEntityType; linkedEntityId: number; amountPaise?: number },
  t: Transaction,
): Promise<void> {
  if (r.status !== 'PASSED') throw invalidState('Only a passed resolution can be linked to a record');
  await assertLinkTarget(n(r.societyId), body.linkedEntityType, body.linkedEntityId, t);
  const before = snapshot(r);
  await r.update(
    {
      linkedEntityType: body.linkedEntityType,
      linkedEntityId: body.linkedEntityId,
      amountPaise: body.amountPaise ?? null,
      version: bump(r),
      updatedBy: userIdOf(ctx),
    },
    { transaction: t },
  );
  await auditGov(ctx, t, {
    action: AUDIT.resolutionLinked,
    entityType: ENTITY.resolution,
    entityId: n(r.id),
    entityLabel: r.resolutionNo,
    before,
    after: snapshot(r),
  });
}

export async function linkResolution(
  ctx: Ctx,
  id: number,
  body: I<typeof s.resolutionLink>,
): Promise<ResolutionView> {
  return govTx(async t => {
    const { r } = await lockForEdit(ctx, id, undefined, t);
    await applyLink(ctx, r, body, t);
    return view(r, t);
  });
}

/**
 * 8.30 `resolutions.linkEntity`: owner modules attach their record to a PASSED resolution in their own transaction (BR-22-30). Works after
 * the minutes lock too (the record belongs to the owner module; the lock stops manual edits only). `404 RESOLUTION_NOT_FOUND`,
 * `409 INVALID_STATE` (not PASSED), `404 NOT_FOUND` (the record does not exist).
 */
export async function linkEntity(
  ctx: Ctx,
  input: { resolutionNo: string; linkedEntityType: string; linkedEntityId: number; amountPaise?: number },
  t: Transaction,
): Promise<void> {
  const societyId = societyIdOf(ctx);
  const r = await Resolution.findOne({
    where: { societyId, resolutionNo: input.resolutionNo } as WhereOptions,
    transaction: t,
    lock: t.LOCK.UPDATE,
  });
  if (!r) throw resolutionNotFound();
  await applyLink(
    ctx,
    r,
    {
      linkedEntityType: input.linkedEntityType as LinkedEntityType,
      linkedEntityId: input.linkedEntityId,
      amountPaise: input.amountPaise,
    },
    t,
  );
}
