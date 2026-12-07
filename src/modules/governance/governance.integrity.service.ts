import { Op, QueryTypes, type Transaction } from 'sequelize';
import { now } from '../../lib/clock';
import { logger } from '../../lib/logger';
import {
  Election,
  ElectionCandidate,
  ElectionVote,
  Meeting,
  MeetingAttendee,
  Poll,
  PollOption,
  PollVote,
  Resolution,
  sequelize,
} from '../../models';
import type { Ctx } from '../../types/context';
import { AUDIT, ENTITY, JOBS, LIMITS, NOTIFY } from './governance.constants';
import { setJobSlot } from './governance.jobs';
import { minutesHashOf, resultHashOf, rollHashOf } from './governance.rules';
import { auditGov, govTx, notifyAfterCommit, societyCtx, todayOf, tzOf } from './governance.shared';

/**
 * Part 22.5: nightly `governance-integrity-check` (9.1, BR-22-83, README D24). Read-only on the votes: for every CLOSED / CLOSED_INVALID poll
 * and every election at COUNTING or RESULTS_DECLARED of the last `integrityLookbackDays` days, and every APPROVED minutes, it recomputes:
 *
 * - `BALLOTS_CAST`: COUNT(roll rows in VOTED) = `ballotsCast` (and = `finalTally.ballotsCast` once sealed);
 * - `COUNTERS`: the live option / candidate counters (and `blankBallots`) equal `finalTally` (the seal of 22.3 `closeLocked` / 22.4 `officerCount`:
 *   polls `{ ballotsCast, blankBallots: 0, options: [{ id, voteCount }] }`, elections `{ categories: [{ key, seats, candidates: [{ id,
 *   voteCount }] }], ballotsCast, blankBallots }`);
 * - `ROLL_HASH`: `rollHashOf(every roll row's voterKey)` = `rollHash`;
 * - `RESULT_HASH`: `resultHashOf(finalTally, rollHash)` = `resultHash`;
 * - `SEAL_MISSING`: a closed poll or a counted election without `finalTally` / `resultHash`;
 * - `MINUTES_HASH`: `minutesHashOf({ meetingNo, minutesText, resolutions by resolutionNo, present })` = `minutesContentHash` (22.2 approval).
 *
 * Polls and elections get `integrityStatus` (`OK` / `MISMATCH`) and `integrityCheckedAt` without a version bump (the job never races a user
 * edit). `MISMATCH` is sticky: a later clean check does not clear it (a restored counter does not erase the evidence). A mismatch audits
 * `governance.integrity.mismatch_found` (system actor, the failed check names only, never counters) and notifies the Chairman, the
 * Secretary and platform health viewers (`governance.integrity_alert`, SECURITY), deduplicated per object and society-local day.
 */
export type IntegrityKind = 'POLL' | 'ELECTION' | 'MINUTES';
export type IntegrityCheck =
  'BALLOTS_CAST' | 'COUNTERS' | 'ROLL_HASH' | 'RESULT_HASH' | 'SEAL_MISSING' | 'MINUTES_HASH';
export interface IntegrityFinding {
  kind: IntegrityKind;
  refId: number;
  title: string;
  failed: IntegrityCheck[];
}
export interface IntegrityReport {
  checked: { polls: number; elections: number; minutes: number };
  mismatches: IntegrityFinding[];
  /** Objects whose check threw (logged; retried by the next night). */
  errors: { kind: IntegrityKind; refId: number }[];
}

/** Platform recipients of the alert (module 19 health viewers). */
export const INTEGRITY_PLATFORM_PERMISSION = 'platform.health.view';
const n = (v: unknown): number => Number(v);
const json = <T>(v: unknown): T | null => {
  if (v === null || v === undefined) return null;
  if (typeof v === 'string') {
    try {
      return JSON.parse(v) as T;
    } catch {
      return null;
    }
  }
  return v as T;
};
const voterKeys = async (table: 'poll_votes' | 'election_votes', col: 'pollId' | 'electionId', id: number) =>
  (
    await sequelize.query<{ voterKey: string }>(`SELECT voterKey FROM ${table} WHERE ${col} = :id`, {
      replacements: { id },
      type: QueryTypes.SELECT,
      logging: false,
    })
  ).map(r => r.voterKey);

// ------------------------------------------------------------------ pure-ish checks (one object each)
interface PollTally {
  ballotsCast?: number;
  blankBallots?: number;
  options?: { id: number; voteCount: number }[];
}
export async function checkPoll(p: Poll): Promise<IntegrityCheck[]> {
  const failed = new Set<IntegrityCheck>();
  const id = n(p.id);
  const [voted, options, keys] = await Promise.all([
    PollVote.count({ where: { pollId: id, state: 'VOTED' } }),
    PollOption.findAll({ where: { pollId: id }, attributes: ['id', 'voteCount'], order: [['seq', 'ASC']] }),
    voterKeys('poll_votes', 'pollId', id),
  ]);
  if (voted !== n(p.ballotsCast)) failed.add('BALLOTS_CAST');
  if (!p.rollHash || rollHashOf(keys) !== p.rollHash) failed.add('ROLL_HASH');
  const tally = json<PollTally>(p.finalTally);
  if (!tally || !p.resultHash) failed.add('SEAL_MISSING');
  else {
    if (n(tally.ballotsCast) !== n(p.ballotsCast) || n(tally.ballotsCast) !== voted)
      failed.add('BALLOTS_CAST');
    const sealed = new Map((tally.options ?? []).map(o => [n(o.id), n(o.voteCount)]));
    const live = new Map(options.map(o => [n(o.id), n(o.voteCount)]));
    if (sealed.size !== live.size || [...live].some(([oid, c]) => sealed.get(oid) !== c))
      failed.add('COUNTERS');
    if (resultHashOf(tally, p.rollHash ?? null) !== p.resultHash) failed.add('RESULT_HASH');
  }
  return [...failed];
}

interface ElectionTallySeal {
  ballotsCast?: number;
  blankBallots?: number;
  categories?: { key: string; candidates?: { id: number; voteCount: number }[] }[];
}
export async function checkElection(e: Election): Promise<IntegrityCheck[]> {
  const failed = new Set<IntegrityCheck>();
  const id = n(e.id);
  const [voted, candidates, keys] = await Promise.all([
    ElectionVote.count({ where: { electionId: id, state: 'VOTED' } }),
    ElectionCandidate.findAll({ where: { electionId: id }, attributes: ['id', 'voteCount'] }),
    voterKeys('election_votes', 'electionId', id),
  ]);
  if (voted !== n(e.ballotsCast)) failed.add('BALLOTS_CAST');
  if (!e.rollHash || rollHashOf(keys) !== e.rollHash) failed.add('ROLL_HASH');
  const sealed = !!e.countFinalisedAt || e.status === 'RESULTS_DECLARED';
  if (!sealed) return [...failed]; // COUNTING before the officer's count: nothing is sealed yet
  const tally = json<ElectionTallySeal>(e.finalTally);
  if (!tally || !e.resultHash) failed.add('SEAL_MISSING');
  else {
    if (n(tally.ballotsCast) !== n(e.ballotsCast) || n(tally.ballotsCast) !== voted)
      failed.add('BALLOTS_CAST');
    if (n(tally.blankBallots) !== n(e.blankBallots)) failed.add('COUNTERS');
    const inSeal = new Map<number, number>();
    for (const cat of tally.categories ?? [])
      for (const c of cat.candidates ?? []) inSeal.set(n(c.id), n(c.voteCount));
    // a candidate outside the seal (rejected, withdrawn) must still be at 0
    if (
      candidates.some(c =>
        inSeal.has(n(c.id)) ? inSeal.get(n(c.id)) !== n(c.voteCount) : n(c.voteCount) !== 0,
      )
    )
      failed.add('COUNTERS');
    if ([...inSeal.keys()].some(cid => !candidates.some(c => n(c.id) === cid))) failed.add('COUNTERS');
    if (resultHashOf(tally, e.rollHash ?? null) !== e.resultHash) failed.add('RESULT_HASH');
  }
  return [...failed];
}

export async function checkMinutes(m: Meeting): Promise<IntegrityCheck[]> {
  const [resolutions, present] = await Promise.all([
    Resolution.findAll({ where: { meetingId: m.id }, order: [['resolutionNo', 'ASC']] }),
    MeetingAttendee.count({ where: { meetingId: m.id, attendance: 'PRESENT' } }),
  ]);
  const hash = minutesHashOf({
    meetingNo: m.meetingNo ?? null,
    minutesText: m.minutesText ?? '',
    resolutions: resolutions.map(r => ({
      resolutionNo: r.resolutionNo,
      votesFor: n(r.votesFor),
      votesAgainst: n(r.votesAgainst),
      votesAbstain: n(r.votesAbstain),
      status: r.status,
    })),
    present,
  });
  return !m.minutesContentHash || hash !== m.minutesContentHash ? ['MINUTES_HASH'] : [];
}

// ------------------------------------------------------------------ the job slot (one society)
const LINK: Record<IntegrityKind, (id: number) => string> = {
  POLL: id => `/governance/polls/${id}`,
  ELECTION: id => `/governance/elections/${id}`,
  MINUTES: id => `/governance/meetings/${id}/minutes`,
};
const ENTITY_OF: Record<IntegrityKind, string> = {
  POLL: ENTITY.poll,
  ELECTION: ENTITY.election,
  MINUTES: ENTITY.meeting,
};

function localText(at: Date, tz: string): string {
  return new Intl.DateTimeFormat('en-IN', {
    timeZone: tz,
    day: '2-digit',
    month: 'short',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).format(at);
}

async function raise(ctx: Ctx, f: IntegrityFinding, at: Date, t: Transaction): Promise<void> {
  await auditGov(ctx, t, {
    action: AUDIT.integrityMismatch,
    entityType: ENTITY_OF[f.kind],
    entityId: f.refId,
    entityLabel: f.title,
    after: { kind: f.kind, failed: f.failed, checkedAt: at.toISOString() },
  });
  notifyAfterCommit(
    t,
    NOTIFY.integrityAlert,
    [
      { roleKey: 'chairman' },
      { roleKey: 'secretary' },
      { platformPermission: INTEGRITY_PLATFORM_PERMISSION },
    ],
    {
      kind: f.kind,
      refId: f.refId,
      title: f.title.slice(0, 200),
      checkedAt: localText(at, tzOf(ctx)),
      link: LINK[f.kind](f.refId),
    },
    {
      societyId: ctx.society!.id,
      dedupeKey: `governance:integrity:${f.kind}:${f.refId}:${todayOf(ctx)}`,
      sourceType: ENTITY_OF[f.kind],
      sourceId: f.refId,
    },
  );
}

/** Stamp `integrityStatus` / `integrityCheckedAt` (no version bump, no `updatedAt`); MISMATCH is sticky. */
async function stamp(
  table: 'polls' | 'elections',
  id: number,
  ok: boolean,
  at: Date,
  t: Transaction,
): Promise<void> {
  await sequelize.query(
    `UPDATE ${table} SET integrityCheckedAt = :at,
        integrityStatus = CASE WHEN :ok = 1 AND integrityStatus <> 'MISMATCH' THEN 'OK' ELSE IF(:ok = 1, integrityStatus, 'MISMATCH') END
      WHERE id = :id`,
    {
      replacements: { id, ok: ok ? 1 : 0, at: at.toISOString().slice(0, 23).replace('T', ' ') },
      transaction: t,
      logging: false,
    },
  );
}

/** One society's check (the slot body; tests call it directly or through `runGovernanceJob(JOBS.integrityCheck)`). */
export async function runIntegrityCheck(societyId: number): Promise<IntegrityReport> {
  const ctx = await societyCtx(societyId, 'gov-integrity');
  const at = now();
  const since = new Date(at.getTime() - LIMITS.integrityLookbackDays * 86_400_000);
  const report: IntegrityReport = {
    checked: { polls: 0, elections: 0, minutes: 0 },
    mismatches: [],
    errors: [],
  };

  const [polls, elections, meetings] = await Promise.all([
    Poll.findAll({
      where: { societyId, status: ['CLOSED', 'CLOSED_INVALID'], closedAt: { [Op.gte]: since } },
      order: [['id', 'ASC']],
    }),
    Election.findAll({
      where: { societyId, status: ['COUNTING', 'RESULTS_DECLARED'], pollingClosesAt: { [Op.gte]: since } },
      order: [['id', 'ASC']],
    }),
    Meeting.findAll({
      where: { societyId, minutesStatus: 'APPROVED', minutesApprovedAt: { [Op.gte]: since } },
      order: [['id', 'ASC']],
    }),
  ]);

  const one = async (
    kind: IntegrityKind,
    refId: number,
    title: string,
    check: () => Promise<IntegrityCheck[]>,
    table: 'polls' | 'elections' | null,
  ) => {
    try {
      const failed = await check();
      const finding = failed.length ? { kind, refId, title, failed } : null;
      await govTx(async t => {
        if (table) await stamp(table, refId, !finding, at, t);
        if (finding) await raise(ctx, finding, at, t);
      });
      if (finding) report.mismatches.push(finding);
    } catch (err) {
      logger.error({ err, societyId, kind, refId }, 'governance integrity check failed for an object');
      report.errors.push({ kind, refId });
    }
  };
  for (const p of polls) {
    report.checked.polls++;
    await one('POLL', n(p.id), p.title, () => checkPoll(p), 'polls');
  }
  for (const e of elections) {
    report.checked.elections++;
    await one('ELECTION', n(e.id), e.title, () => checkElection(e), 'elections');
  }
  for (const m of meetings) {
    report.checked.minutes++;
    await one('MINUTES', n(m.id), m.title, () => checkMinutes(m), null);
  }
  if (report.mismatches.length)
    logger.warn({ societyId, mismatches: report.mismatches.length }, 'governance integrity mismatches found');
  return report;
}

/** Fills the `governance-integrity-check` slot (README rule 7; called by `registerGovernance`). Idempotent. */
export function registerIntegrityJobs(): void {
  setJobSlot(JOBS.integrityCheck, async societyId => {
    await runIntegrityCheck(societyId);
  });
}
