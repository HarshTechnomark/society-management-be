import { Router, type RequestHandler } from 'express';
import { validate } from '../../middlewares/validate.middleware';
import { idempotency } from '../../middlewares/idempotency.middleware';
import { requireFeature as feature } from '../../middlewares/entitlement.middleware';
import { societyMiddleware } from '../../middlewares/society.middleware';
import { requirePermission as can } from '../../middlewares/permission.middleware';
import type { FeatureKey } from '../subscriptions/subscriptions.catalogue';
import { routeMeta } from '../societies/societies.guard';
import { ENT, PERM } from './gate.constants';
import { gateDevice } from './gate.middleware';
import { gateVisitorsController as c } from './gate.gatevisitors.controller';
import { gateQuerySchemas as q, gateVisitorSchemas as b } from './gate.gatevisitors.validation';

/**
 * Part 17.2 gate routes (8.5 visitors and passes, 8.7.1 to 8.7.3 and the gate return of 8.7.4, 8.12.1 and 8.12.2, 8.15 unknown vehicle).
 * Order on a route: routeMeta (Allow rows: open while SUSPENDED, BR-17-61), society marker, paired device (BR-17-1), permission, entitlement
 * (`read` on GET), validate, idempotency (Idem rows). Fixed paths come before `/:id`.
 */
export const gateVisitorRoutes = Router();
const r = gateVisitorRoutes;
const society = () => societyMiddleware();
const device = () => gateDevice();
const open = () => routeMeta({ suspended: 'allow' });
const read = (k: string) => feature(k as FeatureKey, { mode: 'read' });
const write = (k: string) => feature(k as FeatureKey);
const idp = { params: q.idParam };
const gate = (...mw: RequestHandler[]) => [society(), device(), ...mw];

// ------------------------------------------------------------------ 8.12 bootstrap and summary
r.get(
  '/gate/bootstrap',
  ...gate(can(PERM.gateVisitorsView), read(ENT.offlineConsole), validate({ query: q.bootstrap })),
  c.bootstrap,
);
r.get(
  '/gate/summary',
  ...gate(can(PERM.gateVisitorsView), read(ENT.gateDashboard), validate({ query: q.summary })),
  c.summary,
);

// ------------------------------------------------------------------ 8.5 visitors
r.get(
  '/gate/visitors/lookup',
  ...gate(can(PERM.gateVisitorsView), read(ENT.walkIn), validate({ query: q.lookup })),
  c.lookup,
);
r.post(
  '/gate/visitors/entries',
  open(),
  ...gate(can(PERM.gateVisitorsCreate), write(ENT.walkIn), validate({ body: b.walkIn }), idempotency()),
  c.createEntry,
);
r.get(
  '/gate/visitors/entries',
  ...gate(can(PERM.gateVisitorsView), read(ENT.walkIn), validate({ query: q.entries })),
  c.listEntries,
);
r.get(
  '/gate/visitors/entries/:id',
  ...gate(can(PERM.gateVisitorsView), read(ENT.walkIn), validate(idp)),
  c.getEntry,
);
for (const [path, perm, schema, fn] of [
  ['resend', PERM.gateVisitorsCreate, b.resend, c.resend],
  ['record-decision', PERM.gateVisitorsEdit, b.decision, c.recordDecision],
  ['cancel', PERM.gateVisitorsEdit, b.cancel, c.cancel],
  ['check-in', PERM.gateVisitorsEdit, b.checkIn, c.checkIn],
  ['exit', PERM.gateVisitorsEdit, b.exit, c.exit],
  ['photo', PERM.gateVisitorsEdit, b.photo, c.photo],
] as const)
  r.post(
    `/gate/visitors/entries/:id/${path}`,
    open(),
    ...gate(can(perm), write(ENT.walkIn), validate({ ...idp, body: schema })),
    fn,
  );

// ------------------------------------------------------------------ 8.5.5 and 8.5.6 passes
r.post(
  '/gate/passes/verify',
  ...gate(can(PERM.gateVisitorsView), read(ENT.preApproved), validate({ body: b.verify })),
  c.verifyPass,
);
r.post(
  '/gate/passes/admit',
  open(),
  ...gate(can(PERM.gateVisitorsCreate), write(ENT.preApproved), validate({ body: b.admit }), idempotency()),
  c.admitPass,
);

// ------------------------------------------------------------------ 8.15 unknown vehicle (module 19), no entitlement
r.post(
  '/gate/vehicles/unknown',
  open(),
  ...gate(can(PERM.gateVisitorsCreate), validate({ body: q.unknownVehicle })),
  c.unknownVehicle,
);

// ------------------------------------------------------------------ 8.7 deliveries
r.get(
  '/gate/deliveries',
  ...gate(can(PERM.gateDeliveriesView), read(ENT.parcels), validate({ query: q.deliveries })),
  c.listDeliveries,
);
r.post(
  '/gate/deliveries',
  open(),
  ...gate(can(PERM.gateDeliveriesCreate), write(ENT.parcels), validate({ body: b.receive }), idempotency()),
  c.receive,
);
r.post(
  '/gate/deliveries/:id/collect',
  open(),
  ...gate(can(PERM.gateDeliveriesEdit), write(ENT.parcels), validate({ ...idp, body: b.collect })),
  c.collect,
);
r.post(
  '/gate/deliveries/:id/return',
  open(),
  ...gate(can(PERM.gateDeliveriesEdit), write(ENT.parcels), validate({ ...idp, body: b.deliveryReturn })),
  c.returnDelivery,
);
