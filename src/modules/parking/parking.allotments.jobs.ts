import { Op, QueryTypes } from 'sequelize';
import { SlotAllotment, Unit, VehicleSticker, sequelize } from '../../models';
import { now } from '../../lib/clock';
import { logger } from '../../lib/logger';
import { registerProcessor, registerRepeatable } from '../../lib/queue';
import { entitlements } from '../subscriptions/subscriptions.public';
import { AUDIT, ENT, ENTITY, JOBS, JOB_SCHEDULE, NOTIFY, PARKING_QUEUE, PERM } from './parking.constants';
import { jobMayRun } from './parking.jobs';
import { findConflict } from './parking.rules';
import {
  auditParking,
  lockAllotment,
  lockSlot,
  lockSticker,
  lockUnit,
  membersWith,
  notifyAfterCommit,
  openSpans,
  parkingTx,
  recomputePriorityGroups,
  slotsChangedAfterCommit,
  snapshot,
  societyCtx,
  touchReports,
  unitChangedAfterCommit,
  vehiclesChangedAfterCommit,
} from './parking.shared';
import { allotmentMachine, stickerMachine } from './parking.state';
import { DEFAULT_TZ, todayIn } from './parking.time';
import { allotNotifyData, raiseActivationCharge } from './parking.allotments.core';
import { runEvBilling, runMonthlyCharges } from './parking.charges.service';

/**
 * Part 19.1 jobs of queue `parking` (9.1): `daily` (00:10 activation, expiry, sticker expiry, priority groups), `monthly-charges`, `ev-billing`
 * (in `parking.charges.service.ts`) and `integrity-check` (04:00, read-only). Each processor walks the societies itself, skips those the module 05
 * guard or the plan stops (`jobMayRun`), and changes each row in its own transaction after re-checking it under lock (idempotent).
 */

type Row = { id: number; societyId: number };
const societiesOf = (rows: Row[]): Map<number, number[]> => {
  const m = new Map<number, number[]>();
  for (const r of rows) m.set(Number(r.societyId), [...(m.get(Number(r.societyId)) ?? []), Number(r.id)]);
  return m;
};

/** One society's daily pass at `at` (exported for tests). Returns what changed. */
export async function dailyFor(
  societyId: number,
  at: Date = now(),
): Promise<{ activated: number; conflicts: number; ended: number; stickersExpired: number }> {
  const ctx = await societyCtx(societyId, 'parking:daily');
  const today = todayIn(at, ctx.society?.timezone || DEFAULT_TZ);
  const out = { activated: 0, conflicts: 0, ended: 0, stickersExpired: 0 };
  // SCHEDULED holder / rental allotments whose start has come → ACTIVE (BR-19-12 re-checked under the slot lock)
  const scheduled = await SlotAllotment.findAll({
    where: { societyId, status: 'SCHEDULED', tenure: { [Op.ne]: 'GUEST' }, fromDate: { [Op.lte]: today } },
    attributes: ['id', 'slotId', 'unitId'],
    order: [
      ['fromDate', 'ASC'],
      ['id', 'ASC'],
    ],
  });
  for (const s of scheduled) {
    try {
      const r = await parkingTx(async t => {
        if (s.unitId) await lockUnit(societyId, s.unitId, t).catch(() => null);
        const slot = await lockSlot(societyId, s.slotId, t, { allowArchived: true });
        const a = await lockAllotment(societyId, s.id, t);
        if (a.status !== 'SCHEDULED' || a.fromDate > today) return 'skip' as const;
        const clash = findConflict(a, await openSpans(societyId, a.slotId, t), [a.id]);
        if (clash) {
          const admins = await membersWith(societyId, PERM.slotsEdit);
          const unit = a.unitId
            ? await Unit.findOne({ where: { id: a.unitId }, attributes: ['label'], transaction: t })
            : null;
          notifyAfterCommit(
            t,
            NOTIFY.allotmentConflict,
            admins,
            allotNotifyData(a, slot.slotCode, unit?.label ?? ''),
            {
              societyId,
              dedupeKey: `parking-conflict:${a.id}:${today}`,
              sourceType: ENTITY.allotment,
              sourceId: a.id,
            },
          );
          return 'conflict' as const;
        }
        const before = snapshot(a);
        await a.update(
          { status: allotmentMachine.assert(a.status, 'ACTIVATE'), version: a.version + 1 },
          { transaction: t },
        );
        await auditParking(ctx, t, {
          action: AUDIT.allotmentActivated,
          entityType: ENTITY.allotment,
          entityId: a.id,
          entityLabel: slot.slotCode,
          before,
          after: snapshot(a),
        });
        // BR-19-20 charge at activation (a module 11 error rolls back only the charge: the allotment still starts; the monthly run retries)
        if (
          a.chargeMode === 'MONTHLY_ADHOC' &&
          (await entitlements.isFeatureOn(societyId, ENT.charges as never))
        )
          try {
            await sequelize.transaction({ transaction: t }, sp => raiseActivationCharge(ctx, a, sp));
          } catch (err) {
            logger.warn({ err, allotmentId: a.id }, 'parking:daily activation charge failed');
            await a.reload({ transaction: t });
          }
        if (a.unitId) await recomputePriorityGroups(societyId, a.unitId, today, t);
        unitChangedAfterCommit(t, a.unitId);
        slotsChangedAfterCommit(t, societyId, [a.slotId]);
        vehiclesChangedAfterCommit(t, societyId);
        touchReports(t, societyId);
        return 'activated' as const;
      });
      if (r === 'activated') out.activated++;
      if (r === 'conflict') out.conflicts++;
    } catch (err) {
      logger.error({ err, allotmentId: s.id }, 'parking:daily activation failed');
    }
  }
  // ACTIVE with toDate < today → ENDED (the recorded reason, else EXPIRED)
  const expired = await SlotAllotment.findAll({
    where: { societyId, status: 'ACTIVE', tenure: { [Op.ne]: 'GUEST' }, toDate: { [Op.lt]: today } },
    attributes: ['id', 'slotId'],
    order: [['id', 'ASC']],
  });
  for (const e of expired) {
    try {
      const ended = await parkingTx(async t => {
        const slot = await lockSlot(societyId, e.slotId, t, { allowArchived: true });
        const a = await lockAllotment(societyId, e.id, t);
        if (a.status !== 'ACTIVE' || a.toDate === null || a.toDate >= today) return false;
        // an end set by a route (end, transfer, swap, PATCH toDate) already told the flat; a natural expiry has no reason yet
        const natural = a.endReason === null;
        const before = snapshot(a);
        await a.update(
          {
            status: allotmentMachine.assert(a.status, 'END'),
            endReason: a.endReason ?? 'EXPIRED',
            endedAt: a.endedAt ?? at,
            version: a.version + 1,
          },
          { transaction: t },
        );
        await auditParking(ctx, t, {
          action: AUDIT.allotmentEnded,
          entityType: ENTITY.allotment,
          entityId: a.id,
          before,
          after: snapshot(a),
          reason: a.endReason,
        });
        // §10 `parking.allotment_ended` to the flat (once per allotment: the dedupe key survives a retried run)
        if (natural && a.unitId) {
          const unit = await Unit.findOne({ where: { id: a.unitId }, attributes: ['label'], transaction: t });
          notifyAfterCommit(
            t,
            NOTIFY.allotmentEnded,
            [{ unitId: a.unitId }],
            allotNotifyData(a, slot.slotCode, unit?.label ?? ''),
            {
              societyId,
              dedupeKey: `parking-allotment-ended:${a.id}`,
              sourceType: ENTITY.allotment,
              sourceId: a.id,
            },
          );
        }
        if (a.unitId) await recomputePriorityGroups(societyId, a.unitId, today, t);
        unitChangedAfterCommit(t, a.unitId);
        slotsChangedAfterCommit(t, societyId, [a.slotId]);
        vehiclesChangedAfterCommit(t, societyId);
        touchReports(t, societyId);
        return true;
      });
      if (ended) out.ended++;
    } catch (err) {
      logger.error({ err, allotmentId: e.id }, 'parking:daily expiry failed');
    }
  }
  // ISSUED stickers past validTo → EXPIRED (only with `parking.sticker_renewal_cycle`: without it stickers never expire)
  if (await entitlements.isFeatureOn(societyId, ENT.stickerRenewal as never)) {
    const stickers = await VehicleSticker.findAll({
      where: { societyId, status: 'ISSUED', validTo: { [Op.lt]: today } },
      attributes: ['id'],
      order: [['id', 'ASC']],
    });
    for (const st of stickers) {
      try {
        const done = await parkingTx(async t => {
          const row = await lockSticker(societyId, st.id, t);
          if (row.status !== 'ISSUED' || row.validTo === null || row.validTo >= today) return false;
          const before = snapshot(row);
          await row.update(
            { status: stickerMachine.assert(row.status, 'EXPIRE'), version: row.version + 1 },
            { transaction: t },
          );
          await auditParking(ctx, t, {
            action: AUDIT.stickerExpired,
            entityType: ENTITY.sticker,
            entityId: row.id,
            entityLabel: row.stickerNo,
            before,
            after: snapshot(row),
          });
          vehiclesChangedAfterCommit(t, societyId);
          unitChangedAfterCommit(t, row.unitId);
          touchReports(t, societyId);
          return true;
        });
        if (done) out.stickersExpired++;
      } catch (err) {
        logger.error({ err, stickerId: st.id }, 'parking:daily sticker expiry failed');
      }
    }
  }
  return out;
}

/** 9.1 `parking:daily` over every society with work. */
export async function runDaily(at: Date = now()): Promise<number> {
  const rows = await sequelize.query<Row>(
    `SELECT id, societyId FROM slot_allotments WHERE tenure <> 'GUEST' AND (status = 'SCHEDULED' OR (status = 'ACTIVE' AND toDate IS NOT NULL))
     UNION ALL SELECT id, societyId FROM vehicle_stickers WHERE status = 'ISSUED' AND validTo IS NOT NULL`,
    { type: QueryTypes.SELECT },
  );
  let n = 0;
  for (const societyId of societiesOf(rows).keys()) {
    try {
      if (!(await jobMayRun(societyId, JOBS.daily))) continue;
      const r = await dailyFor(societyId, at);
      n += r.activated + r.ended + r.stickersExpired;
    } catch (err) {
      logger.error({ err, societyId }, 'parking:daily failed for a society');
    }
  }
  return n;
}

/** 9.1 `parking:integrity-check` (read-only): overlapping open holder/holder or user/user allotments of one slot, logged with `PARKING_OVERLAP`. */
export async function runIntegrityCheck(): Promise<
  { societyId: number; slotId: number; a: number; b: number }[]
> {
  const rows = await sequelize.query<{ societyId: number; slotId: number; a: number; b: number }>(
    `SELECT x.societyId, x.slotId, x.id AS a, y.id AS b
       FROM slot_allotments x JOIN slot_allotments y
         ON y.societyId = x.societyId AND y.slotId = x.slotId AND y.id > x.id
      WHERE x.status IN ('SCHEDULED','ACTIVE') AND y.status IN ('SCHEDULED','ACTIVE')
        AND x.tenure <> 'GUEST' AND y.tenure <> 'GUEST'
        AND (x.parentAllotmentId IS NULL) = (y.parentAllotmentId IS NULL)
        AND x.fromDate <= COALESCE(y.toDate, '9999-12-31') AND y.fromDate <= COALESCE(x.toDate, '9999-12-31')
      ORDER BY x.societyId, x.slotId, x.id`,
    { type: QueryTypes.SELECT },
  );
  const out: { societyId: number; slotId: number; a: number; b: number }[] = [];
  const allowed = new Map<number, boolean>();
  for (const r of rows) {
    const sid = Number(r.societyId);
    if (!allowed.has(sid)) allowed.set(sid, await jobMayRun(sid, JOBS.integrityCheck));
    if (!allowed.get(sid)) continue;
    const item = { societyId: sid, slotId: Number(r.slotId), a: Number(r.a), b: Number(r.b) };
    out.push(item);
    logger.warn({ tag: 'PARKING_OVERLAP', ...item }, 'PARKING_OVERLAP: overlapping parking allotments');
  }
  return out;
}

/** One line in `registerParkingJobs()`: the four 19.1 jobs. */
export function registerSlotJobs(): void {
  registerProcessor(PARKING_QUEUE, JOBS.daily, async () => runDaily());
  registerProcessor(PARKING_QUEUE, JOBS.monthlyCharges, async () => runMonthlyCharges());
  registerProcessor(PARKING_QUEUE, JOBS.evBilling, async () => runEvBilling());
  registerProcessor(PARKING_QUEUE, JOBS.integrityCheck, async () => runIntegrityCheck());
  registerRepeatable(PARKING_QUEUE, JOBS.daily, JOB_SCHEDULE[JOBS.daily]);
  registerRepeatable(PARKING_QUEUE, JOBS.monthlyCharges, JOB_SCHEDULE[JOBS.monthlyCharges]);
  registerRepeatable(PARKING_QUEUE, JOBS.evBilling, JOB_SCHEDULE[JOBS.evBilling]);
  registerRepeatable(PARKING_QUEUE, JOBS.integrityCheck, JOB_SCHEDULE[JOBS.integrityCheck]);
}
