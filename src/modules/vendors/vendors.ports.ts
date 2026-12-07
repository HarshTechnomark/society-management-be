import type { Transaction } from 'sequelize';
import { addMinutes, now } from '../../lib/clock';
import type { Ctx } from '../../types/context';
import { UnprocessableError } from '../../utils/errors';
import { nextPlaceholderFileId, placeholderFiles } from '../societies/societies.ports';
import { renderQrSheetPdf } from './vendors.assets.qrsheet';
import { renderPurchaseOrderPdf, type PoPdfModel } from './vendors.po.pdf';
import {
  ERR,
  FILE_PURPOSE,
  FILE_RULES,
  type StatutoryType,
  type VendorsFilePurpose,
} from './vendors.constants';

/**
 * What module 21 needs from modules that are not built (or whose real service is not reachable yet), behind one seam so tests can replace a
 * call (same pattern as `staff.ports.ts`). Built modules (03, 04, 05, 08, 11, 13, 14, 15, 16, 20) are imported directly where needed.
 *
 * - `files` (module 01; NEW purposes `VENDOR_DOCUMENT`, `VENDOR_INVOICE`, `ASSET_MEDIA`, `WORK_PHOTO`, plus `IMPORT_FILE` and `EXPORT_FILE`):
 *   placeholder over the module 05 memory store (`placeholderFiles`), as modules 17 to 20 do. Production requires the real one.
 * - `compliance` (module 23, NOT BUILT): statutory items of assets (BR-21-51). Stub returns a fake id and records the call.
 * - `checklists` (module 28, NOT BUILT): `getTemplate(societyId, id)`. Stub: no template exists (`404 CHECKLIST_TEMPLATE_NOT_FOUND`).
 * - `reportsCache` (module 24, NOT BUILT): `touch(societyId, 'vendors')` after commit (8.10 cache hook).
 * - `renderer` (PDF of the PO, QR sheet): the real drawings are the defaults (set at the end of this file); `tinyPdf` is only the base value.
 */
export type VendorsFileOwner =
  | 'vendor'
  | 'vendor_contract'
  | 'purchase_order'
  | 'purchase_order_receipt'
  | 'vendor_bill'
  | 'asset'
  | 'work_order'
  | 'utility_reading';

export interface VendorsFilesPort {
  /** `files.service.link(ctx, fileIds, owner, id, purpose)`: CLEAN files of the society, that purpose, not linked elsewhere; else `422 FILE_NOT_LINKABLE`. */
  link(
    ctx: Ctx,
    fileIds: number[],
    owner: VendorsFileOwner,
    ownerId: number,
    purpose: VendorsFilePurpose,
    t: Transaction,
    field?: string,
  ): Promise<void>;
  /** Drops links (bill / PO delete, kyc list replaced); module 01 cleans orphans after 24 h. */
  unlink(owner: VendorsFileOwner, ownerId: number, fileIds?: number[]): Promise<void>;
  list(owner: VendorsFileOwner, ownerId: number): number[];
  /** Metadata for detail responses (`kycDocuments[]`, `documents[]`, `media[]`, `photos[]`). */
  meta(fileIds: number[]): Promise<{ id: number; name: string; contentType: string; status: string }[]>;
  downloadUrl(
    fileId: number,
    ttlMinutes: number,
    disposition?: 'inline' | 'attachment',
  ): Promise<{ url: string; expiresAt: Date } | null>;
  /** `files.service.storeSystemFile` (PO PDF as `VENDOR_DOCUMENT`, QR sheet as `EXPORT_FILE`). */
  storeSystemFile(input: {
    societyId: number;
    purpose: VendorsFilePurpose;
    name: string;
    content: Buffer;
    contentType: string;
    ownerUserId: number | null;
  }): Promise<{ fileId: number }>;
  /** 8.9.5: the text of an `IMPORT_FILE` uploaded by the caller; `null` → `404 FILE_NOT_FOUND`; `'NOT_READY'` → `409 FILE_NOT_READY`. */
  readImport(ctx: Ctx, fileId: number): Promise<string | 'NOT_READY' | null>;
  deleteForRetention(fileId: number): Promise<void>;
}

export interface VendorsCompliancePort {
  /** BR-21-51: creates or updates the asset's statutory item; returns its id. */
  upsertForAsset(
    ctx: Ctx,
    input: {
      assetId: number;
      assetCode: string;
      type: Exclude<StatutoryType, 'NONE'>;
      title: string;
      validUntil: string;
      certificateNo: string | null;
      authority: string | null;
    },
    t: Transaction,
  ): Promise<{ complianceItemId: number }>;
  /** BR-21-51: type set back to NONE, asset retired, disposed or deleted. */
  closeForAsset(
    ctx: Ctx,
    input: { assetId: number; complianceItemId: number; reason: string },
    t: Transaction,
  ): Promise<void>;
}
export interface VendorsChecklistsPort {
  getTemplate(
    societyId: number,
    templateId: number,
  ): Promise<{ id: number; name: string; active: boolean } | null>;
}
export interface VendorsReportsCachePort {
  touch(societyId: number, area: 'vendors'): void | Promise<void>;
}
export interface VendorsRendererPort {
  purchaseOrderPdf(input: {
    societyId: number;
    purchaseOrderId: number;
    model: Record<string, unknown>;
  }): Promise<Buffer>;
  qrSheetPdf(input: {
    societyId: number;
    layout: string;
    tags: { assetCode: string; name: string; url: string }[];
  }): Promise<Buffer>;
}

export interface VendorsPorts {
  files: VendorsFilesPort;
  compliance: VendorsCompliancePort;
  checklists: VendorsChecklistsPort;
  reportsCache: VendorsReportsCachePort;
  renderer: VendorsRendererPort;
}
export type VendorsPortName = keyof VendorsPorts;

export interface VendorsPortCall {
  fn: string;
  input: unknown;
  t?: Transaction;
}
/** Every call a placeholder or stub received (tests assert the calls and that they ran in the caller's transaction). */
export const vendorsPortCalls: VendorsPortCall[] = [];
const record = (fn: string, input: unknown, t?: Transaction) => {
  vendorsPortCalls.push({ fn, input, t });
};
/** `owner:ownerId` → file ids of the placeholder. */
export const placeholderVendorLinks = new Map<string, number[]>();
const linkKey = (o: VendorsFileOwner, id: number) => `${o}:${id}`;
let fakeComplianceId = 7000;
/** The smallest valid PDF the stub renderer returns (tests check the `%PDF` header). */
const tinyPdf = (title: string) => Buffer.from(`%PDF-1.4\n% ${title.replace(/[^\x20-\x7e]/g, '?')}\n%%EOF\n`);

const notLinkable = (field: string) =>
  new UnprocessableError(ERR.fileNotLinkable, 'This file cannot be attached here', [
    { field, message: 'Upload the file again' },
  ]);

export const defaultVendorsPorts: VendorsPorts = {
  files: {
    async link(ctx, fileIds, owner, ownerId, purpose, t, field = 'fileIds') {
      record('files.link', { fileIds, owner, ownerId, purpose }, t);
      const societyId = ctx.society?.id;
      const key = linkKey(owner, ownerId);
      const current = placeholderVendorLinks.get(key) ?? [];
      const rule = (FILE_RULES as Record<string, { types: readonly string[]; maxBytes: number }>)[purpose];
      for (const fid of fileIds) {
        if (current.includes(fid)) continue;
        const f = placeholderFiles.get(fid);
        const elsewhere = [...placeholderVendorLinks.entries()].some(
          ([k, ids]) => k !== key && ids.includes(fid),
        );
        const badType =
          !!f &&
          !!rule &&
          (!rule.types.includes(f.contentType.split(';')[0]!.trim().toLowerCase()) ||
            (f.content?.length ?? 0) > rule.maxBytes);
        if (
          !f ||
          f.societyId !== societyId ||
          f.status !== 'CLEAN' ||
          f.purpose !== purpose ||
          elsewhere ||
          badType
        )
          throw notLinkable(field);
      }
      placeholderVendorLinks.set(key, [...new Set([...current, ...fileIds])]);
    },
    async unlink(owner, ownerId, fileIds) {
      record('files.unlink', { owner, ownerId, fileIds });
      const key = linkKey(owner, ownerId);
      if (!fileIds) return void placeholderVendorLinks.delete(key);
      placeholderVendorLinks.set(
        key,
        (placeholderVendorLinks.get(key) ?? []).filter(id => !fileIds.includes(id)),
      );
    },
    list: (owner, ownerId) => placeholderVendorLinks.get(linkKey(owner, ownerId)) ?? [],
    async meta(fileIds) {
      return fileIds
        .map(id => placeholderFiles.get(id))
        .filter((f): f is NonNullable<typeof f> => !!f)
        .map(f => ({ id: f.fileId, name: f.name, contentType: f.contentType, status: f.status }));
    },
    async downloadUrl(fileId, ttlMinutes) {
      const f = placeholderFiles.get(fileId);
      if (!f || f.status !== 'CLEAN') return null;
      return { url: `/api/v1/dev/files/${fileId}`, expiresAt: addMinutes(now(), ttlMinutes) };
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
      return { fileId };
    },
    async readImport(ctx, fileId) {
      const f = placeholderFiles.get(fileId);
      if (
        !f ||
        f.societyId !== ctx.society?.id ||
        f.purpose !== FILE_PURPOSE.import ||
        f.ownerUserId !== ctx.user?.id
      )
        return null;
      if (f.status !== 'CLEAN') return 'NOT_READY';
      return (f.content ?? Buffer.alloc(0)).toString('utf8');
    },
    async deleteForRetention(fileId) {
      record('files.deleteForRetention', { fileId });
      const f = placeholderFiles.get(fileId);
      if (f) f.status = 'DELETED';
    },
  },
  compliance: {
    async upsertForAsset(_ctx, input, t) {
      record('compliance.upsertForAsset', input, t);
      return { complianceItemId: ++fakeComplianceId };
    },
    async closeForAsset(_ctx, input, t) {
      record('compliance.closeForAsset', input, t);
    },
  },
  checklists: {
    async getTemplate(societyId, templateId) {
      record('checklists.getTemplate', { societyId, templateId });
      return null;
    },
  },
  reportsCache: { touch: (societyId, area) => record('reports.touch', { societyId, area }) },
  renderer: {
    async purchaseOrderPdf(input) {
      record('renderer.purchaseOrderPdf', {
        societyId: input.societyId,
        purchaseOrderId: input.purchaseOrderId,
      });
      return tinyPdf(`PO ${input.purchaseOrderId}`);
    },
    async qrSheetPdf(input) {
      record('renderer.qrSheetPdf', {
        societyId: input.societyId,
        layout: input.layout,
        count: input.tags.length,
      });
      return tinyPdf(`QR ${input.tags.length}`);
    },
  },
};

let current: VendorsPorts = defaultVendorsPorts;
const replaced = new Set<VendorsPortName>();
export const vendorsPorts = (): VendorsPorts => current;

/** Replace some functions of some ports (the owner module at start-up, or tests). Pass nothing to restore the defaults. */
export function setVendorsPorts(p?: { [K in keyof VendorsPorts]?: Partial<VendorsPorts[K]> }): void {
  if (!p) {
    current = defaultVendorsPorts;
    replaced.clear();
    vendorsPortCalls.length = 0;
    placeholderVendorLinks.clear();
    return;
  }
  const next = { ...current } as Record<string, unknown>;
  for (const [k, v] of Object.entries(p)) {
    next[k] = { ...(current as unknown as Record<string, object>)[k], ...v };
    replaced.add(k as VendorsPortName);
  }
  current = next as unknown as VendorsPorts;
}

/**
 * Placeholders not allowed in production: module 01 files (not built yet; the same rule as modules 15, 16, 17, 18, 19 and 20). The renderer
 * defaults are the real PDFs (PO 21.2, QR sheet 21.4). Modules 23, 24 and 28 are stubs by design until they are built (each registers its own
 * implementation with `setVendorsPorts`).
 */
export const PRODUCTION_REQUIRED_PORTS: readonly VendorsPortName[] = ['files'];
export const fakePortsInUse = (): VendorsPortName[] =>
  PRODUCTION_REQUIRED_PORTS.filter(n => !replaced.has(n));
export function assertVendorsPortsReady(nodeEnv: string | undefined = process.env.NODE_ENV): void {
  if (nodeEnv !== 'production') return;
  const fakes = fakePortsInUse();
  if (fakes.length)
    throw new Error(`Vendors ports still use the placeholder in production: ${fakes.join(', ')}`);
}

// ------------------------------------------------------------------ part 21.2: the real PO PDF drawing (8.3.7) is the default renderer
// (`vendors.po.pdf.ts`, no external dependency).
defaultVendorsPorts.renderer.purchaseOrderPdf = async input =>
  renderPurchaseOrderPdf(input.model as unknown as PoPdfModel);
// ------------------------------------------------------------------ part 21.4: the real QR tag sheet (8.5.4, `vendors.assets.qrsheet.ts`, A4_24 / A4_8)
defaultVendorsPorts.renderer.qrSheetPdf = async input => {
  record('renderer.qrSheetPdf', {
    societyId: input.societyId,
    layout: input.layout,
    count: input.tags.length,
  });
  return renderQrSheetPdf(input);
};
