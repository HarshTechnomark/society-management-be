import { Router, type Request, type RequestHandler, type Response } from 'express';
import { validate } from '../../middlewares/validate.middleware';
import { idempotency } from '../../middlewares/idempotency.middleware';
import { requireFeature } from '../../middlewares/entitlement.middleware';
import { societyMiddleware } from '../../middlewares/society.middleware';
import { requirePermission as can } from '../../middlewares/permission.middleware';
import { asyncHandler } from '../../utils/asyncHandler';
import { created, noContent, ok, okList } from '../../utils/response';
import { routeMeta } from '../societies/societies.guard';
import type { FeatureKey } from '../subscriptions/subscriptions.catalogue';
import { ENT, PERM } from './staff.constants';
import {
  blacklistStaff,
  createStaff,
  deleteStaff,
  endLogin,
  exitStaff,
  inviteLogin,
  listStaff,
  patchStaff,
  reactivateStaff,
  regenerateStaffCredential,
  staffCredential,
  staffDetail,
  suspendStaff,
  unblacklistStaff,
} from './staff.people.service';
import * as s from './staff.people.validation';

/**
 * Part 20.1 society staff routes (8.2 – 8.8). Order on every route: routeMeta (credential: `noSupportAccess`), society, permission (two keys =
 * two `can()`), plan (`read` on GET), validate, idempotency (the "Idem" rows of 8.1). Mounted after the literal `/staff/*` routers.
 */
export const staffPeopleRoutes = Router();
const r = staffPeopleRoutes;
const society = () => societyMiddleware();
const worker = (mode?: 'read') => requireFeature(ENT.workerMaster as FeatureKey, mode ? { mode } : undefined);
const h = (fn: (req: Request, res: Response) => Promise<unknown>): RequestHandler => asyncHandler(fn);
// parsed by `validate` with the route's Zod schemas
const v = (req: Request) => req.valid as { params: any; query: any; body: any };

r.get(
  '/staff',
  society(),
  can(PERM.staffView),
  worker('read'),
  validate({ query: s.list }),
  h(async (req, res) => {
    const out = await listStaff(req.ctx, v(req).query);
    return okList(res, out.data, out.pagination);
  }),
);
r.post(
  '/staff',
  society(),
  can(PERM.staffCreate),
  worker(),
  validate({ body: s.create }),
  idempotency(),
  h(async (req, res) => created(res, await createStaff(req.ctx, v(req).body))),
);
r.get(
  '/staff/:id',
  society(),
  can(PERM.staffView),
  worker('read'),
  validate({ params: s.idParam, query: s.detailQuery }),
  h(async (req, res) =>
    ok(res, await staffDetail(req.ctx, v(req).params.id, { reveal: v(req).query.reveal === 'contacts' })),
  ),
);
r.patch(
  '/staff/:id',
  society(),
  can(PERM.staffEdit),
  worker(),
  validate({ params: s.idParam, body: s.patch }),
  h(async (req, res) => ok(res, await patchStaff(req.ctx, v(req).params.id, v(req).body))),
);
r.delete(
  '/staff/:id',
  society(),
  can(PERM.staffDelete),
  worker(),
  validate({ params: s.idParam, body: s.reasonBody }),
  h(async (req, res) => {
    await deleteStaff(req.ctx, v(req).params.id, v(req).body);
    return noContent(res);
  }),
);
r.post(
  '/staff/:id/suspend',
  society(),
  can(PERM.staffEdit),
  worker(),
  validate({ params: s.idParam, body: s.reasonBody }),
  h(async (req, res) => ok(res, await suspendStaff(req.ctx, v(req).params.id, v(req).body))),
);
r.post(
  '/staff/:id/reactivate',
  society(),
  can(PERM.staffEdit),
  worker(),
  validate({ params: s.idParam, body: s.versionBody }),
  h(async (req, res) => ok(res, await reactivateStaff(req.ctx, v(req).params.id, v(req).body))),
);
r.post(
  '/staff/:id/exit',
  society(),
  can(PERM.staffEdit),
  worker(),
  validate({ params: s.idParam, body: s.exitBody }),
  h(async (req, res) => ok(res, await exitStaff(req.ctx, v(req).params.id, v(req).body))),
);
r.post(
  '/staff/:id/login-invite',
  society(),
  can(PERM.staffEdit),
  can(PERM.membersCreate),
  worker(),
  validate({ params: s.idParam, body: s.inviteBody }),
  idempotency(),
  h(async (req, res) => created(res, await inviteLogin(req.ctx, v(req).params.id, v(req).body))),
);
r.post(
  '/staff/:id/login-end',
  society(),
  can(PERM.staffEdit),
  can(PERM.membersDelete),
  worker(),
  validate({ params: s.idParam, body: s.reasonBody }),
  h(async (req, res) => ok(res, await endLogin(req.ctx, v(req).params.id, v(req).body))),
);
r.get(
  '/staff/:id/credential',
  routeMeta({ noSupportAccess: true }),
  society(),
  can(PERM.staffEdit),
  worker('read'),
  validate({ params: s.idParam }),
  h(async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    return ok(res, await staffCredential(req.ctx, v(req).params.id));
  }),
);
r.post(
  '/staff/:id/credential/regenerate',
  routeMeta({ noSupportAccess: true }),
  society(),
  can(PERM.staffEdit),
  worker(),
  validate({ params: s.idParam, body: s.regenerateBody }),
  h(async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    return ok(res, await regenerateStaffCredential(req.ctx, v(req).params.id, v(req).body));
  }),
);
r.post(
  '/staff/:id/blacklist',
  society(),
  can(PERM.staffEdit),
  can(PERM.visitorsEdit),
  requireFeature(ENT.blacklist as FeatureKey),
  validate({ params: s.idParam, body: s.reasonBody }),
  h(async (req, res) => ok(res, await blacklistStaff(req.ctx, v(req).params.id, v(req).body))),
);
r.post(
  '/staff/:id/unblacklist',
  society(),
  can(PERM.staffEdit),
  can(PERM.visitorsEdit),
  requireFeature(ENT.blacklist as FeatureKey),
  validate({ params: s.idParam, body: s.reasonBody }),
  h(async (req, res) => ok(res, await unblacklistStaff(req.ctx, v(req).params.id, v(req).body))),
);
