import { Op, QueryTypes, literal, type Transaction } from 'sequelize';
import { CommunityEvent, EventRsvp, sequelize } from '../../models';
import { now } from '../../lib/clock';
import { logger } from '../../lib/logger';
import type { Ctx } from '../../types/context';
import { AppError, ValidationError } from '../../utils/errors';
import { ENTITY, ERR, PERM, type RsvpStatus } from './community.constants';
import { assertWriter, has, societyIdOf, userIdOf } from './community.access';
import { communityAudit } from './community.audit';
import { communityError, invalidState, permissionDenied } from './community.errors';
import { notifyAfterCommit, toUsers } from './community.notify';
import { emitAfterCommit, ROOM, RT } from './community.realtime';
import { communitySettings, type CommunitySettings } from './community.settings';
import { page } from './community.paging';
import {
  attendeeDtos,
  isEventManager,
  seatsLeft,
  waitlistPositions,
  type AttendeeDto,
  type RsvpResultDto,
} from './community.events.dto';
import { eventPorts } from './community.events.ports';
import { lockEvent, savepoint, tzOf, visibleEvent, ymdIn } from './community.events.shared';
import type { RsvpBody } from './community.events.validation';

/**
 * PART B: RSVP, capacity, waitlist and fees (8.17, 8.18, BR-26-31 to 36, 6.4). Every change locks the event row first (`FOR UPDATE`), so
 * `confirmedHeadCount` never passes `capacity` under concurrent RSVPs (14, T26-29/30). Fees go through module 11 only
 * (`invoices.createAdHoc`, `cancelBySource`, `creditBySource`); this module posts no ledger entries.
 */

const link = (eventId: number) => `/community/events/${eventId}`;
const ACTIVE_RSVP: RsvpStatus[] = ['GOING', 'WAITLISTED', 'MAYBE'];
const CHARGE_HEAD_CODES = new Set([
  'CHARGE_HEAD_NOT_ALLOWED',
  'CHARGE_HEAD_ARCHIVED',
  'CHARGE_HEAD_NOT_FOUND',
]);
const codeOf = (err: unknown): string | undefined => (err as { code?: string } | null)?.code;

// ------------------------------------------------------------------ fees (BR-26-35, 36)

/** BR-26-35: bills a GOING RSVP of a PER_HEAD event (`feePerHeadPaise × headCount`, refType `event_rsvp`) inside `t`. */
export async function billRsvp(
  ctx: Ctx,
  e: CommunityEvent,
  r: EventRsvp,
  s: CommunitySettings,
  t: Transaction,
): Promise<void> {
  if (e.feeMode !== 'PER_HEAD' || !e.feePerHeadPaise || !e.feeDueDate) return;
  if (!s.eventChargeHeadKey) throw communityError(ERR.chargeHeadMissing);
  const today = ymdIn(tzOf(ctx));
  const dueDate = e.feeDueDate < today ? today : e.feeDueDate;
  let inv: { invoiceId: number; totalPaise: number };
  try {
    inv = await eventPorts().money.createAdHoc(
      ctx,
      {
        unitId: Number(r.unitId),
        chargeHeadKey: s.eventChargeHeadKey,
        amountPaise: Number(e.feePerHeadPaise) * (1 + Number(r.guestCount)),
        refType: 'event_rsvp',
        refId: Number(r.id),
        dueDate,
      },
      t,
    );
  } catch (err) {
    if (CHARGE_HEAD_CODES.has(codeOf(err) ?? '')) throw communityError(ERR.chargeHeadMissing);
    throw err;
  }
  await r.update(
    { feeState: 'BILLED', feePaise: Number(inv.totalPaise), invoiceId: Number(inv.invoiceId) },
    { transaction: t },
  );
}

/**
 * BR-26-36: reverses the fee of a BILLED RSVP: `cancelBySource` for an unpaid invoice (feeState CANCELLED), or on
 * `INVOICE_HAS_ALLOCATIONS` a 100 % `creditBySource` (feeState CREDITED). Other module 11 errors are rethrown (the cancel job retries).
 * Returns the new fee state, or null when nothing was billed.
 */
export async function reverseFee(
  ctx: Ctx,
  r: EventRsvp,
  reason: string,
  t: Transaction,
): Promise<'CANCELLED' | 'CREDITED' | null> {
  if (r.feeState !== 'BILLED' || !r.invoiceId) return null;
  const money = eventPorts().money;
  const src = { refType: 'event_rsvp', refId: Number(r.id), reason };
  let state: 'CANCELLED' | 'CREDITED';
  try {
    await savepoint(t, st => money.cancelBySource(ctx, Number(r.invoiceId), src, st));
    state = 'CANCELLED';
  } catch (err) {
    if (codeOf(err) !== 'INVOICE_HAS_ALLOCATIONS') throw err;
    await money.creditBySource(ctx, Number(r.invoiceId), { ...src, percent: '100.0000' }, t);
    state = 'CREDITED';
  }
  const before = r.feeState;
  await r.update({ feeState: state }, { transaction: t });
  await communityAudit(
    ctx,
    {
      action: 'community.rsvp.fee_reversed',
      entityType: ENTITY.rsvp,
      entityId: Number(r.id),
      before: { feeState: before, invoiceId: Number(r.invoiceId) },
      after: { feeState: state },
      system: !ctx.user,
    },
    t,
  );
  return state;
}

// ------------------------------------------------------------------ promotion (BR-26-32)

/**
 * Under the event lock: walks WAITLISTED RSVPs by `waitlistedAt`, `id` and promotes each whose `headCount` fits the free seats (one that
 * does not fit is skipped, not dropped). Fee events bill each promoted RSVP in the same transaction (a savepoint per RSVP, so a flat with
 * no bill-to party stays waitlisted instead of failing the caller). Notifies `community.rsvp_promoted`. Returns the promoted rows.
 */
export async function promoteWaitlist(
  ctx: Ctx,
  e: CommunityEvent,
  s: CommunitySettings,
  t: Transaction,
): Promise<EventRsvp[]> {
  if (e.status !== 'PUBLISHED') return [];
  const waiting = await EventRsvp.findAll({
    where: { eventId: e.id, status: 'WAITLISTED' },
    order: [
      ['waitlistedAt', 'ASC'],
      ['id', 'ASC'],
    ],
    transaction: t,
    lock: t.LOCK.UPDATE,
  });
  if (!waiting.length) return [];
  let free =
    e.capacity === null ? Number.POSITIVE_INFINITY : Number(e.capacity) - Number(e.confirmedHeadCount);
  const promoted: EventRsvp[] = [];
  for (const r of waiting) {
    if (free <= 0) break;
    const heads = 1 + Number(r.guestCount);
    if (heads > free) continue;
    try {
      await savepoint(t, async st => {
        await r.update(
          { status: 'GOING', respondedAt: now(), version: Number(r.version) + 1 },
          { transaction: st },
        );
        if (r.feeState !== 'BILLED') await billRsvp(ctx, e, r, s, st);
      });
    } catch (err) {
      logger.warn({ err, rsvpId: r.id }, 'community: waitlist promotion skipped an RSVP');
      await r.reload({ transaction: t });
      continue;
    }
    free -= heads;
    promoted.push(r);
    await communityAudit(
      ctx,
      {
        action: 'community.rsvp.set',
        entityType: ENTITY.rsvp,
        entityId: Number(r.id),
        before: { status: 'WAITLISTED' },
        after: { status: 'GOING', promoted: true, feeState: r.feeState },
        system: true,
      },
      t,
    );
  }
  if (!promoted.length) return [];
  const added = promoted.reduce((n, r) => n + 1 + Number(r.guestCount), 0);
  await e.update({ confirmedHeadCount: Number(e.confirmedHeadCount) + added }, { transaction: t });
  for (const r of promoted)
    notifyAfterCommit(t, {
      templateKey: 'community.rsvp_promoted',
      recipients: toUsers([Number(r.userId)]),
      data: {
        title: e.title,
        headCount: 1 + Number(r.guestCount),
        feePaise: Number(r.feePaise),
        eventId: Number(e.id),
        link: link(Number(e.id)),
      },
      societyId: Number(e.societyId),
    });
  return promoted;
}

const changed = (e: CommunityEvent, t: Transaction) =>
  emitAfterCommit(t, ROOM.community(Number(e.societyId)), RT.eventChanged, {
    eventId: Number(e.id),
    status: e.status,
    confirmedHeadCount: Number(e.confirmedHeadCount),
  });

// ------------------------------------------------------------------ module 03 member end (8.24, BR-26-67; called by part C's hook)
const OPEN_RSVP = ['GOING', 'MAYBE', 'WAITLISTED'];
/**
 * The ended member's open RSVPs on PUBLISHED events → CANCELLED, under each event lock (ascending ids). Fees are reversed as on
 * NOT_GOING (cancel unpaid, credit 100 % paid) in a savepoint: a failure is logged and leaves `feeState` BILLED (the member end
 * never fails on it). Freed seats promote the waitlist at once (BR-26-32); `community:waitlist-sweep` stays the backstop.
 */
export async function cancelRsvpsOfEndedMember(
  ctx: Ctx,
  societyId: number,
  userId: number,
  t: Transaction,
): Promise<void> {
  const open = await EventRsvp.findAll({
    where: { societyId, userId, status: { [Op.in]: OPEN_RSVP } },
    attributes: ['eventId'],
    transaction: t,
  });
  const ids = [...new Set(open.map(r => Number(r.eventId)))].sort((a, b) => a - b);
  if (!ids.length) return;
  const s = await communitySettings(societyId);
  for (const id of ids) {
    const e = await lockEvent(societyId, id, t);
    if (e.status !== 'PUBLISHED') continue;
    const rows = await EventRsvp.findAll({
      where: { eventId: id, userId, status: { [Op.in]: OPEN_RSVP } },
      transaction: t,
      lock: t.LOCK.UPDATE,
    });
    let freed = 0;
    for (const r of rows) {
      if (r.status === 'GOING') freed += 1 + Number(r.guestCount);
      await r.update({ status: 'CANCELLED', version: Number(r.version) + 1 }, { transaction: t });
      try {
        await savepoint(t, st => reverseFee(ctx, r, 'Member left the society', st));
      } catch (err) {
        logger.error({ err, rsvpId: r.id }, 'community: fee reversal on member end failed');
      }
    }
    if (freed) {
      await e.update(
        { confirmedHeadCount: Math.max(0, Number(e.confirmedHeadCount) - freed) },
        { transaction: t },
      );
      await promoteWaitlist(ctx, e, s, t);
    }
    changed(e, t);
  }
}

// ------------------------------------------------------------------ 8.17 PUT /events/:id/rsvp

export async function setRsvp(ctx: Ctx, eventId: number, b: RsvpBody): Promise<RsvpResultDto> {
  const sid = societyIdOf(ctx);
  const me = userIdOf(ctx);
  const s = await communitySettings(sid);
  return sequelize.transaction(async t => {
    const e = await visibleEvent(ctx, eventId, { t, lock: true });
    if (e.status !== 'PUBLISHED') throw invalidState('RSVP is open only for published events');
    if (!has(ctx, PERM.eventsEdit) && now().getTime() >= new Date(e.rsvpDeadlineAt ?? e.startAt).getTime())
      throw communityError(ERR.rsvpDeadlinePassed);
    let r = await EventRsvp.findOne({
      where: { eventId: e.id, userId: me },
      transaction: t,
      lock: t.LOCK.UPDATE,
    });
    if (r?.status === 'CANCELLED') throw invalidState('The organiser removed your RSVP');
    const { unitId } = await assertWriter(ctx, {
      settings: s,
      unitId: b.unitId ?? (r ? Number(r.unitId) : undefined),
      banExempt: b.status === 'NOT_GOING',
      t,
    });
    if (b.status === 'GOING' && b.guestCount > Number(e.maxGuestsPerRsvp))
      throw new ValidationError([
        { field: 'guestCount', message: `At most ${e.maxGuestsPerRsvp} guests for this event` },
      ]);
    const wasGoing = r?.status === 'GOING';
    const billed = r?.feeState === 'BILLED';
    const guests = b.status === 'GOING' ? b.guestCount : r ? Number(r.guestCount) : 0;
    if (
      wasGoing &&
      billed &&
      b.status === 'GOING' &&
      (guests !== Number(r!.guestCount) || unitId !== Number(r!.unitId))
    )
      throw communityError(ERR.feeLocked);
    if (r && unitId !== Number(r.unitId) && billed) throw communityError(ERR.feeLocked);
    if (r?.status === 'WAITLISTED' && b.status === 'MAYBE')
      throw invalidState('Leave the waitlist (Not going) before choosing Maybe');

    // new status (BR-26-31)
    const heads = 1 + guests;
    const oldHeads = wasGoing ? 1 + Number(r!.guestCount) : 0;
    let next: RsvpStatus = b.status;
    if (b.status === 'GOING' && r?.status === 'WAITLISTED') next = 'WAITLISTED';
    else if (b.status === 'GOING') {
      const free =
        e.capacity === null
          ? Number.POSITIVE_INFINITY
          : Number(e.capacity) - (Number(e.confirmedHeadCount) - oldHeads);
      if (heads > free) {
        if (wasGoing || !e.allowWaitlist) throw communityError(ERR.eventFull);
        next = 'WAITLISTED';
      }
    }
    const noteValue = b.note === undefined ? (r?.note ?? null) : b.note || null;
    const same =
      r &&
      r.status === next &&
      Number(r.guestCount) === guests &&
      Number(r.unitId) === unitId &&
      (r.note ?? null) === noteValue;
    if (same) return result(e, r!, t);

    const before = r
      ? { status: r.status, guestCount: Number(r.guestCount), unitId: Number(r.unitId), feeState: r.feeState }
      : null;
    const at = now();
    const statusChanged = !r || r.status !== next;
    const values = {
      status: next,
      guestCount: guests,
      unitId,
      note: noteValue,
      waitlistedAt:
        next === 'WAITLISTED'
          ? r?.status === 'WAITLISTED'
            ? r.waitlistedAt
            : at
          : (r?.waitlistedAt ?? null),
      respondedAt: statusChanged ? at : r!.respondedAt,
      updatedBy: me,
    };
    if (r) await r.update({ ...values, version: Number(r.version) + 1 }, { transaction: t });
    else
      r = await EventRsvp.create(
        { societyId: sid, eventId: Number(e.id), userId: me, ...values, createdBy: me },
        { transaction: t },
      );

    // fees (BR-26-35, 36)
    if (wasGoing && next !== 'GOING' && billed) await reverseFee(ctx, r, 'RSVP changed to not going', t);
    if (next === 'GOING' && r.feeState !== 'BILLED') await billRsvp(ctx, e, r, s, t);

    // capacity (BR-26-31) and promotion (BR-26-32)
    const delta = (next === 'GOING' ? heads : 0) - oldHeads;
    if (delta)
      await e.update({ confirmedHeadCount: Number(e.confirmedHeadCount) + delta }, { transaction: t });
    if (delta < 0 || next === 'WAITLISTED') await promoteWaitlist(ctx, e, s, t);
    await r.reload({ transaction: t });

    await communityAudit(
      ctx,
      {
        action: 'community.rsvp.set',
        entityType: ENTITY.rsvp,
        entityId: Number(r.id),
        before,
        after: {
          status: r.status,
          guestCount: Number(r.guestCount),
          unitId: Number(r.unitId),
          feeState: r.feeState,
        },
      },
      t,
    );
    if (r.status === 'GOING' && (statusChanged || before?.status !== 'GOING'))
      notifyAfterCommit(t, {
        templateKey: 'community.rsvp_confirmed',
        recipients: toUsers([me]),
        data: {
          title: e.title,
          headCount: 1 + Number(r.guestCount),
          feePaise: Number(r.feePaise),
          eventId: Number(e.id),
          link: link(Number(e.id)),
        },
        societyId: sid,
      });
    if (r.status === 'WAITLISTED' && statusChanged) {
      const pos = (await waitlistPositions([Number(r.id)], t)).get(Number(r.id)) ?? null;
      notifyAfterCommit(t, {
        templateKey: 'community.rsvp_waitlisted',
        recipients: toUsers([me]),
        data: { title: e.title, position: pos, eventId: Number(e.id), link: link(Number(e.id)) },
        societyId: sid,
      });
    }
    changed(e, t);
    return result(e, r, t);
  });
}

async function result(e: CommunityEvent, r: EventRsvp, t: Transaction): Promise<RsvpResultDto> {
  const pos =
    r.status === 'WAITLISTED'
      ? ((await waitlistPositions([Number(r.id)], t)).get(Number(r.id)) ?? null)
      : null;
  return {
    eventId: Number(e.id),
    status: r.status,
    guestCount: Number(r.guestCount),
    headCount: 1 + Number(r.guestCount),
    feeState: r.feeState,
    feePaise: Number(r.feePaise),
    invoiceId: r.invoiceId ? Number(r.invoiceId) : null,
    waitlistPosition: pos,
    confirmedHeadCount: Number(e.confirmedHeadCount),
    seatsLeft: seatsLeft(e),
  };
}

// ------------------------------------------------------------------ 8.18 attendees

export interface ListRsvpsQuery {
  status?: RsvpStatus;
  sortBy: 'respondedAt' | 'waitlistedAt' | 'unitLabel';
  sortDir: 'asc' | 'desc';
  page: number;
  limit: number;
}

export async function listRsvps(ctx: Ctx, eventId: number, q: ListRsvpsQuery) {
  const e = await visibleEvent(ctx, eventId);
  if (!isEventManager(ctx, e)) throw permissionDenied('Only the organiser can see the attendee list');
  const s = await communitySettings(societyIdOf(ctx));
  const where = { eventId: e.id, ...(q.status ? { status: q.status } : {}) };
  const dir = q.sortDir === 'desc' ? 'DESC' : 'ASC';
  const order =
    q.sortBy === 'unitLabel'
      ? [
          [literal('(SELECT u.label FROM units u WHERE u.id = EventRsvp.unitId)'), dir],
          ['id', 'ASC'],
        ]
      : [
          [q.sortBy, dir],
          ['id', 'ASC'],
        ];
  const { rows, count } = await EventRsvp.findAndCountAll({
    where,
    order: order as never,
    limit: q.limit,
    offset: (q.page - 1) * q.limit,
  });
  return page(await attendeeDtos(ctx, s, rows), q.page, q.limit, count);
}

/** 8.18 POST /events/:id/rsvps/:rsvpId/cancel: organiser or `community.events.edit`. */
export async function cancelRsvpByOrganiser(
  ctx: Ctx,
  eventId: number,
  rsvpId: number,
  b: { reason: string; version?: number },
): Promise<AttendeeDto> {
  const sid = societyIdOf(ctx);
  const s = await communitySettings(sid);
  return sequelize.transaction(async t => {
    const e = await visibleEvent(ctx, eventId, { t, lock: true });
    const organiser = Number(e.organiserUserId) === ctx.user?.id;
    if (!organiser && !has(ctx, PERM.eventsEdit)) throw permissionDenied();
    const r = await EventRsvp.findOne({
      where: { id: rsvpId, eventId: e.id, societyId: sid },
      transaction: t,
      lock: t.LOCK.UPDATE,
    });
    if (!r) throw new AppError(404, ERR.notFound, 'RSVP not found');
    if (b.version !== undefined && Number(r.version) !== b.version)
      throw new AppError(
        409,
        ERR.staleVersion,
        'This item was changed by someone else. Reload and try again.',
      );
    if (e.status !== 'PUBLISHED' || !ACTIVE_RSVP.includes(r.status))
      throw invalidState('Only an active RSVP of a published event can be removed');
    const wasGoing = r.status === 'GOING';
    const before = { status: r.status, feeState: r.feeState };
    await r.update(
      { status: 'CANCELLED', respondedAt: now(), version: Number(r.version) + 1, updatedBy: userIdOf(ctx) },
      { transaction: t },
    );
    await reverseFee(ctx, r, 'RSVP removed by the organiser', t);
    if (wasGoing) {
      await e.update(
        { confirmedHeadCount: Math.max(0, Number(e.confirmedHeadCount) - 1 - Number(r.guestCount)) },
        { transaction: t },
      );
      await promoteWaitlist(ctx, e, s, t);
    }
    await communityAudit(
      ctx,
      {
        action: 'community.rsvp.cancelled_by_organiser',
        entityType: ENTITY.rsvp,
        entityId: Number(r.id),
        before,
        after: { status: 'CANCELLED', feeState: r.feeState },
        reason: b.reason,
      },
      t,
    );
    notifyAfterCommit(t, {
      templateKey: 'community.rsvp_removed',
      recipients: toUsers([Number(r.userId)]),
      data: { title: e.title, reason: b.reason, eventId: Number(e.id), link: link(Number(e.id)) },
      societyId: sid,
    });
    changed(e, t);
    return (await attendeeDtos(ctx, s, [r], t))[0]!;
  });
}

// ------------------------------------------------------------------ jobs: event-cancel-refunds, waitlist-sweep (9.1)

/** BR-26-36 / 9.1 `community:event-cancel-refunds`: one transaction per BILLED RSVP of the cancelled event, pages of 200. */
export async function refundCancelledEvent(ctx: Ctx, eventId: number): Promise<{ reversed: number }> {
  const sid = societyIdOf(ctx);
  let reversed = 0;
  let after = 0;
  for (;;) {
    const ids = (
      await EventRsvp.findAll({
        where: { societyId: sid, eventId, feeState: 'BILLED', id: { [Op.gt]: after } },
        attributes: ['id'],
        order: [['id', 'ASC']],
        limit: 200,
      })
    ).map(r => Number(r.id));
    if (!ids.length) break;
    for (const id of ids) {
      after = id;
      const done = await sequelize.transaction(async t => {
        const e = await lockEvent(sid, eventId, t);
        if (e.status !== 'CANCELLED') return false;
        const r = await EventRsvp.findOne({ where: { id, eventId }, transaction: t, lock: t.LOCK.UPDATE });
        if (!r || r.feeState !== 'BILLED') return false;
        return !!(await reverseFee(ctx, r, 'Event cancelled by the organiser', t));
      });
      if (done) reversed += 1;
    }
    if (ids.length < 200) break;
  }
  return { reversed };
}

/** 9.1 `community:waitlist-sweep`: events of the society with WAITLISTED RSVPs and free seats run the promotion. */
export async function sweepWaitlists(ctx: Ctx): Promise<number> {
  const sid = societyIdOf(ctx);
  const s = await communitySettings(sid);
  const rows = await sequelize.query<{ id: number }>(
    `SELECT e.id FROM events e WHERE e.societyId = :sid AND e.status = 'PUBLISHED' AND e.deletedAt IS NULL
        AND (e.capacity IS NULL OR e.confirmedHeadCount < e.capacity)
        AND EXISTS (SELECT 1 FROM event_rsvps r WHERE r.eventId = e.id AND r.status = 'WAITLISTED')
      ORDER BY e.id LIMIT 500`,
    { replacements: { sid }, type: QueryTypes.SELECT },
  );
  let n = 0;
  for (const { id } of rows)
    n += await sequelize.transaction(async t => {
      const e = await lockEvent(sid, Number(id), t);
      const p = await promoteWaitlist(ctx, e, s, t);
      if (p.length) changed(e, t);
      return p.length;
    });
  return n;
}
