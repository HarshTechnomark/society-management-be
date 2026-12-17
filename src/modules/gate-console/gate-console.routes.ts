import { Router, type Request, type RequestHandler, type Response } from 'express';
import { validate } from '../../middlewares/validate.middleware';
import { requireFeature as feature } from '../../middlewares/entitlement.middleware';
import { societyMiddleware } from '../../middlewares/society.middleware';
import { requirePermission as can } from '../../middlewares/permission.middleware';
import { rateLimitHit } from '../../lib/kv-limit';
import { asyncHandler } from '../../utils/asyncHandler';
import { ValidationError } from '../../utils/errors';
import { ok, okList } from '../../utils/response';
import { routeMeta } from '../societies/societies.guard';
import { deviceOf, gateDevice } from '../gate/gate.public';
import { ENT, LIMITS, PERM } from './gate-console.constants';
import { receiveBatch } from './gate-console.batch.service';
import {
  adminDetail,
  adminList,
  consoleConfig,
  deviceHistory,
  deviceSyncHealth,
} from './gate-console.service';
import { adminListQuery, batchBody, emptyQuery, historyQuery, idParam } from './gate-console.validation';

/**
 * Module 27.1 routes (spec 27 section 8.1). Gate routes: society, permission, paired device (module 17 `gateDevice()`, 401 DEVICE_NOT_PAIRED /
 * DEVICE_REVOKED), entitlement, validation. The batch route is on the module 05 suspended allow-list (BR-27-40) and has no `Idempotency-Key`:
 * `clientBatchId` plays that role (BR-27-35). The config route checks no entitlement (8.1).
 */
export const gateConsoleRoutes = Router();
const r = gateConsoleRoutes;
const society = () => societyMiddleware();
const read = { mode: 'read' } as const;
const h = (fn: (req: Request, res: Response) => Promise<unknown>): RequestHandler => asyncHandler(fn);
const v = (req: Request) => req.valid as { params: any; query: any; body: any };

/** 8.3: 30 batch calls a minute per device (429 RATE_LIMITED). */
const batchRate: RequestHandler = (_req, res, next) => {
  rateLimitHit('gate-sync-batch', String(deviceOf(res).id), LIMITS.ratePerMinute, 60).then(
    () => next(),
    next,
  );
};
/** BR-27-38: the whole body at most 512 KB (the JSON parser allows 1 MB). */
const bodySize: RequestHandler = (req, _res, next) => {
  const size = Buffer.byteLength(JSON.stringify(req.body ?? {}), 'utf8');
  if (size > LIMITS.maxBodyBytes)
    return next(new ValidationError([{ field: 'body', message: 'The batch may be at most 512 KB' }]));
  next();
};

// ------------------------------------------------------------------ console (paired device, GATE session)
r.post(
  '/gate/sync/batch',
  routeMeta({ suspended: 'allow' }),
  society(),
  can(PERM.gateView),
  gateDevice(),
  feature(ENT.offlineConsole),
  batchRate,
  bodySize,
  validate({ body: batchBody }),
  h(async (req, res) => ok(res, await receiveBatch(req.ctx, deviceOf(res), v(req).body), 'Batch processed')),
);
r.get(
  '/gate/sync/batches',
  society(),
  can(PERM.gateView),
  gateDevice(),
  feature(ENT.offlineConsole, read),
  validate({ query: historyQuery }),
  h(async (req, res) => {
    const out = await deviceHistory(deviceOf(res), v(req).query);
    return okList(res, out.data, out.pagination);
  }),
);
r.get(
  '/gate/console/config',
  society(),
  can(PERM.gateView),
  gateDevice(),
  validate({ query: emptyQuery }),
  h(async (req, res) => ok(res, await consoleConfig(req.ctx, deviceOf(res)))),
);

// ------------------------------------------------------------------ admin (Security › Sync health)
r.get(
  '/security/sync-batches',
  society(),
  can(PERM.guardsView),
  feature(ENT.offlineConsole, read),
  validate({ query: adminListQuery }),
  h(async (req, res) => {
    const sid = req.ctx.society!.id;
    const out = await adminList(sid, v(req).query);
    return res.status(200).json({
      success: true,
      data: { items: out.data, summary: out.summary, devices: await deviceSyncHealth(sid) },
      message: 'OK',
      pagination: out.pagination,
    });
  }),
);
r.get(
  '/security/sync-batches/:id',
  society(),
  can(PERM.guardsView),
  feature(ENT.offlineConsole, read),
  validate({ params: idParam, query: emptyQuery }),
  h(async (req, res) => ok(res, await adminDetail(req.ctx.society!.id, v(req).params.id))),
);
