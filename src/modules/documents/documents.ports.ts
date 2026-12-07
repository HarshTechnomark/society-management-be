import type { Transaction } from 'sequelize';
import { addMinutes, now } from '../../lib/clock';
import { logger } from '../../lib/logger';
import { DocumentVersion } from '../../models';
import type { Ctx } from '../../types/context';
import { AppError, ConflictError, UnprocessableError } from '../../utils/errors';
import { nextPlaceholderFileId, placeholderFiles } from '../societies/societies.ports';
import { ERR, FILE_PURPOSE, FILE_RULES, type DocumentsFilePurpose } from './documents.constants';
import type { VerifyResult } from './documents.types';
import { fileFromSource as libraryFileFromSource } from './documents.library.source';
import * as shares from './documents.shares.service';

/**
 * What module 23 needs from code that is not built, and the seams between its own parts, behind one object so tests can replace a call
 * (same pattern as `governance.ports.ts`). Built modules (03, 04, 05, 08, 09, 11, 14, 16) are imported directly where needed.
 *
 * - `files` (module 01; purposes `DOCUMENT`, `CERTIFICATE_PDF`, `RULE_EVIDENCE`, `EXPORT_FILE`): placeholder over the module 05 memory store.
 * - `renderer`: certificate, share certificate and register PDFs / sheets. Stub returns the smallest valid file.
 * - `zip`: handover / audit packs (BR-23-16). Stub returns a tiny buffer.
 * - `library` (seam 23.1 → 23.2, 23.3, 23.5): `fileFromSource` files a generated PDF or evidence into a system folder.
 * - `registers` (seam 23.3 → 23.2): `duplicateFromRequest` (SHARE_DUPLICATE request approved), `verifyShare` (public verification of a share
 *   certificate code). The seams throw `501` until their part sets them with `setDocumentsPorts`.
 */
export type DocumentsFileOwner =
  | 'document_version'
  | 'certificate_request'
  | 'share_certificate'
  | 'nomination'
  | 'rule_violation'
  | 'compliance_occurrence'
  | 'document_job';

export interface DocumentsFileMeta {
  id: number;
  name: string;
  contentType: string;
  sizeBytes: number;
  sha256: string | null;
  status: string;
  purpose: string;
  ownerUserId: number | null;
}
export interface DocumentsFilesPort {
  /** CLEAN files of the purpose, of the society, uploaded by the caller (when `uploadedBy`), not linked elsewhere; else 409 / 422. */
  link(
    ctx: Ctx,
    fileIds: number[],
    purpose: DocumentsFilePurpose,
    owner: DocumentsFileOwner,
    ownerId: number,
    t: Transaction,
    o?: { field?: string; uploadedBy?: number | null },
  ): Promise<void>;
  unlink(owner: DocumentsFileOwner, ownerId: number, fileIds?: number[]): Promise<void>;
  list(owner: DocumentsFileOwner, ownerId: number): number[];
  meta(fileIds: number[]): Promise<DocumentsFileMeta[]>;
  downloadUrl(
    fileId: number,
    o: { ttlMinutes: number; disposition?: 'inline' | 'attachment' },
  ): Promise<{ url: string; expiresAt: Date } | null>;
  storeSystemFile(input: {
    societyId: number;
    purpose: DocumentsFilePurpose;
    name: string;
    content: Buffer;
    contentType: string;
    ownerUserId: number | null;
  }): Promise<{ fileId: number; sha256: string | null }>;
  /** Module 01 storage meter of the society (BR-23-13). */
  usage(societyId: number): Promise<{
    usedBytes: number;
    limitBytes: number | null;
    byPurpose: { purpose: string; bytes: number }[];
  }>;
  /** Hard delete of the bytes (retention purge, BR-23-10); the row stays for the audit trail. */
  purge(fileId: number): Promise<void>;
  /** 23.1 (added): text layer of a PDF for `documents:extract-text` (BR-23-7); null when the file has none or is gone. */
  text(fileId: number): Promise<string | null>;
}
export interface DocumentsRendererPort {
  certificatePdf(input: {
    societyId: number;
    requestId: number;
    model: Record<string, unknown>;
  }): Promise<Buffer>;
  shareCertificatePdf(input: {
    societyId: number;
    shareCertificateId: number;
    model: Record<string, unknown>;
  }): Promise<Buffer>;
  registerFile(input: {
    societyId: number;
    exportId: number;
    format: 'CSV' | 'XLSX' | 'PDF';
    rows: Record<string, unknown>[];
    title: string;
  }): Promise<{ content: Buffer; contentType: string; ext: string }>;
}
export interface DocumentsZipPort {
  build(input: {
    societyId: number;
    entries: { path: string; fileId?: number; content?: Buffer }[];
  }): Promise<Buffer>;
}
export interface DocumentsLibrarySeam {
  /** 8.11 `documents.fileFromSource` body (23.1): used by 23.2 (certificate PDFs), 23.3 (register exports) and 23.5 (evidence). */
  fileFromSource(
    ctx: Ctx,
    input: {
      sourceModule: string;
      sourceType: string;
      sourceId: number;
      folderKey: string;
      title: string;
      category: string;
      fileId: number;
      financialYear?: string;
      changeNote?: string;
    },
    t: Transaction | null,
  ): Promise<{ documentId: number; versionNo: number }>;
}
export interface DocumentsRegistersSeam {
  /** 23.3: approved SHARE_DUPLICATE certificate request → a duplicate share certificate (BR-23-39). */
  duplicateFromRequest(
    ctx: Ctx,
    input: {
      requestId: number;
      unitId: number;
      shareCertificateId: number | null;
      reason: string;
      indemnityFileId: number | null;
    },
    t: Transaction,
  ): Promise<{ shareCertificateId: number }>;
  /** 23.3: public verification of a share certificate code (BR-23-25); null when unknown. */
  verifyShare(code: string): Promise<VerifyResult | null>;
  /** 23.3 (added by 23.2): the share certificate PDF builder, called by the `certificates:render-pdf` job for data `shareCertificateId`. */
  renderSharePdf(societyId: number, shareCertificateId: number): Promise<void>;
}
export interface DocumentsPorts {
  files: DocumentsFilesPort;
  renderer: DocumentsRendererPort;
  zip: DocumentsZipPort;
  library: DocumentsLibrarySeam;
  registers: DocumentsRegistersSeam;
}
export type DocumentsPortName = keyof DocumentsPorts;

export interface DocumentsPortCall {
  fn: string;
  input: unknown;
  t?: Transaction | null;
}
/** Every call a placeholder or stub received (tests assert the calls and that they ran in the caller's transaction). */
export const documentsPortCalls: DocumentsPortCall[] = [];
const record = (fn: string, input: unknown, t?: Transaction | null) => {
  documentsPortCalls.push({ fn, input, t });
};
/** `owner:ownerId` → file ids of the placeholder. */
export const placeholderDocumentLinks = new Map<string, number[]>();
const linkKey = (o: DocumentsFileOwner, id: number) => `${o}:${id}`;
const tinyPdf = (title: string) => Buffer.from(`%PDF-1.4\n% ${title.replace(/[^\x20-\x7e]/g, '?')}\n%%EOF\n`);
const notLinkable = (field: string) =>
  new UnprocessableError(ERR.fileNotLinkable, 'This file cannot be attached here', [
    { field, message: 'Upload the file again' },
  ]);
const typeAllowed = (purpose: DocumentsFilePurpose, contentType: string, size: number): boolean => {
  const rule = (
    FILE_RULES as Record<string, { types: readonly string[] | null; maxBytes: number } | undefined>
  )[purpose];
  if (!rule) return true;
  const ct = contentType.split(';')[0]!.trim().toLowerCase();
  return (!rule.types || rule.types.includes(ct)) && size <= rule.maxBytes;
};

export const defaultDocumentsPorts: DocumentsPorts = {
  files: {
    async link(ctx, fileIds, purpose, owner, ownerId, t, o = {}) {
      record('files.link', { fileIds, purpose, owner, ownerId }, t);
      const field = o.field ?? 'fileIds';
      const key = linkKey(owner, ownerId);
      const current = placeholderDocumentLinks.get(key) ?? [];
      for (const fid of fileIds) {
        if (current.includes(fid)) continue;
        const f = placeholderFiles.get(fid);
        // module 01 statuses; the placeholder only knows CLEAN and DELETED
        const status = f?.status as string | undefined;
        if (f && f.societyId === ctx.society?.id && status === 'PENDING_SCAN')
          throw new ConflictError(ERR.fileNotReady, 'The file is still being checked. Try again shortly.');
        if (f && status === 'INFECTED')
          throw new AppError(422, ERR.fileInfected, 'This file failed the virus check');
        const elsewhere = [...placeholderDocumentLinks.entries()].some(
          ([k, ids]) => k !== key && ids.includes(fid),
        );
        if (
          !f ||
          f.societyId !== ctx.society?.id ||
          f.status !== 'CLEAN' ||
          f.purpose !== purpose ||
          (o.uploadedBy !== undefined && o.uploadedBy !== null && f.ownerUserId !== o.uploadedBy) ||
          elsewhere ||
          !typeAllowed(purpose, f.contentType, f.content?.length ?? 0)
        )
          throw notLinkable(field);
      }
      placeholderDocumentLinks.set(key, [...new Set([...current, ...fileIds])]);
    },
    async unlink(owner, ownerId, fileIds) {
      record('files.unlink', { owner, ownerId, fileIds });
      const key = linkKey(owner, ownerId);
      if (!fileIds) return void placeholderDocumentLinks.delete(key);
      placeholderDocumentLinks.set(
        key,
        (placeholderDocumentLinks.get(key) ?? []).filter(id => !fileIds.includes(id)),
      );
    },
    list: (owner, ownerId) => placeholderDocumentLinks.get(linkKey(owner, ownerId)) ?? [],
    async meta(fileIds) {
      return fileIds
        .map(id => placeholderFiles.get(id))
        .filter((f): f is NonNullable<typeof f> => !!f)
        .map(f => ({
          id: f.fileId,
          name: f.name,
          contentType: f.contentType,
          sizeBytes: f.content?.length ?? 0,
          sha256: null,
          status: f.status,
          purpose: f.purpose,
          ownerUserId: f.ownerUserId ?? null,
        }));
    },
    async downloadUrl(fileId, o) {
      const f = placeholderFiles.get(fileId);
      if (!f) return null;
      if (f.status !== 'CLEAN') throw new ConflictError(ERR.fileNotReady, 'The file is not ready yet');
      return { url: `/api/v1/dev/files/${fileId}`, expiresAt: addMinutes(now(), o.ttlMinutes) };
    },
    async storeSystemFile(input) {
      const fileId = nextPlaceholderFileId();
      placeholderFiles.set(fileId, {
        fileId,
        societyId: input.societyId,
        purpose: input.purpose,
        name: input.name,
        contentType: input.contentType,
        content: input.content,
        ownerUserId: input.ownerUserId,
        status: 'CLEAN',
      } as never);
      record('files.storeSystemFile', {
        societyId: input.societyId,
        purpose: input.purpose,
        name: input.name,
        fileId,
      });
      return { fileId, sha256: null };
    },
    async usage(societyId) {
      const byPurpose = new Map<string, number>();
      for (const f of placeholderFiles.values())
        if (f.societyId === societyId)
          byPurpose.set(f.purpose, (byPurpose.get(f.purpose) ?? 0) + (f.content?.length ?? 0));
      // library versions whose bytes another process stored (the seed): their recorded size still counts
      const elsewhere = await DocumentVersion.findAll({
        where: { societyId, purgedAt: null },
        attributes: ['fileId', 'sizeBytes'],
      });
      const seen = new Set<number>();
      for (const v of elsewhere) {
        const fid = Number(v.fileId);
        if (placeholderFiles.has(fid) || seen.has(fid)) continue;
        seen.add(fid);
        byPurpose.set(
          FILE_PURPOSE.document,
          (byPurpose.get(FILE_PURPOSE.document) ?? 0) + Number(v.sizeBytes),
        );
      }
      const rows = [...byPurpose.entries()].map(([purpose, bytes]) => ({ purpose, bytes }));
      return { usedBytes: rows.reduce((a, r) => a + r.bytes, 0), limitBytes: null, byPurpose: rows };
    },
    async purge(fileId) {
      record('files.purge', { fileId });
      const f = placeholderFiles.get(fileId);
      if (f) placeholderFiles.set(fileId, { ...f, content: Buffer.alloc(0) } as never);
    },
    async text(fileId) {
      record('files.text', { fileId });
      const f = placeholderFiles.get(fileId);
      if (!f?.content?.length) return null;
      // placeholder text layer: the printable runs of the bytes (module 01 brings a real PDF parser)
      const runs = f.content.toString('latin1').match(/[\x20-\x7e]{3,}/g) ?? [];
      const txt = runs.join(' ').replace(/\s+/g, ' ').trim();
      return txt || null;
    },
  },
  renderer: {
    async certificatePdf(input) {
      record('renderer.certificatePdf', { societyId: input.societyId, requestId: input.requestId });
      return tinyPdf(`Certificate ${input.requestId}`);
    },
    async shareCertificatePdf(input) {
      record('renderer.shareCertificatePdf', {
        societyId: input.societyId,
        shareCertificateId: input.shareCertificateId,
      });
      return tinyPdf(`Share certificate ${input.shareCertificateId}`);
    },
    async registerFile(input) {
      record('renderer.registerFile', {
        societyId: input.societyId,
        exportId: input.exportId,
        format: input.format,
      });
      if (input.format === 'PDF')
        return { content: tinyPdf(input.title), contentType: 'application/pdf', ext: 'pdf' };
      const cols = Object.keys(input.rows[0] ?? {});
      const csv = [
        cols.join(','),
        ...input.rows.map(r => cols.map(c => JSON.stringify(r[c] ?? '')).join(',')),
      ].join('\n');
      return input.format === 'CSV'
        ? { content: Buffer.from(csv), contentType: 'text/csv', ext: 'csv' }
        : {
            content: Buffer.from(csv),
            contentType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
            ext: 'xlsx',
          };
    },
  },
  zip: {
    async build(input) {
      record('zip.build', { societyId: input.societyId, entries: input.entries.map(e => e.path) });
      return Buffer.from(`PK-stub ${input.entries.length}`);
    },
  },
  library: {
    // 23.1 (the import cycle is safe: used only at call time)
    fileFromSource: (ctx, input, t) => libraryFileFromSource(ctx, input, t),
  },
  registers: {
    // 23.3 (the import cycle is safe: used only at call time)
    duplicateFromRequest: (ctx, input, t) => shares.duplicateFromRequest(ctx, input, t),
    verifyShare: code => shares.verifyShare(code),
    renderSharePdf: (societyId, shareCertificateId) => shares.renderSharePdf(societyId, shareCertificateId),
  },
};

let current: DocumentsPorts = defaultDocumentsPorts;
const replaced = new Set<DocumentsPortName>();
export const documentsPorts = (): DocumentsPorts => current;

/** Replace some functions of some ports (a part at start-up, the owner module later, or tests). Pass nothing to restore the defaults. */
export function setDocumentsPorts(p?: { [K in keyof DocumentsPorts]?: Partial<DocumentsPorts[K]> }): void {
  if (!p) {
    current = defaultDocumentsPorts;
    replaced.clear();
    return;
  }
  const next = { ...current } as DocumentsPorts;
  for (const k of Object.keys(p) as DocumentsPortName[]) {
    (next as unknown as Record<string, unknown>)[k] = { ...current[k], ...p[k] };
    replaced.add(k);
  }
  current = next;
}
/** External ports still on the placeholder (module 01 files and the renderers are not built). */
export const fakeDocumentsPortsInUse = (): DocumentsPortName[] =>
  (['files', 'renderer', 'zip'] as DocumentsPortName[]).filter(n => !replaced.has(n));
/** Production warns (never throws: module 01 files are not built yet and the module must still boot). */
export function assertDocumentsPortsReady(nodeEnv: string | undefined = process.env.NODE_ENV): void {
  if (nodeEnv !== 'production') return;
  const fakes = fakeDocumentsPortsInUse();
  if (fakes.length) logger.warn({ ports: fakes }, 'documents ports still use the placeholder in production');
}
export { FILE_PURPOSE };
