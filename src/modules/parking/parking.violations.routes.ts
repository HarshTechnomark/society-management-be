import { Router, type Request } from 'express';
import { validate } from '../../middlewares/validate.middleware';
import { idempotency } from '../../middlewares/idempotency.middleware';
import { rateLimit } from '../../middlewares/rateLimit.middleware';
import { requireRecentAuth } from '../../middlewares/recentAuth.middleware';
import { requireFeature } from '../../middlewares/entitlement.middleware';
import { societyMiddleware } from '../../middlewares/society.middleware';
import { requirePermission as can } from '../../middlewares/permission.middleware';
import type { FeatureKey } from '../subscriptions/subscriptions.catalogue';
import { gateDevice } from '../gate/gate.public';
import { routeMeta } from '../societies/societies.guard';
import { ENT, LIMITS, PERM } from './parking.constants';
import { violationsController as c } from './parking.violations.controller';
import { idParam, violationQueries as q, violationSchemas as b } from './parking.violations.validation';

/**
 * Part 19.3 violation routes: admin (8.14, 8.15), resident (8.22) and gate (8.14 record, 8.26 resolve). Order on a route: routeMeta, society,
 * permission, gate device (gate routes), entitlement (`read` on GET), validate, step-up, rate limit, idempotency. `/offenders` is declared before
 * `/:id`. `POST /me/parking/violations` is open while SUSPENDED (BR-19-63; the service accepts only BLOCKING then).
 */
export const parkingViolationRoutes = Router();
const r = parkingViolationRoutes;
const society = () => societyMiddleware();
const read = (k: string) => requireFeature(k as FeatureKey, { mode: 'read' });
const write = (k: string) => requireFeature(k as FeatureKey);
const idp = { params: idParam };
const userKey = (req: Request) => (req.ctx.user ? String(req.ctx.user.id) : null);

// ------------------------------------------------------------------ admin (8.14, 8.15)
r.get(
  '/parking/violations',
  society(),
  can(PERM.violationsView),
  read(ENT.fines),
  validate({ query: q.list }),
  c.list,
);
r.post(
  '/parking/violations',
  society(),
  can(PERM.violationsCreate),
  write(ENT.fines),
  validate({ body: b.create }),
  idempotency(),
  c.create,
);
r.get(
  '/parking/violations/offenders',
  society(),
  can(PERM.violationsView),
  read(ENT.repeatOffenders),
  validate({ query: q.offenders }),
  c.offenders,
);
r.get(
  '/parking/violations/:id',
  society(),
  can(PERM.violationsView),
  read(ENT.fines),
  validate({ ...idp, query: q.none }),
  c.detail,
);
r.post(
  '/parking/violations/:id/identify',
  society(),
  can(PERM.violationsEdit),
  write(ENT.fines),
  validate({ ...idp, body: b.identify }),
  c.identify,
);
r.post(
  '/parking/violations/:id/resolve',
  society(),
  can(PERM.violationsEdit),
  write(ENT.fines),
  validate({ ...idp, body: b.resolve }),
  c.resolve,
);
r.post(
  '/parking/violations/:id/dismiss',
  society(),
  can(PERM.violationsEdit),
  write(ENT.fines),
  validate({ ...idp, body: b.dismiss }),
  c.dismiss,
);
r.post(
  '/parking/violations/:id/fine',
  society(),
  can(PERM.violationsApprove),
  write(ENT.fines),
  validate({ ...idp, body: b.fine }),
  requireRecentAuth(),
  idempotency(),
  c.fine,
);

// ------------------------------------------------------------------ resident (8.22)
r.get(
  '/me/parking/violations',
  society(),
  can(PERM.residentHelpdeskView),
  read(ENT.residentViolations),
  validate({ query: q.none }),
  c.mine,
);
r.post(
  '/me/parking/violations',
  routeMeta({ suspended: 'allow' }),
  society(),
  can(PERM.residentHelpdeskCreate),
  write(ENT.residentViolations),
  validate({ body: b.meCreate }),
  rateLimit({
    name: 'parking-me-violation',
    limit: LIMITS.residentReportsPerDay,
    windowSeconds: 86_400,
    key: userKey,
  }),
  rateLimit({
    name: 'parking-blocking-alert',
    limit: LIMITS.blockingPerHour,
    windowSeconds: 3_600,
    key: req =>
      (req.valid?.body as { violationType?: string } | undefined)?.violationType === 'BLOCKING'
        ? userKey(req)
        : null,
  }),
  idempotency(),
  c.meCreate,
);
r.post(
  '/me/parking/violations/:id/acknowledge',
  society(),
  can(PERM.householdEdit),
  write(ENT.residentViolations),
  validate({ ...idp, body: b.versionOnly }),
  c.acknowledge,
);
r.post(
  '/me/parking/violations/:id/resolve',
  society(),
  can(PERM.residentHelpdeskEdit),
  write(ENT.residentViolations),
  validate({ ...idp, body: b.resolveConfirmed }),
  c.meResolve,
);

// ------------------------------------------------------------------ gate (8.14 record, 8.26 resolve; list is a README deviation)
r.get(
  '/gate/parking/violations',
  society(),
  can(PERM.gateVehiclesView),
  gateDevice(),
  read(ENT.fines),
  validate({ query: q.gateList }),
  c.gateList,
);
r.post(
  '/gate/parking/violations',
  routeMeta({ suspended: 'allow' }), // module 27 lane B (8.9, section 17): open while the society is suspended
  society(),
  can(PERM.gateVehiclesCreate),
  gateDevice(),
  write(ENT.fines),
  validate({ body: b.gateCreate }),
  idempotency(),
  c.gateCreate,
);
r.post(
  '/gate/parking/violations/:id/resolve',
  society(),
  can(PERM.gateVehiclesCreate),
  gateDevice(),
  write(ENT.fines),
  validate({ ...idp, body: b.resolveConfirmed }),
  c.gateResolve,
);
