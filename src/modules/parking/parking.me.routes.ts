import { Router, type Request, type RequestHandler, type Response } from 'express';
import { z } from 'zod';
import { validate } from '../../middlewares/validate.middleware';
import { idempotency } from '../../middlewares/idempotency.middleware';
import { requireFeature } from '../../middlewares/entitlement.middleware';
import { societyMiddleware } from '../../middlewares/society.middleware';
import { requirePermission as can } from '../../middlewares/permission.middleware';
import { asyncHandler } from '../../utils/asyncHandler';
import { created, ok } from '../../utils/response';
import { routeMeta } from '../societies/societies.guard';
import type { FeatureKey } from '../subscriptions/subscriptions.catalogue';
import { ENT, PERM } from './parking.constants';
import { myParking } from './parking.me.service';
import { createVehicle, documentUrl, patchVehicle, removeMyVehicle } from './parking.vehicles.service';
import * as s from './parking.vehicles.validation';

/**
 * Part 19.2 resident routes (8.18, 8.19): `GET /me/parking`, `/me/vehicles` writes and the document URL. Every row is limited to `ctx.unitIds`
 * (another flat's vehicle → 404 `VEHICLE_NOT_FOUND`, another flat id → 404 `UNIT_NOT_FOUND`). Order: society, permission, plan, validate,
 * idempotency.
 */
export const parkingMeRoutes = Router();
const r = parkingMeRoutes;
const society = () => societyMiddleware();
const registry = (mode?: 'read') =>
  requireFeature(ENT.vehicleRegistry as FeatureKey, mode ? { mode } : undefined);
const h = (fn: (req: Request, res: Response) => Promise<unknown>): RequestHandler => asyncHandler(fn);
// parsed by `validate` with the route's Zod schemas
const v = (req: Request) => req.valid as { params: any; query: any; body: any };
const resident = { byAdmin: false };
const meQuery = z
  .object({ unitId: z.coerce.number().int().positive().max(Number.MAX_SAFE_INTEGER).optional() })
  .strict();

r.get(
  '/me/parking',
  society(),
  can(PERM.householdView),
  registry('read'),
  validate({ query: meQuery }),
  h(async (req, res) => ok(res, await myParking(req.ctx, v(req).query.unitId))),
);
r.post(
  '/me/vehicles',
  society(),
  can(PERM.householdCreate),
  registry(),
  validate({ body: s.meCreate }),
  idempotency(),
  h(async (req, res) => created(res, await createVehicle(req.ctx, v(req).body, resident))),
);
r.patch(
  '/me/vehicles/:id',
  society(),
  can(PERM.householdEdit),
  registry(),
  validate({ params: s.idParam, body: s.mePatch }),
  h(async (req, res) => ok(res, await patchVehicle(req.ctx, v(req).params.id, v(req).body, resident))),
);
r.delete(
  '/me/vehicles/:id',
  society(),
  can(PERM.householdDelete),
  registry(),
  validate({ params: s.idParam, query: s.meDelete }),
  h(async (req, res) => ok(res, await removeMyVehicle(req.ctx, v(req).params.id, v(req).query.version))),
);
r.get(
  '/me/vehicles/:id/documents/:docType/download-url',
  routeMeta({ noSupportAccess: true }),
  society(),
  can(PERM.householdView),
  registry('read'),
  validate({ params: s.docParam }),
  h(async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    return ok(res, await documentUrl(req.ctx, v(req).params.id, v(req).params.docType, resident));
  }),
);
