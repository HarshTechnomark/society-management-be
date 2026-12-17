import type { Transaction } from 'sequelize';
import type { z } from 'zod';
import { SosAlert } from '../../models';
import { ValidationError } from '../../utils/errors';
import type { Ctx } from '../../types/context';
import { ENTITY, ERR } from './gate.constants';
import { createIncident } from './gate.incidents.core';
import { incidentSchemas } from './gate.incidents.validation';
import { notFound } from './gate.shared';
import { acknowledgeSos, raiseSos, resolveSos } from './gate.sos.core';
import { sosSchemas } from './gate.sos.validation';
import type { GateEvent, GateSite } from './gate.types';

/**
 * Module 27.6 handlers of 8.12.3 for the safety events (`SOS_RAISE`, `SOS_ACK`, `SOS_RESOLVE`, `INCIDENT_CREATE`). Like the 17.2 visitor handlers,
 * each validates `payload` (plus the event's `clientEventId` and `deviceRecordedAt`) with the online route's Zod schema, so a bad payload is
 * `REJECTED VALIDATION_FAILED` instead of reaching the core (a missing `title` or `note` used to fail inside the database and stop the whole batch
 * with `500`). SOS actions resolve `targetClientEventId` (an SOS raised and closed during one outage). Registered in `gate.events.ts`.
 */
type Result = { entityType: string; entityId: number | null; duplicate?: boolean; conflict?: boolean };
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

/** `targetId`, or the SOS raised offline in this or an earlier batch (`targetClientEventId`, `sos_alerts.clientEventId`). */
async function sosTarget(ctx: Ctx, e: GateEvent & { targetId?: number }, t: Transaction): Promise<number> {
  if (e.targetId) return e.targetId;
  if (e.targetClientEventId) {
    const row = await SosAlert.findOne({
      where: { societyId: ctx.society!.id, clientEventId: e.targetClientEventId },
      attributes: ['id'],
      transaction: t,
    });
    if (row) return row.id;
  }
  throw notFound(ERR.sosNotFound, 'SOS');
}

export const gateSafetyEventHandlers: Record<
  'SOS_RAISE' | 'SOS_ACK' | 'SOS_RESOLVE' | 'INCIDENT_CREATE',
  Handler
> = {
  /**
   * Spec 27 5.9: a resend of the same `clientEventId` is `DUPLICATE`; an offline SOS for a flat that already has an open SOS (BR-17-40) is
   * `APPLIED` with the open alert's id ("treated as done"), because the event itself was never applied before.
   */
  SOS_RAISE: async (ctx, site, e, t) => {
    const body = parse(sosSchemas.gateRaise, e);
    const own = await SosAlert.findOne({
      where: { societyId: ctx.society!.id, clientEventId: body.clientEventId },
      attributes: ['id'],
      transaction: t,
    });
    const r = await raiseSos(ctx, { via: 'GATE', site }, body, t);
    return { entityType: ENTITY.sos, entityId: r.id, duplicate: r.duplicate && !!own };
  },
  SOS_ACK: async (ctx, _site, e, t) => {
    parse(sosSchemas.acknowledge, e);
    const r = await acknowledgeSos(ctx, await sosTarget(ctx, e, t), t, { clientEventId: e.clientEventId });
    return { entityType: ENTITY.sos, entityId: r.id };
  },
  SOS_RESOLVE: async (ctx, _site, e, t) => {
    const body = parse(sosSchemas.resolve, e);
    const r = await resolveSos(
      ctx,
      await sosTarget(ctx, e, t),
      {
        outcome: body.outcome,
        note: body.note,
        createIncident: body.createIncident,
        clientEventId: e.clientEventId,
      },
      t,
    );
    return { entityType: ENTITY.sos, entityId: r.id };
  },
  INCIDENT_CREATE: async (ctx, _site, e, t) => {
    const r = await createIncident(ctx, parse(incidentSchemas.gateCreate, e), { source: 'GUARD' }, t);
    return { entityType: ENTITY.incident, entityId: r.incident.id, duplicate: r.duplicate };
  },
};
