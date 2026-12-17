import { Router, type Request, type RequestHandler, type Response } from 'express';
import { idempotency } from '../../middlewares/idempotency.middleware';
import { validate } from '../../middlewares/validate.middleware';
import { societyMiddleware } from '../../middlewares/society.middleware';
import { requirePermission as can } from '../../middlewares/permission.middleware';
import { asyncHandler } from '../../utils/asyncHandler';
import { ok, okList } from '../../utils/response';
import { routeMeta } from '../societies/societies.guard';
import { PERM } from './gate.constants';
import { gateDevice, siteOf } from './gate.middleware';
import { societyIdOf } from './gate.shared';
import * as svc from './gate.sos.service';
import { sosSchemas as s } from './gate.sos.validation';

/**
 * Part 17.4 SOS routes (8.8). BR-17-38: never `requireFeature`; every write carries `routeMeta({ suspended: 'allow' })` (CLOSED is refused by the
 * module 05 state guard). Order: routeMeta, society, permission, [gateDevice], validate (no key → 403, no device → 401, as every part). Raise answers `201`, or `200` with `duplicate: true`
 * (BR-17-40). `POST /me/sos` also takes an optional `Idempotency-Key` (module 25 11.8): a replay answers the first response; the open-SOS dedupe per flat stays.
 */
export const gateSosRoutes = Router();
const r = gateSosRoutes;
const society = () => societyMiddleware();
const open = () => routeMeta({ suspended: 'allow' });
const device = () => gateDevice();
const h = (fn: (req: Request, res: Response) => Promise<unknown>): RequestHandler => asyncHandler(fn);
const v = (req: Request) => req.valid as { params: any; query: any; body: any };

/**
 * `Idempotency-Key` optional on `POST /me/sos`: an SOS is never refused for a missing header (safety first; spec 17 does not mark the route Idem).
 * With a key the standard `idempotency()` replays / refuses reuse; without one the open-SOS dedupe per flat (BR-17-40) still applies. Left untagged,
 * so the route registry reports `idempotent: false` (the key is not required).
 */
const idemWhenKeyed = (): RequestHandler => {
  const idem = idempotency();
  return (req, res, next) => (req.get('idempotency-key') ? idem(req, res, next) : next());
};

const raised = (res: Response, data: Awaited<ReturnType<typeof svc.raise>>) =>
  ok(
    res,
    data,
    data.duplicate ? 'An SOS for this flat is already open' : 'Help is on the way',
    data.duplicate ? 200 : 201,
  );

// ------------------------------------------------------------------ resident
r.post(
  '/me/sos',
  open(),
  society(),
  can(PERM.residentHome),
  validate({ body: s.meRaise }),
  idemWhenKeyed(),
  h(async (req, res) => raised(res, await svc.raise(req.ctx, 'RESIDENT_APP', undefined, v(req).body))),
);
r.get(
  '/me/sos',
  society(),
  can(PERM.residentHome),
  validate({ query: s.meList }),
  h(async (req, res) => {
    const out = await svc.listMine(req.ctx, v(req).query);
    return okList(res, out.data, out.pagination);
  }),
);
r.get(
  '/me/sos/:id',
  society(),
  can(PERM.residentHome),
  validate({ params: s.idParam }),
  h(async (req, res) => ok(res, await svc.getMine(req.ctx, v(req).params.id))),
);
r.post(
  '/me/sos/:id/cancel',
  open(),
  society(),
  can(PERM.residentHome),
  validate({ params: s.idParam, body: s.cancel }),
  h(async (req, res) =>
    ok(res, await svc.cancel(req.ctx, v(req).params.id, v(req).body.reason ?? null), 'SOS cancelled'),
  ),
);

// ------------------------------------------------------------------ gate (paired device, BR-17-1)
r.post(
  '/gate/sos',
  open(),
  society(),
  can(PERM.gateSos),
  device(),
  validate({ body: s.gateRaise }),
  h(async (req, res) => raised(res, await svc.raise(req.ctx, 'GATE', siteOf(res), v(req).body))),
);
r.get(
  '/gate/sos/active',
  society(),
  can(PERM.gateSos),
  device(),
  h(async (req, res) => {
    res.setHeader('Cache-Control', 'no-store'); // unmasked raiser mobile (BR-27-67)
    return ok(res, await svc.activeForGate(societyIdOf(req.ctx)));
  }),
);
r.post(
  '/gate/sos/:id/acknowledge',
  open(),
  society(),
  can(PERM.gateSos),
  device(),
  validate({ params: s.idParam, body: s.acknowledge }),
  h(async (req, res) =>
    ok(res, await svc.acknowledge(req.ctx, v(req).params.id, v(req).body.clientEventId), 'Acknowledged'),
  ),
);
r.post(
  '/gate/sos/:id/responder-status',
  open(),
  society(),
  can(PERM.gateSos),
  device(),
  validate({ params: s.idParam, body: s.responder }),
  h(async (req, res) =>
    ok(res, await svc.responder(req.ctx, v(req).params.id, v(req).body.responderStatus), 'Status updated'),
  ),
);
r.post(
  '/gate/sos/:id/resolve',
  open(),
  society(),
  can(PERM.gateSos),
  device(),
  validate({ params: s.idParam, body: s.resolve }),
  h(async (req, res) => ok(res, await svc.resolve(req.ctx, v(req).params.id, v(req).body), 'SOS closed')),
);

// ------------------------------------------------------------------ admin
r.get(
  '/security/sos',
  society(),
  can(PERM.incidentsView),
  validate({ query: s.adminList }),
  h(async (req, res) => {
    const out = await svc.listAdmin(societyIdOf(req.ctx), v(req).query);
    return okList(res, out.data, out.pagination);
  }),
);
r.post(
  '/security/sos',
  open(),
  society(),
  can(PERM.incidentsEdit),
  validate({ body: s.adminRaise }),
  h(async (req, res) => raised(res, await svc.raise(req.ctx, 'ADMIN', undefined, v(req).body))),
);
r.get(
  '/security/sos/:id',
  society(),
  can(PERM.incidentsView),
  validate({ params: s.idParam }),
  h(async (req, res) => ok(res, await svc.detail(societyIdOf(req.ctx), v(req).params.id))),
);
r.post(
  '/security/sos/:id/acknowledge',
  open(),
  society(),
  can(PERM.incidentsEdit),
  validate({ params: s.idParam, body: s.acknowledge }),
  h(async (req, res) =>
    ok(res, await svc.acknowledge(req.ctx, v(req).params.id, v(req).body.clientEventId), 'Acknowledged'),
  ),
);
r.post(
  '/security/sos/:id/resolve',
  open(),
  society(),
  can(PERM.incidentsEdit),
  validate({ params: s.idParam, body: s.resolve }),
  h(async (req, res) => ok(res, await svc.resolve(req.ctx, v(req).params.id, v(req).body), 'SOS closed')),
);
