import { promisify } from 'node:util';
import { gzip } from 'node:zlib';
import { Router, type Request, type RequestHandler, type Response } from 'express';
import { z } from 'zod';
import { validate } from '../../middlewares/validate.middleware';
import { rateLimit } from '../../middlewares/rateLimit.middleware';
import { requireFeature } from '../../middlewares/entitlement.middleware';
import { societyMiddleware } from '../../middlewares/society.middleware';
import { requirePermission as can } from '../../middlewares/permission.middleware';
import { asyncHandler } from '../../utils/asyncHandler';
import { ok } from '../../utils/response';
import { gateDevice } from '../gate/gate.public';
import { routeMeta } from '../societies/societies.guard';
import type { FeatureKey } from '../subscriptions/subscriptions.catalogue';
import { ENT, LIMITS, PERM } from './parking.constants';
import { cacheFeed, lookupRoute, searchVehicles } from './parking.lookup.service';
import { lookupQuery } from './parking.vehicles.validation';

/**
 * Part 19.2 guard routes (8.12 gate lookup, 8.23 search and cache). They run under the module 17 guard session: society, permission (so a member
 * without `gate.vehicles.view` gets 403 first, as the 17.1 device routes), paired device, plan (`read`), validate, rate limit. All three stay open
 * while the society is SUSPENDED (BR-19-63). Responses never carry phone numbers.
 */
export const parkingLookupRoutes = Router();
const r = parkingLookupRoutes;
const open = () => routeMeta({ suspended: 'allow' });
const gate = (): RequestHandler[] => [
  societyMiddleware(),
  can(PERM.gateVehiclesView),
  gateDevice(),
  requireFeature(ENT.guardLookup as FeatureKey, { mode: 'read' }),
];
const perUser = (name: string, limit: number) =>
  rateLimit({ name, limit, windowSeconds: 60, key: req => (req.ctx.user ? String(req.ctx.user.id) : null) });
const h = (fn: (req: Request, res: Response) => Promise<unknown>): RequestHandler => asyncHandler(fn);
// parsed by `validate` with the route's Zod schemas
const v = (req: Request) => req.valid as { query: any };

const gzipAsync = promisify(gzip);
const searchQuery = z.object({ q: z.string().trim().min(1).max(30) }).strict();
const cacheQuery = z.object({ since: z.iso.datetime({ offset: true }).optional() }).strict();

r.get(
  '/gate/vehicles/lookup',
  open(),
  ...gate(),
  validate({ query: lookupQuery }),
  perUser('parking-lookup', LIMITS.lookupPerMinute),
  h(async (req, res) => ok(res, await lookupRoute(req.ctx, v(req).query.regNo, 'gate'), 'Found')),
);
r.get(
  '/gate/vehicles/search',
  open(),
  ...gate(),
  validate({ query: searchQuery }),
  perUser('parking-search', LIMITS.searchPerMinute),
  h(async (req, res) => ok(res, await searchVehicles(req.ctx, v(req).query.q))),
);
r.get(
  '/gate/vehicles/cache',
  open(),
  ...gate(),
  validate({ query: cacheQuery }),
  h(async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    const feed = await cacheFeed(req.ctx, v(req).query.since);
    // 8.23: the full snapshot (up to 20,000 items) is one gzip JSON body when the client accepts gzip
    if (!feed.full || !req.acceptsEncodings('gzip')) return ok(res, feed);
    const body = await gzipAsync(Buffer.from(JSON.stringify({ success: true, data: feed, message: 'OK' })));
    res.vary('Accept-Encoding');
    res.status(200).setHeader('Content-Type', 'application/json; charset=utf-8');
    res.setHeader('Content-Encoding', 'gzip');
    return res.send(body);
  }),
);
