import { Op, type Transaction } from 'sequelize';
import { Document, DocumentFolder, DocumentVersion, User } from '../../models';
import { ValidationError } from '../../utils/errors';
import type { Ctx } from '../../types/context';
import { todayIn } from '../vendors/vendors.time';
import {
  CATEGORY_LABEL,
  LIMITS,
  PERM,
  VALIDITY_REQUIRED_CATEGORIES,
  type DocumentCategory,
  type ViewerClass,
} from './documents.constants';
import { alwaysManages, folderVisibleTo, type FolderViewer } from './documents.calc';
import { documentNotFound, folderNotFound, societyIdOf, todayOf, tzOf } from './documents.shared';
import type {
  CurrentVersionBrief,
  DocumentDetail,
  DocumentListItem,
  DocumentVersionView,
  FolderNode,
  Person,
} from './documents.types';

/**
 * Part 23.1 building blocks: the caller as a library viewer (BR-23-2), the folder map of a society (visibility, ancestors, holds), and the
 * README 3.1 view builders. No writes here.
 */

// ------------------------------------------------------------------ viewer (BR-23-2)
export interface LibraryViewer extends FolderViewer {
  userId: number | null;
  /** `documents.documents.edit` (staff only): archived documents, PURGED filter, canManage. */
  canEdit: boolean;
}
export function staffViewer(ctx: Ctx): LibraryViewer {
  return {
    viewerClass: 'STAFF',
    roleKey: ctx.membership?.roleKey ?? null,
    isOwner: false,
    userId: ctx.user?.id ?? null,
    canEdit: !!ctx.permissions?.has(PERM.documentsEdit),
  };
}
/** Residents (`/me`): owners (OWNER / CO_OWNER links, module 09 maps both to OWNER) also see OWNERS_ONLY folders. */
export function residentViewer(ctx: Ctx): LibraryViewer {
  return {
    viewerClass: 'RESIDENT',
    roleKey: null,
    isOwner: (ctx.unitLinks ?? []).some(l => l.relation === 'OWNER'),
    userId: ctx.user?.id ?? null,
    canEdit: false,
  };
}
/** A staff viewer from a role key (jobs: pack requester, notification recipients). */
export const viewerOfRole = (
  roleKey: string | null,
  userId: number | null,
  canEdit = true,
): LibraryViewer => ({
  viewerClass: 'STAFF',
  roleKey,
  isOwner: false,
  userId,
  canEdit,
});

// ------------------------------------------------------------------ folder map
export interface FolderMap {
  byId: Map<number, DocumentFolder>;
  /** Ancestors of a folder, nearest first, the folder itself excluded (at most 3). */
  ancestors(id: number): DocumentFolder[];
  /** The folder itself or its nearest held ancestor (BR-23-11), else null. */
  heldBy(id: number): DocumentFolder | null;
  /** Ids of the live folders the viewer may see. */
  visibleIds(v: LibraryViewer): Set<number>;
  visible(id: number, v: LibraryViewer): boolean;
  /** The folder and every live descendant. */
  subtree(id: number): DocumentFolder[];
  /** `Meetings / General body minutes`. */
  path(id: number): string[];
}
export async function folderMap(societyId: number, t?: Transaction | null): Promise<FolderMap> {
  const rows = await DocumentFolder.findAll({
    where: { societyId },
    order: [
      ['depth', 'ASC'],
      ['sortOrder', 'ASC'],
      ['name', 'ASC'],
      ['id', 'ASC'],
    ],
    transaction: t ?? undefined,
  });
  const byId = new Map(rows.map(r => [r.id, r]));
  const ancestors = (id: number): DocumentFolder[] => {
    const out: DocumentFolder[] = [];
    let cur = byId.get(id);
    for (let i = 0; cur?.parentId && i < LIMITS.folderDepthMax; i++) {
      const p = byId.get(cur.parentId);
      if (!p) break;
      out.push(p);
      cur = p;
    }
    return out;
  };
  const visible = (id: number, v: LibraryViewer) => {
    const f = byId.get(id);
    return !!f && folderVisibleTo({ accessMode: f.accessMode, roleKeys: f.roleKeys ?? null }, v);
  };
  return {
    byId,
    ancestors,
    heldBy(id) {
      const f = byId.get(id);
      if (!f) return null;
      return [f, ...ancestors(id)].find(x => x.legalHold) ?? null;
    },
    visibleIds: v => new Set(rows.filter(f => visible(f.id, v)).map(f => f.id)),
    visible,
    subtree(id) {
      const out: DocumentFolder[] = [];
      const walk = (pid: number) => {
        const f = byId.get(pid);
        if (!f) return;
        out.push(f);
        for (const c of rows) if (c.parentId === pid) walk(c.id);
      };
      walk(id);
      return out;
    },
    path: id => {
      const f = byId.get(id);
      return f
        ? [
            ...ancestors(id)
              .reverse()
              .map(a => a.name),
            f.name,
          ]
        : [];
    },
  };
}
/** A live folder of the society the viewer may see, else `404 FOLDER_NOT_FOUND`. */
export function visibleFolder(map: FolderMap, id: number, v: LibraryViewer): DocumentFolder {
  if (!map.visible(id, v)) throw folderNotFound();
  return map.byId.get(id)!;
}
/** BR-23-2: a document in a folder the viewer cannot see answers `404 DOCUMENT_NOT_FOUND`. */
export function assertDocumentVisible(map: FolderMap, doc: Document, v: LibraryViewer): void {
  if (!map.visible(doc.folderId, v)) throw documentNotFound();
}
export const canManageFolder = (map: FolderMap, id: number, v: LibraryViewer): boolean =>
  alwaysManages(v.roleKey) || (v.canEdit && map.visible(id, v));

// ------------------------------------------------------------------ small helpers
export const iso = (d: Date | null | undefined): string | null => (d ? new Date(d).toISOString() : null);
export const ymdOf = (d: Date | string | null | undefined, ctx: Ctx): string | null =>
  d ? (typeof d === 'string' ? d.slice(0, 10) : todayIn(d, tzOf(ctx))) : null;
export async function people(ids: (number | null | undefined)[]): Promise<Map<number, Person>> {
  const uniq = [...new Set(ids.filter((x): x is number => !!x))];
  if (!uniq.length) return new Map();
  const users = await User.findAll({ where: { id: { [Op.in]: uniq } }, attributes: ['id', 'name'] });
  return new Map(users.map(u => [u.id!, { id: u.id!, name: u.name ?? 'Former user' }]));
}
const personOf = (m: Map<number, Person>, id: number | null | undefined): Person | null =>
  id ? (m.get(id) ?? { id, name: 'Former user' }) : null;
export const pageOf = <T>(data: T[], total: number, page: number, limit: number) => ({
  data,
  pagination: { page, limit, total, totalPages: Math.ceil(total / limit) },
});
/** `"31 Mar 2027"` for notification texts. */
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
export const dateText = (ymd: string): string =>
  `${Number(ymd.slice(8, 10))} ${MONTHS[Number(ymd.slice(5, 7)) - 1]} ${ymd.slice(0, 4)}`;

/** BR-23-7: title, description, tags, document number, original file name, category label (≤ 2000 characters). */
export function buildSearchText(input: {
  title: string;
  description?: string | null;
  tags?: string[] | null;
  documentNo?: string | null;
  fileName?: string | null;
  category: DocumentCategory;
}): string {
  return [
    input.title,
    input.description,
    (input.tags ?? []).join(' '),
    input.documentNo,
    input.fileName,
    CATEGORY_LABEL[input.category],
  ]
    .filter(Boolean)
    .join(' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 2000);
}

/** BR-23-5 date rules that need "today": validity between 2000-01-01 and today + 30 years; INSURANCE / LICENCE need both dates when the plan has expiry tracking. */
export function checkValidity(
  ctx: Ctx,
  v: { validFrom?: string | null; validUntil?: string | null; category?: DocumentCategory },
  o: { expiryOn: boolean; requireForCategory: boolean },
): void {
  const today = todayOf(ctx);
  const max = `${Number(today.slice(0, 4)) + LIMITS.validityYearsAhead}${today.slice(4)}`;
  const errs: { field: string; message: string }[] = [];
  for (const k of ['validFrom', 'validUntil'] as const) {
    const d = v[k];
    if (d && (d < LIMITS.validityFloor || d > max))
      errs.push({ field: k, message: `Use a date between ${LIMITS.validityFloor} and ${max}` });
  }
  if (v.validFrom && v.validUntil && v.validUntil < v.validFrom)
    errs.push({ field: 'validUntil', message: 'Valid until must be on or after valid from' });
  if (
    o.expiryOn &&
    o.requireForCategory &&
    v.category &&
    VALIDITY_REQUIRED_CATEGORIES.includes(v.category) &&
    (!v.validFrom || !v.validUntil)
  )
    errs.push({
      field: v.validUntil ? 'validFrom' : 'validUntil',
      message: 'Validity dates are required for this category',
    });
  if (errs.length) throw new ValidationError(errs);
}

// ------------------------------------------------------------------ views (README 3.1)
export function folderNode(
  f: DocumentFolder,
  map: FolderMap,
  v: LibraryViewer,
  counts: Map<number, number>,
): FolderNode {
  return {
    id: f.id,
    parentId: f.parentId ?? null,
    name: f.name,
    description: f.description ?? null,
    systemKey: f.systemKey ?? null,
    accessMode: f.accessMode,
    roleKeys: f.roleKeys ?? null,
    depth: f.depth,
    sortOrder: f.sortOrder,
    legalHold: !!f.legalHold,
    legalHoldReason: f.legalHoldReason ?? null,
    legalHoldAt: iso(f.legalHoldAt),
    documentCount: counts.get(f.id) ?? 0,
    canManage: canManageFolder(map, f.id, v),
    version: f.version,
    children: [],
  };
}
export async function activeCounts(societyId: number, folderIds?: number[]): Promise<Map<number, number>> {
  const rows = (await Document.findAll({
    attributes: ['folderId', [Document.sequelize!.fn('COUNT', Document.sequelize!.col('id')), 'n']],
    where: { societyId, status: 'ACTIVE', ...(folderIds ? { folderId: { [Op.in]: folderIds } } : {}) },
    group: ['folderId'],
    raw: true,
  })) as unknown as { folderId: number; n: number }[];
  return new Map(rows.map(r => [Number(r.folderId), Number(r.n)]));
}

async function currentVersions(docs: Document[]): Promise<Map<number, DocumentVersion>> {
  const ids = docs.map(d => d.currentVersionId).filter((x): x is number => !!x);
  if (!ids.length) return new Map();
  const rows = await DocumentVersion.findAll({ where: { id: { [Op.in]: ids } } });
  return new Map(rows.map(r => [r.id, r]));
}
const brief = (v: DocumentVersion | undefined): CurrentVersionBrief | null =>
  v
    ? {
        versionNo: v.versionNo,
        fileName: v.fileName,
        mimeType: v.mimeType,
        sizeBytes: Number(v.sizeBytes),
        createdAt: iso(v.createdAt)!,
      }
    : null;
function listItem(d: Document, map: FolderMap, cur: Map<number, DocumentVersion>): DocumentListItem {
  return {
    id: d.id,
    folderId: d.folderId,
    folderName: map.byId.get(d.folderId)?.name ?? '',
    title: d.title,
    category: d.category,
    tags: d.tags ?? [],
    documentNo: d.documentNo ?? null,
    financialYear: d.financialYear ?? null,
    validFrom: d.validFrom ?? null,
    validUntil: d.validUntil ?? null,
    status: d.status,
    versionCount: d.versionCount,
    currentVersion: brief(d.currentVersionId ? cur.get(d.currentVersionId) : undefined),
    legalHold: !!d.legalHold,
    retentionClass: d.retentionClass,
    sourceManaged: !!d.sourceModule,
    createdAt: iso(d.createdAt)!,
    updatedAt: iso(d.updatedAt)!,
    version: d.version,
  };
}
export async function listItems(docs: Document[], map: FolderMap): Promise<DocumentListItem[]> {
  const cur = await currentVersions(docs);
  return docs.map(d => listItem(d, map, cur));
}
export function versionViews(
  versions: DocumentVersion[],
  currentId: number | null,
  ppl: Map<number, Person>,
): DocumentVersionView[] {
  return [...versions]
    .sort((a, b) => b.versionNo - a.versionNo)
    .map(v => ({
      versionNo: v.versionNo,
      fileId: Number(v.fileId),
      fileName: v.fileName,
      mimeType: v.mimeType,
      sizeBytes: Number(v.sizeBytes),
      sha256: v.sha256 ?? null,
      changeNote: v.changeNote ?? null,
      restoredFromVersionNo: v.restoredFromVersionNo ?? null,
      isCurrent: v.id === currentId,
      purged: !!v.purgedAt,
      createdAt: iso(v.createdAt)!,
      createdBy: personOf(ppl, v.createdBy),
    }));
}
export async function documentDetail(
  doc: Document,
  map: FolderMap,
  t?: Transaction | null,
): Promise<DocumentDetail> {
  const versions = await DocumentVersion.findAll({
    where: { documentId: doc.id },
    transaction: t ?? undefined,
  });
  const ppl = await people([doc.createdBy, doc.legalHoldBy, ...versions.map(v => v.createdBy)]);
  const cur = new Map(versions.map(v => [v.id, v]));
  const held = map.heldBy(doc.folderId);
  return {
    ...listItem(doc, map, cur),
    description: doc.description ?? null,
    archivedAt: iso(doc.archivedAt),
    archiveReason: doc.archiveReason ?? null,
    purgedAt: iso(doc.purgedAt),
    retainUntil: doc.retainUntil ?? null,
    legalHoldReason: doc.legalHoldReason ?? null,
    legalHoldAt: iso(doc.legalHoldAt),
    legalHoldBy: personOf(ppl, doc.legalHoldBy),
    heldByFolder: held ? { id: held.id, name: held.name } : null,
    source:
      doc.sourceModule && doc.sourceType && doc.sourceId
        ? { module: doc.sourceModule, type: doc.sourceType, id: Number(doc.sourceId) }
        : null,
    createdBy: personOf(ppl, doc.createdBy),
    versions: versionViews(versions, doc.currentVersionId ?? null, ppl),
  };
}
/** The society-scope viewer class recorded in download audit rows. */
export const viewerClassOf = (v: LibraryViewer): ViewerClass => v.viewerClass;
export { societyIdOf };
