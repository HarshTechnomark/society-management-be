import { Op, type Transaction } from 'sequelize';
import { now } from '../../lib/clock';
import type { JobData } from '../../lib/queue';
import { Election, ElectionCandidate, ElectionVote } from '../../models';
import type { Ctx } from '../../types/context';
import {
  AUDIT,
  AUDIT_ELECTIONS,
  ENTITY,
  JOBS,
  NOTIFY,
  ROOM,
  RT,
  type ElectionStatus,
} from './governance.constants';
import { setJobSlot } from './governance.jobs';
import { governancePorts } from './governance.ports';
import { auditGov, emitAfterCommit, govTx, notifyAfterCommit, societyCtx } from './governance.shared';
import { assertTransition } from './governance.state';
import { rollStats, rowRecipient } from './governance.elections.officer';
import { contestedOf, electionData, tallyOf, toDetail } from './governance.elections.views';

/**
 * Part 22.4 jobs (9.1): `advance-elections` (every minute, tag `governance`: moves the timeline of 6.6, freezes the roll when polling opens,
 * unopposed elections go straight to COUNTING, `polling_closing_soon` 24 hours before close) and `render-election-report` (after the
 * declaration). Each election moves in its own transaction under `FOR UPDATE` (status guard, BR-01-14).
 */
const n = (v: unknown) => Number(v);
const MOVING: ElectionStatus[] = ['ANNOUNCED', 'NOMINATIONS_OPEN', 'SCRUTINY', 'WITHDRAWAL', 'POLLING'];
const HOUR = 3_600_000;
/** `polling_closing_soon` goes out once, in the first 15 minutes after `pollingClosesAt − 24 h` (plus a dedupe key). */
const CLOSING_SOON_WINDOW_MS = 15 * 60_000;

async function nextStatus(e: Election, at: Date, t: Transaction): Promise<ElectionStatus | null> {
  const past = (d: Date) => new Date(d).getTime() <= at.getTime();
  switch (e.status) {
    case 'ANNOUNCED':
      return past(e.nominationsOpenAt) ? 'NOMINATIONS_OPEN' : null;
    case 'NOMINATIONS_OPEN':
      return past(e.nominationsCloseAt) ? 'SCRUTINY' : null;
    case 'SCRUTINY': {
      if (!past(e.scrutinyEndsAt)) return null;
      const pending = await ElectionCandidate.count({
        where: { electionId: e.id, status: 'SUBMITTED' },
        transaction: t,
      });
      return pending ? null : 'WITHDRAWAL'; // BR-22-61
    }
    case 'WITHDRAWAL': {
      if (!past(e.pollingOpensAt)) return null;
      const accepted = await ElectionCandidate.findAll({
        where: { electionId: e.id, status: 'ACCEPTED' },
        transaction: t,
      });
      return contestedOf(e, accepted).length ? 'POLLING' : 'COUNTING'; // BR-22-63
    }
    case 'POLLING':
      return past(e.pollingClosesAt) ? 'COUNTING' : null;
    default:
      return null;
  }
}

/** Moves one election as far as the clock allows (several stages when the job was down). */
export async function advanceElection(ctx: Ctx, electionId: number): Promise<ElectionStatus | null> {
  return govTx(async t => {
    const e = await Election.findOne({ where: { id: electionId }, transaction: t, lock: t.LOCK.UPDATE });
    if (!e || !MOVING.includes(e.status)) return null;
    const at = now();
    const first = e.status;
    for (let i = 0; i < MOVING.length; i++) {
      const to = await nextStatus(e, at, t);
      if (!to) break;
      assertTransition('election', e.status, to);
      const from = e.status;
      const patch: Record<string, unknown> = { status: to, version: n(e.version) + 1, updatedBy: null };
      if (from === 'WITHDRAWAL') {
        // BR-22-70: the roll freezes when polling opens
        const stats = await rollStats(e, t);
        Object.assign(patch, {
          rollFrozenAt: at,
          rollHash: stats.rollHash,
          eligibleCount: stats.eligible,
          isUnopposed: to === 'COUNTING',
        });
      }
      e.set(patch as never);
      await e.save({ transaction: t });
      await auditGov(ctx, t, {
        action: to === 'POLLING' ? AUDIT.electionPollingOpened : AUDIT_ELECTIONS.electionStageChanged,
        entityType: ENTITY.election,
        entityId: n(e.id),
        entityLabel: e.title,
        before: { status: from },
        after: {
          status: to,
          ...(from === 'WITHDRAWAL'
            ? { rollHash: e.rollHash, eligibleCount: n(e.eligibleCount), isUnopposed: !!e.isUnopposed }
            : {}),
        },
      });
      if (to === 'POLLING') {
        const roll = await ElectionVote.findAll({
          where: { electionId: e.id, state: 'ELIGIBLE' },
          transaction: t,
        });
        notifyAfterCommit(t, NOTIFY.pollingOpen, roll.map(rowRecipient), electionData(ctx, e), ctx);
      }
    }
    if (e.status !== first)
      emitAfterCommit(t, ROOM.election(n(e.id)), RT.electionChanged, {
        electionId: n(e.id),
        status: e.status,
      });
    if (e.status === 'POLLING') {
      const soon = new Date(e.pollingClosesAt).getTime() - 24 * HOUR;
      if (at.getTime() >= soon && at.getTime() < soon + CLOSING_SOON_WINDOW_MS) {
        const waiting = await ElectionVote.findAll({
          where: { electionId: e.id, state: 'ELIGIBLE' },
          transaction: t,
        });
        notifyAfterCommit(t, NOTIFY.pollingClosingSoon, waiting.map(rowRecipient), electionData(ctx, e), {
          societyId: n(e.societyId),
          dedupeKey: `election:${n(e.id)}:closing`,
        });
      }
    }
    return e.status;
  });
}

/** Slot of `advance-elections` for one society. */
export async function advanceElections(societyId: number): Promise<void> {
  const list = await Election.findAll({
    where: { societyId, status: { [Op.in]: MOVING } },
    attributes: ['id'],
    order: [['id', 'ASC']],
  });
  if (!list.length) return;
  const ctx = await societyCtx(societyId, 'governance-advance-elections');
  for (const e of list) await advanceElection(ctx, n(e.id));
}

/** Slot of `render-election-report` (`jobId = erreport:<electionId>`): PDF through the renderer, stored and registered in module 23. */
export async function renderElectionReport(societyId: number, data: JobData): Promise<void> {
  const electionId = Number(data.electionId);
  const e = await Election.findOne({ where: { id: electionId, societyId } });
  if (!e || e.status !== 'RESULTS_DECLARED') return;
  const ctx = await societyCtx(societyId, 'governance-render-election-report');
  const ports = governancePorts();
  const model = { election: await toDetail(ctx, e), tally: await tallyOf(e) };
  const content = await ports.renderer.electionReportPdf({ societyId, electionId, model: model as never });
  const { fileId } = await ports.files.storeSystemFile({
    societyId,
    name: `election-${electionId}-report.pdf`,
    content,
    contentType: 'application/pdf',
    ownerUserId: null,
  });
  await ports.documents.fileFromSource(
    ctx,
    {
      sourceModule: '22',
      sourceType: 'ELECTION_REPORT',
      sourceId: electionId,
      title: `Election report: ${e.title}`.slice(0, 200),
      fileId,
      category: 'GOVERNANCE',
      visibility: 'MEMBERS',
    },
    null,
  );
}

let registered = false;
/** Called by `registerGovernanceJobs()` (one line for part 22.4). Idempotent. */
export function registerElectionJobs(): void {
  if (registered) return;
  registered = true;
  setJobSlot(JOBS.advanceElections, advanceElections);
  setJobSlot(JOBS.renderElectionReport, renderElectionReport);
}
