import { Router, type Request, type RequestHandler, type Response } from 'express';
import { validate } from '../../middlewares/validate.middleware';
import { idempotency } from '../../middlewares/idempotency.middleware';
import { requireFeature } from '../../middlewares/entitlement.middleware';
import { societyMiddleware } from '../../middlewares/society.middleware';
import { requirePermission as can } from '../../middlewares/permission.middleware';
import { asyncHandler } from '../../utils/asyncHandler';
import { created, ok, okList } from '../../utils/response';
import type { FeatureKey } from '../subscriptions/subscriptions.catalogue';
import { ENT, PERM } from './parking.constants';
import {
  issueSticker,
  listStickers,
  loseSticker,
  renewSticker,
  replaceSticker,
  returnSticker,
  revokeSticker,
} from './parking.stickers.service';
import * as s from './parking.stickers.validation';

/** Part 19.2 sticker routes (8.13). Order: society, permission, plan (`read` on GET), validate, idempotency (issue, replace, renew). */
export const parkingStickersRoutes = Router();
const r = parkingStickersRoutes;
const society = () => societyMiddleware();
const stickers = (mode?: 'read') => requireFeature(ENT.stickers as FeatureKey, mode ? { mode } : undefined);
const h = (fn: (req: Request, res: Response) => Promise<unknown>): RequestHandler => asyncHandler(fn);
// parsed by `validate` with the route's Zod schemas
const v = (req: Request) => req.valid as { params: any; query: any; body: any };
const P = '/parking/stickers';

r.get(
  P,
  society(),
  can(PERM.vehiclesView),
  stickers('read'),
  validate({ query: s.list }),
  h(async (req, res) => {
    const out = await listStickers(req.ctx, v(req).query);
    return okList(res, out.data, out.pagination);
  }),
);
r.post(
  P,
  society(),
  can(PERM.vehiclesEdit),
  stickers(),
  validate({ body: s.issue }),
  idempotency(),
  h(async (req, res) => created(res, await issueSticker(req.ctx, v(req).body))),
);
r.post(
  `${P}/:id/return`,
  society(),
  can(PERM.vehiclesEdit),
  stickers(),
  validate({ params: s.idParam, body: s.returnBody }),
  h(async (req, res) => ok(res, await returnSticker(req.ctx, v(req).params.id, v(req).body))),
);
r.post(
  `${P}/:id/lost`,
  society(),
  can(PERM.vehiclesEdit),
  stickers(),
  validate({ params: s.idParam, body: s.lostBody }),
  h(async (req, res) => ok(res, await loseSticker(req.ctx, v(req).params.id, v(req).body))),
);
r.post(
  `${P}/:id/revoke`,
  society(),
  can(PERM.vehiclesEdit),
  stickers(),
  validate({ params: s.idParam, body: s.revokeBody }),
  h(async (req, res) => ok(res, await revokeSticker(req.ctx, v(req).params.id, v(req).body))),
);
r.post(
  `${P}/:id/replace`,
  society(),
  can(PERM.vehiclesEdit),
  stickers(),
  validate({ params: s.idParam, body: s.replaceBody }),
  idempotency(),
  h(async (req, res) => created(res, await replaceSticker(req.ctx, v(req).params.id, v(req).body))),
);
r.post(
  `${P}/:id/renew`,
  society(),
  can(PERM.vehiclesEdit),
  stickers(),
  requireFeature(ENT.stickerRenewal as FeatureKey),
  validate({ params: s.idParam, body: s.renewBody }),
  idempotency(),
  h(async (req, res) => ok(res, await renewSticker(req.ctx, v(req).params.id, v(req).body))),
);
