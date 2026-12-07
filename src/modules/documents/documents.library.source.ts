import { Op, UniqueConstraintError, type Transaction } from 'sequelize';
import { Document, DocumentFolder, DocumentVersion } from '../../models';
import { now } from '../../lib/clock';
import { enqueueAfterCommit } from '../../lib/queue';
import type { Ctx } from '../../types/context';
import { AppError, ConflictError, UnprocessableError, ValidationError } from '../../utils/errors';
import { todayIn } from '../vendors/vendors.time';
import {
  AUDIT,
  DOCUMENT_CATEGORIES,
  DOCUMENTS_QUEUE,
  ENTITY,
  ERR,
  FILE_PURPOSE,
  JOB_ID,
  JOBS,
  LIMITS,
  SYSTEM_FOLDERS,
  type DocumentCategory,
  type SystemFolderKey,
} from './documents.constants';
import { retainUntilOf, retentionOf } from './documents.calc';
import { documentsPorts } from './documents.ports';
import {
  auditDoc,
  docTx,
  documentPurged,
  folderNotFound,
  invalidState,
  legalHoldActive,
  societyIdOf,
  snapshot,
  todayOf,
  tzOf,
} from './documents.shared';
import { buildSearchText, folderMap } from './documents.library.core';

/**
 * Part 23.1 writes shared by the routes, the public API (8.11 `fileFromSource`, `archiveBySource`), the seed and the jobs: system folders
 * (7.15, `ensureSeeded` step `folders`), the insert of a document with its first version, the append of a version (BR-23-4, BR-23-6).
 */

// ------------------------------------------------------------------ system folders (7.15, BR-23-74)
/** Idempotent: creates the 12 system folders that are missing (parents first). A live user folder with the same name is adopted. */
export async function ensureSystemFolders(societyId: number, t: Transaction | null = null): Promise<number> {
  const have = await DocumentFolder.count({
    where: { societyId, systemKey: { [Op.ne]: null } },
    transaction: t ?? undefined,
  });
  if (have >= SYSTEM_FOLDERS.length) return 0;
  const run = async (tx: Transaction) => {
    let created = 0;
    const byKey = new Map<SystemFolderKey, DocumentFolder>();
    for (const f of await DocumentFolder.findAll({
      where: { societyId, systemKey: { [Op.ne]: null } },
      transaction: tx,
    }))
      byKey.set(f.systemKey as SystemFolderKey, f);
    for (const s of SYSTEM_FOLDERS) {
      if (byKey.has(s.systemKey)) continue;
      const parent = s.parent ? (byKey.get(s.parent) ?? null) : null;
      const same = await DocumentFolder.findOne({
        where: { societyId, parentId: parent?.id ?? null, name: s.name },
        transaction: tx,
        lock: tx.LOCK.UPDATE,
      });
      if (same) {
        await same.update({ systemKey: s.systemKey, version: same.version + 1 }, { transaction: tx });
        byKey.set(s.systemKey, same);
        continue;
      }
      const row = await DocumentFolder.create(
        {
          societyId,
          parentId: parent?.id ?? null,
          name: s.name,
          description: null,
          systemKey: s.systemKey,
          accessMode: s.accessMode,
          roleKeys: s.roleKeys,
          depth: parent ? parent.depth + 1 : 1,
          sortOrder: SYSTEM_FOLDERS.indexOf(s),
          createdBy: null,
          updatedBy: null,
        },
        { transaction: tx },
      );
      byKey.set(s.systemKey, row);
      created++;
    }
    return created;
  };
  if (t) return run(t);
  try {
    return await docTx(run);
  } catch (err) {
    if (err instanceof UniqueConstraintError) return 0; // a parallel first read seeded them
    throw err;
  }
}

// ------------------------------------------------------------------ files
const notLinkable = (field = 'fileId') =>
  new UnprocessableError(ERR.fileNotLinkable, 'This file cannot be attached here', [
    { field, message: 'Upload the file again' },
  ]);
/** Snapshot of a module 01 file of the society (BR-23-4: name, type, size, hash). */
export async function fileSnapshot(ctx: Ctx, fileId: number, o: { source?: boolean } = {}) {
  const [m] = await documentsPorts().files.meta([fileId]);
  if (!m) throw notLinkable();
  if (o.source) {
    if (m.status === 'PENDING_SCAN')
      throw new ConflictError(ERR.fileNotReady, 'The file is still being checked. Try again shortly.');
    if (m.status === 'INFECTED')
      throw new AppError(422, ERR.fileInfected, 'This file failed the virus check');
    if (m.status !== 'CLEAN') throw notLinkable();
  }
  return {
    fileName: (m.name || `file-${fileId}`).slice(0, 200),
    mimeType: (m.contentType || 'application/octet-stream').slice(0, 100),
    sizeBytes: Number(m.sizeBytes ?? 0),
    sha256: m.sha256 ?? null,
  };
}
type Snap = Awaited<ReturnType<typeof fileSnapshot>>;

// ------------------------------------------------------------------ insert / append
export interface NewDocument {
  folderId: number;
  title: string;
  category: DocumentCategory;
  description?: string | null;
  tags?: string[];
  documentNo?: string | null;
  financialYear?: string | null;
  validFrom?: string | null;
  validUntil?: string | null;
  fileId: number;
  changeNote?: string | null;
  source?: { module: string; type: string; id: number } | null;
}
/**
 * A document and its version 1 in `t`. User uploads link the file (purpose DOCUMENT, uploaded by the caller, BR-23-4); source files are
 * owned and linked by their module and are only snapshotted. Audit `documents.document.created`; text extraction after commit (PDF).
 */
export async function insertDocument(
  ctx: Ctx,
  input: NewDocument,
  t: Transaction,
  o: { link: boolean },
): Promise<Document> {
  const sid = societyIdOf(ctx);
  const snap = await fileSnapshot(ctx, input.fileId, { source: !o.link });
  const userId = ctx.user?.id ?? null;
  const doc = await Document.create(
    {
      societyId: sid,
      folderId: input.folderId,
      title: input.title,
      category: input.category,
      description: input.description ?? null,
      tags: input.tags ?? [],
      documentNo: input.documentNo ?? null,
      financialYear: input.financialYear ?? null,
      validFrom: input.validFrom ?? null,
      validUntil: input.validUntil ?? null,
      versionCount: 0,
      retentionClass: retentionOf(input.category),
      retainUntil: retainUntilOf({
        category: input.category,
        financialYear: input.financialYear,
        validUntil: input.validUntil,
        createdOn: todayOf(ctx),
      }),
      sourceModule: input.source?.module ?? null,
      sourceType: input.source?.type ?? null,
      sourceId: input.source?.id ?? null,
      searchText: buildSearchText({ ...input, fileName: snap.fileName }),
      createdBy: userId,
      updatedBy: userId,
    },
    { transaction: t },
  );
  const v = await createVersion(ctx, doc, 1, input.fileId, snap, input.changeNote ?? null, null, t);
  if (o.link)
    await documentsPorts().files.link(
      ctx,
      [input.fileId],
      FILE_PURPOSE.document,
      'document_version',
      v.id,
      t,
      { field: 'fileId', uploadedBy: userId },
    );
  await doc.update({ currentVersionId: v.id, versionCount: 1 }, { transaction: t });
  await auditDoc(ctx, t, {
    action: AUDIT.documentCreated,
    entityType: ENTITY.document,
    entityId: doc.id,
    entityLabel: doc.title,
    after: { ...snapshot(doc), versionNo: 1, fileId: input.fileId },
  });
  extractAfterCommit(t, sid, doc.id, v.id, snap.mimeType);
  return doc;
}
async function createVersion(
  ctx: Ctx,
  doc: Document,
  versionNo: number,
  fileId: number,
  snap: Snap,
  changeNote: string | null,
  restoredFrom: number | null,
  t: Transaction,
): Promise<DocumentVersion> {
  try {
    return await DocumentVersion.create(
      {
        societyId: doc.societyId,
        documentId: doc.id,
        versionNo,
        fileId,
        fileName: snap.fileName,
        mimeType: snap.mimeType,
        sizeBytes: snap.sizeBytes,
        sha256: snap.sha256,
        changeNote,
        restoredFromVersionNo: restoredFrom,
        createdBy: ctx.user?.id ?? null,
      },
      { transaction: t },
    );
  } catch (err) {
    // uq_dv_doc_version: a concurrent writer took the number (BR-23-6)
    if (err instanceof UniqueConstraintError)
      throw new ConflictError(
        ERR.staleVersion,
        'This record was changed by someone else. Reload and try again.',
      );
    throw err;
  }
}
const extractAfterCommit = (
  t: Transaction,
  societyId: number,
  documentId: number,
  versionId: number,
  mime: string,
) => {
  if (!/pdf/i.test(mime)) return;
  enqueueAfterCommit(
    t,
    DOCUMENTS_QUEUE,
    JOBS.extractText,
    { societyId, documentId, versionId },
    { jobId: JOB_ID.extractText(versionId) },
  );
};

/**
 * Appends a version to a LOCKED document (BR-23-6): a new file (linked unless the source owns it) or a restore (same file, no link).
 * Moves `currentVersionId`, `versionCount`, `version`; validity changes reset the reminders (BR-23-12) and recompute `retainUntil`.
 */
export async function appendVersion(
  ctx: Ctx,
  doc: Document,
  input: {
    fileId: number;
    changeNote?: string | null;
    validFrom?: string | null;
    validUntil?: string | null;
    restoreOf?: DocumentVersion;
    link: boolean;
  },
  t: Transaction,
): Promise<DocumentVersion> {
  if (doc.status === 'PURGED') throw documentPurged();
  if (doc.status !== 'ACTIVE') throw invalidState('Restore the document from the archive first');
  if (doc.versionCount >= LIMITS.versionsMax)
    throw new UnprocessableError(ERR.versionLimitReached, 'This document already has 50 versions');
  const snap: Snap = input.restoreOf
    ? {
        fileName: input.restoreOf.fileName,
        mimeType: input.restoreOf.mimeType,
        sizeBytes: Number(input.restoreOf.sizeBytes),
        sha256: input.restoreOf.sha256 ?? null,
      }
    : await fileSnapshot(ctx, input.fileId, { source: !input.link });
  const max = Number(
    (await DocumentVersion.max('versionNo', { where: { documentId: doc.id }, transaction: t })) ?? 0,
  );
  const v = await createVersion(
    ctx,
    doc,
    max + 1,
    input.fileId,
    snap,
    input.changeNote ?? null,
    input.restoreOf?.versionNo ?? null,
    t,
  );
  if (input.link)
    await documentsPorts().files.link(
      ctx,
      [input.fileId],
      FILE_PURPOSE.document,
      'document_version',
      v.id,
      t,
      { field: 'fileId', uploadedBy: ctx.user?.id ?? null },
    );
  const patch: Partial<Document> & Record<string, unknown> = {
    currentVersionId: v.id,
    versionCount: doc.versionCount + 1,
    version: doc.version + 1,
    updatedBy: ctx.user?.id ?? null,
    extractedText: null,
    searchText: buildSearchText({ ...doc.get({ plain: true }), fileName: snap.fileName }),
  };
  if (input.validFrom !== undefined) patch.validFrom = input.validFrom;
  if (input.validUntil !== undefined && input.validUntil !== doc.validUntil) {
    patch.validUntil = input.validUntil;
    patch.lastReminderOffset = null;
    patch.expiredNotifiedAt = null;
    patch.retainUntil = retainUntilOf({
      category: doc.category,
      financialYear: doc.financialYear,
      validUntil: input.validUntil,
      createdOn: todayIn(doc.createdAt, tzOf(ctx)),
    });
  }
  const from = (patch.validFrom ?? doc.validFrom) as string | null;
  const until = (patch.validUntil ?? doc.validUntil) as string | null;
  if (from && until && until < from)
    throw new ValidationError([
      { field: 'validUntil', message: 'Valid until must be on or after valid from' },
    ]);
  await doc.update(patch as never, { transaction: t });
  extractAfterCommit(t, doc.societyId, doc.id, v.id, snap.mimeType);
  return v;
}

// ------------------------------------------------------------------ 8.11 public API
export interface FromSourceInput {
  sourceModule: string;
  sourceType: string;
  sourceId: number;
  folderKey: string;
  title: string;
  category: string;
  fileId: number;
  financialYear?: string;
  changeNote?: string;
}
/**
 * BR-23-14 `documents.fileFromSource`: the document of `(sourceModule, sourceType, sourceId)` gets a new version, or is created in the system
 * folder `folderKey`. Idempotent: the same file again returns the version that holds it. Runs in the caller's `t` (own transaction when null).
 */
export async function fileFromSource(
  ctx: Ctx,
  input: FromSourceInput,
  t: Transaction | null,
): Promise<{ documentId: number; versionNo: number }> {
  if (!t) return docTx(tx => fileFromSource(ctx, input, tx));
  const sid = societyIdOf(ctx);
  if (!(DOCUMENT_CATEGORIES as readonly string[]).includes(input.category))
    throw new ValidationError([{ field: 'category', message: 'Not a document category' }]);
  if (!/^[a-z_]{2,40}$/.test(input.sourceModule))
    throw new ValidationError([{ field: 'sourceModule', message: 'Use 2-40 characters a-z and _' }]);
  const existing = await Document.findOne({
    where: {
      societyId: sid,
      sourceModule: input.sourceModule,
      sourceType: input.sourceType,
      sourceId: input.sourceId,
    },
    transaction: t,
    lock: t.LOCK.UPDATE,
  });
  if (existing) {
    const same = await DocumentVersion.findOne({
      where: { documentId: existing.id, fileId: input.fileId },
      order: [['versionNo', 'DESC']],
      transaction: t,
    });
    if (same) return { documentId: existing.id, versionNo: same.versionNo };
    const v = await appendVersion(
      ctx,
      existing,
      { fileId: input.fileId, changeNote: input.changeNote ?? null, link: false },
      t,
    );
    await auditDoc(ctx, t, {
      action: AUDIT.documentVersionAdded,
      entityType: ENTITY.document,
      entityId: existing.id,
      entityLabel: existing.title,
      after: { versionNo: v.versionNo, fileId: input.fileId, source: input.sourceModule },
    });
    return { documentId: existing.id, versionNo: v.versionNo };
  }
  await ensureSystemFolders(sid, t);
  const folder = await DocumentFolder.findOne({
    where: { societyId: sid, systemKey: input.folderKey },
    transaction: t,
  });
  if (!folder) throw folderNotFound();
  const category = input.category as DocumentCategory;
  const doc = await insertDocument(
    ctx,
    {
      folderId: folder.id,
      title: input.title.slice(0, LIMITS.titleMax),
      category,
      financialYear: input.financialYear ?? null,
      fileId: input.fileId,
      changeNote: input.changeNote ?? null,
      source: { module: input.sourceModule, type: input.sourceType, id: input.sourceId },
    },
    t,
    { link: false },
  );
  return { documentId: doc.id, versionNo: 1 };
}

/**
 * BR-23-14 `documents.archiveBySource`: archives the source's document (no-op when there is none or it is already archived). A legal hold
 * (on the document or a folder above it) answers `409 LEGAL_HOLD_ACTIVE` unless `force` (the owner module's own cancel).
 */
export async function archiveBySource(
  ctx: Ctx,
  input: { sourceModule: string; sourceType: string; sourceId: number; reason: string; force?: boolean },
  t: Transaction,
): Promise<void> {
  const sid = societyIdOf(ctx);
  const doc = await Document.findOne({
    where: {
      societyId: sid,
      sourceModule: input.sourceModule,
      sourceType: input.sourceType,
      sourceId: input.sourceId,
    },
    transaction: t,
    lock: t.LOCK.UPDATE,
  });
  if (!doc || doc.status !== 'ACTIVE') return;
  const map = await folderMap(sid, t);
  if (!input.force && (doc.legalHold || map.heldBy(doc.folderId))) throw legalHoldActive();
  const reason = (input.reason || 'Archived by its source').slice(0, LIMITS.reasonMax);
  await doc.update(
    {
      status: 'ARCHIVED',
      archivedAt: now(),
      archiveReason: reason,
      version: doc.version + 1,
      updatedBy: ctx.user?.id ?? null,
    },
    { transaction: t },
  );
  await auditDoc(ctx, t, {
    action: AUDIT.documentArchived,
    entityType: ENTITY.document,
    entityId: doc.id,
    entityLabel: doc.title,
    before: { status: 'ACTIVE' },
    after: { status: 'ARCHIVED', source: input.sourceModule, force: !!input.force },
    reason,
  });
}

/**
 * Integration (module 22 `documents.downloadUrl` port): a short-lived link to the current version of a document filed from a source
 * (minutes PDF download). Null when the document is unknown, purged or has no current version; module 22 answers its own 404.
 */
export async function currentVersionDownloadUrl(
  documentId: number,
  ttlMinutes: number,
): Promise<{ url: string; expiresAt: Date } | null> {
  const doc = await Document.findByPk(documentId, { attributes: ['id', 'status', 'currentVersionId'] });
  if (!doc || doc.status === 'PURGED' || !doc.currentVersionId) return null;
  const ver = await DocumentVersion.findByPk(doc.currentVersionId, {
    attributes: ['id', 'fileId', 'purgedAt'],
  });
  if (!ver || ver.purgedAt) return null;
  return documentsPorts().files.downloadUrl(Number(ver.fileId), { ttlMinutes, disposition: 'attachment' });
}
