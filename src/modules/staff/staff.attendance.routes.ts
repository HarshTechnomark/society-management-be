import { Router, type Request, type RequestHandler, type Response } from 'express';
import { validate } from '../../middlewares/validate.middleware';
import { idempotency } from '../../middlewares/idempotency.middleware';
import { rateLimit } from '../../middlewares/rateLimit.middleware';
import { requireFeature } from '../../middlewares/entitlement.middleware';
import { societyMiddleware } from '../../middlewares/society.middleware';
import { requirePermission as can } from '../../middlewares/permission.middleware';
import { asyncHandler } from '../../utils/asyncHandler';
import { created, ok, okList } from '../../utils/response';
import type { FeatureKey } from '../subscriptions/subscriptions.catalogue';
import { routeMeta } from '../societies/societies.guard';
import { ENT, LIMITS, PERM } from './staff.constants';
import { summaryReport } from './staff.attendance.reports';
import {
  correctVisit,
  createManualVisit,
  insideNow,
  listVisits,
  requestExport,
  voidVisit,
} from './staff.attendance.service';
import { attendanceQueries as q, attendanceSchemas as b } from './staff.attendance.validation';
import { idParam } from './staff.roster.validation';
import { societyIdOf, staffTx, todayOf } from './staff.shared';

/**
 * Part 20.3 attendance register routes (8.17). Order: routeMeta (export: `noSupportAccess`), society, permission, entitlement (`read` on GET
 * and export), validate, rate limit (export 10 per hour per user), idempotency. Literal sub-paths before `/visits/:id`.
 */
export const staffAttendanceRoutes = Router();
const r = staffAttendanceRoutes;
const society = () => societyMiddleware();
const read = requireFeature(ENT.attendanceRegister as FeatureKey, { mode: 'read' });
const write = requireFeature(ENT.attendanceRegister as FeatureKey);

const v = (req: Request) => req.valid as { params: any; query: any; body: any };
const h = (fn: (req: Request, res: Response) => Promise<unknown>): RequestHandler => asyncHandler(fn);

r.get(
  '/staff/attendance',
  society(),
  can(PERM.attendanceView),
  read,
  validate({ query: q.list }),
  h(async (req, res) => {
    const out = await listVisits(req.ctx, v(req).query);
    return okList(res, out.items, out.pagination);
  }),
);
r.get(
  '/staff/attendance/inside',
  society(),
  can(PERM.attendanceView),
  read,
  validate({ query: q.inside }),
  h(async (req, res) => ok(res, await insideNow(req.ctx))),
);
r.get(
  '/staff/attendance/summary',
  society(),
  can(PERM.attendanceView),
  read,
  validate({ query: q.summary }),
  h(async (req, res) => ok(res, await summaryReport(societyIdOf(req.ctx), todayOf(req.ctx), v(req).query))),
);
r.post(
  '/staff/attendance/exports',
  routeMeta({ noSupportAccess: true }),
  society(),
  can(PERM.attendanceExport),
  requireFeature(ENT.payrollExport as FeatureKey, { mode: 'read' }),
  validate({ body: b.export }),
  rateLimit({
    name: 'staff-attendance-export',
    limit: LIMITS.exportsPerHour,
    windowSeconds: 3600,
    key: req => (req.ctx.user ? String(req.ctx.user.id) : null),
  }),
  idempotency(),
  h(async (req, res) => ok(res, await requestExport(req.ctx, v(req).body), 'Export started', 202)),
);
r.post(
  '/staff/attendance/visits',
  society(),
  can(PERM.attendanceEdit),
  write,
  validate({ body: b.manual }),
  idempotency(),
  h(async (req, res) =>
    created(res, await staffTx(t => createManualVisit(req.ctx, v(req).body, t)), 'Visit recorded'),
  ),
);
r.patch(
  '/staff/attendance/visits/:id',
  society(),
  can(PERM.attendanceEdit),
  write,
  validate({ params: idParam, body: b.correct }),
  h(async (req, res) =>
    ok(res, await staffTx(t => correctVisit(req.ctx, v(req).params.id, v(req).body, t)), 'Visit corrected'),
  ),
);
r.post(
  '/staff/attendance/visits/:id/void',
  society(),
  can(PERM.attendanceEdit),
  write,
  validate({ params: idParam, body: b.void }),
  h(async (req, res) =>
    ok(res, await staffTx(t => voidVisit(req.ctx, v(req).params.id, v(req).body, t)), 'Visit voided'),
  ),
);
