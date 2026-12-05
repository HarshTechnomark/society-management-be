import { Router, type Request, type RequestHandler, type Response } from 'express';
import { z } from 'zod';
import { validate } from '../../middlewares/validate.middleware';
import { idempotency } from '../../middlewares/idempotency.middleware';
import { requireFeature } from '../../middlewares/entitlement.middleware';
import { societyMiddleware } from '../../middlewares/society.middleware';
import { requirePermission as can } from '../../middlewares/permission.middleware';
import { asyncHandler } from '../../utils/asyncHandler';
import { created, ok, okList } from '../../utils/response';
import type { FeatureKey } from '../subscriptions/subscriptions.catalogue';
import { ENT, PERM } from './staff.constants';
import { cancelLeaveWork, createWorkLeave, listOwnLeave } from './staff.leave.service';
import { leaveQueries, leaveSchemas } from './staff.leave.validation';
import { emptyQuery, idParam, month, ymd } from './staff.roster.validation';
import { societyIdOf, staffTx } from './staff.shared';
import { workAttendance, workMe, workShifts, workStaffOf } from './staff.work.service';

/**
 * Part 20.3 work app routes (8.25, reads and leave; `POST /work/staff/attendance` is 20.4). Permission `work.attendance.create` (own record
 * only): every handler resolves the caller's staff row first (`403 NOT_A_STAFF_MEMBER`).
 */
export const staffWorkRoutes = Router();
const r = staffWorkRoutes;
const society = () => societyMiddleware();
const read = (k: string) => requireFeature(k as FeatureKey, { mode: 'read' });
const write = (k: string) => requireFeature(k as FeatureKey);

const v = (req: Request) => req.valid as { params: any; query: any; body: any };
const h = (fn: (req: Request, res: Response) => Promise<unknown>): RequestHandler => asyncHandler(fn);
const self = can(PERM.workAttendance);

r.get(
  '/work/staff/me',
  society(),
  self,
  read(ENT.attendanceRegister),
  validate({ query: emptyQuery }),
  h(async (req, res) => ok(res, await workMe(req.ctx, await workStaffOf(req.ctx)))),
);
r.get(
  '/work/staff/shifts',
  society(),
  self,
  read(ENT.shifts),
  validate({ query: z.object({ fromDate: ymd, toDate: ymd }).strict() }),
  h(async (req, res) => ok(res, await workShifts(req.ctx, await workStaffOf(req.ctx), v(req).query))),
);
r.get(
  '/work/staff/attendance',
  society(),
  self,
  read(ENT.attendanceRegister),
  validate({ query: z.object({ month }).strict() }),
  h(async (req, res) =>
    ok(res, await workAttendance(req.ctx, await workStaffOf(req.ctx), v(req).query.month)),
  ),
);
r.get(
  '/work/staff/leave',
  society(),
  self,
  read(ENT.leave),
  validate({ query: leaveQueries.work }),
  h(async (req, res) => {
    const staff = await workStaffOf(req.ctx);
    const out = await listOwnLeave(societyIdOf(req.ctx), staff.id, v(req).query);
    return okList(res, out.items, out.pagination);
  }),
);
r.post(
  '/work/staff/leave',
  society(),
  self,
  write(ENT.leave),
  validate({ body: leaveSchemas.workCreate }),
  idempotency(),
  h(async (req, res) => {
    const staff = await workStaffOf(req.ctx);
    return created(
      res,
      await staffTx(t => createWorkLeave(req.ctx, staff.id, v(req).body, t)),
      'Leave requested',
    );
  }),
);
r.post(
  '/work/staff/leave/:id/cancel',
  society(),
  self,
  write(ENT.leave),
  validate({ params: idParam, body: leaveSchemas.workCancel }),
  h(async (req, res) => {
    const staff = await workStaffOf(req.ctx);
    return ok(
      res,
      await staffTx(t => cancelLeaveWork(req.ctx, staff.id, v(req).params.id, v(req).body.version, t)),
      'Leave cancelled',
    );
  }),
);
