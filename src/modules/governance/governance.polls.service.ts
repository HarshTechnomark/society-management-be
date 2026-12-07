import { Op, type WhereOptions } from 'sequelize';
import type { z } from 'zod';
import { Poll, PollOption, PollVote } from '../../models';
import { now } from '../../lib/clock';
import { ValidationError } from '../../utils/errors';
import type { Ctx } from '../../types/context';
import { entitlements } from '../subscriptions/subscriptions.public';
import { csvLine } from '../society-setup/society-setup.csv';
import { AUDIT, ENT, ENTITY, ERR, NOTIFY } from './governance.constants';
import { buildRoll } from './governance.roll';
import { labelKeyOf, resultsVisible } from './governance.rules';
import {
  assertRecentAuth,
  auditGov,
  checkVersion,
  conflict,
  findRow,
  forbidden,
  governanceSettings,
  govTx,
  invalidState,
  lockRow,
  notifyAfterCommit,
  pollNotFound,
  rollEntryNotFound,
  selectRows,
  snapshot,
  societyIdOf,
  todayOf,
  tzOf,
  unprocessable,
  userIdOf,
} from './governance.shared';
import {
  assertAttachment,
  assertBuildings,
  assertShape,
  assertWindow,
  cancelLocked,
  closeLocked,
  detailById,
  listItemOf,
  normaliseChoices,
  notifyResults,
  openLocked,
  optionsOf,
  pollData,
  resultsOf,
  rollRecipients,
  rollRowById,
  rollRowOf,
  rollRows,
  rollSpecOf,
  type PollShape,
} from './governance.polls.core';
import type * as s from './governance.polls.validation';
import type { Page, PollDetail, PollListItem, PollResults, PollRollRow } from './governance.types';

/**
 * Part 22.3: polls (BR-22-41..55) and poll ballots (BR-22-73..79). The ballot service runs with `logging: false`, never echoes a choice and
 * never audits one. Formal early close calls `assertRecentAuth` (README D18). README section 3.3. Resident functions live in
 * `governance.polls.ballots.ts` and are re-exported here (the routes call this file).
 */
type I<T extends z.ZodTypeAny> = z.infer<T>;
export type { MyPollListItem } from './governance.polls.ballots';
export {
  myPolls,
  myPoll,
  castPollVote,
  appointPollProxy,
  withdrawPollProxy,
} from './governance.polls.ballots';

const pageOf = <T>(data: T[], page: number, limit: number, total: number): Page<T> => ({
  data,
  pagination: { page, limit, total, totalPages: Math.max(1, Math.ceil(total / limit)) },
});
const like = (q: string) => `%${q.replace(/[%_\\]/g, m => `\\${m}`)}%`;

// ------------------------------------------------------------------ list / detail
export async function listPolls(ctx: Ctx, q: I<typeof s.pollList>): Promise<Page<PollListItem>> {
  const where: Record<string | symbol, unknown> = { societyId: societyIdOf(ctx) };
  if (q.status?.length) where.status = q.status;
  if (q.pollKind) where.pollKind = q.pollKind;
  if (q.meetingId) where.meetingId = q.meetingId;
  if (q.q) where.title = { [Op.like]: like(q.q) };
  const dir = (q.sortOrder ?? 'desc').toUpperCase();
  const { rows, count } = await Poll.findAndCountAll({
    where: where as WhereOptions,
    order: [
      [q.sortBy ?? 'createdAt', dir],
      ['id', dir],
    ],
    limit: q.limit,
    offset: (q.page - 1) * q.limit,
  });
  return pageOf(rows.map(listItemOf), q.page, q.limit, count);
}

export async function pollDetail(ctx: Ctx, id: number): Promise<PollDetail> {
  return detailById(await findRow(Poll, societyIdOf(ctx), id, pollNotFound));
}

// ------------------------------------------------------------------ create / patch / delete (DRAFT)
type Body = I<typeof s.pollCreate>;
type OptionInput = PollShape['options'][number];
const optionInputs = (rows: PollOption[]): OptionInput[] =>
  rows.map(o => ({ label: o.label, isAbstain: !!o.isAbstain, isPassOption: !!o.isPassOption }));

/** Merge a body over a draft into the shape the rules check (COMMITTEE forces MEMBER, SINGLE forces 1 / 1). */
function shapeOf(
  b: Partial<Body>,
  base: Poll | null,
  defaultBasis: 'UNIT' | 'MEMBER',
  opts: OptionInput[],
): PollShape {
  const pick = <K extends keyof Body>(k: K, d: unknown): unknown => (b[k] !== undefined ? b[k] : d);
  const choiceType = pick('choiceType', base?.choiceType ?? 'SINGLE') as PollShape['choiceType'];
  const audience = pick('audience', base?.audience) as PollShape['audience'];
  const basis = (pick('voteBasis', base?.voteBasis ?? defaultBasis) ??
    defaultBasis) as PollShape['voteBasis'];
  const keep = base && b.choiceType === undefined && b.options === undefined;
  const choices = normaliseChoices(
    choiceType,
    opts.length,
    b.minChoices ?? (keep ? Number(base.minChoices) : undefined),
    b.maxChoices ?? (keep ? Number(base.maxChoices) : undefined),
  );
  return {
    pollKind: pick('pollKind', base?.pollKind ?? 'INFORMAL') as PollShape['pollKind'],
    choiceType,
    ...choices,
    options: opts,
    audience,
    buildingIds: (pick('buildingIds', base?.buildingIds ?? null) as number[] | null) ?? null,
    voteBasis: audience === 'COMMITTEE' ? 'MEMBER' : basis,
    isAnonymous: !!pick('isAnonymous', base?.isAnonymous ?? false),
    allowVoteChange: !!pick('allowVoteChange', base?.allowVoteChange ?? false),
    resultVisibility: pick(
      'resultVisibility',
      base?.resultVisibility ?? 'AFTER_CLOSE',
    ) as PollShape['resultVisibility'],
    passRule: pick('passRule', base?.passRule ?? 'NONE') as PollShape['passRule'],
    opensAt: new Date(pick('opensAt', base?.opensAt) as Date),
    closesAt: new Date(pick('closesAt', base?.closesAt) as Date),
  };
}
const optionRows = (societyId: number, pollId: number, opts: OptionInput[]) =>
  opts.map((o, i) => ({
    societyId,
    pollId,
    seq: i + 1,
    label: o.label.trim(),
    labelKey: labelKeyOf(o.label),
    isAbstain: !!o.isAbstain,
    isPassOption: !!o.isPassOption,
  }));
const columnsOf = (v: PollShape) => ({
  pollKind: v.pollKind,
  choiceType: v.choiceType,
  minChoices: v.minChoices,
  maxChoices: v.maxChoices,
  audience: v.audience,
  buildingIds: v.buildingIds?.length ? v.buildingIds : null,
  voteBasis: v.voteBasis,
  isAnonymous: v.isAnonymous,
  allowVoteChange: v.allowVoteChange,
  resultVisibility: v.resultVisibility,
  passRule: v.passRule,
  opensAt: v.opensAt,
  closesAt: v.closesAt,
});

export async function createPoll(ctx: Ctx, b: Body): Promise<PollDetail> {
  const societyId = societyIdOf(ctx);
  const st = await governanceSettings(societyId);
  const v = shapeOf(b, null, st.defaultVoteBasis, b.options);
  assertShape(v, st);
  assertWindow(v.opensAt, v.closesAt, now());
  await assertBuildings(societyId, v.buildingIds);
  return govTx(async t => {
    await assertAttachment(societyId, b.meetingId ?? null, b.agendaItemId ?? null, null, t);
    const p = await Poll.create(
      {
        societyId,
        title: b.title,
        description: b.description ?? null,
        ...columnsOf(v),
        eligibilityRules: b.eligibilityRules ?? null,
        minParticipationBp: b.minParticipationBp ?? null,
        meetingId: b.meetingId ?? null,
        agendaItemId: b.agendaItemId ?? null,
        createdBy: userIdOf(ctx),
        updatedBy: userIdOf(ctx),
      },
      { transaction: t },
    );
    await PollOption.bulkCreate(optionRows(societyId, Number(p.id), v.options), { transaction: t });
    await auditGov(ctx, t, {
      action: AUDIT.pollCreated,
      entityType: ENTITY.poll,
      entityId: Number(p.id),
      entityLabel: p.title,
      after: { ...snapshot(p), options: v.options.map(o => o.label) },
    });
    return detailById(p, t);
  });
}

export async function patchPoll(ctx: Ctx, id: number, b: I<typeof s.pollPatch>): Promise<PollDetail> {
  const societyId = societyIdOf(ctx);
  const st = await governanceSettings(societyId);
  return govTx(async t => {
    const p = await lockRow(Poll, societyId, id, t, pollNotFound);
    if (p.status !== 'DRAFT')
      throw invalidState('Only a draft poll can be edited; a published poll is locked');
    checkVersion(p, b.version);
    const body = b as Partial<Body>;
    const opts = body.options ?? optionInputs(await optionsOf(id, t));
    const v = shapeOf(body, p, st.defaultVoteBasis, opts);
    assertShape(v, st);
    if (body.opensAt !== undefined || body.closesAt !== undefined) assertWindow(v.opensAt, v.closesAt, now());
    if (body.buildingIds !== undefined) await assertBuildings(societyId, v.buildingIds, t);
    const meetingId = body.meetingId !== undefined ? body.meetingId : p.meetingId;
    const agendaItemId = body.agendaItemId !== undefined ? body.agendaItemId : p.agendaItemId;
    if ((meetingId == null) !== (agendaItemId == null))
      throw new ValidationError([
        { field: 'agendaItemId', message: 'meetingId and agendaItemId go together' },
      ]);
    if (body.meetingId !== undefined || body.agendaItemId !== undefined)
      await assertAttachment(societyId, meetingId ?? null, agendaItemId ?? null, id, t);
    const before = snapshot(p);
    await p.update(
      {
        ...(body.title !== undefined ? { title: body.title } : {}),
        ...(body.description !== undefined ? { description: body.description ?? null } : {}),
        ...columnsOf(v),
        ...(body.eligibilityRules !== undefined ? { eligibilityRules: body.eligibilityRules ?? null } : {}),
        ...(body.minParticipationBp !== undefined
          ? { minParticipationBp: body.minParticipationBp ?? null }
          : {}),
        meetingId: meetingId ?? null,
        agendaItemId: agendaItemId ?? null,
        version: Number(p.version) + 1,
        updatedBy: userIdOf(ctx),
      },
      { transaction: t },
    );
    if (body.options) {
      await PollOption.destroy({ where: { pollId: id }, transaction: t });
      await PollOption.bulkCreate(optionRows(societyId, id, v.options), { transaction: t });
    }
    await auditGov(ctx, t, {
      action: AUDIT.pollUpdated,
      entityType: ENTITY.poll,
      entityId: id,
      entityLabel: p.title,
      before,
      after: { ...snapshot(p), ...(body.options ? { options: v.options.map(o => o.label) } : {}) },
    });
    return detailById(p, t);
  });
}

export async function deletePoll(ctx: Ctx, id: number, version: number): Promise<void> {
  const societyId = societyIdOf(ctx);
  await govTx(async t => {
    const p = await lockRow(Poll, societyId, id, t, pollNotFound, { version });
    if (p.status !== 'DRAFT') throw invalidState('Only a draft poll can be deleted; cancel a published poll');
    const before = snapshot(p);
    await p.update({ version: Number(p.version) + 1, updatedBy: userIdOf(ctx) }, { transaction: t });
    await p.destroy({ transaction: t });
    await auditGov(ctx, t, {
      action: AUDIT.pollDeleted,
      entityType: ENTITY.poll,
      entityId: id,
      entityLabel: p.title,
      before,
      after: null,
    });
  });
}

// ------------------------------------------------------------------ roll preview / publish
export async function rollPreview(
  ctx: Ctx,
  id: number,
): Promise<{ eligible: number; ineligible: { DUES: number; NO_LOGIN: number; OWNERSHIP_ENDED: number } }> {
  const societyId = societyIdOf(ctx);
  const p = await findRow(Poll, societyId, id, pollNotFound);
  if (p.rollFrozenAt) {
    const rows = await selectRows<{ state: string; reason: string | null; n: number | string }>(
      `SELECT state, ineligibleReason AS reason, COUNT(*) AS n FROM poll_votes WHERE pollId = :id GROUP BY state, ineligibleReason`,
      { id },
    );
    const n = (f: (r: { state: string; reason: string | null }) => boolean) =>
      rows.filter(f).reduce((a, r) => a + Number(r.n), 0);
    return {
      eligible: n(r => r.state === 'ELIGIBLE' || r.state === 'VOTED'),
      ineligible: {
        DUES: n(r => r.reason === 'DUES'),
        NO_LOGIN: n(r => r.reason === 'NO_LOGIN'),
        OWNERSHIP_ENDED: n(r => r.reason === 'OWNERSHIP_ENDED'),
      },
    };
  }
  const roll = await buildRoll(societyId, rollSpecOf(p, await governanceSettings(societyId), todayOf(ctx)));
  return { eligible: roll.eligibleCount, ineligible: { ...roll.ineligible, OWNERSHIP_ENDED: 0 } };
}

/** Plan keys a stored poll needs at publish (8.6: FORMAL needs `sealed_formal_voting` "on create and publish"). */
async function assertPlanFor(ctx: Ctx, p: Poll): Promise<void> {
  if (p.pollKind === 'FORMAL') await entitlements.assertFeature(ctx, ENT.sealedFormal as never);
  if (p.eligibilityRules?.duesCleared) await entitlements.assertFeature(ctx, ENT.eligibilityRules as never);
  if (p.agendaItemId) await entitlements.assertFeature(ctx, ENT.agmEVoting as never);
}
const noVoters = () =>
  unprocessable(ERR.pollNoEligibleVoters, 'No one on the roll can vote in this poll', 'audience');

/**
 * DRAFT → SCHEDULED, or straight to OPEN (roll frozen in the same transaction) when `opensAt ≤ now` (BR-22-42, 6.5). `proxyAllowed` is
 * copied from `governance.proxyMeetings` (no separate poll setting exists; README 22.3 note).
 */
export async function publishPoll(ctx: Ctx, id: number, version: number): Promise<PollDetail> {
  const societyId = societyIdOf(ctx);
  const st = await governanceSettings(societyId);
  return govTx(async t => {
    const p = await lockRow(Poll, societyId, id, t, pollNotFound, { version });
    if (p.status !== 'DRAFT') throw invalidState('Only a draft poll can be published');
    await assertPlanFor(ctx, p);
    const v = shapeOf({}, p, st.defaultVoteBasis, optionInputs(await optionsOf(id, t)));
    assertShape(v, st);
    const at = now();
    assertWindow(v.opensAt, v.closesAt, at, true);
    await assertAttachment(societyId, p.meetingId ?? null, p.agendaItemId ?? null, id, t);
    const preview = await buildRoll(societyId, rollSpecOf(p, st, todayOf(ctx)), t);
    if (preview.eligibleCount === 0) throw noVoters();
    const opensNow = new Date(p.opensAt!).getTime() <= at.getTime();
    await p.update(
      {
        status: 'SCHEDULED',
        proxyAllowed: st.proxyMeetings,
        ...(opensNow ? { opensAt: at } : {}),
        version: Number(p.version) + 1,
        updatedBy: userIdOf(ctx),
      },
      { transaction: t },
    );
    await auditGov(ctx, t, {
      action: AUDIT.pollPublished,
      entityType: ENTITY.poll,
      entityId: id,
      entityLabel: p.title,
      before: { status: 'DRAFT' },
      after: { status: 'SCHEDULED', opensAt: p.opensAt, closesAt: p.closesAt, proxyAllowed: p.proxyAllowed },
    });
    // OPEN in the same transaction: openLocked bumps the version once more
    if (opensNow && !(await openLocked(ctx, p, st, t))) throw noVoters();
    return detailById(p, t);
  });
}

// ------------------------------------------------------------------ close / cancel
export async function closePoll(ctx: Ctx, id: number, b: I<typeof s.pollClose>): Promise<PollDetail> {
  const societyId = societyIdOf(ctx);
  const st = await governanceSettings(societyId);
  return govTx(async t => {
    const p = await lockRow(Poll, societyId, id, t, pollNotFound, { version: b.version });
    if (p.status !== 'OPEN') throw conflict(ERR.pollNotOpen, 'Only an open poll can be closed');
    if (p.pollKind === 'FORMAL') {
      // BR-22-51 / README D18: step-up, a reason, and every eligible row has voted (otherwise cancel it)
      await assertRecentAuth(ctx);
      if (!b.reason)
        throw new ValidationError([
          { field: 'reason', message: 'A reason is required to close a formal poll early' },
        ]);
      const left = await PollVote.count({ where: { pollId: id, state: 'ELIGIBLE' }, transaction: t });
      if (left > 0)
        throw invalidState(
          `${left} eligible voter(s) have not voted; a formal poll closes early only when everyone has voted (cancel it instead)`,
        );
    }
    await closeLocked(ctx, p, st, t, b.reason ?? null);
    return detailById(p, t);
  });
}

export async function cancelPoll(ctx: Ctx, id: number, b: { reason: string }): Promise<PollDetail> {
  const societyId = societyIdOf(ctx);
  return govTx(async t => {
    const p = await lockRow(Poll, societyId, id, t, pollNotFound);
    if (p.status !== 'SCHEDULED' && p.status !== 'OPEN')
      throw invalidState('Only a scheduled or open poll can be cancelled');
    await cancelLocked(ctx, p, b.reason, t);
    return detailById(p, t);
  });
}

// ------------------------------------------------------------------ roll / results / export
export async function pollRoll(
  ctx: Ctx,
  id: number,
  q: I<typeof s.rollList>,
): Promise<Page<PollRollRow> & { turnout: { eligible: number; voted: number } }> {
  const societyId = societyIdOf(ctx);
  const p = await findRow(Poll, societyId, id, pollNotFound);
  const conds = ['pv.pollId = :id', 'pv.societyId = :societyId'];
  const repl: Record<string, unknown> = { id, societyId };
  if (q.state?.length) {
    conds.push('pv.state IN (:states)');
    repl.states = q.state;
  }
  if (q.q) {
    conds.push('(u.label LIKE :q OR usr.name LIKE :q OR pv.voterKey = :key)');
    repl.q = like(q.q);
    repl.key = q.q;
  }
  const where = conds.join(' AND ');
  const [count] = await selectRows<{ n: number | string }>(
    `SELECT COUNT(*) AS n FROM poll_votes pv LEFT JOIN units u ON u.id = pv.unitId LEFT JOIN users usr ON usr.id = pv.userId
      WHERE ${where}`,
    repl,
  );
  const dir = q.sortOrder === 'desc' ? 'DESC' : 'ASC';
  const rows = await rollRows(
    where,
    { ...repl, limit: q.limit, offset: (q.page - 1) * q.limit },
    `ORDER BY u.label ${dir}, usr.name ${dir}, pv.id ${dir} LIMIT :limit OFFSET :offset`,
  );
  const [voted] = await selectRows<{ n: number | string }>(
    `SELECT COUNT(*) AS n FROM poll_votes WHERE pollId = :id AND state = 'VOTED'`,
    { id },
  );
  return {
    ...pageOf(rows.map(rollRowOf), q.page, q.limit, Number(count?.n ?? 0)),
    turnout: { eligible: Number(p.eligibleCount), voted: Number(voted?.n ?? 0) },
  };
}

/** BR-22-47 for an admin viewer (`governance.polls.view`): before close only LIVE polls (anonymous: after the minimum ballots). */
export async function pollResults(ctx: Ctx, id: number): Promise<PollResults> {
  const societyId = societyIdOf(ctx);
  const p = await findRow(Poll, societyId, id, pollNotFound);
  const st = await governanceSettings(societyId);
  const visible = resultsVisible({
    status: p.status,
    resultVisibility: p.resultVisibility,
    resultsPublished: !!p.resultsPublishedAt,
    isAnonymous: !!p.isAnonymous,
    ballotsCast: Number(p.ballotsCast),
    anonymousMinBallots: st.anonymousMinBallots,
    viewer: 'ADMIN',
  });
  if (!visible) throw forbidden(ERR.pollResultsHidden, 'Results are not available yet');
  return resultsOf(p, await optionsOf(id));
}

/** BR-22-47: publish the result of a closed ADMIN_ONLY poll to residents (visibility becomes AFTER_CLOSE). */
export async function publishPollResults(ctx: Ctx, id: number): Promise<PollDetail> {
  const societyId = societyIdOf(ctx);
  return govTx(async t => {
    const p = await lockRow(Poll, societyId, id, t, pollNotFound);
    if (p.status !== 'CLOSED' || p.resultVisibility !== 'ADMIN_ONLY' || p.resultsPublishedAt)
      throw invalidState('Only the result of a closed admin-only poll can be published, once');
    await p.update(
      {
        resultVisibility: 'AFTER_CLOSE',
        resultsPublishedAt: now(),
        version: Number(p.version) + 1,
        updatedBy: userIdOf(ctx),
      },
      { transaction: t },
    );
    await auditGov(ctx, t, {
      action: AUDIT.pollResultsPublished,
      entityType: ENTITY.poll,
      entityId: id,
      entityLabel: p.title,
      before: { resultVisibility: 'ADMIN_ONLY', resultsPublishedAt: null },
      after: { resultVisibility: 'AFTER_CLOSE', resultsPublishedAt: p.resultsPublishedAt },
    });
    await notifyResults(ctx, p, t);
    return detailById(p, t);
  });
}

/** BR-22-80 / 8.6: named ballots of a closed NAMED informal poll (step-up on the route), audited. */
export async function exportPoll(ctx: Ctx, id: number): Promise<{ fileName: string; csv: string }> {
  const societyId = societyIdOf(ctx);
  return govTx(async t => {
    const p = await findRow(Poll, societyId, id, pollNotFound, t);
    if (p.isAnonymous || p.pollKind === 'FORMAL')
      throw invalidState('Only a named poll can be exported; anonymous and formal ballots are secret');
    if (p.status !== 'CLOSED' && p.status !== 'CLOSED_INVALID')
      throw invalidState('Export a named poll after it closes');
    const label = new Map((await optionsOf(id, t)).map(o => [Number(o.id), o.label]));
    const rows = await selectRows<{
      voterKey: string;
      unitLabel: string | null;
      personName: string | null;
      castBy: string | null;
      state: string;
      castAt: Date | null;
      castChannel: string | null;
      choiceOptionIds: number[] | string | null;
    }>(
      `SELECT pv.voterKey, u.label AS unitLabel, usr.name AS personName, cb.name AS castBy, pv.state, pv.castAt, pv.castChannel,
              pv.choiceOptionIds
         FROM poll_votes pv LEFT JOIN units u ON u.id = pv.unitId LEFT JOIN users usr ON usr.id = pv.userId
         LEFT JOIN users cb ON cb.id = pv.castByUserId
        WHERE pv.pollId = :id ORDER BY u.label, usr.name, pv.id`,
      { id },
      t,
    );
    const lines = [
      csvLine(['Voter key', 'Flat', 'Person', 'Cast by', 'State', 'Cast at', 'Channel', 'Choice']),
    ];
    for (const r of rows) {
      const ids = (
        typeof r.choiceOptionIds === 'string' ? JSON.parse(r.choiceOptionIds) : r.choiceOptionIds
      ) as number[] | null;
      lines.push(
        csvLine([
          r.voterKey,
          r.unitLabel,
          r.personName,
          r.castBy,
          r.state,
          r.castAt ? new Date(r.castAt).toISOString() : '',
          r.castChannel,
          (ids ?? []).map(i => label.get(Number(i)) ?? String(i)).join('; '),
        ]),
      );
    }
    await auditGov(ctx, t, {
      action: AUDIT.pollExported,
      entityType: ENTITY.poll,
      entityId: id,
      entityLabel: p.title,
      after: { rows: rows.length, format: 'CSV' },
    });
    return { fileName: `poll-${id}-named-ballots.csv`, csv: `\uFEFF${lines.join('\r\n')}\r\n` };
  });
}

// ------------------------------------------------------------------ proxies (admin verify, 6.3)
export async function verifyPollProxy(
  ctx: Ctx,
  id: number,
  voteId: number,
  b: { decision: 'APPROVE' | 'REJECT'; reason?: string },
): Promise<PollRollRow> {
  const societyId = societyIdOf(ctx);
  return govTx(async t => {
    const p = await lockRow(Poll, societyId, id, t, pollNotFound);
    const row = await PollVote.findOne({
      where: { id: voteId, pollId: id, societyId },
      transaction: t,
      lock: t.LOCK.UPDATE,
      logging: false,
    });
    if (!row) throw rollEntryNotFound();
    if (p.status !== 'OPEN') throw conflict(ERR.pollNotOpen, 'The poll is not open');
    if (row.proxyStatus !== 'PENDING_VERIFICATION')
      throw conflict(ERR.proxyNotPending, 'This proxy is already decided');
    const approve = b.decision === 'APPROVE';
    await row.update(
      {
        proxyStatus: approve ? 'VERIFIED' : 'REJECTED',
        proxyVerifiedAt: now(),
        proxyVerifiedBy: userIdOf(ctx),
        proxyRejectReason: approve ? null : (b.reason ?? null),
        version: Number(row.version) + 1,
        updatedBy: userIdOf(ctx),
      },
      { transaction: t, logging: false },
    );
    await auditGov(ctx, t, {
      action: approve ? AUDIT.proxyVerified : AUDIT.proxyRejected,
      entityType: ENTITY.pollVote,
      entityId: voteId,
      entityLabel: row.voterKey,
      before: { proxyStatus: 'PENDING_VERIFICATION' },
      after: { proxyStatus: row.proxyStatus, proxyHolderVoterId: row.proxyHolderVoterId },
      reason: b.reason ?? null,
    });
    const holder = row.proxyHolderVoterId
      ? await PollVote.findOne({ where: { id: row.proxyHolderVoterId }, transaction: t, logging: false })
      : null;
    notifyAfterCommit(
      t,
      NOTIFY.proxyDecision,
      rollRecipients([row, ...(holder ? [holder] : [])]),
      {
        kind: 'POLL',
        refId: id,
        title: p.title,
        decision: row.proxyStatus,
        reason: b.reason ?? '',
        link: pollData(p, tzOf(ctx)).link,
      },
      ctx,
    );
    return (await rollRowById(id, voteId, t))!;
  });
}
