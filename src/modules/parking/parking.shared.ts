import { Op, QueryTypes, Transaction, type WhereOptions } from 'sequelize';
import {
  LocationNode,
  ParkingSlot,
  ParkingViolation,
  ParkingWaitlist,
  SlotAllotment,
  Unit,
  User,
  Vehicle,
  VehicleSticker,
  sequelize,
} from '../../models';
import { now } from '../../lib/clock';
import { logger } from '../../lib/logger';
import { emitToRoom } from '../../lib/realtime';
import { audit } from '../../utils/audit';
import { AppError, NotFoundError, UnprocessableError } from '../../utils/errors';
import { nextNumber } from '../../utils/numberSequences';
import type { Ctx } from '../../types/context';
import { getSocietyInfo } from '../access-control/access-control.access';
import { usersWithPermission } from '../access-control/access-control.public';
import { notify, type NotifyOptions, type Recipient } from '../communication/communication.public';
import { residents } from '../residents/residents.public';
import { locations, settings, units } from '../society-setup/society-setup.public';
import type { UnitDto } from '../society-setup/society-setup.types';
import {
  BILLING_SETTING,
  ERR,
  HOLDER_TENURES,
  NUMBER_SERIES,
  OPEN_ALLOTMENT_STATUSES,
  REGISTERED_STATUSES,
  RT,
  SETTING,
  roomAdmin,
  roomGate,
  roomUnit,
  type VehicleClass,
} from './parking.constants';
import { parkingPorts } from './parking.ports';
import { findConflict, priorityGroupFor, slotAlreadyAllotted } from './parking.rules';
import { DEFAULT_TZ, todayIn } from './parking.time';
import type { AllotmentSpan, ParkingSettings } from './parking.types';

/** Helpers shared by the foundation and the parts: context, settings, locks (BR-19-12 order), loaders, recipients, after-commit side effects. */

// ------------------------------------------------------------------ context
export function societyIdOf(ctx: Ctx): number {
  const id = ctx.society?.id;
  if (!id) throw new Error('parking: the context carries no society');
  return id;
}
/** The society time zone (BR-19-11 dates are society local). */
export const tzOf = (ctx: Ctx): string => ctx.society?.timezone || DEFAULT_TZ;
/** Society-local today for the caller's society. */
export const todayOf = (ctx: Ctx): string => todayIn(now(), tzOf(ctx));
export const userIdOf = (ctx: Ctx): number | null => ctx.user?.id ?? null;
/** A context for jobs and hooks acting on one society (system actor, no user; audit `actorRole 'system'`). */
export async function societyCtx(societyId: number, requestId = 'parking-job'): Promise<Ctx> {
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

// ------------------------------------------------------------------ errors
export const notImplemented = (what: string): AppError =>
  new AppError(501, ERR.notImplemented, `${what}: not implemented in foundation (filled by its part)`);
export const stale = (): AppError =>
  new AppError(409, ERR.staleVersion, 'This record was changed by someone else. Reload and try again.');
export const slotNotFound = (): NotFoundError =>
  new NotFoundError(ERR.slotNotFound, 'Parking slot not found');
export const allotmentNotFound = (): NotFoundError =>
  new NotFoundError(ERR.allotmentNotFound, 'Allotment not found');
export const vehicleNotFound = (): NotFoundError =>
  new NotFoundError(ERR.vehicleNotFound, 'Vehicle not found');
export const stickerNotFound = (): NotFoundError =>
  new NotFoundError(ERR.stickerNotFound, 'Sticker not found');
export const violationNotFound = (): NotFoundError =>
  new NotFoundError(ERR.violationNotFound, 'Violation not found');
export const waitlistEntryNotFound = (): NotFoundError =>
  new NotFoundError(ERR.waitlistEntryNotFound, 'Waitlist entry not found');
export const drawNotFound = (): NotFoundError => new NotFoundError(ERR.drawNotFound, 'Draw not found');
export const unitNotFound = (): NotFoundError => new NotFoundError(ERR.unitNotFound, 'Unit not found');
export const locationNotFound = (): NotFoundError =>
  new NotFoundError(ERR.locationNotFound, 'Location not found');
export const reasonRequired = (field = 'reason'): UnprocessableError =>
  new UnprocessableError(ERR.reasonRequired, 'Give a reason (5 to 300 characters)', [
    { field, message: 'Reason required' },
  ]);
/** Optimistic version check (BR-19-64). */
export function checkVersion(row: { version: number }, version: number): void {
  if (row.version !== version) throw stale();
}

// ------------------------------------------------------------------ transactions and locks
/**
 * Every write that can create an overlap (allotment create, accept, transfer, swap, extension, guest check-in and pre-booking, activation job)
 * runs in `parkingTx` (READ COMMITTED, so reads after the slot lock see the latest committed rows) and locks in this order: unit
 * (`lockUnit`, when a flat is involved), then slot rows by ascending id (`lockSlot` / `lockSlots`), then the allotment / entry rows.
 */
export const parkingTx = <T>(fn: (t: Transaction) => Promise<T>): Promise<T> =>
  sequelize.transaction({ isolationLevel: Transaction.ISOLATION_LEVELS.READ_COMMITTED }, fn);

/** `units.lockActive` (404 `UNIT_NOT_FOUND` for unknown, archived or other society). */
export async function lockUnit(societyId: number, unitId: number, t: Transaction): Promise<UnitDto> {
  try {
    return await units.lockActive(societyId, unitId, t);
  } catch (err) {
    if (err instanceof AppError && err.status === 404) throw unitNotFound();
    throw err;
  }
}
/** BR-19-10, BR-19-26, BR-19-52: a flat of type FLAT, SHOP or OFFICE (a PARKING_ONLY unit → `422 UNIT_NOT_ELIGIBLE`). */
export function assertEligibleUnit(u: { unitType: string }, field = 'unitId'): void {
  if (!['FLAT', 'SHOP', 'OFFICE'].includes(u.unitType))
    throw new UnprocessableError(ERR.unitNotEligible, 'This unit cannot hold parking or vehicles', [
      { field, message: 'Choose a flat, shop or office' },
    ]);
}
/**
 * The slot row `FOR UPDATE` (BR-19-12 first statement after the unit lock). ARCHIVED → 404 `SLOT_NOT_FOUND` unless `allowArchived` (restore).
 * Optional `version` → `409 STALE_VERSION`.
 */
export async function lockSlot(
  societyId: number,
  slotId: number,
  t: Transaction,
  o: { version?: number; allowArchived?: boolean } = {},
): Promise<ParkingSlot> {
  const s = await ParkingSlot.findOne({
    where: { id: slotId, societyId },
    transaction: t,
    lock: t.LOCK.UPDATE,
  });
  if (!s || (s.status === 'ARCHIVED' && !o.allowArchived)) throw slotNotFound();
  if (o.version !== undefined) checkVersion(s, o.version);
  return s;
}
/** Several slot rows in ascending id order (BR-19-17 swap, BR-19-58 draw confirm). Missing or archived → 404 `SLOT_NOT_FOUND`. */
export async function lockSlots(
  societyId: number,
  slotIds: number[],
  t: Transaction,
): Promise<Map<number, ParkingSlot>> {
  const ids = [...new Set(slotIds)].sort((a, b) => a - b);
  const out = new Map<number, ParkingSlot>();
  for (const id of ids) out.set(id, await lockSlot(societyId, id, t));
  return out;
}
type Lockable = { findOne(o: object): Promise<unknown> };
async function lockRow<T extends { version: number }>(
  model: Lockable,
  where: WhereOptions,
  notFound: () => AppError,
  t: Transaction,
  version?: number,
): Promise<T> {
  const row = (await model.findOne({ where, transaction: t, lock: t.LOCK.UPDATE })) as T | null;
  if (!row) throw notFound();
  if (version !== undefined) checkVersion(row, version);
  return row;
}
export const lockAllotment = (
  societyId: number,
  id: number,
  t: Transaction,
  version?: number,
): Promise<SlotAllotment> => lockRow(SlotAllotment, { id, societyId }, allotmentNotFound, t, version);
export const lockVehicle = (
  societyId: number,
  id: number,
  t: Transaction,
  version?: number,
): Promise<Vehicle> => lockRow(Vehicle, { id, societyId }, vehicleNotFound, t, version);
export const lockSticker = (
  societyId: number,
  id: number,
  t: Transaction,
  version?: number,
): Promise<VehicleSticker> => lockRow(VehicleSticker, { id, societyId }, stickerNotFound, t, version);
export const lockViolation = (
  societyId: number,
  id: number,
  t: Transaction,
  version?: number,
): Promise<ParkingViolation> => lockRow(ParkingViolation, { id, societyId }, violationNotFound, t, version);
export const lockWaitlistEntry = (
  societyId: number,
  id: number,
  t: Transaction,
  version?: number,
): Promise<ParkingWaitlist> => lockRow(ParkingWaitlist, { id, societyId }, waitlistEntryNotFound, t, version);

/** `nextNumber` of a module 19 series inside `t` (`PKS/…`, `PVL/…`, `PLO/…`). */
export const nextParkingNo = (
  societyId: number,
  series: (typeof NUMBER_SERIES)[keyof typeof NUMBER_SERIES],
  t: Transaction,
): Promise<string> => nextNumber(societyId, series, { transaction: t });

// ------------------------------------------------------------------ settings (7.7, module 08)
const SETTING_KEYS = Object.entries(SETTING);
/** Every `parking.*` setting, typed (module 08 caches them). */
export async function parkingSettings(societyId: number): Promise<ParkingSettings> {
  const raw = await settings.getMany(societyId, SETTING_KEYS.map(([, v]) => v) as never);
  return Object.fromEntries(
    SETTING_KEYS.map(([k, v]) => [k, (raw as Record<string, unknown>)[v]]),
  ) as unknown as ParkingSettings;
}
/** Module 08 `billing.billingDay` and `billing.dueDays` (BR-19-20). */
export async function billingSettings(societyId: number): Promise<{ billingDay: number; dueDays: number }> {
  const raw = (await settings.getMany(societyId, [
    BILLING_SETTING.billingDay,
    BILLING_SETTING.dueDays,
  ] as never)) as Record<string, unknown>;
  return {
    billingDay: Number(raw[BILLING_SETTING.billingDay] ?? 1),
    dueDays: Number(raw[BILLING_SETTING.dueDays] ?? 15),
  };
}

// ------------------------------------------------------------------ allotment loaders (BR-19-12, BR-19-18, BR-19-52)
/** The slot's SCHEDULED/ACTIVE non-guest allotments with unit labels (call after `lockSlot`). */
export async function openSpans(
  societyId: number,
  slotId: number,
  t?: Transaction,
): Promise<AllotmentSpan[]> {
  const rows = await SlotAllotment.findAll({
    where: {
      societyId,
      slotId,
      status: { [Op.in]: [...OPEN_ALLOTMENT_STATUSES] },
      tenure: { [Op.ne]: 'GUEST' },
    },
    order: [
      ['fromDate', 'ASC'],
      ['id', 'ASC'],
    ],
    transaction: t,
  });
  const labels = await unitLabels(
    societyId,
    rows.map(r => r.unitId),
    t,
  );
  return rows.map(r => ({
    id: r.id,
    unitId: r.unitId,
    unitLabel: r.unitId ? (labels.get(r.unitId) ?? null) : null,
    tenure: r.tenure,
    parentAllotmentId: r.parentAllotmentId,
    status: r.status,
    fromDate: r.fromDate,
    toDate: r.toDate,
  }));
}
/** BR-19-12: throws `409 SLOT_ALREADY_ALLOTTED` (first clash) for the candidate range; the slot must be locked by the caller. */
export async function assertSlotFree(
  societyId: number,
  slotId: number,
  candidate: Parameters<typeof findConflict>[0],
  t: Transaction,
  ignoreIds: number[] = [],
): Promise<void> {
  const clash = findConflict(candidate, await openSpans(societyId, slotId, t), ignoreIds);
  if (clash) throw slotAlreadyAllotted(clash);
}
/** BR-19-18: the slot is offered to an OFFERED waitlist entry (other than `exceptEntryId`). */
export async function slotOnOffer(
  societyId: number,
  slotId: number,
  t?: Transaction,
  exceptEntryId?: number,
): Promise<ParkingWaitlist | null> {
  return ParkingWaitlist.findOne({
    where: {
      societyId,
      offeredSlotId: slotId,
      status: 'OFFERED',
      ...(exceptEntryId ? { id: { [Op.ne]: exceptEntryId } } : {}),
    },
    transaction: t,
  });
}
/** BR-19-52: whether the flat holds an ACTIVE holder allotment of the class on `date`. */
export async function holdsSlotOfClass(
  societyId: number,
  unitId: number,
  vehicleClass: VehicleClass,
  date: string,
  t?: Transaction,
): Promise<boolean> {
  const [row] = await sequelize.query<{ n: number }>(
    `SELECT COUNT(*) AS n FROM slot_allotments a JOIN parking_slots s ON s.id = a.slotId
      WHERE a.societyId = :societyId AND a.unitId = :unitId AND a.status = 'ACTIVE' AND a.tenure IN (:holder)
        AND a.parentAllotmentId IS NULL AND s.vehicleClass = :vehicleClass
        AND a.fromDate <= :date AND (a.toDate IS NULL OR a.toDate >= :date)`,
    {
      replacements: { societyId, unitId, vehicleClass, date, holder: [...HOLDER_TENURES] },
      type: QueryTypes.SELECT,
      transaction: t,
    },
  );
  return Number(row?.n ?? 0) > 0;
}
/** BR-19-52 "recomputed when an allotment starts or ends": rewrites `priorityGroup` of the flat's WAITING entries. Returns rows changed. */
export async function recomputePriorityGroups(
  societyId: number,
  unitId: number,
  date: string,
  t: Transaction,
): Promise<number> {
  const entries = await ParkingWaitlist.findAll({
    where: { societyId, unitId, status: 'WAITING' },
    transaction: t,
  });
  let changed = 0;
  for (const e of entries) {
    const group = priorityGroupFor(await holdsSlotOfClass(societyId, unitId, e.vehicleClass, date, t));
    if (group !== e.priorityGroup) {
      await e.update({ priorityGroup: group, version: e.version + 1 }, { transaction: t });
      changed++;
    }
  }
  return changed;
}
/** BR-19-24: vehicles of the flat in PENDING_VERIFICATION, ACTIVE or BLOCKED of the class (call after `lockUnit`). */
export const registeredVehicleCount = (
  societyId: number,
  unitId: number,
  vehicleClass: VehicleClass,
  t?: Transaction,
): Promise<number> =>
  Vehicle.count({
    where: { societyId, unitId, vehicleClass, status: { [Op.in]: [...REGISTERED_STATUSES] } },
    transaction: t,
  });

/**
 * BR-19-62 unit guard (runs on every plan): `UNIT_HAS_PARKING` when the unit has a SCHEDULED or ACTIVE non-guest allotment (holder or user), an
 * OFFERED waitlist entry, or is linked to a non-archived slot (PARKING_ONLY); otherwise null.
 */
export async function unitHasParking(
  societyId: number,
  unitId: number,
  t?: Transaction,
): Promise<string | null> {
  const allotments = await SlotAllotment.count({
    where: {
      societyId,
      unitId,
      status: { [Op.in]: [...OPEN_ALLOTMENT_STATUSES] },
      tenure: { [Op.ne]: 'GUEST' },
    },
    transaction: t,
  });
  if (allotments) return ERR.unitHasParking;
  const offers = await ParkingWaitlist.count({
    where: { societyId, unitId, status: 'OFFERED' },
    transaction: t,
  });
  if (offers) return ERR.unitHasParking;
  const linked = await ParkingSlot.count({
    where: { societyId, unitId, status: { [Op.ne]: 'ARCHIVED' } },
    transaction: t,
  });
  return linked ? ERR.unitHasParking : null;
}

// ------------------------------------------------------------------ labels and names
async function idMap<T>(
  ids: (number | null | undefined)[],
  load: (want: number[]) => Promise<[number, T][]>,
): Promise<Map<number, T>> {
  const want = [...new Set(ids.filter((x): x is number => !!x))];
  if (!want.length) return new Map();
  return new Map(await load(want));
}
export const unitLabels = (societyId: number, ids: (number | null | undefined)[], t?: Transaction) =>
  idMap<string>(ids, async want =>
    (
      await Unit.findAll({
        where: { societyId, id: { [Op.in]: want } },
        attributes: ['id', 'label'],
        transaction: t,
      })
    ).map(r => [r.id!, r.label]),
  );
export const userNames = (ids: (number | null | undefined)[], t?: Transaction) =>
  idMap<string>(ids, async want =>
    (
      await User.findAll({ where: { id: { [Op.in]: want } }, attributes: ['id', 'name'], transaction: t })
    ).map(r => [r.id!, r.name ?? 'User']),
  );
export const slotCodes = (societyId: number, ids: (number | null | undefined)[], t?: Transaction) =>
  idMap<string>(ids, async want =>
    (
      await ParkingSlot.findAll({
        where: { societyId, id: { [Op.in]: want } },
        attributes: ['id', 'slotCode'],
        transaction: t,
      })
    ).map(r => [r.id!, r.slotCode]),
  );
/** Module 08 path labels (`Tower A / Basement 1`) of location nodes. */
export async function locationLabels(
  societyId: number,
  ids: (number | null | undefined)[],
): Promise<Map<number, string>> {
  const want = [...new Set(ids.filter((x): x is number => !!x))];
  const out = new Map<number, string>();
  for (const id of want) {
    const n = await locations.get(societyId, id);
    if (n) out.set(id, n.pathLabel);
  }
  return out;
}
/** BR-19-4: an ACTIVE FLOOR or AREA node of the society (`404 LOCATION_NOT_FOUND`, `422 LOCATION_INVALID`). */
export async function assertSlotLocation(
  societyId: number,
  nodeId: number,
  t?: Transaction,
): Promise<LocationNode> {
  const n = await LocationNode.findOne({ where: { id: nodeId, societyId }, transaction: t });
  if (!n) throw locationNotFound();
  if (n.status !== 'ACTIVE' || !['FLOOR', 'AREA'].includes(n.nodeType))
    throw new UnprocessableError(ERR.locationInvalid, 'Choose an active floor or area', [
      { field: 'locationNodeId', message: 'Choose an active floor or area' },
    ]);
  return n;
}

// ------------------------------------------------------------------ recipients (section 10)
/** "Flat residents": residents of the flat with a login (`residents.listForUnit`, `canLogin`), as user ids. */
export async function flatResidentUserIds(
  societyId: number,
  unitId: number,
  o: { relations?: ('OWNER' | 'CO_OWNER' | 'TENANT' | 'FAMILY')[] } = {},
): Promise<number[]> {
  const links = await residents.listForUnit(
    societyId,
    unitId,
    o.relations ? { relation: o.relations as never } : {},
  );
  return [...new Set(links.filter(l => l.canLogin && l.userId).map(l => l.userId!))];
}
/** Active members with a permission (`usersWithPermission`). */
export const membersWith = (societyId: number, permission: string): Promise<number[]> =>
  usersWithPermission(societyId, permission);
/** On-duty guards (module 17), through the port. */
export const onDutyGuards = (societyId: number): Promise<number[]> =>
  parkingPorts().gate.onDutyUserIds(societyId);

// ------------------------------------------------------------------ audit (9.2)
/** Columns never written to audit rows (none secret in this module; files are ids only and phones never stored here). */
export function snapshot(row: { get(o: { plain: true }): object } | null): Record<string, unknown> | null {
  return row ? { ...(row.get({ plain: true }) as Record<string, unknown>) } : null;
}
/** Writes one 9.2 audit row in `t` (system actor for jobs and hooks). */
export async function auditParking(
  ctx: Ctx,
  t: Transaction,
  input: {
    action: string;
    entityType: string;
    entityId: number | string;
    entityLabel?: string | null;
    before?: unknown;
    after?: unknown;
    reason?: string | null;
  },
): Promise<void> {
  await audit(ctx, { ...input, entityId: input.entityId as never, societyId: societyIdOf(ctx) }, t);
}

// ------------------------------------------------------------------ after-commit side effects (BR-19-64: never inside the transaction)
export function emitAfterCommit(
  t: Transaction,
  room: string,
  event: string,
  payload: Record<string, unknown>,
): void {
  t.afterCommit(() => emitToRoom(room, event, payload));
}
/** Transactions that already queued `parking.vehicles.changed` (one event per commit, e.g. a transfer ends and creates). */
const vehiclesChangedQueued = new WeakSet<Transaction>();
/**
 * 9.3 `parking.vehicles.changed { changedAt }` to the gate room (no plate in the payload). Also sent after allotment writes, because the cache
 * items carry the flat's slot codes (BR-19-61).
 */
export const vehiclesChangedAfterCommit = (t: Transaction, societyId: number): void => {
  if (vehiclesChangedQueued.has(t)) return;
  vehiclesChangedQueued.add(t);
  emitAfterCommit(t, roomGate(societyId), RT.vehiclesChanged, { changedAt: now().toISOString() });
};
/** 9.3 `parking.slots.changed { slotIds }` to the admin room. */
export const slotsChangedAfterCommit = (t: Transaction, societyId: number, slotIds: number[]): void =>
  emitAfterCommit(t, roomAdmin(societyId), RT.slotsChanged, { slotIds });
/** 9.3 `parking.changed { unitId }` to the flat (the resident app refetches `/me/parking`). */
export const unitChangedAfterCommit = (t: Transaction, unitId: number | null): void => {
  if (unitId) emitAfterCommit(t, roomUnit(unitId), RT.changed, { unitId });
};
/** `notify()` of module 16 after commit; a failure is logged and never fails the write. */
export function notifyAfterCommit(
  t: Transaction,
  templateKey: string,
  recipients: Recipient[],
  data: Record<string, unknown>,
  opts: NotifyOptions = {},
): void {
  if (!recipients.length) return;
  t.afterCommit(async () => {
    try {
      await notify(templateKey, recipients, data, opts);
    } catch (err) {
      logger.error({ err, templateKey }, 'parking notify failed');
    }
  });
}
/** 9.4: module 24 `reportsCache.touch(societyId, 'parking')` after every committed write (T19-42); never throws. */
export function touchReports(t: Transaction, societyId: number): void {
  t.afterCommit(async () => {
    try {
      await parkingPorts().reportsCache.touch(societyId, 'parking');
    } catch (err) {
      logger.warn({ err, societyId }, 'parking reportsCache.touch failed');
    }
  });
}
