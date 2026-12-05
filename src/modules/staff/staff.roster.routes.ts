import { Router, type Request, type RequestHandler, type Response } from 'express';
import { validate } from '../../middlewares/validate.middleware';
import { idempotency } from '../../middlewares/idempotency.middleware';
import { requireFeature } from '../../middlewares/entitlement.middleware';
import { societyMiddleware } from '../../middlewares/society.middleware';
import { requirePermission as can } from '../../middlewares/permission.middleware';
import { asyncHandler } from '../../utils/asyncHandler';
import { created, ok } from '../../utils/response';
import type { FeatureKey } from '../subscriptions/subscriptions.catalogue';
import { ENT, PERM } from './staff.constants';
import {
  cancelShift,
  createShifts,
  generateShifts,
  listShifts,
  patchShift,
  publishShifts,
} from './staff.roster.service';
import { idParam, rosterQueries as q, rosterSchemas as b } from './staff.roster.validation';
import { staffTx } from './staff.shared';

/**
 * Part 20.3 roster routes (8.16). Order on a route: society, permission, entitlement (`read` on GET), validate, idempotency. The literal
 * `/staff/shifts/generate` and `/publish` are declared before `/staff/shifts/:id`.
 */
export const staffRosterRoutes = Router();
const r = staffRosterRoutes;
const society = () => societyMiddleware();
const read = requireFeature(ENT.shifts as FeatureKey, { mode: 'read' });
const write = requireFeature(ENT.shifts as FeatureKey);
// parsed by `validate` with the route's Zod schemas

const v = (req: Request) => req.valid as { params: any; query: any; body: any };
const h = (fn: (req: Request, res: Response) => Promise<unknown>): RequestHandler => asyncHandler(fn);

r.get(
  '/staff/shifts',
  society(),
  can(PERM.attendanceView),
  read,
  validate({ query: q.list }),
  h(async (req, res) => ok(res, await listShifts(req.ctx, v(req).query))),
);
r.post(
  '/staff/shifts',
  society(),
  can(PERM.attendanceEdit),
  write,
  validate({ body: b.create }),
  idempotency(),
  h(async (req, res) =>
    created(res, await staffTx(t => createShifts(req.ctx, v(req).body, t)), 'Shifts created'),
  ),
);
r.post(
  '/staff/shifts/generate',
  society(),
  can(PERM.attendanceEdit),
  write,
  validate({ body: b.generate }),
  idempotency(),
  h(async (req, res) =>
    ok(res, await staffTx(t => generateShifts(req.ctx, v(req).body, t)), 'Roster generated'),
  ),
);
r.post(
  '/staff/shifts/publish',
  society(),
  can(PERM.attendanceEdit),
  write,
  validate({ body: b.publish }),
  h(async (req, res) =>
    ok(res, await staffTx(t => publishShifts(req.ctx, v(req).body, t)), 'Roster published'),
  ),
);
r.patch(
  '/staff/shifts/:id',
  society(),
  can(PERM.attendanceEdit),
  write,
  validate({ params: idParam, body: b.patch }),
  h(async (req, res) =>
    ok(res, await staffTx(t => patchShift(req.ctx, v(req).params.id, v(req).body, t)), 'Shift updated'),
  ),
);
r.post(
  '/staff/shifts/:id/cancel',
  society(),
  can(PERM.attendanceEdit),
  write,
  validate({ params: idParam, body: b.cancel }),
  h(async (req, res) =>
    ok(res, await staffTx(t => cancelShift(req.ctx, v(req).params.id, v(req).body, t)), 'Shift cancelled'),
  ),
);
