import { Router } from 'express';
import { validate } from '../../middlewares/validate.middleware';
import {
  requirePermission as can,
  requirePlatformPermission as canPlatform,
} from '../../middlewares/permission.middleware';
import { platformMiddleware } from '../../middlewares/society.middleware';
import { ok } from '../../utils/response';
import { ENT, PERM } from './reports.constants';
import { feature, h, society, v } from './reports.http';
import * as s from './reports.validation';
import * as svc from './reports.dashboard.service';

/** Part 24.1 routes (8.1, 8.2, 8.10). Today needs no plan key (always on); KPI routes need `reports.kpi_registry`. */
export const reportsDashboardRoutes = Router();
const r = reportsDashboardRoutes;

r.get(
  '/dashboards/today',
  society(),
  can(PERM.todayView),
  validate({ query: s.empty }),
  h(async (req, res) => ok(res, await svc.today(req.ctx))),
);
r.get(
  '/dashboards/kpis',
  society(),
  can(PERM.todayView),
  feature(ENT.kpiRegistry, 'read'),
  validate({ query: s.empty }),
  h(async (req, res) => ok(res, await svc.listKpis(req.ctx))),
);
r.get(
  '/dashboards/kpis/:kpiKey/trend',
  society(),
  can(PERM.todayView),
  feature(ENT.kpiRegistry, 'read'),
  validate({ params: s.kpiKeyParam, query: s.trendQuery }),
  h(async (req, res) => ok(res, await svc.kpiTrend(req.ctx, v(req).params.kpiKey, v(req).query))),
);
r.get(
  '/platform/kpis/trend',
  platformMiddleware(),
  canPlatform(PERM.platformDashboardView),
  validate({ query: s.platformTrendQuery }),
  h(async (req, res) => ok(res, await svc.platformTrend(req.ctx, v(req).query))),
);
