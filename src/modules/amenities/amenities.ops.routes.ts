import { Router, type RequestHandler } from 'express';
import { validate } from '../../middlewares/validate.middleware';
import { idempotency } from '../../middlewares/idempotency.middleware';
import { rateLimit } from '../../middlewares/rateLimit.middleware';
import { requireRecentAuth } from '../../middlewares/recentAuth.middleware';
import { requireFeature as feature } from '../../middlewares/entitlement.middleware';
import { societyMiddleware } from '../../middlewares/society.middleware';
import { requirePermission as can } from '../../middlewares/permission.middleware';
import { tag } from '../access-control/access-control.registry';
import { gateDevice } from '../gate/gate.public';
import { routeMeta } from '../societies/societies.guard';
import { settings } from '../society-setup/society-setup.public';
import { ENT, LIMITS, PERM, STEP_UP_SETTING } from './amenities.constants';
import { opsController as c } from './amenities.ops.controller';
import * as s from './amenities.ops.validation';
import { idParam } from './amenities.reads.validation';

/**
 * Part 18.3 operation routes (8.15 to 8.17) and gate routes (8.21). Order: routeMeta, society, permission, gate device, entitlement,
 * validate, step-up, rate limit, idempotency (the permission check runs before the device check so a member without the key gets 403).
 */
export const amenitiesOpsRoutes = Router();
const r = amenitiesOpsRoutes;
const society = () => societyMiddleware();

/** BR-18-39: `requireRecentAuth()` when a CHARGE is at or above `approvals.stepUpAbovePaise` (WAIVE never needs it). */
const stepUpByAmount = (): RequestHandler =>
  tag(
    async (req, res, next) => {
      try {
        const body = req.valid?.body as { decision?: string; amountPaise?: number } | undefined;
        if (body?.decision !== 'CHARGE') return next();
        const threshold = Number(await settings.get(req.ctx.society!.id, STEP_UP_SETTING as never));
        if (Number(body.amountPaise ?? 0) < threshold) return next();
        return requireRecentAuth()(req, res, next);
      } catch (err) {
        next(err);
      }
    },
    { stepUp: true },
  );

r.post(
  '/bookings/:id/check-in',
  society(),
  can(PERM.bookingsEdit),
  feature(ENT.qrCheckIn),
  validate({ params: idParam, body: s.checkIn }),
  c.checkIn,
);
r.post(
  '/bookings/:id/check-out',
  society(),
  can(PERM.bookingsEdit),
  feature(ENT.qrCheckIn),
  validate({ params: idParam, body: s.versionOnly }),
  c.checkOut,
);
r.post(
  '/bookings/:id/no-show',
  society(),
  can(PERM.bookingsEdit),
  feature(ENT.qrCheckIn),
  validate({ params: idParam, body: s.versionOnly }),
  c.noShow,
);
r.post(
  '/bookings/:id/damage',
  society(),
  can(PERM.bookingsEdit),
  feature(ENT.damage),
  validate({ params: idParam, body: s.damage }),
  c.damage,
);
r.post(
  '/bookings/:id/damage/decide',
  society(),
  can(PERM.bookingsApprove),
  feature(ENT.damage),
  validate({ params: idParam, body: s.decide }),
  stepUpByAmount(),
  idempotency(),
  c.decide,
);
r.post(
  '/bookings/:id/release-deposit',
  society(),
  can(PERM.bookingsEdit),
  feature(ENT.deposits),
  validate({ params: idParam, body: s.release }),
  c.release,
);

// ------------------------------------------------------------------ 8.21 gate
r.get(
  '/gate/amenity-bookings/today',
  society(),
  can(PERM.gateView),
  gateDevice(),
  feature(ENT.qrCheckIn, { mode: 'read' }),
  c.gateToday,
);
r.post(
  '/gate/amenity-bookings/check-in',
  routeMeta({ suspended: 'allow' }), // BR-18-46: the use was already paid for
  society(),
  can(PERM.gateEdit),
  gateDevice(),
  feature(ENT.qrCheckIn),
  validate({ body: s.gateCheckIn }),
  rateLimit({
    name: 'amenities-gate-checkin',
    limit: LIMITS.gateCheckInPerMinute,
    windowSeconds: 60,
    key: req => String((req.res?.locals.gateDevice as { id?: number } | undefined)?.id ?? req.ctx.user?.id),
  }),
  idempotency(),
  c.gateCheckIn,
);
