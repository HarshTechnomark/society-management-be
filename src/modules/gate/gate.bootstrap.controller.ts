import type { Request, RequestHandler, Response } from 'express';
import { asyncHandler } from '../../utils/asyncHandler';
import { ok } from '../../utils/response';
import { bootstrap, gateSummary } from './gate.bootstrap.service';
import { siteOf } from './gate.middleware';

/** Part 17.2: 8.12.1 offline bootstrap and 8.12.2 gate summary (read only; the device's `site` scopes the summary and the offline salt). */
const h = (fn: (req: Request, res: Response) => Promise<unknown>): RequestHandler => asyncHandler(fn);
const q = (req: Request) => (req.valid as { query: Record<string, never> }).query;

export const gateBootstrapController = {
  bootstrap: h(async (req, res) => ok(res, await bootstrap(req.ctx, siteOf(res), q(req)))),
  summary: h(async (req, res) => ok(res, await gateSummary(req.ctx, siteOf(res), q(req)))),
};
