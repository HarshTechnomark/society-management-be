import { Op, Sequelize, type Transaction, type WhereOptions } from 'sequelize';
import { Amenity, AmenityRule, Booking, sequelize } from '../../models';
import { now } from '../../lib/clock';
import type { Ctx } from '../../types/context';
import { ConflictError, NotFoundError, UnprocessableError } from '../../utils/errors';
import { pageMeta, type PageMeta } from '../../utils/pagination';
import { residents } from '../residents/residents.public';
import { locations } from '../society-setup/society-setup.public';
import { entitlements } from '../subscriptions/subscriptions.public';
import {
  ACTIVE_STATUSES,
  AUDIT,
  ENTITY,
  ERR,
  FILE_PURPOSE,
  type AmenityEntitlement,
  type NotEligibleReason,
} from './amenities.constants';
import { amenityDto, locationLabels, rulesDto, type AmenityDto } from './amenities.catalogue.dto';
import type {
  CreateBody,
  ListQuery,
  PatchBody,
  PutRulesBody,
  RulesBody,
} from './amenities.catalogue.validation';
import { amenityPorts } from './amenities.ports';
import {
  assertConfig,
  bookingConstraints,
  eligibilityProblem,
  eligibilityText,
  featureKeysFor,
  fitsConfig,
  validateAmenityConfig,
  validateRules,
} from './amenities.rules';
import {
  amenityConfigOf,
  amenityNotFound,
  auditAmenities,
  availabilityChangedAfterCommit,
  checkVersion,
  loadAmenity,
  photoLink,
  rulesConfigOf,
  snapshot,
  societyIdOf,
  tzOf,
} from './amenities.shared';
import type { AmenityConfig, AmenityListItem, BookingConstraints, RulesConfig } from './amenities.types';

/**
 * Part 18.1 catalogue (spec 8.1 to 8.4, 8.19; BR-18-1 to BR-18-9). Services take `ctx`; audit in the same transaction; realtime and the
 * availability cache drop after commit (`availabilityChangedAfterCommit`).
 */

const isUnique = (err: unknown): boolean =>
  (err as { name?: string })?.name === 'SequelizeUniqueConstraintError';
const nameTaken = () => new ConflictError(ERR.amenityNameTaken, 'An amenity with this name already exists');
const locationNotFound = () =>
  new UnprocessableError(ERR.locationNotFound, 'Pick an active location of this society', [
    { field: 'locationNodeId', message: 'Not found' },
  ]);
const hasBookings = (msg: string) => new ConflictError(ERR.amenityHasBookings, msg);

/** Section 2.2: every entitlement key the combination needs (402 FEATURE_NOT_IN_PLAN on the first missing). */
async function assertKeys(ctx: Ctx, keys: AmenityEntitlement[]): Promise<void> {
  for (const k of keys) await entitlements.assertFeature(ctx, k as never);
}

/** BR-18-2: an ACTIVE location node of the society. */
async function assertLocation(societyId: number, nodeId: number): Promise<void> {
  const n = await locations.get(societyId, nodeId);
  if (!n || n.status !== 'ACTIVE') throw locationNotFound();
}

/** BR-18-1 case-insensitive name check among non-deleted amenities (the unique key `uq_amenities_name` is the backstop). */
async function assertNameFree(societyId: number, name: string, exceptId?: number, t?: Transaction) {
  const clash = await Amenity.findOne({
    where: {
      societyId,
      ...(exceptId ? { id: { [Op.ne]: exceptId } } : {}),
      [Op.and]: [Sequelize.where(Sequelize.fn('LOWER', Sequelize.col('name')), name.toLowerCase())],
    },
    attributes: ['id'],
    transaction: t,
  });
  if (clash) throw nameTaken();
}

function rulesOf(b: RulesBody): RulesConfig {
  return {
    ...b,
    termsText: b.termsText === '' ? null : b.termsText,
  };
}

const CATALOGUE_KEYS = [
  'fixedSlots',
  'slotGranularityMinutes',
  'minDurationMinutes',
  'maxDurationMinutes',
  'checkInTime',
  'checkOutTime',
  'minNights',
  'maxNights',
] as const;

/** A create body as the pure rules read it (fields not sent are null; buffer 0). */
function configOfCreate(b: CreateBody): AmenityConfig {
  return {
    capacity: b.capacity,
    bookingMode: b.bookingMode,
    slotModel: b.slotModel,
    fixedSlots: b.fixedSlots ?? null,
    openingHours: b.openingHours,
    slotGranularityMinutes: b.slotGranularityMinutes ?? null,
    minDurationMinutes: b.minDurationMinutes ?? null,
    maxDurationMinutes: b.maxDurationMinutes ?? null,
    bufferMinutes: b.bufferMinutes ?? 0,
    checkInTime: b.checkInTime ?? null,
    checkOutTime: b.checkOutTime ?? null,
    minNights: b.minNights ?? null,
    maxNights: b.maxNights ?? null,
  };
}

/** The amenity row of the society with its rules and path label, as GET returns it. */
async function detailOf(societyId: number, a: Amenity, r: AmenityRule | null, t?: Transaction) {
  const labels = await locationLabels(societyId, [a.locationNodeId], t);
  return {
    ...amenityDto(a, r, labels.get(a.locationNodeId)),
    coverPhotoUrl: await photoLink(a.coverPhotoFileId),
  };
}

// ------------------------------------------------------------------ 8.1 list
export async function listAmenities(
  ctx: Ctx,
  q: ListQuery,
): Promise<{ items: AmenityListItem[]; pagination: PageMeta }> {
  const societyId = societyIdOf(ctx);
  const where: WhereOptions = {
    societyId,
    ...(q.status ? { status: q.status } : {}),
    ...(q.amenityType ? { amenityType: q.amenityType } : {}),
    ...(q.q ? { name: { [Op.like]: `%${q.q.replace(/[\\%_]/g, m => `\\${m}`)}%` } } : {}),
  };
  const dir = (q.sortOrder ?? (q.sortBy === 'createdAt' ? 'desc' : 'asc')).toUpperCase();
  const { rows, count } = await Amenity.findAndCountAll({
    where,
    order: [
      [q.sortBy, dir],
      ['name', 'ASC'],
      ['id', 'ASC'],
    ],
    limit: q.limit,
    offset: (q.page - 1) * q.limit,
  });
  const ids = rows.map(a => a.id!);
  const rules = ids.length
    ? await AmenityRule.findAll({ where: { societyId, amenityId: { [Op.in]: ids } } })
    : [];
  const byAmenity = new Map(rules.map(r => [r.amenityId, r]));
  const upcoming = await upcomingCounts(societyId, ids);
  const labels = await locationLabels(
    societyId,
    rows.map(a => a.locationNodeId),
  );
  const covers = await Promise.all(rows.map(a => photoLink(a.coverPhotoFileId)));
  const items: AmenityListItem[] = rows.map((a, i) => {
    const r = byAmenity.get(a.id!);
    const rc = r ? rulesConfigOf(r) : null;
    return {
      id: a.id!,
      name: a.name,
      amenityType: a.amenityType,
      status: a.status,
      location: { id: a.locationNodeId, pathLabel: labels.get(a.locationNodeId) ?? '' },
      capacity: a.capacity,
      bookingMode: a.bookingMode,
      slotModel: a.slotModel,
      pricingModel: rc?.pricingModel ?? 'FREE',
      memberRatePaise: rc?.memberRatePaise ?? 0,
      depositPaise: rc?.depositPaise ?? 0,
      requiresApproval: rc?.requiresApproval ?? false,
      upcomingBookings: upcoming.get(a.id!) ?? 0,
      coverPhotoFileId: a.coverPhotoFileId === null ? null : Number(a.coverPhotoFileId),
      coverPhotoUrl: covers[i] ?? null,
      version: a.version,
    };
  });
  return { items, pagination: pageMeta(q.page, q.limit, count) };
}

/** Active bookings that have not ended yet, per amenity (8.1 `upcomingBookings`). */
async function upcomingCounts(societyId: number, amenityIds: number[]): Promise<Map<number, number>> {
  if (!amenityIds.length) return new Map();
  const rows = (await Booking.findAll({
    where: {
      societyId,
      amenityId: { [Op.in]: amenityIds },
      status: { [Op.in]: [...ACTIVE_STATUSES] },
      endAt: { [Op.gt]: now() },
    },
    attributes: ['amenityId', [Sequelize.fn('COUNT', Sequelize.col('id')), 'n']],
    group: ['amenityId'],
    raw: true,
  })) as unknown as { amenityId: number; n: number }[];
  return new Map(rows.map(r => [Number(r.amenityId), Number(r.n)]));
}

// ------------------------------------------------------------------ 8.2 GET
export async function getAmenity(ctx: Ctx, id: number): Promise<AmenityDto> {
  const societyId = societyIdOf(ctx);
  const { amenity, rules } = await loadAmenity(societyId, id);
  return detailOf(societyId, amenity, rules);
}

// ------------------------------------------------------------------ 8.2 POST
export async function createAmenity(ctx: Ctx, b: CreateBody): Promise<AmenityDto> {
  const societyId = societyIdOf(ctx);
  const config = configOfCreate(b);
  const rules = rulesOf(b.rules);
  await assertKeys(ctx, featureKeysFor(config, rules));
  assertConfig([
    ...validateAmenityConfig(config),
    ...validateRules(rules, config).map(e => ({ ...e, field: `rules.${e.field}` })),
  ]);
  await assertLocation(societyId, b.locationNodeId);
  const userId = ctx.user?.id ?? null;
  try {
    return await sequelize.transaction(async t => {
      await assertNameFree(societyId, b.name, undefined, t);
      const a = await Amenity.create(
        {
          societyId,
          name: b.name,
          amenityType: b.amenityType,
          description: b.description ? b.description : null,
          locationNodeId: b.locationNodeId,
          coverPhotoFileId: b.coverPhotoFileId ?? null,
          ...config,
          status: 'ACTIVE',
          inactiveReason: null,
          sortOrder: b.sortOrder ?? 0,
          createdBy: userId,
          updatedBy: userId,
        },
        { transaction: t },
      );
      const r = await AmenityRule.create(
        { societyId, amenityId: a.id!, ...rules, createdBy: userId, updatedBy: userId },
        { transaction: t },
      );
      if (b.coverPhotoFileId)
        await amenityPorts().files.link(ctx, [b.coverPhotoFileId], 'amenity', a.id!, FILE_PURPOSE.cover, t);
      await auditAmenities(ctx, t, {
        action: AUDIT.amenityCreated,
        entityType: ENTITY.amenity,
        entityId: a.id!,
        entityLabel: a.name,
        after: { ...snapshot(a), rules: snapshot(r) },
      });
      availabilityChangedAfterCommit(t, societyId, a.id!, null);
      return detailOf(societyId, a, r, t);
    });
  } catch (err) {
    if (isUnique(err)) throw nameTaken();
    throw err;
  }
}

// ------------------------------------------------------------------ 8.2 PATCH
/** BR-18-8: active future bookings now outside the hours or slots, plus EXCLUSIVE bookings above capacity and SHARED slots above capacity. */
async function affectedFutureBookings(
  ctx: Ctx,
  amenityId: number,
  cfg: AmenityConfig,
  t: Transaction,
): Promise<number> {
  const rows = await Booking.findAll({
    where: {
      societyId: societyIdOf(ctx),
      amenityId,
      status: { [Op.in]: [...ACTIVE_STATUSES] },
      startAt: { [Op.gt]: now() },
    },
    attributes: ['id', 'startAt', 'endAt', 'localDate', 'nights', 'headcount', 'bookedFor'],
    transaction: t,
  });
  const tz = tzOf(ctx);
  let n = 0;
  const shared = new Map<string, number>();
  for (const b of rows) {
    if (!fitsConfig(cfg, b, tz)) {
      n += 1;
      continue;
    }
    if (cfg.bookingMode === 'EXCLUSIVE') {
      if (b.headcount > cfg.capacity) n += 1;
    } else {
      const k = `${b.startAt.getTime()}:${b.endAt.getTime()}`;
      shared.set(k, (shared.get(k) ?? 0) + b.headcount);
    }
  }
  for (const used of shared.values()) if (used > cfg.capacity) n += 1;
  return n;
}

export async function patchAmenity(
  ctx: Ctx,
  id: number,
  b: PatchBody,
): Promise<AmenityDto & { affectedFutureBookings: number }> {
  const societyId = societyIdOf(ctx);
  const { version, ...fields } = b;
  try {
    return await sequelize.transaction(async t => {
      const a = await Amenity.findOne({
        where: { id, societyId },
        transaction: t,
        lock: t.LOCK.UPDATE,
      });
      if (!a) throw amenityNotFound();
      checkVersion(a, version);
      const r = (await AmenityRule.findOne({ where: { amenityId: id, societyId }, transaction: t }))!;
      const before = snapshot(a);
      const current = amenityConfigOf(a);
      const next: AmenityConfig = { ...current };
      for (const k of Object.keys(next) as (keyof AmenityConfig)[])
        if (k in fields && (fields as Record<string, unknown>)[k] !== undefined)
          (next as unknown as Record<string, unknown>)[k] = (fields as Record<string, unknown>)[k];
      // a model change drops the fields the new model does not use unless the body sets them
      if (fields.slotModel && fields.slotModel !== current.slotModel)
        for (const k of CATALOGUE_KEYS)
          if (!(k in fields)) (next as unknown as Record<string, unknown>)[k] = null;
      if (fields.bookingMode === 'SHARED' && !('bufferMinutes' in fields)) next.bufferMinutes = 0;
      const modelChanged = next.slotModel !== current.slotModel || next.bookingMode !== current.bookingMode;
      if (modelChanged) {
        const active = await Booking.count({
          where: { societyId, amenityId: id, status: { [Op.in]: [...ACTIVE_STATUSES] } },
          transaction: t,
        });
        if (active)
          throw hasBookings('Booking mode and slot model cannot change while active bookings exist');
      }
      await assertKeys(ctx, featureKeysFor(next, null));
      assertConfig([
        ...validateAmenityConfig(next),
        ...validateRules(rulesConfigOf(r), next).map(e => ({ ...e, field: `rules.${e.field}` })),
      ]);
      if (fields.locationNodeId !== undefined && fields.locationNodeId !== a.locationNodeId)
        await assertLocation(societyId, fields.locationNodeId);
      if (fields.name !== undefined && fields.name.toLowerCase() !== a.name.toLowerCase())
        await assertNameFree(societyId, fields.name, id, t);
      const newPhoto =
        fields.coverPhotoFileId !== undefined &&
        fields.coverPhotoFileId !== null &&
        Number(fields.coverPhotoFileId) !== Number(a.coverPhotoFileId)
          ? fields.coverPhotoFileId
          : null;
      a.set({
        ...next,
        ...(fields.name !== undefined ? { name: fields.name } : {}),
        ...(fields.amenityType !== undefined ? { amenityType: fields.amenityType } : {}),
        ...(fields.description !== undefined ? { description: fields.description || null } : {}),
        ...(fields.locationNodeId !== undefined ? { locationNodeId: fields.locationNodeId } : {}),
        ...(fields.coverPhotoFileId !== undefined ? { coverPhotoFileId: fields.coverPhotoFileId } : {}),
        ...(fields.sortOrder !== undefined ? { sortOrder: fields.sortOrder } : {}),
        version: a.version + 1,
        updatedBy: ctx.user?.id ?? null,
      });
      await a.save({ transaction: t });
      if (newPhoto) await amenityPorts().files.link(ctx, [newPhoto], 'amenity', a.id!, FILE_PURPOSE.cover, t);
      await auditAmenities(ctx, t, {
        action: AUDIT.amenityUpdated,
        entityType: ENTITY.amenity,
        entityId: a.id!,
        entityLabel: a.name,
        before,
        after: snapshot(a),
      });
      availabilityChangedAfterCommit(t, societyId, a.id!, null);
      const affected = await affectedFutureBookings(ctx, a.id!, amenityConfigOf(a), t);
      return { ...(await detailOf(societyId, a, r, t)), affectedFutureBookings: affected };
    });
  } catch (err) {
    if (isUnique(err)) throw nameTaken();
    throw err;
  }
}

// ------------------------------------------------------------------ 8.3 PUT rules
export async function putRules(ctx: Ctx, id: number, b: PutRulesBody) {
  const societyId = societyIdOf(ctx);
  const { version, ...body } = b;
  const rules = rulesOf(body);
  await assertKeys(ctx, featureKeysFor(null, rules));
  return sequelize.transaction(async t => {
    const a = await Amenity.findOne({ where: { id, societyId }, transaction: t });
    if (!a) throw amenityNotFound();
    const r = await AmenityRule.findOne({
      where: { amenityId: id, societyId },
      transaction: t,
      lock: t.LOCK.UPDATE,
    });
    if (!r) throw amenityNotFound();
    checkVersion(r, version);
    assertConfig(validateRules(rules, amenityConfigOf(a)));
    const before = snapshot(r);
    r.set({ ...rules, version: r.version + 1, updatedBy: ctx.user?.id ?? null });
    await r.save({ transaction: t });
    await auditAmenities(ctx, t, {
      action: AUDIT.rulesUpdated,
      entityType: ENTITY.amenity,
      entityId: a.id!,
      entityLabel: a.name,
      before,
      after: snapshot(r),
    });
    availabilityChangedAfterCommit(t, societyId, a.id!, null);
    return rulesDto(r);
  });
}

// ------------------------------------------------------------------ 8.4 status and delete
export async function setAmenityStatus(
  ctx: Ctx,
  id: number,
  b: { status: 'ACTIVE' | 'INACTIVE'; reason?: string; version: number },
): Promise<AmenityDto & { activeFutureBookings: number }> {
  const societyId = societyIdOf(ctx);
  return sequelize.transaction(async t => {
    const a = await Amenity.findOne({ where: { id, societyId }, transaction: t, lock: t.LOCK.UPDATE });
    if (!a) throw amenityNotFound();
    checkVersion(a, b.version);
    if (a.status === b.status)
      throw new ConflictError(ERR.invalidState, `The amenity is already ${b.status.toLowerCase()}`);
    const before = snapshot(a);
    a.set({
      status: b.status,
      inactiveReason: b.status === 'INACTIVE' ? b.reason! : null,
      version: a.version + 1,
      updatedBy: ctx.user?.id ?? null,
    });
    await a.save({ transaction: t });
    await auditAmenities(ctx, t, {
      action: AUDIT.amenityStatusChanged,
      entityType: ENTITY.amenity,
      entityId: a.id!,
      entityLabel: a.name,
      before,
      after: snapshot(a),
      reason: b.reason ?? null,
    });
    availabilityChangedAfterCommit(t, societyId, a.id!, null);
    const activeFutureBookings = await Booking.count({
      where: {
        societyId,
        amenityId: id,
        status: { [Op.in]: [...ACTIVE_STATUSES] },
        startAt: { [Op.gt]: now() },
      },
      transaction: t,
    });
    const r = await AmenityRule.findOne({ where: { amenityId: id, societyId }, transaction: t });
    return { ...(await detailOf(societyId, a, r, t)), activeFutureBookings };
  });
}

export async function deleteAmenity(ctx: Ctx, id: number, version: number): Promise<void> {
  const societyId = societyIdOf(ctx);
  await sequelize.transaction(async t => {
    const a = await Amenity.findOne({ where: { id, societyId }, transaction: t, lock: t.LOCK.UPDATE });
    if (!a) throw amenityNotFound();
    checkVersion(a, version);
    const any = await Booking.count({ where: { societyId, amenityId: id }, transaction: t });
    if (any) throw hasBookings('This amenity has bookings; deactivate it instead');
    const before = snapshot(a);
    a.set({ version: a.version + 1, updatedBy: ctx.user?.id ?? null });
    await a.save({ transaction: t });
    await a.destroy({ transaction: t });
    await auditAmenities(ctx, t, {
      action: AUDIT.amenityDeleted,
      entityType: ENTITY.amenity,
      entityId: a.id!,
      entityLabel: a.name,
      before,
    });
    availabilityChangedAfterCommit(t, societyId, a.id!, null);
  });
}

// ------------------------------------------------------------------ 8.19 GET /me/amenities
export interface MeAmenityItem extends BookingConstraints {
  id: number;
  name: string;
  amenityType: string;
  description: string | null;
  coverPhotoFileId: number | null;
  /** Short-lived link of the cover photo (section 13 `AMENITY_PHOTO`, SOCIETY visibility); null when none. */
  coverPhotoUrl: string | null;
  location: { id: number; pathLabel: string };
  capacity: number;
  bookingMode: string;
  slotModel: string;
  pricingModel: string;
  myRatePaise: number;
  guestRatePaise: number | null;
  depositPaise: number;
  paymentMode: string;
  requiresApproval: boolean;
  waitlistEnabled: boolean;
  eligible: boolean;
  notEligibleReason: NotEligibleReason | null;
  notEligibleText: string | null;
  termsText: string | null;
}

export async function listMyAmenities(
  ctx: Ctx,
  q: { unitId?: number },
): Promise<{ unitId: number | null; items: MeAmenityItem[] }> {
  const societyId = societyIdOf(ctx);
  const unitIds = ctx.unitIds ?? [];
  if (q.unitId !== undefined && !unitIds.includes(q.unitId))
    throw new NotFoundError(ERR.unitNotFound, 'Unit not found');
  const unitId = q.unitId ?? unitIds[0] ?? null;
  let relation: string | null = null;
  let occupancy: string | null = null;
  if (unitId !== null && ctx.user) {
    const links = await residents.getActiveUnitLinks(societyId, ctx.user.id);
    relation = links.find(l => l.unitId === unitId)?.relation ?? null;
    occupancy = (await residents.occupancyOf(societyId, [unitId])).get(unitId) ?? null;
  }
  const rows = await Amenity.findAll({
    where: { societyId, status: 'ACTIVE' },
    order: [
      ['sortOrder', 'ASC'],
      ['name', 'ASC'],
      ['id', 'ASC'],
    ],
  });
  const rules = rows.length
    ? await AmenityRule.findAll({
        where: { societyId, amenityId: { [Op.in]: rows.map(a => a.id!) } },
      })
    : [];
  const byAmenity = new Map(rules.map(r => [r.amenityId, rulesConfigOf(r)]));
  const labels = await locationLabels(
    societyId,
    rows.map(a => a.locationNodeId),
  );
  const covers = new Map(
    await Promise.all(rows.map(async a => [a.id!, await photoLink(a.coverPhotoFileId)] as const)),
  );
  const items = rows.flatMap((a): MeAmenityItem[] => {
    const r = byAmenity.get(a.id!);
    if (!r) return [];
    const problem = eligibilityProblem(r, {
      relation: relation as never,
      occupancy,
    });
    return [
      {
        id: a.id!,
        name: a.name,
        amenityType: a.amenityType,
        description: a.description,
        coverPhotoFileId: a.coverPhotoFileId === null ? null : Number(a.coverPhotoFileId),
        coverPhotoUrl: covers.get(a.id!) ?? null,
        location: { id: a.locationNodeId, pathLabel: labels.get(a.locationNodeId) ?? '' },
        capacity: a.capacity,
        bookingMode: a.bookingMode,
        slotModel: a.slotModel,
        ...bookingConstraints(amenityConfigOf(a), r),
        pricingModel: r.pricingModel,
        myRatePaise: r.memberRatePaise,
        guestRatePaise: r.guestBookingAllowed ? r.guestRatePaise : null,
        depositPaise: r.depositPaise,
        paymentMode: r.paymentMode,
        requiresApproval: r.requiresApproval,
        waitlistEnabled: r.waitlistEnabled,
        eligible: problem === null,
        notEligibleReason: problem,
        notEligibleText: problem ? eligibilityText(problem) : null,
        termsText: r.termsText,
      },
    ];
  });
  return { unitId, items };
}
