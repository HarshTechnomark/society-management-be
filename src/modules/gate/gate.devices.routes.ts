import { Router, type RequestHandler } from 'express';
import { validate } from '../../middlewares/validate.middleware';
import { idempotency } from '../../middlewares/idempotency.middleware';
import { rateLimit } from '../../middlewares/rateLimit.middleware';
import { requireRecentAuth } from '../../middlewares/recentAuth.middleware';
import { societyMiddleware } from '../../middlewares/society.middleware';
import { publicRoute, requirePermission as can } from '../../middlewares/permission.middleware';
import { tag } from '../access-control/access-control.registry';
import { routeMeta } from '../societies/societies.guard';
import { PERM } from './gate.constants';
import { devicesController as c } from './gate.devices.controller';
import { deviceSchemas as s } from './gate.devices.validation';
import { gateDevice } from './gate.middleware';

/**
 * Part 17.1 device routes (8.3, 8.13.1, 8.13.2). `POST /gate/devices/pair` has no session and no society (public route, rate limited per IP). Gate
 * routes run `gateDevice()` after the permission check (so a member without the key gets `403` before the device check, permission matrix T03-35).
 * Order: routeMeta, society, permission, device, entitlement, validate, step-up, idempotency.
 */
export const gateDevicesRoutes = Router();
const r = gateDevicesRoutes;
const society = () => societyMiddleware();
const stepUp = (): RequestHandler => tag(requireRecentAuth(), { stepUp: true });
const D = '/security/guard-devices';

r.post(
  '/gate/devices/pair',
  publicRoute(),
  rateLimit({ name: 'gate-pair', limit: 10, windowSeconds: 900, key: req => req.ip ?? 'unknown' }),
  validate({ body: s.pair }),
  c.pair,
);
// Allowed while SUSPENDED: a liveness keep-alive (no audit, no business data). `gate:device-offline-check` is a
// `safety` job that runs while SUSPENDED, the batch route and shift login are allowed (BR-27-40, 17 8.1), so a
// blocked heartbeat would raise false `gate.device_offline` alerts and leave the console without serverTime.
r.post(
  '/gate/devices/heartbeat',
  routeMeta({ suspended: 'allow' }),
  society(),
  can(PERM.gateVisitorsView),
  gateDevice(),
  validate({ body: s.heartbeat }),
  c.heartbeat,
);

r.get(D, society(), can(PERM.guardsView), validate({ query: s.list }), c.list);
r.post(D, society(), can(PERM.guardsCreate), validate({ body: s.create }), idempotency(), c.create);
r.patch(
  `${D}/:id`,
  society(),
  can(PERM.guardsEdit),
  validate({ params: s.idParam, body: s.update }),
  c.update,
);
r.post(
  `${D}/:id/pairing-code`,
  routeMeta({ noSupportAccess: true }),
  society(),
  can(PERM.guardsEdit),
  validate({ params: s.idParam, body: s.versionOnly }),
  stepUp(),
  c.pairingCode,
);
r.post(
  `${D}/:id/reset-pin`,
  society(),
  can(PERM.guardsEdit),
  validate({ params: s.idParam, body: s.resetPin }),
  c.resetPin,
);
r.post(
  `${D}/:id/revoke`,
  society(),
  can(PERM.guardsDelete),
  validate({ params: s.idParam, body: s.revoke }),
  stepUp(),
  c.revoke,
);
