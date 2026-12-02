import { Op, QueryTypes, UniqueConstraintError, type Transaction, type WhereOptions } from 'sequelize';
import { ParkingSlot, ParkingViolation, ParkingWaitlist, SlotAllotment, Unit, sequelize } from '../../models';
import { now } from '../../lib/clock';
import type { Ctx } from '../../types/context';
import { ConflictError, UnprocessableError, ValidationError } from '../../utils/errors';
import { pageMeta, type PageMeta } from '../../utils/pagination';
import { entitlements } from '../subscriptions/subscriptions.public';
import {
  AUDIT,
  ENT,
  ENTITY,
  ERR,
  OPEN_ALLOTMENT_STATUSES,
  OPEN_VIOLATION_STATUSES,
  type SlotStatus,
} from './parking.constants';
import { slotItemDtos } from './parking.dto';
import { parkingPorts } from './parking.ports';
import {
  bulkCodes,
  defaultIsCovered,
  duplicateCodes,
  evFieldProblems,
  mapPairOk,
  slotCodeExists,
} from './parking.rules';
import {
  assertSlotLocation,
  auditParking,
  checkVersion,
  lockSlot,
  parkingTx,
  slotNotFound,
  slotsChangedAfterCommit,
  snapshot,
  societyIdOf,
  todayOf,
  touchReports,
  unitLabels,
  unitNotFound,
  userIdOf,
} from './parking.shared';
import { slotMachine, slotStatusPatch } from './parking.state';
import type { SlotDetailDto, SlotItemDto } from './parking.types';
import type { SlotBulkBody, SlotCreateBody, SlotListQuery, SlotPatchBody } from './parking.slots.validation';

/**
 * Part 19.1 slot register (spec 8.2 to 8.5, BR-19-1 … BR-19-9). Every query is scoped by the caller's society; writes run in `parkingTx`, lock the
 * linked PARKING_ONLY unit before the slot row, audit in the same transaction and emit `parking.slots.changed` / `touchReports` after commit.
 */

// ------------------------------------------------------------------ helpers
/** Which Premium field groups the society may see (read mode: 90-day grace after a downgrade). */
export async function premiumOf(societyId: number): Promise<{ ev: boolean; map: boolean }> {
  return {
    ev: await entitlements.isFeatureOn(societyId, ENT.evCharging as never, 'read'),
    map: await entitlements.isFeatureOn(societyId, ENT.parkingMap as never, 'read'),
  };
}
const itemOf = async (ctx: Ctx, s: ParkingSlot, t?: Transaction): Promise<SlotItemDto> => {
  const sid = societyIdOf(ctx);
  const p = await premiumOf(sid);
  return (await slotItemDtos(sid, [s], { today: todayOf(ctx), ...p, t }))[0]!;
};
const parkingUnitInvalid = (message: string) =>
  new UnprocessableError(ERR.parkingUnitInvalid, message, [{ field: 'unitId', message }]);
const hasAllotments = (message: string) => new ConflictError(ERR.slotHasAllotments, message);
const evMeterInvalid = () =>
  new UnprocessableError(ERR.evMeterInvalid, 'This meter cannot be linked to the slot', [
    { field: 'evMeterId', message: 'Choose an electricity meter of this society not linked to another slot' },
  ]);

type EvMapInput = {
  isEvCharging?: boolean;
  evChargerType?: string | null;
  evRatedKw?: string | null;
  evMeterId?: number | null;
  mapX?: number | null;
  mapY?: number | null;
};
/** 2.2: EV fields (a true flag or any value) need `parking.ev_charging`; map positions need `parking.parking_map` (`402 FEATURE_NOT_IN_PLAN`). */
async function assertPremiumFields(ctx: Ctx, b: EvMapInput): Promise<void> {
  const ev =
    b.isEvCharging === true ||
    (b.evChargerType ?? null) !== null ||
    (b.evRatedKw ?? null) !== null ||
    (b.evMeterId ?? null) !== null;
  if (ev) await entitlements.assertFeature(ctx, ENT.evCharging as never);
  if ((b.mapX ?? null) !== null || (b.mapY ?? null) !== null)
    await entitlements.assertFeature(ctx, ENT.parkingMap as never);
}
/** BR-19-6 / `ck_ps_ev`, `ck_ps_map` on the merged values (400 VALIDATION_FAILED). */
function assertEvMap(m: {
  isEvCharging: boolean;
  evChargerType: string | null;
  evRatedKw: string | null;
  evMeterId: number | null;
  mapX: number | null;
  mapY: number | null;
}): void {
  const errors = evFieldProblems(m);
  if (!mapPairOk(m.mapX, m.mapY))
    errors.push({ field: 'mapY', message: 'Send both map positions or neither' });
  if (errors.length) throw new ValidationError(errors);
}
/** BR-19-6: the meter through module 21 (stub: always `422 EV_METER_INVALID`) and not on another non-archived slot. */
async function assertMeter(societyId: number, meterId: number, exceptSlotId: number | null, t: Transaction) {
  const m = await parkingPorts().meters.get(societyId, meterId);
  if (!m) throw evMeterInvalid();
  const other = await ParkingSlot.count({
    where: {
      societyId,
      evMeterId: meterId,
      status: { [Op.ne]: 'ARCHIVED' },
      ...(exceptSlotId ? { id: { [Op.ne]: exceptSlotId } } : {}),
    },
    transaction: t,
  });
  if (other) throw evMeterInvalid();
}
/**
 * BR-19-5: an ACTIVE PARKING_ONLY unit of the society (unknown → 404 `UNIT_NOT_FOUND`; archived or another type → 422 `PARKING_UNIT_INVALID`),
 * locked, linked to no other non-archived slot (409 `UNIT_ALREADY_LINKED_TO_SLOT`); only RESIDENT slots may be linked.
 */
async function assertParkingUnit(
  societyId: number,
  unitId: number,
  slotUsage: string,
  exceptSlotId: number | null,
  t: Transaction,
): Promise<void> {
  const u = await Unit.findOne({ where: { id: unitId, societyId }, transaction: t, lock: t.LOCK.UPDATE });
  if (!u) throw unitNotFound();
  if (u.status !== 'ACTIVE' || u.unitType !== 'PARKING_ONLY')
    throw parkingUnitInvalid('Choose an active parking-only unit');
  if (slotUsage !== 'RESIDENT') throw parkingUnitInvalid('Only resident slots can be linked to a unit');
  const linked = await ParkingSlot.count({
    where: {
      societyId,
      unitId,
      status: { [Op.ne]: 'ARCHIVED' },
      ...(exceptSlotId ? { id: { [Op.ne]: exceptSlotId } } : {}),
    },
    transaction: t,
  });
  if (linked)
    throw new ConflictError(ERR.unitAlreadyLinkedToSlot, 'This unit is already linked to another slot');
}
/** BR-19-1: codes already used by a non-archived slot (all of them, for `errors[]`). */
async function existingCodes(
  societyId: number,
  codes: string[],
  t: Transaction,
  exceptSlotId?: number,
): Promise<string[]> {
  if (!codes.length) return [];
  const rows = await ParkingSlot.findAll({
    where: {
      societyId,
      slotCode: { [Op.in]: codes },
      status: { [Op.ne]: 'ARCHIVED' },
      ...(exceptSlotId ? { id: { [Op.ne]: exceptSlotId } } : {}),
    },
    attributes: ['slotCode'],
    transaction: t,
  });
  const set = new Set(rows.map(r => r.slotCode));
  return codes.filter(c => set.has(c));
}
/** The unique keys are the backstop of the checks above (two writers at the same instant). */
function mapUnique(err: unknown, codes: string[]): never {
  if (err instanceof UniqueConstraintError) {
    const fields = JSON.stringify(err.fields ?? {}) + String(err.message);
    if (fields.includes('uq_ps_unit') || fields.includes('activeUnitKey'))
      throw new ConflictError(ERR.unitAlreadyLinkedToSlot, 'This unit is already linked to another slot');
    if (fields.includes('uq_ps_meter') || fields.includes('activeMeterKey')) throw evMeterInvalid();
    throw slotCodeExists(codes);
  }
  throw err;
}
const openAllotmentCount = (societyId: number, slotId: number, t: Transaction) =>
  SlotAllotment.count({
    where: { societyId, slotId, status: { [Op.in]: [...OPEN_ALLOTMENT_STATUSES] } },
    transaction: t,
  });

// ------------------------------------------------------------------ 8.2 list and detail
export async function listSlots(
  ctx: Ctx,
  q: SlotListQuery,
): Promise<{ items: SlotItemDto[]; pagination: PageMeta }> {
  const sid = societyIdOf(ctx);
  const today = todayOf(ctx);
  const and: string[] = ['s.societyId = :sid'];
  const rep: Record<string, unknown> = { sid, today };
  rep.status = q.status ?? ['ACTIVE', 'OUT_OF_SERVICE'];
  and.push('s.status IN (:status)');
  for (const k of ['vehicleClass', 'slotUsage', 'structureType', 'locationNodeId'] as const)
    if (q[k] !== undefined) {
      and.push(`s.${k} = :${k}`);
      rep[k] = q[k];
    }
  if (q.isEvCharging !== undefined) {
    and.push('s.isEvCharging = :ev');
    rep.ev = q.isEvCharging ? 1 : 0;
  }
  if (q.q) {
    and.push('s.slotCode LIKE :q');
    rep.q = `${q.q.replace(/[%_\\]/g, m => `\\${m}`)}%`;
  }
  const holderToday = `EXISTS (SELECT 1 FROM slot_allotments a WHERE a.societyId = s.societyId AND a.slotId = s.id AND a.status = 'ACTIVE'
      AND a.tenure IN ('OWNED','SOCIETY_ALLOTTED') AND a.parentAllotmentId IS NULL AND a.fromDate <= :today
      AND (a.toDate IS NULL OR a.toDate >= :today))`;
  // `offerable=true` = a slot the Offer and Run lottery pickers may use: no holder row ACTIVE or SCHEDULED from today on (BR-19-12,
  // BR-19-54) and not held by an OFFERED waitlist entry (BR-19-18). README deviation (not in 8.2).
  const heldOrScheduled = `EXISTS (SELECT 1 FROM slot_allotments a WHERE a.societyId = s.societyId AND a.slotId = s.id
      AND a.status IN ('SCHEDULED','ACTIVE') AND a.tenure IN ('OWNED','SOCIETY_ALLOTTED') AND a.parentAllotmentId IS NULL
      AND (a.toDate IS NULL OR a.toDate >= :today))`;
  const onOffer = `EXISTS (SELECT 1 FROM parking_waitlist w WHERE w.societyId = s.societyId AND w.offeredSlotId = s.id
      AND w.status = 'OFFERED')`;
  // spec 8.2: `true` = an ACTIVE holder allotment today, `false` = free today (the summary's `free` meaning)
  if (q.allotted !== undefined) and.push(q.allotted ? holderToday : `NOT ${holderToday}`);
  if (q.offerable !== undefined)
    and.push(
      q.offerable ? `NOT ${heldOrScheduled} AND NOT ${onOffer}` : `(${heldOrScheduled} OR ${onOffer})`,
    );
  if (q.unitId !== undefined) {
    and.push(`EXISTS (SELECT 1 FROM slot_allotments u WHERE u.societyId = s.societyId AND u.slotId = s.id AND u.unitId = :unitId
      AND u.status = 'ACTIVE' AND u.tenure <> 'GUEST' AND u.fromDate <= :today AND (u.toDate IS NULL OR u.toDate >= :today))`);
    rep.unitId = q.unitId;
  }
  const where = and.join(' AND ');
  const dir = (q.sortOrder ?? (q.sortBy === 'slotCode' ? 'asc' : 'desc')) === 'asc' ? 'ASC' : 'DESC';
  const order = { slotCode: 's.slotCode', createdAt: 's.createdAt', structureType: 's.structureType' }[
    q.sortBy
  ];
  const [{ n }] = (await sequelize.query<{ n: number }>(
    `SELECT COUNT(*) AS n FROM parking_slots s WHERE ${where}`,
    { replacements: rep, type: QueryTypes.SELECT },
  )) as [{ n: number }];
  const ids = await sequelize.query<{ id: number }>(
    `SELECT s.id FROM parking_slots s WHERE ${where} ORDER BY ${order} ${dir}, s.id ${dir} LIMIT :limit OFFSET :offset`,
    {
      replacements: { ...rep, limit: q.limit, offset: (q.page - 1) * q.limit },
      type: QueryTypes.SELECT,
    },
  );
  const rows = await ParkingSlot.findAll({ where: { societyId: sid, id: { [Op.in]: ids.map(r => r.id) } } });
  const byId = new Map(rows.map(r => [r.id, r]));
  const ordered = ids.map(r => byId.get(Number(r.id))!).filter(Boolean);
  const items = await slotItemDtos(sid, ordered, { today, ...(await premiumOf(sid)) });
  return { items, pagination: pageMeta(q.page, q.limit, Number(n)) };
}

export async function getSlot(ctx: Ctx, id: number): Promise<SlotDetailDto> {
  const sid = societyIdOf(ctx);
  const s = await ParkingSlot.findOne({ where: { id, societyId: sid } });
  if (!s) throw slotNotFound();
  const item = await itemOf(ctx, s);
  const history = await SlotAllotment.findAll({
    where: { societyId: sid, slotId: id },
    order: [['id', 'DESC']],
    limit: 50,
  });
  const offer = await ParkingWaitlist.findOne({
    where: { societyId: sid, offeredSlotId: id, status: 'OFFERED' },
    order: [['id', 'ASC']],
  });
  const labels = await unitLabels(sid, [...history.map(a => a.unitId), offer?.unitId]);
  const openViolations = await ParkingViolation.count({
    where: { societyId: sid, slotId: id, status: { [Op.in]: [...OPEN_VIOLATION_STATUSES] } },
  });
  return {
    ...item,
    notes: s.notes,
    allotments: history.map(a => ({
      id: a.id,
      tenure: a.tenure,
      unitLabel: a.unitId ? (labels.get(a.unitId) ?? null) : null,
      fromDate: a.fromDate,
      toDate: a.toDate,
      status: a.status,
      endReason: a.endReason,
    })),
    openViolations,
    offer: offer
      ? {
          waitlistId: offer.id,
          unitLabel: labels.get(offer.unitId) ?? '',
          offerExpiresAt: offer.offerExpiresAt ? offer.offerExpiresAt.toISOString() : '',
        }
      : null,
  };
}

// ------------------------------------------------------------------ 8.3 create and edit
interface SlotValues {
  slotCode: string;
  structureType: ParkingSlot['structureType'];
  vehicleClass: ParkingSlot['vehicleClass'];
  slotUsage: ParkingSlot['slotUsage'];
  isCovered: boolean;
  sizeCategory: ParkingSlot['sizeCategory'];
  levelLabel: string | null;
  locationNodeId: number | null;
  unitId: number | null;
  isEvCharging: boolean;
  evChargerType: ParkingSlot['evChargerType'];
  evRatedKw: string | null;
  evMeterId: number | null;
  mapX: number | null;
  mapY: number | null;
  notes: string | null;
}
const valuesOf = (b: SlotCreateBody): SlotValues => ({
  slotCode: b.slotCode,
  structureType: b.structureType,
  vehicleClass: b.vehicleClass,
  slotUsage: b.slotUsage ?? 'RESIDENT',
  isCovered: b.isCovered ?? defaultIsCovered(b.structureType),
  sizeCategory: b.sizeCategory ?? 'STANDARD',
  levelLabel: b.levelLabel ?? null,
  locationNodeId: b.locationNodeId ?? null,
  unitId: b.unitId ?? null,
  isEvCharging: b.isEvCharging ?? false,
  evChargerType: b.evChargerType ?? null,
  evRatedKw: b.evRatedKw ?? null,
  evMeterId: b.evMeterId ?? null,
  mapX: b.mapX ?? null,
  mapY: b.mapY ?? null,
  notes: b.notes ? b.notes : null,
});

export async function createSlot(ctx: Ctx, b: SlotCreateBody): Promise<SlotItemDto> {
  const sid = societyIdOf(ctx);
  await assertPremiumFields(ctx, b);
  const v = valuesOf(b);
  assertEvMap(v);
  const s = await parkingTx(async t => {
    if (v.unitId) await assertParkingUnit(sid, v.unitId, v.slotUsage, null, t);
    if (v.locationNodeId) await assertSlotLocation(sid, v.locationNodeId, t);
    if (v.evMeterId) await assertMeter(sid, v.evMeterId, null, t);
    const clash = await existingCodes(sid, [v.slotCode], t);
    if (clash.length) throw slotCodeExists(clash);
    const row = await ParkingSlot.create(
      { societyId: sid, ...v, createdBy: userIdOf(ctx), updatedBy: userIdOf(ctx) },
      { transaction: t },
    ).catch(err => mapUnique(err, [v.slotCode]));
    await auditParking(ctx, t, {
      action: AUDIT.slotCreated,
      entityType: ENTITY.slot,
      entityId: row.id,
      entityLabel: row.slotCode,
      after: snapshot(row),
    });
    slotsChangedAfterCommit(t, sid, [row.id]);
    touchReports(t, sid);
    return row;
  });
  return itemOf(ctx, s);
}

export async function patchSlot(ctx: Ctx, id: number, b: SlotPatchBody): Promise<SlotItemDto> {
  const sid = societyIdOf(ctx);
  await assertPremiumFields(ctx, b);
  const s = await parkingTx(async t => {
    // lock order: the PARKING_ONLY unit (new link) before the slot row
    const peek = await ParkingSlot.findOne({ where: { id, societyId: sid }, transaction: t });
    if (!peek || peek.status === 'ARCHIVED') throw slotNotFound();
    const nextUsage = b.slotUsage ?? peek.slotUsage;
    const nextUnit = b.unitId === undefined ? peek.unitId : b.unitId;
    if (nextUnit && (nextUnit !== peek.unitId || nextUsage !== peek.slotUsage))
      await assertParkingUnit(sid, nextUnit, nextUsage, id, t);
    const row = await lockSlot(sid, id, t, { version: b.version });
    const before = snapshot(row);
    const classChange = b.vehicleClass !== undefined && b.vehicleClass !== row.vehicleClass;
    const usageChange = nextUsage !== row.slotUsage;
    const unitChange = nextUnit !== row.unitId;
    if ((classChange || usageChange || unitChange) && (await openAllotmentCount(sid, id, t)))
      throw hasAllotments('Class, usage and unit cannot change while the slot is allotted');
    const evOn = b.isEvCharging ?? Boolean(row.isEvCharging);
    const merged = {
      isEvCharging: evOn,
      evChargerType: evOn ? (b.evChargerType === undefined ? row.evChargerType : b.evChargerType) : null,
      evRatedKw: evOn ? (b.evRatedKw === undefined ? row.evRatedKw : b.evRatedKw) : null,
      evMeterId: evOn ? (b.evMeterId === undefined ? row.evMeterId : b.evMeterId) : null,
      mapX: b.mapX === undefined ? row.mapX : b.mapX,
      mapY: b.mapY === undefined ? row.mapY : b.mapY,
    };
    if (!evOn && (b.evChargerType || b.evRatedKw || b.evMeterId))
      throw new ValidationError([{ field: 'isEvCharging', message: 'EV details need an EV charging slot' }]);
    assertEvMap(merged);
    if (merged.evMeterId && merged.evMeterId !== row.evMeterId)
      await assertMeter(sid, merged.evMeterId, id, t);
    if (nextUnit && nextUsage !== 'RESIDENT')
      throw parkingUnitInvalid('Only resident slots can be linked to a unit');
    if (b.locationNodeId) await assertSlotLocation(sid, b.locationNodeId, t);
    if (b.slotCode && b.slotCode !== row.slotCode) {
      const clash = await existingCodes(sid, [b.slotCode], t, id);
      if (clash.length) throw slotCodeExists(clash);
    }
    const status: SlotStatus = b.status ? slotStatusPatch(row.status, b.status) : row.status;
    const patch: Partial<SlotValues> & { status: SlotStatus } = { ...merged, status };
    for (const k of [
      'slotCode',
      'structureType',
      'vehicleClass',
      'isCovered',
      'sizeCategory',
      'levelLabel',
      'locationNodeId',
      'notes',
    ] as const)
      if (b[k] !== undefined) (patch as Record<string, unknown>)[k] = b[k] === '' ? null : b[k];
    if (b.slotUsage !== undefined) patch.slotUsage = b.slotUsage;
    if (b.unitId !== undefined) patch.unitId = b.unitId;
    await row
      .update({ ...patch, version: row.version + 1, updatedBy: userIdOf(ctx) }, { transaction: t })
      .catch(err => mapUnique(err, [b.slotCode ?? row.slotCode]));
    await auditParking(ctx, t, {
      action: AUDIT.slotUpdated,
      entityType: ENTITY.slot,
      entityId: row.id,
      entityLabel: row.slotCode,
      before,
      after: snapshot(row),
    });
    slotsChangedAfterCommit(t, sid, [row.id]);
    touchReports(t, sid);
    return row;
  });
  return itemOf(ctx, s);
}

// ------------------------------------------------------------------ 8.4 bulk
export async function bulkCreateSlots(
  ctx: Ctx,
  b: SlotBulkBody,
): Promise<{ created: number; slotIds: number[] }> {
  const sid = societyIdOf(ctx);
  const shared = {
    structureType: b.structureType,
    vehicleClass: b.vehicleClass,
    slotUsage: b.slotUsage,
    isCovered: b.isCovered,
    sizeCategory: b.sizeCategory,
    levelLabel: b.levelLabel,
    locationNodeId: b.locationNodeId,
  };
  const defined = Object.fromEntries(Object.entries(shared).filter(([, x]) => x !== undefined));
  const bodies: SlotCreateBody[] = b.range
    ? bulkCodes(b.range).map(slotCode => ({ ...defined, slotCode }) as SlotCreateBody)
    : b.rows!.map(r => ({ ...defined, ...r }) as SlotCreateBody);
  for (const r of bodies) await assertPremiumFields(ctx, r);
  const values = bodies.map(valuesOf);
  const errors = values.flatMap((v, i) => {
    try {
      assertEvMap(v);
      return [];
    } catch (err) {
      return ((err as ValidationError).errors ?? []).map(e => ({ ...e, field: `rows.${i}.${e.field}` }));
    }
  });
  if (errors.length) throw new ValidationError(errors);
  const codes = values.map(v => v.slotCode);
  const dup = duplicateCodes(codes);
  const ids = await parkingTx(async t => {
    // BR-19-9: one 409 with every clashing code, the in-request duplicates and the codes that already exist together
    if (dup.length)
      throw slotCodeExists([...new Set([...dup, ...(await existingCodes(sid, [...new Set(codes)], t))])]);
    const unitRows = values
      .map(v => ({ unitId: v.unitId, usage: v.slotUsage }))
      .filter((x): x is { unitId: number; usage: SlotValues['slotUsage'] } => !!x.unitId)
      .sort((x, y) => x.unitId - y.unitId);
    const seenUnits = new Set<number>();
    for (const u of unitRows) {
      if (seenUnits.has(u.unitId))
        throw new ConflictError(ERR.unitAlreadyLinkedToSlot, 'A unit can be linked to one slot only');
      seenUnits.add(u.unitId);
      await assertParkingUnit(sid, u.unitId, u.usage, null, t);
    }
    for (const node of new Set(values.map(v => v.locationNodeId).filter((x): x is number => !!x)))
      await assertSlotLocation(sid, node, t);
    for (const meter of values.map(v => v.evMeterId).filter((x): x is number => !!x))
      await assertMeter(sid, meter, null, t);
    const clash = await existingCodes(sid, codes, t);
    if (clash.length) throw slotCodeExists(clash);
    await ParkingSlot.bulkCreate(
      values.map(v => ({ societyId: sid, ...v, createdBy: userIdOf(ctx), updatedBy: userIdOf(ctx) })),
      { transaction: t },
    ).catch(err => mapUnique(err, codes));
    const rows = await ParkingSlot.findAll({
      where: { societyId: sid, slotCode: { [Op.in]: codes }, status: { [Op.ne]: 'ARCHIVED' } },
      attributes: ['id', 'slotCode'],
      transaction: t,
    });
    const byCode = new Map(rows.map(r => [r.slotCode, r.id]));
    const out = codes.map(c => byCode.get(c)!);
    await auditParking(ctx, t, {
      action: AUDIT.slotBulkCreated,
      entityType: ENTITY.society,
      entityId: sid,
      after: { count: codes.length, firstCode: codes[0], lastCode: codes[codes.length - 1] },
    });
    slotsChangedAfterCommit(t, sid, out);
    touchReports(t, sid);
    return out;
  });
  return { created: ids.length, slotIds: ids };
}

// ------------------------------------------------------------------ 8.5 archive, restore, delete
export async function archiveSlot(
  ctx: Ctx,
  id: number,
  b: { version: number; reason: string },
): Promise<SlotItemDto> {
  const sid = societyIdOf(ctx);
  const s = await parkingTx(async t => {
    const row = await lockSlot(sid, id, t, { allowArchived: true });
    checkVersion(row, b.version);
    const status = slotMachine.assert(row.status, 'ARCHIVE');
    const offered = await ParkingWaitlist.count({
      where: { societyId: sid, offeredSlotId: id, status: 'OFFERED' },
      transaction: t,
    });
    if ((await openAllotmentCount(sid, id, t)) || offered)
      throw hasAllotments('End the allotments and withdraw the offer of this slot first');
    const before = snapshot(row);
    await row.update(
      { status, archivedAt: now(), version: row.version + 1, updatedBy: userIdOf(ctx) },
      { transaction: t },
    );
    await auditParking(ctx, t, {
      action: AUDIT.slotArchived,
      entityType: ENTITY.slot,
      entityId: row.id,
      entityLabel: row.slotCode,
      before,
      after: snapshot(row),
      reason: b.reason,
    });
    slotsChangedAfterCommit(t, sid, [row.id]);
    touchReports(t, sid);
    return row;
  });
  return itemOf(ctx, s);
}

export async function restoreSlot(ctx: Ctx, id: number, b: { version: number }): Promise<SlotItemDto> {
  const sid = societyIdOf(ctx);
  const s = await parkingTx(async t => {
    const peek = await ParkingSlot.findOne({ where: { id, societyId: sid }, transaction: t });
    if (!peek) throw slotNotFound();
    // 6.1 guard: the linked unit is still an ACTIVE PARKING_ONLY unit, free of other slots (locked before the slot row)
    if (peek.unitId && peek.status === 'ARCHIVED') {
      try {
        await assertParkingUnit(sid, peek.unitId, peek.slotUsage, id, t);
      } catch (err) {
        if ((err as { code?: string }).code === ERR.unitNotFound)
          throw parkingUnitInvalid('The linked unit is no longer an active parking-only unit');
        throw err;
      }
    }
    const row = await lockSlot(sid, id, t, { allowArchived: true });
    checkVersion(row, b.version);
    const status = slotMachine.assert(row.status, 'RESTORE');
    const clash = await existingCodes(sid, [row.slotCode], t, id);
    if (clash.length) throw slotCodeExists(clash);
    const before = snapshot(row);
    await row
      .update(
        { status, archivedAt: null, version: row.version + 1, updatedBy: userIdOf(ctx) },
        { transaction: t },
      )
      .catch(err => mapUnique(err, [row.slotCode]));
    await auditParking(ctx, t, {
      action: AUDIT.slotRestored,
      entityType: ENTITY.slot,
      entityId: row.id,
      entityLabel: row.slotCode,
      before,
      after: snapshot(row),
    });
    slotsChangedAfterCommit(t, sid, [row.id]);
    touchReports(t, sid);
    return row;
  });
  return itemOf(ctx, s);
}

export async function deleteSlot(
  ctx: Ctx,
  id: number,
  version: number,
): Promise<{ id: number; deleted: true }> {
  const sid = societyIdOf(ctx);
  await parkingTx(async t => {
    const row = await lockSlot(sid, id, t, { allowArchived: true });
    checkVersion(row, version);
    const where: WhereOptions = { societyId: sid };
    const used =
      (await SlotAllotment.count({ where: { ...where, slotId: id }, transaction: t })) +
      (await ParkingViolation.count({ where: { ...where, slotId: id }, transaction: t })) +
      (await ParkingWaitlist.count({
        where: { ...where, [Op.or]: [{ offeredSlotId: id }, { drawSlotId: id }] },
        transaction: t,
      }));
    if (used)
      throw new ConflictError(ERR.slotHasHistory, 'This slot has history; archive it instead of deleting');
    const before = snapshot(row);
    await row.destroy({ transaction: t });
    await auditParking(ctx, t, {
      action: AUDIT.slotDeleted,
      entityType: ENTITY.slot,
      entityId: id,
      entityLabel: before?.slotCode as string,
      before,
    });
    slotsChangedAfterCommit(t, sid, [id]);
    touchReports(t, sid);
  });
  return { id, deleted: true };
}
