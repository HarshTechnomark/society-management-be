import type { Request, RequestHandler, Response } from 'express';
import { requireFeature } from '../../middlewares/entitlement.middleware';
import { requireRecentAuth } from '../../middlewares/recentAuth.middleware';
import { rateLimit } from '../../middlewares/rateLimit.middleware';
import { societyMiddleware } from '../../middlewares/society.middleware';
import { asyncHandler } from '../../utils/asyncHandler';
import { ForbiddenError, NotFoundError } from '../../utils/errors';
import { tag } from '../access-control/access-control.registry';
import { routeMeta } from '../societies/societies.guard';
import type { FeatureKey } from '../subscriptions/subscriptions.catalogue';
import {
  featureAllowed,
  featureNotInPlan,
  getEntitlements,
  type FeatureMode,
} from '../subscriptions/entitlements.service';
import { ERR, LIMITS, type ReportsEntitlement } from './reports.constants';
import { reportMeta, type ReportMeta } from './reports.registry';

/**
 * Route building blocks of module 24 (section 8, README D6). Order on every route: `noSupport()` / `allowSuspended()` where 8 / 13 say so,
 * `society()`, `can(...)`, static `feature(key, 'read' on GET)`, `reportAccess(...)` on `:reportKey` routes, `validate`, step-up, rate
 * limit, `idempotency()` on the "Idem" rows, handler.
 */
export const society = (): RequestHandler => societyMiddleware();
/** 13: export and download-url are not reachable under a support grant. Before `society()`. */
export const noSupport = (): RequestHandler => routeMeta({ noSupportAccess: true });
/** BR-24-13: export and cancel stay allowed while SUSPENDED (module 05 allow-list). Before `society()`. */
export const allowSuspended = (): RequestHandler => routeMeta({ suspended: 'allow' });
export const feature = (key: ReportsEntitlement, mode?: 'read'): RequestHandler =>
  requireFeature(key as FeatureKey, mode ? { mode } : undefined);
export const stepUp = (): RequestHandler => tag(requireRecentAuth(), { stepUp: true });

/** Attached by `reportAccess` for the handler. */
export const metaOf = (req: Request): ReportMeta => (req as Request & { reportMeta: ReportMeta }).reportMeta;

/**
 * D6 / BR-24-11 on `:reportKey` routes, after the static permission: unknown key `404 REPORT_NOT_FOUND`, a missing `requires` permission
 * `403 PERMISSION_DENIED`, a missing set key or source feature `402 FEATURE_NOT_IN_PLAN` (`read` grace on GET).
 */
export function reportAccess(mode: FeatureMode = 'read'): RequestHandler {
  return async (req, _res, next) => {
    try {
      const meta = reportMeta(String(req.params.reportKey ?? ''));
      if (!meta) return next(new NotFoundError(ERR.reportNotFound, 'Report not found'));
      if (!meta.requires.every(p => req.ctx.permissions.has(p)))
        return next(
          new ForbiddenError(ERR.permissionDenied, 'You do not have permission to run this report'),
        );
      const ent = await getEntitlements(req.ctx.society!.id);
      for (const key of [meta.setKey, ...meta.sourceFeatures])
        if (!featureAllowed(ent, key, mode)) return next(await featureNotInPlan(ent, key as FeatureKey));
      (req as Request & { reportMeta: ReportMeta }).reportMeta = meta;
      next();
    } catch (err) {
      next(err);
    }
  };
}

const perUser = (req: Request) => (req.ctx.user ? String(req.ctx.user.id) : null);
/** 8: runs 60 a minute per user. */
export const runLimit = rateLimit({
  name: 'reports-run',
  limit: LIMITS.runsPerUserPerMinute,
  windowSeconds: 60,
  key: perUser,
});
/** 8.4: `fresh=true` 10 a minute per user (only counted when fresh is asked). */
export const freshLimit = rateLimit({
  name: 'reports-fresh',
  limit: LIMITS.freshRunsPerUserPerMinute,
  windowSeconds: 60,
  key: req => (String(req.query.fresh) === 'true' ? perUser(req) : null),
});
/** BR-24-17: 10 export requests an hour per user (the 3 active jobs per society are checked by the service). */
export const exportLimit = rateLimit({
  name: 'reports-export',
  limit: LIMITS.exportsPerUserPerHour,
  windowSeconds: 3600,
  key: perUser,
});
/** 8: reconciliation 6 a minute per society. */
export const reconcileLimit = rateLimit({
  name: 'reports-reconcile',
  limit: LIMITS.reconciliationPerSocietyPerMinute,
  windowSeconds: 60,
  key: req => (req.ctx.society ? String(req.ctx.society.id) : null),
});
/** 8.8: run-now 3 an hour per schedule. */
export const runNowLimit = rateLimit({
  name: 'reports-run-now',
  limit: LIMITS.runNowPerSchedulePerHour,
  windowSeconds: 3600,
  key: req => (req.ctx.society ? `${req.ctx.society.id}:${req.params.id}` : null),
});

export const h = (fn: (req: Request, res: Response) => Promise<unknown>): RequestHandler => asyncHandler(fn);
/** Parsed by `validate` with the route's Zod schemas. */
export const v = (req: Request) => req.valid as { params: any; query: any; body: any };
/** Download URLs are never cached. */
export const noStore: RequestHandler = (_req, res, next) => {
  res.setHeader('Cache-Control', 'no-store');
  next();
};
