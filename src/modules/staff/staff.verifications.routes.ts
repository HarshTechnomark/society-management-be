import { Router, type Request, type RequestHandler, type Response } from 'express';
import { validate } from '../../middlewares/validate.middleware';
import { idempotency } from '../../middlewares/idempotency.middleware';
import { requireFeature } from '../../middlewares/entitlement.middleware';
import { societyMiddleware } from '../../middlewares/society.middleware';
import { requirePermission as can } from '../../middlewares/permission.middleware';
import { asyncHandler } from '../../utils/asyncHandler';
import { created, ok, okList } from '../../utils/response';
import { routeMeta } from '../societies/societies.guard';
import type { FeatureKey } from '../subscriptions/subscriptions.catalogue';
import { ENT, PERM } from './staff.constants';
import {
  createVerification,
  listVerifications,
  patchVerification,
  rejectVerification,
  residentUpload,
  verificationDocumentUrl,
  verifyVerification,
} from './staff.verifications.service';
import * as s from './staff.verifications.validation';

/**
 * Part 20.1 verification routes (8.15). Mounted BEFORE `/staff/:id`. The route gate is any-of the two edit (or view) keys; the service then
 * checks the edit permission of the record's person type (`403`) and the plan feature of its verification type (`402`, 2.2).
 */
export const staffVerificationsRoutes = Router();
const r = staffVerificationsRoutes;
const society = () => societyMiddleware();
const h = (fn: (req: Request, res: Response) => Promise<unknown>): RequestHandler => asyncHandler(fn);
// parsed by `validate` with the route's Zod schemas
const v = (req: Request) => req.valid as { params: any; query: any; body: any };
const anyEdit = () => can(PERM.staffEdit, PERM.helpEdit);

r.get(
  '/staff/verifications',
  society(),
  can(PERM.staffView, PERM.helpView),
  requireFeature(ENT.policeVerification as FeatureKey, { mode: 'read' }),
  validate({ query: s.list }),
  h(async (req, res) => {
    const out = await listVerifications(req.ctx, v(req).query);
    return okList(res, out.data, out.pagination);
  }),
);
r.post(
  '/staff/verifications',
  society(),
  anyEdit(),
  validate({ body: s.create }),
  idempotency(),
  h(async (req, res) => created(res, await createVerification(req.ctx, v(req).body))),
);
r.patch(
  '/staff/verifications/:id',
  society(),
  anyEdit(),
  validate({ params: s.idParam, body: s.patch }),
  h(async (req, res) => ok(res, await patchVerification(req.ctx, v(req).params.id, v(req).body))),
);
r.post(
  '/staff/verifications/:id/verify',
  society(),
  anyEdit(),
  validate({ params: s.idParam, body: s.verify }),
  h(async (req, res) => ok(res, await verifyVerification(req.ctx, v(req).params.id, v(req).body))),
);
r.post(
  '/staff/verifications/:id/reject',
  society(),
  anyEdit(),
  validate({ params: s.idParam, body: s.reject }),
  h(async (req, res) => ok(res, await rejectVerification(req.ctx, v(req).params.id, v(req).body))),
);
r.get(
  '/staff/verifications/:id/document-url',
  routeMeta({ noSupportAccess: true }),
  society(),
  anyEdit(),
  validate({ params: s.idParam, query: s.documentQuery }),
  h(async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    return ok(res, await verificationDocumentUrl(req.ctx, v(req).params.id, v(req).query));
  }),
);
r.post(
  '/me/domestic-help/links/:linkId/verifications',
  society(),
  can(PERM.householdEdit),
  requireFeature(ENT.policeVerification as FeatureKey),
  validate({ params: s.linkParam, body: s.residentUpload }),
  idempotency(),
  h(async (req, res) => created(res, await residentUpload(req.ctx, v(req).params.linkId, v(req).body))),
);
