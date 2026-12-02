import { Router, type Request, type RequestHandler, type Response } from 'express';
import { validate } from '../../middlewares/validate.middleware';
import { idempotency } from '../../middlewares/idempotency.middleware';
import { requireFeature as feature } from '../../middlewares/entitlement.middleware';
import { societyMiddleware } from '../../middlewares/society.middleware';
import { requirePermission as can } from '../../middlewares/permission.middleware';
import { asyncHandler } from '../../utils/asyncHandler';
import { created, ok, okList } from '../../utils/response';
import { ENT, PERM } from './parking.constants';
import { allotmentSchemas as s } from './parking.allotments.validation';
import {
  cancelAllotment,
  createAllotment,
  endAllotmentById,
  getAllotment,
  listAllotments,
  patchAllotment,
  swapAllotments,
  transferAllotment,
} from './parking.allotments.service';
import { reconcile } from './parking.charges.service';

/**
 * Part 19.1 allotment and charge routes (spec 8.6 to 8.10). Order on a route: society marker, permission (2.1), entitlement (2.2, read mode on
 * GET), validate, idempotency. `/parking/allotments/swap` is declared before `/parking/allotments/:id`. Field-level 402s (`RENTED`, charge
 * fields) are in the service.
 */
const h = (fn: (req: Request, res: Response) => Promise<unknown>): RequestHandler => asyncHandler(fn);
const v = (req: Request) => req.valid as { params: any; query: any; body: any };

export const parkingAllotmentsRoutes = Router();
const r = parkingAllotmentsRoutes;
const society = () => societyMiddleware();
const read = { mode: 'read' } as const;
const allot = ENT.allotment as never;

r.get(
  '/parking/allotments',
  society(),
  can(PERM.slotsView),
  feature(allot, read),
  validate({ query: s.allotmentList }),
  h(async (req, res) => {
    const out = await listAllotments(req.ctx, v(req).query);
    return okList(res, out.items, out.pagination);
  }),
);
r.post(
  '/parking/allotments',
  society(),
  can(PERM.slotsEdit),
  feature(allot),
  validate({ body: s.allotmentCreate }),
  idempotency(),
  h(async (req, res) => created(res, await createAllotment(req.ctx, v(req).body), 'Slot allotted')),
);
r.post(
  '/parking/allotments/swap',
  society(),
  can(PERM.slotsEdit),
  feature(ENT.swapRental as never),
  validate({ body: s.allotmentSwap }),
  idempotency(),
  h(async (req, res) => created(res, await swapAllotments(req.ctx, v(req).body), 'Slots swapped')),
);
r.get(
  '/parking/allotments/:id',
  society(),
  can(PERM.slotsView),
  feature(allot, read),
  validate({ params: s.idParam, query: s.emptyQuery }),
  h(async (req, res) => ok(res, await getAllotment(req.ctx, v(req).params.id))),
);
r.patch(
  '/parking/allotments/:id',
  society(),
  can(PERM.slotsEdit),
  feature(allot),
  validate({ params: s.idParam, body: s.allotmentPatch }),
  h(async (req, res) => ok(res, await patchAllotment(req.ctx, v(req).params.id, v(req).body), 'Saved')),
);
r.post(
  '/parking/allotments/:id/end',
  society(),
  can(PERM.slotsEdit),
  feature(allot),
  validate({ params: s.idParam, body: s.allotmentEnd }),
  h(async (req, res) =>
    ok(res, await endAllotmentById(req.ctx, v(req).params.id, v(req).body), 'Allotment ended'),
  ),
);
r.post(
  '/parking/allotments/:id/cancel',
  society(),
  can(PERM.slotsEdit),
  feature(allot),
  validate({ params: s.idParam, body: s.allotmentCancel }),
  h(async (req, res) =>
    ok(res, await cancelAllotment(req.ctx, v(req).params.id, v(req).body), 'Allotment cancelled'),
  ),
);
r.post(
  '/parking/allotments/:id/transfer',
  society(),
  can(PERM.slotsEdit),
  feature(allot),
  validate({ params: s.idParam, body: s.allotmentTransfer }),
  idempotency(),
  h(async (req, res) =>
    created(res, await transferAllotment(req.ctx, v(req).params.id, v(req).body), 'Allotment transferred'),
  ),
);
r.get(
  '/parking/charges/reconcile',
  society(),
  can(PERM.slotsView),
  feature(ENT.charges as never, read),
  validate({ query: s.reconcileQuery }),
  h(async (req, res) => {
    const out = await reconcile(req.ctx, v(req).query);
    return okList(res, out.items, out.pagination);
  }),
);
