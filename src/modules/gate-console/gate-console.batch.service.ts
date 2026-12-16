import { createHash } from 'node:crypto';
import { Op, QueryTypes, UniqueConstraintError } from 'sequelize';
import { OfflineSyncBatch, User, sequelize } from '../../models';
import type { BatchItemStatus, SyncResultSummaryItem } from '../../models/offline-sync-batch.model';
import { addMs, istDate, now } from '../../lib/clock';
import { logger } from '../../lib/logger';
import { emitToRoom } from '../../lib/realtime';
import { audit } from '../../utils/audit';
import { AppError, ConflictError, UnprocessableError } from '../../utils/errors';
import type { Ctx } from '../../types/context';
import { computeAccess } from '../access-control/access-control.public';
import { notify } from '../communication/communication.public';
import { entitlements } from '../subscriptions/subscriptions.public';
import { gateEvents, guardDevices, type GateEvent, type GateEventResult } from '../gate/gate.public';
import type { GateDeviceInfo } from '../gate/gate.middleware';
import { roomAdmin } from '../gate/gate.constants';
import { AUDIT, ENTITY, ERR, EVENT_RULES, LIMITS, NOTIFY, PERM, RT } from './gate-console.constants';
import type { BatchBody, BatchEventInput } from './gate-console.validation';

/**
 * `POST /gate/sync/batch` (spec 27 section 8.3, BR-27-35 to BR-27-41). Order: the route already ran session, device, entitlement and the
 * envelope schema; here `seq` order (422), the batch row (idempotency, in-progress, re-run), the items in array order each in its own
 * transaction, the status, then one transaction with the counts, `resultSummary` and the audit row, then realtime and notifications.
 */

export interface BatchItemResult {
  i: number;
  clientEventId: string;
  status: BatchItemStatus;
  entityType: string | null;
  entityId: number | null;
  code: string | null;
  message: string | null;
}
export interface BatchResponse {
  batchId: number;
  clientBatchId: string;
  status: 'COMPLETED' | 'PARTIAL' | 'FAILED';
  duplicate: boolean;
  attemptCount: number;
  counts: { applied: number; duplicate: number; conflict: number; rejected: number };
  results: BatchItemResult[];
  serverTime: string;
}

// ------------------------------------------------------------------ request hash (7.1)
const canon = (v: unknown): unknown =>
  Array.isArray(v)
    ? v.map(canon)
    : v && typeof v === 'object'
      ? Object.fromEntries(
          Object.keys(v as Record<string, unknown>)
            .filter(k => (v as Record<string, unknown>)[k] !== undefined)
            .sort()
            .map(k => [k, canon((v as Record<string, unknown>)[k])]),
        )
      : v;

/** SHA-256 hex of the canonical events (excludes `deviceSentAt`, `clockOffsetMs`, `appVersion`). */
export function requestHash(events: BatchEventInput[]): string {
  const rows = events.map(e => [
    e.seq,
    e.clientEventId,
    e.type,
    e.deviceRecordedAt,
    e.recordedByUserId ?? null,
    e.targetId ?? null,
    e.targetClientEventId ?? null,
    canon(e.payload),
  ]);
  return createHash('sha256').update(JSON.stringify(rows)).digest('hex');
}

/** BR-27-38: `seq` strictly increasing within the batch, else `422 BATCH_ORDER_INVALID`. */
export function assertSeqOrder(events: BatchEventInput[]): void {
  for (let i = 1; i < events.length; i += 1)
    if (events[i]!.seq <= events[i - 1]!.seq)
      throw new UnprocessableError(ERR.batchOrderInvalid, 'Event seq values must be strictly increasing', [
        { field: `events.${i}.seq`, message: 'Not greater than the previous seq' },
      ]);
}

const countsOf = (results: { status: BatchItemStatus }[]) => ({
  applied: results.filter(r => r.status === 'APPLIED').length,
  duplicate: results.filter(r => r.status === 'DUPLICATE').length,
  conflict: results.filter(r => r.status === 'CONFLICT').length,
  rejected: results.filter(r => r.status === 'REJECTED').length,
});

/** BR-27-39 */
export function batchStatus(
  eventCount: number,
  rejected: number,
  crashed = false,
): 'COMPLETED' | 'PARTIAL' | 'FAILED' {
  if (crashed || rejected >= eventCount) return 'FAILED';
  return rejected > 0 ? 'PARTIAL' : 'COMPLETED';
}

const storedResults = (row: OfflineSyncBatch): BatchItemResult[] =>
  (row.resultSummary ?? []).map(r => ({
    i: r.i,
    clientEventId: r.clientEventId,
    status: r.status,
    entityType: r.entityType,
    entityId: r.entityId,
    code: r.code,
    message: null,
  }));

const responseOf = (
  row: OfflineSyncBatch,
  results: BatchItemResult[],
  duplicate: boolean,
): BatchResponse => ({
  batchId: row.id,
  clientBatchId: row.clientBatchId,
  status: row.status as BatchResponse['status'],
  duplicate,
  attemptCount: row.attemptCount,
  counts: {
    applied: row.appliedCount,
    duplicate: row.duplicateCount,
    conflict: row.conflictCount,
    rejected: row.rejectedCount,
  },
  results,
  serverTime: now().toISOString(),
});

// ------------------------------------------------------------------ BR-27-35: the batch row
type Claim = { row: OfflineSyncBatch; duplicate: true } | { row: OfflineSyncBatch; duplicate: false };

async function claimBatch(ctx: Ctx, device: GateDeviceInfo, body: BatchBody, hash: string): Promise<Claim> {
  const societyId = device.societyId;
  const at = now();
  const seqs = body.events.map(e => e.seq);
  const times = body.events.map(e => Date.parse(e.deviceRecordedAt));
  const envelope = {
    appVersion: body.appVersion,
    schemaVersion: body.schemaVersion,
    deviceSentAt: new Date(body.deviceSentAt),
    clockOffsetMs: body.clockOffsetMs,
    recoveredFromQuarantine: body.recoveredFromQuarantine,
  };
  let row = await OfflineSyncBatch.findOne({ where: { societyId, clientBatchId: body.clientBatchId } });
  if (!row) {
    try {
      row = await OfflineSyncBatch.create({
        societyId,
        deviceId: device.id,
        clientBatchId: body.clientBatchId,
        requestHash: hash,
        status: 'PROCESSING',
        attemptCount: 1,
        ...envelope,
        eventCount: body.events.length,
        firstSeq: Math.min(...seqs),
        lastSeq: Math.max(...seqs),
        oldestEventAt: new Date(Math.min(...times)),
        newestEventAt: new Date(Math.max(...times)),
        receivedAt: at,
        processingStartedAt: at,
        completedAt: null,
        resultSummary: null,
        createdBy: ctx.user!.id,
        updatedBy: null,
      });
      return { row, duplicate: false };
    } catch (err) {
      if (!(err instanceof UniqueConstraintError)) throw err;
      row = await OfflineSyncBatch.findOne({ where: { societyId, clientBatchId: body.clientBatchId } });
      if (!row) throw err;
    }
  }
  if (row.requestHash !== hash || row.deviceId !== device.id)
    throw new ConflictError(ERR.batchPayloadMismatch, 'This batch id was already used with different events');
  if (row.status === 'COMPLETED' || row.status === 'PARTIAL') return { row, duplicate: true };
  const started = row.processingStartedAt?.getTime() ?? 0;
  if (row.status === 'PROCESSING' && at.getTime() - started < LIMITS.inProgressMs)
    throw new ConflictError(
      ERR.batchInProgress,
      'This batch is being processed. Try again in a few seconds.',
    );
  // FAILED, or PROCESSING for 60 seconds or more: run again (one claimer wins the conditional update)
  const [n] = await OfflineSyncBatch.update(
    {
      status: 'PROCESSING',
      attemptCount: Math.min(row.attemptCount + 1, LIMITS.maxAttempts),
      processingStartedAt: at,
      completedAt: null,
      appliedCount: 0,
      duplicateCount: 0,
      conflictCount: 0,
      rejectedCount: 0,
      ...envelope,
      updatedBy: ctx.user!.id,
    },
    { where: { id: row.id, status: row.status, processingStartedAt: row.processingStartedAt } },
  );
  if (!n)
    throw new ConflictError(
      ERR.batchInProgress,
      'This batch is being processed. Try again in a few seconds.',
    );
  await row.reload();
  return { row, duplicate: false };
}

// ------------------------------------------------------------------ BR-27-36, 37: one item
interface Actor {
  ctx: Ctx;
  permissions: Set<string>;
}

/** BR-27-37: the relief guard's context, or null when not an eligible guard with a PIN on this device. */
async function reliefActor(ctx: Ctx, device: GateDeviceInfo, userId: number): Promise<Actor | null> {
  const societyId = device.societyId;
  if (!(await guardDevices.hasGuardPin(societyId, device.id, userId))) return null;
  const access = await computeAccess(societyId, userId);
  if (access.status !== 'ACTIVE' || access.roleScope !== 'gate') return null;
  const u = await User.findByPk(userId, {
    attributes: ['id', 'name', 'mobile', 'email', 'platformRoleId', 'status'],
  });
  if (!u || u.status !== 'ACTIVE') return null;
  const permissions = new Set(access.permissions);
  return {
    permissions,
    ctx: {
      ...ctx,
      user: {
        id: u.id!,
        name: u.name,
        mobile: u.mobile,
        email: u.email,
        platformRoleId: u.platformRoleId,
        status: u.status,
      },
      permissions,
      actorRoleKey: access.roleKey ?? 'guard',
      relayedBy: ctx.user!.id,
    },
  };
}

/** TARGET_REJECTED across batches: the latest result of `clientEventId` among this device's batches is REJECTED. */
async function rejectedEarlier(deviceId: number, clientEventId: string): Promise<boolean> {
  const rows = await sequelize.query<{ s: string | null }>(
    `SELECT JSON_UNQUOTE(JSON_EXTRACT(resultSummary, REPLACE(JSON_UNQUOTE(JSON_SEARCH(resultSummary, 'one', :ce, NULL, '$[*].clientEventId')), '.clientEventId', '.status'))) AS s
       FROM offline_sync_batches
      WHERE deviceId = :deviceId AND receivedAt >= :since AND JSON_SEARCH(resultSummary, 'one', :ce, NULL, '$[*].clientEventId') IS NOT NULL
      ORDER BY receivedAt DESC, id DESC LIMIT 1`,
    {
      replacements: { deviceId, ce: clientEventId, since: addMs(now(), -LIMITS.retentionDays * 86_400_000) },
      type: QueryTypes.SELECT,
    },
  );
  return rows[0]?.s === 'REJECTED';
}

const rejected = (e: BatchEventInput, i: number, code: string, message: string): BatchItemResult => ({
  i,
  clientEventId: e.clientEventId,
  status: 'REJECTED',
  entityType: null,
  entityId: null,
  code,
  message,
});

// ------------------------------------------------------------------ the route body
export async function receiveBatch(
  ctx: Ctx,
  device: GateDeviceInfo,
  body: BatchBody,
): Promise<BatchResponse> {
  assertSeqOrder(body.events);
  const hash = requestHash(body.events);
  const claim = await claimBatch(ctx, device, body, hash);
  const row = claim.row;
  if (claim.duplicate) return responseOf(row, storedResults(row), true);

  const societyId = device.societyId;
  const site = { deviceId: device.id, gateNodeId: device.gateNodeId };
  // D19: every event applied here came from the tablet outbox, so module 17 treats it as offline for the photo rule
  const batchCtx: Ctx = { ...ctx, viaSyncBatch: true };
  const session: Actor = { ctx: batchCtx, permissions: ctx.permissions ?? new Set() };
  const actors = new Map<number, Actor | null>();
  const features = new Map<string, boolean>();
  const inBatch = new Map<string, BatchItemStatus>();
  const results: BatchItemResult[] = [];
  const types: string[] = [];
  let crash: unknown = null;

  for (const [i, e] of body.events.entries()) {
    try {
      results.push(await processItem(i, e));
    } catch (err) {
      crash = err;
      break;
    }
    inBatch.set(e.clientEventId, results[i]!.status);
    types.push(e.type);
  }

  async function processItem(i: number, e: BatchEventInput): Promise<BatchItemResult> {
    let actor = session;
    if (e.recordedByUserId !== undefined && e.recordedByUserId !== ctx.user!.id) {
      if (!actors.has(e.recordedByUserId))
        actors.set(e.recordedByUserId, await reliefActor(batchCtx, device, e.recordedByUserId));
      const relief = actors.get(e.recordedByUserId);
      if (!relief)
        return rejected(
          e,
          i,
          ERR.actorNotAllowed,
          'The recording guard has no PIN on this device or is not an active guard',
        );
      actor = relief;
    }
    const rule = EVENT_RULES[e.type];
    if (!actor.permissions.has(rule.permission))
      return rejected(e, i, ERR.permissionDenied, `The guard lacks ${rule.permission}`);
    if (rule.entitlement) {
      if (!features.has(rule.entitlement))
        features.set(rule.entitlement, await entitlements.isFeatureOn(societyId, rule.entitlement as never));
      if (!features.get(rule.entitlement))
        return rejected(e, i, ERR.featureNotInPlan, 'The society plan does not include this feature');
    }
    if (e.targetClientEventId) {
      const prior = inBatch.get(e.targetClientEventId);
      if (
        prior === 'REJECTED' ||
        (prior === undefined && (await rejectedEarlier(device.id, e.targetClientEventId)))
      )
        return rejected(e, i, ERR.targetRejected, 'The event this one acts on was rejected');
    }
    const event: GateEvent = {
      clientEventId: e.clientEventId,
      type: e.type,
      deviceRecordedAt: e.deviceRecordedAt,
      payload: e.payload,
      ...(e.targetId !== undefined ? { targetId: e.targetId } : {}),
      ...(e.targetClientEventId !== undefined ? { targetClientEventId: e.targetClientEventId } : {}),
    };
    const r: GateEventResult = await sequelize.transaction(t => gateEvents.apply(actor.ctx, event, t, site));
    return {
      i,
      clientEventId: e.clientEventId,
      status: r.status,
      entityType: r.entityType ?? null,
      entityId: r.entityId ?? null,
      code: r.code ?? null,
      message: r.message ?? null,
    };
  }

  const c = countsOf(results);
  const status = batchStatus(body.events.length, c.rejected, crash !== null);
  const summary: SyncResultSummaryItem[] = results.map((r, k) => ({
    i: r.i,
    clientEventId: r.clientEventId,
    type: types[k] ?? body.events[r.i]!.type,
    status: r.status,
    entityType: r.entityType,
    entityId: r.entityId,
    code: r.code,
  }));
  const done = await finishBatch(ctx, device, row, status, c, summary);
  if (crash) {
    logger.error({ err: crash, batchId: row.id }, 'gate sync batch failed');
    throw crash instanceof AppError
      ? crash
      : new AppError(500, 'INTERNAL_ERROR', 'The batch could not be processed');
  }
  return responseOf(done, results, false);
}

/** BR-27-39, 41: counts, summary and audit in one transaction; realtime and notifications after commit. */
async function finishBatch(
  ctx: Ctx,
  device: GateDeviceInfo,
  row: OfflineSyncBatch,
  status: 'COMPLETED' | 'PARTIAL' | 'FAILED',
  c: ReturnType<typeof countsOf>,
  summary: SyncResultSummaryItem[],
): Promise<OfflineSyncBatch> {
  const societyId = device.societyId;
  return sequelize.transaction(async t => {
    row.set({
      status,
      appliedCount: c.applied,
      duplicateCount: c.duplicate,
      conflictCount: c.conflict,
      rejectedCount: c.rejected,
      resultSummary: summary,
      completedAt: now(),
    });
    await row.save({ transaction: t });
    await audit(
      ctx,
      {
        action: AUDIT.batchReceived,
        entityType: ENTITY.batch,
        entityId: row.id,
        societyId,
        after: {
          status,
          attemptCount: row.attemptCount,
          eventCount: row.eventCount,
          appliedCount: c.applied,
          duplicateCount: c.duplicate,
          conflictCount: c.conflict,
          rejectedCount: c.rejected,
        },
      },
      t,
    );
    t.afterCommit(async () => {
      emitToRoom(roomAdmin(societyId), RT.syncCompleted, {
        batchId: row.id,
        deviceId: device.id,
        status,
        eventCount: row.eventCount,
        rejectedCount: c.rejected,
        conflictCount: c.conflict,
      });
      const recipients = [{ permission: PERM.guardsEdit }];
      const send = (key: string, data: Record<string, unknown>, dedupeKey: string) =>
        notify(key, recipients, data, {
          societyId,
          dedupeKey,
          sourceType: ENTITY.batch,
          sourceId: row.id,
        }).catch((err: unknown) => logger.error({ err, key }, 'gate-console notify failed'));
      if (c.rejected > 0) {
        const codes = [...new Set(summary.filter(s => s.status === 'REJECTED' && s.code).map(s => s.code!))];
        await send(
          NOTIFY.syncRejected,
          {
            batchId: row.id,
            deviceName: device.name,
            rejectedCount: c.rejected,
            codes: codes.slice(0, 3).join(', '),
          },
          `sync:${row.id}`,
        );
      }
      const offsetMinutes = Math.round(Math.abs(row.clockOffsetMs) / 60_000);
      if (Math.abs(row.clockOffsetMs) > LIMITS.clockWrongMinutes * 60_000)
        await send(
          NOTIFY.deviceClockWrong,
          { deviceId: device.id, deviceName: device.name, offsetMinutes },
          `clock:${device.id}:${istDate()}`,
        );
    });
    return row;
  });
}

/** 9.1 `gate:sync-stale-sweep`: PROCESSING batches started more than 15 minutes ago become FAILED (no audit). */
export async function sweepStaleBatches(societyIds?: number[]): Promise<number> {
  const cutoff = addMs(now(), -LIMITS.staleMinutes * 60_000);
  const [n] = await OfflineSyncBatch.update(
    { status: 'FAILED', completedAt: now() },
    {
      where: {
        status: 'PROCESSING',
        processingStartedAt: { [Op.lt]: cutoff },
        ...(societyIds ? { societyId: { [Op.in]: societyIds } } : {}),
      },
    },
  );
  return n;
}
