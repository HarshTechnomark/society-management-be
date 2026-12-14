import type { Request, RequestHandler, Response } from 'express';
import { requireFeature } from '../../middlewares/entitlement.middleware';
import { requirePermission } from '../../middlewares/permission.middleware';
import { societyMiddleware } from '../../middlewares/society.middleware';
import { idempotency } from '../../middlewares/idempotency.middleware';
import { asyncHandler } from '../../utils/asyncHandler';
import { routeMeta } from '../societies/societies.guard';
import type { FeatureKey } from '../subscriptions/subscriptions.catalogue';
import type { CommunityEntitlement, CommunityPermission } from './community.constants';

/**
 * Route building blocks of module 26 (8 header). Order on every route: `society()`, `can(...)`, `feature(key, 'read')` on GET (write mode
 * otherwise), `validate`, `featureWhen` for body-dependent plan checks, `idem()` on the "Idempotency-Key" rows, handler. No route carries
 * `routeMeta({ suspended: 'allow' })` (2.3). Routes that show reporter identity or contact requests start with `noSupport()` (13.1; it must come BEFORE `society()`).
 */
export const society = (): RequestHandler => societyMiddleware();
export const can = (...anyOf: CommunityPermission[]): RequestHandler => requirePermission(...anyOf);
export const feature = (key: CommunityEntitlement, mode?: 'read'): RequestHandler =>
  requireFeature(key as FeatureKey, mode ? { mode } : undefined);
/** A plan check that depends on the parsed body (fee modes, contact requests); place after `validate`. Write mode. */
export const featureWhen = (key: CommunityEntitlement, pred: (req: Request) => boolean): RequestHandler => {
  const inner = requireFeature(key as FeatureKey);
  return (req, res, next) => (pred(req) ? inner(req, res, next) : next());
};
/** `Idempotency-Key` required (8.1 rows marked Idempotency-Key). */
export const idem = (): RequestHandler => idempotency();
/** 13.1: support sessions never see reporter identity or contact requests. */
export const noSupport = (): RequestHandler => routeMeta({ noSupportAccess: true });
export const h = (fn: (req: Request, res: Response) => Promise<unknown>): RequestHandler => asyncHandler(fn);
/** Parsed by `validate` with the route's Zod schemas. */
export const v = (req: Request) => req.valid as { params: any; query: any; body: any };
