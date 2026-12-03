import { Op, type Transaction } from 'sequelize';
import { addMinutes, now } from '../../lib/clock';
import { Invoice } from '../../models';
import type { Ctx, SystemCtx } from '../../types/context';
import { UnprocessableError } from '../../utils/errors';
import { invoices, unitLedger } from '../billing/billing.public';
import type { CreateAdHocInput } from '../billing/billing.public';
import { accessCards, guards, visitorEntries } from '../gate/gate.public';
import { nextPlaceholderFileId, placeholderFiles } from '../societies/societies.ports';
import { ERR, FILE_PURPOSE } from './parking.constants';

/**
 * What module 19 needs from other modules, behind one seam so tests can replace a call (same pattern as `amenities.ports.ts`, `gate.ports.ts`).
 *
 * - `money` (module 11, BUILT): the REAL `invoices.createAdHoc` (heads `PARKING`, `EV_CHARGING`; throws `CHARGE_HEAD_NOT_FOUND`,
 *   `CHARGE_HEAD_ARCHIVED`, `NO_BILL_TO` which roll the parking write back, BR-19-21), `unitLedger.balance` (BR-19-52 dues) and a read of the
 *   invoices raised for one `refType`/`refId` (8.6 detail; module 11 has no public lister, so this reads `invoices` read-only).
 * - `gate` (module 17, BUILT): the REAL `visitorEntries.get`, `accessCards.isUidInUse`, `guards.onDutyUserIds` (spec 17 item 6).
 * - `files` (module 01 NEW purposes `VEHICLE_DOCUMENT`, `PARKING_RECORD`): placeholder over the module 05 memory store (`placeholderFiles`), as
 *   modules 17 and 18 do; the owner replaces it at start-up. `storeSystemFile` keeps the lottery result JSON (BR-19-57).
 * - `meters` (module 21, NOT BUILT): stub; `get` returns null (so any `evMeterId` is `422 EV_METER_INVALID`, BR-19-6) and
 *   `consumptionForPeriod` returns null (no EV bill, `parking.ev_reading_missing`, BR-19-22).
 * - `ruleViolations` (module 23, NOT BUILT): stub `create` returns `{ id }` and records the call (T19-27).
 * - `reportsCache` (module 24, NOT BUILT): records `touch(societyId, 'parking')` (T19-42).
 * Modules 03, 04, 05, 08, 09 and 16 are imported directly where needed (built, no seam). Module 14 (approvals) and module 18 (amenities) are not
 * called by this module: the draw confirmation is maker-checker of module 03 (`assertMakerChecker`), and bookable EV chargers are amenities.
 */
type AnyCtx = Ctx | SystemCtx;
export type ParkingFileOwner = 'slot_allotment' | 'vehicle' | 'parking_violation' | 'parking_draw';
export type ParkingFilePurpose = (typeof FILE_PURPOSE)[keyof typeof FILE_PURPOSE];

// ------------------------------------------------------------------ module 11 (BR-19-19 … BR-19-22, BR-19-33, BR-19-37, BR-19-52)
export interface ParkingMoneyPort {
  /** `invoices.createAdHoc(ctx, { unitId, chargeHeadKey, amountPaise, refType, refId, dueDate }, t)` → `{ invoiceId, invoiceNo, totalPaise }`. */
  createAdHoc(
    ctx: AnyCtx,
    input: CreateAdHocInput,
    t: Transaction,
  ): Promise<{ invoiceId: number; invoiceNo: string; totalPaise: number }>;
  /** `unitLedger.balance` (positive = the flat owes). */
  ledgerBalance(societyId: number, unitId: number, t?: Transaction): Promise<number>;
  /** Invoices raised for `refType`/`refId`, newest first (8.6 detail, last 12). */
  invoicesFor(
    societyId: number,
    refType: string,
    refIds: number[],
    limit: number,
  ): Promise<{ invoiceId: number; invoiceNo: string; totalPaise: number; status: string; refId: number }[]>;
}

// ------------------------------------------------------------------ module 17 (BR-19-32, BR-19-36, notifications to guards)
export interface ParkingGatePort {
  /** `visitorEntries.get(societyId, id)`: null when unknown or of another society. */
  visitorEntry(
    societyId: number,
    id: number,
  ): Promise<{
    id: number;
    status: string;
    unitId: number | null;
    vehicleNumber: string | null;
    visitorName: string;
  } | null>;
  /** `accessCards.isUidInUse(societyId, uid)` (BR-19-36 `TAG_UID_IN_USE`). */
  isUidInUse(societyId: number, uid: string): Promise<boolean>;
  /** `guards.onDutyUserIds(societyId)` (section 10 "on-duty guards"). */
  onDutyUserIds(societyId: number): Promise<number[]>;
}

// ------------------------------------------------------------------ module 01 files (BR-19-28, BR-19-40, BR-19-57, BR-19-65)
export interface ParkingFilesPort {
  /** `files.service.link(ctx, fileIds, entityType, id, purpose)`: CLEAN, unlinked files of the caller with that purpose; else `422 FILE_NOT_LINKABLE`. */
  link(
    ctx: Ctx,
    fileIds: number[],
    owner: ParkingFileOwner,
    ownerId: number,
    purpose: ParkingFilePurpose,
    t: Transaction,
  ): Promise<void>;
  /** `files.service.getDownloadUrl(ctx, fileId, { disposition: 'inline' })` after this module's own access check; null when the file is gone. */
  downloadUrl(fileId: number, ttlMinutes: number): Promise<{ url: string; expiresAt: Date } | null>;
  /** `files.service.storeSystemFile(societyId, 'PARKING_RECORD', stream, name, userId)` (lottery result JSON). */
  storeSystemFile(input: {
    societyId: number;
    name: string;
    content: Buffer;
    contentType: string;
    ownerUserId: number | null;
  }): Promise<{ fileId: number }>;
  /** `files.service.deleteForRetention(systemCtx, fileId)` (BR-19-65); deleting a deleted file is a no-op. */
  deleteForRetention(fileId: number): Promise<void>;
  list(owner: ParkingFileOwner, ownerId: number): number[];
}

// ------------------------------------------------------------------ module 21 meters (BR-19-6, BR-19-22)
export interface MetersPort {
  get(societyId: number, meterId: number): Promise<{ id: number; meterType: string } | null>;
  consumptionForPeriod(
    societyId: number,
    meterId: number,
    periodStart: string,
    periodEnd: string,
  ): Promise<{ quantityMilli: bigint; readingIds: number[]; isEstimated: boolean } | null>;
}

// ------------------------------------------------------------------ module 23 rule violations (BR-19-50)
export interface RuleViolationsPort {
  create(
    ctx: Ctx,
    input: {
      unitId: number;
      ruleKey: 'PARKING';
      description: string;
      finePaise: number;
      refType: 'parking_violation';
      refId: number;
    },
    t: Transaction,
  ): Promise<{ id: number }>;
}

// ------------------------------------------------------------------ module 24 reports cache (9.4)
export interface ReportsCachePort {
  touch(societyId: number, area: 'parking'): void | Promise<void>;
}

export interface ParkingPorts {
  money: ParkingMoneyPort;
  gate: ParkingGatePort;
  files: ParkingFilesPort;
  meters: MetersPort;
  ruleViolations: RuleViolationsPort;
  reportsCache: ReportsCachePort;
}
export type ParkingPortName = keyof ParkingPorts;

export interface ParkingPortCall {
  fn: string;
  input: unknown;
  t?: Transaction;
}
/** Every call a placeholder or stub received (tests assert the calls and that they ran in the caller's transaction). */
export const parkingPortCalls: ParkingPortCall[] = [];
const record = (fn: string, input: unknown, t?: Transaction) => {
  parkingPortCalls.push({ fn, input, t });
};

/** `owner:ownerId` → file ids of the placeholder. */
export const placeholderParkingLinks = new Map<string, number[]>();
const linkKey = (o: ParkingFileOwner, id: number) => `${o}:${id}`;
let ruleViolationSeq = 7700;

export const realMoney: ParkingMoneyPort = {
  createAdHoc: (ctx, input, t) => invoices.createAdHoc(ctx, input, t),
  ledgerBalance: (societyId, unitId, t) => unitLedger.balance(societyId, unitId, t),
  async invoicesFor(societyId, refType, refIds, limit) {
    if (!refIds.length) return [];
    const rows = await Invoice.findAll({
      where: { societyId, refType, refId: { [Op.in]: refIds } },
      attributes: ['id', 'invoiceNo', 'totalPaise', 'status', 'refId'],
      order: [['id', 'DESC']],
      limit,
    });
    return rows.map(r => ({
      invoiceId: r.id!,
      invoiceNo: r.invoiceNo,
      totalPaise: Number(r.totalPaise),
      status: r.status,
      refId: Number(r.refId),
    }));
  },
};

export const realGate: ParkingGatePort = {
  visitorEntry: (societyId, id) => visitorEntries.get(societyId, id),
  isUidInUse: (societyId, uid) => accessCards.isUidInUse(societyId, uid),
  onDutyUserIds: societyId => guards.onDutyUserIds(societyId),
};

export const defaultParkingPorts: ParkingPorts = {
  money: realMoney,
  gate: realGate,
  files: {
    async link(ctx, fileIds, owner, ownerId, purpose, t) {
      record('files.link', { fileIds, owner, ownerId, purpose }, t);
      const societyId = ctx.society?.id;
      const key = linkKey(owner, ownerId);
      const current = placeholderParkingLinks.get(key) ?? [];
      for (const fid of fileIds) {
        const f = placeholderFiles.get(fid);
        const elsewhere = [...placeholderParkingLinks.entries()].some(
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
              field: owner === 'parking_violation' ? 'photoFileIds' : 'fileId',
              message: 'Upload the file again',
            },
          ]);
      }
      placeholderParkingLinks.set(key, [...new Set([...current, ...fileIds])]);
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
        purpose: FILE_PURPOSE.record,
        name: input.name,
        contentType: input.contentType,
        content: input.content,
        ownerUserId: input.ownerUserId,
        status: 'CLEAN',
      } as never);
      record('files.storeSystemFile', { societyId: input.societyId, name: input.name, fileId });
      return { fileId };
    },
    async deleteForRetention(fileId) {
      record('files.deleteForRetention', { fileId });
      const f = placeholderFiles.get(fileId);
      if (f) f.status = 'DELETED';
    },
    list: (owner, ownerId) => placeholderParkingLinks.get(linkKey(owner, ownerId)) ?? [],
  },
  meters: {
    get: async (societyId, meterId) => {
      record('meters.get', { societyId, meterId });
      return null;
    },
    consumptionForPeriod: async (societyId, meterId, periodStart, periodEnd) => {
      record('meters.consumptionForPeriod', { societyId, meterId, periodStart, periodEnd });
      return null;
    },
  },
  ruleViolations: {
    create: async (_ctx, input, t) => {
      record('ruleViolations.create', input, t);
      return { id: ++ruleViolationSeq };
    },
  },
  reportsCache: { touch: (societyId, area) => record('reports.touch', { societyId, area }) },
};

let current: ParkingPorts = defaultParkingPorts;
const replaced = new Set<ParkingPortName>();
export const parkingPorts = (): ParkingPorts => current;

/** Replace some functions of some ports (the owner module at start-up, or tests). Pass nothing to restore the defaults. */
export function setParkingPorts(p?: { [K in keyof ParkingPorts]?: Partial<ParkingPorts[K]> }): void {
  if (!p) {
    current = defaultParkingPorts;
    replaced.clear();
    parkingPortCalls.length = 0;
    placeholderParkingLinks.clear();
    return;
  }
  const next = { ...current } as Record<string, unknown>;
  for (const [k, v] of Object.entries(p)) {
    next[k] = { ...(current as unknown as Record<string, object>)[k], ...v };
    replaced.add(k as ParkingPortName);
  }
  current = next as unknown as ParkingPorts;
}

/**
 * Placeholders not allowed in production: module 01 files (documents and photos must really be stored). Modules 21, 23 and 24 are stubs by
 * design until they are built (the spec's section 16 step 5), so they are not listed.
 */
export const PRODUCTION_REQUIRED_PORTS: readonly ParkingPortName[] = ['files'];
export const fakePortsInUse = (): ParkingPortName[] =>
  PRODUCTION_REQUIRED_PORTS.filter(n => !replaced.has(n));
export function assertParkingPortsReady(nodeEnv: string | undefined = process.env.NODE_ENV): void {
  if (nodeEnv !== 'production') return;
  const fakes = fakePortsInUse();
  if (fakes.length)
    throw new Error(`Parking ports still use the placeholder in production: ${fakes.join(', ')}`);
}
