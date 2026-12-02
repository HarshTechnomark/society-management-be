import type { Transaction } from 'sequelize';
import { addMinutes, now } from '../../lib/clock';
import type { Ctx, SystemCtx } from '../../types/context';
import { UnprocessableError } from '../../utils/errors';
import { deposits } from '../accounts/accounts.public';
import { invoices, unitLedger } from '../billing/billing.public';
import { payments } from '../payments/payments.public';
import { placeholderFiles } from '../societies/societies.ports';
import { ERR, FILE_PURPOSE } from './amenities.constants';

/**
 * What module 18 needs from other modules, behind one seam so tests can replace a call (same pattern as `gate.ports.ts`).
 *
 * - `money`: modules 11, 12 and 13 are BUILT, so the defaults are the REAL public APIs (`invoices.createAdHoc|get|creditBySource`,
 *   `unitLedger.balance`, `payments.createOrder|getOrder`, `deposits.request|requestRefund`). Tests swap one function (for example
 *   `createOrder` throwing `GATEWAY_NOT_CONFIGURED`) with `setAmenityPorts({ money: { createOrder } })`.
 * - `files` (module 01, NEW purposes `AMENITY_PHOTO`, `BOOKING_DAMAGE_PHOTO`), `reportsCache` (module 24) and `gateConsole` (module 27) are
 *   placeholders that behave as the spec says and record their calls; the owner module replaces them at start-up.
 * Modules 03, 04, 05, 08, 09, 14 and 16 are imported directly where needed (they are built and have no seam to swap).
 */
type AnyCtx = Ctx | SystemCtx;
export type AmenityFileOwner = 'amenity' | 'booking';
export type AmenityFilePurpose = (typeof FILE_PURPOSE)[keyof typeof FILE_PURPOSE];

// ------------------------------------------------------------------ modules 11, 12, 13 (BR-18-26 … BR-18-41)
export interface MoneyPort {
  /** Module 11 `invoices.createAdHoc` (BR-18-27, BR-18-39): heads `AMENITY_BOOKING`, `AMENITY_DAMAGE`. Throws `CHARGE_HEAD_ARCHIVED`, `NO_BILL_TO`, `GST_SETTINGS_INVALID`. */
  createAdHoc: typeof invoices.createAdHoc;
  /** Module 11 `invoices.get` (BR-18-28 payment sync: `outstandingPaise`, `status`). */
  getInvoice: typeof invoices.get;
  /** Module 11 `invoices.creditBySource` (BR-18-34): returns `{ noteId, noteNo, totalPaise }`; `totalPaise` is our `creditedPaise`. */
  creditBySource: typeof invoices.creditBySource;
  /** Module 11 `unitLedger.balance` (BR-18-31): positive = dues. */
  ledgerBalance: typeof unitLedger.balance;
  /** Module 12 `payments.createOrder` (BR-18-27): `sourceModule '18'`, `refType 'booking'`, `dedupeKey 'booking:<id>'`. */
  createOrder: typeof payments.createOrder;
  /** Module 12 `payments.getOrder` (BR-18-29 order status). */
  getOrder: typeof payments.getOrder;
  /** Module 13 `deposits.request` (kind `AMENITY`, refType `booking`): returns `{ depositId, invoiceId, paymentOrderId }`. */
  requestDeposit: typeof deposits.request;
  /** Module 13 `deposits.requestRefund` (BR-18-34 cancel unpaid with 0, BR-18-39 deduction, BR-18-40 settlement). */
  requestDepositRefund: typeof deposits.requestRefund;
}

// ------------------------------------------------------------------ module 01 files (8.2 cover photo, 8.16 damage photos)
export interface AmenityFilesPort {
  /** `files.service.link(ctx, fileIds, entityType, id, purpose)`: CLEAN, unlinked files of the caller with that purpose; else `422 FILE_NOT_LINKABLE`. */
  link(
    ctx: Ctx,
    fileIds: number[],
    owner: AmenityFileOwner,
    ownerId: number,
    purpose: AmenityFilePurpose,
    t: Transaction,
  ): Promise<void>;
  /** `files.service.getDownloadUrl` after this module's own access check; null when the file is gone. */
  downloadUrl(fileId: number, ttlMinutes: number): Promise<{ url: string; expiresAt: Date } | null>;
  list(owner: AmenityFileOwner, ownerId: number): number[];
}

// ------------------------------------------------------------------ module 24 reports cache (9.2)
export interface ReportsCachePort {
  touch(societyId: number, area: 'amenities'): void | Promise<void>;
}

// ------------------------------------------------------------------ module 27 guard console (8.21, 11.6)
export interface GateConsolePort {
  /** Tells module 27 a booking of today changed (its offline list refreshes). Placeholder: records. */
  bookingChanged(societyId: number, bookingId: number): void | Promise<void>;
}

export interface AmenityPorts {
  money: MoneyPort;
  files: AmenityFilesPort;
  reportsCache: ReportsCachePort;
  gateConsole: GateConsolePort;
}
export type AmenityPortName = keyof AmenityPorts;

export interface AmenityPortCall {
  fn: string;
  input: unknown;
  t?: Transaction;
}
/** Every call a placeholder received (tests assert the calls). */
export const amenityPortCalls: AmenityPortCall[] = [];
const record = (fn: string, input: unknown, t?: Transaction) => {
  amenityPortCalls.push({ fn, input, t });
};

/** `owner:ownerId` → file ids of the placeholder. */
export const placeholderAmenityLinks = new Map<string, number[]>();
const linkKey = (o: AmenityFileOwner, id: number) => `${o}:${id}`;

export const realMoney: MoneyPort = {
  createAdHoc: (ctx: AnyCtx, input, t) => invoices.createAdHoc(ctx, input, t),
  getInvoice: (societyId, invoiceId) => invoices.get(societyId, invoiceId),
  creditBySource: (ctx, invoiceId, input, t) => invoices.creditBySource(ctx, invoiceId, input, t),
  ledgerBalance: (societyId, unitId, t) => unitLedger.balance(societyId, unitId, t),
  createOrder: (ctx, input) => payments.createOrder(ctx, input),
  getOrder: (societyId, orderId) => payments.getOrder(societyId, orderId),
  requestDeposit: (ctx, input, t) => deposits.request(ctx, input, t),
  requestDepositRefund: (ctx, depositId, input, t) => deposits.requestRefund(ctx, depositId, input, t),
};

export const defaultAmenityPorts: AmenityPorts = {
  money: realMoney,
  files: {
    async link(ctx, fileIds, owner, ownerId, purpose, t) {
      record('files.link', { fileIds, owner, ownerId, purpose }, t);
      const societyId = ctx.society?.id;
      const key = linkKey(owner, ownerId);
      const current = placeholderAmenityLinks.get(key) ?? [];
      for (const fid of fileIds) {
        const f = placeholderFiles.get(fid);
        const elsewhere = [...placeholderAmenityLinks.entries()].some(
          ([k, ids]) => k !== key && ids.includes(fid),
        );
        if (
          !f ||
          f.societyId !== societyId ||
          f.status !== 'CLEAN' ||
          f.purpose !== purpose ||
          elsewhere ||
          (!current.includes(fid) && f.ownerUserId !== ctx.user?.id)
        )
          throw new UnprocessableError(ERR.fileNotLinkable, 'This file cannot be attached here', [
            {
              field: owner === 'amenity' ? 'coverPhotoFileId' : 'fileIds',
              message: 'Upload the photo again',
            },
          ]);
      }
      placeholderAmenityLinks.set(key, [...new Set([...current, ...fileIds])]);
    },
    async downloadUrl(fileId, ttlMinutes) {
      const f = placeholderFiles.get(fileId);
      if (!f || f.status !== 'CLEAN') return null;
      return { url: `/api/v1/dev/files/${fileId}`, expiresAt: addMinutes(now(), ttlMinutes) };
    },
    list: (owner, ownerId) => placeholderAmenityLinks.get(linkKey(owner, ownerId)) ?? [],
  },
  reportsCache: { touch: (societyId, area) => record('reports.touch', { societyId, area }) },
  gateConsole: {
    bookingChanged: (societyId, bookingId) => record('gateConsole.bookingChanged', { societyId, bookingId }),
  },
};

let current: AmenityPorts = defaultAmenityPorts;
const replaced = new Set<AmenityPortName>();
export const amenityPorts = (): AmenityPorts => current;

/** Replace some functions of some ports (the owner module at start-up, or tests). Pass nothing to restore the defaults. */
export function setAmenityPorts(p?: { [K in keyof AmenityPorts]?: Partial<AmenityPorts[K]> }): void {
  if (!p) {
    current = defaultAmenityPorts;
    replaced.clear();
    amenityPortCalls.length = 0;
    placeholderAmenityLinks.clear();
    return;
  }
  const next = { ...current } as Record<string, unknown>;
  for (const [k, v] of Object.entries(p)) {
    next[k] = { ...(current as unknown as Record<string, object>)[k], ...v };
    replaced.add(k as AmenityPortName);
  }
  current = next as unknown as AmenityPorts;
}

/** Placeholders not allowed in production (module 01 files: photos must really be stored). */
export const PRODUCTION_REQUIRED_PORTS: readonly AmenityPortName[] = ['files'];
export const fakePortsInUse = (): AmenityPortName[] =>
  PRODUCTION_REQUIRED_PORTS.filter(n => !replaced.has(n));
export function assertAmenityPortsReady(nodeEnv: string | undefined = process.env.NODE_ENV): void {
  if (nodeEnv !== 'production') return;
  const fakes = fakePortsInUse();
  if (fakes.length)
    throw new Error(`Amenity ports still use the placeholder in production: ${fakes.join(', ')}`);
}
