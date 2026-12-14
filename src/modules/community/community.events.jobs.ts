import { Op, QueryTypes } from 'sequelize';
import { CommunityEvent, EventRsvp, GroupMember, Society, sequelize } from '../../models';
import { addHours, now } from '../../lib/clock';
import { logger } from '../../lib/logger';
import type { Ctx } from '../../types/context';
import { getSocietyInfo } from '../access-control/access-control.access';
import { isJobAllowed } from '../societies/societies.public';
import { entitlements } from '../subscriptions/subscriptions.public';
import type { Recipient } from '../communication/communication.types';
import { ENT } from './community.constants';
import { sendCommunityNotification, notifyAfterCommit, toUsers } from './community.notify';
import { communitySettings } from './community.settings';
import { completeEvents } from './community.events.service';
import { eventPorts } from './community.events.ports';
import { lockEvent, tzOf, ymdIn } from './community.events.shared';
import { refundCancelledEvent, sweepWaitlists } from './community.rsvp.service';

/**
 * PART B jobs of queue `community` (9.1): `event-complete` and `event-reminders` every 15 minutes, `waitlist-sweep` every 10 minutes (global
 * sweeps that run per society), `event-fanout` and `event-cancel-refunds` on demand (after commit). Each processor re-reads rows under lock
 * and exits when the work is already done. Societies the module 05 guard stops (tag `normal`) or whose plan lacks
 * `community.events_with_rsvp` are skipped; fee refunds use tag `payments` and ignore the plan (money is always reversed).
 */
export async function jobCtx(societyId: number, requestId: string): Promise<Ctx> {
  const s = await getSocietyInfo(societyId);
  return {
    requestId,
    ip: '',
    userAgent: '',
    society: s ?? { id: societyId, name: '', status: 'ACTIVE', timezone: 'Asia/Kolkata', planKey: '' },
    permissions: new Set(),
    unitIds: [],
    unitLinks: [],
    actorRoleKey: 'system',
  };
}

export async function jobMayRun(societyId: number, tag: 'normal' | 'payments'): Promise<boolean> {
  const s = await Society.findByPk(societyId, { attributes: ['status'] });
  if (!s || !isJobAllowed(s.status as never, tag)) return false;
  if (tag === 'payments') return true;
  return entitlements.isFeatureOn(societyId, ENT.events as never);
}

async function perSociety(
  sql: string,
  at: Date,
  job: string,
  fn: (ctx: Ctx) => Promise<number>,
): Promise<number> {
  const rows = await sequelize.query<{ societyId: number }>(sql, {
    replacements: { at },
    type: QueryTypes.SELECT,
  });
  let n = 0;
  for (const { societyId } of rows) {
    try {
      if (!(await jobMayRun(Number(societyId), 'normal'))) continue;
      n += await fn(await jobCtx(Number(societyId), job));
    } catch (err) {
      logger.error({ err, societyId, job }, `${job} failed for a society`);
    }
  }
  return n;
}

/** `community:event-complete`. */
export const runEventComplete = (at: Date = now()) =>
  perSociety(
    `SELECT DISTINCT societyId FROM events WHERE status = 'PUBLISHED' AND endAt <= :at AND deletedAt IS NULL`,
    at,
    'community:event-complete',
    ctx => completeEvents(ctx, at),
  );

/** `community:waitlist-sweep`. */
export const runWaitlistSweep = (at: Date = now()) =>
  perSociety(
    `SELECT DISTINCT e.societyId FROM events e JOIN event_rsvps r ON r.eventId = e.id AND r.status = 'WAITLISTED'
      WHERE e.status = 'PUBLISHED' AND e.deletedAt IS NULL AND e.endAt > :at`,
    at,
    'community:waitlist-sweep',
    ctx => sweepWaitlists(ctx),
  );

/** Venue words for notices: location name, amenity name or the custom text. */
async function venueName(e: CommunityEvent): Promise<string | null> {
  const p = eventPorts();
  const sid = Number(e.societyId);
  if (e.venueType === 'LOCATION' && e.locationNodeId)
    return (await p.locations.get(sid, Number(e.locationNodeId)))?.name ?? null;
  if (e.venueType === 'BOOKING' && e.bookingId)
    return (await p.bookings.getForLink(sid, Number(e.bookingId)))?.amenityName ?? null;
  return e.venueText ?? null;
}

const usersWith = async (eventId: number, statuses: string[]): Promise<number[]> =>
  (
    await EventRsvp.findAll({
      where: { eventId, status: { [Op.in]: statuses } },
      attributes: ['userId'],
      order: [['id', 'ASC']],
    })
  ).map(r => Number(r.userId));

const chunks = <T>(a: T[], n = 500): T[][] => {
  const out: T[][] = [];
  for (let i = 0; i < a.length; i += n) out.push(a.slice(i, i + n));
  return out;
};

/**
 * BR-26-39 for one society: GOING users get `community.event_reminder` once (`reminderSentAt`, `eventReminderHours` before the start; 0 is
 * off); a linked booking that is no longer CONFIRMED sends `community.event_venue_problem` to the organiser once (`venueAlertSentAt`).
 */
export async function remindEvents(ctx: Ctx, at: Date = now()): Promise<number> {
  const sid = Number(ctx.society!.id);
  const s = await communitySettings(sid);
  let n = 0;
  if (s.eventReminderHours > 0) {
    const due = await CommunityEvent.findAll({
      where: {
        societyId: sid,
        status: 'PUBLISHED',
        reminderSentAt: null,
        startAt: { [Op.gt]: at, [Op.lte]: addHours(at, s.eventReminderHours) },
      },
      attributes: ['id'],
    });
    for (const { id } of due) {
      const sent = await sequelize.transaction(async t => {
        const e = await lockEvent(sid, Number(id), t);
        if (e.status !== 'PUBLISHED' || e.reminderSentAt) return false;
        await e.update({ reminderSentAt: at }, { transaction: t });
        const users = await usersWith(Number(e.id), ['GOING']);
        const data = {
          title: e.title,
          startAt: e.startAt.toISOString(),
          venueName: await venueName(e),
          eventId: Number(e.id),
          link: `/community/events/${e.id}`,
        };
        for (const part of chunks(users))
          notifyAfterCommit(t, {
            templateKey: 'community.event_reminder',
            recipients: toUsers(part),
            data,
            societyId: sid,
            dedupeKey: `er:${e.id}:${ymdIn(tzOf(ctx), at)}`,
          });
        return true;
      });
      if (sent) n += 1;
    }
  }
  const booked = await CommunityEvent.findAll({
    where: {
      societyId: sid,
      status: 'PUBLISHED',
      venueType: 'BOOKING',
      venueAlertSentAt: null,
      startAt: { [Op.gt]: at },
    },
    attributes: ['id', 'bookingId'],
  });
  for (const row of booked) {
    const b = await eventPorts().bookings.getForLink(sid, Number(row.bookingId));
    if (b && b.status === 'CONFIRMED') continue;
    const sent = await sequelize.transaction(async t => {
      const e = await lockEvent(sid, Number(row.id), t);
      if (e.status !== 'PUBLISHED' || e.venueAlertSentAt) return false;
      await e.update({ venueAlertSentAt: at }, { transaction: t });
      notifyAfterCommit(t, {
        templateKey: 'community.event_venue_problem',
        recipients: toUsers([Number(e.organiserUserId)]),
        data: {
          title: e.title,
          bookingStatus: b?.status ?? 'MISSING',
          eventId: Number(e.id),
          link: `/community/events/${e.id}`,
        },
        societyId: sid,
      });
      return true;
    });
    if (sent) n += 1;
  }
  return n;
}

/** `community:event-reminders`. */
export const runEventReminders = (at: Date = now()) =>
  perSociety(
    `SELECT DISTINCT societyId FROM events WHERE status = 'PUBLISHED' AND startAt > :at AND deletedAt IS NULL`,
    at,
    'community:event-reminders',
    ctx => remindEvents(ctx, at),
  );

/**
 * `community:event-fanout` `{ societyId, eventId, eventKey }`: `published` → `community.event_published` to the audience (module 16
 * audience recipients for ALL / OWNERS / TENANTS / BUILDING; ACTIVE group members in pages of 500 for GROUP, without the organiser);
 * `updated` → `community.event_updated` to GOING and WAITLISTED users in pages of 500. Returns the number of notify calls.
 */
export async function runEventFanout(data: Record<string, unknown>): Promise<number> {
  const societyId = Number(data.societyId);
  const eventId = Number(data.eventId);
  if (!(await jobMayRun(societyId, 'normal'))) return 0;
  const e = await CommunityEvent.findOne({ where: { id: eventId, societyId } });
  if (!e || e.status !== 'PUBLISHED') return 0;
  const payload = {
    title: e.title,
    startAt: e.startAt.toISOString(),
    venueName: await venueName(e),
    eventId,
    link: `/community/events/${eventId}`,
  };
  let groups: Recipient[][];
  if (data.eventKey === 'updated')
    groups = chunks(await usersWith(eventId, ['GOING', 'WAITLISTED'])).map(toUsers);
  else if (e.audience === 'GROUP') {
    const members = await GroupMember.findAll({
      where: { groupId: e.groupId!, status: 'ACTIVE', userId: { [Op.ne]: e.organiserUserId } },
      attributes: ['userId'],
      order: [['id', 'ASC']],
    });
    groups = chunks(members.map(m => Number(m.userId))).map(toUsers);
  } else {
    const audience =
      e.audience === 'BUILDING'
        ? { type: 'BUILDINGS' as const, ids: [Number(e.buildingId)] }
        : e.audience === 'OWNERS'
          ? { type: 'ALL' as const, relation: 'OWNERS' as const }
          : e.audience === 'TENANTS'
            ? { type: 'ALL' as const, relation: 'TENANTS' as const }
            : { type: 'ALL' as const };
    groups = [[{ audience }]];
  }
  const templateKey = data.eventKey === 'updated' ? 'community.event_updated' : 'community.event_published';
  for (const recipients of groups)
    await sendCommunityNotification({ templateKey, recipients, data: payload, societyId });
  return groups.length;
}

/** `community:event-cancel-refunds` `{ societyId, eventId }` (BR-26-36). Module 11 errors other than INVOICE_HAS_ALLOCATIONS throw (retry). */
export async function runEventCancelRefunds(data: Record<string, unknown>): Promise<number> {
  const societyId = Number(data.societyId);
  if (!(await jobMayRun(societyId, 'payments'))) return 0;
  const ctx = await jobCtx(societyId, 'community:event-cancel-refunds');
  return (await refundCancelledEvent(ctx, Number(data.eventId))).reversed;
}
