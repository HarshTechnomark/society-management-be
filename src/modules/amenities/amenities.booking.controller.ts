import type { Request, RequestHandler, Response } from 'express';
import { asyncHandler } from '../../utils/asyncHandler';
import { created, ok } from '../../utils/response';
import {
  acceptOffer,
  cancelAsAdmin,
  cancelMine,
  createBooking,
  payBooking,
  quoteBooking,
} from './amenities.booking.service';

/** Controllers of part 18.2 (8.8, 8.9, 8.12 to 8.14): parse nothing (the schemas did), call the service with `ctx`, write the envelope. */
const h = (fn: (req: Request, res: Response) => Promise<unknown>): RequestHandler => asyncHandler(fn);
const v = (req: Request) => req.valid;

export const bookingController = {
  meQuote: h(async (req, res) => ok(res, await quoteBooking(req.ctx, v(req).body, 'RESIDENT'))),
  adminQuote: h(async (req, res) => ok(res, await quoteBooking(req.ctx, v(req).body, 'ADMIN'))),
  meCreate: h(async (req, res) => {
    const r = await createBooking(req.ctx, v(req).body, 'RESIDENT');
    return created(res, r.data, r.message);
  }),
  adminCreate: h(async (req, res) => {
    const r = await createBooking(req.ctx, v(req).body, 'ADMIN');
    return created(res, r.data, r.message);
  }),
  pay: h(async (req, res) => {
    const r = await payBooking(req.ctx, v(req).params.id);
    return ok(res, r.data, r.message);
  }),
  acceptOffer: h(async (req, res) => {
    const r = await acceptOffer(req.ctx, v(req).params.id, v(req).body);
    return ok(res, r.data, r.message);
  }),
  meCancel: h(async (req, res) =>
    ok(res, await cancelMine(req.ctx, v(req).params.id, v(req).body), 'Booking cancelled'),
  ),
  adminCancel: h(async (req, res) =>
    ok(res, await cancelAsAdmin(req.ctx, v(req).params.id, v(req).body), 'Booking cancelled'),
  ),
};
