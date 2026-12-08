import { Router } from 'express';
import { validate } from '../../middlewares/validate.middleware';
import { requirePermission as can } from '../../middlewares/permission.middleware';
import { ok } from '../../utils/response';
import { PERM } from './reports.constants';
import { freshLimit, h, metaOf, reportAccess, runLimit, society, v } from './reports.http';
import * as s from './reports.validation';
import * as svc from './reports.runner.service';

/**
 * Part 24.2 routes (8.3, 8.4). Mounted LAST in `reports.routes.ts`: the fixed segments (`exports`, `saved`, `schedules`, `reconciliation`,
 * `catalogue`) come before `/reports/:reportKey`. Report keys contain a dot, so they never collide with them.
 */
export const reportsRunnerRoutes = Router();
const r = reportsRunnerRoutes;

r.get(
  '/reports/catalogue',
  society(),
  can(PERM.reportsView),
  validate({ query: s.empty }),
  h(async (req, res) => ok(res, await svc.catalogue(req.ctx))),
);
r.get(
  '/reports/:reportKey',
  society(),
  can(PERM.reportsView),
  reportAccess('read'),
  validate({ params: s.reportKeyParam, query: s.empty }),
  h(async (req, res) => ok(res, await svc.definition(req.ctx, metaOf(req)))),
);
r.get(
  '/reports/:reportKey/run',
  society(),
  can(PERM.reportsView),
  reportAccess('read'),
  validate({ params: s.reportKeyParam, query: s.runQuery }),
  runLimit,
  freshLimit,
  h(async (req, res) => ok(res, await svc.run(req.ctx, metaOf(req), v(req).query))),
);
