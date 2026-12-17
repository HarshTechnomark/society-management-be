import { Router } from 'express';
import { validate } from '../../middlewares/validate.middleware';
import { idempotency, idempotencyWhenKeyed } from '../../middlewares/idempotency.middleware';
import { rateLimit } from '../../middlewares/rateLimit.middleware';
import { requireFeature } from '../../middlewares/entitlement.middleware';
import { societyMiddleware } from '../../middlewares/society.middleware';
import { requirePermission as can } from '../../middlewares/permission.middleware';
import type { FeatureKey } from '../subscriptions/subscriptions.catalogue';
import { gateDevice } from '../gate/gate.public';
import { routeMeta } from '../societies/societies.guard';
import { ENT, LIMITS, PERM } from './parking.constants';
import { guestController as c } from './parking.guest.controller';
import { guestQueries as q, guestSchemas as b, idParam } from './parking.guest.validation';

/**
 * Part 19.3 guest parking routes: admin sessions (8.25), resident pre-bookings (8.21), gate board, check-in and check-out (8.24, 8.25). Order:
 * routeMeta, society, permission, gate device (gate routes), entitlement (`read` on GET), validate, rate limit, idempotency. Guest check-out
 * (gate and admin) is open while SUSPENDED so a gate is never stuck (BR-19-63).
 */
export const parkingGuestRoutes = Router();
const r = parkingGuestRoutes;
const society = () => societyMiddleware();
const read = (k: string) => requireFeature(k as FeatureKey, { mode: 'read' });
const write = (k: string) => requireFeature(k as FeatureKey);
const open = () => routeMeta({ suspended: 'allow' });
const idp = { params: idParam };

// ------------------------------------------------------------------ admin (8.25)
r.get(
  '/parking/guest-sessions',
  society(),
  can(PERM.slotsView),
  read(ENT.visitorParking),
  validate({ query: q.admin }),
  c.adminList,
);
r.post(
  '/parking/guest-sessions/:id/check-out',
  open(),
  society(),
  can(PERM.slotsEdit),
  write(ENT.visitorParking),
  validate({ ...idp, body: b.checkOut }),
  c.checkOut,
);

// ------------------------------------------------------------------ resident (8.21)
r.get(
  '/me/parking/guest-bookings',
  society(),
  can(PERM.residentVisitorsView),
  read(ENT.guestPreBooking),
  validate({ query: q.mine }),
  c.mine,
);
r.post(
  '/me/parking/guest-bookings',
  society(),
  can(PERM.residentVisitorsCreate),
  write(ENT.guestPreBooking),
  validate({ body: b.book }),
  rateLimit({
    name: 'parking-guest-booking',
    limit: LIMITS.guestBookingsPerDayPerUnit,
    windowSeconds: 86_400,
    key: req => {
      const unitId = (req.valid?.body as { unitId?: number } | undefined)?.unitId;
      return unitId && req.ctx.society ? `${req.ctx.society.id}:${unitId}` : null;
    },
  }),
  idempotency(),
  c.book,
);
r.post(
  '/me/parking/guest-bookings/:id/cancel',
  society(),
  can(PERM.residentVisitorsCreate),
  write(ENT.guestPreBooking),
  validate({ ...idp, body: b.cancel }),
  c.cancel,
);

// ------------------------------------------------------------------ gate (8.24, 8.25)
r.get(
  '/gate/parking/guest-slots',
  society(),
  can(PERM.gateVisitorsView),
  gateDevice(),
  read(ENT.visitorParking),
  validate({ query: q.board }),
  c.board,
);
r.post(
  '/gate/parking/guest-sessions',
  society(),
  can(PERM.gateVisitorsCreate),
  gateDevice(),
  write(ENT.visitorParking),
  validate({ body: b.checkIn }),
  idempotency(),
  c.checkIn,
);
r.post(
  '/gate/parking/guest-sessions/:id/check-out',
  open(),
  society(),
  can(PERM.gateVisitorsEdit),
  gateDevice(),
  write(ENT.visitorParking),
  validate({ ...idp, body: b.checkOut }),
  idempotencyWhenKeyed(), // module 27 lane B GUEST_PARKING_CHECK_OUT: optional key, a replay answers the first response
  c.checkOut,
);
