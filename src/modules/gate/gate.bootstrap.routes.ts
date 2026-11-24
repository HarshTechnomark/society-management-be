import { Router } from 'express';
import { validate } from '../../middlewares/validate.middleware';
import { requireFeature } from '../../middlewares/entitlement.middleware';
import { societyMiddleware } from '../../middlewares/society.middleware';
import { requirePermission } from '../../middlewares/permission.middleware';
import type { FeatureKey } from '../subscriptions/subscriptions.catalogue';
import { ENT, PERM } from './gate.constants';
import { gateDevice } from './gate.middleware';
import { gateBootstrapController as c } from './gate.bootstrap.controller';
import { gateBootstrapSchemas as s } from './gate.bootstrap.validation';

/**
 * Part 17.2: 8.12.1 `GET /gate/bootstrap` (`visitor.offline_capable_guard_web_console`) and 8.12.2 `GET /gate/summary` (`visitor.gate_dashboard`).
 * Order: society marker, paired device (BR-17-1), permission, entitlement in read mode, strict query.
 */
export const gateBootstrapRoutes = Router();
const read = (k: string) => requireFeature(k as FeatureKey, { mode: 'read' });

gateBootstrapRoutes.get(
  '/gate/bootstrap',
  societyMiddleware(),
  gateDevice(),
  requirePermission(PERM.gateVisitorsView),
  read(ENT.offlineConsole),
  validate({ query: s.bootstrap }),
  c.bootstrap,
);
gateBootstrapRoutes.get(
  '/gate/summary',
  societyMiddleware(),
  gateDevice(),
  requirePermission(PERM.gateVisitorsView),
  read(ENT.gateDashboard),
  validate({ query: s.summary }),
  c.summary,
);
