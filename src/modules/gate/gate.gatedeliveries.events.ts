import type { Transaction } from 'sequelize';
import type { z } from 'zod';
import { Delivery } from '../../models';
import { ValidationError } from '../../utils/errors';
import type { Ctx } from '../../types/context';
import { ENTITY, ERR } from './gate.constants';
import { collectDelivery, receiveDelivery, returnDelivery } from './gate.deliveries.core';
import { isDeferred, notFound, type Deferred } from './gate.shared';
import type { GateEvent, GateSite } from './gate.types';
import { gateDeliverySchemas as s } from './gate.gatedeliveries.validation';

/**
 * Part 17.2 handlers of 8.12.3 for `DELIVERY_RECEIVE`, `DELIVERY_COLLECT`, `DELIVERY_RETURN`. Each validates `payload` (plus the event's
 * `clientEventId` and `deviceRecordedAt`) with the online route's Zod schema, so a bad payload is `REJECTED VALIDATION_FAILED`, then calls the same
 * core as the route. A wrong code offline is a `deferFail` (the attempt counter persists, the event is `REJECTED DELIVERY_CODE_INVALID`).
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

const target = (e: GateEvent & { targetId?: number }): number => {
  if (!e.targetId) throw notFound(ERR.deliveryNotFound, 'Delivery');
  return e.targetId;
};

const receive: Handler = async (ctx, site, e, t) => {
  const r = await receiveDelivery(ctx, site, parse(s.receive, e), t);
  return { entityType: ENTITY.delivery, entityId: r.id, duplicate: r.duplicate };
};
const collect: Handler = async (ctx, site, e, t) => {
  const id = target(e);
  const input = parse(s.collect, e);
  // a parcel already COLLECTED answers the replay (core); report it as DUPLICATE, not a second hand-over
  const before = await Delivery.findOne({
    where: { id, societyId: ctx.society!.id },
    attributes: ['status'],
    transaction: t,
  });
  const r = await collectDelivery(ctx, site, id, input, t);
  if (isDeferred(r)) return r;
  return { entityType: ENTITY.delivery, entityId: r.id, duplicate: before?.status === 'COLLECTED' };
};
const giveBack: Handler = async (ctx, _site, e, t) => {
  const r = await returnDelivery(ctx, target(e), parse(s.deliveryReturn, e), t);
  return { entityType: ENTITY.delivery, entityId: r.id };
};

export const gateDeliveryEventHandlers = {
  DELIVERY_RECEIVE: receive,
  DELIVERY_COLLECT: collect,
  DELIVERY_RETURN: giveBack,
} as const;
