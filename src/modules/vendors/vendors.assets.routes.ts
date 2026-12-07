import { Router, type Request } from 'express';
import { validate } from '../../middlewares/validate.middleware';
import { idempotency } from '../../middlewares/idempotency.middleware';
import { requirePermission as can } from '../../middlewares/permission.middleware';
import { created, noContent, ok, okList } from '../../utils/response';
import { ENT, PERM } from './vendors.constants';
import { feature, featureWhen, h, qrSheetLimit, society, v } from './vendors.http';
import * as as from './vendors.assets.service';
import * as ss from './vendors.schedules.service';
import * as ws from './vendors.workorders.service';
import * as s from './vendors.assets.validation';

/**
 * Part 21.4 routes: assets and QR tags (8.0 rows 38–45), maintenance schedules (rows 46–49), work orders (rows 50–56). Literal `/assets/qr-tags`
 * and `/assets/scan/:qrToken` are declared before `/assets/:id`. Body-dependent plan checks (`featureWhen`) follow the 8.5.2 / 8.6.2 / 8.7.6 notes.
 */
export const vendorsAssetRoutes = Router();
const r = vendorsAssetRoutes;
const register = (mode?: 'read') => feature(ENT.assetRegister, mode);
const pm = (mode?: 'read') => feature(ENT.calendarPm, mode);
const body = (req: Request) => v(req).body as Record<string, unknown>;
const sent = (k: string) => (req: Request) => body(req)[k] != null;
const notNone = (k: string) => (req: Request) => body(req)[k] != null && body(req)[k] !== 'NONE';
const assetPlanChecks = [
  featureWhen(ENT.warrantyAmc, sent('amcContractId')),
  featureWhen(ENT.lifecycleCost, notNone('depreciationMethod')),
  featureWhen(ENT.statutory, notNone('statutoryType')),
];

// ------------------------------------------------------------------ 8.5 assets
r.get(
  '/assets',
  society(),
  can(PERM.assetsView),
  register('read'),
  validate({ query: s.assetList }),
  h(async (req, res) => {
    const out = await as.listAssets(req.ctx, v(req).query);
    return okList(res, out.data, out.pagination);
  }),
);
r.post(
  '/assets',
  society(),
  can(PERM.assetsCreate),
  register(),
  validate({ body: s.assetCreate }),
  ...assetPlanChecks,
  idempotency(),
  h(async (req, res) => created(res, await as.createAsset(req.ctx, v(req).body), 'Asset added')),
);
r.post(
  '/assets/qr-tags',
  society(),
  can(PERM.assetsView),
  feature(ENT.qrTags),
  validate({ body: s.qrTags }),
  qrSheetLimit,
  h(async (req, res) =>
    ok(res, await as.requestQrSheet(req.ctx, v(req).body), 'QR sheet is being prepared', 202),
  ),
);
r.get(
  '/assets/qr-tags/:jobId/pdf-url',
  society(),
  can(PERM.assetsView),
  feature(ENT.qrTags, 'read'),
  validate({ params: s.qrSheetJobParam }),
  h(async (req, res) => ok(res, await as.qrSheetPdfUrl(req.ctx, v(req).params.jobId))),
);
r.get(
  '/assets/scan/:qrToken',
  society(),
  can(PERM.assetsView),
  feature(ENT.qrInfoPage, 'read'),
  validate({ params: s.qrTokenParam }),
  h(async (req, res) => ok(res, await as.scanAsset(req.ctx, v(req).params.qrToken))),
);
r.get(
  '/assets/:id',
  society(),
  can(PERM.assetsView),
  register('read'),
  validate({ params: s.idParam }),
  h(async (req, res) => ok(res, await as.assetDetail(req.ctx, v(req).params.id))),
);
r.patch(
  '/assets/:id',
  society(),
  can(PERM.assetsEdit),
  register(),
  validate({ params: s.idParam, body: s.assetPatch }),
  ...assetPlanChecks,
  h(async (req, res) => ok(res, await as.patchAsset(req.ctx, v(req).params.id, v(req).body))),
);
r.delete(
  '/assets/:id',
  society(),
  can(PERM.assetsDelete),
  register(),
  validate({ params: s.idParam, body: s.versionOnly }),
  h(async (req, res) => {
    await as.deleteAsset(req.ctx, v(req).params.id, v(req).body.version);
    return noContent(res);
  }),
);
r.post(
  '/assets/:id/status',
  society(),
  can(PERM.assetsEdit),
  register(),
  validate({ params: s.idParam, body: s.assetStatus }),
  h(async (req, res) => ok(res, await as.changeAssetStatus(req.ctx, v(req).params.id, v(req).body))),
);
r.post(
  '/assets/:id/qr-token/rotate',
  society(),
  can(PERM.assetsEdit),
  feature(ENT.qrTags),
  validate({ params: s.idParam, body: s.versionOnly }),
  h(async (req, res) => ok(res, await as.rotateQrToken(req.ctx, v(req).params.id, v(req).body.version))),
);

// ------------------------------------------------------------------ 8.6 maintenance schedules
const meterTrigger = (req: Request) => {
  const t = body(req).triggerType;
  return t === 'METER' || t === 'CALENDAR_OR_METER';
};
const schedulePlanChecks = [
  featureWhen(ENT.meterPm, meterTrigger),
  featureWhen(ENT.checklists, sent('checklistTemplateId')),
];
r.get(
  '/maintenance-schedules',
  society(),
  can(PERM.assetsView),
  pm('read'),
  validate({ query: s.scheduleList }),
  h(async (req, res) => {
    const out = await ss.listSchedules(req.ctx, v(req).query);
    return okList(res, out.data, out.pagination);
  }),
);
r.post(
  '/maintenance-schedules',
  society(),
  can(PERM.assetsCreate),
  pm(),
  validate({ body: s.scheduleCreate }),
  ...schedulePlanChecks,
  idempotency(),
  h(async (req, res) => created(res, await ss.createSchedule(req.ctx, v(req).body), 'Schedule created')),
);
r.get(
  '/maintenance-schedules/:id',
  society(),
  can(PERM.assetsView),
  pm('read'),
  validate({ params: s.idParam }),
  h(async (req, res) => ok(res, await ss.scheduleDetail(req.ctx, v(req).params.id))),
);
r.get(
  '/maintenance-schedules/:id/preview',
  society(),
  can(PERM.assetsView),
  pm('read'),
  validate({ params: s.idParam }),
  h(async (req, res) => ok(res, await ss.previewSchedule(req.ctx, v(req).params.id))),
);
r.patch(
  '/maintenance-schedules/:id',
  society(),
  can(PERM.assetsEdit),
  pm(),
  validate({ params: s.idParam, body: s.schedulePatch }),
  ...schedulePlanChecks,
  h(async (req, res) => ok(res, await ss.patchSchedule(req.ctx, v(req).params.id, v(req).body))),
);
r.post(
  '/maintenance-schedules/:id/status',
  society(),
  can(PERM.assetsEdit),
  pm(),
  validate({ params: s.idParam, body: s.scheduleStatus }),
  h(async (req, res) => ok(res, await ss.changeScheduleStatus(req.ctx, v(req).params.id, v(req).body))),
);

// ------------------------------------------------------------------ 8.7 work orders
r.get(
  '/work-orders',
  society(),
  can(PERM.assetsView),
  register('read'),
  validate({ query: s.workOrderList }),
  h(async (req, res) => {
    const out = await ws.listWorkOrders(req.ctx, v(req).query);
    return okList(res, out.data, out.pagination);
  }),
);
r.post(
  '/work-orders',
  society(),
  can(PERM.assetsCreate),
  register(),
  validate({ body: s.workOrderCreate }),
  featureWhen(ENT.checklists, sent('checklistTemplateId')),
  idempotency(),
  h(async (req, res) => created(res, await ws.createWorkOrder(req.ctx, v(req).body), 'Work order created')),
);
r.get(
  '/work-orders/:id',
  society(),
  can(PERM.assetsView),
  register('read'),
  validate({ params: s.idParam }),
  h(async (req, res) => ok(res, await ws.workOrderDetail(req.ctx, v(req).params.id))),
);
r.patch(
  '/work-orders/:id',
  society(),
  can(PERM.assetsEdit),
  register(),
  validate({ params: s.idParam, body: s.workOrderPatch }),
  featureWhen(ENT.checklists, sent('checklistTemplateId')),
  h(async (req, res) => ok(res, await ws.patchWorkOrder(req.ctx, v(req).params.id, v(req).body))),
);
r.post(
  '/work-orders/:id/assign',
  society(),
  can(PERM.assetsEdit),
  register(),
  validate({ params: s.idParam, body: s.workOrderAssign }),
  h(async (req, res) => ok(res, await ws.assignWorkOrder(req.ctx, v(req).params.id, v(req).body))),
);
r.post(
  '/work-orders/:id/status',
  society(),
  can(PERM.assetsEdit),
  register(),
  validate({ params: s.idParam, body: s.workOrderStatus }),
  h(async (req, res) => ok(res, await ws.workOrderAction(req.ctx, v(req).params.id, v(req).body))),
);
r.post(
  '/work-orders/:id/verify',
  society(),
  can(PERM.assetsEdit),
  register(),
  validate({ params: s.idParam, body: s.workOrderVerify }),
  featureWhen(ENT.rating, sent('rating')),
  h(async (req, res) => ok(res, await ws.verifyWorkOrder(req.ctx, v(req).params.id, v(req).body))),
);
r.post(
  '/work-orders/:id/cancel',
  society(),
  can(PERM.assetsEdit),
  register(),
  validate({ params: s.idParam, body: s.workOrderCancel }),
  h(async (req, res) => ok(res, await ws.cancelWorkOrder(req.ctx, v(req).params.id, v(req).body))),
);
