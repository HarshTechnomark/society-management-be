import { Router } from 'express';
import { validate } from '../../middlewares/validate.middleware';
import { idempotency } from '../../middlewares/idempotency.middleware';
import { requireRecentAuth } from '../../middlewares/recentAuth.middleware';
import { requireFeature as feature } from '../../middlewares/entitlement.middleware';
import { societyMiddleware } from '../../middlewares/society.middleware';
import { requirePermission as can } from '../../middlewares/permission.middleware';
import { ENT, PERM } from './parking.constants';
import { waitlistController as c } from './parking.waitlist.controller';
import * as s from './parking.waitlist.validation';

/**
 * Part 19.4 routes: admin waitlist and draws (8.16, 8.17) and the resident routes (8.20, `/me/parking/draws/:drawKey`). Order: society,
 * permission, entitlement (`read` on GET), validate, step-up, idempotency. `/parking/waitlist/draws…` is declared before `/:id/…`. Every write
 * keeps the module 05 default (423 while SUSPENDED or CLOSED).
 */
export const parkingWaitlistRoutes = Router();
const r = parkingWaitlistRoutes;
const society = () => societyMiddleware();
const read = { mode: 'read' as const };

// ------------------------------------------------------------------ 8.17 draws
r.post(
  '/parking/waitlist/draws',
  society(),
  can(PERM.slotsEdit),
  feature(ENT.waitlist),
  validate({ body: s.runDraw }),
  idempotency(),
  c.runDraw,
);
// draws list: a documented deviation (8.17 has none; 11.1 shows a "draws list with status"); same permission and plan as the draw read
r.get(
  '/parking/waitlist/draws',
  society(),
  can(PERM.slotsView),
  feature(ENT.waitlist, read),
  validate({ query: s.drawList }),
  c.listDraws,
);
r.get(
  '/parking/waitlist/draws/:drawKey',
  society(),
  can(PERM.slotsView),
  feature(ENT.waitlist, read),
  validate({ params: s.drawKeyParam }),
  c.getDraw,
);
r.post(
  '/parking/waitlist/draws/:drawKey/confirm',
  society(),
  can(PERM.slotsApprove),
  feature(ENT.waitlist),
  validate({ params: s.drawKeyParam, body: s.confirmDraw }),
  requireRecentAuth(),
  c.confirmDraw,
);
r.post(
  '/parking/waitlist/draws/:drawKey/reject',
  society(),
  can(PERM.slotsApprove),
  feature(ENT.waitlist),
  validate({ params: s.drawKeyParam, body: s.rejectDraw }),
  c.rejectDraw,
);

// ------------------------------------------------------------------ 8.16 queue
r.get(
  '/parking/waitlist',
  society(),
  can(PERM.slotsView),
  feature(ENT.waitlist, read),
  validate({ query: s.adminList }),
  c.list,
);
r.post(
  '/parking/waitlist',
  society(),
  can(PERM.slotsEdit),
  feature(ENT.waitlist),
  validate({ body: s.adminJoin }),
  idempotency(),
  c.join,
);
r.post(
  '/parking/waitlist/:id/offer',
  society(),
  can(PERM.slotsEdit),
  feature(ENT.waitlist),
  validate({ params: s.idParam, body: s.offer }),
  c.offer,
);
r.post(
  '/parking/waitlist/:id/accept',
  society(),
  can(PERM.slotsEdit),
  feature(ENT.waitlist),
  validate({ params: s.idParam, body: s.accept }),
  idempotency(),
  c.accept,
);
r.post(
  '/parking/waitlist/:id/decline',
  society(),
  can(PERM.slotsEdit),
  feature(ENT.waitlist),
  validate({ params: s.idParam, body: s.adminDecline }),
  c.decline,
);
r.post(
  '/parking/waitlist/:id/withdraw',
  society(),
  can(PERM.slotsEdit),
  feature(ENT.waitlist),
  validate({ params: s.idParam, body: s.adminWithdraw }),
  c.withdraw,
);

// ------------------------------------------------------------------ 8.20 resident
r.post(
  '/me/parking/waitlist',
  society(),
  can(PERM.householdCreate),
  feature(ENT.waitlist),
  validate({ body: s.meJoin }),
  idempotency(),
  c.meJoin,
);
r.post(
  '/me/parking/waitlist/:id/accept',
  society(),
  can(PERM.householdEdit),
  feature(ENT.waitlist),
  validate({ params: s.idParam, body: s.accept }),
  idempotency(),
  c.meAccept,
);
r.post(
  '/me/parking/waitlist/:id/decline',
  society(),
  can(PERM.householdEdit),
  feature(ENT.waitlist),
  validate({ params: s.idParam, body: s.meVersion }),
  c.meDecline,
);
r.post(
  '/me/parking/waitlist/:id/withdraw',
  society(),
  can(PERM.householdEdit),
  feature(ENT.waitlist),
  validate({ params: s.idParam, body: s.meVersion }),
  c.meWithdraw,
);
r.get(
  '/me/parking/draws/:drawKey',
  society(),
  can(PERM.householdView),
  feature(ENT.waitlist, read),
  validate({ params: s.drawKeyParam }),
  c.meDraw,
);
