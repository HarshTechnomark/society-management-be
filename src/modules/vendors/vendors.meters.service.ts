import { Op, UniqueConstraintError, type Transaction } from 'sequelize';
import { Asset, LocationNode, Unit, UtilityMeter, UtilityReading } from '../../models';
import { now } from '../../lib/clock';
import type { Ctx } from '../../types/context';
import { ConflictError, ValidationError } from '../../utils/errors';
import {
  ASSET_ENDED,
  AUDIT,
  BILLABLE_METER_TYPES,
  ENTITY,
  ERR,
  READING_LIVE,
  UOM_BY_METER_TYPE,
  type MeterScope,
  type MeterType,
} from './vendors.constants';
import { insertReading, outOfOrder } from './vendors.readings.core';
import { readingItems } from './vendors.readings.service';
import {
  assetNotFound,
  auditVendors,
  invalidState,
  locationNotFound,
  lockRow,
  meterNotFound,
  selectRows,
  snapshot,
  societyIdOf,
  todayOf,
  unitNotFound,
  vendorsSettings,
  vendorsTx,
} from './vendors.shared';
import type { Paged } from './vendors.types';
import type * as v from './vendors.meters.validation';

/** Part 21.5: utility meters (8.8, BR-21-62, BR-21-71). Response shapes: README 3.7. */

// ------------------------------------------------------------------ reads
interface MeterRow {
  id: number;
  meterCode: string;
  meterType: MeterType;
  scope: MeterScope;
  unitId: number | null;
  unitLabel: string | null;
  assetId: number | null;
  assetCode: string | null;
  uom: string;
  multiplier: string;
  isBillable: number;
  serialNo: string | null;
  status: string;
  lastReadingMilli: number | string | null;
  lastReadingDate: string | null;
}
const LIST_SELECT = `SELECT m.id, m.meterCode, m.meterType, m.scope, m.unitId, un.label AS unitLabel, m.assetId, a.assetCode,
  m.uom, m.multiplier, m.isBillable, m.serialNo, m.status, m.lastReadingMilli, DATE_FORMAT(m.lastReadingDate, '%Y-%m-%d') AS lastReadingDate
  FROM utility_meters m LEFT JOIN units un ON un.id = m.unitId LEFT JOIN assets a ON a.id = m.assetId`;
const toListItem = (m: MeterRow) => ({
  id: m.id,
  meterCode: m.meterCode,
  meterType: m.meterType,
  scope: m.scope,
  unit: m.unitId ? { id: m.unitId, label: m.unitLabel ?? '' } : null,
  asset: m.assetId ? { id: m.assetId, assetCode: m.assetCode ?? '' } : null,
  uom: m.uom,
  multiplier: String(m.multiplier),
  isBillable: !!Number(m.isBillable),
  serialNo: m.serialNo,
  status: m.status,
  lastReadingMilli: m.lastReadingMilli == null ? null : Number(m.lastReadingMilli),
  lastReadingDate: m.lastReadingDate,
});

/** 8.8.1 list (+ `assetId`, README 3.7). */
export async function listMeters(ctx: Ctx, q: v.MeterListQuery): Promise<Paged<unknown>> {
  const societyId = societyIdOf(ctx);
  const where: string[] = ['m.societyId = :societyId'];
  const rep: Record<string, unknown> = { societyId };
  const add = (sql: string, k: string, val: unknown) => {
    where.push(sql);
    rep[k] = val;
  };
  if (q.meterType) add('m.meterType = :meterType', 'meterType', q.meterType);
  if (q.scope) add('m.scope = :scope', 'scope', q.scope);
  if (q.status) add('m.status IN (:status)', 'status', q.status);
  if (q.unitId) add('m.unitId = :unitId', 'unitId', q.unitId);
  if (q.assetId) add('m.assetId = :assetId', 'assetId', q.assetId);
  if (q.buildingId) add("m.scope = 'UNIT' AND un.buildingId = :buildingId", 'buildingId', q.buildingId);
  if (q.isBillable !== undefined) add('m.isBillable = :isBillable', 'isBillable', q.isBillable ? 1 : 0);
  if (q.q)
    add('(m.meterCode LIKE :q OR m.serialNo LIKE :q)', 'q', `%${q.q.replace(/[\\%_]/g, c => `\\${c}`)}%`);
  const w = where.join(' AND ');
  const col = { meterCode: 'm.meterCode', lastReadingDate: 'm.lastReadingDate', createdAt: 'm.createdAt' }[
    q.sortBy ?? 'meterCode'
  ];
  const dir = (q.sortOrder ?? (q.sortBy && q.sortBy !== 'meterCode' ? 'desc' : 'asc')).toUpperCase();
  const [c] = await selectRows<{ n: number }>(
    `SELECT COUNT(*) AS n FROM utility_meters m LEFT JOIN units un ON un.id = m.unitId WHERE ${w}`,
    rep,
  );
  const rows = await selectRows<MeterRow>(
    `${LIST_SELECT} WHERE ${w} ORDER BY ${col} ${dir}, m.id ${dir} LIMIT :limit OFFSET :offset`,
    {
      ...rep,
      limit: q.limit,
      offset: (q.page - 1) * q.limit,
    },
  );
  const total = Number(c?.n ?? 0);
  return {
    data: rows.map(toListItem),
    pagination: { page: q.page, limit: q.limit, total, totalPages: Math.ceil(total / q.limit) },
  };
}

/** 8.8.1 detail: every column (not `billableKey`) plus `unit`, `asset`, `recentReadings` (12), `replacedBy`. */
export async function meterDetail(ctx: Ctx, id: number, t?: Transaction): Promise<unknown> {
  const societyId = societyIdOf(ctx);
  const m = await UtilityMeter.findOne({ where: { id, societyId }, transaction: t });
  if (!m) throw meterNotFound();
  const [unit, asset, replacedBy, recent] = await Promise.all([
    m.unitId ? Unit.findByPk(m.unitId, { attributes: ['id', 'label'], transaction: t }) : null,
    m.assetId
      ? Asset.findByPk(m.assetId, {
          attributes: ['id', 'assetCode', 'name'],
          paranoid: false,
          transaction: t,
        })
      : null,
    m.replacedByMeterId
      ? UtilityMeter.findByPk(m.replacedByMeterId, { attributes: ['id', 'meterCode'], transaction: t })
      : null,
    UtilityReading.findAll({
      where: { meterId: m.id },
      attributes: ['id'],
      order: [
        ['readingDate', 'DESC'],
        ['id', 'DESC'],
      ],
      limit: 12,
      transaction: t,
    }),
  ]);
  const plain = m.get({ plain: true }) as Record<string, unknown>;
  delete plain.billableKey;
  return {
    ...plain,
    multiplier: String(m.multiplier),
    initialReadingMilli: Number(m.initialReadingMilli),
    lastReadingMilli: m.lastReadingMilli == null ? null : Number(m.lastReadingMilli),
    unit: unit ? { id: unit.id, label: unit.label } : null,
    asset: asset ? { id: asset.id, assetCode: asset.assetCode, name: asset.name } : null,
    replacedBy: replacedBy ? { id: replacedBy.id, meterCode: replacedBy.meterCode } : null,
    recentReadings: await readingItems(
      societyId,
      recent.map(r => r.id),
      t,
    ),
  };
}

// ------------------------------------------------------------------ BR-21-62 checks
const billableAllowed = (scope: MeterScope, type: MeterType) =>
  scope === 'UNIT' && (BILLABLE_METER_TYPES as readonly string[]).includes(type);
const codeExists = () => new ConflictError(ERR.meterCodeExists, 'This meter code is already used');
const billableExists = () =>
  new ConflictError(ERR.billableMeterExists, 'This flat already has an active billable meter of this type');

async function assertBillableFree(
  societyId: number,
  unitId: number,
  meterType: MeterType,
  exceptId: number | null,
  t: Transaction,
) {
  const other = await UtilityMeter.findOne({
    where: {
      societyId,
      unitId,
      meterType,
      isBillable: true,
      status: 'ACTIVE',
      ...(exceptId ? { id: { [Op.ne]: exceptId } } : {}),
    },
    attributes: ['id'],
    transaction: t,
  });
  if (other) throw billableExists();
}
/** Maps the unique keys to their 409 codes. */
function uniqueTo409(err: unknown): never {
  if (err instanceof UniqueConstraintError) {
    const s = `${err.message} ${JSON.stringify(err.parent ?? '')}`;
    if (s.includes('uq_um_billable')) throw billableExists();
    throw codeExists();
  }
  throw err;
}
async function assertLocation(societyId: number, nodeId: number, t: Transaction) {
  const n = await LocationNode.findOne({
    where: { id: nodeId, societyId, status: 'ACTIVE' },
    attributes: ['id'],
    transaction: t,
  });
  if (!n) throw locationNotFound();
}

// ------------------------------------------------------------------ 8.8.2
/** 8.8.2 create: `uom` derived from the type; UNIT needs an ACTIVE unit, ASSET a live asset; one ACTIVE billable meter per flat and type. */
export async function createMeter(ctx: Ctx, input: v.MeterCreateInput): Promise<unknown> {
  const societyId = societyIdOf(ctx);
  if (input.isBillable && !billableAllowed(input.scope, input.meterType))
    throw new ValidationError([
      { field: 'isBillable', message: 'Only UNIT meters of water, electricity or gas can be billable' },
    ]);
  if (input.installedOn && input.installedOn > todayOf(ctx))
    throw new ValidationError([{ field: 'installedOn', message: 'Cannot be in the future' }]);
  return vendorsTx(async t => {
    if (input.unitId) {
      const u = await Unit.findOne({
        where: { id: input.unitId, societyId, status: 'ACTIVE' },
        attributes: ['id'],
        transaction: t,
      });
      if (!u) throw unitNotFound();
    }
    if (input.assetId) {
      const a = await Asset.findOne({
        where: { id: input.assetId, societyId },
        attributes: ['id', 'status'],
        transaction: t,
      });
      if (!a || (ASSET_ENDED as readonly string[]).includes(a.status)) throw assetNotFound();
    }
    if (input.locationNodeId) await assertLocation(societyId, input.locationNodeId, t);
    if (
      await UtilityMeter.findOne({
        where: { societyId, meterCode: input.meterCode },
        attributes: ['id'],
        transaction: t,
      })
    )
      throw codeExists();
    if (input.isBillable) await assertBillableFree(societyId, input.unitId!, input.meterType, null, t);
    const userId = ctx.user?.id ?? null;
    const m = await UtilityMeter.create(
      {
        societyId,
        meterCode: input.meterCode,
        meterType: input.meterType,
        scope: input.scope,
        unitId: input.unitId ?? null,
        assetId: input.assetId ?? null,
        locationNodeId: input.locationNodeId ?? null,
        uom: UOM_BY_METER_TYPE[input.meterType],
        multiplier: input.multiplier,
        isBillable: !!input.isBillable,
        serialNo: input.serialNo ?? null,
        installedOn: input.installedOn ?? null,
        initialReadingMilli: input.initialReadingMilli,
        notes: input.notes ?? null,
        createdBy: userId,
        updatedBy: userId,
      },
      { transaction: t },
    ).catch(uniqueTo409);
    await auditVendors(ctx, t, {
      action: AUDIT.meterCreated,
      entityType: ENTITY.meter,
      entityId: m.id,
      entityLabel: m.meterCode,
      after: snapshot(m),
    });
    return meterDetail(ctx, m.id, t);
  });
}

/** 8.8.2 patch: REMOVED / REPLACED meters are closed; `initialReadingMilli` only while the meter has no live reading. */
export async function patchMeter(ctx: Ctx, id: number, input: v.MeterPatchInput): Promise<unknown> {
  const societyId = societyIdOf(ctx);
  if (input.installedOn && input.installedOn > todayOf(ctx))
    throw new ValidationError([{ field: 'installedOn', message: 'Cannot be in the future' }]);
  return vendorsTx(async t => {
    const m = await lockRow(UtilityMeter, societyId, id, t, meterNotFound, { version: input.version });
    if (m.status === 'REMOVED' || m.status === 'REPLACED')
      throw invalidState(`A ${m.status.toLowerCase()} meter cannot be edited`);
    const before = snapshot(m);
    const isBillable = input.isBillable ?? m.isBillable;
    if (isBillable && !billableAllowed(m.scope, m.meterType))
      throw new ValidationError([
        { field: 'isBillable', message: 'Only UNIT meters of water, electricity or gas can be billable' },
      ]);
    const status = input.status ?? m.status;
    if (isBillable && status === 'ACTIVE' && (!m.isBillable || m.status !== 'ACTIVE'))
      await assertBillableFree(societyId, m.unitId!, m.meterType, m.id, t);
    if (
      input.initialReadingMilli !== undefined &&
      input.initialReadingMilli !== Number(m.initialReadingMilli)
    ) {
      const any = await UtilityReading.findOne({
        where: { meterId: m.id, status: [...READING_LIVE] },
        attributes: ['id'],
        transaction: t,
      });
      if (any) throw invalidState('The initial reading cannot change after readings were entered');
    }
    if (input.locationNodeId) await assertLocation(societyId, input.locationNodeId, t);
    const patch: Record<string, unknown> = {};
    for (const k of [
      'locationNodeId',
      'multiplier',
      'serialNo',
      'installedOn',
      'initialReadingMilli',
      'notes',
    ] as const)
      if (input[k] !== undefined) patch[k] = input[k];
    patch.isBillable = isBillable;
    if (status !== m.status) {
      patch.status = status;
      patch.statusChangedAt = now();
    }
    await m
      .update({ ...patch, version: m.version + 1, updatedBy: ctx.user?.id ?? null }, { transaction: t })
      .catch(uniqueTo409);
    await auditVendors(ctx, t, {
      action: AUDIT.meterUpdated,
      entityType: ENTITY.meter,
      entityId: m.id,
      entityLabel: m.meterCode,
      before,
      after: snapshot(m),
    });
    return meterDetail(ctx, m.id, t);
  });
}

// ------------------------------------------------------------------ 8.8.3
/** BR-21-71: optional final reading on `replacedOn`, old → REPLACED, new meter with the same scope, unit, asset, type, billable flag. */
export async function replaceMeter(
  ctx: Ctx,
  id: number,
  input: v.MeterReplaceInput,
): Promise<{ oldMeterId: number; newMeterId: number }> {
  const societyId = societyIdOf(ctx);
  const today = todayOf(ctx);
  const settings = await vendorsSettings(societyId);
  return vendorsTx(async t => {
    const old = await lockRow(UtilityMeter, societyId, id, t, meterNotFound, { version: input.version });
    if (old.status !== 'ACTIVE' && old.status !== 'FAULTY')
      throw invalidState('Only an active or faulty meter can be replaced');
    if (input.replacedOn > today)
      throw outOfOrder('replacedOn', 'The replacement date cannot be in the future');
    if (old.lastReadingDate && input.replacedOn <= old.lastReadingDate) throw outOfOrder('replacedOn');
    if (
      await UtilityMeter.findOne({
        where: { societyId, meterCode: input.newMeterCode },
        attributes: ['id'],
        transaction: t,
      })
    )
      throw codeExists();
    const before = snapshot(old);
    if (input.finalReadingMilli !== undefined)
      await insertReading(
        ctx,
        old,
        {
          readingDate: input.replacedOn,
          readingMilli: input.finalReadingMilli,
          readingType: 'NORMAL',
          note: 'Final reading (meter replaced)',
        },
        {
          source: 'MANUAL',
          settings,
          today,
          photoExempt: true,
          field: n => (n === 'readingMilli' ? 'finalReadingMilli' : 'replacedOn'),
        },
        t,
      );
    const userId = ctx.user?.id ?? null;
    await old.update(
      { status: 'REPLACED', statusChangedAt: now(), version: old.version + 1, updatedBy: userId },
      { transaction: t },
    );
    const fresh = await UtilityMeter.create(
      {
        societyId,
        meterCode: input.newMeterCode,
        meterType: old.meterType,
        scope: old.scope,
        unitId: old.unitId,
        assetId: old.assetId,
        locationNodeId: old.locationNodeId,
        uom: old.uom,
        multiplier: String(old.multiplier),
        isBillable: old.isBillable,
        serialNo: input.newSerialNo ?? null,
        installedOn: input.replacedOn,
        initialReadingMilli: input.newInitialReadingMilli,
        createdBy: userId,
        updatedBy: userId,
      },
      { transaction: t },
    ).catch(uniqueTo409);
    await old.update({ replacedByMeterId: fresh.id }, { transaction: t });
    await auditVendors(ctx, t, {
      action: AUDIT.meterReplaced,
      entityType: ENTITY.meter,
      entityId: old.id,
      entityLabel: `${old.meterCode} → ${fresh.meterCode}`,
      before,
      after: { old: snapshot(old), new: snapshot(fresh) },
    });
    return { oldMeterId: old.id, newMeterId: fresh.id };
  });
}

/** Module 08 unit guard check (BR-21-72): a flat with an ACTIVE UNIT meter cannot be archived. */
export async function unitHasActiveMeter(
  societyId: number,
  unitId: number,
  t?: Transaction,
): Promise<boolean> {
  return !!(await UtilityMeter.findOne({
    where: { societyId, unitId, scope: 'UNIT', status: 'ACTIVE' },
    attributes: ['id'],
    transaction: t,
  }));
}
