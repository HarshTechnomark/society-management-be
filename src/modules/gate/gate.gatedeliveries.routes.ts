import { Router, type RequestHandler } from 'express';
import { validate } from '../../middlewares/validate.middleware';
import { idempotency } from '../../middlewares/idempotency.middleware';
import { requireFeature } from '../../middlewares/entitlement.middleware';
import { societyMiddleware } from '../../middlewares/society.middleware';
import { requirePermission as can } from '../../middlewares/permission.middleware';
import type { FeatureKey } from '../subscriptions/subscriptions.catalogue';
import { routeMeta } from '../societies/societies.guard';
import { ENT, PERM } from './gate.constants';
import { gateDevice } from './gate.middleware';
import { gateDeliveriesController as c } from './gate.gatedeliveries.controller';
import { gateDeliveryQuerySchemas as q, gateDeliverySchemas as b } from './gate.gatedeliveries.validation';

/**
 * Part 17.2 gate delivery routes (8.7.1 to 8.7.3, the gate return of 8.7.4) and `POST /gate/vehicles/unknown` (8.15, no entitlement). Order:
 * routeMeta (Allow rows stay open while SUSPENDED, BR-17-61), society marker, paired device (BR-17-1), permission, entitlement (`read` on GET),
 * strict validate, idempotency (Idem rows).
 */
export const gateDeliveryRoutes = Router();
const r = gateDeliveryRoutes;
const open = () => routeMeta({ suspended: 'allow' });
const parcels = (mode?: 'read') => requireFeature(ENT.parcels as FeatureKey, mode ? { mode } : undefined);
const gate = (...mw: RequestHandler[]) => [societyMiddleware(), gateDevice(), ...mw];
const idp = { params: q.idParam };

r.get(
  '/gate/deliveries',
  ...gate(can(PERM.gateDeliveriesView), parcels('read'), validate({ query: q.deliveries })),
  c.list,
);
r.post(
  '/gate/deliveries',
  open(),
  ...gate(can(PERM.gateDeliveriesCreate), parcels(), validate({ body: b.receive }), idempotency()),
  c.receive,
);
r.post(
  '/gate/deliveries/:id/collect',
  open(),
  ...gate(can(PERM.gateDeliveriesEdit), parcels(), validate({ ...idp, body: b.collect })),
  c.collect,
);
r.post(
  '/gate/deliveries/:id/return',
  open(),
  ...gate(can(PERM.gateDeliveriesEdit), parcels(), validate({ ...idp, body: b.deliveryReturn })),
  c.returnDelivery,
);
r.post(
  '/gate/vehicles/unknown',
  open(),
  ...gate(can(PERM.gateVisitorsCreate), validate({ body: q.unknownVehicle })),
  c.unknownVehicle,
);
