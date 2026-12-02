import { Op } from 'sequelize';
import { Notification, ParkingSlot, ParkingWaitlist } from '../../models';
import { now } from '../../lib/clock';
import { logger } from '../../lib/logger';
import { registerProcessor, registerRepeatable } from '../../lib/queue';
import { AUDIT, ENTITY, JOBS, JOB_SCHEDULE, LIMITS, NOTIFY, PARKING_QUEUE } from './parking.constants';
import { notify } from '../communication/communication.public';
import { jobMayRun } from './parking.jobs';
import { auditParking, parkingTx, snapshot, societyCtx, unitLabels } from './parking.shared';
import { waitlistMachine } from './parking.state';
import { offerNextRank, queueChangedAfterCommit } from './parking.waitlist.service';

/**
 * Part 19.4 job `parking:waitlist-offers` (9.1, hourly): OFFERED entries past `offerExpiresAt` → EXPIRED (audit `parking.waitlist.expired`) and,
 * for a draw offer, the slot passes to the next WAITING rank (BR-19-55); `parking.waitlist_offer_expiring` once per offer, in the first run
 * that finds it ending within 24 hours and not yet reminded (a missed hourly run still sends it). The dedupe key
 * `parking-offer-expiring:<id>:<offerExpiresAt>` marks it sent: a retried or overlapping run skips it, and module 16 drops a racing duplicate
 * (unique `recipientKey, channel, dedupeKey`); a new offer has a new deadline and so a new key. Each entry changes in its own transaction under the slot and entry locks
 * (status guard re-checked, so a repeated run changes nothing). Societies the module 05 guard or the plan stops are skipped.
 */
const BATCH = 500;

export async function runWaitlistOffers(at: Date = now()): Promise<{ expired: number; reminded: number }> {
  let expired = 0;
  let reminded = 0;
  const due = await ParkingWaitlist.findAll({
    where: { status: 'OFFERED', offerExpiresAt: { [Op.lt]: at } },
    attributes: ['id', 'societyId'],
    order: [
      ['offerExpiresAt', 'ASC'],
      ['id', 'ASC'],
    ],
    limit: BATCH,
  });
  const soonTo = new Date(at.getTime() + LIMITS.offerExpiringHours * 3_600_000);
  const soon = await ParkingWaitlist.findAll({
    where: { status: 'OFFERED', offerExpiresAt: { [Op.gt]: at, [Op.lte]: soonTo } },
    attributes: ['id', 'societyId'],
    order: [['id', 'ASC']],
    limit: BATCH,
  });
  const allowed = new Map<number, boolean>();
  const mayRun = async (societyId: number) => {
    if (!allowed.has(societyId)) allowed.set(societyId, await jobMayRun(societyId, JOBS.waitlistOffers));
    return allowed.get(societyId)!;
  };

  for (const row of due) {
    try {
      if (!(await mayRun(row.societyId))) continue;
      if (await expireOne(row.societyId, row.id, at)) expired++;
    } catch (err) {
      logger.error({ err, entryId: row.id }, 'parking:waitlist-offers expiry failed');
    }
  }
  for (const row of soon) {
    try {
      if (!(await mayRun(row.societyId))) continue;
      const e = await ParkingWaitlist.findOne({ where: { id: row.id, status: 'OFFERED' } });
      if (!e?.offeredSlotId || !e.offerExpiresAt || e.offerExpiresAt.getTime() <= at.getTime()) continue;
      const dedupeKey = offerReminderKey(e.id, e.offerExpiresAt);
      if (await reminderSent(e.societyId, dedupeKey)) continue;
      const slot = await ParkingSlot.findByPk(e.offeredSlotId, { attributes: ['slotCode'] });
      const label = (await unitLabels(e.societyId, [e.unitId])).get(e.unitId) ?? '';
      await notify(
        NOTIFY.waitlistOfferExpiring,
        [{ unitId: e.unitId, relation: 'ANY' }],
        {
          waitlistId: e.id,
          unitLabel: label,
          slotCode: slot?.slotCode ?? '',
          vehicleClass: e.vehicleClass,
          offerExpiresAt: e.offerExpiresAt.toISOString(),
        },
        { societyId: e.societyId, dedupeKey, sourceType: ENTITY.waitlist, sourceId: e.id },
      );
      reminded++;
    } catch (err) {
      logger.error({ err, entryId: row.id }, 'parking:waitlist-offers reminder failed');
    }
  }
  return { expired, reminded };
}

/** The caller dedupe key of one offer's 24-hour reminder (module 16 stores it as `<templateKey>|<key>`). */
export const offerReminderKey = (id: number, offerExpiresAt: Date): string =>
  `parking-offer-expiring:${id}:${offerExpiresAt.toISOString()}`;
/** The sent marker: a notification row with that dedupe key exists for the society. */
async function reminderSent(societyId: number, key: string): Promise<boolean> {
  const stored = `${NOTIFY.waitlistOfferExpiring}|${key}`;
  return (await Notification.count({ where: { societyId, dedupeKey: stored } })) > 0;
}

/** One expiry under the slot → entry locks; false when another run or an accept got there first. */
async function expireOne(societyId: number, id: number, at: Date): Promise<boolean> {
  const pre = await ParkingWaitlist.findOne({ where: { id, societyId } });
  if (!pre?.offeredSlotId) return false;
  const ctx = await societyCtx(societyId, 'parking:waitlist-offers');
  return parkingTx(async t => {
    const slot = await ParkingSlot.findOne({
      where: { id: pre.offeredSlotId!, societyId },
      transaction: t,
      lock: t.LOCK.UPDATE,
    });
    const e = await ParkingWaitlist.findOne({
      where: { id, societyId },
      transaction: t,
      lock: t.LOCK.UPDATE,
    });
    if (!e || e.status !== 'OFFERED' || !e.offerExpiresAt || e.offerExpiresAt.getTime() >= at.getTime())
      return false;
    const before = snapshot(e);
    await e.update(
      {
        status: waitlistMachine.assert(e.status, 'EXPIRE'),
        closedAt: at,
        closedReason: 'Offer not accepted in time',
        version: e.version + 1,
        updatedBy: null,
      },
      { transaction: t },
    );
    await auditParking(ctx, t, {
      action: AUDIT.waitlistExpired,
      entityType: ENTITY.waitlist,
      entityId: e.id,
      before,
      after: snapshot(e),
    });
    queueChangedAfterCommit(t, societyId, e.vehicleClass, [e.unitId]);
    if (slot && slot.id === e.offeredSlotId) await offerNextRank(ctx, e, slot, t);
    return true;
  });
}

export function registerWaitlistJobs(): void {
  registerProcessor(PARKING_QUEUE, JOBS.waitlistOffers, async () => runWaitlistOffers());
  registerRepeatable(PARKING_QUEUE, JOBS.waitlistOffers, JOB_SCHEDULE[JOBS.waitlistOffers]);
}
