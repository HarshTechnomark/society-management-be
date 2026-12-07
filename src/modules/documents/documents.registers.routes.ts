import { Router } from 'express';
import { validate } from '../../middlewares/validate.middleware';
import { idempotency } from '../../middlewares/idempotency.middleware';
import { requirePermission as can } from '../../middlewares/permission.middleware';
import { created, ok, okList } from '../../utils/response';
import { ENT, PERM } from './documents.constants';
import { feature, h, noStore, noSupport, registerExportLimit, society, stepUp, v } from './documents.http';
import * as c from './documents.validation';
import * as s from './documents.registers.validation';
import * as nm from './documents.nominations.service';
import * as rs from './documents.registers.service';
import * as sh from './documents.shares.service';

/**
 * Part 23.3 routes: member register, nominations, register exports, share certificates, my membership (8.6, 8.7).
 * Literal sub-paths come before `:id` siblings. Foundation: every handler answers `501 NOT_IMPLEMENTED` until the part fills its service.
 */
export const documentsRegisterRoutes = Router();
const r = documentsRegisterRoutes;

r.get(
  '/registers/members',
  noSupport(),
  society(),
  can(PERM.registersView),
  feature(ENT.statutoryRegisters, 'read'),
  validate({ query: s.memberList }),
  h(async (req, res) => {
    const out = await rs.listMembers(req.ctx, v(req).query);
    return okList(res, out.data, out.pagination);
  }),
);
r.post(
  '/registers/members',
  noSupport(),
  society(),
  can(PERM.registersEdit),
  feature(ENT.statutoryRegisters),
  validate({ body: s.memberCreate }),
  idempotency(),
  h(async (req, res) => created(res, await rs.admitMember(req.ctx, v(req).body), 'Member admitted')),
);
r.post(
  '/registers/members/import',
  noSupport(),
  society(),
  can(PERM.registersEdit),
  feature(ENT.statutoryRegisters),
  validate({ body: s.memberImport }),
  stepUp(),
  h(async (req, res) => {
    const out = await rs.importMembers(req.ctx, v(req).body);
    return 'imported' in out ? ok(res, out, 'Register imported', 201) : ok(res, out, 'Dry run complete');
  }),
);
r.get(
  '/registers/members/:id',
  noSupport(),
  society(),
  can(PERM.registersView),
  feature(ENT.statutoryRegisters, 'read'),
  validate({ params: c.idParam }),
  h(async (req, res) => ok(res, await rs.memberDetail(req.ctx, v(req).params.id))),
);
r.patch(
  '/registers/members/:id',
  noSupport(),
  society(),
  can(PERM.registersEdit),
  feature(ENT.statutoryRegisters),
  validate({ params: c.idParam, body: s.memberPatch }),
  h(async (req, res) =>
    ok(res, await rs.patchMember(req.ctx, v(req).params.id, v(req).body), 'Register entry saved'),
  ),
);
r.post(
  '/registers/members/:id/cease',
  noSupport(),
  society(),
  can(PERM.registersEdit),
  feature(ENT.statutoryRegisters),
  validate({ params: c.idParam, body: s.memberCease }),
  stepUp(),
  h(async (req, res) =>
    ok(res, await rs.ceaseMember(req.ctx, v(req).params.id, v(req).body), 'Membership ceased'),
  ),
);
r.get(
  '/registers/members/:id/nominations',
  noSupport(),
  society(),
  can(PERM.registersView),
  feature(ENT.statutoryRegisters, 'read'),
  validate({ params: c.idParam }),
  h(async (req, res) => ok(res, await nm.listNominations(req.ctx, v(req).params.id))),
);
r.post(
  '/registers/members/:id/nominations',
  noSupport(),
  society(),
  can(PERM.registersEdit),
  feature(ENT.statutoryRegisters),
  validate({ params: c.idParam, body: s.nominationCreate }),
  idempotency(),
  h(async (req, res) =>
    created(res, await nm.recordNomination(req.ctx, v(req).params.id, v(req).body), 'Nomination recorded'),
  ),
);
r.post(
  '/registers/members/:id/nominations/revoke',
  noSupport(),
  society(),
  can(PERM.registersEdit),
  feature(ENT.statutoryRegisters),
  validate({ params: c.idParam, body: s.nominationRevoke }),
  h(async (req, res) =>
    ok(res, await nm.revokeNomination(req.ctx, v(req).params.id, v(req).body.reason), 'Nomination revoked'),
  ),
);
r.post(
  '/registers/exports',
  noSupport(),
  society(),
  can(PERM.registersExport),
  feature(ENT.statutoryRegisters),
  validate({ body: s.registerExportCreate }),
  stepUp(),
  registerExportLimit,
  idempotency(),
  h(async (req, res) => ok(res, await rs.startRegisterExport(req.ctx, v(req).body), 'Export queued', 202)),
);
r.get(
  '/registers/exports/:id',
  noSupport(),
  society(),
  can(PERM.registersExport),
  feature(ENT.statutoryRegisters, 'read'),
  validate({ params: c.idParam }),
  noStore,
  h(async (req, res) => ok(res, await rs.registerExportStatus(req.ctx, v(req).params.id))),
);
r.get(
  '/share-certificates',
  noSupport(),
  society(),
  can(PERM.registersView),
  feature(ENT.statutoryRegisters, 'read'),
  validate({ query: s.shareList }),
  h(async (req, res) => {
    const out = await sh.listShares(req.ctx, v(req).query);
    return okList(res, out.data, out.pagination);
  }),
);
r.post(
  '/share-certificates',
  noSupport(),
  society(),
  can(PERM.registersEdit),
  feature(ENT.statutoryRegisters),
  validate({ body: s.shareCreate }),
  idempotency(),
  h(async (req, res) => created(res, await sh.createShare(req.ctx, v(req).body), 'Draft saved')),
);
r.get(
  '/share-certificates/:id',
  noSupport(),
  society(),
  can(PERM.registersView),
  feature(ENT.statutoryRegisters, 'read'),
  validate({ params: c.idParam }),
  h(async (req, res) => ok(res, await sh.shareDetail(req.ctx, v(req).params.id))),
);
r.patch(
  '/share-certificates/:id',
  noSupport(),
  society(),
  can(PERM.registersEdit),
  feature(ENT.statutoryRegisters),
  validate({ params: c.idParam, body: s.sharePatch }),
  h(async (req, res) => ok(res, await sh.patchShare(req.ctx, v(req).params.id, v(req).body), 'Draft saved')),
);
r.post(
  '/share-certificates/:id/submit',
  noSupport(),
  society(),
  can(PERM.registersEdit),
  feature(ENT.statutoryRegisters),
  validate({ params: c.idParam, body: c.versionOnly }),
  h(async (req, res) =>
    ok(res, await sh.submitShare(req.ctx, v(req).params.id, v(req).body.version), 'Sent for approval'),
  ),
);
r.post(
  '/share-certificates/:id/discard',
  noSupport(),
  society(),
  can(PERM.registersEdit),
  feature(ENT.statutoryRegisters),
  validate({ params: c.idParam, body: c.versionOnly }),
  h(async (req, res) =>
    ok(res, await sh.discardShare(req.ctx, v(req).params.id, v(req).body.version), 'Draft discarded'),
  ),
);
r.post(
  '/share-certificates/:id/duplicate',
  noSupport(),
  society(),
  can(PERM.registersEdit),
  feature(ENT.statutoryRegisters),
  validate({ params: c.idParam, body: s.shareDuplicate }),
  idempotency(),
  h(async (req, res) =>
    created(res, await sh.duplicateShare(req.ctx, v(req).params.id, v(req).body), 'Duplicate created'),
  ),
);
r.post(
  '/share-certificates/:id/cancel',
  noSupport(),
  society(),
  can(PERM.registersEdit),
  feature(ENT.statutoryRegisters),
  validate({ params: c.idParam, body: s.shareCancel }),
  h(async (req, res) =>
    ok(res, await sh.cancelShare(req.ctx, v(req).params.id, v(req).body), 'Cancellation sent for approval'),
  ),
);
r.get(
  '/share-certificates/:id/download-url',
  noSupport(),
  society(),
  can(PERM.registersView),
  feature(ENT.digitalShareCertificates, 'read'),
  validate({ params: c.idParam, query: c.empty }),
  noStore,
  h(async (req, res) => ok(res, await sh.shareDownloadUrl(req.ctx, v(req).params.id))),
);
r.get(
  '/me/membership',
  noSupport(),
  society(),
  can(PERM.residentView),
  feature(ENT.statutoryRegisters, 'read'),
  validate({ query: c.empty }),
  h(async (req, res) => ok(res, await rs.myMembership(req.ctx))),
);
r.get(
  '/me/membership/share-certificates/:id/download-url',
  noSupport(),
  society(),
  can(PERM.residentView),
  feature(ENT.digitalShareCertificates, 'read'),
  validate({ params: c.idParam, query: c.empty }),
  noStore,
  h(async (req, res) => ok(res, await sh.myShareDownloadUrl(req.ctx, v(req).params.id))),
);
