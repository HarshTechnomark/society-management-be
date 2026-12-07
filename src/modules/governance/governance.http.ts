import type { Request, RequestHandler, Response } from 'express';
import { requireFeature } from '../../middlewares/entitlement.middleware';
import { requireRecentAuth } from '../../middlewares/recentAuth.middleware';
import { rateLimit } from '../../middlewares/rateLimit.middleware';
import { societyMiddleware } from '../../middlewares/society.middleware';
import { asyncHandler } from '../../utils/asyncHandler';
import { tag } from '../access-control/access-control.registry';
import type { FeatureKey } from '../subscriptions/subscriptions.catalogue';
import { LIMITS, type GovernanceEntitlement } from './governance.constants';

/**
 * Route building blocks of module 22 (section 8 header). Order on every route: `society()`, `can(permission)`, plan (`feature(key, 'read')`
 * on GET), `validate`, conditional plan checks that need the body (`featureWhen`), step-up, rate limit, `idempotency()` on the "Idem" rows
 * (never on ballots, BR-22-76), handler. No route carries `routeMeta({ suspended: 'allow' })` (BR-22-84).
 */
export const society = (): RequestHandler => societyMiddleware();
export const feature = (key: GovernanceEntitlement, mode?: 'read'): RequestHandler =>
  requireFeature(key as FeatureKey, mode ? { mode } : undefined);
export const stepUp = (): RequestHandler => tag(requireRecentAuth(), { stepUp: true });
/** A plan check that depends on the parsed body (FORMAL poll, eligibility rules, AGM e-voting); place after `validate`. Write mode. */
export const featureWhen = (key: GovernanceEntitlement, pred: (req: Request) => boolean): RequestHandler => {
  const inner = requireFeature(key as FeatureKey);
  return (req, res, next) => (pred(req) ? inner(req, res, next) : next());
};
const perUser = (req: Request) => (req.ctx.user ? String(req.ctx.user.id) : null);
/** 13.1: ballots 10 a minute per user. */
export const ballotLimit = rateLimit({
  name: 'governance-ballot',
  limit: LIMITS.ballotsPerMinute,
  windowSeconds: 60,
  key: perUser,
});
/** 13.1: QR check-in 20 a minute per user. */
export const checkInLimit = rateLimit({
  name: 'governance-check-in',
  limit: LIMITS.checkInsPerMinute,
  windowSeconds: 60,
  key: perUser,
});
export const h = (fn: (req: Request, res: Response) => Promise<unknown>): RequestHandler => asyncHandler(fn);
/** Parsed by `validate` with the route's Zod schemas. */
export const v = (req: Request) => req.valid as { params: any; query: any; body: any };
/** Ballot and roll responses are never cached. */
export const noStore: RequestHandler = (_req, res, next) => {
  res.setHeader('Cache-Control', 'no-store');
  next();
};
