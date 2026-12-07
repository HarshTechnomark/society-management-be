import { Router } from 'express';
import { validate } from '../../middlewares/validate.middleware';
import { idempotency } from '../../middlewares/idempotency.middleware';
import { requirePermission as can } from '../../middlewares/permission.middleware';
import { created, noContent, ok, okList } from '../../utils/response';
import { routeMeta } from '../societies/societies.guard';
import { ENT, PERM } from './vendors.constants';
import {
  bankChangeLimit,
  bankRevealLimit,
  feature,
  featureWhen,
  h,
  noStore,
  society,
  stepUp,
  stepUpWhen,
  v,
} from './vendors.http';
import * as vs from './vendors.vendors.service';
import * as cs from './vendors.contracts.service';
import * as s from './vendors.vendors.validation';
import { empty } from './vendors.validation';

/** Part 21.1 routes: vendors (8.0 rows 1–11) and vendor contracts (rows 12–18). */
export const vendorsVendorRoutes = Router();
const r = vendorsVendorRoutes;
const master = (mode?: 'read') => feature(ENT.vendorMaster, mode);
const contracts = (mode?: 'read') => feature(ENT.contracts, mode);

// ------------------------------------------------------------------ 8.1 vendors
r.get(
  '/vendors',
  society(),
  can(PERM.vendorsView),
  master('read'),
  validate({ query: s.vendorList }),
  h(async (req, res) => {
    const out = await vs.listVendors(req.ctx, v(req).query);
    return okList(res, out.data, out.pagination);
  }),
);
r.post(
  '/vendors',
  society(),
  can(PERM.vendorsCreate),
  master(),
  validate({ body: s.vendorCreate }),
  featureWhen(ENT.kyc, req => (v(req).body.kycDocuments?.length ?? 0) > 0),
  idempotency(),
  h(async (req, res) => created(res, await vs.createVendor(req.ctx, v(req).body), 'Vendor added')),
);
// Deviations (README): rows 70 and 71, literal paths before `/vendors/:id`; any of the three view keys.
r.get(
  '/vendors/options',
  society(),
  can(PERM.vendorsView, PERM.poView, PERM.assetsView),
  master('read'),
  validate({ query: s.vendorOptions }),
  h(async (req, res) => ok(res, await vs.vendorOptions(req.ctx, v(req).query))),
);
r.get(
  '/vendors/meta',
  society(),
  can(PERM.vendorsView, PERM.poView, PERM.assetsView),
  validate({ query: empty }),
  h(async (req, res) => ok(res, await vs.vendorsMeta(req.ctx))),
);
r.get(
  '/vendors/:id',
  society(),
  can(PERM.vendorsView),
  master('read'),
  validate({ params: s.idParam }),
  h(async (req, res) => ok(res, await vs.vendorDetail(req.ctx, v(req).params.id))),
);
r.patch(
  '/vendors/:id',
  society(),
  can(PERM.vendorsEdit),
  master(),
  validate({ params: s.idParam, body: s.vendorPatch }),
  featureWhen(ENT.kyc, req => (v(req).body.kycDocuments?.length ?? 0) > 0),
  h(async (req, res) =>
    ok(res, await vs.patchVendor(req.ctx, v(req).params.id, v(req).body), 'Vendor updated'),
  ),
);
r.delete(
  '/vendors/:id',
  society(),
  can(PERM.vendorsDelete),
  master(),
  validate({ params: s.idParam, body: s.versionOnly }),
  h(async (req, res) => {
    await vs.deleteVendor(req.ctx, v(req).params.id, v(req).body.version);
    return noContent(res);
  }),
);
r.post(
  '/vendors/:id/status',
  society(),
  can(PERM.vendorsEdit),
  master(),
  validate({ params: s.idParam, body: s.vendorStatus }),
  featureWhen(ENT.blacklisting, req => v(req).body.status === 'BLACKLISTED'),
  stepUpWhen(req => v(req).body?.status === 'BLACKLISTED'),
  h(async (req, res) => ok(res, await vs.changeVendorStatus(req.ctx, v(req).params.id, v(req).body))),
);
r.put(
  '/vendors/:id/bank-details',
  society(),
  can(PERM.vendorsEdit),
  feature(ENT.bankDetails),
  validate({ params: s.idParam, body: s.bankDetails }),
  stepUp(),
  bankChangeLimit,
  h(async (req, res) => ok(res, await vs.proposeBankDetails(req.ctx, v(req).params.id, v(req).body))),
);
r.post(
  '/vendors/:id/bank-details/verify',
  society(),
  can(PERM.vendorsEdit),
  feature(ENT.bankMakerChecker),
  validate({ params: s.idParam, body: s.bankVerify }),
  stepUp(),
  idempotency(),
  h(async (req, res) => ok(res, await vs.verifyBankDetails(req.ctx, v(req).params.id, v(req).body))),
);
r.post(
  '/vendors/:id/bank-details/reveal',
  routeMeta({ noSupportAccess: true }),
  society(),
  can(PERM.vendorsView),
  feature(ENT.bankDetails),
  validate({ params: s.idParam, body: empty }),
  stepUp(),
  bankRevealLimit,
  noStore,
  h(async (req, res) => ok(res, await vs.revealBankDetails(req.ctx, v(req).params.id))),
);
r.post(
  '/vendors/:id/portal-invite',
  society(),
  can(PERM.vendorsEdit),
  feature(ENT.vendorPortal),
  validate({ params: s.idParam, body: s.versionOnly }),
  idempotency(),
  h(async (req, res) => created(res, await vs.invitePortal(req.ctx, v(req).params.id, v(req).body.version))),
);
r.post(
  '/vendors/:id/portal-revoke',
  society(),
  can(PERM.vendorsEdit),
  feature(ENT.vendorPortal),
  validate({ params: s.idParam, body: s.portalRevoke }),
  h(async (req, res) => ok(res, await vs.revokePortal(req.ctx, v(req).params.id, v(req).body))),
);

// ------------------------------------------------------------------ 8.2 contracts
r.get(
  '/vendor-contracts',
  society(),
  can(PERM.vendorsView),
  contracts('read'),
  validate({ query: s.contractList }),
  h(async (req, res) => {
    const out = await cs.listContracts(req.ctx, v(req).query);
    return okList(res, out.data, out.pagination);
  }),
);
r.post(
  '/vendor-contracts',
  society(),
  can(PERM.vendorsCreate),
  contracts(),
  validate({ body: s.contractCreate }),
  idempotency(),
  h(async (req, res) =>
    created(res, await cs.createContract(req.ctx, v(req).body), 'Contract saved as draft'),
  ),
);
r.get(
  '/vendor-contracts/:id',
  society(),
  can(PERM.vendorsView),
  contracts('read'),
  validate({ params: s.idParam }),
  h(async (req, res) => ok(res, await cs.contractDetail(req.ctx, v(req).params.id))),
);
r.patch(
  '/vendor-contracts/:id',
  society(),
  can(PERM.vendorsEdit),
  contracts(),
  validate({ params: s.idParam, body: s.contractPatch }),
  h(async (req, res) => ok(res, await cs.patchContract(req.ctx, v(req).params.id, v(req).body))),
);
r.post(
  '/vendor-contracts/:id/activate',
  society(),
  can(PERM.vendorsEdit),
  contracts(),
  validate({ params: s.idParam, body: s.versionOnly }),
  h(async (req, res) => ok(res, await cs.activateContract(req.ctx, v(req).params.id, v(req).body.version))),
);
r.post(
  '/vendor-contracts/:id/terminate',
  society(),
  can(PERM.vendorsEdit),
  contracts(),
  validate({ params: s.idParam, body: s.contractTerminate }),
  h(async (req, res) => ok(res, await cs.terminateContract(req.ctx, v(req).params.id, v(req).body))),
);
r.post(
  '/vendor-contracts/:id/renew',
  society(),
  can(PERM.vendorsCreate),
  contracts(),
  validate({ params: s.idParam, body: s.contractRenew }),
  idempotency(),
  h(async (req, res) => created(res, await cs.renewContract(req.ctx, v(req).params.id, v(req).body))),
);
r.delete(
  '/vendor-contracts/:id',
  society(),
  can(PERM.vendorsDelete),
  contracts(),
  validate({ params: s.idParam, body: s.versionOnly }),
  h(async (req, res) => {
    await cs.deleteContract(req.ctx, v(req).params.id, v(req).body.version);
    return noContent(res);
  }),
);
