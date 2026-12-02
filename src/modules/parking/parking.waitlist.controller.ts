import type { Request, RequestHandler, Response } from 'express';
import { asyncHandler } from '../../utils/asyncHandler';
import { created, ok, okList } from '../../utils/response';
import { confirmDraw, getDraw, listDraws, rejectDraw, runDraw } from './parking.lottery.service';
import { acceptOffer, closeEntry, joinWaitlist, listWaitlist, offerEntry } from './parking.waitlist.service';

const h = (fn: (req: Request, res: Response) => Promise<unknown>): RequestHandler => asyncHandler(fn);
// parsed by `validate` with the route's Zod schemas
const v = (req: Request) => req.valid as { params: any; query: any; body: any };

/** Part 19.4 controllers (8.16, 8.17, 8.20). */
export const waitlistController = {
  list: h(async (req, res) => {
    const r = await listWaitlist(req.ctx, v(req).query);
    return okList(res, r.data, r.pagination);
  }),
  join: h(async (req, res) =>
    created(res, await joinWaitlist(req.ctx, v(req).body, 'admin'), 'Added to the waitlist'),
  ),
  offer: h(async (req, res) =>
    ok(res, await offerEntry(req.ctx, v(req).params.id, v(req).body), 'Slot offered'),
  ),
  accept: h(async (req, res) =>
    ok(res, await acceptOffer(req.ctx, v(req).params.id, v(req).body, 'admin'), 'Offer accepted'),
  ),
  decline: h(async (req, res) =>
    ok(res, await closeEntry(req.ctx, v(req).params.id, 'DECLINE', v(req).body, 'admin'), 'Offer declined'),
  ),
  withdraw: h(async (req, res) =>
    ok(res, await closeEntry(req.ctx, v(req).params.id, 'WITHDRAW', v(req).body, 'admin'), 'Withdrawn'),
  ),
  runDraw: h(async (req, res) => created(res, await runDraw(req.ctx, v(req).body), 'Lottery drawn')),
  listDraws: h(async (req, res) => {
    const r = await listDraws(req.ctx, v(req).query);
    return okList(res, r.data, r.pagination);
  }),
  getDraw: h(async (req, res) => ok(res, await getDraw(req.ctx, v(req).params.drawKey, 'admin'))),
  confirmDraw: h(async (req, res) =>
    ok(res, await confirmDraw(req.ctx, v(req).params.drawKey), 'Lottery confirmed'),
  ),
  rejectDraw: h(async (req, res) =>
    ok(res, await rejectDraw(req.ctx, v(req).params.drawKey, v(req).body.reason), 'Lottery rejected'),
  ),

  meJoin: h(async (req, res) =>
    created(res, await joinWaitlist(req.ctx, v(req).body, 'me'), 'Added to the waitlist'),
  ),
  meAccept: h(async (req, res) =>
    ok(res, await acceptOffer(req.ctx, v(req).params.id, v(req).body, 'me'), 'Offer accepted'),
  ),
  meDecline: h(async (req, res) =>
    ok(res, await closeEntry(req.ctx, v(req).params.id, 'DECLINE', v(req).body, 'me'), 'Offer declined'),
  ),
  meWithdraw: h(async (req, res) =>
    ok(res, await closeEntry(req.ctx, v(req).params.id, 'WITHDRAW', v(req).body, 'me'), 'Withdrawn'),
  ),
  meDraw: h(async (req, res) => ok(res, await getDraw(req.ctx, v(req).params.drawKey, 'me'))),
};
