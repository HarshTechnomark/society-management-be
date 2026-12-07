import { Router } from 'express';
import { validate } from '../../middlewares/validate.middleware';
import { idempotency } from '../../middlewares/idempotency.middleware';
import { requirePermission as can, publicRoute } from '../../middlewares/permission.middleware';
import { created, ok, okList } from '../../utils/response';
import { ENT, PERM } from './documents.constants';
import {
  certificateRequestLimit,
  feature,
  h,
  noStore,
  noSupport,
  society,
  stepUp,
  v,
  verifyLimit,
} from './documents.http';
import * as c from './documents.validation';
import * as s from './documents.certificates.validation';
import * as cs from './documents.certificates.service';

/**
 * Part 23.2 routes: certificate desk: types, requests (admin, bulk, resident), cancel, waive, revoke, PDF, public verification (8.5).
 * Literal sub-paths come before `:id` siblings. Foundation: every handler answers `501 NOT_IMPLEMENTED` until the part fills its service.
 */
export const documentsCertificateRoutes = Router();
const r = documentsCertificateRoutes;

r.get(
  '/certificate-types',
  society(),
  can(PERM.certificatesView),
  feature(ENT.certificateDesk, 'read'),
  validate({ query: c.empty }),
  h(async (req, res) => ok(res, await cs.certificateTypes(req.ctx))),
);
r.get(
  '/certificate-requests',
  society(),
  can(PERM.certificatesView),
  feature(ENT.certificateDesk, 'read'),
  validate({ query: s.requestList }),
  h(async (req, res) => {
    const out = await cs.listRequests(req.ctx, v(req).query);
    return okList(res, out.data, out.pagination);
  }),
);
r.post(
  '/certificate-requests',
  society(),
  can(PERM.certificatesCreate),
  feature(ENT.certificateDesk),
  validate({ body: s.adminRequestCreate }),
  idempotency(),
  h(async (req, res) => created(res, await cs.createRequest(req.ctx, v(req).body), 'Request created')),
);
r.post(
  '/certificate-requests/bulk',
  society(),
  can(PERM.certificatesCreate),
  feature(ENT.bulkCertificates),
  validate({ body: s.bulkCreate }),
  idempotency(),
  h(async (req, res) => ok(res, await cs.bulkCreate(req.ctx, v(req).body), 'Bulk requests processed')),
);
r.get(
  '/certificate-requests/:id',
  society(),
  can(PERM.certificatesView),
  feature(ENT.certificateDesk, 'read'),
  validate({ params: c.idParam }),
  h(async (req, res) => ok(res, await cs.requestDetail(req.ctx, v(req).params.id))),
);
r.post(
  '/certificate-requests/:id/cancel',
  society(),
  can(PERM.certificatesCreate),
  feature(ENT.certificateDesk),
  validate({ params: c.idParam, body: s.requestCancel }),
  h(async (req, res) =>
    ok(res, await cs.cancelRequest(req.ctx, v(req).params.id, v(req).body), 'Request cancelled'),
  ),
);
r.post(
  '/certificate-requests/:id/waive-fee',
  society(),
  can(PERM.certificatesApprove),
  feature(ENT.certificateDesk),
  validate({ params: c.idParam, body: s.waiveFee }),
  h(async (req, res) =>
    ok(res, await cs.waiveFee(req.ctx, v(req).params.id, v(req).body.reason), 'Fee waived'),
  ),
);
r.post(
  '/certificate-requests/:id/revoke',
  society(),
  can(PERM.certificatesApprove),
  feature(ENT.certificateDesk),
  validate({ params: c.idParam, body: s.revokeBody }),
  stepUp(),
  h(async (req, res) =>
    ok(res, await cs.revokeRequest(req.ctx, v(req).params.id, v(req).body.reason), 'Certificate revoked'),
  ),
);
r.post(
  '/certificate-requests/:id/regenerate-pdf',
  society(),
  can(PERM.certificatesApprove),
  feature(ENT.certificateDesk),
  validate({ params: c.idParam, body: c.empty }),
  h(async (req, res) => ok(res, await cs.regeneratePdf(req.ctx, v(req).params.id), 'PDF queued', 202)),
);
r.get(
  '/certificate-requests/:id/download-url',
  noSupport(),
  society(),
  can(PERM.certificatesView),
  feature(ENT.certificateDesk, 'read'),
  validate({ params: c.idParam, query: c.empty }),
  noStore,
  h(async (req, res) => ok(res, await cs.requestDownloadUrl(req.ctx, v(req).params.id))),
);
r.get(
  '/me/certificate-types',
  society(),
  can(PERM.residentView),
  feature(ENT.certificateDesk, 'read'),
  validate({ query: c.empty }),
  h(async (req, res) => ok(res, await cs.myCertificateTypes(req.ctx))),
);
r.get(
  '/me/certificate-requests',
  society(),
  can(PERM.residentView),
  feature(ENT.certificateDesk, 'read'),
  validate({ query: s.myRequestList }),
  h(async (req, res) => {
    const out = await cs.myRequests(req.ctx, v(req).query);
    return okList(res, out.data, out.pagination);
  }),
);
r.post(
  '/me/certificate-requests',
  society(),
  can(PERM.residentCreate),
  feature(ENT.certificateDesk),
  validate({ body: s.residentRequestCreate }),
  certificateRequestLimit,
  idempotency(),
  h(async (req, res) => created(res, await cs.createMyRequest(req.ctx, v(req).body), 'Request created')),
);
r.get(
  '/me/certificate-requests/:id',
  society(),
  can(PERM.residentView),
  feature(ENT.certificateDesk, 'read'),
  validate({ params: c.idParam }),
  h(async (req, res) => ok(res, await cs.myRequestDetail(req.ctx, v(req).params.id))),
);
r.post(
  '/me/certificate-requests/:id/cancel',
  society(),
  can(PERM.residentCreate),
  feature(ENT.certificateDesk),
  validate({ params: c.idParam, body: s.requestCancel }),
  h(async (req, res) =>
    ok(res, await cs.cancelMyRequest(req.ctx, v(req).params.id, v(req).body), 'Request cancelled'),
  ),
);
r.get(
  '/me/certificate-requests/:id/download-url',
  noSupport(),
  society(),
  can(PERM.residentView),
  feature(ENT.certificateDesk, 'read'),
  validate({ params: c.idParam, query: c.empty }),
  noStore,
  h(async (req, res) => ok(res, await cs.myRequestDownloadUrl(req.ctx, v(req).params.id))),
);
r.get(
  '/public/certificates/:code/verify',
  publicRoute(),
  verifyLimit,
  validate({ params: s.verifyParam }),
  noStore,
  h(async (req, res) => ok(res, await cs.verifyCertificate(v(req).params.code))),
);
