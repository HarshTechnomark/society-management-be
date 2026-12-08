import { Router } from 'express';
import { validate } from '../../middlewares/validate.middleware';
import { idempotency } from '../../middlewares/idempotency.middleware';
import { requirePermission as can } from '../../middlewares/permission.middleware';
import { created, noContent, ok, okList } from '../../utils/response';
import { ENT, PERM } from './reports.constants';
import { feature, h, society, v } from './reports.http';
import * as s from './reports.validation';
import * as svc from './reports.saved.service';

/**
 * Part 24.4 saved-report routes (8.7). `reports.reports.export` for SHARED, the report's own rights, `reports.custom_report_builder` for
 * `columns` and the owner / `settings.members.edit` delete rule are checked by the service.
 */
export const reportsSavedRoutes = Router();
const r = reportsSavedRoutes;

r.get(
  '/reports/saved',
  society(),
  can(PERM.reportsView),
  feature(ENT.savedFilters, 'read'),
  validate({ query: s.savedList }),
  h(async (req, res) => {
    const out = await svc.listSaved(req.ctx, v(req).query);
    return okList(res, out.data, out.pagination);
  }),
);
r.post(
  '/reports/saved',
  society(),
  can(PERM.reportsView),
  feature(ENT.savedFilters),
  validate({ body: s.savedCreate }),
  idempotency(),
  h(async (req, res) => created(res, await svc.createSaved(req.ctx, v(req).body), 'Report saved')),
);
r.get(
  '/reports/saved/:id',
  society(),
  can(PERM.reportsView),
  feature(ENT.savedFilters, 'read'),
  validate({ params: s.idParam, query: s.empty }),
  h(async (req, res) => ok(res, await svc.getSaved(req.ctx, v(req).params.id))),
);
r.patch(
  '/reports/saved/:id',
  society(),
  can(PERM.reportsView),
  feature(ENT.savedFilters),
  validate({ params: s.idParam, body: s.savedPatch }),
  h(async (req, res) =>
    ok(res, await svc.updateSaved(req.ctx, v(req).params.id, v(req).body), 'Saved report updated'),
  ),
);
r.delete(
  '/reports/saved/:id',
  society(),
  can(PERM.reportsView),
  feature(ENT.savedFilters),
  validate({ params: s.idParam }),
  h(async (req, res) => {
    await svc.deleteSaved(req.ctx, v(req).params.id);
    return noContent(res);
  }),
);
