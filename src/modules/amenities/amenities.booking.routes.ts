import { Router, type RequestHandler } from 'express';
import { validate } from '../../middlewares/validate.middleware';
import { idempotency } from '../../middlewares/idempotency.middleware';
import { requireFeature as feature } from '../../middlewares/entitlement.middleware';
import { societyMiddleware } from '../../middlewares/society.middleware';
import { requirePermission as can } from '../../middlewares/permission.middleware';
import { routeMeta } from '../societies/societies.guard';
import { ENT, PERM } from './amenities.constants';
import { bookingController as c } from './amenities.booking.controller';
import { bookingSchemas as s } from './amenities.booking.validation';

/**
 * Part 18.2 routes (8.8, 8.9, 8.12 to 8.14): quote, create, pay, accept-offer and cancel, resident (`/me/bookings*`) and admin (`/bookings*`).
 * Order of every route: society → permission → plan → validate → (body-dependent plan keys) → idempotency. Pay is allowed while the society is
 * SUSPENDED (BR-18-46: a resident paying for an already held booking).
 */
export const amenitiesBookingRoutes = Router();
const r = amenitiesBookingRoutes;
const society = () => societyMiddleware();

/** A plan key needed only for some bodies (8.9: `joinWaitlist` → waitlist key, `bookedFor: 'SOCIETY'` → society events key). */
const featureWhen = (
  when: (body: Record<string, unknown>) => boolean,
  key: Parameters<typeof feature>[0],
): RequestHandler => {
  const check = feature(key);
  return (req, res, next) =>
    when((req.valid?.body ?? {}) as Record<string, unknown>) ? check(req, res, next) : next();
};
const waitlistKey = featureWhen(b => b.joinWaitlist === true, ENT.waitlist);
const societyKey = featureWhen(b => b.bookedFor === 'SOCIETY', ENT.societyEvents);

// ---- resident
r.post(
  '/me/bookings/quote',
  society(),
  can(PERM.residentCreate),
  feature(ENT.catalogue),
  validate({ body: s.meQuote }),
  c.meQuote,
);
r.post(
  '/me/bookings',
  society(),
  can(PERM.residentCreate),
  feature(ENT.catalogue),
  validate({ body: s.meCreate }),
  waitlistKey,
  idempotency(),
  c.meCreate,
);
r.post(
  '/me/bookings/:id/pay',
  routeMeta({ suspended: 'allow' }),
  society(),
  can(PERM.residentCreate),
  feature(ENT.catalogue),
  validate({ params: s.idParam, body: s.pay }),
  idempotency(),
  c.pay,
);
r.post(
  '/me/bookings/:id/accept-offer',
  society(),
  can(PERM.residentCreate),
  feature(ENT.waitlist),
  validate({ params: s.idParam, body: s.acceptOffer }),
  idempotency(),
  c.acceptOffer,
);
r.post(
  '/me/bookings/:id/cancel',
  society(),
  can(PERM.residentCreate),
  feature(ENT.catalogue),
  validate({ params: s.idParam, body: s.cancelMe }),
  idempotency(),
  c.meCancel,
);

// ---- admin
r.post(
  '/bookings/quote',
  society(),
  can(PERM.bookingsCreate),
  feature(ENT.catalogue),
  validate({ body: s.adminQuote }),
  societyKey,
  c.adminQuote,
);
r.post(
  '/bookings',
  society(),
  can(PERM.bookingsCreate),
  feature(ENT.catalogue),
  validate({ body: s.adminCreate }),
  societyKey,
  idempotency(),
  c.adminCreate,
);
r.post(
  '/bookings/:id/cancel',
  society(),
  can(PERM.bookingsEdit),
  feature(ENT.catalogue),
  validate({ params: s.idParam, body: s.cancelAdmin }),
  idempotency(),
  c.adminCancel,
);
