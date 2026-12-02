import { QueryTypes } from 'sequelize';
import { AmenityRule, sequelize } from '../../models';
import { now } from '../../lib/clock';
import { logger } from '../../lib/logger';
import { registerProcessor, registerRepeatable } from '../../lib/queue';
import {
  AMENITIES_QUEUE,
  ENTITY,
  JOBS,
  JOB_SCHEDULE,
  LIMITS,
  NOTIFY,
  type AmenityJob,
} from './amenities.constants';
import { jobMayRun } from './amenities.jobs';
import { completeBooking, markNoShow, notifyData } from './amenities.ops.service';
import { completionDue, noShowDue } from './amenities.rules';
import { amenitySettings, lockBooking, notifyAfterCommit, societyCtx } from './amenities.shared';

/**
 * Part 18.3 jobs of queue `amenities` (9.1): `no-show` and `complete` every 5 minutes, `reminders` every 15 minutes. Each sweep reads batches
 * (200) across societies, skips societies the module 05 guard or the plan stops (`jobMayRun`), and changes each booking in its own transaction
 * after re-checking the rule under the booking lock (idempotent). Skipped societies are excluded from the next batch of the same run, so rows of
 * suspended, closed or downgraded societies (which never change) cannot fill every batch and stall the other societies.
 */

type Candidate = { id: number; societyId: number };
/** Upper bound of batches per run. */
const MAX_BATCHES = 50;

/** ` AND <col> NOT IN (…)` for the societies skipped earlier in this run (empty when none). */
const notInSocieties = (col: string, skipped: ReadonlySet<number>): string =>
  skipped.size ? ` AND ${col} NOT IN (${[...skipped].map(Number).join(',')})` : '';

async function sweep(
  select: (skipped: ReadonlySet<number>) => Promise<Candidate[]>,
  job: AmenityJob,
  fn: (societyId: number, ids: number[]) => Promise<number>,
): Promise<number> {
  const skipped = new Set<number>();
  let done = 0;
  for (let batch = 0; batch < MAX_BATCHES; batch++) {
    const rows = await select(skipped);
    const groups = new Map<number, number[]>();
    for (const r of rows)
      groups.set(Number(r.societyId), [...(groups.get(Number(r.societyId)) ?? []), Number(r.id)]);
    let progress = false;
    for (const [societyId, ids] of groups) {
      try {
        if (!(await jobMayRun(societyId, job))) {
          skipped.add(societyId);
          progress = true;
          continue;
        }
        const n = await fn(societyId, ids);
        done += n;
        if (n > 0) progress = true;
      } catch (err) {
        logger.error({ err, societyId, job }, `amenities:${job} failed for a society`);
      }
    }
    // a short batch was the last one; a batch that skipped nobody new and changed nothing would repeat itself
    if (rows.length < LIMITS.jobBatch || !progress) break;
  }
  return done;
}

const checkInRequiredOf = async (amenityId: number): Promise<boolean> =>
  Boolean(
    (await AmenityRule.findOne({ where: { amenityId }, attributes: ['checkInRequired'] }))?.checkInRequired,
  );

/** BR-18-37: CONFIRMED bookings that need check-in and passed `min(startAt + noShowAfterMinutes, endAt)` → NO_SHOW. */
export async function runNoShow(at: Date = now()): Promise<number> {
  const select = (skipped: ReadonlySet<number>) =>
    sequelize.query<Candidate>(
      `SELECT b.id, b.societyId FROM bookings b JOIN amenity_rules r ON r.amenityId = b.amenityId
        WHERE b.status = 'CONFIRMED' AND r.checkInRequired = 1 AND b.startAt <= ?${notInSocieties('b.societyId', skipped)}
        ORDER BY b.startAt ASC, b.id ASC LIMIT ${LIMITS.jobBatch}`,
      { replacements: [at], type: QueryTypes.SELECT },
    );
  return sweep(select, JOBS.noShow, async (societyId, ids) => {
    const s = await amenitySettings(societyId);
    const ctx = await societyCtx(societyId, 'amenities:no-show');
    let n = 0;
    for (const id of ids) {
      try {
        const changed = await sequelize.transaction(async t => {
          const b = await lockBooking(societyId, id, t);
          const due = noShowDue({
            status: b.status,
            checkInRequired: await checkInRequiredOf(b.amenityId),
            startAt: b.startAt,
            endAt: b.endAt,
            now: at,
            afterMinutes: s.noShowAfterMinutes,
          });
          if (!due) return false;
          await markNoShow(ctx, b, t);
          return true;
        });
        if (changed) n += 1;
      } catch (err) {
        logger.error({ err, bookingId: id }, 'amenities:no-show failed for a booking');
      }
    }
    return n;
  });
}

/** BR-18-38: CHECKED_IN past the end, or CONFIRMED past the end without check-in → COMPLETED. */
export async function runComplete(at: Date = now()): Promise<number> {
  const select = (skipped: ReadonlySet<number>) =>
    sequelize.query<Candidate>(
      `SELECT b.id, b.societyId FROM bookings b JOIN amenity_rules r ON r.amenityId = b.amenityId
        WHERE b.endAt <= ? AND (b.status = 'CHECKED_IN' OR (b.status = 'CONFIRMED' AND r.checkInRequired = 0))${notInSocieties('b.societyId', skipped)}
        ORDER BY b.endAt ASC, b.id ASC LIMIT ${LIMITS.jobBatch}`,
      { replacements: [at], type: QueryTypes.SELECT },
    );
  return sweep(select, JOBS.complete, async (societyId, ids) => {
    const ctx = await societyCtx(societyId, 'amenities:complete');
    let n = 0;
    for (const id of ids) {
      try {
        const changed = await sequelize.transaction(async t => {
          const b = await lockBooking(societyId, id, t);
          const due = completionDue({
            status: b.status,
            checkInRequired: await checkInRequiredOf(b.amenityId),
            endAt: b.endAt,
            now: at,
          });
          if (!due) return false;
          await completeBooking(ctx, b, t);
          return true;
        });
        if (changed) n += 1;
      } catch (err) {
        logger.error({ err, bookingId: id }, 'amenities:complete failed for a booking');
      }
    }
    return n;
  });
}

const MAX_REMINDER_HOURS = 72;
/** 9.1 reminders: CONFIRMED bookings starting within `reminderHoursBefore` hours (0 = off), `remindedAt` NULL → notify, set `remindedAt`. */
export async function runReminders(at: Date = now()): Promise<number> {
  const select = (skipped: ReadonlySet<number>) =>
    sequelize.query<Candidate>(
      `SELECT id, societyId FROM bookings
        WHERE status = 'CONFIRMED' AND remindedAt IS NULL AND startAt > ? AND startAt <= ?${notInSocieties('societyId', skipped)}
        ORDER BY startAt ASC, id ASC LIMIT ${LIMITS.jobBatch}`,
      {
        replacements: [at, new Date(at.getTime() + MAX_REMINDER_HOURS * 3_600_000)],
        type: QueryTypes.SELECT,
      },
    );
  return sweep(select, JOBS.reminders, async (societyId, ids) => {
    const hours = (await amenitySettings(societyId)).reminderHoursBefore;
    if (!hours) return 0;
    const until = at.getTime() + hours * 3_600_000;
    let n = 0;
    for (const id of ids) {
      try {
        const sent = await sequelize.transaction(async t => {
          const b = await lockBooking(societyId, id, t);
          if (b.status !== 'CONFIRMED' || b.remindedAt || b.startAt.getTime() > until) return false;
          await b.update({ remindedAt: at }, { transaction: t });
          notifyAfterCommit(t, NOTIFY.bookingReminder, [b.bookedByUserId], await notifyData(b, t), {
            societyId,
            sourceType: ENTITY.booking,
            sourceId: b.id,
          });
          return true;
        });
        if (sent) n += 1;
      } catch (err) {
        logger.error({ err, bookingId: id }, 'amenities:reminders failed for a booking');
      }
    }
    return n;
  });
}

/** One line in `registerAmenityJobs()`. */
export function registerOpsJobs(): void {
  registerProcessor(AMENITIES_QUEUE, JOBS.noShow, async () => runNoShow());
  registerProcessor(AMENITIES_QUEUE, JOBS.complete, async () => runComplete());
  registerProcessor(AMENITIES_QUEUE, JOBS.reminders, async () => runReminders());
  registerRepeatable(AMENITIES_QUEUE, JOBS.noShow, JOB_SCHEDULE[JOBS.noShow]);
  registerRepeatable(AMENITIES_QUEUE, JOBS.complete, JOB_SCHEDULE[JOBS.complete]);
  registerRepeatable(AMENITIES_QUEUE, JOBS.reminders, JOB_SCHEDULE[JOBS.reminders]);
}
