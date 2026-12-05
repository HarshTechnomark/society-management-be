import { Router } from 'express';
import { staffPeopleRoutes } from './staff.people.routes';
import { staffVerificationsRoutes } from './staff.verifications.routes';
import { staffHelpsRoutes } from './staff.helps.routes';
import { staffReviewsRoutes } from './staff.reviews.routes';
import { staffAttendanceRoutes } from './staff.attendance.routes';
import { staffLeaveRoutes } from './staff.leave.routes';
import { staffRosterRoutes } from './staff.roster.routes';
import { staffWorkRoutes } from './staff.work.routes';
import { staffGateRoutes } from './staff.gate.routes';
import { staffMeRoutes } from './staff.me.routes';
import { staffPresenceRoutes } from './staff.presence.routes';

/**
 * Module 20 router, mounted ONCE in `app.ts` (`api.use(staffRoutes)`). The base paths of section 8 are `/staff`, `/domestic-help`,
 * `/me/domestic-help`, `/gate/staff` and `/work/staff`. Each part builds its own `Router()` in its prefixed `*.routes.ts` file and adds ONE import and
 * ONE `staffRoutes.use(...)` line in its slot below. The order is fixed: routers with literal sub-paths (`/staff/verifications`, `/staff/shifts`,
 * `/staff/attendance`, `/staff/leave`, `/domestic-help/reviews`, `/domestic-help/links`) are mounted BEFORE the routers that declare
 * `/staff/:id` and `/domestic-help/:id`, so `GET /staff/shifts` never reaches a `:id` validator (which would answer 400).
 *
 * Every route: `routeMeta` where section 13 says (credential, document-url, export: `noSupportAccess`; gate lookup, gate entries, self check-in:
 * `suspended: 'allow'`), `societyMiddleware()`, `requirePermission`, `requireFeature` (`{ mode: 'read' }` on GET), strict `validate`,
 * `idempotency()` on the "Idem" rows of 8.1 (see the README).
 */
export const staffRoutes = Router();

// ---- 20.3 roster, attendance register, leave, work reads (literal /staff/* sub-paths first)
staffRoutes.use(staffRosterRoutes); // /staff/shifts*
staffRoutes.use(staffAttendanceRoutes); // /staff/attendance*
staffRoutes.use(staffLeaveRoutes); // /staff/leave*
staffRoutes.use(staffWorkRoutes); // /work/staff/* (reads and leave)

// ---- 20.1 verifications (literal /staff/verifications before /staff/:id)
staffRoutes.use(staffVerificationsRoutes); // /staff/verifications*, POST /me/domestic-help/links/:linkId/verifications

// ---- 20.2 reviews and links (literal /domestic-help/reviews and /domestic-help/links before /domestic-help/:id)
staffRoutes.use(staffReviewsRoutes); // /domestic-help/reviews*
staffRoutes.use(staffHelpsRoutes); // /domestic-help, /domestic-help/links/:linkId*, /domestic-help/:id*

// ---- 20.1 society staff (/staff, /staff/:id*)
staffRoutes.use(staffPeopleRoutes);

// ---- 20.4 resident daily help, gate, self check-in
staffRoutes.use(staffMeRoutes); // /me/domestic-help*
staffRoutes.use(staffGateRoutes); // /gate/staff/*
staffRoutes.use(staffPresenceRoutes); // POST /work/staff/attendance
