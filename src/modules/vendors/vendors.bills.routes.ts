import { Router } from 'express';
import { validate } from '../../middlewares/validate.middleware';
import { idempotency } from '../../middlewares/idempotency.middleware';
import { requirePermission as can } from '../../middlewares/permission.middleware';
import { created, noContent, ok, okList } from '../../utils/response';
import { ENT, PERM } from './vendors.constants';
import { feature, h, society, stepUp, v } from './vendors.http';
import * as bs from './vendors.bills.service';
import * as s from './vendors.bills.validation';

/** Part 21.3 routes: vendor bills (8.0 rows 30–37). The literal `/vendor-bills/tds-preview` is declared before `/vendor-bills/:id`. */
export const vendorsBillRoutes = Router();
const r = vendorsBillRoutes;
const bills = (mode?: 'read') => feature(ENT.bills, mode);

r.get(
  '/vendor-bills',
  society(),
  can(PERM.poView),
  bills('read'),
  validate({ query: s.billList }),
  h(async (req, res) => {
    const out = await bs.listBills(req.ctx, v(req).query);
    return okList(res, out.data, out.pagination);
  }),
);
r.get(
  '/vendor-bills/tds-preview',
  society(),
  can(PERM.poCreate),
  bills('read'),
  validate({ query: s.tdsPreview }),
  h(async (req, res) => ok(res, await bs.previewTds(req.ctx, v(req).query))),
);
r.post(
  '/vendor-bills',
  society(),
  can(PERM.poCreate),
  bills(),
  validate({ body: s.billCreate }),
  idempotency(),
  h(async (req, res) => created(res, await bs.createBill(req.ctx, v(req).body), 'Bill saved as draft')),
);
r.get(
  '/vendor-bills/:id',
  society(),
  can(PERM.poView),
  bills('read'),
  validate({ params: s.idParam }),
  h(async (req, res) => ok(res, await bs.billDetail(req.ctx, v(req).params.id))),
);
r.patch(
  '/vendor-bills/:id',
  society(),
  can(PERM.poEdit),
  bills(),
  validate({ params: s.idParam, body: s.billPatch }),
  h(async (req, res) => ok(res, await bs.patchBill(req.ctx, v(req).params.id, v(req).body))),
);
r.delete(
  '/vendor-bills/:id',
  society(),
  can(PERM.poEdit),
  bills(),
  validate({ params: s.idParam, body: s.versionOnly }),
  h(async (req, res) => {
    await bs.deleteBill(req.ctx, v(req).params.id, v(req).body.version);
    return noContent(res);
  }),
);
r.post(
  '/vendor-bills/:id/submit',
  society(),
  can(PERM.poCreate),
  bills(),
  feature(ENT.thresholdApprovals),
  validate({ params: s.idParam, body: s.versionOnly }),
  idempotency(),
  h(async (req, res) => ok(res, await bs.submitBill(req.ctx, v(req).params.id, v(req).body.version))),
);
r.post(
  '/vendor-bills/:id/withdraw',
  society(),
  can(PERM.poEdit),
  bills(),
  validate({ params: s.idParam, body: s.billWithdraw }),
  h(async (req, res) => ok(res, await bs.withdrawBill(req.ctx, v(req).params.id, v(req).body))),
);
r.post(
  '/vendor-bills/:id/cancel',
  society(),
  can(PERM.poApprove),
  bills(),
  validate({ params: s.idParam, body: s.billCancel }),
  stepUp(),
  idempotency(),
  h(async (req, res) => ok(res, await bs.cancelBill(req.ctx, v(req).params.id, v(req).body))),
);
