import { Router } from 'express';
import { validate } from '../../middlewares/validate.middleware';
import { rateLimit } from '../../middlewares/rateLimit.middleware';
import { requireFeature as feature } from '../../middlewares/entitlement.middleware';
import { societyMiddleware } from '../../middlewares/society.middleware';
import { requirePermission as can } from '../../middlewares/permission.middleware';
import { ENT, LIMITS, PERM } from './amenities.constants';
import { readsController as c } from './amenities.reads.controller';
import * as s from './amenities.reads.validation';

/**
 * Part 18.3 read routes (8.10, 8.11, 8.20). Order: society, permission, entitlement, validate, rate limit. `/bookings/export` comes before
 * `/bookings/:id`. Part 18.2 mounts the write routes on the same paths (`POST /bookings`, `/bookings/quote`, `/me/bookings`, …).
 */
export const amenitiesReadsRoutes = Router();
const r = amenitiesReadsRoutes;
const society = () => societyMiddleware();
const read = { mode: 'read' } as const;

r.get(
  '/bookings',
  society(),
  can(PERM.bookingsView),
  feature(ENT.catalogue, read),
  validate({ query: s.adminList }),
  c.list,
);
r.get(
  '/bookings/export',
  society(),
  can(PERM.bookingsExport),
  feature(ENT.catalogue, read),
  validate({ query: s.exportQuery }),
  rateLimit({
    name: 'amenities-bookings-export',
    limit: LIMITS.exportPerHour,
    windowSeconds: 3600,
    key: req => String(req.ctx.user?.id),
  }),
  c.export,
);
r.get(
  '/bookings/:id',
  society(),
  can(PERM.bookingsView),
  feature(ENT.catalogue, read),
  validate({ params: s.idParam }),
  c.detail,
);
r.get(
  '/me/bookings',
  society(),
  can(PERM.residentView),
  feature(ENT.catalogue, read),
  validate({ query: s.meList }),
  c.meList,
);
r.get(
  '/me/bookings/:id',
  society(),
  can(PERM.residentView),
  feature(ENT.catalogue, read),
  validate({ params: s.idParam }),
  c.meDetail,
);
r.get(
  '/me/bookings/:id/calendar.ics',
  society(),
  can(PERM.residentView),
  feature(ENT.calendarSync, read),
  validate({ params: s.idParam }),
  c.ics,
);
