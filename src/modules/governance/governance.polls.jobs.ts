import { Op } from 'sequelize';
import { Poll, PollVote } from '../../models';
import { now, nowMs } from '../../lib/clock';
import { logger } from '../../lib/logger';
import { JOBS, NOTIFY } from './governance.constants';
import { setJobSlot } from './governance.jobs';
import { cancelLocked, closeLocked, openLocked, pollData, rollRecipients } from './governance.polls.core';
import { governanceSettings, govTx, notifyAfterCommit, societyCtx, tzOf } from './governance.shared';

/**
 * Part 22.3 jobs (9.1): `open-polls` and `close-polls` every minute (tag `governance`: they run for SUSPENDED societies and after a
 * downgrade, BR-22-84), `poll-closing-reminder` every 15 minutes. Each poll is re-read under `FOR UPDATE` with a status guard (BR-01-14), in
 * its own transaction, so one bad poll never stops the others. Tests call the exported functions (or `runGovernanceJob`) with `setNow`.
 */
const NO_VOTERS = 'No eligible voters';

/** SCHEDULED polls with `opensAt ≤ now` → OPEN with the roll frozen; an empty roll → CANCELLED "No eligible voters". */
export async function openDuePolls(societyId: number): Promise<number[]> {
  const due = await Poll.findAll({
    where: { societyId, status: 'SCHEDULED', opensAt: { [Op.lte]: now() } },
    attributes: ['id'],
    order: [['opensAt', 'ASC']],
  });
  if (!due.length) return [];
  const ctx = await societyCtx(societyId, 'governance:open-polls');
  const st = await governanceSettings(societyId);
  const done: number[] = [];
  for (const { id } of due) {
    try {
      await govTx(async t => {
        const p = await Poll.findOne({ where: { id, societyId }, transaction: t, lock: t.LOCK.UPDATE });
        if (!p || p.status !== 'SCHEDULED' || new Date(p.opensAt!).getTime() > nowMs()) return;
        if (!(await openLocked(ctx, p, st, t))) await cancelLocked(ctx, p, NO_VOTERS, t);
        done.push(Number(id));
      });
    } catch (err) {
      logger.error({ err, pollId: id, societyId }, 'governance open-polls failed for a poll');
    }
  }
  return done;
}

/** OPEN polls with `closesAt ≤ now` → CLOSED / CLOSED_INVALID with the seal (BR-22-48, BR-22-49, BR-22-83). */
export async function closeDuePolls(societyId: number): Promise<number[]> {
  const due = await Poll.findAll({
    where: { societyId, status: 'OPEN', closesAt: { [Op.lte]: now() } },
    attributes: ['id'],
    order: [['closesAt', 'ASC']],
  });
  if (!due.length) return [];
  const ctx = await societyCtx(societyId, 'governance:close-polls');
  const st = await governanceSettings(societyId);
  const done: number[] = [];
  for (const { id } of due) {
    try {
      await govTx(async t => {
        // FOR UPDATE waits for ballots in flight (BR-22-75)
        const p = await Poll.findOne({ where: { id, societyId }, transaction: t, lock: t.LOCK.UPDATE });
        if (!p || p.status !== 'OPEN' || new Date(p.closesAt!).getTime() > nowMs()) return;
        await closeLocked(ctx, p, st, t);
        done.push(Number(id));
      });
    } catch (err) {
      logger.error({ err, pollId: id, societyId }, 'governance close-polls failed for a poll');
    }
  }
  return done;
}

/** BR-22-54: once, 24 hours before close, to roll rows still ELIGIBLE (not voted). */
export async function sendClosingReminders(societyId: number): Promise<number[]> {
  const due = await Poll.findAll({
    where: {
      societyId,
      status: 'OPEN',
      closingReminderSentAt: null,
      closesAt: { [Op.gt]: now(), [Op.lte]: new Date(nowMs() + 24 * 3_600_000) },
    },
    attributes: ['id'],
  });
  if (!due.length) return [];
  const ctx = await societyCtx(societyId, 'governance:poll-closing-reminder');
  const done: number[] = [];
  for (const { id } of due) {
    await govTx(async t => {
      const p = await Poll.findOne({ where: { id, societyId }, transaction: t, lock: t.LOCK.UPDATE });
      if (!p || p.status !== 'OPEN' || p.closingReminderSentAt) return;
      await p.update({ closingReminderSentAt: now() }, { transaction: t });
      const rows = await PollVote.findAll({
        where: { pollId: Number(id), state: 'ELIGIBLE' },
        attributes: ['unitId', 'userId', 'voterKey', 'eligibleAs'],
        transaction: t,
        logging: false,
      });
      notifyAfterCommit(t, NOTIFY.pollClosingSoon, rollRecipients(rows), pollData(p, tzOf(ctx)), ctx);
      done.push(Number(id));
    });
  }
  return done;
}

/** Fills the 22.3 slots of the foundation job registry (`registerGovernanceJobs` calls this). */
export function registerPollJobs(): void {
  setJobSlot(JOBS.openPolls, async societyId => void (await openDuePolls(societyId)));
  setJobSlot(JOBS.closePolls, async societyId => void (await closeDuePolls(societyId)));
  setJobSlot(JOBS.pollClosingReminder, async societyId => void (await sendClosingReminders(societyId)));
}
