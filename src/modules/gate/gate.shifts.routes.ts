import { Router } from 'express';
import { validate } from '../../middlewares/validate.middleware';
import { idempotency } from '../../middlewares/idempotency.middleware';
import { requireFeature } from '../../middlewares/entitlement.middleware';
import { rateLimit } from '../../middlewares/rateLimit.middleware';
import { societyMiddleware } from '../../middlewares/society.middleware';
import { publicRoute, requirePermission as can } from '../../middlewares/permission.middleware';
import type { FeatureKey } from '../subscriptions/subscriptions.catalogue';
import { routeMeta } from '../societies/societies.guard';
import { ENT, PERM } from './gate.constants';
import { deviceTokenHash } from './gate.crypto';
import { deviceCookieOf, gateDevice } from './gate.middleware';
import { shiftsController as c } from './gate.shifts.controller';
import { shiftSchemas as s } from './gate.shifts.validation';

/**
 * Part 17.1 shift routes (8.4, 8.13.3). `GET /gate/shift/guards` and `POST /gate/shift/login` have no session: they are public routes (listed in
 * `auth/public.routes.ts`) that run `gateDevice({ sessionless: true })`, which takes the society from the device row and applies the module 05 guard.
 * Allow rows (BR-17-61): login, end, acknowledge, admin force end.
 */
export const gateShiftsRoutes = Router();
const r = gateShiftsRoutes;
const society = () => societyMiddleware();
const open = () => routeMeta({ suspended: 'allow' });
const handover = (mode?: 'read') => requireFeature(ENT.shiftHandover as FeatureKey, mode ? { mode } : {});
const SH = '/security/guard-shifts';

r.get('/gate/shift/guards', publicRoute(), gateDevice({ sessionless: true }), c.guards);
r.post(
  '/gate/shift/login',
  open(),
  publicRoute(),
  rateLimit({
    name: 'gate-login',
    limit: 20,
    windowSeconds: 900,
    key: req => {
      const token = deviceCookieOf(req);
      return token ? deviceTokenHash(token) : null;
    },
  }),
  gateDevice({ sessionless: true }),
  validate({ body: s.login }),
  c.login,
);
r.post(
  '/gate/shift/pin',
  society(),
  can(PERM.gateVisitorsView),
  gateDevice(),
  validate({ body: s.pin }),
  c.pin,
);
r.post(
  '/gate/shift/end',
  open(),
  society(),
  can(PERM.gateVisitorsView),
  gateDevice(),
  handover(),
  validate({ body: s.end }),
  c.end,
);
r.post(
  '/gate/shift/handovers/:shiftId/acknowledge',
  open(),
  society(),
  can(PERM.gateVisitorsView),
  gateDevice(),
  handover(),
  validate({ params: s.shiftIdParam, body: s.acknowledge }),
  c.acknowledge,
);

r.get(SH, society(), can(PERM.guardsView), handover('read'), validate({ query: s.list }), c.list);
r.post(
  SH,
  society(),
  can(PERM.guardsCreate),
  handover(),
  validate({ body: s.create }),
  idempotency(),
  c.create,
);
r.patch(
  `${SH}/:id`,
  society(),
  can(PERM.guardsEdit),
  handover(),
  validate({ params: s.idParam, body: s.update }),
  c.update,
);
r.post(
  `${SH}/:id/cancel`,
  society(),
  can(PERM.guardsEdit),
  handover(),
  validate({ params: s.idParam, body: s.reason }),
  c.cancel,
);
r.post(
  `${SH}/:id/end`,
  open(),
  society(),
  can(PERM.guardsEdit),
  handover(),
  validate({ params: s.idParam, body: s.reason }),
  c.adminEnd,
);
