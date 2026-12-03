import { Router, type Request, type RequestHandler, type Response } from 'express';
import { validate } from '../../middlewares/validate.middleware';
import { idempotency } from '../../middlewares/idempotency.middleware';
import { rateLimit } from '../../middlewares/rateLimit.middleware';
import { requireRecentAuth } from '../../middlewares/recentAuth.middleware';
import { requireFeature } from '../../middlewares/entitlement.middleware';
import { societyMiddleware } from '../../middlewares/society.middleware';
import { requirePermission as can } from '../../middlewares/permission.middleware';
import { asyncHandler } from '../../utils/asyncHandler';
import { created, ok, okList } from '../../utils/response';
import { tag } from '../access-control/access-control.registry';
import { routeMeta } from '../societies/societies.guard';
import type { FeatureKey } from '../subscriptions/subscriptions.catalogue';
import { ENT, LIMITS, PERM } from './parking.constants';
import { lookupRoute } from './parking.lookup.service';
import {
  blockVehicle,
  createVehicle,
  deactivateVehicle,
  documentUrl,
  exportVehicles,
  listVehicles,
  patchVehicle,
  unblockVehicle,
  vehicleDetail,
  verifyVehicle,
} from './parking.vehicles.service';
import * as s from './parking.vehicles.validation';

/**
 * Part 19.2 admin vehicle routes (8.11, 8.12). Order: routeMeta, society, permission, plan (`read` on GET), validate, step-up, rate limit,
 * idempotency. `/vehicles/export` and `/vehicles/lookup` are declared before `/vehicles/:id`.
 */
export const parkingVehiclesRoutes = Router();
const r = parkingVehiclesRoutes;
const society = () => societyMiddleware();
const registry = (mode?: 'read') =>
  requireFeature(ENT.vehicleRegistry as FeatureKey, mode ? { mode } : undefined);
const stepUp = (): RequestHandler => tag(requireRecentAuth(), { stepUp: true });
const perUser = (name: string, limit: number, windowSeconds: number) =>
  rateLimit({ name, limit, windowSeconds, key: req => (req.ctx.user ? String(req.ctx.user.id) : null) });
const h = (fn: (req: Request, res: Response) => Promise<unknown>): RequestHandler => asyncHandler(fn);
// parsed by `validate` with the route's Zod schemas
const v = (req: Request) => req.valid as { params: any; query: any; body: any };
const admin = { byAdmin: true };

r.get(
  '/vehicles',
  society(),
  can(PERM.vehiclesView),
  registry('read'),
  validate({ query: s.list }),
  h(async (req, res) => {
    const out = await listVehicles(req.ctx, v(req).query);
    return okList(res, out.data, out.pagination);
  }),
);
r.post(
  '/vehicles',
  society(),
  can(PERM.vehiclesCreate),
  registry(),
  validate({ body: s.adminCreate }),
  idempotency(),
  h(async (req, res) => created(res, await createVehicle(req.ctx, v(req).body, admin))),
);
r.get(
  '/vehicles/export',
  routeMeta({ noSupportAccess: true }),
  society(),
  can(PERM.vehiclesExport),
  registry('read'),
  validate({ query: s.exportQuery }),
  stepUp(),
  perUser('parking-vehicles-export', LIMITS.exportPerHour, 3600),
  h(async (req, res) => {
    const out = await exportVehicles(req.ctx, v(req).query);
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="${out.filename}"`);
    return res.status(200).send(out.csv);
  }),
);
r.get(
  '/vehicles/lookup',
  society(),
  can(PERM.vehiclesView),
  requireFeature(ENT.guardLookup as FeatureKey, { mode: 'read' }),
  validate({ query: s.lookupQuery }),
  perUser('parking-lookup', LIMITS.lookupPerMinute, 60),
  h(async (req, res) => ok(res, await lookupRoute(req.ctx, v(req).query.regNo, 'admin'), 'Found')),
);
r.get(
  '/vehicles/:id',
  society(),
  can(PERM.vehiclesView),
  registry('read'),
  validate({ params: s.idParam }),
  h(async (req, res) => ok(res, await vehicleDetail(req.ctx, v(req).params.id))),
);
r.patch(
  '/vehicles/:id',
  society(),
  can(PERM.vehiclesEdit),
  registry(),
  validate({ params: s.idParam, body: s.adminPatch }),
  h(async (req, res) => ok(res, await patchVehicle(req.ctx, v(req).params.id, v(req).body, admin))),
);
r.post(
  '/vehicles/:id/verify',
  society(),
  can(PERM.vehiclesEdit),
  registry(),
  validate({ params: s.idParam, body: s.verify }),
  h(async (req, res) => ok(res, await verifyVehicle(req.ctx, v(req).params.id, v(req).body))),
);
r.post(
  '/vehicles/:id/block',
  society(),
  can(PERM.vehiclesEdit),
  registry(),
  validate({ params: s.idParam, body: s.block }),
  h(async (req, res) => ok(res, await blockVehicle(req.ctx, v(req).params.id, v(req).body))),
);
r.post(
  '/vehicles/:id/unblock',
  society(),
  can(PERM.vehiclesEdit),
  registry(),
  validate({ params: s.idParam, body: s.unblock }),
  h(async (req, res) => ok(res, await unblockVehicle(req.ctx, v(req).params.id, v(req).body))),
);
r.post(
  '/vehicles/:id/deactivate',
  society(),
  can(PERM.vehiclesDelete),
  registry(),
  validate({ params: s.idParam, body: s.deactivate }),
  h(async (req, res) => ok(res, await deactivateVehicle(req.ctx, v(req).params.id, v(req).body))),
);
r.get(
  '/vehicles/:id/documents/:docType/download-url',
  routeMeta({ noSupportAccess: true }),
  society(),
  can(PERM.vehiclesView),
  registry('read'),
  validate({ params: s.docParam }),
  h(async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    return ok(res, await documentUrl(req.ctx, v(req).params.id, v(req).params.docType, admin));
  }),
);
