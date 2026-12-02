import type { Request, RequestHandler, Response } from 'express';
import { asyncHandler } from '../../utils/asyncHandler';
import { ok, okList } from '../../utils/response';
import {
  adminBookingDetail,
  bookingIcs,
  exportBookings,
  listBookings,
  listMyBookings,
  myBookingDetail,
} from './amenities.reads.service';
import { bookingSummary } from './amenities.reports.service';
const h = (fn: (req: Request, res: Response) => Promise<unknown>): RequestHandler => asyncHandler(fn);
// parsed by `validate` with the route's Zod schemas
const v = (req: Request) => req.valid as { params: any; query: any; body: any };
const sid = (req: Request): number => req.ctx.society!.id;

/** Part 18.3 controllers: reads (8.10, 8.11, 8.20), reports (8.18). */
export const readsController = {
  list: h(async (req, res) => {
    const r = await listBookings(req.ctx, v(req).query);
    return okList(res, r.data, r.pagination);
  }),
  export: h(async (req, res) => {
    const r = await exportBookings(req.ctx, v(req).query);
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="${r.filename}"`);
    return res.status(200).send(r.csv);
  }),
  detail: h(async (req, res) => ok(res, await adminBookingDetail(req.ctx, v(req).params.id))),
  meList: h(async (req, res) => {
    const r = await listMyBookings(req.ctx, v(req).query);
    return okList(res, r.data, r.pagination);
  }),
  meDetail: h(async (req, res) => {
    res.setHeader('Cache-Control', 'no-store'); // carries the check-in token
    return ok(res, await myBookingDetail(req.ctx, v(req).params.id));
  }),
  ics: h(async (req, res) => {
    const r = await bookingIcs(req.ctx, v(req).params.id);
    res.setHeader('Content-Type', 'text/calendar; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="${r.filename}"`);
    return res.status(200).send(r.ics);
  }),
  summary: h(async (req, res) => ok(res, await bookingSummary(sid(req), v(req).query))),
};
