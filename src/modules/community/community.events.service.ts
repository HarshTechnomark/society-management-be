import { Op, literal, type WhereOptions } from 'sequelize';
import { Building, CommunityEvent, EventRsvp, Group, GroupMember, sequelize } from '../../models';
import { addDays, addHours, now } from '../../lib/clock';
import { enqueueAfterCommit } from '../../lib/queue';
import type { Ctx } from '../../types/context';
import { ValidationError } from '../../utils/errors';
import { COMMUNITY_QUEUE, ENTITY, ERR, JOBS, PERM, type EventStatus } from './community.constants';
import {
  assertNotBanned,
  assertNotSelfModeration,
  assertVersion,
  assertWriter,
  defaultUnitId,
  has,
  pickUnit,
  societyIdOf,
  userIdOf,
} from './community.access';
import { communityAudit } from './community.audit';
import { authorResolver } from './community.authors';
import {
  communityError,
  duplicate,
  invalidState,
  notFound,
  permissionDenied,
  roleNotAllowed,
} from './community.errors';
import { notifyAfterCommit, toPermission, toUsers } from './community.notify';
import { page } from './community.paging';
import { communityPorts } from './community.ports';
import { emitAfterCommit, ROOM, RT } from './community.realtime';
import { communitySettings, type CommunitySettings } from './community.settings';
import { eventDtos, type EventDto } from './community.events.dto';
import { eventPorts } from './community.events.ports';
import {
  addDaysYmd,
  eventScope,
  localMidnight,
  lockEvent,
  tzOf,
  visibleEvent,
  ymdIn,
} from './community.events.shared';
import type { CreateEventBody, PatchEventBody } from './community.events.validation';
import { promoteWaitlist } from './community.rsvp.service';

/**
 * PART B: events (8.13–8.16, BR-26-28 to 30, 34, 37, 38, 6.3). Official events are created by `community.events.create` holders; residents
 * create when `community.residentEventsMode` is APPROVAL (submit, a `community.events.edit` holder approves) or OPEN (publish). Every write
 * locks the event row; audit in the same transaction; notifications, realtime and jobs after commit.
 */

const link = (eventId: number) => `/community/events/${eventId}`;
const MAX_SPAN_MS = 14 * 86_400_000;
const LEAD_MS = 3_600_000;

const timeInvalid = (field: string, message: string) =>
  communityError(ERR.eventTimeInvalid, undefined, [{ field, message }]);
const venueInvalid = (field: string, message: string) =>
  communityError(ERR.eventVenueInvalid, undefined, [{ field, message }]);
const collectionInvalid = () =>
  communityError(ERR.collectionInvalid, undefined, [
    { field: 'collectionId', message: 'Choose a published collection of this society' },
  ]);

// ------------------------------------------------------------------ rules (BR-26-29, 30, 34)

interface TimeFields {
  startAt: Date;
  endAt: Date;
  rsvpDeadlineAt: Date | null;
}
/**
 * BR-26-29: `startAt` at least 1 hour ahead (`lead`, on create, publish, submit, approve and time changes); `endAt` after it, within 14 days;
 * deadline ≤ start, and in the future when it is set (`deadline`: on create and when PATCH changes it; browser test LOW-9).
 */
export function assertTimes(e: TimeFields, lead: boolean, deadline = false): void {
  const start = new Date(e.startAt).getTime();
  const end = new Date(e.endAt).getTime();
  if (lead && start < now().getTime() + LEAD_MS)
    throw timeInvalid('startAt', 'Start at least 1 hour from now');
  if (end <= start) throw timeInvalid('endAt', 'End after the start');
  if (end - start > MAX_SPAN_MS) throw timeInvalid('endAt', 'An event can last at most 14 days');
  if (e.rsvpDeadlineAt && new Date(e.rsvpDeadlineAt).getTime() > start)
    throw timeInvalid('rsvpDeadlineAt', 'Close RSVP at or before the start');
  if (deadline && e.rsvpDeadlineAt && new Date(e.rsvpDeadlineAt).getTime() <= now().getTime())
    throw timeInvalid('rsvpDeadlineAt', 'Close RSVP at a time in the future');
}

interface VenueFields extends TimeFields {
  venueType: string;
  locationNodeId: number | null;
  bookingId: number | null;
  venueText: string | null;
}
/**
 * BR-26-30: LOCATION an ACTIVE node of the society; BOOKING a CONFIRMED module 18 booking of the society covering the event time, of one
 * of the organiser's flats unless the caller is an event creator (`ownUnits` null), linked to no other PUBLISHED event (`409 DUPLICATE`);
 * CUSTOM a text of 3–160 characters.
 */
export async function assertVenue(
  societyId: number,
  v: VenueFields,
  o: { ownUnits: number[] | null; selfId?: number },
): Promise<void> {
  const p = eventPorts();
  if (v.venueType === 'LOCATION') {
    const node = v.locationNodeId ? await p.locations.get(societyId, Number(v.locationNodeId)) : null;
    if (!node || node.status !== 'ACTIVE')
      throw venueInvalid('locationNodeId', 'Choose an active location of your society');
  } else if (v.venueType === 'BOOKING') {
    const b = v.bookingId ? await p.bookings.getForLink(societyId, Number(v.bookingId)) : null;
    if (!b || b.status !== 'CONFIRMED') throw venueInvalid('bookingId', 'Choose a confirmed booking');
    if (
      Date.parse(b.startAt) > new Date(v.startAt).getTime() ||
      Date.parse(b.endAt) < new Date(v.endAt).getTime()
    )
      throw venueInvalid('bookingId', 'The booking must cover the event time');
    if (o.ownUnits && !o.ownUnits.includes(Number(b.unitId)))
      throw venueInvalid('bookingId', 'Choose a booking of your flat');
    const taken = await CommunityEvent.count({
      where: {
        societyId,
        bookingId: b.id,
        status: 'PUBLISHED',
        ...(o.selfId ? { id: { [Op.ne]: o.selfId } } : {}),
      },
    });
    if (taken) throw duplicate('This booking is already linked to another event');
  } else if (!v.venueText || v.venueText.trim().length < 3)
    throw venueInvalid('venueText', 'Write at least 3 characters');
}

interface FeeFields {
  feeMode: string;
  collectionId: number | null;
  feePerHeadPaise: number | null;
  feeDueDate: string | null;
  startAt: Date;
}
/** BR-26-34: COLLECTION a PUBLISHED module 12 collection of the society; PER_HEAD due date today..start + 90 days and a usable charge head. */
export async function assertFee(ctx: Ctx, s: CommunitySettings, f: FeeFields): Promise<void> {
  const sid = societyIdOf(ctx);
  if (f.feeMode === 'COLLECTION') {
    const c = f.collectionId ? await eventPorts().collections.get(sid, Number(f.collectionId)) : null;
    if (!c || c.status !== 'PUBLISHED') throw collectionInvalid();
  } else if (f.feeMode === 'PER_HEAD') {
    const tz = tzOf(ctx);
    const today = ymdIn(tz);
    const last = addDaysYmd(ymdIn(tz, new Date(f.startAt)), 90);
    if (!f.feeDueDate || f.feeDueDate < today || f.feeDueDate > last)
      throw new ValidationError([
        {
          field: 'feeDueDate',
          message: 'Choose today or a later date, at most 90 days after the event starts',
        },
      ]);
    if (!s.eventChargeHeadKey || !(await eventPorts().money.headUsable(sid, s.eventChargeHeadKey)))
      throw communityError(ERR.chargeHeadMissing);
  }
}

/** Every check a DRAFT passes before it is published or submitted (8.16). */
async function assertPublishable(
  ctx: Ctx,
  s: CommunitySettings,
  e: CommunityEvent,
  o: { ownUnits: number[] | null },
): Promise<void> {
  assertTimes(e, true);
  await assertVenue(societyIdOf(ctx), e, { ownUnits: o.ownUnits, selfId: Number(e.id) });
  await assertFee(ctx, s, e);
}

// ------------------------------------------------------------------ reads (8.13, 8.15)

export interface ListEventsQuery {
  view: 'UPCOMING' | 'PAST' | 'MINE' | 'ALL';
  status?: EventStatus;
  category?: string;
  groupId?: number;
  from?: string;
  to?: string;
  sortBy: 'startAt' | 'createdAt';
  sortDir?: 'asc' | 'desc';
  page: number;
  limit: number;
}

export async function listEvents(ctx: Ctx, q: ListEventsQuery) {
  const sid = societyIdOf(ctx);
  const me = userIdOf(ctx);
  const admin = has(ctx, PERM.eventsView);
  const at = now();
  const filters: WhereOptions[] = [];
  if (q.view === 'ALL') {
    if (!admin) throw permissionDenied('Only event admins can list every event');
    if (q.status) filters.push({ status: q.status });
  } else if (q.view === 'UPCOMING') filters.push({ status: 'PUBLISHED', endAt: { [Op.gte]: at } });
  else if (q.view === 'PAST')
    filters.push({
      [Op.or]: [
        { status: 'COMPLETED' },
        { status: 'CANCELLED', cancelledAt: { [Op.gte]: addDays(at, -30) } },
      ],
    });
  else
    filters.push({
      [Op.or]: [
        { organiserUserId: me },
        literal(
          `EXISTS (SELECT 1 FROM event_rsvps mr WHERE mr.eventId = CommunityEvent.id AND mr.userId = ${Number(me)})`,
        ),
      ],
    });
  if (q.category) filters.push({ category: q.category });
  if (q.groupId) filters.push({ groupId: q.groupId });
  const tz = tzOf(ctx);
  if (q.from) filters.push({ startAt: { [Op.gte]: localMidnight(q.from, tz) } });
  if (q.to) filters.push({ startAt: { [Op.lt]: localMidnight(addDaysYmd(q.to, 1), tz) } });
  const dir = (q.sortDir ?? (q.view === 'PAST' ? 'desc' : 'asc')).toUpperCase();
  const { rows, count } = await CommunityEvent.findAndCountAll({
    where: { [Op.and]: [...filters, eventScope(ctx)] },
    order: [
      [q.sortBy, dir],
      ['id', dir],
    ],
    limit: q.limit,
    offset: (q.page - 1) * q.limit,
  });
  const s = await communitySettings(sid);
  return page(await eventDtos(ctx, s, rows), q.page, q.limit, count);
}

export async function getEvent(ctx: Ctx, id: number): Promise<EventDto> {
  const e = await visibleEvent(ctx, id);
  const s = await communitySettings(societyIdOf(ctx));
  return (await eventDtos(ctx, s, [e], { detail: true }))[0]!;
}

const detail = async (ctx: Ctx, e: CommunityEvent): Promise<EventDto> => {
  const s = await communitySettings(societyIdOf(ctx));
  return (await eventDtos(ctx, s, [e], { detail: true }))[0]!;
};

// ------------------------------------------------------------------ 8.14 create

export async function createEvent(ctx: Ctx, b: CreateEventBody): Promise<EventDto> {
  const sid = societyIdOf(ctx);
  const me = userIdOf(ctx);
  const s = await communitySettings(sid);
  const creator = has(ctx, PERM.eventsCreate);
  let unitId: number | null;
  if (!creator) {
    if (s.residentEventsMode === 'OFF')
      throw roleNotAllowed('Your society does not allow residents to create events');
    if (b.feeMode !== 'NONE') throw permissionDenied('Only the committee can set a fee for an event');
    ({ unitId } = await assertWriter(ctx, { settings: s, unitId: b.unitId, start: true }));
  } else {
    await assertNotBanned(ctx);
    unitId = b.unitId !== undefined ? pickUnit(ctx, b.unitId) : defaultUnitId(ctx);
  }
  if (b.audience === 'BUILDING') {
    const bl = await Building.findOne({ where: { id: b.buildingId!, societyId: sid } });
    if (!bl) throw notFound('Building not found');
  }
  if (b.audience === 'GROUP') {
    const g = await Group.findOne({ where: { id: b.groupId!, societyId: sid } });
    if (!g || g.status !== 'ACTIVE') throw notFound('Group not found');
    if (!creator) {
      const admin = await GroupMember.count({
        where: { groupId: g.id, userId: me, status: 'ACTIVE', role: 'ADMIN' },
      });
      if (!admin) throw permissionDenied('Only a group admin can create an event for the group');
    }
  }
  const v = {
    startAt: b.startAt,
    endAt: b.endAt,
    rsvpDeadlineAt: b.rsvpDeadlineAt ?? null,
    venueType: b.venueType,
    locationNodeId: b.locationNodeId ?? null,
    bookingId: b.bookingId ?? null,
    venueText: b.venueText ?? null,
  };
  assertTimes(v, true, true);
  await assertVenue(sid, v, { ownUnits: creator ? null : (ctx.unitIds ?? []) });
  const fee = {
    feeMode: b.feeMode,
    collectionId: b.collectionId ?? null,
    feePerHeadPaise: b.feePerHeadPaise ?? null,
    feeDueDate: b.feeDueDate ?? null,
    startAt: b.startAt,
  };
  await assertFee(ctx, s, fee);

  const e = await sequelize.transaction(async t => {
    const row = await CommunityEvent.create(
      {
        societyId: sid,
        organiserUserId: me,
        organiserUnitId: unitId,
        groupId: b.audience === 'GROUP' ? b.groupId! : null,
        title: b.title,
        description: b.description ?? '',
        category: b.category,
        ...v,
        venueText: v.venueText,
        audience: b.audience,
        buildingId: b.audience === 'BUILDING' ? b.buildingId! : null,
        capacity: b.capacity ?? null,
        maxGuestsPerRsvp: b.maxGuestsPerRsvp,
        allowWaitlist: b.allowWaitlist,
        feeMode: fee.feeMode,
        collectionId: fee.collectionId,
        feePerHeadPaise: fee.feePerHeadPaise,
        feeDueDate: fee.feeDueDate,
        coverFileId: b.coverFileId ?? null,
        status: 'DRAFT',
        createdBy: me,
        updatedBy: me,
      },
      { transaction: t },
    );
    if (b.coverFileId)
      await communityPorts().files.link(ctx, [b.coverFileId], 'event', Number(row.id), t, 'coverFileId');
    await communityAudit(
      ctx,
      {
        action: 'community.event.created',
        entityType: ENTITY.event,
        entityId: Number(row.id),
        after: {
          title: row.title,
          status: 'DRAFT',
          audience: row.audience,
          venueType: row.venueType,
          feeMode: row.feeMode,
          startAt: row.startAt,
        },
      },
      t,
    );
    return row;
  });
  return detail(ctx, e);
}

// ------------------------------------------------------------------ 8.15 patch, delete

const FEE_KEYS = ['feeMode', 'collectionId', 'feePerHeadPaise', 'feeDueDate'] as const;
const VENUE_KEYS = ['venueType', 'locationNodeId', 'bookingId', 'venueText'] as const;
const TIME_KEYS = ['startAt', 'endAt'] as const;
const norm = (v: unknown): unknown =>
  v instanceof Date
    ? v.getTime()
    : v === undefined || v === null
      ? null
      : typeof v === 'string' && /^\d+$/.test(v)
        ? Number(v)
        : v;
const same = (a: unknown, b: unknown): boolean => norm(a) === norm(b);

export async function patchEvent(ctx: Ctx, id: number, b: PatchEventBody): Promise<EventDto> {
  const sid = societyIdOf(ctx);
  const me = userIdOf(ctx);
  const s = await communitySettings(sid);
  const admin = has(ctx, PERM.eventsCreate) || has(ctx, PERM.eventsEdit);
  const e = await sequelize.transaction(async t => {
    const e = await visibleEvent(ctx, id, { t, lock: true });
    const organiser = Number(e.organiserUserId) === me;
    if (!organiser && !admin) throw permissionDenied();
    assertVersion(e, b.version);
    if (e.status !== 'DRAFT' && e.status !== 'PUBLISHED')
      throw invalidState('Only a draft or published event can be edited');
    if (!admin) await assertNotBanned(ctx, t);

    // merged values
    const cur = { ...(e.get({ plain: true }) as unknown as Record<string, unknown>) };
    const next: Record<string, unknown> = { ...cur };
    for (const [k, v] of Object.entries(b)) if (k !== 'version' && v !== undefined) next[k] = v;
    if (b.venueType !== undefined) {
      if (next.venueType !== 'LOCATION') next.locationNodeId = null;
      if (next.venueType !== 'BOOKING') next.bookingId = null;
    }
    if (b.feeMode !== undefined) {
      if (next.feeMode !== 'COLLECTION') next.collectionId = null;
      if (next.feeMode !== 'PER_HEAD') {
        next.feePerHeadPaise = null;
        next.feeDueDate = null;
      }
    }
    const diff = Object.keys(b).filter(k => k !== 'version' && !same(cur[k], next[k]));
    for (const k of ['locationNodeId', 'bookingId', 'collectionId', 'feePerHeadPaise', 'feeDueDate'])
      if (!same(cur[k], next[k]) && !diff.includes(k)) diff.push(k);
    if (!diff.length) return e;

    const feeChanged = diff.some(k => (FEE_KEYS as readonly string[]).includes(k));
    const venueChanged = diff.some(k => (VENUE_KEYS as readonly string[]).includes(k));
    const timeChanged = diff.some(k => (TIME_KEYS as readonly string[]).includes(k));
    if (feeChanged && next.feeMode !== 'NONE' && !has(ctx, PERM.eventsCreate))
      throw permissionDenied('Only the committee can set a fee for an event');
    if (e.status === 'PUBLISHED') {
      if (diff.includes('maxGuestsPerRsvp') && Number(next.maxGuestsPerRsvp) < Number(e.maxGuestsPerRsvp))
        throw new ValidationError([
          { field: 'maxGuestsPerRsvp', message: 'A published event can only raise the guest limit' },
        ]);
      if (feeChanged) {
        const billed = await EventRsvp.count({
          where: { eventId: e.id, feeState: { [Op.ne]: 'NONE' } },
          transaction: t,
        });
        if (billed) throw communityError(ERR.feeLocked);
      }
    }
    const tv = next as unknown as VenueFields;
    assertTimes(tv, timeChanged, diff.includes('rsvpDeadlineAt'));
    if (venueChanged || timeChanged)
      await assertVenue(sid, tv, {
        ownUnits: has(ctx, PERM.eventsCreate) ? null : (ctx.unitIds ?? []),
        selfId: Number(e.id),
      });
    if (feeChanged || (timeChanged && next.feeMode === 'PER_HEAD'))
      await assertFee(ctx, s, next as unknown as FeeFields);
    if (
      diff.includes('capacity') &&
      next.capacity !== null &&
      Number(next.capacity) < Number(e.confirmedHeadCount)
    )
      throw communityError(ERR.capacityBelowConfirmed);

    const update: Record<string, unknown> = {};
    for (const k of diff) update[k] = next[k];
    if (e.status === 'PUBLISHED' && (timeChanged || venueChanged)) {
      const lead = addHours(now(), s.eventReminderHours);
      if (timeChanged && new Date(next.startAt as Date).getTime() > lead.getTime())
        update.reminderSentAt = null;
      if (venueChanged) update.venueAlertSentAt = null;
    }
    if (diff.includes('coverFileId')) {
      const files = communityPorts().files;
      if (next.coverFileId)
        await files.replace(ctx, [Number(next.coverFileId)], 'event', Number(e.id), t, 'coverFileId');
      else await files.replace(ctx, [], 'event', Number(e.id), t, 'coverFileId');
    }
    const before: Record<string, unknown> = {};
    for (const k of diff) before[k] = cur[k];
    await e.update({ ...update, version: Number(e.version) + 1, updatedBy: me }, { transaction: t });
    if (e.status === 'PUBLISHED') {
      const raised =
        diff.includes('capacity') &&
        (next.capacity === null || Number(next.capacity) > Number(cur.capacity ?? Number.POSITIVE_INFINITY));
      if (raised) await promoteWaitlist(ctx, e, s, t);
      emitAfterCommit(t, ROOM.community(sid), RT.eventChanged, {
        eventId: Number(e.id),
        status: e.status,
        confirmedHeadCount: Number(e.confirmedHeadCount),
      });
      if (timeChanged || venueChanged) enqueueFanout(t, e, 'updated');
    }
    const after: Record<string, unknown> = {};
    for (const k of diff) after[k] = next[k];
    await communityAudit(
      ctx,
      { action: 'community.event.updated', entityType: ENTITY.event, entityId: Number(e.id), before, after },
      t,
    );
    return e;
  });
  return detail(ctx, e);
}

export async function deleteEvent(ctx: Ctx, id: number): Promise<void> {
  const me = userIdOf(ctx);
  await sequelize.transaction(async t => {
    const e = await visibleEvent(ctx, id, { t, lock: true });
    if (Number(e.organiserUserId) !== me && !has(ctx, PERM.eventsDelete)) throw permissionDenied();
    if (e.status !== 'DRAFT') throw invalidState('Only a draft event can be deleted');
    await e.update({ updatedBy: me, version: Number(e.version) + 1 }, { transaction: t });
    await e.destroy({ transaction: t });
    await communityAudit(
      ctx,
      {
        action: 'community.event.deleted',
        entityType: ENTITY.event,
        entityId: Number(e.id),
        before: { status: 'DRAFT', title: e.title },
      },
      t,
    );
    if (e.coverFileId) t.afterCommit(() => communityPorts().files.unlink('event', Number(e.id)));
  });
}

// ------------------------------------------------------------------ 8.16 state routes

type Action = 'publish' | 'submit' | 'withdraw' | 'approve' | 'reject' | 'cancel';

/** 9.1 `community:event-fanout` (after commit): `published` to the audience, `updated` to GOING and WAITLISTED users. */
export function enqueueFanout(
  t: Parameters<typeof enqueueAfterCommit>[0],
  e: CommunityEvent,
  eventKey: 'published' | 'updated',
): void {
  enqueueAfterCommit(
    t,
    COMMUNITY_QUEUE,
    JOBS.eventFanout,
    { societyId: Number(e.societyId), eventId: Number(e.id), eventKey },
    { jobId: `fanout:${e.id}:${eventKey}:${e.version}` },
  );
}

export async function transitionEvent(
  ctx: Ctx,
  id: number,
  action: Action,
  b: { version: number; note?: string; reason?: string },
): Promise<EventDto> {
  const sid = societyIdOf(ctx);
  const me = userIdOf(ctx);
  const s = await communitySettings(sid);
  const e = await sequelize.transaction(async t => {
    const e = await visibleEvent(ctx, id, { t, lock: true });
    const organiser = Number(e.organiserUserId) === me;
    const creator = has(ctx, PERM.eventsCreate);
    const editor = has(ctx, PERM.eventsEdit);
    const from = e.status;
    let to: EventStatus;
    let extra: Record<string, unknown> = {};
    const want = (status: EventStatus) => {
      if (e.status !== status) throw invalidState(`This action needs an event in status ${status}`);
    };

    switch (action) {
      case 'publish':
        if (!creator && !(organiser && s.residentEventsMode === 'OPEN')) throw permissionDenied();
        assertVersion(e, b.version);
        want('DRAFT');
        if (!creator) await assertNotBanned(ctx, t);
        await assertPublishable(ctx, s, e, { ownUnits: creator ? null : (ctx.unitIds ?? []) });
        to = 'PUBLISHED';
        extra = { publishedAt: now(), reviewNote: null };
        break;
      case 'submit':
        if (!organiser) throw permissionDenied('Only the organiser can submit the event');
        assertVersion(e, b.version);
        want('DRAFT');
        if (s.residentEventsMode === 'OFF')
          throw roleNotAllowed('Your society does not allow residents to create events');
        if (s.residentEventsMode !== 'APPROVAL') throw invalidState('Publish this event directly');
        await assertNotBanned(ctx, t);
        await assertPublishable(ctx, s, e, { ownUnits: creator ? null : (ctx.unitIds ?? []) });
        to = 'PENDING_REVIEW';
        break;
      case 'withdraw':
        if (!organiser) throw permissionDenied('Only the organiser can withdraw the event');
        assertVersion(e, b.version);
        want('PENDING_REVIEW');
        to = 'DRAFT';
        break;
      case 'approve':
        if (!editor) throw permissionDenied();
        assertNotSelfModeration(ctx, Number(e.organiserUserId));
        assertVersion(e, b.version);
        want('PENDING_REVIEW');
        await assertPublishable(ctx, s, e, { ownUnits: null });
        to = 'PUBLISHED';
        extra = { publishedAt: now(), reviewNote: null };
        break;
      case 'reject':
        if (!editor) throw permissionDenied();
        assertNotSelfModeration(ctx, Number(e.organiserUserId));
        assertVersion(e, b.version);
        want('PENDING_REVIEW');
        to = 'DRAFT';
        extra = { reviewNote: b.note };
        break;
      case 'cancel':
        if (!organiser && !editor) throw permissionDenied();
        assertVersion(e, b.version);
        if (e.status === 'COMPLETED') throw invalidState('A completed event cannot be cancelled');
        want('PUBLISHED');
        if (!editor) await assertNotBanned(ctx, t);
        to = 'CANCELLED';
        extra = { cancelledAt: now(), cancelledBy: me, cancelReason: b.reason, confirmedHeadCount: 0 };
        break;
    }

    let cancelledUsers: number[] = [];
    let anyBilled = false;
    if (action === 'cancel') {
      const active = await EventRsvp.findAll({
        where: { eventId: e.id, status: { [Op.in]: ['GOING', 'WAITLISTED', 'MAYBE'] } },
        transaction: t,
        lock: t.LOCK.UPDATE,
      });
      cancelledUsers = active.map(r => Number(r.userId));
      anyBilled = active.some(r => r.feeState === 'BILLED');
      if (active.length)
        await EventRsvp.update(
          {
            status: 'CANCELLED',
            respondedAt: now(),
            version: literal('version + 1') as never,
            updatedBy: me,
          },
          { where: { id: { [Op.in]: active.map(r => r.id) } }, transaction: t },
        );
    }
    await e.update(
      { status: to, ...extra, version: Number(e.version) + 1, updatedBy: me },
      { transaction: t },
    );
    const verb = {
      publish: 'published',
      submit: 'submitted',
      withdraw: 'withdrawn',
      approve: 'approved',
      reject: 'rejected',
      cancel: 'cancelled',
    }[action];
    await communityAudit(
      ctx,
      {
        action: `community.event.${verb}`,
        entityType: ENTITY.event,
        entityId: Number(e.id),
        before: { status: from },
        after: { status: to, ...(action === 'cancel' ? { cancelledRsvps: cancelledUsers.length } : {}) },
        reason: b.note ?? b.reason ?? null,
      },
      t,
    );

    // after commit
    const data = { title: e.title, eventId: Number(e.id), link: link(Number(e.id)) };
    if (to === 'PUBLISHED') {
      enqueueFanout(t, e, 'published');
      emitAfterCommit(t, ROOM.community(sid), RT.eventChanged, {
        eventId: Number(e.id),
        status: 'PUBLISHED',
        confirmedHeadCount: Number(e.confirmedHeadCount),
      });
    }
    if (action === 'submit') {
      const organiserName = (
        await authorResolver(ctx, s, { moderatorView: true, t }).load([{ userId: me }])
      ).get(me).displayName;
      notifyAfterCommit(t, {
        templateKey: 'community.event_proposal_pending',
        recipients: [toPermission(PERM.eventsEdit)],
        data: {
          title: e.title,
          organiserName,
          eventId: Number(e.id),
          adminLink: '/community/moderation/pending',
        },
        societyId: sid,
      });
    }
    if (action === 'approve' || action === 'reject')
      notifyAfterCommit(t, {
        templateKey: 'community.event_proposal_decided',
        recipients: toUsers([Number(e.organiserUserId)]),
        data: { ...data, decision: action === 'approve' ? 'APPROVED' : 'REJECTED', note: b.note ?? null },
        societyId: sid,
      });
    if (action === 'cancel') {
      const users = [...new Set(cancelledUsers)];
      for (let i = 0; i < users.length; i += 500)
        notifyAfterCommit(t, {
          templateKey: 'community.event_cancelled',
          recipients: toUsers(users.slice(i, i + 500)),
          data: { ...data, reason: b.reason, feeCredited: anyBilled },
          societyId: sid,
        });
      if (anyBilled)
        enqueueAfterCommit(
          t,
          COMMUNITY_QUEUE,
          JOBS.eventCancelRefunds,
          { societyId: sid, eventId: Number(e.id) },
          { jobId: `eventrefund:${e.id}` },
        );
      emitAfterCommit(t, ROOM.community(sid), RT.eventChanged, {
        eventId: Number(e.id),
        status: 'CANCELLED',
        confirmedHeadCount: 0,
      });
    }
    return e;
  });
  return detail(ctx, e);
}

/** 9.1 `community:event-complete` for one society: PUBLISHED events with `endAt <= now` → COMPLETED (audit actor system). */
export async function completeEvents(ctx: Ctx, at: Date = now()): Promise<number> {
  const sid = societyIdOf(ctx);
  const due = await CommunityEvent.findAll({
    where: { societyId: sid, status: 'PUBLISHED', endAt: { [Op.lte]: at } },
    attributes: ['id'],
    order: [['endAt', 'ASC']],
    limit: 500,
  });
  let n = 0;
  for (const { id } of due) {
    const done = await sequelize.transaction(async t => {
      const e = await lockEvent(sid, Number(id), t);
      if (e.status !== 'PUBLISHED' || new Date(e.endAt).getTime() > at.getTime()) return false;
      await e.update(
        { status: 'COMPLETED', completedAt: at, version: Number(e.version) + 1 },
        { transaction: t },
      );
      await communityAudit(
        ctx,
        {
          action: 'community.event.completed',
          entityType: ENTITY.event,
          entityId: Number(e.id),
          before: { status: 'PUBLISHED' },
          after: { status: 'COMPLETED' },
          system: true,
        },
        t,
      );
      emitAfterCommit(t, ROOM.community(sid), RT.eventChanged, {
        eventId: Number(e.id),
        status: 'COMPLETED',
        confirmedHeadCount: Number(e.confirmedHeadCount),
      });
      return true;
    });
    if (done) n += 1;
  }
  return n;
}
