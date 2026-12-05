import { Router, type Request, type RequestHandler, type Response } from 'express';
import { validate } from '../../middlewares/validate.middleware';
import { requireFeature } from '../../middlewares/entitlement.middleware';
import { societyMiddleware } from '../../middlewares/society.middleware';
import { requirePermission as can } from '../../middlewares/permission.middleware';
import { asyncHandler } from '../../utils/asyncHandler';
import { ok, okList } from '../../utils/response';
import type { FeatureKey } from '../subscriptions/subscriptions.catalogue';
import { ENT, PERM } from './staff.constants';
import { hideReview, listReviews, publishReview } from './staff.reviews.service';
import * as s from './staff.reviews.validation';

/** Part 20.2 admin reviews (8.14), mounted before the help router so `/domestic-help/reviews` never reaches `/domestic-help/:id`. */
export const staffReviewsRoutes = Router();
const r = staffReviewsRoutes;
const reviews = (mode?: 'read') => requireFeature(ENT.reviews as FeatureKey, mode ? { mode } : undefined);
const h = (fn: (req: Request, res: Response) => Promise<unknown>): RequestHandler => asyncHandler(fn);
// parsed by `validate` with the route's Zod schemas
const v = (req: Request) => req.valid as { params: any; query: any; body: any };

r.get(
  '/domestic-help/reviews',
  societyMiddleware(),
  can(PERM.helpView),
  reviews('read'),
  validate({ query: s.reviewList }),
  h(async (req, res) => {
    const out = await listReviews(req.ctx, v(req).query);
    return okList(res, out.data, out.pagination);
  }),
);
r.post(
  '/domestic-help/reviews/:linkId/publish',
  societyMiddleware(),
  can(PERM.helpApprove),
  reviews(),
  validate({ params: s.linkParam, body: s.publish }),
  h(async (req, res) => ok(res, await publishReview(req.ctx, v(req).params.linkId, v(req).body))),
);
r.post(
  '/domestic-help/reviews/:linkId/hide',
  societyMiddleware(),
  can(PERM.helpApprove),
  reviews(),
  validate({ params: s.linkParam, body: s.hide }),
  h(async (req, res) => ok(res, await hideReview(req.ctx, v(req).params.linkId, v(req).body))),
);
