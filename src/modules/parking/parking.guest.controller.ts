import type { Request, RequestHandler, Response } from 'express';
import { asyncHandler } from '../../utils/asyncHandler';
import { created, ok, okList } from '../../utils/response';
import { parkingTx } from './parking.shared';
import {
  bookGuest,
  cancelGuestBooking,
  checkInGuest,
  checkOutById,
  guestSlotsBoard,
  listGuestSessions,
  listMyGuestBookings,
} from './parking.guest.service';

const h = (fn: (req: Request, res: Response) => Promise<unknown>): RequestHandler => asyncHandler(fn);
// parsed by `validate` with the route's Zod schemas
const v = (req: Request) => req.valid as { params: any; query: any; body: any };

/** Part 19.3 guest parking controllers (8.21 resident bookings, 8.24 gate board, 8.25 sessions). */
export const guestController = {
  adminList: h(async (req, res) => {
    const r = await listGuestSessions(req.ctx, v(req).query);
    return okList(res, r.items, r.pagination);
  }),
  checkOut: h(async (req, res) =>
    ok(
      res,
      await parkingTx(t => checkOutById(req.ctx, v(req).params.id, v(req).body.version, t)),
      'Checked out',
    ),
  ),
  board: h(async (req, res) => ok(res, await guestSlotsBoard(req.ctx, v(req).query.vehicleClass))),
  checkIn: h(async (req, res) =>
    created(res, await parkingTx(t => checkInGuest(req.ctx, v(req).body, t)), 'Guest parked'),
  ),
  mine: h(async (req, res) => {
    const r = await listMyGuestBookings(req.ctx, v(req).query);
    return okList(res, r.items, r.pagination);
  }),
  book: h(async (req, res) =>
    created(res, await parkingTx(t => bookGuest(req.ctx, v(req).body, t)), 'Guest parking booked'),
  ),
  cancel: h(async (req, res) =>
    ok(
      res,
      await parkingTx(t => cancelGuestBooking(req.ctx, v(req).params.id, v(req).body.version, t)),
      'Booking cancelled',
    ),
  ),
};
