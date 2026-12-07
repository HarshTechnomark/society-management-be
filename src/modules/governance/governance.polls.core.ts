import { QueryTypes, type Transaction } from 'sequelize';
import { sequelize, Poll, PollOption, PollVote, Meeting, AgendaItem, Building } from '../../models';
import { now } from '../../lib/clock';
import { UnprocessableError } from '../../utils/errors';
import type { Recipient } from '../communication/communication.types';
import type { Ctx } from '../../types/context';
import {
  AUDIT,
  ENTITY,
  ERR,
  GENERAL_MEETING_TYPES,
  NOTIFY,
  ROOM,
  RT,
  type PollAudience,
} from './governance.constants';
import { buildRoll, type RollSpec } from './governance.roll';
import {
  participationMet,
  pollOptionProblems,
  pollOutcome,
  pollSettingProblems,
  resultHashOf,
  type PollOptionInput,
} from './governance.rules';
import {
  auditGov,
  conflict,
  emitAfterCommit,
  meetingNotFound,
  notifyAfterCommit,
  agendaItemNotFound,
  societyIdOf,
  todayOf,
  tzOf,
  unprocessable,
  userIdOf,
} from './governance.shared';
import type {
  GovernanceSettings,
  PollDetail,
  PollListItem,
  PollResults,
  PollRollRow,
} from './governance.types';

/**
 * Part 22.3 core: serializers, rule checks of create / patch / publish (BR-22-41..44, BR-22-53), roll freeze at open (BR-22-46) and the seal
 * at close (BR-22-48, BR-22-49, BR-22-83). Shared by the admin service, the resident service and the jobs.
 *
 * `finalTally` (read by the 22.5 integrity check): `{ ballotsCast, blankBallots: 0, options: [{ id, voteCount }] }` (options by `seq`);
 * `resultHash = resultHashOf(finalTally, rollHash)`.
 */

export const iso = (d: Date | string | null | undefined): string | null =>
  d ? new Date(d).toISOString() : null;
const bool = (v: unknown) => v === true || v === 1 || v === '1';
/** Secret ballot: anonymous or formal (the choice is never stored with the voter, BR-22-74 / 7.7). */
export const isSecret = (p: { isAnonymous: boolean | number; pollKind: string }): boolean =>
  bool(p.isAnonymous) || p.pollKind === 'FORMAL';
/** Society-local text for notifications (`14 Dec 2026, 6:00 pm`). */
export function localText(d: Date | null, tz: string): string {
  if (!d) return '';
  return new Intl.DateTimeFormat('en-IN', { timeZone: tz, dateStyle: 'medium', timeStyle: 'short' }).format(
    d,
  );
}

// ------------------------------------------------------------------ serializers (README 3.3)
export function listItemOf(p: Poll): PollListItem {
  return {
    id: Number(p.id),
    title: p.title,
    pollKind: p.pollKind,
    audience: p.audience,
    voteBasis: p.voteBasis,
    isAnonymous: bool(p.isAnonymous),
    status: p.status,
    opensAt: iso(p.opensAt),
    closesAt: iso(p.closesAt),
    eligibleCount: Number(p.eligibleCount),
    ballotsCast: Number(p.ballotsCast),
    outcome: p.outcome ?? null,
    meetingId: p.meetingId ? Number(p.meetingId) : null,
  };
}
export async function optionsOf(pollId: number, t?: Transaction): Promise<PollOption[]> {
  return PollOption.findAll({ where: { pollId }, order: [['seq', 'ASC']], transaction: t });
}
export function detailOf(p: Poll, options: PollOption[]): PollDetail {
  return {
    ...listItemOf(p),
    description: p.description ?? null,
    choiceType: p.choiceType,
    minChoices: Number(p.minChoices),
    maxChoices: Number(p.maxChoices),
    buildingIds: p.buildingIds ?? null,
    allowVoteChange: bool(p.allowVoteChange),
    resultVisibility: p.resultVisibility,
    resultsPublishedAt: iso(p.resultsPublishedAt),
    eligibilityRules: p.eligibilityRules ?? null,
    passRule: p.passRule,
    minParticipationBp: p.minParticipationBp ?? null,
    proxyAllowed: bool(p.proxyAllowed),
    agendaItemId: p.agendaItemId ? Number(p.agendaItemId) : null,
    options: options.map(o => ({
      id: Number(o.id),
      seq: Number(o.seq),
      label: o.label,
      isAbstain: bool(o.isAbstain),
      isPassOption: bool(o.isPassOption),
    })),
    openedAt: iso(p.openedAt),
    closedAt: iso(p.closedAt),
    cancelledAt: iso(p.cancelledAt),
    cancelReason: p.cancelReason ?? null,
    rollFrozenAt: iso(p.rollFrozenAt),
    rollHash: p.rollHash ?? null,
    resultHash: p.resultHash ?? null,
    integrityStatus: p.integrityStatus,
    version: Number(p.version),
  };
}
export async function detailById(p: Poll, t?: Transaction): Promise<PollDetail> {
  return detailOf(p, await optionsOf(Number(p.id), t));
}

/** BR-22-47 / BR-22-78 results; counts come from the seal (`finalTally`) once closed, else the live counters. */
export function resultsOf(p: Poll, options: PollOption[]): PollResults {
  const sealed = new Map<number, number>();
  const tally = p.finalTally as { options?: { id: number; voteCount: number }[] } | null;
  for (const o of tally?.options ?? []) sealed.set(Number(o.id), Number(o.voteCount));
  const ballots = Number(p.ballotsCast);
  return {
    status: p.status,
    outcome: p.outcome ?? null,
    ballotsCast: ballots,
    eligibleCount: Number(p.eligibleCount),
    options: options.map(o => {
      const voteCount = sealed.size ? (sealed.get(Number(o.id)) ?? 0) : Number(o.voteCount);
      return {
        id: Number(o.id),
        label: o.label,
        voteCount,
        percent: ballots > 0 ? (Math.round((voteCount * 10000) / ballots) / 100).toFixed(2) : '0.00',
        isAbstain: bool(o.isAbstain),
        isPassOption: bool(o.isPassOption),
      };
    }),
    fewBallots: bool(p.fewBallots),
    resultHash: p.resultHash ?? null,
    resultsPublishedAt: iso(p.resultsPublishedAt),
  };
}

// ------------------------------------------------------------------ roll rows (admin)
interface RawRollRow {
  id: number | string;
  voterKey: string;
  unitLabel: string | null;
  personName: string | null;
  state: PollRollRow['state'];
  eligibleAs: PollRollRow['eligibleAs'];
  ineligibleReason: string | null;
  castAt: Date | string | null;
  castChannel: 'SELF' | 'PROXY' | null;
  proxyStatus: PollRollRow['proxyStatus'];
  proxyHolderVoterId: number | string | null;
  holderName: string | null;
  holderUnitLabel: string | null;
  proxyFileId: number | string | null;
  proxySubmittedAt: Date | string | null;
  proxyVerifiedAt: Date | string | null;
  proxyRejectReason: string | null;
  version: number | string;
}
const ROLL_SELECT = `
  SELECT pv.id, pv.voterKey, u.label AS unitLabel, usr.name AS personName, pv.state, pv.eligibleAs, pv.ineligibleReason, pv.castAt,
         pv.castChannel, pv.proxyStatus, pv.proxyHolderVoterId, husr.name AS holderName, hu.label AS holderUnitLabel, pv.proxyFileId,
         pv.proxySubmittedAt, pv.proxyVerifiedAt, pv.proxyRejectReason, pv.version
    FROM poll_votes pv
    LEFT JOIN units u ON u.id = pv.unitId
    LEFT JOIN users usr ON usr.id = pv.userId
    LEFT JOIN poll_votes h ON h.id = pv.proxyHolderVoterId
    LEFT JOIN units hu ON hu.id = h.unitId
    LEFT JOIN users husr ON husr.id = h.userId`;
/** Proxy fields shared by the admin roll row and the caller's own row (FE `mapProxy`). Never a choice. */
export function proxyFieldsOf(r: RawRollRow) {
  const holderId = r.proxyHolderVoterId ? Number(r.proxyHolderVoterId) : null;
  const holderName = holderId ? (r.holderName ?? r.holderUnitLabel ?? null) : null;
  return {
    proxyStatus: r.proxyStatus,
    proxyHolder: holderId ? { id: holderId, name: holderName ?? '' } : null,
    proxyHolderVoterId: holderId,
    proxyHolderName: holderName,
    proxyFileId: r.proxyFileId ? Number(r.proxyFileId) : null,
    proxySubmittedAt: iso(r.proxySubmittedAt),
    proxyVerifiedAt: iso(r.proxyVerifiedAt),
    proxyRejectReason: r.proxyRejectReason ?? null,
  };
}
export function rollRowOf(r: RawRollRow): PollRollRow {
  return {
    id: Number(r.id),
    voterKey: r.voterKey,
    unitLabel: r.unitLabel ?? null,
    personName: r.personName ?? null,
    state: r.state,
    eligibleAs: r.eligibleAs,
    ineligibleReason: r.ineligibleReason ?? null,
    castAt: iso(r.castAt),
    castChannel: r.castChannel ?? null,
    ...proxyFieldsOf(r),
    version: Number(r.version),
  };
}
export async function rollRows(
  where: string,
  replacements: Record<string, unknown>,
  tail = '',
  t?: Transaction,
): Promise<RawRollRow[]> {
  return sequelize.query<RawRollRow>(`${ROLL_SELECT} WHERE ${where} ${tail}`, {
    replacements,
    type: QueryTypes.SELECT,
    transaction: t,
    logging: false,
  });
}
export async function rollRowById(
  pollId: number,
  voteId: number,
  t?: Transaction,
): Promise<PollRollRow | null> {
  const [r] = await rollRows('pv.pollId = :pollId AND pv.id = :voteId', { pollId, voteId }, '', t);
  return r ? rollRowOf(r) : null;
}

// ------------------------------------------------------------------ rule checks (BR-22-41..44, BR-22-53)
export interface PollShape {
  pollKind: 'INFORMAL' | 'FORMAL';
  choiceType: 'SINGLE' | 'MULTIPLE';
  minChoices: number;
  maxChoices: number;
  options: PollOptionInput[];
  audience: PollAudience;
  buildingIds: number[] | null;
  voteBasis: 'UNIT' | 'MEMBER';
  isAnonymous: boolean;
  allowVoteChange: boolean;
  resultVisibility: 'LIVE' | 'AFTER_CLOSE' | 'ADMIN_ONLY';
  passRule: 'NONE' | 'SIMPLE_MAJORITY' | 'TWO_THIRDS' | 'THREE_QUARTERS';
  opensAt: Date;
  closesAt: Date;
}
const many = (code: string, field: string, problems: string[]) =>
  new UnprocessableError(
    code,
    problems[0]!,
    problems.map(message => ({ field, message })),
  );
/** Choices of a SINGLE poll are 1 / 1; a MULTIPLE poll without them takes 1 to every option. */
export function normaliseChoices(
  choiceType: 'SINGLE' | 'MULTIPLE',
  optionCount: number,
  min?: number | null,
  max?: number | null,
): { minChoices: number; maxChoices: number } {
  if (choiceType === 'SINGLE') return { minChoices: 1, maxChoices: 1 };
  return { minChoices: min ?? 1, maxChoices: max ?? optionCount };
}
export function assertShape(v: PollShape, s: GovernanceSettings): void {
  const opt = pollOptionProblems(v);
  if (opt.length) throw many(ERR.pollOptionsInvalid, 'options', opt);
  const set = pollSettingProblems({ ...v, tenantsMayVote: s.tenantsMayVote });
  if (set.length) throw many(ERR.pollSettingsInvalid, 'pollKind', set);
}
/** BR-22-42 at create / patch: `opensAt` now or later (1 minute of grace), 1 hour to 60 days. At publish an `opensAt` in the past means "now". */
export function assertWindow(opensAt: Date, closesAt: Date, at: Date, publish = false): void {
  const from = publish && opensAt.getTime() < at.getTime() ? at : opensAt;
  const span = closesAt.getTime() - from.getTime();
  const ok =
    (publish || opensAt.getTime() >= at.getTime() - 60_000) && span >= 3_600_000 && span <= 60 * 86_400_000;
  if (!ok)
    throw unprocessable(
      ERR.pollWindowInvalid,
      'The poll must open now or later and close 1 hour to 60 days after it opens',
      'closesAt',
    );
}
export async function assertBuildings(
  societyId: number,
  ids: number[] | null,
  t?: Transaction,
): Promise<void> {
  if (!ids?.length) return;
  const n = await Building.count({ where: { societyId, id: ids }, transaction: t });
  if (n !== ids.length)
    throw unprocessable(ERR.pollSettingsInvalid, 'A building is not in this society', 'buildingIds');
}
/** BR-22-53: an AGM / SGM agenda item with `requiresResolution`, meeting not CLOSED / CANCELLED, one live poll per item. */
export async function assertAttachment(
  societyId: number,
  meetingId: number | null,
  agendaItemId: number | null,
  exceptPollId: number | null,
  t?: Transaction,
): Promise<void> {
  if (!meetingId || !agendaItemId) return;
  const m = await Meeting.findOne({ where: { id: meetingId, societyId }, transaction: t });
  if (!m) throw meetingNotFound();
  const item = await AgendaItem.findOne({
    where: { id: agendaItemId, societyId, meetingId },
    transaction: t,
  });
  if (!item || item.kind !== 'AGENDA') throw agendaItemNotFound();
  if (
    !GENERAL_MEETING_TYPES.includes(m.meetingType) ||
    ['CLOSED', 'CANCELLED'].includes(m.status) ||
    !bool(item.requiresResolution)
  )
    throw unprocessable(
      ERR.pollSettingsInvalid,
      'A poll can be attached only to a resolution item of an open AGM or SGM',
      'agendaItemId',
    );
  const live = await Poll.findOne({
    where: { societyId, agendaItemId, status: ['DRAFT', 'SCHEDULED', 'OPEN', 'CLOSED', 'CLOSED_INVALID'] },
    transaction: t,
  });
  if (live && Number(live.id) !== exceptPollId)
    throw conflict(ERR.pollAlreadyAttached, 'This agenda item already has a poll');
}

// ------------------------------------------------------------------ roll (BR-22-44..46)
export const rollSpecOf = (p: Poll, s: GovernanceSettings, today: string): RollSpec => ({
  audience: p.audience,
  voteBasis: p.audience === 'COMMITTEE' ? 'MEMBER' : p.voteBasis,
  tenantsMayVote: s.tenantsMayVote,
  buildingIds: p.buildingIds ?? null,
  duesCleared: !!p.eligibilityRules?.duesCleared,
  maxDuesPaise: p.eligibilityRules?.maxDuesPaise ?? 0,
  today,
});
/** Recipients for a set of roll rows: the person (MEMBER / COMMITTEE) or the people who may cast for the flat (UNIT). */
export function rollRecipients(
  rows: {
    unitId: number | string | null;
    userId: number | string | null;
    voterKey: string;
    eligibleAs: string;
  }[],
): Recipient[] {
  const out: Recipient[] = [];
  for (const r of rows) {
    if (r.voterKey.startsWith('P') && r.userId) out.push(Number(r.userId));
    else if (r.unitId)
      out.push({ unitId: Number(r.unitId), relation: r.eligibleAs === 'TENANT' ? 'TENANTS' : 'OWNERS' });
  }
  return out;
}
const pollData = (p: Poll, tz: string) => ({
  pollId: Number(p.id),
  title: p.title,
  closesAt: localText(p.closesAt, tz),
  link: `/me/polls/${p.id}`,
});

/**
 * Freeze the roll and open the poll (publish with `opensAt ≤ now`, or job `open-polls`). The poll row is locked by the caller. Returns false
 * when the roll is empty (the caller refuses the publish or cancels the poll).
 */
export async function openLocked(ctx: Ctx, p: Poll, s: GovernanceSettings, t: Transaction): Promise<boolean> {
  const sid = societyIdOf(ctx);
  const roll = await buildRoll(sid, rollSpecOf(p, s, todayOf(ctx)), t);
  if (roll.eligibleCount === 0) return false;
  const at = now();
  await PollVote.bulkCreate(
    roll.rows.map(r => ({
      societyId: sid,
      pollId: Number(p.id),
      voterKey: r.voterKey,
      unitId: r.unitId,
      userId: r.userId,
      eligibleAs: r.eligibleAs,
      state: r.state,
      ineligibleReason: r.ineligibleReason,
      isAnonymous: bool(p.isAnonymous),
      createdBy: null,
      updatedBy: null,
    })),
    { transaction: t, logging: false },
  );
  const before = { status: p.status };
  await p.update(
    {
      status: 'OPEN',
      openedAt: at,
      rollFrozenAt: at,
      rollHash: roll.rollHash,
      eligibleCount: roll.eligibleCount,
      version: Number(p.version) + 1,
      updatedBy: userIdOf(ctx),
    },
    { transaction: t },
  );
  await auditGov(ctx, t, {
    action: AUDIT.pollOpened,
    entityType: ENTITY.poll,
    entityId: Number(p.id),
    entityLabel: p.title,
    before,
    after: { status: 'OPEN', eligibleCount: roll.eligibleCount, rollHash: roll.rollHash },
  });
  emitAfterCommit(t, ROOM.poll(Number(p.id)), RT.pollChanged, { pollId: Number(p.id), status: 'OPEN' });
  notifyAfterCommit(
    t,
    NOTIFY.pollPublished,
    rollRecipients(roll.rows.filter(r => r.state === 'ELIGIBLE')),
    pollData(p, tzOf(ctx)),
    ctx,
  );
  return true;
}

/** Cancel a locked poll (admin cancel, or the open job with an empty roll). */
export async function cancelLocked(ctx: Ctx, p: Poll, reason: string, t: Transaction): Promise<void> {
  const before = { status: p.status };
  await p.update(
    {
      status: 'CANCELLED',
      cancelledAt: now(),
      cancelReason: reason,
      version: Number(p.version) + 1,
      updatedBy: userIdOf(ctx),
    },
    { transaction: t },
  );
  await auditGov(ctx, t, {
    action: AUDIT.pollCancelled,
    entityType: ENTITY.poll,
    entityId: Number(p.id),
    entityLabel: p.title,
    before,
    after: { status: 'CANCELLED' },
    reason,
  });
  emitAfterCommit(t, ROOM.poll(Number(p.id)), RT.pollChanged, { pollId: Number(p.id), status: 'CANCELLED' });
}

/**
 * Close and seal a locked OPEN poll (job `close-polls` or early close): participation quorum (BR-22-48), outcome (BR-22-49), `finalTally`,
 * `resultHash`, `fewBallots` (BR-22-78, BR-22-83). The poll row is `FOR UPDATE`, so no vote is in flight.
 */
export async function closeLocked(
  ctx: Ctx,
  p: Poll,
  s: GovernanceSettings,
  t: Transaction,
  reason: string | null = null,
): Promise<void> {
  const options = await optionsOf(Number(p.id), t);
  const ballots = Number(p.ballotsCast);
  const valid = participationMet(ballots, Number(p.eligibleCount), p.minParticipationBp ?? null);
  const cast = options.filter(o => !bool(o.isAbstain)).reduce((n, o) => n + Number(o.voteCount), 0);
  const pass = options.find(o => bool(o.isPassOption));
  const outcome = valid ? pollOutcome(p.passRule, pass ? Number(pass.voteCount) : 0, cast) : null;
  const finalTally = {
    ballotsCast: ballots,
    blankBallots: 0,
    options: options.map(o => ({ id: Number(o.id), voteCount: Number(o.voteCount) })),
  };
  const status = valid ? 'CLOSED' : 'CLOSED_INVALID';
  const resultHash = resultHashOf(finalTally, p.rollHash ?? null);
  const before = { status: p.status };
  await p.update(
    {
      status,
      closedAt: now(),
      outcome,
      finalTally,
      resultHash,
      fewBallots: bool(p.isAnonymous) && ballots < s.anonymousMinBallots,
      version: Number(p.version) + 1,
      updatedBy: userIdOf(ctx),
    },
    { transaction: t },
  );
  // BR-22-79: the seal is audited without counters (the tally is in the row and hashed)
  await auditGov(ctx, t, {
    action: AUDIT.pollClosed,
    entityType: ENTITY.poll,
    entityId: Number(p.id),
    entityLabel: p.title,
    before,
    after: { status, outcome, resultHash, ballotsCast: ballots },
    reason,
  });
  emitAfterCommit(t, ROOM.poll(Number(p.id)), RT.pollChanged, { pollId: Number(p.id), status });
  if (status === 'CLOSED' && p.resultVisibility !== 'ADMIN_ONLY') await notifyResults(ctx, p, t);
}
/** `governance.poll_results` to the roll (eligible and voted rows). */
export async function notifyResults(ctx: Ctx, p: Poll, t: Transaction): Promise<void> {
  const rows = await PollVote.findAll({
    where: { pollId: Number(p.id), state: ['ELIGIBLE', 'VOTED'] },
    attributes: ['unitId', 'userId', 'voterKey', 'eligibleAs'],
    transaction: t,
    logging: false,
  });
  notifyAfterCommit(t, NOTIFY.pollResults, rollRecipients(rows), pollData(p, tzOf(ctx)), ctx);
}
export { pollData };
