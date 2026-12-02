import { Op } from 'sequelize';
import { AmenityBlackout, AmenityRule, Booking, Society, sequelize } from '../../models';
import { now } from '../../lib/clock';
import { logger } from '../../lib/logger';
import { registerProcessor, registerRepeatable } from '../../lib/queue';
import { AppError } from '../../utils/errors';
import { residents } from '../residents/residents.public';
import { entitlements } from '../subscriptions/subscriptions.public';
import {
  ACTIVE_STATUSES,
  AMENITIES_QUEUE,
  AUDIT,
  BOOKER_LEFT_UNIT,
  ENT,
  ENTITY,
  ERR,
  JOBS,
  JOB_SCHEDULE,
  LIMITS,
  SETTLE_NOW_STATUSES,
  type AmenityJob,
  type EligibleRelation,
} from './amenities.constants';
import { jobMayRun } from './amenities.jobs';
import { lifecycle } from './amenities.lifecycle';
import { lockUnitThenBooking } from './amenities.lifecycle.core';
import { sweepBooking } from './amenities.lifecycle.hooks';
import { settlementDue } from './amenities.rules';
import { amenitySettings, auditAmenities, societyCtx } from './amenities.shared';
import { promoteWaitlist } from './amenities.waitlist';

/**
 * Part 18.2 jobs of queue `amenities` (9.1): `expire-holds` and `settle-deposits` (tag `payments`), `promote-waitlist` and `blackout-cancel`
 * (on events), `revalidate-bookers` (daily). Each booking runs in its own transaction with unit → booking locks and re-checks its state, so a
 * repeat run changes nothing. Payloads hold ids only.
 */
const MIN = 60_000;

/** Per-run cache of the 9.1 gate (state guard by tag + catalogue key). */
function gate(job: AmenityJob) {
  const seen = new Map<number, boolean>();
  return async (societyId: number): Promise<boolean> => {
    if (!seen.has(societyId)) seen.set(societyId, await jobMayRun(societyId, job));
    return seen.get(societyId)!;
  };
}

// ------------------------------------------------------------------ expire-holds (BR-18-29, BR-18-43)
/** HELD past `holdExpiresAt` and WAITLISTED past `startAt − minNotice`, each in its own transaction. */
export async function runExpireHolds(): Promise<{ expired: number; confirmed: number; waiting: number }> {
  const at = now();
  const out = { expired: 0, confirmed: 0, waiting: 0 };
  const held = await Booking.findAll({
    where: { status: 'HELD', holdExpiresAt: { [Op.lte]: at } },
    attributes: ['id', 'societyId'],
    order: [['holdExpiresAt', 'ASC']],
    limit: LIMITS.jobBatch,
  });
  // a waitlisted row is stale when startAt − minNotice ≤ now; minNotice is at most 7 days (LIMITS.noticeMaxMinutes)
  const waiting = await Booking.findAll({
    where: {
      status: 'WAITLISTED',
      startAt: { [Op.lte]: new Date(at.getTime() + LIMITS.noticeMaxMinutes * MIN) },
    },
    attributes: ['id', 'societyId'],
    order: [['startAt', 'ASC']],
    limit: LIMITS.jobBatch,
  });
  const may = gate(JOBS.expireHolds);
  for (const b of [...held, ...waiting]) {
    if (!(await may(b.societyId))) continue;
    try {
      const ctx = await societyCtx(b.societyId, 'amenities:expire-holds');
      const r = await sequelize.transaction(t => sweepBooking(ctx, b.id, t));
      if (r === 'EXPIRED') out.expired += 1;
      else if (r === 'CONFIRMED') out.confirmed += 1;
      else if (r === 'WAIT') out.waiting += 1;
    } catch (err) {
      logger.error({ err, bookingId: b.id }, 'amenities expire-holds failed for a booking');
    }
  }
  return out;
}

// ------------------------------------------------------------------ settle-deposits (BR-18-40)
/** Upper bound of batches per settle run. */
const SETTLE_MAX_BATCHES = 50;

/**
 * HELD deposits due for settlement: CANCELLED / REJECTED / EXPIRED / NO_SHOW at once, COMPLETED after the damage window. Batches (200) list the
 * settle-now rows first, then COMPLETED rows by `endAt`. A society is left out of the later batches of the same run when the gate stops it or when
 * none of its rows in a batch settled: its oldest COMPLETED rows are still inside its damage window, so its newer ones are too. Rows of such
 * societies therefore cannot fill every batch and stall the others. The run stops on a short batch, a batch without progress or after 50 batches.
 * Tag `payments`: suspended and closed societies still settle.
 */
export async function runSettleDeposits(): Promise<{ settled: number }> {
  const at = now();
  const may = gate(JOBS.settleDeposits);
  const left = new Set<number>();
  let settled = 0;
  for (let batch = 0; batch < SETTLE_MAX_BATCHES; batch++) {
    const rows = await Booking.findAll({
      where: {
        depositStatus: 'HELD',
        depositSettleRequestedAt: null,
        damageStatus: { [Op.ne]: 'PROPOSED' },
        ...(left.size ? { societyId: { [Op.notIn]: [...left] } } : {}),
        [Op.or]: [
          { status: { [Op.in]: [...SETTLE_NOW_STATUSES] } },
          { status: 'COMPLETED', endAt: { [Op.lte]: at } },
        ],
      },
      attributes: ['id', 'societyId'],
      order: [
        [sequelize.literal("`status` = 'COMPLETED'"), 'ASC'],
        ['endAt', 'ASC'],
        ['id', 'ASC'],
      ],
      limit: LIMITS.jobBatch,
    });
    const settledIn = new Set<number>();
    let progress = false;
    for (const pre of rows) {
      if (left.has(pre.societyId)) continue;
      if (!(await may(pre.societyId))) {
        left.add(pre.societyId);
        progress = true;
        continue;
      }
      if (await settleOne(pre)) {
        settled += 1;
        progress = true;
        settledIn.add(pre.societyId);
      }
    }
    for (const pre of rows)
      if (!left.has(pre.societyId) && !settledIn.has(pre.societyId)) {
        left.add(pre.societyId);
        progress = true;
      }
    // a short batch was the last one; a batch that left nobody out and settled nothing would repeat itself
    if (rows.length < LIMITS.jobBatch || !progress) break;
  }
  return { settled };
}

/** One deposit in its own transaction (unit → booking locks), re-checked under the lock; false when not due or failed. */
async function settleOne(pre: Booking): Promise<boolean> {
  try {
    const s = await amenitySettings(pre.societyId);
    const ctx = await societyCtx(pre.societyId, 'amenities:settle-deposits');
    const done = await sequelize.transaction(async t => {
      const b = await lockUnitThenBooking(pre.societyId, pre.id, t);
      if (
        !settlementDue({
          status: b.status,
          depositStatus: b.depositStatus,
          depositSettleRequestedAt: b.depositSettleRequestedAt ?? null,
          damageStatus: b.damageStatus,
          endAt: b.endAt,
          damageReportDays: s.damageReportDays,
          now: now(),
        })
      )
        return false;
      const reason = `Booking ${b.bookingNo} settled`;
      await lifecycle.settleDeposit(ctx, b, { deductionPaise: 0, reason }, t);
      await auditAmenities(ctx, t, {
        action: AUDIT.depositReleased,
        entityType: ENTITY.booking,
        entityId: b.id,
        entityLabel: b.bookingNo,
        after: { depositStatus: b.depositStatus, depositSettleRequestedAt: b.depositSettleRequestedAt },
        reason,
      });
      return true;
    });
    return done;
  } catch (err) {
    logger.error({ err, bookingId: pre.id }, 'amenities settle-deposits failed for a booking');
    return false;
  }
}

// ------------------------------------------------------------------ promote-waitlist (BR-18-43)
export async function runPromoteWaitlist(societyId: number, amenityId: number) {
  if (!(await jobMayRun(societyId, JOBS.promoteWaitlist))) return null;
  if (!(await entitlements.isFeatureOn(societyId, ENT.waitlist as never))) return null;
  return promoteWaitlist(societyId, amenityId);
}

// ------------------------------------------------------------------ blackout-cancel (8.7, 9.1)
/** Cancels the active bookings overlapping the blackout (source BLACKOUT, 100 %, `blackoutId`), one transaction each; counts them on the row. */
export async function runBlackoutCancel(
  societyId: number,
  blackoutId: number,
): Promise<{ cancelled: number }> {
  if (!(await jobMayRun(societyId, JOBS.blackoutCancel))) return { cancelled: 0 };
  const bo = await AmenityBlackout.findOne({ where: { id: blackoutId, societyId } });
  if (!bo) return { cancelled: 0 };
  const rows = await Booking.findAll({
    where: {
      societyId,
      ...(bo.amenityId ? { amenityId: bo.amenityId } : {}),
      status: { [Op.in]: [...ACTIVE_STATUSES] },
      startAt: { [Op.lt]: bo.endAt },
      endAt: { [Op.gt]: bo.startAt },
    },
    attributes: ['id'],
    order: [['startAt', 'ASC']],
  });
  const ctx = await societyCtx(societyId, 'amenities:blackout-cancel');
  let cancelled = 0;
  for (const b of rows) {
    try {
      await sequelize.transaction(async t => {
        await lifecycle.cancelBooking(
          ctx,
          b.id,
          { source: 'BLACKOUT', reason: bo.title, blackoutId: bo.id },
          t,
        );
        await AmenityBlackout.increment('cancelledCount', { by: 1, where: { id: bo.id }, transaction: t });
      });
      cancelled += 1;
    } catch (err) {
      // a booking that became final, or CHECKED_IN, meanwhile is skipped
      if (err instanceof AppError && err.code === ERR.invalidState) continue;
      logger.error({ err, bookingId: b.id, blackoutId }, 'amenities blackout-cancel failed for a booking');
    }
  }
  return { cancelled };
}

// ------------------------------------------------------------------ revalidate-bookers (9.1)
const accessRelation = (rel: string): EligibleRelation =>
  rel === 'OWNER' || rel === 'CO_OWNER' ? 'OWNER' : rel === 'TENANT' ? 'TENANT' : 'FAMILY';

/**
 * Future active bookings (and waitlist rows) of a flat whose booker no longer has a link to the flat, when no resident of the flat with an
 * eligible relation remains → cancelled, source SYSTEM, 100 %, reason `BOOKER_LEFT_UNIT`.
 */
export async function runRevalidateBookers(societyId: number): Promise<{ cancelled: number }> {
  if (!(await jobMayRun(societyId, JOBS.revalidateBookers))) return { cancelled: 0 };
  const rows = await Booking.findAll({
    where: {
      societyId,
      bookedFor: 'UNIT',
      isAdminBooking: false,
      status: { [Op.in]: [...ACTIVE_STATUSES.filter(s => s !== 'CHECKED_IN'), 'WAITLISTED'] },
      startAt: { [Op.gt]: now() },
    },
    attributes: ['id', 'unitId', 'bookedByUserId', 'amenityId'],
  });
  const linked = new Map<number, number[]>();
  const unitRelations = new Map<number, Set<EligibleRelation>>();
  const ctx = await societyCtx(societyId, 'amenities:revalidate-bookers');
  let cancelled = 0;
  for (const b of rows) {
    const unitId = b.unitId!;
    if (!linked.has(b.bookedByUserId))
      linked.set(b.bookedByUserId, await residents.unitIdsForUser(societyId, b.bookedByUserId));
    if (linked.get(b.bookedByUserId)!.includes(unitId)) continue;
    if (!unitRelations.has(unitId))
      unitRelations.set(
        unitId,
        new Set(
          (await residents.listForUnit(societyId, unitId)).map(l => accessRelation(String(l.relation))),
        ),
      );
    const r = await AmenityRule.findOne({
      where: { societyId, amenityId: b.amenityId },
      attributes: ['eligibleRelations'],
    });
    const eligible = (r?.eligibleRelations ?? []) as EligibleRelation[];
    if (eligible.some(x => unitRelations.get(unitId)!.has(x))) continue;
    try {
      await sequelize.transaction(t =>
        lifecycle.cancelBooking(ctx, b.id, { source: 'SYSTEM', reason: BOOKER_LEFT_UNIT }, t),
      );
      cancelled += 1;
    } catch (err) {
      if (err instanceof AppError && err.code === ERR.invalidState) continue;
      logger.error({ err, bookingId: b.id }, 'amenities revalidate-bookers failed for a booking');
    }
  }
  return { cancelled };
}
async function eachSociety(fn: (societyId: number) => Promise<unknown>): Promise<void> {
  const ids = (await Society.findAll({ attributes: ['id'] })).map(s => s.id!);
  for (const id of ids)
    try {
      await fn(id);
    } catch (err) {
      logger.error({ err, societyId: id }, 'amenities society job failed');
    }
}

/** One line in `registerAmenityJobs()`. */
export function registerBookingJobs(): void {
  registerProcessor(AMENITIES_QUEUE, JOBS.expireHolds, () => runExpireHolds());
  registerRepeatable(AMENITIES_QUEUE, JOBS.expireHolds, JOB_SCHEDULE['expire-holds']);
  registerProcessor(AMENITIES_QUEUE, JOBS.settleDeposits, () => runSettleDeposits());
  registerRepeatable(AMENITIES_QUEUE, JOBS.settleDeposits, JOB_SCHEDULE['settle-deposits']);
  registerProcessor(AMENITIES_QUEUE, JOBS.promoteWaitlist, data =>
    runPromoteWaitlist(Number(data.societyId), Number(data.amenityId)),
  );
  registerProcessor(AMENITIES_QUEUE, JOBS.blackoutCancel, data =>
    runBlackoutCancel(Number(data.societyId), Number(data.blackoutId)),
  );
  registerProcessor(AMENITIES_QUEUE, JOBS.revalidateBookers, data =>
    data.societyId ? runRevalidateBookers(Number(data.societyId)) : eachSociety(runRevalidateBookers),
  );
  registerRepeatable(AMENITIES_QUEUE, JOBS.revalidateBookers, JOB_SCHEDULE['revalidate-bookers']);
}
