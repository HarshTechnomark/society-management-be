import { Router, type RequestHandler } from 'express';
import { validate } from '../../middlewares/validate.middleware';
import { authenticatedOnly, requirePermission as can } from '../../middlewares/permission.middleware';
import { societyMiddleware } from '../../middlewares/society.middleware';
import { requireFeature } from '../../middlewares/entitlement.middleware';
import { requireRecentAuth } from '../../middlewares/recentAuth.middleware';
import { idempotency } from '../../middlewares/idempotency.middleware';
import { rateLimit } from '../../middlewares/rateLimit.middleware';
import { asyncHandler as h } from '../../utils/asyncHandler';
import { ok } from '../../utils/response';
import { ForbiddenError } from '../../utils/errors';
import { tag } from '../access-control/access-control.registry';
import { routeMeta } from '../societies/societies.guard';
import type { FeatureKey } from '../subscriptions/subscriptions.catalogue';
import { ENT, ERR, LIMITS, PERM } from './resident.constants';
import {
  activeUnitBody,
  emptyBody,
  emptyQuery,
  homeQuery,
  patchBody,
  searchQuery,
} from './resident.validation';
import { home } from './resident.home.service';
import { appConfig } from './resident.appconfig.service';
import { getPreferences, patchPreferences, type PatchInput } from './resident.preferences.service';
import { myUnits, putActiveUnit } from './resident.units.service';
import { search } from './resident.search.service';
import { exportDownloadUrl, exportStatus, requestExport } from './resident.export.service';

/**
 * Module 25 routes (8.0). U = user-level (`authenticatedOnly`, no society guard); S = `societyMiddleware` (reads allowed while
 * SUSPENDED, CLOSED → 423). The three writes carry `routeMeta({ suspended: 'allow' })` (BR-25-6, module 05 allow-list); the export
 * routes carry `noSupportAccess`, enforced here for the user-level routes (no society middleware runs there).
 */
export const residentRoutes = Router();

const society = (): RequestHandler => societyMiddleware();
const noSupport = (): RequestHandler[] => [
  routeMeta({ noSupportAccess: true }),
  (req, _res, next) =>
    req.ctx.session?.supportGrantId
      ? next(new ForbiddenError(ERR.supportForbidden, 'This page is not available during support access'))
      : next(),
];
const stepUp = (): RequestHandler => tag(requireRecentAuth(), { stepUp: true });
const searchLimit = rateLimit({
  name: 'resident-search',
  limit: LIMITS.searchPerMinute,
  windowSeconds: 60,
  key: req => (req.ctx.user ? String(req.ctx.user.id) : null),
});
const v = (req: { valid?: unknown }) => req.valid as { query: any; body: any };

// ---------------------------------------------------------------- U: user-level
residentRoutes.get(
  '/me/app-config',
  authenticatedOnly(),
  validate({ query: emptyQuery }),
  h(async (req, res) => {
    // `no-cache`, not the spec's `max-age=60`: the URL is the same for every user and society of a browser, so a cached
    // answer from before an invitation accept, a society switch or another sign-in would be reused for 60 s (the app
    // then ran without its society). The browser revalidates with the ETag and gets 304 when nothing changed.
    res.setHeader('Cache-Control', 'private, no-cache');
    ok(res, await appConfig(req.ctx, req.get('x-client-version') ?? undefined));
  }),
);
residentRoutes.get(
  '/me/preferences',
  authenticatedOnly(),
  validate({ query: emptyQuery }),
  h(async (req, res) => ok(res, await getPreferences(req.ctx))),
);
residentRoutes.patch(
  '/me/preferences',
  routeMeta({ suspended: 'allow' }),
  authenticatedOnly(),
  validate({ body: patchBody }),
  h(async (req, res) => ok(res, await patchPreferences(req.ctx, v(req).body as PatchInput), 'Saved')),
);
residentRoutes.post(
  '/me/data-export',
  routeMeta({ suspended: 'allow' }),
  authenticatedOnly(),
  ...noSupport(),
  validate({ body: emptyBody }),
  stepUp(),
  idempotency(),
  h(async (req, res) =>
    ok(
      res,
      await requestExport(req.ctx),
      'Your data export has started. We will notify you when it is ready.',
      202,
    ),
  ),
);
residentRoutes.get(
  '/me/data-export',
  authenticatedOnly(),
  ...noSupport(),
  validate({ query: emptyQuery }),
  h(async (req, res) => ok(res, await exportStatus(req.ctx.user!.id))),
);
residentRoutes.get(
  '/me/data-export/download-url',
  authenticatedOnly(),
  ...noSupport(),
  validate({ query: emptyQuery }),
  h(async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    ok(res, await exportDownloadUrl(req.ctx));
  }),
);

// ---------------------------------------------------------------- S: behind the society guard
residentRoutes.get(
  '/me/home',
  society(),
  can(PERM.home),
  requireFeature(ENT.dashboardCard as FeatureKey, { mode: 'read' }),
  validate({ query: homeQuery }),
  h(async (req, res) => {
    // `private, no-cache` (not `no-store`): the resident service worker keeps the last Home per user and society for
    // offline start (spec 11.2, BR-25-28); `no-cache` makes the browser revalidate every time.
    res.setHeader('Cache-Control', 'private, no-cache');
    ok(res, await home(req.ctx, v(req).query));
  }),
);
residentRoutes.get(
  '/me/units',
  society(),
  can(PERM.home),
  validate({ query: emptyQuery }),
  h(async (req, res) => ok(res, await myUnits(req.ctx))),
);
residentRoutes.put(
  '/me/active-unit',
  routeMeta({ suspended: 'allow' }),
  society(),
  can(PERM.home),
  validate({ body: activeUnitBody }),
  h(async (req, res) => ok(res, await putActiveUnit(req.ctx, v(req).body.unitId), 'Saved')),
);
residentRoutes.get(
  '/me/search',
  society(),
  can(PERM.home),
  validate({ query: searchQuery }),
  searchLimit,
  h(async (req, res) => ok(res, await search(req.ctx, v(req).query))),
);
