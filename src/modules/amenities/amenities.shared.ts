import { randomBytes } from 'node:crypto';
import { Op, QueryTypes, Transaction } from 'sequelize';
import {
  Amenity,
  AmenityBlackout,
  AmenityRule,
  Booking,
  LocationNode,
  Unit,
  User,
  sequelize,
} from '../../models';
import { kv } from '../../lib/kv';
import { logger } from '../../lib/logger';
import { emitToRoom } from '../../lib/realtime';
import { AppError, NotFoundError } from '../../utils/errors';
import { audit } from '../../utils/audit';
import type { Ctx } from '../../types/context';
import { getSocietyInfo } from '../access-control/access-control.access';
import { notify, type NotifyOptions, type Recipient } from '../communication/communication.public';
import { holidays, settings } from '../society-setup/society-setup.public';
import {
  ACTIVE_STATUSES,
  COUNTED_STATUSES,
  ERR,
  LIMITS,
  RT,
  SETTING,
  availabilityCacheKey,
  roomAmenities,
  roomGate,
  roomUnit,
  roomUser,
  type BookingStatus,
} from './amenities.constants';
import { amenityPorts } from './amenities.ports';
import { base32Token, limitWindows } from './amenities.rules';
import { DEFAULT_TZ, addDaysYmd, hm } from './amenities.time';
import type { AmenityConfig, AmenitySettings, BlackoutSpan, Occupancy, RulesConfig } from './amenities.types';

/** Helpers shared by the foundation and the parts: context, settings, locks (BR-18-20, BR-18-24), loaders, after-commit side effects. */

export function societyIdOf(ctx: Ctx): number {
  const id = ctx.society?.id;
  if (!id) throw new Error('amenities: the context carries no society');
  return id;
}
/** The society time zone (BR-18-10). */
export const tzOf = (ctx: Ctx): string => ctx.society?.timezone || DEFAULT_TZ;
/** A context for jobs and hooks acting on one society (system actor, no user; audit `actorRole 'system'`). */
export async function societyCtx(societyId: number, requestId = 'amenities-job'): Promise<Ctx> {
  const s = await getSocietyInfo(societyId);
  return {
    requestId,
    ip: '',
    userAgent: '',
    society: s ?? { id: societyId, name: '', status: 'ACTIVE', timezone: DEFAULT_TZ, planKey: '' },
    permissions: new Set(),
    unitIds: [],
    unitLinks: [],
    actorRoleKey: 'system',
  };
}
export const userIdOf = (ctx: Ctx): number | null => ctx.user?.id ?? null;

export const notImplemented = (what: string): AppError =>
  new AppError(501, ERR.notImplemented, `${what}: not implemented in foundation (filled by its part)`);
export const stale = (): AppError =>
  new AppError(409, ERR.staleVersion, 'This record was changed by someone else. Reload and try again.');
/** A short-lived link of a module 01 file (cover photo, damage photo); null when there is none or the file is gone (section 13). */
export async function photoLink(fileId: number | null | undefined): Promise<string | null> {
  if (!fileId) return null;
  const r = await amenityPorts().files.downloadUrl(Number(fileId), LIMITS.photoUrlMinutes);
  return r?.url ?? null;
}

/** The damage photos linked to a booking with their links (8.16; callers have checked access: unit residents or `amenities.bookings.view`). */
export async function damagePhotos(bookingId: number): Promise<{ fileId: number; url: string }[]> {
  const ids = amenityPorts().files.list('booking', bookingId);
  const out = await Promise.all(ids.map(async fileId => ({ fileId, url: await photoLink(fileId) })));
  return out.filter((p): p is { fileId: number; url: string } => p.url !== null);
}

export const amenityNotFound = (): NotFoundError =>
  new NotFoundError(ERR.amenityNotFound, 'Amenity not found');
export const bookingNotFound = (): NotFoundError =>
  new NotFoundError(ERR.bookingNotFound, 'Booking not found');
export const blackoutNotFound = (): NotFoundError =>
  new NotFoundError(ERR.blackoutNotFound, 'Blackout not found');

/**
 * BR-18-20: every write that adds occupancy runs in ONE transaction with isolation READ COMMITTED whose first statement is the amenity lock.
 * Use `amenityTx(t => …)` for create, waitlist promotion, accept-offer and blackout create; plain `sequelize.transaction` elsewhere.
 */
export const amenityTx = <T>(fn: (t: Transaction) => Promise<T>): Promise<T> =>
  sequelize.transaction({ isolationLevel: Transaction.ISOLATION_LEVELS.READ_COMMITTED }, fn);

/** BR-18-20 first statement: `SELECT id, version, status FROM amenities WHERE id = ? AND societyId = ? AND deletedAt IS NULL FOR UPDATE`. */
export async function lockAmenity(
  societyId: number,
  amenityId: number,
  t: Transaction,
): Promise<{ id: number; version: number; status: string }> {
  const [row] = await sequelize.query<{ id: number; version: number; status: string }>(
    'SELECT id, version, status FROM amenities WHERE id = ? AND societyId = ? AND deletedAt IS NULL FOR UPDATE',
    { replacements: [amenityId, societyId], type: QueryTypes.SELECT, transaction: t },
  );
  if (!row) throw amenityNotFound();
  return { id: Number(row.id), version: Number(row.version), status: row.status };
}
/** BR-18-20 society-wide blackout: locks every amenity row of the society in ascending id order; returns the ids. */
export async function lockAllAmenities(societyId: number, t: Transaction): Promise<number[]> {
  const rows = await sequelize.query<{ id: number }>(
    'SELECT id FROM amenities WHERE societyId = ? AND deletedAt IS NULL ORDER BY id ASC FOR UPDATE',
    { replacements: [societyId], type: QueryTypes.SELECT, transaction: t },
  );
  return rows.map(r => Number(r.id));
}
/** BR-18-24 last lock: the booking row `FOR UPDATE` (404 `BOOKING_NOT_FOUND`, optional version → `409 STALE_VERSION`). */
export async function lockBooking(
  societyId: number,
  id: number,
  t: Transaction,
  version?: number,
): Promise<Booking> {
  const b = await Booking.findOne({ where: { id, societyId }, transaction: t, lock: t.LOCK.UPDATE });
  if (!b) throw bookingNotFound();
  if (version !== undefined && b.version !== version) throw stale();
  return b;
}
/** Optimistic version check for amenity, rules and blackout rows. */
export function checkVersion(row: { version: number }, version: number): void {
  if (row.version !== version) throw stale();
}

// ------------------------------------------------------------------ settings (section 16, module 08)
const SETTING_KEYS = Object.entries(SETTING);
/** Every `amenities.*` setting, typed (module 08 caches them). */
export async function amenitySettings(societyId: number): Promise<AmenitySettings> {
  const raw = await settings.getMany(
    societyId,
    SETTING_KEYS.map(([, v]) => v),
  );
  return Object.fromEntries(SETTING_KEYS.map(([k, v]) => [k, raw[v]])) as unknown as AmenitySettings;
}
/** Module 11 `billing.applyGst` (BR-18-19 GST estimate). */
export async function applyGstOn(societyId: number): Promise<boolean> {
  return Boolean(await settings.get(societyId, 'billing.applyGst' as never));
}
/** Module 08 office-closed holidays between two dates (BR-18-13, BR-18-18). */
export async function holidaySet(societyId: number, from: string, to: string): Promise<Set<string>> {
  const rows = await holidays.listBetween(societyId, from, to);
  return new Set(rows.filter(h => h.isOfficeClosed).map(h => h.holidayDate));
}

// ------------------------------------------------------------------ loaders
/** Catalogue fields as the pure rules read them (TIME columns as `HH:mm`). */
export function amenityConfigOf(a: Amenity): AmenityConfig {
  return {
    capacity: a.capacity,
    bookingMode: a.bookingMode,
    slotModel: a.slotModel,
    fixedSlots: a.fixedSlots,
    openingHours: a.openingHours ?? [],
    slotGranularityMinutes: a.slotGranularityMinutes,
    minDurationMinutes: a.minDurationMinutes,
    maxDurationMinutes: a.maxDurationMinutes,
    bufferMinutes: a.bufferMinutes,
    checkInTime: hm(a.checkInTime),
    checkOutTime: hm(a.checkOutTime),
    minNights: a.minNights,
    maxNights: a.maxNights,
  };
}
/** Rule fields as the pure rules read them (money as numbers, booleans as booleans). */
export function rulesConfigOf(r: AmenityRule): RulesConfig {
  const n = (x: unknown) => Number(x);
  const nn = (x: unknown) => (x === null || x === undefined ? null : Number(x));
  return {
    eligibleRelations: r.eligibleRelations,
    ownerOfRentedUnitCanBook: Boolean(r.ownerOfRentedUnitCanBook),
    minNoticeMinutes: n(r.minNoticeMinutes),
    maxAdvanceDays: n(r.maxAdvanceDays),
    maxBookingsPerUnitPerWeek: nn(r.maxBookingsPerUnitPerWeek),
    maxBookingsPerUnitPerMonth: nn(r.maxBookingsPerUnitPerMonth),
    maxActiveBookingsPerUnit: nn(r.maxActiveBookingsPerUnit),
    maxHeadcountPerBooking: nn(r.maxHeadcountPerBooking),
    closedOnHolidays: Boolean(r.closedOnHolidays),
    pricingModel: r.pricingModel,
    memberRatePaise: n(r.memberRatePaise),
    guestBookingAllowed: Boolean(r.guestBookingAllowed),
    guestRatePaise: n(r.guestRatePaise),
    weekendSurchargePct: String(r.weekendSurchargePct),
    paymentMode: r.paymentMode,
    depositPaise: n(r.depositPaise),
    requiresApproval: Boolean(r.requiresApproval),
    checkInRequired: Boolean(r.checkInRequired),
    waitlistEnabled: Boolean(r.waitlistEnabled),
    cancellationTiers: r.cancellationTiers,
    cancelCutoffMinutes: n(r.cancelCutoffMinutes),
    duesBlockExempt: Boolean(r.duesBlockExempt),
    termsText: r.termsText,
  };
}
/** A non-deleted amenity of the society with its rules row; 404 `AMENITY_NOT_FOUND` otherwise (`activeOnly` adds INACTIVE → 404, resident routes). */
export async function loadAmenity(
  societyId: number,
  amenityId: number,
  o: { t?: Transaction; activeOnly?: boolean } = {},
): Promise<{ amenity: Amenity; rules: AmenityRule }> {
  const amenity = await Amenity.findOne({ where: { id: amenityId, societyId }, transaction: o.t });
  if (!amenity || (o.activeOnly && amenity.status !== 'ACTIVE')) throw amenityNotFound();
  const rules = await AmenityRule.findOne({ where: { amenityId, societyId }, transaction: o.t });
  if (!rules) throw new Error(`amenity ${amenityId} has no rules row (BR-18-7)`);
  return { amenity, rules };
}
/** Active bookings of an amenity touching `[from, to)` (BR-18-21/22; call under the amenity lock with `t`). */
export async function occupancyOf(
  societyId: number,
  amenityId: number,
  from: Date,
  to: Date,
  t?: Transaction,
): Promise<Occupancy[]> {
  const rows = await Booking.findAll({
    where: {
      societyId,
      amenityId,
      status: { [Op.in]: [...ACTIVE_STATUSES] },
      startAt: { [Op.lt]: to },
      blockEndAt: { [Op.gt]: from },
    },
    attributes: ['id', 'unitId', 'bookedFor', 'startAt', 'endAt', 'blockEndAt', 'headcount', 'status'],
    order: [['startAt', 'ASC']],
    transaction: t,
  });
  return rows.map(b => ({
    id: b.id,
    unitId: b.unitId,
    bookedFor: b.bookedFor,
    startAt: b.startAt,
    endAt: b.endAt,
    blockEndAt: b.blockEndAt,
    headcount: b.headcount,
    status: b.status,
  }));
}
/** Blackouts of the amenity or of all amenities overlapping `[from, to)` (BR-18-13). */
export async function blackoutsOf(
  societyId: number,
  amenityId: number | null,
  from: Date,
  to: Date,
  t?: Transaction,
): Promise<BlackoutSpan[]> {
  const rows = await AmenityBlackout.findAll({
    where: {
      societyId,
      ...(amenityId === null ? {} : { [Op.or]: [{ amenityId }, { amenityId: null }] }),
      startAt: { [Op.lt]: to },
      endAt: { [Op.gt]: from },
    },
    order: [['startAt', 'ASC']],
    transaction: t,
  });
  return rows.map(b => ({
    id: b.id,
    amenityId: b.amenityId,
    kind: b.kind,
    title: b.title,
    startAt: b.startAt,
    endAt: b.endAt,
  }));
}
/** BR-18-16 counts for one unit and amenity (call under the amenity lock with `t`). */
export async function limitCounts(
  societyId: number,
  amenityId: number,
  unitId: number,
  localDate: string,
  now: Date,
  t?: Transaction,
  ignoreId?: number,
): Promise<{ week: number; month: number; active: number }> {
  const w = limitWindows(localDate);
  const base = {
    societyId,
    amenityId,
    unitId,
    ...(ignoreId ? { id: { [Op.ne]: ignoreId } } : {}),
  };
  const counted = { [Op.in]: [...COUNTED_STATUSES] };
  // sequential: never Promise.all queries on the same transaction
  const week = await Booking.count({
    where: { ...base, status: counted, localDate: { [Op.between]: [w.week.from, w.week.to] } },
    transaction: t,
  });
  const month = await Booking.count({
    where: { ...base, status: counted, localDate: { [Op.between]: [w.month.from, w.month.to] } },
    transaction: t,
  });
  const active = await Booking.count({
    where: { ...base, status: { [Op.in]: [...ACTIVE_STATUSES] }, endAt: { [Op.gt]: now } },
    transaction: t,
  });
  return { week, month, active };
}
/** BR-18-17: WAITLISTED rows of a unit across amenities. */
export const waitlistedCount = (societyId: number, unitId: number, t?: Transaction): Promise<number> =>
  Booking.count({ where: { societyId, unitId, status: 'WAITLISTED' }, transaction: t });

/** Labels of several units (any status), for DTOs. */
export async function unitLabels(
  societyId: number,
  ids: (number | null | undefined)[],
  t?: Transaction,
): Promise<Map<number, string>> {
  const want = [...new Set(ids.filter((x): x is number => !!x))];
  if (!want.length) return new Map();
  const rows = await Unit.findAll({
    where: { societyId, id: { [Op.in]: want } },
    attributes: ['id', 'label'],
    transaction: t,
  });
  return new Map(rows.map(r => [r.id!, r.label]));
}
/** Names of users, for DTOs. */
export async function userNames(
  ids: (number | null | undefined)[],
  t?: Transaction,
): Promise<Map<number, string>> {
  const want = [...new Set(ids.filter((x): x is number => !!x))];
  if (!want.length) return new Map();
  const rows = await User.findAll({
    where: { id: { [Op.in]: want } },
    attributes: ['id', 'name'],
    transaction: t,
  });
  return new Map(rows.map(r => [r.id!, r.name ?? 'User']));
}
/** Names of location nodes (8.1 `location.pathLabel` uses module 08's own path; this is the short name). */
export async function nodeNames(
  societyId: number,
  ids: (number | null | undefined)[],
  t?: Transaction,
): Promise<Map<number, string>> {
  const want = [...new Set(ids.filter((x): x is number => !!x))];
  if (!want.length) return new Map();
  const rows = await LocationNode.findAll({
    where: { societyId, id: { [Op.in]: want } },
    attributes: ['id', 'name'],
    transaction: t,
  });
  return new Map(rows.map(r => [r.id!, r.name]));
}
export const firstName = (name: string | null | undefined): string | null =>
  name ? (name.trim().split(/\s+/)[0] ?? null) : null;

/** BR-18-36: a fresh 160-bit check-in token (32 base32 characters). */
export const newCheckInToken = (): string => base32Token(randomBytes(20));

// ------------------------------------------------------------------ audit (9.3)
/** Columns never written to audit rows, logs or realtime (section 13). */
const SECRET_COLUMNS = ['checkInToken'];
/** A plain snapshot of a row for audit `before`/`after` (the check-in token removed). */
export function snapshot(row: { get(o: { plain: true }): object } | null): Record<string, unknown> | null {
  if (!row) return null;
  const out = { ...(row.get({ plain: true }) as Record<string, unknown>) };
  for (const c of SECRET_COLUMNS) delete out[c];
  return out;
}
/** Writes one 9.3 audit row in `t` (system actor for jobs and hooks). */
export async function auditAmenities(
  ctx: Ctx,
  t: Transaction,
  input: {
    action: string;
    entityType: string;
    entityId: number;
    entityLabel?: string | null;
    before?: unknown;
    after?: unknown;
    reason?: string | null;
  },
): Promise<void> {
  await audit(ctx, { ...input, societyId: societyIdOf(ctx) }, t);
}

// ------------------------------------------------------------------ after-commit side effects (9.2: never inside the outer transaction)
export function emitAfterCommit(
  t: Transaction,
  room: string,
  event: string,
  payload: Record<string, unknown>,
): void {
  t.afterCommit(() => emitToRoom(room, event, payload));
}
/** 8.5 cache drop + 9.4 `amenities.availability.changed` (`date` null = whole amenity) after commit. */
export function availabilityChangedAfterCommit(
  t: Transaction,
  societyId: number,
  amenityId: number,
  dates: string[] | null,
): void {
  t.afterCommit(async () => {
    try {
      if (dates === null) await kv().cacheDelPrefix(`am:av:${societyId}:${amenityId}:`);
      else await kv().cacheDel(...dates.map(d => availabilityCacheKey(societyId, amenityId, d)));
    } catch (err) {
      logger.warn({ err, amenityId }, 'amenities availability cache drop failed');
    }
    for (const date of dates ?? [null])
      emitToRoom(roomAmenities(societyId), RT.availabilityChanged, { amenityId, date });
  });
}
/** 9.4 `amenities.booking.updated` to the unit room (and the booker's user room for admin bookings) after commit. */
export function bookingUpdatedAfterCommit(
  t: Transaction,
  b: {
    id: number;
    status: BookingStatus;
    version: number;
    unitId: number | null;
    bookedByUserId: number;
    isAdminBooking: boolean;
  },
): void {
  const payload = { bookingId: b.id, status: b.status, version: b.version };
  if (b.unitId) emitAfterCommit(t, roomUnit(b.unitId), RT.bookingUpdated, payload);
  if (b.isAdminBooking || !b.unitId)
    emitAfterCommit(t, roomUser(b.bookedByUserId), RT.bookingUpdated, payload);
}
/** 9.4 `amenities.checkin.updated` to the gate room (no amounts, no token). */
export function checkinUpdatedAfterCommit(
  t: Transaction,
  societyId: number,
  p: {
    bookingId: number;
    bookingNo: string;
    amenityName: string;
    unitLabel: string | null;
    status: BookingStatus;
  },
): void {
  emitAfterCommit(t, roomGate(societyId), RT.checkinUpdated, p);
  t.afterCommit(async () => {
    try {
      await amenityPorts().gateConsole.bookingChanged(societyId, p.bookingId);
    } catch (err) {
      logger.warn({ err }, 'amenities gateConsole.bookingChanged failed');
    }
  });
}
/**
 * `notify()` of module 16 after commit; a failure is logged and never fails the write.
 * `societyId` is required: module 16 resolves the template, the recipients and the delivery rows per society
 * (without it every call failed with `NotifyError 500`).
 */
export function notifyAfterCommit(
  t: Transaction,
  templateKey: string,
  recipients: Recipient[],
  data: Record<string, unknown>,
  opts: NotifyOptions & { societyId: number },
): void {
  if (!recipients.length) return;
  t.afterCommit(async () => {
    try {
      await notify(templateKey, recipients, data, opts);
    } catch (err) {
      logger.error({ err, templateKey }, 'amenities notify failed');
    }
  });
}
/** 9.2: module 24 `reportsCache.touch(societyId, 'amenities')` after every booking write transaction. */
export function touchReports(t: Transaction, societyId: number): void {
  t.afterCommit(async () => {
    try {
      await amenityPorts().reportsCache.touch(societyId, 'amenities');
    } catch (err) {
      logger.warn({ err, societyId }, 'amenities reportsCache.touch failed');
    }
  });
}

/** 8.10 / 8.18 date range guard (`to − from` in days ≤ `max`). */
export function rangeWithin(from: string, to: string, maxDays: number): boolean {
  return to >= from && addDaysYmd(from, maxDays) >= to;
}
