import { createHash } from 'node:crypto';
import type { Model, ModelStatic, Transaction } from 'sequelize';
import { Delivery, KeyRegisterEntry, SosAlert, VisitorEntry, sequelize } from '../../models';
import { REDACT_KEY } from '../../lib/logger';
import { now } from '../../lib/clock';
import { AppError } from '../../utils/errors';
import type { Ctx } from '../../types/context';
import { AUDIT, ENTITY, ERR, LIMITS, type GateEventType } from './gate.constants';
import { collectDelivery, receiveDelivery, returnDelivery } from './gate.deliveries.core';
import { createIncident } from './gate.incidents.core';
import { keyIssueHandler, keyReturnHandler } from './gate.keys.service';
import { admitPass } from './gate.passes.core';
import { patrolScanEvent } from './gate.patrol.service';
import { actionReplayOf, isDeferred, notFound, withEventHash, type PriorAction } from './gate.shared';
import { acknowledgeSos, raiseSos, resolveSos } from './gate.sos.core';
import type { GateEvent, GateEventResult, GateSite } from './gate.types';
import { gateVisitorEventHandlers as gv } from './gate.gatevisitors.events';
import { gateSafetyEventHandlers as gs } from './gate.safety.events';
import {
  cancelEntry,
  checkInEntry,
  createWalkIn,
  exitEntry,
  recordGuardDecision,
} from './gate.visitors.core';

/**
 * 8.12.3 `gateEvents.apply`: module 27's batch sync calls it for each queued item, in device order, each in its own transaction `t`. A handler returns
 * the entity and whether the row is a replay or carries a `syncConflict`; errors become `REJECTED` with the online error code (module 27 never retries
 * them). Handlers are registered per event type: the foundation registers visitor, pass, delivery, SOS and incident events; 17.1 registers
 * `PATROL_SCAN` and 17.4 `KEY_ISSUE` / `KEY_RETURN` (one `registerGateEventHandler` line each). Parts may replace a foundation handler with one that
 * validates the payload with their route's Zod schema.
 */
export interface GateEventHandlerResult {
  entityType: string;
  entityId: number | null;
  duplicate?: boolean;
  conflict?: boolean;
}
export type GateEventHandler = (
  ctx: Ctx,
  site: GateSite,
  event: GateEvent & { targetId?: number },
  t: Transaction,
) => Promise<GateEventHandlerResult | ReturnType<typeof import('./gate.shared').deferFail>>;

const handlers = new Map<GateEventType, GateEventHandler>();
export function registerGateEventHandler(type: GateEventType, fn: GateEventHandler): void {
  handlers.set(type, fn);
}
export const gateEventHandlers = (): ReadonlyMap<GateEventType, GateEventHandler> => handlers;

const p = <T = Record<string, unknown>>(e: GateEvent) =>
  ({ ...e.payload, clientEventId: e.clientEventId, deviceRecordedAt: e.deviceRecordedAt }) as unknown as T;

/** The entry an action refers to: `targetId`, or the entry created offline in the same batch (`targetClientEventId`). */
async function entryTarget(ctx: Ctx, e: GateEvent, t: Transaction): Promise<number> {
  if (e.targetId) return e.targetId;
  if (e.targetClientEventId) {
    const row = await VisitorEntry.findOne({
      where: { societyId: ctx.society!.id, clientEventId: e.targetClientEventId },
      attributes: ['id'],
      transaction: t,
    });
    if (row) return row.id;
  }
  throw notFound(ERR.entryNotFound, 'Visitor entry');
}

export function registerFoundationEventHandlers(): void {
  registerGateEventHandler('VISITOR_ENTRY_CREATE', async (ctx, site, e, t) => {
    const r = await createWalkIn(ctx, site, p(e), t);
    if (isDeferred(r)) return r;
    return {
      entityType: ENTITY.visitorEntry,
      entityId: r.entries[0]?.id ?? null,
      duplicate: r.duplicate,
      conflict: r.entries.some(x => x.syncConflict),
    };
  });
  registerGateEventHandler('VISITOR_ENTRY_DECISION', async (ctx, site, e, t) => {
    const d = await recordGuardDecision(ctx, site, await entryTarget(ctx, e, t), p(e), t);
    return { entityType: ENTITY.visitorEntry, entityId: d.id };
  });
  registerGateEventHandler('VISITOR_ENTRY_CHECK_IN', async (ctx, site, e, t) => {
    const d = await checkInEntry(ctx, site, await entryTarget(ctx, e, t), p(e), t);
    return { entityType: ENTITY.visitorEntry, entityId: d.id };
  });
  registerGateEventHandler('VISITOR_ENTRY_EXIT', async (ctx, site, e, t) => {
    const d = await exitEntry(ctx, site, await entryTarget(ctx, e, t), p(e), t);
    return { entityType: ENTITY.visitorEntry, entityId: d.id, conflict: d.syncConflict === 'EXIT_DUPLICATE' };
  });
  registerGateEventHandler('VISITOR_ENTRY_CANCEL', async (ctx, site, e, t) => {
    const d = await cancelEntry(ctx, site, await entryTarget(ctx, e, t), p(e), t);
    return { entityType: ENTITY.visitorEntry, entityId: d.id };
  });
  registerGateEventHandler('PASS_ADMIT', async (ctx, site, e, t) => {
    const r = await admitPass(ctx, site, p(e), t);
    if (isDeferred(r)) return r;
    return {
      entityType: ENTITY.visitorEntry,
      entityId: r.entry.id,
      duplicate: r.duplicate,
      conflict: r.entry.syncConflict === 'PASS_OVERUSED' || r.entry.syncConflict === 'PASS_CANCELLED',
    };
  });
  registerGateEventHandler('DELIVERY_RECEIVE', async (ctx, site, e, t) => {
    const r = await receiveDelivery(ctx, site, p(e), t);
    return { entityType: ENTITY.delivery, entityId: r.id, duplicate: r.duplicate };
  });
  registerGateEventHandler('DELIVERY_COLLECT', async (ctx, site, e, t) => {
    if (!e.targetId) throw notFound(ERR.deliveryNotFound, 'Delivery');
    const r = await collectDelivery(ctx, site, e.targetId, p(e), t);
    if (isDeferred(r)) return r;
    return { entityType: ENTITY.delivery, entityId: r.id };
  });
  registerGateEventHandler('DELIVERY_RETURN', async (ctx, _site, e, t) => {
    if (!e.targetId) throw notFound(ERR.deliveryNotFound, 'Delivery');
    const r = await returnDelivery(ctx, e.targetId, p(e), t);
    return { entityType: ENTITY.delivery, entityId: r.id };
  });
  registerGateEventHandler('INCIDENT_CREATE', async (ctx, _site, e, t) => {
    const r = await createIncident(ctx, p(e), { source: 'GUARD' }, t);
    return { entityType: ENTITY.incident, entityId: r.incident.id, duplicate: r.duplicate };
  });
  registerGateEventHandler('SOS_RAISE', async (ctx, site, e, t) => {
    const r = await raiseSos(ctx, { via: 'GATE', site }, p(e), t);
    return { entityType: ENTITY.sos, entityId: r.id, duplicate: r.duplicate };
  });
  registerGateEventHandler('SOS_ACK', async (ctx, _site, e, t) => {
    if (!e.targetId) throw notFound(ERR.sosNotFound, 'SOS');
    const r = await acknowledgeSos(ctx, e.targetId, t, { clientEventId: e.clientEventId });
    return { entityType: ENTITY.sos, entityId: r.id };
  });
  registerGateEventHandler('SOS_RESOLVE', async (ctx, _site, e, t) => {
    if (!e.targetId) throw notFound(ERR.sosNotFound, 'SOS');
    const r = await resolveSos(ctx, e.targetId, p(e), t);
    return { entityType: ENTITY.sos, entityId: r.id };
  });
  // 17.2: the visitor, pass and delivery events validate their payload with the online route's Zod schema (replace the handlers above)
  registerGateEventHandler('VISITOR_ENTRY_CREATE', gv.VISITOR_ENTRY_CREATE);
  registerGateEventHandler('VISITOR_ENTRY_DECISION', gv.VISITOR_ENTRY_DECISION);
  registerGateEventHandler('VISITOR_ENTRY_CHECK_IN', gv.VISITOR_ENTRY_CHECK_IN);
  registerGateEventHandler('VISITOR_ENTRY_EXIT', gv.VISITOR_ENTRY_EXIT);
  registerGateEventHandler('VISITOR_ENTRY_CANCEL', gv.VISITOR_ENTRY_CANCEL);
  registerGateEventHandler('PASS_ADMIT', gv.PASS_ADMIT);
  registerGateEventHandler('DELIVERY_RECEIVE', gv.DELIVERY_RECEIVE);
  registerGateEventHandler('DELIVERY_COLLECT', gv.DELIVERY_COLLECT);
  registerGateEventHandler('DELIVERY_RETURN', gv.DELIVERY_RETURN);
  registerGateEventHandler('PATROL_SCAN', patrolScanEvent); // 17.1
  registerGateEventHandler('KEY_ISSUE', keyIssueHandler); // part 17.4
  registerGateEventHandler('KEY_RETURN', keyReturnHandler); // part 17.4
  // 27.6: the safety events validate their payload with the online route's Zod schema; SOS actions resolve `targetClientEventId`
  registerGateEventHandler('SOS_RAISE', gs.SOS_RAISE);
  registerGateEventHandler('SOS_ACK', gs.SOS_ACK);
  registerGateEventHandler('SOS_RESOLVE', gs.SOS_RESOLVE);
  registerGateEventHandler('INCIDENT_CREATE', gs.INCIDENT_CREATE);
}

/**
 * BR-17-57 for actions: the audit action that stores the event's `clientEventId`. Create events (walk-in, admit, receive, incident, SOS raise, key
 * issue, patrol scan) find their replay through their own row (`replayOf`) and are not listed.
 */
const ACTION_AUDIT: Partial<Record<GateEventType, string>> = {
  VISITOR_ENTRY_DECISION: AUDIT.entryDecided,
  VISITOR_ENTRY_CHECK_IN: AUDIT.entryCheckedIn,
  VISITOR_ENTRY_EXIT: AUDIT.entryExited,
  VISITOR_ENTRY_CANCEL: AUDIT.entryCancelled,
  DELIVERY_COLLECT: AUDIT.deliveryCollected,
  DELIVERY_RETURN: AUDIT.deliveryReturned,
  SOS_ACK: AUDIT.sosAcknowledged,
  SOS_RESOLVE: AUDIT.sosResolved,
  KEY_RETURN: AUDIT.keyReturned,
};

/** The row each action event changes (the handler locks it first) and whether the event may name it by `targetClientEventId`. */
const ACTION_TARGET: Partial<Record<GateEventType, { model: ModelStatic<Model>; byClientEventId: boolean }>> =
  {
    VISITOR_ENTRY_DECISION: { model: VisitorEntry, byClientEventId: true },
    VISITOR_ENTRY_CHECK_IN: { model: VisitorEntry, byClientEventId: true },
    VISITOR_ENTRY_EXIT: { model: VisitorEntry, byClientEventId: true },
    VISITOR_ENTRY_CANCEL: { model: VisitorEntry, byClientEventId: true },
    DELIVERY_COLLECT: { model: Delivery, byClientEventId: true },
    DELIVERY_RETURN: { model: Delivery, byClientEventId: true },
    SOS_ACK: { model: SosAlert, byClientEventId: true },
    SOS_RESOLVE: { model: SosAlert, byClientEventId: true },
    KEY_RETURN: { model: KeyRegisterEntry, byClientEventId: true },
  };

/** Margin over the 72-hour offline cutoff for the replay lookup: the first copy may have been applied with a device clock running fast. */
const REPLAY_MARGIN_HOURS = 24;

/**
 * BR-17-57: hash of the meaningful payload (keys sorted, secret-like keys such as a delivery `code` left out), stored with the action's audit row.
 */
export function payloadHash(payload: Record<string, unknown> | undefined): string {
  const canon = (v: unknown): unknown =>
    Array.isArray(v)
      ? v.map(canon)
      : v && typeof v === 'object'
        ? Object.fromEntries(
            Object.keys(v as Record<string, unknown>)
              .filter(k => !REDACT_KEY.test(k) && (v as Record<string, unknown>)[k] !== undefined)
              .sort()
              .map(k => [k, canon((v as Record<string, unknown>)[k])]),
          )
        : v;
  return createHash('sha256')
    .update(JSON.stringify(canon(payload ?? {})))
    .digest('hex')
    .slice(0, 32);
}

/**
 * A replayed action: `DUPLICATE` for the same target and payload, `REJECTED CLIENT_EVENT_CONFLICT` when the same `clientEventId` names another target
 * or carries other data. The target row is locked first (the handler would lock it anyway, so the lock order is unchanged): a concurrent sync of the
 * same event waits here until the first commits and then finds its audit row. That second look reads outside `t`, because under REPEATABLE READ a
 * plain read inside `t` may still see the snapshot taken before the first copy committed.
 */
async function actionReplay(
  ctx: Ctx,
  event: GateEvent,
  entityType: string,
  hash: string,
  t: Transaction,
): Promise<GateEventResult | null> {
  const action = ACTION_AUDIT[event.type];
  if (!action || !event.clientEventId) return null;
  const societyId = ctx.society!.id;
  const spec = ACTION_TARGET[event.type];
  let target = event.targetId ?? null;
  if (!target && event.targetClientEventId && spec?.byClientEventId)
    target =
      (
        (await spec.model.findOne({
          where: { societyId, clientEventId: event.targetClientEventId } as never,
          attributes: ['id'],
          transaction: t,
        })) as unknown as { id: number } | null
      )?.id ?? null;
  if (target !== null && spec)
    await spec.model.findOne({
      where: { id: target, societyId } as never,
      attributes: ['id'],
      transaction: t,
      lock: t.LOCK.UPDATE,
    });
  const since = new Date(now().getTime() - (LIMITS.offlineMaxHours + REPLAY_MARGIN_HOURS) * 3_600_000);
  const prior: PriorAction | null =
    (await actionReplayOf(societyId, action, event.clientEventId, since, t)) ??
    (await actionReplayOf(societyId, action, event.clientEventId, since));
  if (prior === null) return null;
  const decision = event.payload?.decision;
  const differs =
    (target !== null && target !== prior.entityId) ||
    (prior.payloadHash !== null
      ? prior.payloadHash !== hash
      : prior.decision !== null && typeof decision === 'string' && decision !== prior.decision);
  if (differs)
    return {
      status: 'REJECTED',
      entityType,
      entityId: null,
      code: ERR.clientEventConflict,
      message: 'This offline event was already applied with different data',
    };
  return { status: 'DUPLICATE', entityType, entityId: prior.entityId };
}

/**
 * 8.12.3: applies one offline event. `site` is the device of the batch. Events older than 72 hours are `REJECTED OFFLINE_EVENT_TOO_OLD`; a
 * `deferFail` result is REJECTED with its code (the transaction still commits the counter it wrote).
 */
export async function applyGateEvent(
  ctx: Ctx,
  site: GateSite,
  event: GateEvent,
  t: Transaction,
): Promise<GateEventResult> {
  const fn = handlers.get(event.type);
  const entityGuess = event.type.startsWith('DELIVERY')
    ? ENTITY.delivery
    : event.type.startsWith('SOS')
      ? ENTITY.sos
      : event.type === 'INCIDENT_CREATE'
        ? ENTITY.incident
        : event.type === 'PATROL_SCAN'
          ? ENTITY.patrolScan
          : event.type.startsWith('KEY')
            ? ENTITY.keyEntry
            : ENTITY.visitorEntry;
  if (!fn)
    return {
      status: 'REJECTED',
      entityType: entityGuess,
      entityId: null,
      code: ERR.notImplemented,
      message: `No handler for ${event.type}`,
    };
  const recorded = Date.parse(event.deviceRecordedAt);
  if (!Number.isFinite(recorded) || now().getTime() - recorded > LIMITS.offlineMaxHours * 3_600_000)
    return {
      status: 'REJECTED',
      entityType: entityGuess,
      entityId: null,
      code: ERR.offlineTooOld,
      message: 'Offline event older than 72 hours',
    };
  const hash = payloadHash(event.payload);
  const replay = await actionReplay(ctx, event, entityGuess, hash, t);
  if (replay) return replay;
  // a savepoint per event: a REJECTED event leaves no partial rows and no after-commit side effects in module 27's transaction
  const hooks = (t as unknown as { _afterCommitHooks: unknown[] })._afterCommitHooks;
  const mark = hooks.length;
  await sequelize.query('SAVEPOINT gate_event', { transaction: t });
  const undo = async () => {
    await sequelize.query('ROLLBACK TO SAVEPOINT gate_event', { transaction: t });
    hooks.length = mark;
  };
  try {
    const r = event.clientEventId
      ? await withEventHash(t, event.clientEventId, hash, () => fn(ctx, site, event, t))
      : await fn(ctx, site, event, t);
    if (isDeferred(r))
      // the deferred counter (hit count, timeout, wrong code) must persist, so the savepoint is kept
      return {
        status: 'REJECTED',
        entityType: entityGuess,
        entityId: null,
        code: r.error.code,
        message: r.error.message,
      };
    await sequelize.query('RELEASE SAVEPOINT gate_event', { transaction: t });
    return {
      status: r.duplicate ? 'DUPLICATE' : r.conflict ? 'CONFLICT' : 'APPLIED',
      entityType: r.entityType,
      entityId: r.entityId,
    };
  } catch (err) {
    await undo();
    if (err instanceof AppError && err.status < 500)
      return {
        status: 'REJECTED',
        entityType: entityGuess,
        entityId: null,
        code: err.code,
        message: err.message,
      };
    throw err;
  }
}
