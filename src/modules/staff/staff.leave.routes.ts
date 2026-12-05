import { Router, type Request, type RequestHandler, type Response } from 'express';
import { validate } from '../../middlewares/validate.middleware';
import { idempotency } from '../../middlewares/idempotency.middleware';
import { requireFeature } from '../../middlewares/entitlement.middleware';
import { societyMiddleware } from '../../middlewares/society.middleware';
import { requirePermission as can } from '../../middlewares/permission.middleware';
import { asyncHandler } from '../../utils/asyncHandler';
import { created, ok, okList } from '../../utils/response';
import type { FeatureKey } from '../subscriptions/subscriptions.catalogue';
import { ENT, PERM } from './staff.constants';
import {
  approveLeave,
  cancelLeaveAdmin,
  createAdminLeave,
  listLeave,
  rejectLeave,
} from './staff.leave.service';
import { leaveQueries as q, leaveSchemas as b } from './staff.leave.validation';
import { idParam } from './staff.roster.validation';
import { staffTx } from './staff.shared';

/** Part 20.3 admin leave routes (8.18): society, permission, entitlement (`read` on GET), validate, idempotency on create. */
export const staffLeaveRoutes = Router();
const r = staffLeaveRoutes;
const society = () => societyMiddleware();
const read = requireFeature(ENT.leave as FeatureKey, { mode: 'read' });
const write = requireFeature(ENT.leave as FeatureKey);

const v = (req: Request) => req.valid as { params: any; query: any; body: any };
const h = (fn: (req: Request, res: Response) => Promise<unknown>): RequestHandler => asyncHandler(fn);

r.get(
  '/staff/leave',
  society(),
  can(PERM.attendanceView),
  read,
  validate({ query: q.list }),
  h(async (req, res) => {
    const out = await listLeave(req.ctx, v(req).query);
    return okList(res, out.items, out.pagination);
  }),
);
r.post(
  '/staff/leave',
  society(),
  can(PERM.attendanceEdit),
  write,
  validate({ body: b.create }),
  idempotency(),
  h(async (req, res) =>
    created(res, await staffTx(t => createAdminLeave(req.ctx, v(req).body, t)), 'Leave recorded'),
  ),
);
r.post(
  '/staff/leave/:id/approve',
  society(),
  can(PERM.attendanceEdit),
  write,
  validate({ params: idParam, body: b.approve }),
  h(async (req, res) =>
    ok(res, await staffTx(t => approveLeave(req.ctx, v(req).params.id, v(req).body, t)), 'Leave approved'),
  ),
);
r.post(
  '/staff/leave/:id/reject',
  society(),
  can(PERM.attendanceEdit),
  write,
  validate({ params: idParam, body: b.reject }),
  h(async (req, res) =>
    ok(res, await staffTx(t => rejectLeave(req.ctx, v(req).params.id, v(req).body, t)), 'Leave rejected'),
  ),
);
r.post(
  '/staff/leave/:id/cancel',
  society(),
  can(PERM.attendanceEdit),
  write,
  validate({ params: idParam, body: b.cancel }),
  h(async (req, res) =>
    ok(
      res,
      await staffTx(t => cancelLeaveAdmin(req.ctx, v(req).params.id, v(req).body, t)),
      'Leave cancelled',
    ),
  ),
);
