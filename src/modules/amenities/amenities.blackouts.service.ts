import { Op, type Transaction, type WhereOptions } from 'sequelize';
import { Amenity, AmenityBlackout, Booking, sequelize } from '../../models';
import { now } from '../../lib/clock';
import type { Ctx } from '../../types/context';
import { ConflictError, UnprocessableError } from '../../utils/errors';
import { pageMeta, type PageMeta } from '../../utils/pagination';
import { ACTIVE_STATUSES, AUDIT, ENTITY, ERR, LIMITS } from './amenities.constants';
import type {
  BlackoutCreateBody,
  BlackoutListQuery,
  BlackoutPatchBody,
} from './amenities.catalogue.validation';
import { enqueueBlackoutCancelAfterCommit } from './amenities.jobs';
import {
  amenityTx,
  auditAmenities,
  availabilityChangedAfterCommit,
  blackoutNotFound,
  checkVersion,
  lockAllAmenities,
  lockAmenity,
  snapshot,
  societyIdOf,
  tzOf,
} from './amenities.shared';
import { localToUtc } from './amenities.time';

/**
 * Part 18.1 blackouts (spec 8.7; BR-18-13, BR-18-20). Create runs under the BR-18-20 amenity lock (one amenity, or every amenity of the society in
 * ascending id order) so a booking created at the same moment either commits first (and is counted / cancelled) or sees the blackout. The
 * cancellation of overlapping bookings is the job `amenities:blackout-cancel` (part 18.2), queued after commit when `cancelExisting`.
 */

const MIN = 60_000;
const DAY = 86_400_000;
const rangeInvalid = (field: string, message: string) =>
  new UnprocessableError(ERR.blackoutRangeInvalid, message, [{ field, message }]);

export interface BlackoutDto {
  id: number;
  amenityId: number | null;
  amenityName: string | null;
  kind: string;
  title: string;
  startAt: Date;
  endAt: Date;
  cancelExisting: boolean;
  cancelledCount: number;
  version: number;
  createdBy: number | null;
  createdAt: Date;
  updatedAt: Date;
}

function dto(b: AmenityBlackout, names: Map<number, string>): BlackoutDto {
  return {
    id: b.id!,
    amenityId: b.amenityId,
    amenityName: b.amenityId === null ? null : (names.get(b.amenityId) ?? null),
    kind: b.kind,
    title: b.title,
    startAt: b.startAt,
    endAt: b.endAt,
    cancelExisting: Boolean(b.cancelExisting),
    cancelledCount: b.cancelledCount,
    version: b.version,
    createdBy: b.createdBy,
    createdAt: b.createdAt,
    updatedAt: b.updatedAt,
  };
}

async function amenityNames(societyId: number, ids: (number | null)[], t?: Transaction) {
  const want = [...new Set(ids.filter((x): x is number => x !== null))];
  if (!want.length) return new Map<number, string>();
  const rows = await Amenity.findAll({
    where: { societyId, id: { [Op.in]: want } },
    attributes: ['id', 'name'],
    paranoid: false,
    transaction: t,
  });
  return new Map(rows.map(r => [r.id!, r.name]));
}

/** Amenity ids a blackout applies to (its amenity, or every non-deleted amenity of the society). */
async function affectedAmenityIds(societyId: number, amenityId: number | null, t: Transaction) {
  if (amenityId !== null) return [amenityId];
  const rows = await Amenity.findAll({ where: { societyId }, attributes: ['id'], transaction: t });
  return rows.map(r => r.id!);
}

// ------------------------------------------------------------------ list
export async function listBlackouts(
  ctx: Ctx,
  q: BlackoutListQuery,
): Promise<{ items: BlackoutDto[]; pagination: PageMeta }> {
  const societyId = societyIdOf(ctx);
  const tz = tzOf(ctx);
  const and: WhereOptions[] = [{ societyId }];
  if (q.all) and.push({ amenityId: null });
  else if (q.amenityId) and.push({ [Op.or]: [{ amenityId: q.amenityId }, { amenityId: null }] });
  if (q.from) and.push({ endAt: { [Op.gt]: localToUtc(q.from, 0, tz)! } });
  if (q.to) and.push({ startAt: { [Op.lt]: localToUtc(q.to, 1440, tz)! } });
  const { rows, count } = await AmenityBlackout.findAndCountAll({
    where: { [Op.and]: and },
    order: [
      ['startAt', q.sortOrder.toUpperCase()],
      ['id', 'ASC'],
    ],
    limit: q.limit,
    offset: (q.page - 1) * q.limit,
  });
  const names = await amenityNames(
    societyId,
    rows.map(r => r.amenityId),
  );
  return { items: rows.map(r => dto(r, names)), pagination: pageMeta(q.page, q.limit, count) };
}

// ------------------------------------------------------------------ create
export async function createBlackout(
  ctx: Ctx,
  b: BlackoutCreateBody,
): Promise<{ blackout: BlackoutDto; overlappingBookings: number }> {
  const societyId = societyIdOf(ctx);
  const at = now();
  if (b.startAt.getTime() < at.getTime() - LIMITS.blackoutPastSlackMinutes * MIN)
    throw rangeInvalid('startAt', 'The blackout cannot start in the past');
  if (b.endAt.getTime() <= b.startAt.getTime())
    throw rangeInvalid('endAt', 'The end must be after the start');
  if (b.endAt.getTime() - b.startAt.getTime() > LIMITS.blackoutMaxDays * DAY)
    throw rangeInvalid('endAt', `At most ${LIMITS.blackoutMaxDays} days`);
  return amenityTx(async t => {
    // BR-18-20: the lock is the first statement
    const ids =
      b.amenityId === null
        ? await lockAllAmenities(societyId, t)
        : [(await lockAmenity(societyId, b.amenityId, t)).id];
    const userId = ctx.user?.id ?? null;
    const row = await AmenityBlackout.create(
      {
        societyId,
        amenityId: b.amenityId,
        kind: b.kind,
        title: b.title,
        startAt: b.startAt,
        endAt: b.endAt,
        cancelExisting: b.cancelExisting,
        createdBy: userId,
        updatedBy: userId,
      },
      { transaction: t },
    );
    const overlappingBookings = ids.length
      ? await Booking.count({
          where: {
            societyId,
            amenityId: { [Op.in]: ids },
            status: { [Op.in]: [...ACTIVE_STATUSES] },
            startAt: { [Op.lt]: b.endAt },
            endAt: { [Op.gt]: b.startAt },
          },
          transaction: t,
        })
      : 0;
    await auditAmenities(ctx, t, {
      action: AUDIT.blackoutCreated,
      entityType: ENTITY.blackout,
      entityId: row.id!,
      entityLabel: row.title,
      after: { ...snapshot(row), overlappingBookings },
    });
    for (const id of ids) availabilityChangedAfterCommit(t, societyId, id, null);
    if (b.cancelExisting) enqueueBlackoutCancelAfterCommit(t, societyId, row.id!);
    const names = await amenityNames(societyId, [row.amenityId], t);
    return { blackout: dto(row, names), overlappingBookings };
  });
}

async function lockBlackout(societyId: number, id: number, version: number, t: Transaction) {
  const row = await AmenityBlackout.findOne({
    where: { id, societyId },
    transaction: t,
    lock: t.LOCK.UPDATE,
  });
  if (!row) throw blackoutNotFound();
  checkVersion(row, version);
  return row;
}

// ------------------------------------------------------------------ patch (title, shorten)
export async function patchBlackout(ctx: Ctx, id: number, b: BlackoutPatchBody): Promise<BlackoutDto> {
  const societyId = societyIdOf(ctx);
  return sequelize.transaction(async t => {
    const row = await lockBlackout(societyId, id, b.version, t);
    const before = snapshot(row);
    if (b.endAt !== undefined) {
      const at = now();
      if (b.endAt.getTime() > row.endAt.getTime())
        throw rangeInvalid('endAt', 'A blackout can only be shortened');
      if (b.endAt.getTime() <= row.startAt.getTime())
        throw rangeInvalid('endAt', 'The end must be after the start');
      if (b.endAt.getTime() < at.getTime()) throw rangeInvalid('endAt', 'The end cannot be in the past');
    }
    row.set({
      ...(b.title !== undefined ? { title: b.title } : {}),
      ...(b.endAt !== undefined ? { endAt: b.endAt } : {}),
      version: row.version + 1,
      updatedBy: ctx.user?.id ?? null,
    });
    await row.save({ transaction: t });
    await auditAmenities(ctx, t, {
      action: AUDIT.blackoutUpdated,
      entityType: ENTITY.blackout,
      entityId: row.id!,
      entityLabel: row.title,
      before,
      after: snapshot(row),
    });
    for (const aid of await affectedAmenityIds(societyId, row.amenityId, t))
      availabilityChangedAfterCommit(t, societyId, aid, null);
    return dto(row, await amenityNames(societyId, [row.amenityId], t));
  });
}

// ------------------------------------------------------------------ delete (future only)
export async function deleteBlackout(ctx: Ctx, id: number, version: number): Promise<void> {
  const societyId = societyIdOf(ctx);
  await sequelize.transaction(async t => {
    const row = await lockBlackout(societyId, id, version, t);
    if (row.startAt.getTime() <= now().getTime())
      throw new ConflictError(ERR.blackoutStarted, 'This blackout has started; shorten it instead');
    const before = snapshot(row);
    const amenityIds = await affectedAmenityIds(societyId, row.amenityId, t);
    await row.destroy({ transaction: t });
    await auditAmenities(ctx, t, {
      action: AUDIT.blackoutDeleted,
      entityType: ENTITY.blackout,
      entityId: id,
      entityLabel: before?.title as string,
      before,
    });
    for (const aid of amenityIds) availabilityChangedAfterCommit(t, societyId, aid, null);
  });
}
