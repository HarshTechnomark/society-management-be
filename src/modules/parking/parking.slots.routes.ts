import { Router, type Request, type RequestHandler, type Response } from 'express';
import { validate } from '../../middlewares/validate.middleware';
import { idempotency } from '../../middlewares/idempotency.middleware';
import { requireFeature as feature } from '../../middlewares/entitlement.middleware';
import { societyMiddleware } from '../../middlewares/society.middleware';
import { requirePermission as can } from '../../middlewares/permission.middleware';
import { asyncHandler } from '../../utils/asyncHandler';
import { created, ok, okList } from '../../utils/response';
import { ENT, PERM } from './parking.constants';
import { slotSchemas as s } from './parking.slots.validation';
import {
  archiveSlot,
  bulkCreateSlots,
  createSlot,
  deleteSlot,
  getSlot,
  listSlots,
  patchSlot,
  restoreSlot,
} from './parking.slots.service';
import { mapOf, summary } from './parking.slots.reports';

/**
 * Part 19.1 slot routes (spec 8.2 to 8.5). Order on a route: society marker, permission (2.1), entitlement (2.2, read mode on GET), validate,
 * idempotency. Fixed paths (`/parking/slots/bulk`) come before `/parking/slots/:id`. The Premium field checks (EV, map) are in the service.
 */
const h = (fn: (req: Request, res: Response) => Promise<unknown>): RequestHandler => asyncHandler(fn);
const v = (req: Request) => req.valid as { params: any; query: any; body: any };

export const parkingSlotsRoutes = Router();
const r = parkingSlotsRoutes;
const society = () => societyMiddleware();
const read = { mode: 'read' } as const;

r.get(
  '/parking/slots',
  society(),
  can(PERM.slotsView),
  feature(ENT.structure as never, read),
  validate({ query: s.slotList }),
  h(async (req, res) => {
    const out = await listSlots(req.ctx, v(req).query);
    return okList(res, out.items, out.pagination);
  }),
);
r.post(
  '/parking/slots',
  society(),
  can(PERM.slotsCreate),
  feature(ENT.structure as never),
  validate({ body: s.slotCreate }),
  idempotency(),
  h(async (req, res) => created(res, await createSlot(req.ctx, v(req).body), 'Slot created')),
);
r.post(
  '/parking/slots/bulk',
  society(),
  can(PERM.slotsCreate),
  feature(ENT.structure as never),
  validate({ body: s.slotBulk }),
  idempotency(),
  h(async (req, res) => {
    const out = await bulkCreateSlots(req.ctx, v(req).body);
    return created(res, out, `${out.created} slots created`);
  }),
);
r.get(
  '/parking/slots/:id',
  society(),
  can(PERM.slotsView),
  feature(ENT.structure as never, read),
  validate({ params: s.idParam, query: s.emptyQuery }),
  h(async (req, res) => ok(res, await getSlot(req.ctx, v(req).params.id))),
);
r.patch(
  '/parking/slots/:id',
  society(),
  can(PERM.slotsEdit),
  feature(ENT.structure as never),
  validate({ params: s.idParam, body: s.slotPatch }),
  h(async (req, res) => ok(res, await patchSlot(req.ctx, v(req).params.id, v(req).body), 'Saved')),
);
r.delete(
  '/parking/slots/:id',
  society(),
  can(PERM.slotsDelete),
  feature(ENT.structure as never),
  validate({ params: s.idParam, query: s.versionQuery }),
  h(async (req, res) =>
    ok(res, await deleteSlot(req.ctx, v(req).params.id, v(req).query.version), 'Slot deleted'),
  ),
);
r.post(
  '/parking/slots/:id/archive',
  society(),
  can(PERM.slotsDelete),
  feature(ENT.structure as never),
  validate({ params: s.idParam, body: s.slotArchive }),
  h(async (req, res) => ok(res, await archiveSlot(req.ctx, v(req).params.id, v(req).body), 'Slot archived')),
);
r.post(
  '/parking/slots/:id/restore',
  society(),
  can(PERM.slotsEdit),
  feature(ENT.structure as never),
  validate({ params: s.idParam, body: s.slotRestore }),
  h(async (req, res) => ok(res, await restoreSlot(req.ctx, v(req).params.id, v(req).body), 'Slot restored')),
);
r.get(
  '/parking/map',
  society(),
  can(PERM.slotsView),
  feature(ENT.parkingMap as never, read),
  validate({ query: s.mapQuery }),
  h(async (req, res) => ok(res, await mapOf(req.ctx, v(req).query.locationNodeId))),
);
r.get(
  '/parking/summary',
  society(),
  can(PERM.slotsView),
  feature(ENT.structure as never, read),
  validate({ query: s.emptyQuery }),
  h(async (req, res) => ok(res, await summary(req.ctx))),
);
