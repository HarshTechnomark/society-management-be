import type { Transaction } from 'sequelize';
import type { z } from 'zod';
import { Delivery, VisitorEntry } from '../../models';
import { UnprocessableError, ValidationError } from '../../utils/errors';
import type { Ctx } from '../../types/context';
import { ENTITY, ERR } from './gate.constants';
import { collectDelivery, receiveDelivery, returnDelivery } from './gate.deliveries.core';
import { admitPass } from './gate.passes.core';
import { isDeferred, notFound, type Deferred } from './gate.shared';
import type { GateEvent, GateSite } from './gate.types';
import { gateVisitorSchemas as s } from './gate.gatevisitors.validation';
import {
  cancelEntry,
  checkInEntry,
  createWalkIn,
  exitEntry,
  recordGuardDecision,
} from './gate.visitors.core';

/**
 * Part 17.2 handlers of 8.12.3 for the visitor, pass and delivery events. Each validates `payload` (plus the event's `clientEventId` and
 * `deviceRecordedAt`) with the online route's Zod schema, so a bad payload is `REJECTED VALIDATION_FAILED`, and then calls the same core as the route.
 * Registered in `gate.events.ts` (one line per type), replacing the foundation handlers.
 */
type Result =
  { entityType: string; entityId: number | null; duplicate?: boolean; conflict?: boolean } | Deferred;
type Handler = (
  ctx: Ctx,
  site: GateSite,
  e: GateEvent & { targetId?: number },
  t: Transaction,
) => Promise<Result>;

function parse<S extends z.ZodTypeAny>(schema: S, e: GateEvent): z.infer<S> {
  const r = schema.safeParse({
    ...e.payload,
    clientEventId: e.clientEventId,
    deviceRecordedAt: e.deviceRecordedAt,
  });
  if (!r.success)
    throw new ValidationError(
      r.error.issues.flatMap(i =>
        i.code === 'unrecognized_keys'
          ? i.keys.map(k => ({ field: [...i.path, k].join('.'), message: 'Unknown field' }))
          : [{ field: i.path.map(String).join('.') || 'payload', message: i.message }],
      ),
    );
  return r.data;
}

/** `targetId`, or the entry created offline in the same batch (`targetClientEventId`, `uq_entries_client_event`). */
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
/**
 * `targetId`, or the parcel received offline in this or an earlier batch (`targetClientEventId`, `uq_deliveries_client_event`): a parcel received
 * and collected (or returned) during the same outage (module 27 BR-27-23, spec 27 8.3).
 */
async function deliveryTarget(ctx: Ctx, e: GateEvent, t: Transaction): Promise<number> {
  if (e.targetId) return e.targetId;
  if (e.targetClientEventId) {
    const row = await Delivery.findOne({
      where: { societyId: ctx.society!.id, clientEventId: e.targetClientEventId },
      attributes: ['id'],
      transaction: t,
    });
    if (row) return row.id;
  }
  throw notFound(ERR.deliveryNotFound, 'Delivery');
}

const create: Handler = async (ctx, site, e, t) => {
  const body = parse(s.walkIn, e);
  // 8.12.3: an approval request cannot wait for a resident while offline, whatever the device clock says
  if (body.admitMode === 'REQUEST_APPROVAL')
    throw new UnprocessableError(
      ERR.offlineApprovalNotPossible,
      'An approval request cannot wait for a resident while offline',
    );
  const r = await createWalkIn(ctx, site, body, t);
  if (isDeferred(r)) return r;
  return {
    entityType: ENTITY.visitorEntry,
    entityId: r.entries[0]?.id ?? null,
    duplicate: r.duplicate,
    conflict: r.entries.some(x => !!x.syncConflict),
  };
};
const decision: Handler = async (ctx, site, e, t) => {
  const d = await recordGuardDecision(ctx, site, await entryTarget(ctx, e, t), parse(s.decision, e), t);
  return { entityType: ENTITY.visitorEntry, entityId: d.id };
};
const checkIn: Handler = async (ctx, site, e, t) => {
  const d = await checkInEntry(ctx, site, await entryTarget(ctx, e, t), parse(s.checkIn, e), t);
  return { entityType: ENTITY.visitorEntry, entityId: d.id };
};
const exit: Handler = async (ctx, site, e, t) => {
  const d = await exitEntry(ctx, site, await entryTarget(ctx, e, t), parse(s.exit, e), t);
  return { entityType: ENTITY.visitorEntry, entityId: d.id, conflict: d.syncConflict === 'EXIT_DUPLICATE' };
};
const cancel: Handler = async (ctx, site, e, t) => {
  const d = await cancelEntry(ctx, site, await entryTarget(ctx, e, t), parse(s.cancel, e), t);
  return { entityType: ENTITY.visitorEntry, entityId: d.id };
};
const passAdmit: Handler = async (ctx, site, e, t) => {
  const r = await admitPass(ctx, site, parse(s.admit, e), t);
  if (isDeferred(r)) return r;
  return {
    entityType: ENTITY.visitorEntry,
    entityId: r.entry.id,
    duplicate: r.duplicate,
    conflict: r.entry.syncConflict === 'PASS_OVERUSED' || r.entry.syncConflict === 'PASS_CANCELLED',
  };
};
const deliveryReceive: Handler = async (ctx, site, e, t) => {
  const r = await receiveDelivery(ctx, site, parse(s.receive, e), t);
  return { entityType: ENTITY.delivery, entityId: r.id, duplicate: r.duplicate };
};
const deliveryCollect: Handler = async (ctx, site, e, t) => {
  const r = await collectDelivery(ctx, site, await deliveryTarget(ctx, e, t), parse(s.collect, e), t);
  if (isDeferred(r)) return r;
  return { entityType: ENTITY.delivery, entityId: r.id };
};
const deliveryReturn: Handler = async (ctx, _site, e, t) => {
  const r = await returnDelivery(ctx, await deliveryTarget(ctx, e, t), parse(s.deliveryReturn, e), t);
  return { entityType: ENTITY.delivery, entityId: r.id };
};

export const gateVisitorEventHandlers = {
  VISITOR_ENTRY_CREATE: create,
  VISITOR_ENTRY_DECISION: decision,
  VISITOR_ENTRY_CHECK_IN: checkIn,
  VISITOR_ENTRY_EXIT: exit,
  VISITOR_ENTRY_CANCEL: cancel,
  PASS_ADMIT: passAdmit,
  DELIVERY_RECEIVE: deliveryReceive,
  DELIVERY_COLLECT: deliveryCollect,
  DELIVERY_RETURN: deliveryReturn,
} as const;
