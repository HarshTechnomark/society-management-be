import { Router } from 'express';
import { reportsDashboardRoutes } from './reports.dashboard.routes';
import { reportsExportRoutes } from './reports.exports.routes';
import { reportsSavedRoutes } from './reports.saved.routes';
import { reportsScheduleRoutes } from './reports.schedules.routes';
import { reportsCheckRoutes } from './reports.checks.routes';
import { reportsRunnerRoutes } from './reports.runner.routes';

/**
 * Module 24 router, mounted ONCE in `app.ts` (`api.use(reportsRoutes)`): `/dashboards/*`, `/reports/*`, `/platform/kpis/trend`.
 * Order matters (8): the fixed `/reports/<segment>` routers come before the runner's `/reports/:reportKey`.
 */
export const reportsRoutes = Router();

reportsRoutes.use(reportsDashboardRoutes); // 24.1
reportsRoutes.use(reportsExportRoutes); // 24.4
reportsRoutes.use(reportsSavedRoutes); // 24.4
reportsRoutes.use(reportsScheduleRoutes); // 24.4
reportsRoutes.use(reportsCheckRoutes); // 24.5
reportsRoutes.use(reportsRunnerRoutes); // 24.2 (last)
