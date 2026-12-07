import { Router } from 'express';
import { validate } from '../../middlewares/validate.middleware';
import { idempotency } from '../../middlewares/idempotency.middleware';
import { requirePermission as can } from '../../middlewares/permission.middleware';
import { created, noContent, ok, okList } from '../../utils/response';
import { ENT, PERM } from './documents.constants';
import { feature, featureWhen, h, noStore, noSupport, society, stepUp, v } from './documents.http';
import * as c from './documents.validation';
import * as s from './documents.library.validation';
import * as ls from './documents.library.service';

/**
 * Part 23.1 routes: library: folders, documents, versions, downloads, holds, storage, expiring, packs, resident library (8.3, 8.4).
 * Literal sub-paths come before `:id` siblings. Foundation: every handler answers `501 NOT_IMPLEMENTED` until the part fills its service.
 */
export const documentsLibraryRoutes = Router();
const r = documentsLibraryRoutes;

r.get(
  '/document-folders',
  society(),
  can(PERM.documentsView),
  feature(ENT.folderRepository, 'read'),
  validate({ query: c.empty }),
  h(async (req, res) => ok(res, await ls.listFolders(req.ctx))),
);
r.post(
  '/document-folders',
  society(),
  can(PERM.documentsEdit),
  feature(ENT.folderRepository),
  validate({ body: s.folderCreate }),
  idempotency(),
  h(async (req, res) => created(res, await ls.createFolder(req.ctx, v(req).body), 'Folder created')),
);
r.patch(
  '/document-folders/:id',
  society(),
  can(PERM.documentsEdit),
  feature(ENT.folderRepository),
  validate({ params: c.idParam, body: s.folderPatch }),
  h(async (req, res) =>
    ok(res, await ls.patchFolder(req.ctx, v(req).params.id, v(req).body), 'Folder saved'),
  ),
);
r.delete(
  '/document-folders/:id',
  society(),
  can(PERM.documentsDelete),
  feature(ENT.folderRepository),
  validate({ params: c.idParam, body: s.folderDelete }),
  h(async (req, res) => {
    await ls.deleteFolder(req.ctx, v(req).params.id, v(req).body);
    return noContent(res);
  }),
);
r.post(
  '/document-folders/:id/legal-hold',
  society(),
  can(PERM.documentsDelete),
  feature(ENT.folderRepository),
  validate({ params: c.idParam, body: s.holdBody }),
  stepUp(),
  h(async (req, res) =>
    ok(res, await ls.setFolderHold(req.ctx, v(req).params.id, v(req).body.reason), 'Legal hold placed'),
  ),
);
r.delete(
  '/document-folders/:id/legal-hold',
  society(),
  can(PERM.documentsDelete),
  feature(ENT.folderRepository),
  validate({ params: c.idParam, body: s.holdBody }),
  stepUp(),
  h(async (req, res) =>
    ok(res, await ls.releaseFolderHold(req.ctx, v(req).params.id, v(req).body.reason), 'Legal hold released'),
  ),
);
r.get(
  '/documents',
  society(),
  can(PERM.documentsView),
  feature(ENT.folderRepository, 'read'),
  validate({ query: s.documentList }),
  featureWhen(ENT.search, req => !!v(req).query.q, 'read'),
  featureWhen(ENT.expiryTracking, req => v(req).query.expiringInDays !== undefined, 'read'),
  h(async (req, res) => {
    const out = await ls.listDocuments(req.ctx, v(req).query);
    return okList(res, out.data, out.pagination);
  }),
);
r.get(
  '/documents/storage',
  society(),
  can(PERM.documentsEdit),
  feature(ENT.folderRepository, 'read'),
  validate({ query: c.empty }),
  h(async (req, res) => ok(res, await ls.storage(req.ctx))),
);
r.get(
  '/documents/expiring',
  society(),
  can(PERM.documentsView),
  feature(ENT.expiryTracking, 'read'),
  validate({ query: s.expiringQuery }),
  h(async (req, res) => {
    const out = await ls.listExpiring(req.ctx, v(req).query);
    return okList(res, out.data, out.pagination);
  }),
);
r.post(
  '/documents/packs',
  noSupport(),
  society(),
  can(PERM.documentsEdit),
  feature(ENT.folderRepository),
  validate({ body: s.packCreate }),
  featureWhen(ENT.handoverPack, req => v(req).body.kind === 'HANDOVER'),
  featureWhen(ENT.auditPack, req => v(req).body.kind === 'AUDIT'),
  idempotency(),
  h(async (req, res) => ok(res, await ls.startPack(req.ctx, v(req).body), 'Pack queued', 202)),
);
r.get(
  '/documents/packs/:id',
  noSupport(),
  society(),
  can(PERM.documentsEdit),
  feature(ENT.folderRepository, 'read'),
  validate({ params: c.idParam }),
  noStore,
  h(async (req, res) => ok(res, await ls.packStatus(req.ctx, v(req).params.id))),
);
r.post(
  '/documents',
  society(),
  can(PERM.documentsCreate),
  feature(ENT.folderRepository),
  validate({ body: s.documentCreate }),
  featureWhen(ENT.expiryTracking, req => v(req).body.validFrom != null || v(req).body.validUntil != null),
  idempotency(),
  h(async (req, res) => created(res, await ls.createDocument(req.ctx, v(req).body), 'Document created')),
);
r.get(
  '/documents/:id',
  society(),
  can(PERM.documentsView),
  feature(ENT.folderRepository, 'read'),
  validate({ params: c.idParam }),
  h(async (req, res) => ok(res, await ls.documentDetail(req.ctx, v(req).params.id))),
);
r.patch(
  '/documents/:id',
  society(),
  can(PERM.documentsEdit),
  feature(ENT.folderRepository),
  validate({ params: c.idParam, body: s.documentPatch }),
  featureWhen(ENT.expiryTracking, req => v(req).body.validFrom != null || v(req).body.validUntil != null),
  h(async (req, res) =>
    ok(res, await ls.patchDocument(req.ctx, v(req).params.id, v(req).body), 'Document saved'),
  ),
);
r.post(
  '/documents/:id/versions',
  society(),
  can(PERM.documentsEdit),
  feature(ENT.versions),
  validate({ params: c.idParam, body: s.versionAdd }),
  featureWhen(ENT.expiryTracking, req => v(req).body.validFrom != null || v(req).body.validUntil != null),
  idempotency(),
  h(async (req, res) =>
    created(res, await ls.addVersion(req.ctx, v(req).params.id, v(req).body), 'Version added'),
  ),
);
r.get(
  '/documents/:id/versions',
  society(),
  can(PERM.documentsView),
  feature(ENT.versions, 'read'),
  validate({ params: c.idParam }),
  h(async (req, res) => ok(res, await ls.listVersions(req.ctx, v(req).params.id))),
);
r.post(
  '/documents/:id/versions/:versionNo/restore',
  society(),
  can(PERM.documentsEdit),
  feature(ENT.versions),
  validate({ params: c.versionNoParam, body: s.versionRestore }),
  h(async (req, res) =>
    created(
      res,
      await ls.restoreVersion(req.ctx, v(req).params.id, v(req).params.versionNo, v(req).body),
      'Version restored',
    ),
  ),
);
r.get(
  '/documents/:id/download-url',
  noSupport(),
  society(),
  can(PERM.documentsView),
  feature(ENT.folderRepository, 'read'),
  validate({ params: c.idParam, query: s.downloadQuery }),
  noStore,
  h(async (req, res) => ok(res, await ls.documentDownloadUrl(req.ctx, v(req).params.id, v(req).query))),
);
r.post(
  '/documents/:id/archive',
  society(),
  can(PERM.documentsDelete),
  feature(ENT.folderRepository),
  validate({ params: c.idParam, body: s.archiveBody }),
  h(async (req, res) =>
    ok(res, await ls.archiveDocument(req.ctx, v(req).params.id, v(req).body), 'Document archived'),
  ),
);
r.post(
  '/documents/:id/unarchive',
  society(),
  can(PERM.documentsEdit),
  feature(ENT.folderRepository),
  validate({ params: c.idParam, body: s.unarchiveBody }),
  h(async (req, res) =>
    ok(res, await ls.unarchiveDocument(req.ctx, v(req).params.id, v(req).body.version), 'Document restored'),
  ),
);
r.post(
  '/documents/:id/legal-hold',
  society(),
  can(PERM.documentsDelete),
  feature(ENT.folderRepository),
  validate({ params: c.idParam, body: s.holdBody }),
  stepUp(),
  h(async (req, res) =>
    ok(res, await ls.setDocumentHold(req.ctx, v(req).params.id, v(req).body.reason), 'Legal hold placed'),
  ),
);
r.delete(
  '/documents/:id/legal-hold',
  society(),
  can(PERM.documentsDelete),
  feature(ENT.folderRepository),
  validate({ params: c.idParam, body: s.holdBody }),
  stepUp(),
  h(async (req, res) =>
    ok(
      res,
      await ls.releaseDocumentHold(req.ctx, v(req).params.id, v(req).body.reason),
      'Legal hold released',
    ),
  ),
);
r.get(
  '/documents/:id/access-log',
  noSupport(),
  society(),
  can(PERM.documentsEdit),
  feature(ENT.folderRepository, 'read'),
  validate({ params: c.idParam, query: s.accessLogQuery }),
  h(async (req, res) => {
    const out = await ls.accessLog(req.ctx, v(req).params.id, v(req).query);
    return okList(res, out.data, out.pagination);
  }),
);
r.get(
  '/me/society-documents',
  society(),
  can(PERM.residentView),
  feature(ENT.folderRepository, 'read'),
  validate({ query: s.myDocumentList }),
  h(async (req, res) => {
    const out = await ls.myDocuments(req.ctx, v(req).query);
    return okList(res, out.data, out.pagination);
  }),
);
r.get(
  '/me/society-documents/:id/download-url',
  noSupport(),
  society(),
  can(PERM.residentView),
  feature(ENT.folderRepository, 'read'),
  validate({ params: c.idParam, query: c.empty }),
  noStore,
  h(async (req, res) => ok(res, await ls.myDocumentDownloadUrl(req.ctx, v(req).params.id))),
);
