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
import { ENT, PERM, type StaffEntitlement } from './staff.constants';
import {
  approveHelp,
  blacklistHelp,
  createAdminAbsence,
  createHelp,
  createHelpLink,
  deleteHelp,
  endHelpLink,
  helpCredential,
  helpDetail,
  listHelps,
  patchHelp,
  patchHelpLink,
  reactivateHelp,
  regenerateHelpCredential,
  rejectHelp,
  suspendHelp,
  unblacklistHelp,
} from './staff.helps.service';
import * as s from './staff.helps.validation';

/**
 * Part 20.2 admin domestic help (8.9 – 8.13, 8.7 / 8.8 help side). Order: routeMeta, society, permission (two keys = two `can()`), plan (`read` on
 * GET), validate, idempotency. `/domestic-help/links/:linkId*` are declared before `/domestic-help/:id*`.
 */
export const staffHelpsRoutes = Router();
const r = staffHelpsRoutes;
const society = () => societyMiddleware();
const plan = (key: StaffEntitlement, mode?: 'read') =>
  requireFeature(key as FeatureKey, mode ? { mode } : undefined);
const master = (mode?: 'read') => plan(ENT.workerMaster, mode);
const h = (fn: (req: Request, res: Response) => Promise<unknown>): RequestHandler => asyncHandler(fn);
// parsed by `validate` with the route's Zod schemas
const v = (req: Request) => req.valid as { params: any; query: any; body: any };

// ---- links (literal sub-path first)
r.patch(
  '/domestic-help/links/:linkId',
  society(),
  can(PERM.helpEdit),
  plan(ENT.multiFlatLinking),
  validate({ params: s.linkParam, body: s.linkPatch }),
  h(async (req, res) => ok(res, await patchHelpLink(req.ctx, v(req).params.linkId, v(req).body))),
);
r.post(
  '/domestic-help/links/:linkId/end',
  society(),
  can(PERM.helpEdit),
  plan(ENT.multiFlatLinking),
  validate({ params: s.linkParam, body: s.linkEnd }),
  h(async (req, res) => ok(res, await endHelpLink(req.ctx, v(req).params.linkId, v(req).body))),
);

// ---- register
r.get(
  '/domestic-help',
  society(),
  can(PERM.helpView),
  master('read'),
  validate({ query: s.helpList }),
  h(async (req, res) => {
    const out = await listHelps(req.ctx, v(req).query);
    return okList(res, out.data, out.pagination);
  }),
);
r.post(
  '/domestic-help',
  society(),
  can(PERM.helpCreate),
  master(),
  validate({ body: s.helpCreate }),
  idempotency(),
  h(async (req, res) => created(res, await createHelp(req.ctx, v(req).body))),
);
r.get(
  '/domestic-help/:id',
  society(),
  can(PERM.helpView),
  master('read'),
  validate({ params: s.idParam, query: s.detailQuery }),
  h(async (req, res) =>
    ok(res, await helpDetail(req.ctx, v(req).params.id, { reveal: v(req).query.reveal === 'contacts' })),
  ),
);
r.patch(
  '/domestic-help/:id',
  society(),
  can(PERM.helpEdit),
  master(),
  validate({ params: s.idParam, body: s.helpPatch }),
  h(async (req, res) => ok(res, await patchHelp(req.ctx, v(req).params.id, v(req).body))),
);
r.delete(
  '/domestic-help/:id',
  society(),
  can(PERM.helpDelete),
  master(),
  validate({ params: s.idParam, body: s.withReason }),
  h(async (req, res) => {
    await deleteHelp(req.ctx, v(req).params.id, v(req).body);
    return noContent(res);
  }),
);
r.post(
  '/domestic-help/:id/approve',
  society(),
  can(PERM.helpApprove),
  master(),
  validate({ params: s.idParam, body: s.versionOnly }),
  h(async (req, res) => ok(res, await approveHelp(req.ctx, v(req).params.id, v(req).body))),
);
r.post(
  '/domestic-help/:id/reject',
  society(),
  can(PERM.helpApprove),
  master(),
  validate({ params: s.idParam, body: s.withReason }),
  h(async (req, res) => ok(res, await rejectHelp(req.ctx, v(req).params.id, v(req).body))),
);
r.post(
  '/domestic-help/:id/suspend',
  society(),
  can(PERM.helpEdit),
  master(),
  validate({ params: s.idParam, body: s.withReason }),
  h(async (req, res) => ok(res, await suspendHelp(req.ctx, v(req).params.id, v(req).body))),
);
r.post(
  '/domestic-help/:id/reactivate',
  society(),
  can(PERM.helpEdit),
  master(),
  validate({ params: s.idParam, body: s.versionOnly }),
  h(async (req, res) => ok(res, await reactivateHelp(req.ctx, v(req).params.id, v(req).body))),
);
r.post(
  '/domestic-help/:id/blacklist',
  society(),
  can(PERM.helpEdit),
  can(PERM.visitorsEdit),
  plan(ENT.blacklist),
  validate({ params: s.idParam, body: s.withReason }),
  h(async (req, res) => ok(res, await blacklistHelp(req.ctx, v(req).params.id, v(req).body))),
);
r.post(
  '/domestic-help/:id/unblacklist',
  society(),
  can(PERM.helpEdit),
  can(PERM.visitorsEdit),
  plan(ENT.blacklist),
  validate({ params: s.idParam, body: s.withReason }),
  h(async (req, res) => ok(res, await unblacklistHelp(req.ctx, v(req).params.id, v(req).body))),
);
r.post(
  '/domestic-help/:id/links',
  society(),
  can(PERM.helpEdit),
  plan(ENT.multiFlatLinking),
  validate({ params: s.idParam, body: s.linkCreate }),
  idempotency(),
  h(async (req, res) => created(res, await createHelpLink(req.ctx, v(req).params.id, v(req).body))),
);
r.post(
  '/domestic-help/:id/absences',
  society(),
  can(PERM.helpEdit),
  plan(ENT.leaveIntimation),
  validate({ params: s.idParam, body: s.absenceCreate }),
  idempotency(),
  h(async (req, res) => created(res, await createAdminAbsence(req.ctx, v(req).params.id, v(req).body))),
);
r.get(
  '/domestic-help/:id/credential',
  routeMeta({ noSupportAccess: true }),
  society(),
  can(PERM.helpEdit),
  master(),
  validate({ params: s.idParam }),
  h(async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    return ok(res, await helpCredential(req.ctx, v(req).params.id));
  }),
);
r.post(
  '/domestic-help/:id/credential/regenerate',
  routeMeta({ noSupportAccess: true }),
  society(),
  can(PERM.helpEdit),
  master(),
  validate({ params: s.idParam, body: s.regenerate }),
  h(async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    return ok(res, await regenerateHelpCredential(req.ctx, v(req).params.id, v(req).body));
  }),
);
