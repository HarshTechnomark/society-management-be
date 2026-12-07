import { Router } from 'express';
import { validate } from '../../middlewares/validate.middleware';
import { idempotency } from '../../middlewares/idempotency.middleware';
import { requirePermission as can } from '../../middlewares/permission.middleware';
import { created, noContent, ok, okList } from '../../utils/response';
import { ENT, PERM } from './vendors.constants';
import { feature, featureWhen, h, society, stepUp, v } from './vendors.http';
import * as ps from './vendors.po.service';
import * as s from './vendors.po.validation';

/** Part 21.2 routes: purchase orders (8.0 rows 19–29). */
export const vendorsPoRoutes = Router();
const r = vendorsPoRoutes;
const po = (mode?: 'read') => feature(ENT.purchaseOrders, mode);
const hasQuotes = (req: Parameters<typeof v>[0]) => (v(req).body.quotations?.length ?? 0) > 0;

r.get(
  '/purchase-orders',
  society(),
  can(PERM.poView),
  po('read'),
  validate({ query: s.poList }),
  h(async (req, res) => {
    const out = await ps.listPurchaseOrders(req.ctx, v(req).query);
    return okList(res, out.data, out.pagination);
  }),
);
r.post(
  '/purchase-orders',
  society(),
  can(PERM.poCreate),
  po(),
  validate({ body: s.poCreate }),
  featureWhen(ENT.comparisonSheet, hasQuotes),
  idempotency(),
  h(async (req, res) =>
    created(res, await ps.createPurchaseOrder(req.ctx, v(req).body), 'Purchase order saved as draft'),
  ),
);
r.get(
  '/purchase-orders/:id',
  society(),
  can(PERM.poView),
  po('read'),
  validate({ params: s.idParam }),
  h(async (req, res) => ok(res, await ps.purchaseOrderDetail(req.ctx, v(req).params.id))),
);
r.patch(
  '/purchase-orders/:id',
  society(),
  can(PERM.poEdit),
  po(),
  validate({ params: s.idParam, body: s.poPatch }),
  featureWhen(ENT.comparisonSheet, hasQuotes),
  h(async (req, res) => ok(res, await ps.patchPurchaseOrder(req.ctx, v(req).params.id, v(req).body))),
);
r.delete(
  '/purchase-orders/:id',
  society(),
  can(PERM.poEdit),
  po(),
  validate({ params: s.idParam, body: s.versionOnly }),
  h(async (req, res) => {
    await ps.deletePurchaseOrder(req.ctx, v(req).params.id, v(req).body.version);
    return noContent(res);
  }),
);
r.post(
  '/purchase-orders/:id/submit',
  society(),
  can(PERM.poCreate),
  po(),
  feature(ENT.thresholdApprovals),
  validate({ params: s.idParam, body: s.versionOnly }),
  idempotency(),
  h(async (req, res) =>
    ok(res, await ps.submitPurchaseOrder(req.ctx, v(req).params.id, v(req).body.version)),
  ),
);
r.post(
  '/purchase-orders/:id/withdraw',
  society(),
  can(PERM.poEdit),
  po(),
  validate({ params: s.idParam, body: s.poWithdraw }),
  h(async (req, res) => ok(res, await ps.withdrawPurchaseOrder(req.ctx, v(req).params.id, v(req).body))),
);
r.post(
  '/purchase-orders/:id/issue',
  society(),
  can(PERM.poEdit),
  po(),
  validate({ params: s.idParam, body: s.versionOnly }),
  h(async (req, res) => ok(res, await ps.issuePurchaseOrder(req.ctx, v(req).params.id, v(req).body.version))),
);
r.post(
  '/purchase-orders/:id/receipts',
  society(),
  can(PERM.poEdit),
  feature(ENT.receipts),
  validate({ params: s.idParam, body: s.poReceipt }),
  idempotency(),
  h(async (req, res) => ok(res, await ps.recordReceipt(req.ctx, v(req).params.id, v(req).body))),
);
r.post(
  '/purchase-orders/:id/cancel',
  society(),
  can(PERM.poEdit),
  po(),
  validate({ params: s.idParam, body: s.poReason }),
  stepUp(),
  h(async (req, res) => ok(res, await ps.cancelPurchaseOrder(req.ctx, v(req).params.id, v(req).body))),
);
r.post(
  '/purchase-orders/:id/close',
  society(),
  can(PERM.poEdit),
  po(),
  validate({ params: s.idParam, body: s.poReason }),
  h(async (req, res) => ok(res, await ps.closePurchaseOrder(req.ctx, v(req).params.id, v(req).body))),
);
r.get(
  '/purchase-orders/:id/pdf-url',
  society(),
  can(PERM.poView),
  po('read'),
  validate({ params: s.idParam }),
  h(async (req, res) => ok(res, await ps.purchaseOrderPdfUrl(req.ctx, v(req).params.id))),
);
