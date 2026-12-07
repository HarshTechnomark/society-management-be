import type { Request, RequestHandler, Response } from 'express';
import { requireFeature } from '../../middlewares/entitlement.middleware';
import { requireRecentAuth } from '../../middlewares/recentAuth.middleware';
import { rateLimit } from '../../middlewares/rateLimit.middleware';
import { societyMiddleware } from '../../middlewares/society.middleware';
import { asyncHandler } from '../../utils/asyncHandler';
import { tag } from '../access-control/access-control.registry';
import { routeMeta } from '../societies/societies.guard';
import type { FeatureKey } from '../subscriptions/subscriptions.catalogue';
import { LIMITS, type DocumentsEntitlement } from './documents.constants';

/**
 * Route building blocks of module 23 (section 8 header). Order on every route: `noSupport()` where 13.x says so, `society()`, `can(...)`, plan
 * (`feature(key, 'read')` on GET), `validate`, plan checks that need the parsed input (`featureWhen`), step-up, rate limit, `idempotency()` on
 * the "Idem" rows, handler.
 */
export const society = (): RequestHandler => societyMiddleware();
/** Download, register, export and nomination routes (BR-23-8, BR-23-45, 13.x): support sessions get 404. Before `society()`. */
export const noSupport = (): RequestHandler => routeMeta({ noSupportAccess: true });
export const feature = (key: DocumentsEntitlement, mode?: 'read'): RequestHandler =>
  requireFeature(key as FeatureKey, mode ? { mode } : undefined);
export const stepUp = (): RequestHandler => tag(requireRecentAuth(), { stepUp: true });
/** A plan check that depends on the parsed input (`q` → text search, pack kind, expiry fields); place after `validate`. */
export const featureWhen = (
  key: DocumentsEntitlement,
  pred: (req: Request) => boolean,
  mode?: 'read',
): RequestHandler => {
  const inner = requireFeature(key as FeatureKey, mode ? { mode } : undefined);
  return (req, res, next) => (pred(req) ? inner(req, res, next) : next());
};
const perUser = (req: Request) => (req.ctx.user ? String(req.ctx.user.id) : null);
/** BR-23-25: public verification, 30 a minute per IP. */
export const verifyLimit = rateLimit({
  name: 'documents-verify',
  limit: LIMITS.verifyPerMinute,
  windowSeconds: 60,
  key: req => req.ip ?? null,
});
/** 8.5: more than 10 certificate requests a day per resident → 429. */
export const certificateRequestLimit = rateLimit({
  name: 'documents-certificate-request',
  limit: LIMITS.certificateRequestsPerDay,
  windowSeconds: 86_400,
  key: perUser,
});
/** 8.6: register exports 10 an hour per user. */
export const registerExportLimit = rateLimit({
  name: 'documents-register-export',
  limit: LIMITS.registerExportsPerHour,
  windowSeconds: 3600,
  key: perUser,
});
export const h = (fn: (req: Request, res: Response) => Promise<unknown>): RequestHandler => asyncHandler(fn);
/** Parsed by `validate` with the route's Zod schemas. */
export const v = (req: Request) => req.valid as { params: any; query: any; body: any };
/** Download URLs are never cached. */
export const noStore: RequestHandler = (_req, res, next) => {
  res.setHeader('Cache-Control', 'no-store');
  next();
};
