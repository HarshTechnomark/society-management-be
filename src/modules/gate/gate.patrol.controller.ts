import type { Request, RequestHandler, Response } from 'express';
import { asyncHandler } from '../../utils/asyncHandler';
import { pageMeta } from '../../utils/pagination';
import { created, ok, okList } from '../../utils/response';
import { siteOf } from './gate.middleware';
import {
  archiveCheckpoint,
  createCheckpoint,
  gateRounds,
  getPlans,
  listCheckpoints,
  listRounds,
  rotateCheckpointToken,
  roundDetail,
  savePlans,
  scanOnline,
  startAdhocRound,
  startRound,
  updateCheckpoint,
} from './gate.patrol.service';

/** Part 17.1 patrol routes (8.6). */
const h = (fn: (req: Request, res: Response) => Promise<unknown>): RequestHandler => asyncHandler(fn);
const v = (req: Request) => req.valid as { params: any; query: any; body: any };

export const patrolController = {
  gateRounds: h(async (req, res) => ok(res, await gateRounds(req.ctx))),
  adhoc: h(async (req, res) => created(res, await startAdhocRound(req.ctx, v(req).body), 'Round started')),
  start: h(async (req, res) =>
    ok(res, await startRound(req.ctx, v(req).params.id, v(req).body), 'Round started'),
  ),
  scan: h(async (req, res) => {
    const r = await scanOnline(req.ctx, siteOf(res), v(req).body);
    return r.duplicate ? ok(res, r, 'Already scanned') : created(res, r, 'Scan recorded');
  }),
  checkpoints: h(async (req, res) => {
    const q = v(req).query;
    const r = await listCheckpoints(req.ctx, q);
    return okList(res, r.data, pageMeta(q.page, q.limit, r.total));
  }),
  createCheckpoint: h(async (req, res) =>
    created(res, await createCheckpoint(req.ctx, v(req).body), 'Checkpoint added'),
  ),
  updateCheckpoint: h(async (req, res) =>
    ok(res, await updateCheckpoint(req.ctx, v(req).params.id, v(req).body), 'Checkpoint updated'),
  ),
  archiveCheckpoint: h(async (req, res) =>
    ok(res, await archiveCheckpoint(req.ctx, v(req).params.id, v(req).body), 'Checkpoint archived'),
  ),
  rotateToken: h(async (req, res) =>
    ok(res, await rotateCheckpointToken(req.ctx, v(req).params.id, v(req).body), 'New QR code issued'),
  ),
  plans: h(async (req, res) => ok(res, await getPlans(req.ctx))),
  savePlans: h(async (req, res) => ok(res, await savePlans(req.ctx, v(req).body), 'Patrol plans saved')),
  rounds: h(async (req, res) => {
    const q = v(req).query;
    const r = await listRounds(req.ctx, q);
    return res.status(200).json({
      success: true,
      data: { items: r.items, compliance: r.compliance },
      message: 'OK',
      pagination: pageMeta(q.page, q.limit, r.total),
    });
  }),
  round: h(async (req, res) => ok(res, await roundDetail(req.ctx, v(req).params.id))),
};
