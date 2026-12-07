import {
  Op,
  QueryTypes,
  UniqueConstraintError,
  literal,
  type Transaction,
  type WhereOptions,
} from 'sequelize';
import type { z } from 'zod';
import {
  AuditLog,
  Document,
  DocumentFolder,
  DocumentJob,
  DocumentVersion,
  Role,
  sequelize,
} from '../../models';
import { now } from '../../lib/clock';
import { enqueueAfterCommit } from '../../lib/queue';
import type { Ctx } from '../../types/context';
import { ConflictError, UnprocessableError, ValidationError } from '../../utils/errors';
import { entitlements } from '../subscriptions/subscriptions.public';
import { todayIn } from '../vendors/vendors.time';
import {
  AUDIT,
  DOCUMENTS_QUEUE,
  ENT,
  ENTITY,
  ERR,
  FY_REQUIRED_CATEGORIES,
  JOB_ID,
  JOBS,
  LIMITS,
  type DocumentCategory,
  type PackKind,
} from './documents.constants';
import { addDays, daysBetween, retainUntilOf, retentionOf } from './documents.calc';
import { documentsPorts } from './documents.ports';
import {
  auditDoc,
  checkVersion,
  diff,
  docTx,
  documentNotFound,
  documentPurged,
  documentsSettings,
  folderNotFound,
  invalidState,
  legalHoldActive,
  notFound,
  societyIdOf,
  snapshot,
  sourceManaged,
  todayOf,
  tzOf,
  fileGone,
} from './documents.shared';
import {
  activeCounts,
  assertDocumentVisible,
  buildSearchText,
  checkValidity,
  documentDetail as detailView,
  folderMap,
  folderNode,
  iso,
  listItems,
  pageOf,
  people,
  residentViewer,
  staffViewer,
  versionViews,
  visibleFolder,
  type LibraryViewer,
} from './documents.library.core';
import { appendVersion, ensureSystemFolders, insertDocument } from './documents.library.source';
import type * as s from './documents.library.validation';
import type {
  AccessLogRow,
  DocumentDetail,
  DocumentListItem,
  DocumentVersionView,
  DownloadUrl,
  ExpiringDocument,
  FolderNode,
  PackView,
  Page,
  ResidentDocumentItem,
  StorageView,
} from './documents.types';

/**
 * Part 23.1 library service (BR-23-1..16). Response shapes: README 3.1. Visibility: BR-23-2 (a folder or document the caller may not see
 * answers its `404`); writes in `docTx`, audit in the same transaction, notifications and jobs after commit.
 */
type I<T extends z.ZodTypeAny> = z.infer<T>;

const expiryOn = (sid: number) => entitlements.isFeatureOn(sid, ENT.expiryTracking as never);
const nameExists = () =>
  new ConflictError(ERR.folderNameExists, 'A folder with this name already exists here');
const systemProtected = () =>
  new ConflictError(ERR.folderSystemProtected, 'System folders cannot be renamed, moved or deleted');
const depthExceeded = () =>
  new UnprocessableError(ERR.folderDepthExceeded, 'Folders can be at most 4 levels deep', [
    { field: 'parentId', message: 'Choose a folder higher up' },
  ]);
const lockFolder = (sid: number, id: number, t: Transaction) =>
  DocumentFolder.findOne({ where: { id, societyId: sid }, transaction: t, lock: t.LOCK.UPDATE });

// ------------------------------------------------------------------ folders (8.3, BR-23-1..3, BR-23-11)
/** `GET /document-folders`: the visible tree; a visible folder under a hidden parent is shown as a root. */
export async function listFolders(ctx: Ctx): Promise<FolderNode[]> {
  const sid = societyIdOf(ctx);
  await ensureSystemFolders(sid);
  const map = await folderMap(sid);
  const v = staffViewer(ctx);
  const ids = map.visibleIds(v);
  const counts = await activeCounts(sid);
  const nodes = new Map<number, FolderNode>();
  for (const id of ids) nodes.set(id, folderNode(map.byId.get(id)!, map, v, counts));
  const roots: FolderNode[] = [];
  for (const f of map.byId.values()) {
    const n = nodes.get(f.id);
    if (!n) continue;
    const parent = f.parentId ? nodes.get(f.parentId) : undefined;
    (parent ? parent.children : roots).push(n);
  }
  return roots;
}

/** BR-23-2: every key a society-scope role of this society (`422 FOLDER_ROLES_INVALID`). */
async function assertRoleKeys(sid: number, keys: string[] | null | undefined): Promise<void> {
  if (!keys?.length) return;
  const found = await Role.findAll({
    where: { key: { [Op.in]: keys }, scope: 'society', [Op.or]: [{ societyId: sid }, { societyId: null }] },
    attributes: ['key'],
  });
  const ok = new Set(found.map(r => r.key));
  const bad = keys.filter(k => !ok.has(k));
  if (bad.length)
    throw new UnprocessableError(ERR.folderRolesInvalid, 'Some role keys are not roles of this society', [
      { field: 'roleKeys', message: `Unknown role: ${bad.join(', ')}` },
    ]);
}
/** BR-23-1: unique among live siblings, case-insensitive (collation). */
async function assertNameFree(
  sid: number,
  parentId: number | null,
  name: string,
  exceptId: number | null,
  t: Transaction,
): Promise<void> {
  const clash = await DocumentFolder.findOne({
    where: { societyId: sid, parentId, name, ...(exceptId ? { id: { [Op.ne]: exceptId } } : {}) },
    transaction: t,
  });
  if (clash) throw nameExists();
}
async function folderOut(ctx: Ctx, id: number): Promise<FolderNode> {
  const sid = societyIdOf(ctx);
  const map = await folderMap(sid);
  return folderNode(map.byId.get(id)!, map, staffViewer(ctx), await activeCounts(sid, [id]));
}

/** `POST /document-folders` */
export async function createFolder(ctx: Ctx, body: I<typeof s.folderCreate>): Promise<FolderNode> {
  const sid = societyIdOf(ctx);
  await ensureSystemFolders(sid);
  const v = staffViewer(ctx);
  const id = await docTx(async t => {
    const map = await folderMap(sid, t);
    const parent = body.parentId ? visibleFolder(map, body.parentId, v) : null;
    if (parent) await lockFolder(sid, parent.id, t);
    const depth = parent ? parent.depth + 1 : 1;
    if (depth > LIMITS.folderDepthMax) throw depthExceeded();
    // BR-23-3: a new folder starts with a copy of its parent's access (not inherited later)
    const accessMode = body.accessMode ?? parent?.accessMode ?? 'COMMITTEE_ONLY';
    const roleKeys =
      accessMode === 'ROLES'
        ? (body.roleKeys ?? (body.accessMode ? null : (parent?.roleKeys ?? null)))
        : null;
    if (accessMode === 'ROLES' && !roleKeys?.length)
      throw new ValidationError([{ field: 'roleKeys', message: 'Role keys are required for ROLES' }]);
    await assertRoleKeys(sid, roleKeys);
    await assertNameFree(sid, parent?.id ?? null, body.name, null, t);
    const userId = ctx.user?.id ?? null;
    let f: DocumentFolder;
    try {
      f = await DocumentFolder.create(
        {
          societyId: sid,
          parentId: parent?.id ?? null,
          name: body.name,
          description: body.description ?? null,
          accessMode,
          roleKeys,
          depth,
          sortOrder: 0,
          createdBy: userId,
          updatedBy: userId,
        },
        { transaction: t },
      );
    } catch (err) {
      if (err instanceof UniqueConstraintError) throw nameExists();
      throw err;
    }
    await auditDoc(ctx, t, {
      action: AUDIT.folderCreated,
      entityType: ENTITY.folder,
      entityId: f.id,
      entityLabel: f.name,
      after: snapshot(f),
    });
    return f.id;
  });
  return folderOut(ctx, id);
}

/** `PATCH /document-folders/:id`: system folders change only `accessMode` and `roleKeys`; moves keep depth ≤ 4 and no cycle. */
export async function patchFolder(ctx: Ctx, id: number, body: I<typeof s.folderPatch>): Promise<FolderNode> {
  const sid = societyIdOf(ctx);
  const v = staffViewer(ctx);
  await docTx(async t => {
    const map = await folderMap(sid, t);
    visibleFolder(map, id, v);
    const f = await lockFolder(sid, id, t);
    if (!f) throw folderNotFound();
    checkVersion(f, body.version);
    const before = snapshot(f);
    const changes: Record<string, unknown> = {};
    const differs = (k: 'name' | 'description' | 'sortOrder' | 'parentId') =>
      body[k] !== undefined && (body[k] ?? null) !== (f[k] ?? null);
    if (f.systemKey && (['name', 'description', 'sortOrder', 'parentId'] as const).some(differs))
      throw systemProtected();
    if (differs('name')) changes.name = body.name;
    if (differs('description')) changes.description = body.description ?? null;
    if (differs('sortOrder')) changes.sortOrder = body.sortOrder;
    // access (BR-23-2, BR-23-3): children keep their own mode
    if (body.accessMode !== undefined || body.roleKeys !== undefined) {
      const mode = body.accessMode ?? f.accessMode;
      if (mode === 'ROLES') {
        const keys = body.roleKeys ?? f.roleKeys;
        if (!keys?.length)
          throw new ValidationError([{ field: 'roleKeys', message: 'Role keys are required for ROLES' }]);
        await assertRoleKeys(sid, keys);
        changes.accessMode = mode;
        changes.roleKeys = keys;
      } else {
        if (body.roleKeys?.length)
          throw new UnprocessableError(ERR.folderRolesInvalid, 'Role keys apply only to ROLES folders', [
            { field: 'roleKeys', message: 'Remove the role keys or choose ROLES' },
          ]);
        changes.accessMode = mode;
        changes.roleKeys = null;
      }
    }
    // move (BR-23-1, BR-23-11)
    if (differs('parentId')) {
      const newParent = body.parentId ? visibleFolder(map, body.parentId, v) : null;
      const subtree = map.subtree(f.id);
      if (newParent && subtree.some(x => x.id === newParent.id))
        throw new UnprocessableError(
          ERR.folderCycle,
          'A folder cannot move under itself or its own subfolder',
          [{ field: 'parentId', message: 'Choose another folder' }],
        );
      const newDepth = newParent ? newParent.depth + 1 : 1;
      const deepest = Math.max(...subtree.map(x => x.depth));
      if (deepest - f.depth + newDepth > LIMITS.folderDepthMax) throw depthExceeded();
      const newChain = new Set(
        newParent ? [newParent.id, ...map.ancestors(newParent.id).map(a => a.id)] : [],
      );
      if (map.ancestors(f.id).some(a => a.legalHold && !newChain.has(a.id))) throw legalHoldActive();
      changes.parentId = newParent?.id ?? null;
      changes.depth = newDepth;
      const shift = newDepth - f.depth;
      const rest = subtree.filter(x => x.id !== f.id).sort((a, b) => a.id - b.id);
      for (const x of rest) await lockFolder(sid, x.id, t);
      if (shift)
        for (const x of rest)
          await DocumentFolder.update({ depth: x.depth + shift }, { where: { id: x.id }, transaction: t });
    }
    if (changes.name !== undefined || changes.parentId !== undefined)
      await assertNameFree(
        sid,
        changes.parentId !== undefined ? (changes.parentId as number | null) : (f.parentId ?? null),
        (changes.name as string | undefined) ?? f.name,
        f.id,
        t,
      );
    try {
      await f.update({ ...changes, version: f.version + 1, updatedBy: ctx.user?.id ?? null } as never, {
        transaction: t,
      });
    } catch (err) {
      if (err instanceof UniqueConstraintError) throw nameExists();
      throw err;
    }
    const d = diff(before, snapshot(f));
    await auditDoc(ctx, t, {
      action: AUDIT.folderUpdated,
      entityType: ENTITY.folder,
      entityId: f.id,
      entityLabel: f.name,
      before: d.before,
      after: d.after,
    });
  });
  return folderOut(ctx, id);
}

/** `DELETE /document-folders/:id` (BR-23-1): not a system folder, not held, no child folder, no document in any status. */
export async function deleteFolder(ctx: Ctx, id: number, body: I<typeof s.folderDelete>): Promise<void> {
  const sid = societyIdOf(ctx);
  const v = staffViewer(ctx);
  await docTx(async t => {
    const map = await folderMap(sid, t);
    visibleFolder(map, id, v);
    const f = await lockFolder(sid, id, t);
    if (!f) throw folderNotFound();
    if (body.version !== undefined) checkVersion(f, body.version);
    if (f.systemKey) throw systemProtected();
    if (map.heldBy(f.id)) throw legalHoldActive();
    const children = await DocumentFolder.count({
      where: { societyId: sid, parentId: f.id },
      transaction: t,
    });
    const docs = await Document.count({ where: { societyId: sid, folderId: f.id }, transaction: t });
    if (children || docs)
      throw new ConflictError(ERR.folderNotEmpty, 'Move or delete what is inside this folder first');
    await f.update({ updatedBy: ctx.user?.id ?? null }, { transaction: t });
    await f.destroy({ transaction: t });
    await auditDoc(ctx, t, {
      action: AUDIT.folderDeleted,
      entityType: ENTITY.folder,
      entityId: f.id,
      entityLabel: f.name,
      before: snapshot(f),
    });
  });
}

async function folderHold(ctx: Ctx, id: number, reason: string, on: boolean): Promise<FolderNode> {
  const sid = societyIdOf(ctx);
  const v = staffViewer(ctx);
  await docTx(async t => {
    const map = await folderMap(sid, t);
    visibleFolder(map, id, v);
    const f = await lockFolder(sid, id, t);
    if (!f) throw folderNotFound();
    if (!!f.legalHold === on)
      throw invalidState(on ? 'This folder is already on legal hold' : 'This folder is not on legal hold');
    await f.update(
      {
        legalHold: on,
        legalHoldReason: on ? reason : null,
        legalHoldAt: on ? now() : null,
        legalHoldBy: on ? (ctx.user?.id ?? null) : null,
        version: f.version + 1,
        updatedBy: ctx.user?.id ?? null,
      },
      { transaction: t },
    );
    await auditDoc(ctx, t, {
      action: on ? AUDIT.folderHoldSet : AUDIT.folderHoldReleased,
      entityType: ENTITY.folder,
      entityId: f.id,
      entityLabel: f.name,
      before: { legalHold: !on },
      after: { legalHold: on },
      reason,
    });
  });
  return folderOut(ctx, id);
}
/** `POST /document-folders/:id/legal-hold` */
export const setFolderHold = (ctx: Ctx, id: number, reason: string) => folderHold(ctx, id, reason, true);
/** `DELETE /document-folders/:id/legal-hold` */
export const releaseFolderHold = (ctx: Ctx, id: number, reason: string) => folderHold(ctx, id, reason, false);

// ------------------------------------------------------------------ document lists (8.4, BR-23-7, BR-23-15)
/** Boolean-mode terms for the ngram FULLTEXT index: every word of 2+ characters required, operators stripped. */
export function booleanTerms(q: string): string | null {
  const words = q
    .replace(/[+\-<>()~*"@]/g, ' ')
    .split(/\s+/)
    .map(w => w.trim())
    .filter(w => w.length >= 2);
  return words.length ? words.map(w => `+"${w}"`).join(' ') : null;
}
const esc = (q: string) => sequelize.escape(q);
const likeOf = (q: string) => esc(`%${q.replace(/[\\%_]/g, c => `\\${c}`)}%`);
async function searchWhere(sid: number, q: string | undefined): Promise<WhereOptions[]> {
  if (!q) return [];
  const terms = booleanTerms(q);
  if (!terms) return [literal(`\`Document\`.\`searchText\` LIKE ${likeOf(q)}`) as never];
  const text = await entitlements.isFeatureOn(sid, ENT.textSearch as never);
  const m = `MATCH(\`Document\`.\`searchText\`) AGAINST (${esc(terms)} IN BOOLEAN MODE)`;
  const x = `MATCH(\`Document\`.\`extractedText\`) AGAINST (${esc(terms)} IN BOOLEAN MODE)`;
  return [literal(text ? `(${m} OR ${x})` : m) as never];
}

/** `GET /documents` */
export async function listDocuments(ctx: Ctx, q: I<typeof s.documentList>): Promise<Page<DocumentListItem>> {
  const sid = societyIdOf(ctx);
  await ensureSystemFolders(sid);
  const v = staffViewer(ctx);
  const map = await folderMap(sid);
  let ids = [...map.visibleIds(v)];
  if (q.folderId) ids = ids.filter(id => id === q.folderId);
  const status = q.status ?? 'ACTIVE';
  if (!ids.length || (status === 'PURGED' && !v.canEdit)) return pageOf([], 0, q.page, q.limit);
  const and: WhereOptions[] = [{ societyId: sid, folderId: { [Op.in]: ids }, status }];
  if (q.category) and.push({ category: q.category });
  if (q.financialYear) and.push({ financialYear: q.financialYear });
  if (q.tag) and.push(literal(`JSON_CONTAINS(\`Document\`.\`tags\`, JSON_QUOTE(${esc(q.tag)}))`) as never);
  if (q.expiringInDays !== undefined)
    and.push({ validUntil: { [Op.ne]: null, [Op.lte]: addDays(todayOf(ctx), q.expiringInDays) } });
  and.push(...(await searchWhere(sid, q.q)));
  const dir = (q.sortOrder ?? 'desc').toUpperCase();
  const { rows, count } = await Document.findAndCountAll({
    where: { [Op.and]: and },
    order: [
      [q.sortBy ?? 'createdAt', dir],
      ['id', dir],
    ],
    limit: q.limit,
    offset: (q.page - 1) * q.limit,
  });
  return pageOf(await listItems(rows, map), count, q.page, q.limit);
}

/** `GET /documents/expiring` (BR-23-12): ACTIVE documents valid until within `days` or already past, soonest first. */
export async function listExpiring(ctx: Ctx, q: I<typeof s.expiringQuery>): Promise<Page<ExpiringDocument>> {
  const sid = societyIdOf(ctx);
  const map = await folderMap(sid);
  const ids = [...map.visibleIds(staffViewer(ctx))];
  if (!ids.length) return pageOf([], 0, q.page, q.limit);
  const today = todayOf(ctx);
  const { rows, count } = await Document.findAndCountAll({
    where: {
      societyId: sid,
      folderId: { [Op.in]: ids },
      status: 'ACTIVE',
      validUntil: { [Op.ne]: null, [Op.lte]: addDays(today, q.days) },
    },
    order: [
      ['validUntil', 'ASC'],
      ['id', 'ASC'],
    ],
    limit: q.limit,
    offset: (q.page - 1) * q.limit,
  });
  const items = await listItems(rows, map);
  return pageOf(
    items.map(i => ({ ...i, daysLeft: daysBetween(today, i.validUntil!) })),
    count,
    q.page,
    q.limit,
  );
}

/** Module 04 `limit.storage_gb` in bytes; null = unlimited. */
export async function storageLimitBytes(sid: number, fromPort: number | null): Promise<number | null> {
  if (fromPort !== null) return fromPort;
  const gb = await entitlements.getLimit(sid, 'limit.storage_gb' as never);
  return gb && gb > 0 ? gb * 1024 ** 3 : null;
}
/** `GET /documents/storage` (BR-23-13) */
export async function storage(ctx: Ctx): Promise<StorageView> {
  const sid = societyIdOf(ctx);
  const usage = await documentsPorts().files.usage(sid);
  const limitBytes = await storageLimitBytes(sid, usage.limitBytes);
  const settings = await documentsSettings(sid);
  const byCategory = await sequelize.query<{ category: DocumentCategory; bytes: string | number }>(
    `SELECT x.category, SUM(x.sizeBytes) AS bytes FROM (
       SELECT DISTINCT d.category, v.fileId, v.sizeBytes FROM document_versions v
       JOIN documents d ON d.id = v.documentId
       WHERE v.societyId = :sid AND v.purgedAt IS NULL) x
     GROUP BY x.category ORDER BY bytes DESC, x.category ASC`,
    { replacements: { sid }, type: QueryTypes.SELECT },
  );
  return {
    usedBytes: usage.usedBytes,
    limitBytes,
    percent: limitBytes ? Math.round((usage.usedBytes * 100) / limitBytes) : null,
    warnPercent: settings.quotaWarnPercent,
    byPurpose: usage.byPurpose,
    byCategory: byCategory.map(r => ({ category: r.category, bytes: Number(r.bytes) })),
  };
}

// ------------------------------------------------------------------ packs (BR-23-16)
const PACK_JOB_KIND = { HANDOVER: 'HANDOVER_PACK', AUDIT: 'AUDIT_PACK' } as const;
export async function packView(job: DocumentJob): Promise<PackView> {
  let url: string | null = null;
  let expiresAt: string | null = iso(job.expiresAt);
  if (job.status === 'READY' && job.fileId && (!job.expiresAt || job.expiresAt > now())) {
    const link = await documentsPorts().files.downloadUrl(Number(job.fileId), {
      ttlMinutes: LIMITS.downloadUrlMinutes,
      disposition: 'attachment',
    });
    if (link) {
      url = link.url;
      expiresAt = link.expiresAt.toISOString();
    }
  }
  const params = (job.params ?? {}) as { kind?: PackKind; financialYears?: string[] | null };
  return {
    id: job.id,
    kind: params.kind ?? (job.kind === 'AUDIT_PACK' ? 'AUDIT' : 'HANDOVER'),
    status: job.status,
    financialYears: params.financialYears ?? null,
    documentCount: job.documentCount ?? null,
    fileId: job.fileId ? Number(job.fileId) : null,
    url,
    expiresAt,
    errorCode: job.errorCode ?? null,
    createdAt: iso(job.createdAt)!,
    completedAt: iso(job.completedAt),
  };
}
/** `POST /documents/packs`: one QUEUED / RUNNING pack per society (`uq_dj_running_pack`, `409 PACK_ALREADY_RUNNING`). */
export async function startPack(ctx: Ctx, body: I<typeof s.packCreate>): Promise<PackView> {
  const sid = societyIdOf(ctx);
  const job = await docTx(async t => {
    let row: DocumentJob;
    try {
      row = await DocumentJob.create(
        {
          societyId: sid,
          kind: PACK_JOB_KIND[body.kind],
          params: { kind: body.kind, financialYears: body.financialYears ?? null },
          requestedBy: ctx.user?.id ?? null,
        },
        { transaction: t },
      );
    } catch (err) {
      if (err instanceof UniqueConstraintError)
        throw new ConflictError(ERR.packAlreadyRunning, 'A document pack is already being built');
      throw err;
    }
    await auditDoc(ctx, t, {
      action: AUDIT.packRequested,
      entityType: ENTITY.pack,
      entityId: row.id,
      after: { kind: body.kind, financialYears: body.financialYears ?? null },
    });
    enqueueAfterCommit(
      t,
      DOCUMENTS_QUEUE,
      JOBS.buildPack,
      { societyId: sid, packId: row.id, requestId: ctx.requestId },
      { jobId: JOB_ID.pack(row.id) },
    );
    return row;
  });
  return packView(job);
}
/** `GET /documents/packs/:id`: the requester's own pack (it holds the documents its requester may see). */
export async function packStatus(ctx: Ctx, id: number): Promise<PackView> {
  const sid = societyIdOf(ctx);
  const job = await DocumentJob.findOne({
    where: { id, societyId: sid, kind: { [Op.in]: ['HANDOVER_PACK', 'AUDIT_PACK'] } },
  });
  if (!job || (job.requestedBy && Number(job.requestedBy) !== ctx.user?.id)) throw notFound('Pack')();
  return packView(job);
}

// ------------------------------------------------------------------ one document (8.4)
async function lockedDocument(ctx: Ctx, id: number, t: Transaction, v: LibraryViewer) {
  const sid = societyIdOf(ctx);
  const doc = await Document.findOne({ where: { id, societyId: sid }, transaction: t, lock: t.LOCK.UPDATE });
  if (!doc) throw documentNotFound();
  const map = await folderMap(sid, t);
  assertDocumentVisible(map, doc, v);
  return { doc, map };
}
async function visibleDocument(ctx: Ctx, id: number, v: LibraryViewer) {
  const sid = societyIdOf(ctx);
  const doc = await Document.findOne({ where: { id, societyId: sid } });
  if (!doc) throw documentNotFound();
  const map = await folderMap(sid);
  assertDocumentVisible(map, doc, v);
  return { doc, map };
}
async function detailOf(ctx: Ctx, id: number): Promise<DocumentDetail> {
  const { doc, map } = await visibleDocument(ctx, id, staffViewer(ctx));
  return detailView(doc, map);
}

/** `POST /documents` (BR-23-4, BR-23-5, BR-23-10) */
export async function createDocument(ctx: Ctx, body: I<typeof s.documentCreate>): Promise<DocumentDetail> {
  const sid = societyIdOf(ctx);
  await ensureSystemFolders(sid);
  const v = staffViewer(ctx);
  checkValidity(ctx, body, { expiryOn: await expiryOn(sid), requireForCategory: true });
  const id = await docTx(async t => {
    const map = await folderMap(sid, t);
    visibleFolder(map, body.folderId, v);
    return (await insertDocument(ctx, { ...body, tags: body.tags ?? [] }, t, { link: true })).id;
  });
  return detailOf(ctx, id);
}

/** `GET /documents/:id` */
export const documentDetail = (ctx: Ctx, id: number): Promise<DocumentDetail> => detailOf(ctx, id);

const SOURCE_LOCKED = [
  'category',
  'documentNo',
  'financialYear',
  'validFrom',
  'validUntil',
  'folderId',
] as const;
/** `PATCH /documents/:id`: source-managed documents change only title, tags and description (BR-23-14); retention recomputed (BR-23-10). */
export async function patchDocument(
  ctx: Ctx,
  id: number,
  body: I<typeof s.documentPatch>,
): Promise<DocumentDetail> {
  const sid = societyIdOf(ctx);
  const v = staffViewer(ctx);
  const on = await expiryOn(sid);
  await docTx(async t => {
    const { doc, map } = await lockedDocument(ctx, id, t, v);
    checkVersion(doc, body.version);
    if (doc.status === 'PURGED') throw documentPurged();
    const before = snapshot(doc);
    const cur = doc as unknown as Record<string, unknown>;
    const changed = (k: Exclude<keyof typeof body, 'version'>) =>
      body[k] !== undefined && JSON.stringify(body[k] ?? null) !== JSON.stringify(cur[k] ?? null);
    if (doc.sourceModule && SOURCE_LOCKED.some(changed)) throw sourceManaged();
    const pick = <K extends 'description' | 'documentNo' | 'financialYear' | 'validFrom' | 'validUntil'>(
      k: K,
    ) => (body[k] !== undefined ? (body[k] ?? null) : ((doc[k] as string | null | undefined) ?? null));
    const next = {
      title: body.title ?? doc.title,
      category: (body.category ?? doc.category) as DocumentCategory,
      description: pick('description'),
      tags: body.tags ?? doc.tags ?? [],
      documentNo: pick('documentNo'),
      financialYear: pick('financialYear'),
      validFrom: pick('validFrom'),
      validUntil: pick('validUntil'),
      folderId: body.folderId ?? doc.folderId,
    };
    if (FY_REQUIRED_CATEGORIES.includes(next.category) && !next.financialYear)
      throw new ValidationError([
        { field: 'financialYear', message: 'Financial year is required for this category' },
      ]);
    checkValidity(ctx, next, {
      expiryOn: on,
      requireForCategory: changed('category') || changed('validFrom') || changed('validUntil'),
    });
    if (next.folderId !== doc.folderId) {
      visibleFolder(map, next.folderId, v);
      // BR-23-11: a document cannot leave a held folder
      const held = map.heldBy(doc.folderId);
      if (held && !new Set([next.folderId, ...map.ancestors(next.folderId).map(a => a.id)]).has(held.id))
        throw legalHoldActive();
    }
    const curVersion = doc.currentVersionId
      ? await DocumentVersion.findOne({ where: { id: doc.currentVersionId }, transaction: t })
      : null;
    const patch: Record<string, unknown> = {
      ...next,
      retentionClass: retentionOf(next.category),
      retainUntil:
        changed('category') || changed('financialYear') || changed('validUntil')
          ? retainUntilOf({ ...next, createdOn: todayIn(doc.createdAt, tzOf(ctx)) })
          : doc.retainUntil,
      searchText: buildSearchText({ ...next, fileName: curVersion?.fileName }),
      version: doc.version + 1,
      updatedBy: ctx.user?.id ?? null,
    };
    if (changed('validUntil')) {
      patch.lastReminderOffset = null;
      patch.expiredNotifiedAt = null;
    }
    const descChanged = changed('description');
    await doc.update(patch as never, { transaction: t });
    const d = diff(before, snapshot(doc));
    await auditDoc(ctx, t, {
      action: AUDIT.documentUpdated,
      entityType: ENTITY.document,
      entityId: doc.id,
      entityLabel: doc.title,
      before: d.before,
      after: descChanged ? { ...d.after, descriptionLength: (next.description ?? '').length } : d.after,
    });
  });
  return detailOf(ctx, id);
}

/** `POST /documents/:id/versions` (BR-23-6): the second of two concurrent calls gets `409 STALE_VERSION`. */
export async function addVersion(
  ctx: Ctx,
  id: number,
  body: I<typeof s.versionAdd>,
): Promise<DocumentDetail> {
  const v = staffViewer(ctx);
  checkValidity(ctx, body, { expiryOn: false, requireForCategory: false });
  await docTx(async t => {
    const { doc } = await lockedDocument(ctx, id, t, v);
    checkVersion(doc, body.version);
    const nv = await appendVersion(
      ctx,
      doc,
      {
        fileId: body.fileId,
        changeNote: body.changeNote ?? null,
        validFrom: body.validFrom,
        validUntil: body.validUntil,
        link: true,
      },
      t,
    );
    await auditDoc(ctx, t, {
      action: AUDIT.documentVersionAdded,
      entityType: ENTITY.document,
      entityId: doc.id,
      entityLabel: doc.title,
      after: {
        versionNo: nv.versionNo,
        fileId: body.fileId,
        changeNoteLength: (body.changeNote ?? '').length,
      },
    });
  });
  return detailOf(ctx, id);
}

/** `GET /documents/:id/versions` */
export async function listVersions(ctx: Ctx, id: number): Promise<DocumentVersionView[]> {
  const { doc } = await visibleDocument(ctx, id, staffViewer(ctx));
  const versions = await DocumentVersion.findAll({ where: { documentId: doc.id } });
  return versionViews(versions, doc.currentVersionId ?? null, await people(versions.map(x => x.createdBy)));
}

/** `POST /documents/:id/versions/:versionNo/restore` (BR-23-6): a new version on the same file, no new link. */
export async function restoreVersion(
  ctx: Ctx,
  id: number,
  versionNo: number,
  body: I<typeof s.versionRestore>,
): Promise<DocumentDetail> {
  const v = staffViewer(ctx);
  await docTx(async t => {
    const { doc } = await lockedDocument(ctx, id, t, v);
    checkVersion(doc, body.version);
    if (doc.status === 'PURGED') throw documentPurged();
    const old = await DocumentVersion.findOne({ where: { documentId: doc.id, versionNo }, transaction: t });
    if (!old) throw notFound('Version')();
    if (old.purgedAt) throw documentPurged();
    if (old.id === doc.currentVersionId) throw invalidState('This version is already the current one');
    const nv = await appendVersion(
      ctx,
      doc,
      { fileId: Number(old.fileId), changeNote: body.changeNote ?? null, restoreOf: old, link: false },
      t,
    );
    await auditDoc(ctx, t, {
      action: AUDIT.documentVersionRestored,
      entityType: ENTITY.document,
      entityId: doc.id,
      entityLabel: doc.title,
      after: { versionNo: nv.versionNo, restoredFromVersionNo: versionNo, fileId: Number(old.fileId) },
    });
  });
  return detailOf(ctx, id);
}

/** BR-23-8: a 5-minute link, audited `documents.document.downloaded` (version, folder, viewer class). */
async function issueDownload(
  ctx: Ctx,
  doc: Document,
  versionNo: number | undefined,
  v: LibraryViewer,
  disposition?: 'inline' | 'attachment',
): Promise<DownloadUrl> {
  if (doc.status === 'PURGED') throw documentPurged();
  const ver = versionNo
    ? await DocumentVersion.findOne({ where: { documentId: doc.id, versionNo } })
    : doc.currentVersionId
      ? await DocumentVersion.findOne({ where: { id: doc.currentVersionId } })
      : null;
  if (!ver) throw notFound('Version')();
  if (ver.purgedAt) throw documentPurged();
  const link = await documentsPorts().files.downloadUrl(Number(ver.fileId), {
    ttlMinutes: LIMITS.downloadUrlMinutes,
    disposition,
  });
  if (!link) throw fileGone();
  await docTx(t =>
    auditDoc(ctx, t, {
      action: AUDIT.documentDownloaded,
      entityType: ENTITY.document,
      entityId: doc.id,
      entityLabel: doc.title,
      after: { versionNo: ver.versionNo, folderId: doc.folderId, viewerClass: v.viewerClass },
    }),
  );
  return {
    url: link.url,
    expiresAt: link.expiresAt.toISOString(),
    fileName: ver.fileName,
    versionNo: ver.versionNo,
  };
}

/** `GET /documents/:id/download-url`: ARCHIVED only for `documents.documents.edit`; PURGED `410`. */
export async function documentDownloadUrl(
  ctx: Ctx,
  id: number,
  q: I<typeof s.downloadQuery>,
): Promise<DownloadUrl> {
  const v = staffViewer(ctx);
  const { doc } = await visibleDocument(ctx, id, v);
  if (doc.status === 'ARCHIVED' && !v.canEdit) throw documentNotFound();
  return issueDownload(ctx, doc, q.versionNo, v, q.disposition);
}

/** `POST /documents/:id/archive` (BR-23-9) */
export async function archiveDocument(
  ctx: Ctx,
  id: number,
  body: I<typeof s.archiveBody>,
): Promise<DocumentDetail> {
  const v = staffViewer(ctx);
  await docTx(async t => {
    const { doc, map } = await lockedDocument(ctx, id, t, v);
    checkVersion(doc, body.version);
    if (doc.status === 'PURGED') throw documentPurged();
    if (doc.status !== 'ACTIVE') throw invalidState('This document is already archived');
    if (doc.legalHold || map.heldBy(doc.folderId)) throw legalHoldActive();
    if (doc.sourceModule) throw sourceManaged();
    await doc.update(
      {
        status: 'ARCHIVED',
        archivedAt: now(),
        archiveReason: body.reason,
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
      after: { status: 'ARCHIVED' },
      reason: body.reason,
    });
  });
  return detailOf(ctx, id);
}

/** `POST /documents/:id/unarchive`: back to ACTIVE while its folder is live (a folder with documents cannot be deleted). */
export async function unarchiveDocument(ctx: Ctx, id: number, version: number): Promise<DocumentDetail> {
  const v = staffViewer(ctx);
  await docTx(async t => {
    const { doc, map } = await lockedDocument(ctx, id, t, v);
    checkVersion(doc, version);
    if (doc.status === 'PURGED') throw documentPurged();
    if (doc.status !== 'ARCHIVED') throw invalidState('This document is not archived');
    if (!map.byId.has(doc.folderId)) throw folderNotFound();
    await doc.update(
      {
        status: 'ACTIVE',
        archivedAt: null,
        archiveReason: null,
        version: doc.version + 1,
        updatedBy: ctx.user?.id ?? null,
      },
      { transaction: t },
    );
    await auditDoc(ctx, t, {
      action: AUDIT.documentUnarchived,
      entityType: ENTITY.document,
      entityId: doc.id,
      entityLabel: doc.title,
      before: { status: 'ARCHIVED' },
      after: { status: 'ACTIVE' },
    });
  });
  return detailOf(ctx, id);
}

async function documentHold(ctx: Ctx, id: number, reason: string, on: boolean): Promise<DocumentDetail> {
  const v = staffViewer(ctx);
  await docTx(async t => {
    const { doc } = await lockedDocument(ctx, id, t, v);
    if (doc.status === 'PURGED') throw documentPurged();
    if (!!doc.legalHold === on)
      throw invalidState(
        on ? 'This document is already on legal hold' : 'This document is not on legal hold',
      );
    await doc.update(
      {
        legalHold: on,
        legalHoldReason: on ? reason : null,
        legalHoldAt: on ? now() : null,
        legalHoldBy: on ? (ctx.user?.id ?? null) : null,
        version: doc.version + 1,
        updatedBy: ctx.user?.id ?? null,
      },
      { transaction: t },
    );
    await auditDoc(ctx, t, {
      action: on ? AUDIT.documentHoldSet : AUDIT.documentHoldReleased,
      entityType: ENTITY.document,
      entityId: doc.id,
      entityLabel: doc.title,
      before: { legalHold: !on },
      after: { legalHold: on },
      reason,
    });
  });
  return detailOf(ctx, id);
}
/** `POST /documents/:id/legal-hold` */
export const setDocumentHold = (ctx: Ctx, id: number, reason: string) => documentHold(ctx, id, reason, true);
/** `DELETE /documents/:id/legal-hold` */
export const releaseDocumentHold = (ctx: Ctx, id: number, reason: string) =>
  documentHold(ctx, id, reason, false);

/** `GET /documents/:id/access-log`: the download audit rows, newest first (BR-23-8). */
export async function accessLog(
  ctx: Ctx,
  id: number,
  q: I<typeof s.accessLogQuery>,
): Promise<Page<AccessLogRow>> {
  const sid = societyIdOf(ctx);
  const { doc } = await visibleDocument(ctx, id, staffViewer(ctx));
  const { rows, count } = await AuditLog.findAndCountAll({
    where: {
      societyId: sid,
      action: AUDIT.documentDownloaded,
      entityType: ENTITY.document,
      entityId: String(doc.id),
    },
    order: [
      ['createdAt', 'DESC'],
      ['id', 'DESC'],
    ],
    limit: q.limit,
    offset: (q.page - 1) * q.limit,
  });
  const ppl = await people(rows.map(r => (r.actorUserId ? Number(r.actorUserId) : null)));
  return pageOf(
    rows.map(r => {
      const a = (r.after ?? {}) as { versionNo?: number; viewerClass?: 'STAFF' | 'RESIDENT' };
      const uid = r.actorUserId ? Number(r.actorUserId) : null;
      return {
        at: iso(r.createdAt)!,
        userId: uid,
        userName: uid ? (ppl.get(uid)?.name ?? 'Former user') : null,
        viewerClass: a.viewerClass ?? 'STAFF',
        versionNo: Number(a.versionNo ?? 0),
      };
    }),
    count,
    q.page,
    q.limit,
  );
}

// ------------------------------------------------------------------ resident library (BR-23-15)
/** `GET /me/society-documents`: ACTIVE documents of the folders open to the resident, newest first. */
export async function myDocuments(
  ctx: Ctx,
  q: I<typeof s.myDocumentList>,
): Promise<Page<ResidentDocumentItem>> {
  const sid = societyIdOf(ctx);
  await ensureSystemFolders(sid);
  const map = await folderMap(sid);
  let ids = [...map.visibleIds(residentViewer(ctx))];
  if (q.folderId) ids = ids.filter(id => id === q.folderId);
  if (!ids.length) return pageOf([], 0, q.page, q.limit);
  const and: WhereOptions[] = [{ societyId: sid, folderId: { [Op.in]: ids }, status: 'ACTIVE' }];
  if (q.q)
    and.push(
      literal(
        `(\`Document\`.\`title\` LIKE ${likeOf(q.q)} OR \`Document\`.\`searchText\` LIKE ${likeOf(q.q)})`,
      ) as never,
    );
  const { rows, count } = await Document.findAndCountAll({
    where: { [Op.and]: and },
    order: [
      ['updatedAt', 'DESC'],
      ['id', 'DESC'],
    ],
    limit: q.limit,
    offset: (q.page - 1) * q.limit,
  });
  const curIds = rows.map(r => r.currentVersionId).filter((x): x is number => !!x);
  const cur = new Map(
    (curIds.length ? await DocumentVersion.findAll({ where: { id: { [Op.in]: curIds } } }) : []).map(x => [
      x.id,
      x,
    ]),
  );
  const tz = tzOf(ctx);
  return pageOf(
    rows.map(d => {
      const cv = d.currentVersionId ? cur.get(d.currentVersionId) : undefined;
      return {
        id: d.id,
        title: d.title,
        category: d.category,
        financialYear: d.financialYear ?? null,
        folderId: d.folderId,
        folderName: map.byId.get(d.folderId)?.name ?? '',
        versionNo: cv?.versionNo ?? d.versionCount,
        versionDate: todayIn(cv?.createdAt ?? d.updatedAt, tz),
        updatedAt: iso(d.updatedAt)!,
      };
    }),
    count,
    q.page,
    q.limit,
  );
}

/** `GET /me/society-documents/:id/download-url`: current version of an ACTIVE document the resident may see (else 404; PURGED 410). */
export async function myDocumentDownloadUrl(ctx: Ctx, id: number): Promise<DownloadUrl> {
  const v = residentViewer(ctx);
  const { doc } = await visibleDocument(ctx, id, v);
  if (doc.status === 'ARCHIVED') throw documentNotFound();
  return issueDownload(ctx, doc, undefined, v);
}
