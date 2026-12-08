import { Router } from 'express';
import { validate } from '../../middlewares/validate.middleware';
import { requirePermission as can } from '../../middlewares/permission.middleware';
import { ok } from '../../utils/response';
import { PERM } from './reports.constants';
import { h, reconcileLimit, society, v } from './reports.http';
import * as s from './reports.validation';
import * as svc from './reports.checks.service';

/** Part 24.5 route (8.9): needs `reports.reports.view` AND `finance.accounts.view`; no plan key (unavailable checks are SKIPPED). */
export const reportsCheckRoutes = Router();

reportsCheckRoutes.get(
  '/reports/reconciliation',
  society(),
  can(PERM.reportsView),
  can(PERM.accountsView),
  validate({ query: s.reconciliationQuery }),
  reconcileLimit,
  h(async (req, res) => ok(res, await svc.reconcile(req.ctx, v(req).query))),
);
