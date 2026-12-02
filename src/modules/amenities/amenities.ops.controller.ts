import type { Request, RequestHandler, Response } from 'express';
import { asyncHandler } from '../../utils/asyncHandler';
import { ok } from '../../utils/response';
import { bookings } from './amenities.public';
import {
  decideDamage,
  gateCheckIn,
  recordDamage,
  releaseDeposit,
  staffCheckIn,
  staffCheckOut,
  staffNoShow,
} from './amenities.ops.service';

const h = (fn: (req: Request, res: Response) => Promise<unknown>): RequestHandler => asyncHandler(fn);
// parsed by `validate` with the route's Zod schemas
const v = (req: Request) => req.valid as { params: any; query: any; body: any };

/** Part 18.3 controllers of the operations (8.15 to 8.17) and the gate routes (8.21). */
export const opsController = {
  checkIn: h(async (req, res) =>
    ok(res, await staffCheckIn(req.ctx, v(req).params.id, v(req).body), 'Checked in'),
  ),
  checkOut: h(async (req, res) =>
    ok(res, await staffCheckOut(req.ctx, v(req).params.id, v(req).body.version), 'Checked out'),
  ),
  noShow: h(async (req, res) =>
    ok(res, await staffNoShow(req.ctx, v(req).params.id, v(req).body.version), 'Marked no-show'),
  ),
  damage: h(async (req, res) =>
    ok(res, await recordDamage(req.ctx, v(req).params.id, v(req).body), 'Damage recorded'),
  ),
  decide: h(async (req, res) =>
    ok(res, await decideDamage(req.ctx, v(req).params.id, v(req).body), 'Damage decided'),
  ),
  release: h(async (req, res) =>
    ok(res, await releaseDeposit(req.ctx, v(req).params.id, v(req).body), 'Deposit release requested'),
  ),
  gateToday: h(async (req, res) => ok(res, await bookings.todayForGate(req.ctx.society!.id))),
  gateCheckIn: h(async (req, res) => ok(res, await gateCheckIn(req.ctx, v(req).body), 'Checked in')),
};
