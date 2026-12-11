import { Router, type Request, type RequestHandler, type Response } from 'express';
import { validate } from '../../middlewares/validate.middleware';
import { idempotency } from '../../middlewares/idempotency.middleware';
import { requireFeature } from '../../middlewares/entitlement.middleware';
import { societyMiddleware } from '../../middlewares/society.middleware';
import { requirePermission as can, publicRoute } from '../../middlewares/permission.middleware';
import { rateLimit } from '../../middlewares/rateLimit.middleware';
import { asyncHandler } from '../../utils/asyncHandler';
import { created, ok, okList } from '../../utils/response';
import { routeMeta } from '../societies/societies.guard';
import { ENT, PERM } from './gate.constants';
import { meSchemas as s } from './gate.me.validation';
import {
  allowMyHandover,
  cancelMyPass,
  createMyPass,
  decideMyVisitor,
  getMyPass,
  getMyVisitor,
  listMyDeliveries,
  listMyPasses,
  listMyVisitors,
  myVisitorPhotoUrl,
  regenerateMyPass,
} from './gate.me.service';
import { publicPass } from './gate.passes.core';

/**
 * Resident routes of part 17.3 (8.1 resident table, 8.10, 8.7.4): `ctx.unitIds` only. Approve, deny and allow-handover stay open in a SUSPENDED society
 * (BR-17-61); the pass detail, deliveries and photo links carry `noSupportAccess` (section 13).
 */
export const gateMeRoutes = Router();
const r = gateMeRoutes;
const society = () => societyMiddleware();
const feature = (k: string, read = false) =>
  requireFeature(k as Parameters<typeof requireFeature>[0], read ? { mode: 'read' } : {});
const open = () => routeMeta({ suspended: 'allow' });
const noSupport = () => routeMeta({ noSupportAccess: true });
const h = (fn: (req: Request, res: Response) => Promise<unknown>): RequestHandler => asyncHandler(fn);
const v = (req: Request) => req.valid;

// ---- public pass page (module 25 share link `/p/<qrToken>`): no sign-in, rate limited per IP, no-store
r.get(
  '/public/passes/:token',
  publicRoute(),
  rateLimit({ name: 'gate-public-pass', limit: 30, windowSeconds: 60, key: req => req.ip ?? null }),
  validate({ params: s.publicPassParam }),
  h(async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    return ok(res, await publicPass(v(req).params.token));
  }),
);

// ---- visits
r.get(
  '/me/visitors',
  society(),
  can(PERM.residentVisitorsView),
  feature(ENT.walkIn, true),
  validate({ query: s.visitors }),
  h(async (req, res) => {
    const x = await listMyVisitors(req.ctx, v(req).query);
    return okList(res, x.items, x.pagination);
  }),
);
r.get(
  '/me/visitors/:id',
  society(),
  can(PERM.residentVisitorsView),
  feature(ENT.walkIn, true),
  validate({ params: s.idParam }),
  h(async (req, res) => ok(res, await getMyVisitor(req.ctx, v(req).params.id))),
);
r.get(
  '/me/visitors/:id/photo-url',
  noSupport(),
  society(),
  can(PERM.residentVisitorsView),
  feature(ENT.walkIn, true),
  validate({ params: s.idParam }),
  h(async (req, res) => ok(res, await myVisitorPhotoUrl(req.ctx, v(req).params.id))),
);
r.post(
  '/me/visitors/:id/approve',
  open(),
  society(),
  can(PERM.residentVisitorsApprove),
  feature(ENT.walkIn),
  validate({ params: s.idParam, body: s.approve }),
  h(async (req, res) => ok(res, await decideMyVisitor(req.ctx, v(req).params.id, 'APPROVE'), 'Approved')),
);
r.post(
  '/me/visitors/:id/deny',
  open(),
  society(),
  can(PERM.residentVisitorsApprove),
  feature(ENT.walkIn),
  validate({ params: s.idParam, body: s.deny }),
  h(async (req, res) =>
    ok(res, await decideMyVisitor(req.ctx, v(req).params.id, 'DENY', v(req).body.reason), 'Denied'),
  ),
);

// ---- passes
r.get(
  '/me/visitor-passes',
  society(),
  can(PERM.residentVisitorsView),
  feature(ENT.preApproved, true),
  validate({ query: s.passes }),
  h(async (req, res) => {
    const x = await listMyPasses(req.ctx, v(req).query);
    return okList(res, x.items, x.pagination);
  }),
);
r.post(
  '/me/visitor-passes',
  society(),
  can(PERM.residentVisitorsCreate),
  feature(ENT.preApproved),
  validate({ body: s.createPass }),
  idempotency(),
  h(async (req, res) => created(res, await createMyPass(req.ctx, v(req).body), 'Pass created')),
);
r.get(
  '/me/visitor-passes/:id',
  noSupport(),
  society(),
  can(PERM.residentVisitorsView),
  feature(ENT.preApproved, true),
  validate({ params: s.idParam }),
  h(async (req, res) => ok(res, await getMyPass(req.ctx, v(req).params.id))),
);
r.post(
  '/me/visitor-passes/:id/cancel',
  society(),
  can(PERM.residentVisitorsCreate),
  validate({ params: s.idParam, body: s.cancelPass }),
  h(async (req, res) =>
    ok(res, await cancelMyPass(req.ctx, v(req).params.id, v(req).body), 'Pass cancelled'),
  ),
);
r.post(
  '/me/visitor-passes/:id/regenerate-code',
  society(),
  can(PERM.residentVisitorsCreate),
  feature(ENT.preApproved),
  validate({ params: s.idParam, body: s.regenerate }),
  h(async (req, res) =>
    ok(res, await regenerateMyPass(req.ctx, v(req).params.id, v(req).body.version), 'New code ready'),
  ),
);

// ---- parcels
r.get(
  '/me/deliveries',
  noSupport(),
  society(),
  can(PERM.residentVisitorsView),
  feature(ENT.parcels, true),
  validate({ query: s.deliveries }),
  h(async (req, res) => {
    const x = await listMyDeliveries(req.ctx, v(req).query);
    return okList(res, x.items, x.pagination);
  }),
);
r.post(
  '/me/deliveries/:id/allow-handover',
  open(),
  society(),
  can(PERM.residentVisitorsApprove),
  feature(ENT.parcels),
  validate({ params: s.idParam, body: s.allowHandover }),
  h(async (req, res) =>
    ok(res, await allowMyHandover(req.ctx, v(req).params.id, v(req).body.collectorName), 'Handover allowed'),
  ),
);
