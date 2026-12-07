import { Op, type Transaction } from 'sequelize';
import { UtilityMeter, UtilityReading } from '../../models';
import { now } from '../../lib/clock';
import { logger } from '../../lib/logger';
import { enqueueAfterCommit } from '../../lib/queue';
import type { Ctx } from '../../types/context';
import { AppError, ValidationError } from '../../utils/errors';
import { notify } from '../communication/communication.public';
import { usersWithPermission } from '../access-control/access-control.public';
import {
  AUDIT,
  ENTITY,
  ERR,
  FILE_PURPOSE,
  JOBS,
  NOTIFY,
  PERM,
  PM_METER_TYPES,
  READING_LIVE,
  VENDORS_QUEUE,
  type MeterScope,
  type ReadingFlag,
  type ReadingSource,
  type ReadingType,
} from './vendors.constants';
import { vendorsPorts } from './vendors.ports';
import { averageOfLast3, consumption, readingFlag } from './vendors.readings.rules';
import { evaluateMeterSchedules } from './vendors.schedules.service';
import { auditVendors, selectRows, snapshot } from './vendors.shared';
import type { VendorsSettings } from './vendors.types';

/**
 * Part 21.5 reading core shared by manual entry (8.9.2), import (8.9.5), meter replacement (8.8.3), the work app (8.11 `recordForWorker`) and
 * work order completion (meter PM): BR-21-63 order, BR-21-64 consumption, BR-21-65 flags, BR-21-66 photo. Callers lock the meter first
 * (lock order meter → reading) and pass their transaction.
 */

// ------------------------------------------------------------------ pure rules (BR-21-64, BR-21-65: `vendors.readings.rules.ts`)
/** BR-21-64 consumption; `null` = READING_DECREASED. */
export function consumptionOf(i: Parameters<typeof consumption>[0]): number | null {
  const r = consumption(i);
  return r.ok ? r.consumptionMilli : null;
}
export { averageOfLast3 };
/** BR-21-65 flag; `history` = earlier APPROVED consumptions, oldest first. */
export const flagOf = (i: {
  consumptionMilli: number;
  scope: MeterScope;
  history: number[];
  highFactor: string;
}): ReadingFlag =>
  readingFlag({
    consumptionMilli: i.consumptionMilli,
    scope: i.scope,
    approvedConsumptions: i.history,
    highFactor: i.highFactor,
  });

// ------------------------------------------------------------------ errors with the item field (8.9.2 `readings[3].readingMilli`)
const fieldErr = (status: number, code: string, message: string, field?: string): AppError =>
  new AppError(status, code, message, field ? [{ field, message }] : undefined);
export const outOfOrder = (
  field?: string,
  message = 'The reading date must be after the latest reading and not in the future',
) => fieldErr(409, ERR.readingOutOfOrder, message, field);
export const decreased = (field?: string) =>
  fieldErr(
    422,
    ERR.readingDecreased,
    'The reading is lower than the previous one. Use RESET for a rollover or a new meter',
    field,
  );

// ------------------------------------------------------------------ reads
/** Latest live (RECORDED or APPROVED) reading of a meter. */
export const latestLive = (meterId: number, t?: Transaction): Promise<UtilityReading | null> =>
  UtilityReading.findOne({
    where: { meterId, status: [...READING_LIVE] },
    order: [
      ['readingDate', 'DESC'],
      ['id', 'DESC'],
    ],
    transaction: t,
  });
/** Consumptions of the last 3 APPROVED NORMAL readings dated before `beforeDate`, oldest first (BR-21-65; README 3.7). */
export async function approvedHistory(
  meterId: number,
  beforeDate: string | null,
  t?: Transaction,
): Promise<number[]> {
  const rows = await UtilityReading.findAll({
    attributes: ['consumptionMilli'],
    where: {
      meterId,
      status: 'APPROVED',
      readingType: 'NORMAL',
      ...(beforeDate ? { readingDate: { [Op.lt]: beforeDate } } : {}),
    },
    order: [
      ['readingDate', 'DESC'],
      ['id', 'DESC'],
    ],
    limit: 3,
    transaction: t,
  });
  return rows.map(r => Number(r.consumptionMilli)).reverse();
}
/** Moves `lastReadingMilli` / `lastReadingDate` of the meter to its latest live reading (delete, reject, void, record). */
export async function refreshMeterLast(meter: UtilityMeter, t: Transaction): Promise<void> {
  const last = await latestLive(meter.id, t);
  await meter.update(
    {
      lastReadingMilli: last ? Number(last.readingMilli) : null,
      lastReadingDate: last ? last.readingDate : null,
    },
    { transaction: t },
  );
}

// ------------------------------------------------------------------ insert
export interface ReadingWrite {
  readingDate: string;
  readAt?: Date;
  readingMilli: number;
  readingType?: ReadingType;
  consumptionMilli?: number | null;
  resetReason?: string | null;
  photoFileId?: number | null;
  note?: string | null;
}
export interface ReadingWriteOpts {
  source: ReadingSource;
  settings: VendorsSettings;
  today: string;
  /** Error field of an input field (`readings[3].readingMilli`, `rows[17].readingValue`). */
  field?: (name: string) => string;
  importRef?: string | null;
  workOrderId?: number | null;
  /** Meter replacement's final reading: the photo rule does not apply. */
  photoExempt?: boolean;
  /** Imports write one summary audit row instead (8.9.5). */
  audit?: boolean;
}
/** BR-21-63 … 66 on a meter locked by the caller; inserts the reading, links the photo, moves the meter's last reading, audits. */
export async function insertReading(
  ctx: Ctx,
  meter: UtilityMeter,
  input: ReadingWrite,
  o: ReadingWriteOpts,
  t: Transaction,
): Promise<{ reading: UtilityReading; previousReadingMilli: number }> {
  const f = (n: string) => (o.field ? o.field(n) : n);
  if (meter.status !== 'ACTIVE' && meter.status !== 'FAULTY')
    throw fieldErr(
      409,
      ERR.invalidState,
      `Meter ${meter.meterCode} is ${meter.status.toLowerCase()}`,
      f('meterId'),
    );
  if (input.readingDate > o.today)
    throw outOfOrder(f('readingDate'), 'The reading date cannot be in the future');
  const readAt = input.readAt ?? now();
  if (readAt.getTime() > now().getTime() + 60_000)
    throw new ValidationError([{ field: f('readAt'), message: 'Cannot be in the future' }]);
  const latest = await latestLive(meter.id, t);
  if (latest && input.readingDate <= latest.readingDate) throw outOfOrder(f('readingDate'));
  const previousReadingMilli = latest ? Number(latest.readingMilli) : Number(meter.initialReadingMilli);
  const readingType = input.readingType ?? 'NORMAL';
  if (readingType === 'RESET' && (input.consumptionMilli == null || !input.resetReason))
    throw new ValidationError([
      { field: f('resetReason'), message: 'RESET needs consumptionMilli and resetReason' },
    ]);
  const consumptionMilli = consumptionOf({
    readingType,
    readingMilli: input.readingMilli,
    previousMilli: previousReadingMilli,
    multiplier: String(meter.multiplier),
    resetConsumptionMilli: input.consumptionMilli,
  });
  if (consumptionMilli === null) throw decreased(f('readingMilli'));
  if (
    o.source === 'MANUAL' &&
    !o.photoExempt &&
    meter.isBillable &&
    o.settings.readingPhotoRequired &&
    !input.photoFileId
  )
    throw fieldErr(422, ERR.readingPhotoRequired, 'Add a photo of the meter', f('photoFileId'));
  const flag = flagOf({
    consumptionMilli,
    scope: meter.scope,
    history: await approvedHistory(meter.id, input.readingDate, t),
    highFactor: o.settings.highConsumptionFactor,
  });
  const userId = ctx.user?.id ?? null;
  const reading = await UtilityReading.create(
    {
      societyId: meter.societyId,
      meterId: meter.id,
      readingDate: input.readingDate,
      readAt,
      readingMilli: input.readingMilli,
      consumptionMilli,
      previousReadingId: latest?.id ?? null,
      readingType,
      source: o.source,
      photoFileId: input.photoFileId ?? null,
      flag,
      status: 'RECORDED',
      note: input.note ?? null,
      resetReason: readingType === 'RESET' ? (input.resetReason ?? null) : null,
      workOrderId: o.workOrderId ?? null,
      importRef: o.importRef ?? null,
      createdBy: userId,
      updatedBy: userId,
    },
    { transaction: t },
  );
  if (input.photoFileId)
    await vendorsPorts().files.link(
      ctx,
      [input.photoFileId],
      'utility_reading',
      reading.id,
      FILE_PURPOSE.workPhoto as never,
      t,
      f('photoFileId'),
    );
  await meter.update(
    { lastReadingMilli: input.readingMilli, lastReadingDate: input.readingDate },
    { transaction: t },
  );
  if (o.audit !== false)
    await auditVendors(ctx, t, {
      action: AUDIT.readingRecorded,
      entityType: ENTITY.reading,
      entityId: reading.id,
      entityLabel: `${meter.meterCode} ${input.readingDate}`,
      after: snapshot(reading),
    });
  return { reading, previousReadingMilli };
}

// ------------------------------------------------------------------ meter-triggered PM (BR-21-55, 8.9.2 "after commit")
/** After commit: `vendors:pm-generate` with `{ societyId, meterIds }` for the PM-capable meters among those that got readings. */
export function queueMeterPm(
  t: Transaction,
  ctx: Ctx,
  meters: { id: number; meterType: string; societyId: number }[],
): void {
  const pm = meters.filter(m => (PM_METER_TYPES as readonly string[]).includes(m.meterType));
  if (!pm.length) return;
  const meterIds = [...new Set(pm.map(m => m.id))].sort((a, b) => a - b);
  enqueueAfterCommit(t, VENDORS_QUEUE, JOBS.pmGenerate, {
    societyId: pm[0]!.societyId,
    meterIds,
    requestId: ctx.requestId,
  });
}
/** `vendors:pm-generate` payload with `meterIds` (on demand after readings): the job processor dispatches here. */
export async function runMeterPm(data: Record<string, unknown>): Promise<unknown> {
  const societyId = Number(data.societyId);
  const meterIds = (Array.isArray(data.meterIds) ? data.meterIds : []).map(Number).filter(n => n > 0);
  if (!societyId || !meterIds.length) return { skipped: 'no meters' };
  return evaluateMeterSchedules(societyId, meterIds, {
    requestId: typeof data.requestId === 'string' ? data.requestId : undefined,
  });
}

// ------------------------------------------------------------------ `vendors.readings_flagged` daily digest (README open question 5)
/** Daily (from `pm-generate`'s 05:00 run): HIGH / ZERO readings awaiting approval → users with `vendors.assets.edit`. Never throws. */
export async function sendReadingsFlaggedDigest(
  societyId: number,
): Promise<{ high: number; zero: number; sent: number }> {
  const [c] = await selectRows<{ high: number | string | null; zero: number | string | null }>(
    `SELECT SUM(flag = 'HIGH') AS high, SUM(flag = 'ZERO') AS zero FROM utility_readings
      WHERE societyId = :societyId AND status = 'RECORDED' AND flag <> 'NONE'`,
    { societyId },
  );
  const high = Number(c?.high ?? 0);
  const zero = Number(c?.zero ?? 0);
  if (!high && !zero) return { high, zero, sent: 0 };
  const users = await usersWithPermission(societyId, PERM.assetsEdit);
  if (!users.length) return { high, zero, sent: 0 };
  try {
    await notify(
      NOTIFY.readingsFlagged,
      users,
      { count: high + zero, highCount: high, zeroCount: zero },
      { societyId },
    );
  } catch (err) {
    logger.error({ err, societyId }, 'vendors readings_flagged digest failed');
    return { high, zero, sent: 0 };
  }
  return { high, zero, sent: users.length };
}
