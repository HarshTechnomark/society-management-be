import { Router } from 'express';
import { validate } from '../../middlewares/validate.middleware';
import { idempotency } from '../../middlewares/idempotency.middleware';
import { requirePermission as can } from '../../middlewares/permission.middleware';
import { ok, okList } from '../../utils/response';
import { ENT, PERM } from './reports.constants';
import {
  allowSuspended,
  exportLimit,
  feature,
  h,
  metaOf,
  noStore,
  noSupport,
  reportAccess,
  society,
  v,
} from './reports.http';
import * as s from './reports.validation';
import * as svc from './reports.exports.service';

/**
 * Part 24.4 export routes (8.5, 8.6). Export and cancel are allowed while SUSPENDED (BR-24-13); export and download-url are closed to support
 * sessions (13). Step-up for `unmasked: true` is checked by the service (`401 REAUTH_REQUIRED`, only when asked).
 */
export const reportsExportRoutes = Router();
const r = reportsExportRoutes;

r.get(
  '/reports/exports',
  society(),
  can(PERM.reportsView),
  feature(ENT.asyncExports, 'read'),
  validate({ query: s.exportList }),
  h(async (req, res) => {
    const out = await svc.listExports(req.ctx, v(req).query);
    return okList(res, out.data, out.pagination);
  }),
);
r.get(
  '/reports/exports/:jobId',
  society(),
  can(PERM.reportsView),
  feature(ENT.asyncExports, 'read'),
  validate({ params: s.jobIdParam, query: s.empty }),
  h(async (req, res) => ok(res, await svc.getExport(req.ctx, v(req).params.jobId))),
);
r.get(
  '/reports/exports/:jobId/download-url',
  noSupport(),
  society(),
  // BR-24-31/32: scheduled-delivery recipients need only reports.reports.view + the report's rights; the requester's
  // reports.reports.export is checked in the service
  can(PERM.reportsView),
  feature(ENT.asyncExports, 'read'),
  validate({ params: s.jobIdParam, query: s.empty }),
  noStore,
  h(async (req, res) => ok(res, await svc.downloadUrl(req.ctx, v(req).params.jobId))),
);
r.post(
  '/reports/exports/:jobId/cancel',
  allowSuspended(),
  society(),
  can(PERM.reportsExport),
  feature(ENT.asyncExports),
  validate({ params: s.jobIdParam, body: s.empty }),
  h(async (req, res) => ok(res, await svc.cancelExport(req.ctx, v(req).params.jobId), 'Export cancelled')),
);
r.post(
  '/reports/:reportKey/export',
  noSupport(),
  allowSuspended(),
  society(),
  can(PERM.reportsExport),
  feature(ENT.asyncExports),
  reportAccess('write'),
  validate({ params: s.reportKeyParam, body: s.exportBody }),
  exportLimit,
  idempotency(),
  h(async (req, res) =>
    ok(res, await svc.requestExport(req.ctx, metaOf(req), v(req).body), 'Export started', 202),
  ),
);
