import type { Request, RequestHandler, Response } from 'express';
import { now } from '../../lib/clock';
import { asyncHandler } from '../../utils/asyncHandler';
import { created, ok, okList } from '../../utils/response';
import { bootstrap, gateSummary } from './gate.bootstrap.service';
import { collectDelivery, receiveDelivery, returnDelivery } from './gate.deliveries.core';
import { deliveryDto } from './gate.dto';
import { listGateDeliveries } from './gate.gatedeliveries.service';
import {
  getGateEntry,
  listGateEntries,
  lookupVisitor,
  reportUnknownVehicle,
  verifyAtGate,
  withCodeLimit,
} from './gate.gatevisitors.service';
import { siteOf } from './gate.middleware';
import { admitPass } from './gate.passes.core';
import { gateTx } from './gate.shared';
import {
  attachEntryPhoto,
  cancelEntry,
  checkInEntry,
  createWalkIn,
  exitEntry,
  recordGuardDecision,
  resendApproval,
} from './gate.visitors.core';

/** Part 17.2 controllers (8.5, 8.7 gate rows, 8.12). Services take `ctx` and the device's `site`; writes run in `gateTx` (commit-then-fail). */
const h = (fn: (req: Request, res: Response) => Promise<unknown>): RequestHandler => asyncHandler(fn);
const v = (req: Request) => req.valid as { params: any; query: any; body: any };

export const gateVisitorsController = {
  lookup: h(async (req, res) => ok(res, await lookupVisitor(req.ctx, siteOf(res), v(req).query))),
  createEntry: h(async (req, res) => {
    const r = await gateTx(t => createWalkIn(req.ctx, siteOf(res), v(req).body, t));
    if (r.duplicate) return ok(res, r, 'Already recorded');
    const { duplicate: _d, ...rest } = r;
    return created(res, rest, 'Visitor recorded');
  }),
  listEntries: h(async (req, res) => {
    const r = await listGateEntries(req.ctx, v(req).query);
    return okList(res, r.data, r.pagination);
  }),
  getEntry: h(async (req, res) => ok(res, await getGateEntry(req.ctx, v(req).params.id))),
  resend: h(async (req, res) =>
    ok(
      res,
      await gateTx(t => resendApproval(req.ctx, siteOf(res), v(req).params.id, v(req).body, t)),
      'Approval request sent again',
    ),
  ),
  recordDecision: h(async (req, res) =>
    ok(
      res,
      await gateTx(t => recordGuardDecision(req.ctx, siteOf(res), v(req).params.id, v(req).body, t)),
      'Decision recorded',
    ),
  ),
  cancel: h(async (req, res) =>
    ok(
      res,
      await gateTx(t => cancelEntry(req.ctx, siteOf(res), v(req).params.id, v(req).body, t)),
      'Entry cancelled',
    ),
  ),
  checkIn: h(async (req, res) =>
    ok(
      res,
      await gateTx(t => checkInEntry(req.ctx, siteOf(res), v(req).params.id, v(req).body, t)),
      'Checked in',
    ),
  ),
  exit: h(async (req, res) =>
    ok(
      res,
      await gateTx(t =>
        exitEntry(req.ctx, siteOf(res), v(req).params.id, { ...v(req).body, admin: false }, t),
      ),
      'Exit recorded',
    ),
  ),
  photo: h(async (req, res) =>
    ok(res, await gateTx(t => attachEntryPhoto(req.ctx, v(req).params.id, v(req).body, t)), 'Photo added'),
  ),
  verifyPass: h(async (req, res) =>
    ok(res, await verifyAtGate(req.ctx, siteOf(res), v(req).body), 'Pass valid'),
  ),
  admitPass: h(async (req, res) => {
    const site = siteOf(res);
    const body = v(req).body;
    const r = await withCodeLimit(site, body, () => gateTx(t => admitPass(req.ctx, site, body, t)));
    if (r.duplicate) return ok(res, r, 'Already admitted');
    const { duplicate: _d, ...rest } = r;
    return created(res, rest, 'Visitor admitted');
  }),
  unknownVehicle: h(async (req, res) =>
    ok(res, await reportUnknownVehicle(req.ctx, v(req).body), 'Vehicle reported'),
  ),

  // deliveries (8.7)
  listDeliveries: h(async (req, res) => {
    const r = await listGateDeliveries(req.ctx, v(req).query);
    return okList(res, r.data, r.pagination);
  }),
  receive: h(async (req, res) => {
    const r = await gateTx(t => receiveDelivery(req.ctx, siteOf(res), v(req).body, t));
    if (r.duplicate) return ok(res, r, 'Already recorded');
    const { duplicate: _d, ...rest } = r;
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

  // offline bootstrap and summary (8.12)
  bootstrap: h(async (req, res) => ok(res, await bootstrap(req.ctx, siteOf(res), v(req).query))),
  summary: h(async (req, res) => ok(res, await gateSummary(req.ctx, siteOf(res), v(req).query))),
};
