import { Op, QueryTypes, type Transaction } from 'sequelize';
import { CommunityEvent, EventRsvp, Unit, sequelize } from '../../models';
import { addDays, now } from '../../lib/clock';
import type { Ctx } from '../../types/context';
import { PERM } from './community.constants';
import { has } from './community.access';
import { authorResolver, type AuthorDto } from './community.authors';
import type { CommunitySettings } from './community.settings';
import { photoDtos } from './community.ports';
import { eventPorts } from './community.events.ports';

/**
 * PART B response shapes (README 3.8). `eventDtos` builds EventDto for a page or one event in a few batched reads: organiser names,
 * the caller's RSVPs (with waitlist positions), RSVP summaries for organisers and `community.events.view` holders, venue (module 08
 * location name, module 18 booking status and amenity name, read live), the module 12 collection, the cover photo (after the visibility
 * check the caller did), and on the detail the GOING attendees (BR-26-41).
 */
export interface MyRsvpDto {
  status: string;
  guestCount: number;
  headCount: number;
  feeState: string;
  feePaise: number;
  /** Module 11 per-head invoice (fee mode PER_HEAD, billed); null otherwise. */
  invoiceId: number | null;
  waitlistPosition: number | null;
}
export interface EventDto {
  id: number;
  title: string;
  description: string;
  category: string;
  status: string;
  /** Reason given on cancel (8.16); null unless CANCELLED. */
  cancelReason: string | null;
  startAt: string;
  endAt: string;
  venue: {
    type: string;
    locationNodeId: number | null;
    locationName: string | null;
    bookingId: number | null;
    bookingStatus: string | null;
    amenityName: string | null;
    venueText: string | null;
  };
  audience: string;
  buildingId: number | null;
  groupId: number | null;
  organiser: AuthorDto;
  capacity: number | null;
  confirmedHeadCount: number;
  seatsLeft: number | null;
  maxGuestsPerRsvp: number;
  allowWaitlist: boolean;
  rsvpDeadlineAt: string | null;
  fee: {
    mode: string;
    perHeadPaise: number | null;
    dueDate: string | null;
    collection: {
      id: number;
      title: string;
      targetPaise: number;
      collectedPaise: number;
      status: string;
    } | null;
  };
  coverPhoto: { fileId: number; url: string; expiresAt: string } | null;
  myRsvp: MyRsvpDto | null;
  galleryOpen: boolean;
  version: number;
  reviewNote: string | null;
  rsvpSummary?: { goingHeads: number; goingRsvps: number; maybe: number; waitlistedRsvps: number };
  attendees?: { displayName: string; unitLabel: string | null }[] | null;
}

const iso = (d: Date | null | undefined): string | null => (d ? new Date(d).toISOString() : null);
export const seatsLeft = (e: { capacity: number | null; confirmedHeadCount: number }): number | null =>
  e.capacity === null || e.capacity === undefined
    ? null
    : Math.max(0, Number(e.capacity) - Number(e.confirmedHeadCount));

/** BR-26-40: the gallery is open after COMPLETED for `eventGalleryDays` days (0 turns it off). */
export function galleryOpen(
  e: Pick<CommunityEvent, 'status' | 'completedAt' | 'endAt'>,
  s: Pick<CommunitySettings, 'eventGalleryDays'>,
  at: Date = now(),
): boolean {
  if (e.status !== 'COMPLETED' || !s.eventGalleryDays) return false;
  const from = e.completedAt ?? e.endAt;
  return at.getTime() < addDays(new Date(from), s.eventGalleryDays).getTime();
}

/** 1-based position of each WAITLISTED RSVP in its event's queue (`waitlistedAt`, `id`). */
export async function waitlistPositions(rsvpIds: number[], t?: Transaction): Promise<Map<number, number>> {
  const out = new Map<number, number>();
  if (!rsvpIds.length) return out;
  const rows = await sequelize.query<{ id: number; pos: number }>(
    `SELECT r.id, (SELECT COUNT(*) FROM event_rsvps o WHERE o.eventId = r.eventId AND o.status = 'WAITLISTED'
        AND (o.waitlistedAt < r.waitlistedAt OR (o.waitlistedAt = r.waitlistedAt AND o.id <= r.id))) AS pos
       FROM event_rsvps r WHERE r.id IN (:ids) AND r.status = 'WAITLISTED'`,
    { replacements: { ids: rsvpIds }, type: QueryTypes.SELECT, transaction: t },
  );
  for (const r of rows) out.set(Number(r.id), Number(r.pos));
  return out;
}

/** Organiser or `community.events.view` holder: sees `reviewNote`, `rsvpSummary`, attendees and the attendee list. */
export const isEventManager = (ctx: Ctx, e: Pick<CommunityEvent, 'organiserUserId'>): boolean =>
  has(ctx, PERM.eventsView) || Number(e.organiserUserId) === ctx.user?.id;

export async function eventDtos(
  ctx: Ctx,
  s: CommunitySettings,
  rows: CommunityEvent[],
  o: { detail?: boolean; t?: Transaction } = {},
): Promise<EventDto[]> {
  if (!rows.length) return [];
  const me = ctx.user?.id ?? 0;
  const ids = rows.map(e => Number(e.id));
  const t = o.t;
  const authors = await authorResolver(ctx, s, { moderatorView: has(ctx, PERM.eventsView), t }).load(
    rows.map(e => ({ userId: Number(e.organiserUserId), unitId: e.organiserUnitId })),
  );

  const mine = await EventRsvp.findAll({
    where: { eventId: { [Op.in]: ids }, userId: me },
    transaction: t,
  });
  const myByEvent = new Map(mine.map(r => [Number(r.eventId), r]));
  const positions = await waitlistPositions(
    mine.filter(r => r.status === 'WAITLISTED').map(r => Number(r.id)),
    t,
  );

  const managed = rows.filter(e => isEventManager(ctx, e)).map(e => Number(e.id));
  const summaries = new Map<number, NonNullable<EventDto['rsvpSummary']>>();
  if (managed.length) {
    const agg = await sequelize.query<{ eventId: number; status: string; n: number; heads: number }>(
      `SELECT eventId, status, COUNT(*) AS n, COALESCE(SUM(headCount), 0) AS heads FROM event_rsvps
        WHERE eventId IN (:ids) GROUP BY eventId, status`,
      { replacements: { ids: managed }, type: QueryTypes.SELECT, transaction: t },
    );
    for (const id of managed)
      summaries.set(id, { goingHeads: 0, goingRsvps: 0, maybe: 0, waitlistedRsvps: 0 });
    for (const a of agg) {
      const x = summaries.get(Number(a.eventId))!;
      if (a.status === 'GOING') {
        x.goingHeads = Number(a.heads);
        x.goingRsvps = Number(a.n);
      } else if (a.status === 'MAYBE') x.maybe = Number(a.n);
      else if (a.status === 'WAITLISTED') x.waitlistedRsvps = Number(a.n);
    }
  }

  const p = eventPorts();
  const societyId = Number(rows[0]!.societyId);
  const uniq = (vals: (number | null | undefined)[]) => [...new Set(vals.filter(Boolean).map(Number))];
  const locs = new Map(
    await Promise.all(
      uniq(rows.map(e => e.locationNodeId)).map(
        async id => [id, await p.locations.get(societyId, id)] as const,
      ),
    ),
  );
  const books = new Map(
    await Promise.all(
      uniq(rows.map(e => e.bookingId)).map(
        async id => [id, await p.bookings.getForLink(societyId, id)] as const,
      ),
    ),
  );
  const colls = new Map(
    await Promise.all(
      uniq(rows.filter(e => e.feeMode === 'COLLECTION').map(e => e.collectionId)).map(
        async id => [id, await p.collections.get(societyId, id)] as const,
      ),
    ),
  );

  const attendees = new Map<number, EventDto['attendees']>();
  if (o.detail)
    for (const e of rows) {
      const show = isEventManager(ctx, e) || s.showAttendeesToResidents;
      if (!show) {
        attendees.set(Number(e.id), null);
        continue;
      }
      const going = await EventRsvp.findAll({
        where: { eventId: e.id, status: 'GOING' },
        order: [
          ['respondedAt', 'ASC'],
          ['id', 'ASC'],
        ],
        limit: 100,
        transaction: t,
      });
      const book = await authorResolver(ctx, s, { moderatorView: isEventManager(ctx, e), t }).load(
        going.map(r => ({ userId: Number(r.userId), unitId: Number(r.unitId) })),
      );
      attendees.set(
        Number(e.id),
        going.map(r => {
          const a = book.get(Number(r.userId), Number(r.unitId));
          return { displayName: a.displayName, unitLabel: a.unitLabel };
        }),
      );
    }

  const out: EventDto[] = [];
  for (const e of rows) {
    const id = Number(e.id);
    const my = myByEvent.get(id);
    const loc = e.locationNodeId ? locs.get(Number(e.locationNodeId)) : null;
    const book = e.bookingId ? books.get(Number(e.bookingId)) : null;
    const coll = e.feeMode === 'COLLECTION' && e.collectionId ? colls.get(Number(e.collectionId)) : null;
    const manager = isEventManager(ctx, e);
    const cover = e.coverFileId ? ((await photoDtos([Number(e.coverFileId)]))[0] ?? null) : null;
    const dto: EventDto = {
      id,
      title: e.title,
      description: e.description ?? '',
      category: e.category,
      status: e.status,
      cancelReason: e.status === 'CANCELLED' ? (e.cancelReason ?? null) : null,
      startAt: iso(e.startAt)!,
      endAt: iso(e.endAt)!,
      venue: {
        type: e.venueType,
        locationNodeId: e.locationNodeId ? Number(e.locationNodeId) : null,
        locationName: loc?.name ?? null,
        bookingId: e.bookingId ? Number(e.bookingId) : null,
        bookingStatus: book?.status ?? null,
        amenityName: book?.amenityName ?? null,
        venueText: e.venueText ?? null,
      },
      audience: e.audience,
      buildingId: e.buildingId ? Number(e.buildingId) : null,
      groupId: e.groupId ? Number(e.groupId) : null,
      organiser: authors.get(Number(e.organiserUserId), e.organiserUnitId),
      capacity: e.capacity === null || e.capacity === undefined ? null : Number(e.capacity),
      confirmedHeadCount: Number(e.confirmedHeadCount),
      seatsLeft: seatsLeft(e),
      maxGuestsPerRsvp: Number(e.maxGuestsPerRsvp),
      allowWaitlist: Boolean(e.allowWaitlist),
      rsvpDeadlineAt: iso(e.rsvpDeadlineAt),
      fee: {
        mode: e.feeMode,
        perHeadPaise:
          e.feePerHeadPaise === null || e.feePerHeadPaise === undefined ? null : Number(e.feePerHeadPaise),
        dueDate: e.feeDueDate ?? null,
        collection: coll
          ? {
              id: coll.id,
              title: coll.title,
              targetPaise: coll.targetPaise,
              collectedPaise: coll.collectedPaise,
              status: coll.status,
            }
          : null,
      },
      coverPhoto: cover,
      myRsvp: my
        ? {
            status: my.status,
            guestCount: Number(my.guestCount),
            headCount: 1 + Number(my.guestCount),
            feeState: my.feeState,
            feePaise: Number(my.feePaise),
            invoiceId: my.invoiceId ? Number(my.invoiceId) : null,
            waitlistPosition: positions.get(Number(my.id)) ?? null,
          }
        : null,
      galleryOpen: galleryOpen(e, s),
      version: Number(e.version),
      reviewNote: manager ? (e.reviewNote ?? null) : null,
    };
    if (manager) dto.rsvpSummary = summaries.get(id)!;
    if (o.detail) dto.attendees = attendees.get(id) ?? null;
    out.push(dto);
  }
  return out;
}

// ------------------------------------------------------------------ 8.17, 8.18
export interface RsvpResultDto {
  eventId: number;
  status: string;
  guestCount: number;
  headCount: number;
  feeState: string;
  feePaise: number;
  invoiceId: number | null;
  waitlistPosition: number | null;
  confirmedHeadCount: number;
  seatsLeft: number | null;
}
export interface AttendeeDto {
  id: number;
  userId: number;
  displayName: string;
  unitLabel: string | null;
  status: string;
  guestCount: number;
  headCount: number;
  note: string | null;
  feeState: string;
  feePaise: number;
  invoiceId: number | null;
  waitlistPosition: number | null;
  respondedAt: string;
}

export async function attendeeDtos(
  ctx: Ctx,
  s: CommunitySettings,
  rows: EventRsvp[],
  t?: Transaction,
): Promise<AttendeeDto[]> {
  if (!rows.length) return [];
  const book = await authorResolver(ctx, s, { moderatorView: true, t }).load(
    rows.map(r => ({ userId: Number(r.userId), unitId: Number(r.unitId) })),
  );
  const pos = await waitlistPositions(
    rows.filter(r => r.status === 'WAITLISTED').map(r => Number(r.id)),
    t,
  );
  return rows.map(r => {
    const a = book.get(Number(r.userId), Number(r.unitId));
    return {
      id: Number(r.id),
      userId: Number(r.userId),
      displayName: a.displayName,
      unitLabel: a.unitLabel,
      status: r.status,
      guestCount: Number(r.guestCount),
      headCount: 1 + Number(r.guestCount),
      note: r.note ?? null,
      feeState: r.feeState,
      feePaise: Number(r.feePaise),
      invoiceId: r.invoiceId ? Number(r.invoiceId) : null,
      waitlistPosition: pos.get(Number(r.id)) ?? null,
      respondedAt: iso(r.respondedAt)!,
    };
  });
}

/** Flat labels for the attendee list sort (`sortBy=unitLabel`). */
export async function unitLabels(unitIds: number[]): Promise<Map<number, string>> {
  if (!unitIds.length) return new Map();
  const units = await Unit.findAll({
    where: { id: { [Op.in]: unitIds } },
    attributes: ['id', 'label'],
    paranoid: false,
  });
  return new Map(units.map(u => [Number(u.id), u.label]));
}
