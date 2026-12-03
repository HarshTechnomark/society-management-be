import type { Request, RequestHandler, Response } from 'express';
import { asyncHandler } from '../../utils/asyncHandler';
import { created, ok, okList } from '../../utils/response';
import type { ViolationSource } from './parking.constants';
import { parkingTx } from './parking.shared';
import {
  acknowledgeViolation,
  dismissViolation,
  fineViolation,
  identifyViolation,
  listGateViolations,
  listViolations,
  myViolations,
  offenders,
  recordViolation,
  resolveMyReport,
  resolveViolation,
  violationDetail,
} from './parking.violations.service';

const h = (fn: (req: Request, res: Response) => Promise<unknown>): RequestHandler => asyncHandler(fn);
// parsed by `validate` with the route's Zod schemas
const v = (req: Request) => req.valid as { params: any; query: any; body: any };

/** 8.14 / 8.22: `201` for a new violation, `200` with `merged: true` when the report joined an existing one (BR-19-42). */
const record = (source: ViolationSource) =>
  h(async (req, res) => {
    const r = await parkingTx(t => recordViolation(req.ctx, v(req).body, source, t));
    return r.merged
      ? ok(res, r.dto, 'Added to an existing report')
      : created(res, r.dto, 'Violation recorded');
  });

/** Part 19.3 violation controllers (admin 8.14 / 8.15, resident 8.22, gate 8.14 / 8.26). */
export const violationsController = {
  list: h(async (req, res) => {
    const r = await listViolations(req.ctx, v(req).query);
    return okList(res, r.items, r.pagination);
  }),
  gateList: h(async (req, res) => {
    const r = await listGateViolations(req.ctx, v(req).query);
    return okList(res, r.items, r.pagination);
  }),
  offenders: h(async (req, res) => {
    const r = await offenders(req.ctx, v(req).query);
    return okList(res, r.items, r.pagination);
  }),
  detail: h(async (req, res) => ok(res, await violationDetail(req.ctx, v(req).params.id))),
  create: record('ADMIN'),
  gateCreate: record('GUARD'),
  meCreate: record('RESIDENT'),
  identify: h(async (req, res) =>
    ok(
      res,
      await parkingTx(t => identifyViolation(req.ctx, v(req).params.id, v(req).body, t)),
      'Vehicle identified',
    ),
  ),
  resolve: h(async (req, res) =>
    ok(res, await parkingTx(t => resolveViolation(req.ctx, v(req).params.id, v(req).body, t)), 'Resolved'),
  ),
  gateResolve: h(async (req, res) =>
    ok(
      res,
      await parkingTx(t =>
        resolveViolation(req.ctx, v(req).params.id, { ...v(req).body, isConfirmed: true }, t),
      ),
      'Resolved',
    ),
  ),
  dismiss: h(async (req, res) =>
    ok(res, await parkingTx(t => dismissViolation(req.ctx, v(req).params.id, v(req).body, t)), 'Dismissed'),
  ),
  fine: h(async (req, res) =>
    ok(res, await parkingTx(t => fineViolation(req.ctx, v(req).params.id, v(req).body, t)), 'Fine levied'),
  ),
  mine: h(async (req, res) => ok(res, await myViolations(req.ctx))),
  acknowledge: h(async (req, res) =>
    ok(
      res,
      await parkingTx(t => acknowledgeViolation(req.ctx, v(req).params.id, v(req).body.version, t)),
      'Acknowledged',
    ),
  ),
  meResolve: h(async (req, res) =>
    ok(res, await parkingTx(t => resolveMyReport(req.ctx, v(req).params.id, v(req).body, t)), 'Resolved'),
  ),
};
