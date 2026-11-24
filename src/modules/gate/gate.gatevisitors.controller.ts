import type { Request, RequestHandler, Response } from 'express';
import { asyncHandler } from '../../utils/asyncHandler';
import { created, ok, okList } from '../../utils/response';
import {
  getGateEntry,
  listGateEntries,
  lookupVisitor,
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

/** Part 17.2 gate visitor controllers (8.5). Services take `ctx` and the device's `site`; writes run in `gateTx` (commit-then-fail). */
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
};
