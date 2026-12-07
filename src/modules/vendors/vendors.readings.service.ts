import { Op, type Transaction } from 'sequelize';
import { Unit, UtilityMeter, UtilityReading } from '../../models';
import { now } from '../../lib/clock';
import { roundHalfUp } from '../../lib/money';
import type { Ctx, SystemCtx } from '../../types/context';
import { audit } from '../../utils/audit';
import {
  AppError,
  ConflictError,
  ForbiddenError,
  NotFoundError,
  UnprocessableError,
  ValidationError,
} from '../../utils/errors';
import { assertUnitAccess } from '../access-control/access-control.policies';
import type { MeterConsumption, MeterSource } from '../billing/billing.types';
import {
  AUDIT,
  BILLABLE_METER_TYPES,
  ENTITY,
  ERR,
  IMPORT_HEADER,
  LIMITS,
  VENDOR_ROLE_KEY,
  type BillableMeterType,
} from './vendors.constants';
import { vendorsPorts } from './vendors.ports';
import {
  approvedHistory,
  averageOfLast3,
  consumptionOf,
  decreased,
  flagOf,
  insertReading,
  latestLive,
  queueMeterPm,
  refreshMeterLast,
} from './vendors.readings.core';
import {
  auditVendors,
  inSavepoint,
  invalidState,
  lockRow,
  meterNotFound,
  readingNotFound,
  selectRows,
  snapshot,
  societyIdOf,
  todayOf,
  vendorsSettings,
  vendorsTx,
} from './vendors.shared';
import type { BillingQuantity, Paged } from './vendors.types';
import type * as v from './vendors.meters.validation';

/**
 * Part 21.5: utility readings (8.9), the resident view (8.9.6), the module 11 hand-off (8.10 `forBilling`, `markBilled`, BR-21-61 meter source)
 * and the work app's `recordForWorker` (8.11). Response shapes: README 3.7.
 */

// ------------------------------------------------------------------ item shape (8.9.1 + README 3.7)
interface ItemRow {
  id: number;
  meterId: number;
  meterCode: string;
  uom: string;
  unitLabel: string | null;
  readingDate: string;
  readingMilli: number | string;
  consumptionMilli: number | string;
  previousReadingMilli: number | string;
  readingType: string;
  source: string;
  flag: string;
  status: string;
  photoFileId: number | null;
  createdBy: number | null;
  recordedByName: string | null;
  billedAt: Date | null;
  note: string | null;
  version: number;
}
const ITEM_SELECT = `SELECT r.id, r.meterId, m.meterCode, m.uom, un.label AS unitLabel, DATE_FORMAT(r.readingDate, '%Y-%m-%d') AS readingDate,
  r.readingMilli, r.consumptionMilli, COALESCE(p.readingMilli, m.initialReadingMilli) AS previousReadingMilli, r.readingType, r.source, r.flag,
  r.status, r.photoFileId, r.createdBy, us.name AS recordedByName, r.billedAt, r.note, r.version
  FROM utility_readings r
  JOIN utility_meters m ON m.id = r.meterId
  LEFT JOIN units un ON un.id = m.unitId
  LEFT JOIN utility_readings p ON p.id = r.previousReadingId
  LEFT JOIN users us ON us.id = r.createdBy`;
const toItem = (r: ItemRow) => ({
  id: r.id,
  meter: { id: r.meterId, meterCode: r.meterCode, unitLabel: r.unitLabel, uom: r.uom },
  readingDate: r.readingDate,
  readingMilli: Number(r.readingMilli),
  previousReadingMilli: Number(r.previousReadingMilli),
  consumptionMilli: Number(r.consumptionMilli),
  readingType: r.readingType,
  source: r.source,
  flag: r.flag,
  status: r.status,
  hasPhoto: r.photoFileId != null,
  recordedBy: r.createdBy ? { id: r.createdBy, name: r.recordedByName ?? '' } : null,
  billedAt: r.billedAt ? new Date(r.billedAt).toISOString() : null,
  note: r.note,
  version: r.version,
});
export type ReadingItem = ReturnType<typeof toItem>;
/** Reading items of this society by id (order of `ids`). */
export async function readingItems(
  societyId: number,
  ids: number[],
  t?: Transaction,
): Promise<ReadingItem[]> {
  if (!ids.length) return [];
  const rows = await selectRows<ItemRow>(
    `${ITEM_SELECT} WHERE r.societyId = :societyId AND r.id IN (:ids)`,
    { societyId, ids },
    t,
  );
  const by = new Map(rows.map(r => [r.id, toItem(r)]));
  return ids.map(id => by.get(id)).filter((x): x is ReadingItem => !!x);
}

const pageOf = <T>(data: T[], page: number, limit: number, total: number): Paged<T> => ({
  data,
  pagination: { page, limit, total, totalPages: Math.ceil(total / limit) },
});

// ------------------------------------------------------------------ 8.9.1
/** 8.9.1 list, or the route entry grid (`route=true`: one row per ACTIVE meter, README 3.7 RouteRow). */
export async function listReadings(ctx: Ctx, q: v.ReadingListQuery): Promise<Paged<unknown>> {
  const societyId = societyIdOf(ctx);
  if (q.route) return routeRows(ctx, q);
  const where: string[] = ['r.societyId = :societyId'];
  const rep: Record<string, unknown> = { societyId };
  const add = (sql: string, k: string, val: unknown) => {
    where.push(sql);
    rep[k] = val;
  };
  if (q.meterId) add('r.meterId = :meterId', 'meterId', q.meterId);
  if (q.meterType) add('m.meterType = :meterType', 'meterType', q.meterType);
  if (q.scope) add('m.scope = :scope', 'scope', q.scope);
  if (q.buildingId) add('un.buildingId = :buildingId', 'buildingId', q.buildingId);
  if (q.status) add('r.status IN (:status)', 'status', q.status);
  if (q.flag) add('r.flag IN (:flag)', 'flag', q.flag);
  if (q.from) add('r.readingDate >= :from', 'from', q.from);
  if (q.to) add('r.readingDate <= :to', 'to', q.to);
  const dir = (q.sortOrder ?? (q.sortBy === 'meterCode' ? 'asc' : 'desc')).toUpperCase();
  const col = {
    readingDate: 'r.readingDate',
    meterCode: 'm.meterCode',
    consumptionMilli: 'r.consumptionMilli',
  }[q.sortBy ?? 'readingDate'];
  const w = where.join(' AND ');
  const [c] = await selectRows<{ n: number }>(
    `SELECT COUNT(*) AS n FROM utility_readings r JOIN utility_meters m ON m.id = r.meterId LEFT JOIN units un ON un.id = m.unitId WHERE ${w}`,
    rep,
  );
  const rows = await selectRows<ItemRow>(
    `${ITEM_SELECT} WHERE ${w} ORDER BY ${col} ${dir}, r.id ${dir} LIMIT :limit OFFSET :offset`,
    {
      ...rep,
      limit: q.limit,
      offset: (q.page - 1) * q.limit,
    },
  );
  return pageOf(rows.map(toItem), q.page, q.limit, Number(c?.n ?? 0));
}

async function routeRows(ctx: Ctx, q: v.ReadingListQuery): Promise<Paged<unknown>> {
  const societyId = societyIdOf(ctx);
  const where: string[] = ['m.societyId = :societyId', "m.status = 'ACTIVE'"];
  const rep: Record<string, unknown> = { societyId };
  const add = (sql: string, k: string, val: unknown) => {
    where.push(sql);
    rep[k] = val;
  };
  if (q.meterId) add('m.id = :meterId', 'meterId', q.meterId);
  if (q.meterType) add('m.meterType = :meterType', 'meterType', q.meterType);
  if (q.scope) add('m.scope = :scope', 'scope', q.scope);
  if (q.buildingId) add('un.buildingId = :buildingId', 'buildingId', q.buildingId);
  const w = where.join(' AND ');
  const from = 'FROM utility_meters m LEFT JOIN units un ON un.id = m.unitId';
  const [c] = await selectRows<{ n: number }>(`SELECT COUNT(*) AS n ${from} WHERE ${w}`, rep);
  const dir = (q.sortOrder ?? 'asc').toUpperCase();
  const meters = await selectRows<{
    id: number;
    meterCode: string;
    meterType: string;
    scope: string;
    uom: string;
    multiplier: string;
    isBillable: number;
    unitId: number | null;
    unitLabel: string | null;
    lastReadingDate: string | null;
    lastReadingMilli: number | string | null;
  }>(
    `SELECT m.id, m.meterCode, m.meterType, m.scope, m.uom, m.multiplier, m.isBillable, m.unitId, un.label AS unitLabel,
       DATE_FORMAT(m.lastReadingDate, '%Y-%m-%d') AS lastReadingDate, m.lastReadingMilli
     ${from} WHERE ${w} ORDER BY m.meterCode ${dir} LIMIT :limit OFFSET :offset`,
    { ...rep, limit: q.limit, offset: (q.page - 1) * q.limit },
  );
  const settings = await vendorsSettings(societyId);
  const data = [];
  for (const m of meters) {
    data.push({
      meter: {
        id: m.id,
        meterCode: m.meterCode,
        meterType: m.meterType,
        scope: m.scope,
        uom: m.uom,
        multiplier: String(m.multiplier),
        isBillable: !!Number(m.isBillable),
        unit: m.unitId ? { id: m.unitId, label: m.unitLabel ?? '' } : null,
      },
      lastReading: m.lastReadingDate
        ? { readingDate: m.lastReadingDate, readingMilli: Number(m.lastReadingMilli) }
        : null,
      averageConsumptionMilli: averageOfLast3(await approvedHistory(m.id, null)),
      photoRequired: settings.readingPhotoRequired && !!Number(m.isBillable),
    });
  }
  return pageOf(data, q.page, q.limit, Number(c?.n ?? 0));
}

// ------------------------------------------------------------------ 8.9.2
const byMeterDate = <T extends { meterId: number; readingDate: string; i: number }>(a: T, b: T) =>
  a.meterId - b.meterId ||
  (a.readingDate < b.readingDate ? -1 : a.readingDate > b.readingDate ? 1 : 0) ||
  a.i - b.i;

/** Locks the meters (ascending id, lock order) of this society; `fieldOf(meterId)` names the item for the 404. */
async function lockMeters(
  societyId: number,
  meterIds: number[],
  t: Transaction,
  fieldOf: (id: number) => string,
) {
  const out = new Map<number, UtilityMeter>();
  for (const id of [...new Set(meterIds)].sort((a, b) => a - b)) {
    const m = await UtilityMeter.findOne({ where: { id, societyId }, transaction: t, lock: t.LOCK.UPDATE });
    if (!m)
      throw new AppError(404, ERR.meterNotFound, 'Meter not found', [
        { field: fieldOf(id), message: 'Meter not found' },
      ]);
    out.set(id, m);
  }
  return out;
}

/** 8.9.2: all-or-nothing, applied in (meter, readingDate) order; the response keeps the request order. */
export async function recordReadings(
  ctx: Ctx,
  input: v.ReadingCreateInput,
): Promise<{ readings: unknown[] }> {
  const societyId = societyIdOf(ctx);
  const settings = await vendorsSettings(societyId);
  const today = todayOf(ctx);
  const items = input.readings.map((r, i) => ({ ...r, i })).sort(byMeterDate);
  return vendorsTx(async t => {
    const meters = await lockMeters(
      societyId,
      items.map(x => x.meterId),
      t,
      id => `readings[${items.find(x => x.meterId === id)!.i}].meterId`,
    );
    const out: unknown[] = [];
    for (const it of items) {
      const { reading, previousReadingMilli } = await insertReading(
        ctx,
        meters.get(it.meterId)!,
        it,
        { source: 'MANUAL', settings, today, field: n => `readings[${it.i}].${n}` },
        t,
      );
      out[it.i] = {
        id: reading.id,
        meterId: reading.meterId,
        readingDate: reading.readingDate,
        readingMilli: Number(reading.readingMilli),
        previousReadingMilli,
        consumptionMilli: Number(reading.consumptionMilli),
        flag: reading.flag,
        status: reading.status,
        version: reading.version,
      };
    }
    queueMeterPm(t, ctx, [...meters.values()]);
    return { readings: out };
  });
}

// ------------------------------------------------------------------ 8.9.3
/** Locks meter then reading (lock order), checks the version, the state and "latest live" (BR-21-67 / 68). */
async function lockLatest(
  ctx: Ctx,
  id: number,
  version: number,
  status: 'RECORDED' | 'APPROVED',
  t: Transaction,
): Promise<{ meter: UtilityMeter; reading: UtilityReading }> {
  const societyId = societyIdOf(ctx);
  const peek = await UtilityReading.findOne({
    where: { id, societyId },
    attributes: ['meterId'],
    transaction: t,
  });
  if (!peek) throw readingNotFound();
  const meter = await lockRow(UtilityMeter, societyId, peek.meterId, t, readingNotFound);
  const reading = await lockRow(UtilityReading, societyId, id, t, readingNotFound, { version });
  if (reading.status !== status) throw invalidState(`Only a ${status.toLowerCase()} reading can do this`);
  const latest = await latestLive(meter.id, t);
  if (latest?.id !== reading.id)
    throw new ConflictError(
      ERR.readingNotLatest,
      'Only the latest reading of the meter can be changed. Remove the later reading first.',
    );
  return { meter, reading };
}

/** 8.9.3 PATCH: BR-21-64 … 67 on the latest RECORDED reading. */
export async function patchReading(ctx: Ctx, id: number, input: v.ReadingPatchInput): Promise<unknown> {
  const societyId = societyIdOf(ctx);
  const settings = await vendorsSettings(societyId);
  return vendorsTx(async t => {
    const { meter, reading } = await lockLatest(ctx, id, input.version, 'RECORDED', t);
    const before = snapshot(reading);
    const prev = reading.previousReadingId
      ? await UtilityReading.findByPk(reading.previousReadingId, { transaction: t })
      : null;
    const previousMilli = prev ? Number(prev.readingMilli) : Number(meter.initialReadingMilli);
    const readingType = input.readingType ?? reading.readingType;
    const readingMilli = input.readingMilli ?? Number(reading.readingMilli);
    const isReset = readingType === 'RESET';
    const resetReason = isReset
      ? input.resetReason !== undefined
        ? input.resetReason
        : reading.resetReason
      : null;
    let resetConsumption: number | null = null;
    if (isReset) {
      if (input.consumptionMilli !== undefined) resetConsumption = input.consumptionMilli;
      else if (reading.readingType === 'RESET') resetConsumption = Number(reading.consumptionMilli);
    }
    if (isReset && (resetConsumption == null || !resetReason))
      throw new ValidationError([
        { field: 'resetReason', message: 'RESET needs consumptionMilli and resetReason' },
      ]);
    if (!isReset && input.consumptionMilli != null)
      throw new ValidationError([{ field: 'consumptionMilli', message: 'Only for RESET' }]);
    const consumptionMilli = consumptionOf({
      readingType,
      readingMilli,
      previousMilli,
      multiplier: String(meter.multiplier),
      resetConsumptionMilli: resetConsumption,
    });
    if (consumptionMilli === null) throw decreased('readingMilli');
    const photoFileId = input.photoFileId !== undefined ? input.photoFileId : reading.photoFileId;
    if (reading.source === 'MANUAL' && meter.isBillable && settings.readingPhotoRequired && !photoFileId)
      throw new UnprocessableError(ERR.readingPhotoRequired, 'Add a photo of the meter', [
        { field: 'photoFileId', message: 'Add a photo of the meter' },
      ]);
    const flag = flagOf({
      consumptionMilli,
      scope: meter.scope,
      history: await approvedHistory(meter.id, reading.readingDate, t),
      highFactor: settings.highConsumptionFactor,
    });
    const files = vendorsPorts().files;
    if (photoFileId !== reading.photoFileId) {
      if (reading.photoFileId) await files.unlink('utility_reading', reading.id, [reading.photoFileId]);
      if (photoFileId)
        await files.link(ctx, [photoFileId], 'utility_reading', reading.id, 'WORK_PHOTO', t, 'photoFileId');
    }
    await reading.update(
      {
        readingMilli,
        readingType,
        consumptionMilli,
        resetReason,
        photoFileId: photoFileId ?? null,
        flag,
        note: input.note !== undefined ? input.note : reading.note,
        version: reading.version + 1,
        updatedBy: ctx.user?.id ?? null,
      },
      { transaction: t },
    );
    await meter.update({ lastReadingMilli: readingMilli }, { transaction: t });
    await auditVendors(ctx, t, {
      action: AUDIT.readingUpdated,
      entityType: ENTITY.reading,
      entityId: reading.id,
      entityLabel: `${meter.meterCode} ${reading.readingDate}`,
      before,
      after: snapshot(reading),
    });
    queueMeterPm(t, ctx, [meter]);
    return (await readingItems(societyId, [reading.id], t))[0];
  });
}

/** 8.9.3 DELETE: the latest RECORDED reading; the meter's last reading moves back. */
export async function deleteReading(ctx: Ctx, id: number, version: number): Promise<void> {
  await vendorsTx(async t => {
    const { meter, reading } = await lockLatest(ctx, id, version, 'RECORDED', t);
    const before = snapshot(reading);
    if (reading.photoFileId) await vendorsPorts().files.unlink('utility_reading', reading.id);
    await reading.destroy({ transaction: t });
    await refreshMeterLast(meter, t);
    await auditVendors(ctx, t, {
      action: AUDIT.readingDeleted,
      entityType: ENTITY.reading,
      entityId: id,
      entityLabel: `${meter.meterCode} ${reading.readingDate}`,
      before,
    });
  });
}

async function closeReading(
  ctx: Ctx,
  id: number,
  input: v.ReadingReasonInput,
  from: 'RECORDED' | 'APPROVED',
  to: 'REJECTED' | 'VOID',
): Promise<unknown> {
  const societyId = societyIdOf(ctx);
  return vendorsTx(async t => {
    const { meter, reading } = await lockLatest(ctx, id, input.version, from, t);
    if (to === 'VOID' && reading.billedAt)
      throw new ConflictError(
        ERR.readingBilled,
        'This reading is already billed. Enter the next reading as RESET to correct it.',
      );
    const before = snapshot(reading);
    await reading.update(
      {
        status: to,
        statusReason: input.reason,
        version: reading.version + 1,
        updatedBy: ctx.user?.id ?? null,
      },
      { transaction: t },
    );
    await refreshMeterLast(meter, t);
    await auditVendors(ctx, t, {
      action: to === 'VOID' ? AUDIT.readingVoided : AUDIT.readingRejected,
      entityType: ENTITY.reading,
      entityId: reading.id,
      entityLabel: `${meter.meterCode} ${reading.readingDate}`,
      before,
      after: snapshot(reading),
      reason: input.reason,
    });
    return (await readingItems(societyId, [reading.id], t))[0];
  });
}
/** 8.9.3 reject: the latest RECORDED reading → REJECTED. */
export const rejectReading = (ctx: Ctx, id: number, input: v.ReadingReasonInput): Promise<unknown> =>
  closeReading(ctx, id, input, 'RECORDED', 'REJECTED');
/** 8.9.3 void (step-up on the route): the latest APPROVED, unbilled reading → VOID (BR-21-68). */
export const voidReading = (ctx: Ctx, id: number, input: v.ReadingReasonInput): Promise<unknown> =>
  closeReading(ctx, id, input, 'APPROVED', 'VOID');

// ------------------------------------------------------------------ 8.9.4
/** BR-21-67 bulk approve: by meter and date, one savepoint each; flagged skipped unless `includeFlagged`; previous still RECORDED skipped. */
export async function approveReadings(ctx: Ctx, input: v.ReadingApproveInput): Promise<unknown> {
  const societyId = societyIdOf(ctx);
  const failed: { id: number; code: string }[] = [];
  let candidates: { id: number; meterId: number; readingDate: string }[];
  if (input.readingIds) {
    const rows = await UtilityReading.findAll({
      where: { societyId, id: input.readingIds },
      attributes: ['id', 'meterId', 'readingDate'],
    });
    const found = new Set(rows.map(r => r.id));
    for (const id of input.readingIds) if (!found.has(id)) failed.push({ id, code: ERR.readingNotFound });
    candidates = rows.map(r => ({ id: r.id, meterId: r.meterId, readingDate: r.readingDate }));
  } else {
    const f = input.filter!;
    const where = [
      'r.societyId = :societyId',
      "r.status = 'RECORDED'",
      'r.readingDate BETWEEN :from AND :to',
    ];
    if (f.meterType) where.push('m.meterType = :meterType');
    if (f.buildingId) where.push('un.buildingId = :buildingId');
    candidates = await selectRows<{ id: number; meterId: number; readingDate: string }>(
      `SELECT r.id, r.meterId, DATE_FORMAT(r.readingDate, '%Y-%m-%d') AS readingDate FROM utility_readings r
        JOIN utility_meters m ON m.id = r.meterId LEFT JOIN units un ON un.id = m.unitId WHERE ${where.join(' AND ')}`,
      { societyId, from: f.from, to: f.to, meterType: f.meterType ?? null, buildingId: f.buildingId ?? null },
    );
  }
  candidates.sort((a, b) => byMeterDate({ ...a, i: a.id }, { ...b, i: b.id }));
  let approved = 0;
  let skippedFlagged = 0;
  let skippedPreviousPending = 0;
  await vendorsTx(async t => {
    for (const c of candidates) {
      try {
        const outcome = await inSavepoint(t, async () => {
          await lockRow(UtilityMeter, societyId, c.meterId, t, meterNotFound);
          const r = await lockRow(UtilityReading, societyId, c.id, t, readingNotFound);
          if (r.status !== 'RECORDED') throw invalidState();
          if (r.flag !== 'NONE' && !input.includeFlagged) return 'flagged' as const;
          if (r.previousReadingId) {
            const prev = await UtilityReading.findByPk(r.previousReadingId, {
              attributes: ['status'],
              transaction: t,
            });
            if (prev?.status === 'RECORDED') return 'previous' as const;
          }
          const before = snapshot(r);
          const userId = ctx.user?.id ?? null;
          await r.update(
            {
              status: 'APPROVED',
              approvedBy: userId,
              approvedAt: now(),
              version: r.version + 1,
              updatedBy: userId,
            },
            { transaction: t },
          );
          await auditVendors(ctx, t, {
            action: AUDIT.readingApproved,
            entityType: ENTITY.reading,
            entityId: r.id,
            before,
            after: snapshot(r),
          });
          return 'approved' as const;
        });
        if (outcome === 'approved') approved++;
        else if (outcome === 'flagged') skippedFlagged++;
        else skippedPreviousPending++;
      } catch (err) {
        if (!(err instanceof AppError)) throw err;
        failed.push({ id: c.id, code: err.code });
      }
    }
  });
  return { approved, skippedFlagged, skippedPreviousPending, failed };
}

// ------------------------------------------------------------------ 8.9.5
/** Minimal RFC 4180 field splitter (quoted fields with `""`). */
function csvFields(line: string): string[] {
  const out: string[] = [];
  let cur = '';
  let quoted = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i]!;
    if (quoted) {
      if (ch === '"' && line[i + 1] === '"') {
        cur += '"';
        i++;
      } else if (ch === '"') quoted = false;
      else cur += ch;
    } else if (ch === '"') quoted = true;
    else if (ch === ',') {
      out.push(cur);
      cur = '';
    } else cur += ch;
  }
  out.push(cur);
  return out.map(s => s.trim());
}
const realDate = (s: string) =>
  /^\d{4}-\d{2}-\d{2}$/.test(s) &&
  !Number.isNaN(Date.parse(`${s}T00:00:00Z`)) &&
  new Date(`${s}T00:00:00Z`).toISOString().slice(0, 10) === s;
/** `"12.5"` → 12500 milli (≤ 3 decimals), else null. */
function toMilli(s: string): number | null {
  const m = /^(\d{1,13})(?:\.(\d{1,3}))?$/.exec(s);
  if (!m) return null;
  const n = Number(m[1]) * 1000 + Number((m[2] ?? '').padEnd(3, '0'));
  return n <= LIMITS.readingMax ? n : null;
}
class ImportRollback extends Error {}

/**
 * 8.9.5 / BR-21-70: CSV of an `IMPORT_FILE`, all-or-nothing; rows applied per meter in date order with BR-21-63 … 65 (no photo rule). `row` in
 * errors is the 1-based data row (the header is not counted). `importRef` is the request's Idempotency-Key.
 */
export async function importReadings(
  ctx: Ctx,
  input: v.ReadingImportInput,
  importRef?: string | null,
): Promise<unknown> {
  const societyId = societyIdOf(ctx);
  const text = await vendorsPorts().files.readImport(ctx, input.fileId);
  if (text === null) throw new NotFoundError(ERR.fileNotFound, 'File not found');
  if (text === 'NOT_READY')
    throw new ConflictError(ERR.fileNotReady, 'The file is still being scanned. Try again in a minute.');
  const lines = text.replace(/^\uFEFF/, '').split(/\r?\n/);
  while (lines.length && !lines[lines.length - 1]!.trim()) lines.pop();
  if (
    csvFields(lines[0] ?? '')
      .join(',')
      .toLowerCase() !== IMPORT_HEADER.toLowerCase()
  )
    throw new UnprocessableError(ERR.importHeaderInvalid, `The first line must be ${IMPORT_HEADER}`);
  const data = lines.slice(1);
  if (data.length > LIMITS.importRowsMax)
    throw new UnprocessableError(ERR.importTooLarge, `At most ${LIMITS.importRowsMax} rows per file`);
  const errors: { row: number; code: string; message: string }[] = [];
  const parsed: {
    row: number;
    i: number;
    meterCode: string;
    readingDate: string;
    readingMilli: number;
    note: string | null;
  }[] = [];
  data.forEach((line, k) => {
    const row = k + 1;
    const [meterCode = '', readingDate = '', value = '', note = '', ...extra] = csvFields(line);
    const bad = (message: string) => {
      errors.push({ row, code: ERR.validationFailed, message });
    };
    if (extra.length) return bad('Too many columns');
    if (!meterCode) return bad('meterCode is required');
    if (!realDate(readingDate)) return bad('readingDate must be YYYY-MM-DD');
    const milli = toMilli(value);
    if (milli === null) return bad('readingValue must be a number with up to 3 decimals');
    if (note.length > LIMITS.noteMax) return bad(`note is longer than ${LIMITS.noteMax} characters`);
    parsed.push({
      row,
      i: row,
      meterCode: meterCode.toUpperCase(),
      readingDate,
      readingMilli: milli,
      note: note || null,
    });
  });
  const meters = parsed.length
    ? await UtilityMeter.findAll({
        where: { societyId, meterCode: [...new Set(parsed.map(p => p.meterCode))] },
        attributes: ['id', 'meterCode'],
      })
    : [];
  const idOf = new Map(meters.map(m => [m.meterCode, m.id]));
  const rows = parsed
    .filter(p => {
      if (idOf.has(p.meterCode)) return true;
      errors.push({ row: p.row, code: ERR.meterNotFound, message: `Meter ${p.meterCode} not found` });
      return false;
    })
    .map(p => ({ ...p, meterId: idOf.get(p.meterCode)! }))
    .sort(byMeterDate);
  const settings = await vendorsSettings(societyId);
  const today = todayOf(ctx);
  try {
    await vendorsTx(async t => {
      const locked = await lockMeters(
        societyId,
        rows.map(r => r.meterId),
        t,
        () => 'fileId',
      );
      for (const r of rows) {
        try {
          await inSavepoint(t, () =>
            insertReading(
              ctx,
              locked.get(r.meterId)!,
              {
                readingDate: r.readingDate,
                readingMilli: r.readingMilli,
                readingType: 'NORMAL',
                note: r.note,
              },
              { source: 'IMPORT', settings, today, importRef: importRef ?? null, audit: false },
              t,
            ),
          );
        } catch (err) {
          if (!(err instanceof AppError)) throw err;
          errors.push({ row: r.row, code: err.code, message: err.message });
        }
      }
      if (input.dryRun || errors.length) throw new ImportRollback();
      await auditVendors(ctx, t, {
        action: AUDIT.readingImported,
        entityType: ENTITY.reading,
        entityId: importRef ?? input.fileId,
        entityLabel: `Import of ${data.length} readings`,
        after: { fileId: input.fileId, rows: data.length, saved: rows.length, importRef: importRef ?? null },
      });
      queueMeterPm(t, ctx, [...locked.values()]);
    });
  } catch (err) {
    if (!(err instanceof ImportRollback)) throw err;
  }
  errors.sort((a, b) => a.row - b.row);
  const bad = new Set(errors.map(e => e.row)).size;
  if (!input.dryRun && errors.length)
    throw new UnprocessableError(
      ERR.importInvalid,
      `${bad} row${bad === 1 ? '' : 's'} cannot be imported. Nothing was saved.`,
      errors.map(e => ({ field: `rows[${e.row}]`, message: e.message, code: e.code, row: e.row })),
    );
  return { rows: data.length, valid: data.length - bad, errors, saved: input.dryRun ? 0 : data.length };
}

// ------------------------------------------------------------------ 8.9.6 resident view
const monthsBack = (today: string, months: number): string => {
  const [y, m] = today.split('-').map(Number) as [number, number];
  return new Date(Date.UTC(y, m - 1 - (months - 1), 1)).toISOString().slice(0, 10);
};
/** Median (half-up mean of the middle pair for an even count). */
const median = (xs: number[]): number => {
  const s = [...xs].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 ? s[mid]! : roundHalfUp(s[mid - 1]! + s[mid]!, 2);
};
/** 8.9.6: APPROVED consumption of the caller's flat by month, plus the anonymous society median (≥ 10 flats) of the latest month. */
export async function myConsumption(ctx: Ctx, q: v.MeReadingsQuery): Promise<unknown> {
  const societyId = societyIdOf(ctx);
  assertUnitAccess(ctx, q.unitId, ERR.unitNotFound);
  const unit = await Unit.findOne({
    where: { id: q.unitId, societyId, status: 'ACTIVE' },
    attributes: ['id', 'label'],
  });
  if (!unit) throw new NotFoundError(ERR.unitNotFound, 'Unit not found');
  const uom = q.meterType === 'WATER' ? 'KL' : q.meterType === 'GAS' ? 'SCM' : 'KWH';
  const today = todayOf(ctx);
  const rows = await selectRows<{ month: string; consumption: string | number; estimated: string | number }>(
    `SELECT DATE_FORMAT(r.readingDate, '%Y-%m') AS month, SUM(r.consumptionMilli) AS consumption, MAX(r.readingType = 'ESTIMATED') AS estimated
       FROM utility_readings r JOIN utility_meters m ON m.id = r.meterId
      WHERE r.societyId = :societyId AND m.unitId = :unitId AND m.scope = 'UNIT' AND m.meterType = :meterType
        AND r.status = 'APPROVED' AND r.readingDate >= :from AND r.readingDate <= :today
      GROUP BY month ORDER BY month`,
    { societyId, unitId: q.unitId, meterType: q.meterType, from: monthsBack(today, q.months), today },
  );
  const months = rows.map(r => ({
    month: r.month,
    consumptionMilli: Number(r.consumption),
    isEstimated: !!Number(r.estimated),
  }));
  let societyMedianMilli: number | null = null;
  const latest = months[months.length - 1]?.month;
  if (latest) {
    const per = await selectRows<{ unitId: number; consumption: string | number }>(
      `SELECT m.unitId, SUM(r.consumptionMilli) AS consumption
         FROM utility_readings r JOIN utility_meters m ON m.id = r.meterId
        WHERE r.societyId = :societyId AND m.scope = 'UNIT' AND m.isBillable = 1 AND m.meterType = :meterType AND r.status = 'APPROVED'
          AND DATE_FORMAT(r.readingDate, '%Y-%m') = :latest
        GROUP BY m.unitId`,
      { societyId, meterType: q.meterType, latest },
    );
    if (per.length >= LIMITS.medianMinFlats) societyMedianMilli = median(per.map(p => Number(p.consumption)));
  }
  // FE S14: hide the view when the flat has no billable meter of this type
  const hasBillableMeter =
    (await UtilityMeter.count({
      where: { societyId, unitId: unit.id, scope: 'UNIT', meterType: q.meterType, isBillable: true },
    })) > 0;
  return {
    unit: { id: unit.id, label: unit.label },
    meterType: q.meterType,
    uom,
    hasBillableMeter,
    months,
    societyMedianMilli,
  };
}

// ------------------------------------------------------------------ 8.10 module 11 hand-off
const days = (a: string, b: string) =>
  (Date.parse(`${b}T00:00:00Z`) - Date.parse(`${a}T00:00:00Z`)) / 86_400_000;
/** BR-21-69: approved consumption of billable UNIT meters in `[periodStart, periodEnd]`, by (meterType, unitId). Read-only. */
export async function forBilling(
  societyId: number,
  periodStart: string,
  periodEnd: string,
): Promise<BillingQuantity[]> {
  if (
    !realDate(periodStart) ||
    !realDate(periodEnd) ||
    periodStart > periodEnd ||
    days(periodStart, periodEnd) >= LIMITS.rangeDaysMax
  )
    throw new ValidationError([
      { field: 'periodEnd', message: 'Use a period of at most 366 days with start ≤ end' },
    ]);
  const rows = await selectRows<{
    id: number;
    meterId: number;
    meterType: BillableMeterType;
    unitId: number;
    consumptionMilli: number | string;
    readingType: string;
  }>(
    `SELECT r.id, r.meterId, m.meterType, m.unitId, r.consumptionMilli, r.readingType
       FROM utility_readings r JOIN utility_meters m ON m.id = r.meterId
      WHERE r.societyId = :societyId AND r.status = 'APPROVED' AND r.readingDate BETWEEN :periodStart AND :periodEnd
        AND m.scope = 'UNIT' AND m.isBillable = 1 AND m.meterType IN (:types)
      ORDER BY m.meterType, m.unitId, r.readingDate, r.id`,
    { societyId, periodStart, periodEnd, types: [...BILLABLE_METER_TYPES] },
  );
  const out = new Map<string, BillingQuantity>();
  for (const r of rows) {
    const key = `${r.meterType}:${r.unitId}`;
    const q = out.get(key) ?? {
      meterType: r.meterType,
      unitId: r.unitId,
      quantityMilli: 0n,
      readingIds: [],
      meterIds: [],
      isEstimated: false,
    };
    q.quantityMilli += BigInt(r.consumptionMilli);
    q.readingIds.push(r.id);
    if (!q.meterIds.includes(r.meterId)) q.meterIds.push(r.meterId);
    q.isEstimated ||= r.readingType === 'ESTIMATED';
    out.set(key, q);
  }
  return [...out.values()];
}
/** BR-21-61: the module 11 meter source of one type (`consumptionForPeriod` → `Map<unitId, …>`). Registered at boot for WATER, ELECTRICITY, GAS. */
export function billingMeterSource(meterType: BillableMeterType): MeterSource {
  return {
    async consumptionForPeriod(societyId, periodStart, periodEnd) {
      const m = new Map<number, MeterConsumption>();
      for (const q of await forBilling(societyId, periodStart, periodEnd))
        if (q.meterType === meterType)
          m.set(q.unitId, {
            quantityMilli: q.quantityMilli,
            readingIds: q.readingIds,
            isEstimated: q.isEstimated,
          });
      return m;
    },
  };
}
/** BR-21-68: module 11 marks APPROVED readings billed when it issues invoices (already billed ignored); one audit row with the count. */
export async function markBilled(
  ctx: Ctx | SystemCtx,
  readingIds: number[],
  billingRunRef: string,
  t: Transaction,
): Promise<number> {
  if (!readingIds.length) return 0;
  let societyId = ctx.society?.id;
  if (!societyId) {
    const first = await UtilityReading.findOne({
      where: { id: readingIds },
      attributes: ['societyId'],
      transaction: t,
    });
    if (!first) return 0;
    societyId = first.societyId;
  }
  const [n] = await UtilityReading.update(
    { billedAt: now(), billedRef: billingRunRef.slice(0, 40) },
    { where: { societyId, id: readingIds, status: 'APPROVED', billedAt: { [Op.is]: null } }, transaction: t },
  );
  if (n)
    await audit(
      ctx,
      {
        action: AUDIT.readingBilled,
        entityType: ENTITY.reading,
        entityId: billingRunRef.slice(0, 60),
        after: { count: n, billingRunRef },
        societyId,
      },
      t,
    );
  return n;
}

// ------------------------------------------------------------------ 8.11 work app
/** 8.11 `utilityReadings.recordForWorker`: 8.9.2 for one reading, source MANUAL, recordedBy = caller; staff only (vendor users → 403). */
export async function recordForWorker(
  ctx: Ctx,
  input: { meterId: number; readingMilli: number; readingDate: string; fileIds?: number[]; note?: string },
  t: Transaction,
): Promise<{ readingId: number; status: 'RECORDED' }> {
  if (ctx.actorRoleKey === VENDOR_ROLE_KEY)
    throw new ForbiddenError('PERMISSION_DENIED', 'Only staff can record meter readings');
  if (!realDate(input.readingDate))
    throw new ValidationError([{ field: 'readingDate', message: 'Use YYYY-MM-DD' }]);
  if (
    !Number.isInteger(input.readingMilli) ||
    input.readingMilli < 0 ||
    input.readingMilli > LIMITS.readingMax
  )
    throw new ValidationError([{ field: 'readingMilli', message: 'Not a valid reading' }]);
  if ((input.note?.length ?? 0) > LIMITS.noteMax)
    throw new ValidationError([{ field: 'note', message: 'Too long' }]);
  const [photo, ...rest] = input.fileIds ?? [];
  if (rest.length) throw new ValidationError([{ field: 'fileIds', message: 'One photo per reading' }]);
  const societyId = societyIdOf(ctx);
  const meter = await lockRow(UtilityMeter, societyId, input.meterId, t, meterNotFound);
  const { reading } = await insertReading(
    ctx,
    meter,
    {
      readingDate: input.readingDate,
      readingMilli: input.readingMilli,
      photoFileId: photo ?? null,
      note: input.note ?? null,
    },
    {
      source: 'MANUAL',
      settings: await vendorsSettings(societyId),
      today: todayOf(ctx),
      field: n => (n === 'photoFileId' ? 'fileIds' : n),
    },
    t,
  );
  queueMeterPm(t, ctx, [meter]);
  return { readingId: reading.id, status: 'RECORDED' };
}
