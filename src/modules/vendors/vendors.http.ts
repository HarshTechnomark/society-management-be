import type { Request, RequestHandler, Response } from 'express';
import { requireFeature } from '../../middlewares/entitlement.middleware';
import { requireRecentAuth } from '../../middlewares/recentAuth.middleware';
import { rateLimit } from '../../middlewares/rateLimit.middleware';
import { societyMiddleware } from '../../middlewares/society.middleware';
import { asyncHandler } from '../../utils/asyncHandler';
import { AppError } from '../../utils/errors';
import { tag } from '../access-control/access-control.registry';
import type { FeatureKey } from '../subscriptions/subscriptions.catalogue';
import { featureAllowed, featureNotInPlan, getEntitlements } from '../subscriptions/entitlements.service';
import { LIMITS, METER_FEATURES, type VendorsEntitlement } from './vendors.constants';

/**
 * Route building blocks of module 21 (section 8 header). Order on every route: `routeMeta` (when section 13 says), `society()`, `can(permission)`,
 * plan (`feature(key, 'read')` on GET), `validate`, conditional plan checks that need the body (`featureWhen`), step-up, rate limit,
 * `idempotency()` on the "Idem" rows, handler.
 */
export const society = (): RequestHandler => societyMiddleware();
export const feature = (key: VendorsEntitlement, mode?: 'read'): RequestHandler =>
  requireFeature(key as FeatureKey, mode ? { mode } : undefined);
export const stepUp = (): RequestHandler => tag(requireRecentAuth(), { stepUp: true });
/** Step-up only when the parsed body asks for it (8.1.5: BLACKLISTED). Place after `validate`. */
export const stepUpWhen = (pred: (req: Request) => boolean): RequestHandler => {
  const inner = requireRecentAuth();
  return tag((req, res, next) => (pred(req) ? inner(req, res, next) : next()), { stepUp: true });
};
/** A plan check that depends on the parsed body (8.0 rows 6, 20, 47); place after `validate`. Write mode. */
export const featureWhen = (key: VendorsEntitlement, pred: (req: Request) => boolean): RequestHandler => {
  const inner = requireFeature(key as FeatureKey);
  return (req, res, next) => (pred(req) ? inner(req, res, next) : next());
};
/**
 * BR-21-60: meter and reading routes pass when EITHER `assets.meter_registry_and_readings` or `billing.metered_water_slabs` is on (read grace with
 * `mode: 'read'`). Refused → `402 FEATURE_NOT_IN_PLAN` for the module 21 key, with `alsoUnlockedBy: 'billing.metered_water_slabs'`.
 */
export function anyMeterFeature(mode: 'read' | 'write' = 'write'): RequestHandler {
  return tag(
    async (req, _res, next) => {
      try {
        const societyId = req.ctx.society?.id;
        if (!societyId) throw new AppError(403, 'SOCIETY_NOT_SELECTED', 'Select a society first');
        const ent = await getEntitlements(societyId);
        if (METER_FEATURES.some(k => featureAllowed(ent, k, mode))) return next();
        const err = await featureNotInPlan(ent, METER_FEATURES[0]);
        if (err.errors?.[0]) err.errors[0].alsoUnlockedBy = METER_FEATURES[1];
        next(err);
      } catch (err) {
        next(err);
      }
    },
    { features: [...METER_FEATURES] },
  );
}
const perUser = (req: Request) => (req.ctx.user ? String(req.ctx.user.id) : null);
/** 8.1.6: 10 bank changes per hour per user. */
export const bankChangeLimit = rateLimit({
  name: 'vendor-bank-change',
  limit: LIMITS.bankChangePerHour,
  windowSeconds: 3600,
  key: perUser,
});
/** 8.1.8 / BR-21-9: 10 reveals per hour per user. */
export const bankRevealLimit = rateLimit({
  name: 'vendor-bank-reveal',
  limit: LIMITS.revealPerHour,
  windowSeconds: 3600,
  key: perUser,
});
/** 8.5.4: 10 QR sheets per hour per user. */
export const qrSheetLimit = rateLimit({
  name: 'vendor-qr-sheet',
  limit: LIMITS.qrSheetPerHour,
  windowSeconds: 3600,
  key: perUser,
});
export const h = (fn: (req: Request, res: Response) => Promise<unknown>): RequestHandler => asyncHandler(fn);
/** Parsed by `validate` with the route's Zod schemas. */
export const v = (req: Request) => req.valid as { params: any; query: any; body: any };
/** `Cache-Control: no-store` (bank reveal, 8.1.8). */
export const noStore: RequestHandler = (_req, res, next) => {
  res.setHeader('Cache-Control', 'no-store');
  next();
};
