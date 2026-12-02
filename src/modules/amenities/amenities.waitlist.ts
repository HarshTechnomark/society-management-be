import { Op } from 'sequelize';
import { Booking } from '../../models';
import { now } from '../../lib/clock';
import { entitlements } from '../subscriptions/subscriptions.public';
import { AUDIT, ENT, ENTITY, LIMITS, NOTIFY } from './amenities.constants';
import {
  afterBookingWrite,
  expireBooking,
  factsOf,
  notifyBooking,
  saveBooking,
} from './amenities.lifecycle.core';
import { amenityPorts } from './amenities.ports';
import {
  blackoutHit,
  duesCheckApplies,
  holidayHit,
  offerHoldUntil,
  overlapConflict,
  sharedRemaining,
} from './amenities.rules';
import {
  amenityConfigOf,
  amenitySettings,
  amenityTx,
  auditAmenities,
  blackoutsOf,
  holidaySet,
  loadAmenity,
  lockAmenity,
  occupancyOf,
  rulesConfigOf,
  snapshot,
  societyCtx,
} from './amenities.shared';
import { addDaysYmd } from './amenities.time';

/**
 * BR-18-43 waitlist promotion (`amenities:promote-waitlist`): under the amenity lock (BR-18-20) the `WAITLISTED` bookings of the amenity that can
 * still start with the notice are taken in FIFO order (`waitlistedAt, id`); a booking whose rule now fails (blackout, holiday, dues) expires, one
 * whose slot is still taken is skipped, and one whose slot is free gets `HELD`/`OFFER` (the offer blocks the slot, so later rows see it).
 */
const MIN = 60_000;
const unitDatesOf = (b: Booking): string[] =>
  b.nights ? Array.from({ length: Number(b.nights) }, (_, i) => addDaysYmd(b.localDate, i)) : [b.localDate];

export async function promoteWaitlist(
  societyId: number,
  amenityId: number,
): Promise<{ offered: number[]; expired: number[] }> {
  const ctx = await societyCtx(societyId, 'amenities:promote-waitlist');
  const s = await amenitySettings(societyId);
  // BR-18-31: the dues block applies only with the plan key, as on create and accept-offer
  const duesOn = s.duesBlockEnabled && (await entitlements.isFeatureOn(societyId, ENT.duesBlock as never));
  const out = { offered: [] as number[], expired: [] as number[] };
  await amenityTx(async t => {
    const lock = await lockAmenity(societyId, amenityId, t);
    const { amenity, rules } = await loadAmenity(societyId, amenityId, { t });
    const cfg = amenityConfigOf(amenity);
    const r = rulesConfigOf(rules);
    const at = now();
    const rows = await Booking.findAll({
      where: {
        societyId,
        amenityId,
        status: 'WAITLISTED',
        startAt: { [Op.gt]: new Date(at.getTime() + r.minNoticeMinutes * MIN) },
      },
      order: [
        ['waitlistedAt', 'ASC'],
        ['id', 'ASC'],
      ],
      limit: LIMITS.jobBatch,
      transaction: t,
      lock: t.LOCK.UPDATE,
    });
    if (!rows.length || lock.status !== 'ACTIVE') return;
    const from = new Date(Math.min(...rows.map(b => b.startAt.getTime())));
    const to = new Date(Math.max(...rows.map(b => b.blockEndAt.getTime())));
    const occ = await occupancyOf(societyId, amenityId, from, to, t);
    const spans = await blackoutsOf(societyId, amenityId, from, to, t);
    const dates = rows.flatMap(unitDatesOf).sort();
    const holidays = r.closedOnHolidays
      ? await holidaySet(societyId, dates[0]!, dates[dates.length - 1]!)
      : new Set<string>();
    for (const b of rows) {
      let fail: string | null = null;
      const hit = blackoutHit(spans, amenityId, b.startAt, b.endAt);
      if (hit) fail = `Closed: ${hit.title}`;
      else if (holidayHit(r.closedOnHolidays, unitDatesOf(b), holidays)) fail = 'Closed on holidays';
      else if (
        b.unitId &&
        duesCheckApplies({
          enabled: duesOn,
          exempt: r.duesBlockExempt,
          bookedFor: b.bookedFor,
          override: Boolean(b.rulesOverridden),
        })
      ) {
        const balance = await amenityPorts().money.ledgerBalance(societyId, b.unitId, t);
        if (balance > s.duesBlockAbovePaise) fail = 'Dues pending on the flat';
      }
      if (fail) {
        await expireBooking(ctx, b, t, fail);
        out.expired.push(b.id);
        continue;
      }
      const free = b.isExclusive
        ? !overlapConflict(occ, b.startAt, b.blockEndAt, b.id)
        : sharedRemaining(occ, b.startAt, b.endAt, cfg.capacity, b.id) >= b.headcount;
      if (!free) continue;
      const before = snapshot(b);
      await saveBooking(
        ctx,
        b,
        {
          status: 'HELD',
          holdReason: 'OFFER',
          holdExpiresAt: offerHoldUntil(at, s.waitlistOfferMinutes, b.startAt, r.minNoticeMinutes),
        },
        t,
      );
      await auditAmenities(ctx, t, {
        action: AUDIT.offerMade,
        entityType: ENTITY.booking,
        entityId: b.id,
        entityLabel: b.bookingNo,
        before,
        after: snapshot(b),
      });
      notifyBooking(t, NOTIFY.waitlistOffer, b, await factsOf(b, t), {
        extra: { holdExpiresAt: b.holdExpiresAt?.toISOString() },
      });
      afterBookingWrite(ctx, t, b, true);
      occ.push({
        id: b.id,
        unitId: b.unitId,
        bookedFor: b.bookedFor,
        startAt: b.startAt,
        endAt: b.endAt,
        blockEndAt: b.blockEndAt,
        headcount: b.headcount,
        status: 'HELD',
      });
      out.offered.push(b.id);
    }
  });
  return out;
}
