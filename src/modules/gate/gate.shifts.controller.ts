import type { Request, RequestHandler, Response } from 'express';
import { asyncHandler } from '../../utils/asyncHandler';
import { pageMeta } from '../../utils/pagination';
import { created, ok, okList } from '../../utils/response';
import { deviceOf } from './gate.middleware';
import {
  acknowledgeHandover,
  adminEndShift,
  cancelShift,
  createShifts,
  endMyShift,
  guardTiles,
  listShifts,
  setPin,
  shiftLogin,
  updateShift,
} from './gate.shifts.service';

/** Part 17.1 shift routes (8.4 gate, 8.13.3 admin). The login passes `res` only as the cookie sink of module 02 `sessions.issueForUser`. */
const h = (fn: (req: Request, res: Response) => Promise<unknown>): RequestHandler => asyncHandler(fn);
const v = (req: Request) => req.valid as { params: any; query: any; body: any };

export const shiftsController = {
  guards: h(async (_req, res) => ok(res, await guardTiles(deviceOf(res)))),
  pin: h(async (req, res) => ok(res, await setPin(req.ctx, deviceOf(res), v(req).body), 'PIN saved')),
  login: h(async (req, res) =>
    ok(res, await shiftLogin(req.ctx, deviceOf(res), v(req).body, res), 'Shift started'),
  ),
  end: h(async (req, res) => ok(res, await endMyShift(req.ctx, v(req).body), 'Shift ended')),
  acknowledge: h(async (req, res) =>
    ok(res, await acknowledgeHandover(req.ctx, v(req).params.shiftId, v(req).body), 'Handover acknowledged'),
  ),
  list: h(async (req, res) => {
    const q = v(req).query;
    const r = await listShifts(req.ctx, q);
    return okList(res, r.data, pageMeta(q.page, q.limit, r.total));
  }),
  create: h(async (req, res) => created(res, await createShifts(req.ctx, v(req).body), 'Shifts added')),
  update: h(async (req, res) =>
    ok(res, await updateShift(req.ctx, v(req).params.id, v(req).body), 'Shift updated'),
  ),
  cancel: h(async (req, res) =>
    ok(res, await cancelShift(req.ctx, v(req).params.id, v(req).body), 'Shift cancelled'),
  ),
  adminEnd: h(async (req, res) =>
    ok(res, await adminEndShift(req.ctx, v(req).params.id, v(req).body), 'Shift ended'),
  ),
};
