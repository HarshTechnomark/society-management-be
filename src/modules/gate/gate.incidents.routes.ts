import { Router, type Request, type RequestHandler, type Response } from 'express';
import { validate } from '../../middlewares/validate.middleware';
import { idempotency } from '../../middlewares/idempotency.middleware';
import { requireFeature as feature } from '../../middlewares/entitlement.middleware';
import { societyMiddleware } from '../../middlewares/society.middleware';
import { requirePermission as can } from '../../middlewares/permission.middleware';
import { asyncHandler } from '../../utils/asyncHandler';
import { ok, okList } from '../../utils/response';
import { routeMeta } from '../societies/societies.guard';
import { ENT, PERM } from './gate.constants';
import { gateDevice } from './gate.middleware';
import { societyIdOf } from './gate.shared';
import * as svc from './gate.incidents.service';
import { incidentSchemas as s } from './gate.incidents.validation';

/**
 * Part 17.4 incident routes (8.9). Gate create is Allow (BR-17-61) and Idem; admin create is Idem. GET routes use `requireFeature(..., read)`.
 */
export const gateIncidentRoutes = Router();
const r = gateIncidentRoutes;
const society = () => societyMiddleware();
const read = { mode: 'read' } as const;
const h = (fn: (req: Request, res: Response) => Promise<unknown>): RequestHandler => asyncHandler(fn);
const v = (req: Request) => req.valid as { params: any; query: any; body: any };

const createdOrReplay = (res: Response, data: { duplicate: boolean }) =>
  ok(res, data, data.duplicate ? 'Already recorded' : 'Incident reported', data.duplicate ? 200 : 201);

r.post(
  '/gate/incidents',
  routeMeta({ suspended: 'allow' }),
  society(),
  can(PERM.gatePatrolCreate),
  gateDevice(),
  feature(ENT.incidents),
  validate({ body: s.gateCreate }),
  idempotency(),
  h(async (req, res) => createdOrReplay(res, await svc.create(req.ctx, v(req).body, 'GUARD'))),
);
r.get(
  '/security/incidents',
  society(),
  can(PERM.incidentsView),
  feature(ENT.incidents, read),
  validate({ query: s.list }),
  h(async (req, res) => {
    const out = await svc.list(societyIdOf(req.ctx), v(req).query);
    return okList(res, out.data, out.pagination);
  }),
);
r.post(
  '/security/incidents',
  society(),
  can(PERM.incidentsEdit),
  feature(ENT.incidents),
  validate({ body: s.adminCreate }),
  idempotency(),
  h(async (req, res) => createdOrReplay(res, await svc.create(req.ctx, v(req).body, 'ADMIN'))),
);
r.get(
  '/security/incidents/:id',
  society(),
  can(PERM.incidentsView),
  feature(ENT.incidents, read),
  validate({ params: s.idParam }),
  h(async (req, res) => ok(res, await svc.detail(societyIdOf(req.ctx), v(req).params.id))),
);
r.patch(
  '/security/incidents/:id',
  society(),
  can(PERM.incidentsEdit),
  feature(ENT.incidents),
  validate({ params: s.idParam, body: s.patch }),
  h(async (req, res) =>
    ok(res, await svc.update(req.ctx, v(req).params.id, v(req).body), 'Incident updated'),
  ),
);
