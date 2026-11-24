import type { Request, RequestHandler, Response } from 'express';
import { now } from '../../lib/clock';
import { asyncHandler } from '../../utils/asyncHandler';
import { created, ok, okList } from '../../utils/response';
import { collectDelivery, receiveDelivery, returnDelivery } from './gate.deliveries.core';
import { deliveryDto } from './gate.dto';
import { listGateDeliveries, reportUnknownVehicle } from './gate.gatedeliveries.service';
import { siteOf } from './gate.middleware';
import { gateTx } from './gate.shared';

/**
 * Part 17.2 delivery controllers (8.7.1 to 8.7.3, gate return of 8.7.4) and the unknown vehicle report (8.15). Writes run in `gateTx`, so a wrong
 * collection code (BR-17-35) commits the attempt counter and then answers 422 `DELIVERY_CODE_INVALID` / 429 `DELIVERY_CODE_LOCKED`.
 */
const h = (fn: (req: Request, res: Response) => Promise<unknown>): RequestHandler => asyncHandler(fn);
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const v = (req: Request) => req.valid as { params: any; query: any; body: any };

export const gateDeliveriesController = {
  list: h(async (req, res) => {
    const r = await listGateDeliveries(req.ctx, v(req).query);
    return okList(res, r.data, r.pagination);
  }),
  receive: h(async (req, res) => {
    const r = await gateTx(t => receiveDelivery(req.ctx, siteOf(res), v(req).body, t));
    const { duplicate, ...rest } = r;
    if (duplicate) return ok(res, r, 'Already recorded');
    return created(res, rest, 'Parcel logged');
  }),
  collect: h(async (req, res) =>
    ok(
      res,
      await gateTx(t => collectDelivery(req.ctx, siteOf(res), v(req).params.id, v(req).body, t)),
      'Parcel handed over',
    ),
  ),
  returnDelivery: h(async (req, res) => {
    const d = await gateTx(t => returnDelivery(req.ctx, v(req).params.id, v(req).body, t));
    return ok(res, await deliveryDto(d, now()), 'Parcel returned to the courier');
  }),
  unknownVehicle: h(async (req, res) =>
    ok(res, await reportUnknownVehicle(req.ctx, v(req).body), 'Vehicle reported'),
  ),
};
