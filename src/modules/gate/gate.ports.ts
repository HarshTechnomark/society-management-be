import type { Transaction } from 'sequelize';
import { addMinutes, now } from '../../lib/clock';
import type { Ctx } from '../../types/context';
import { placeholderFiles } from '../societies/societies.ports';
import { UnprocessableError } from '../../utils/errors';
import { ERR, FILE_PURPOSE } from './gate.constants';
import { appUrl } from '../auth/auth.apps';

/**
 * What module 17 needs from modules not built yet: 01 (files), 19 (guest parking, unknown vehicles), 20 (staff blacklist hook and guard attendance),
 * 21 (vendors), 24 (reports cache), 25 (resident app links) and 27 (guard console). Each port has a placeholder that behaves as the spec describes
 * and records its calls; the owner module replaces it at start-up with `setGatePorts({...})` (tests do the same). Same pattern as `helpdesk.ports.ts`.
 * Real modules are imported directly: 03 (access), 04 (entitlements), 05 (state), 08 (units, locations, settings), 09 (approvers, emergency
 * profiles, move and renovation passes), 11 (`invoices.createAdHoc`), 13 (`deposits.*`), 15 (`tickets.get`), 16 (`notify`, `emergency.startFromSos`).
 */

export type GateFileOwner =
  'visitor_entry' | 'delivery' | 'security_incident' | 'patrol_scan' | 'blacklist_entry';
export type GateFilePurpose = (typeof FILE_PURPOSE)[keyof typeof FILE_PURPOSE];

// ------------------------------------------------------------------ module 01 files (BR-17-24, BR-17-60, section 13)
export interface GateFilesPort {
  /** `files.service.link(ctx, fileIds, entityType, id, purpose)`: the caller's CLEAN, unlinked files of that purpose; else 422 FILE_NOT_LINKABLE. */
  link(
    ctx: Ctx,
    fileIds: number[],
    owner: GateFileOwner,
    ownerId: number,
    purpose: GateFilePurpose,
    t: Transaction,
  ): Promise<void>;
  /** `files.service.getDownloadUrl` after this module's own check; null when the file is gone (retention). */
  downloadUrl(fileId: number, ttlMinutes: number): Promise<{ url: string; expiresAt: Date } | null>;
  /** `files.service.deleteForRetention(systemCtx, fileId)`; deleting a deleted file is a no-op. */
  deleteForRetention(fileId: number): Promise<void>;
  list(owner: GateFileOwner, ownerId: number): number[];
}

// ------------------------------------------------------------------ module 19 parking
export interface ParkingPort {
  /** `guestParking.checkIn` when an entry reaches INSIDE with a vehicle and `guestParking` in the body. Errors are logged, never fail the gate. */
  guestCheckIn(
    ctx: Ctx,
    input: {
      visitorEntryId: number;
      hostUnitId: number | null;
      regNo: string;
      guestName: string;
      slotId?: number;
      hours?: number;
    },
    t: Transaction,
  ): Promise<void>;
  /** `guestParking.checkOut(ctx, visitorEntryId, t)` on exit, auto exit and admin exit (null result is fine). */
  guestCheckOut(ctx: Ctx, visitorEntryId: number, t: Transaction): Promise<void>;
  /** `parkingHooks.onUnknownVehicle` from `POST /gate/vehicles/unknown`. */
  onUnknownVehicle(
    ctx: Ctx,
    input: { regNo: string; visitorEntryId: number | null; photoFileIds: number[] },
    t: Transaction,
  ): Promise<void>;
}

// ------------------------------------------------------------------ module 20 staff
export interface StaffPort {
  /** `staffHooks.onBlacklistChanged(t, societyId, { mobile, entryId, active })` (8.15), except entries created by `blacklist.add`. */
  onBlacklistChanged(
    t: Transaction,
    societyId: number,
    input: { mobile: string | null; entryId: number; active: boolean },
  ): Promise<void>;
  /** `staffAttendance.recordGuardDuty` on shift login (IN) and end (OUT); errors logged only. */
  recordGuardDuty(
    ctx: Ctx,
    input: {
      userId: number;
      direction: 'IN' | 'OUT';
      at: Date;
      clientEventId: string | null;
      locationNodeId: number | null;
    },
    t: Transaction,
  ): Promise<void>;
}

// ------------------------------------------------------------------ module 21 vendors
export interface VendorsPort {
  /** Whether a user acts for an active vendor of the society (access card or key holder type VENDOR). Placeholder: no vendors. */
  isVendorUser(societyId: number, userId: number): Promise<boolean>;
}

// ------------------------------------------------------------------ module 24 reports cache
export interface ReportsCachePort {
  touch(societyId: number, area: 'gate'): void | Promise<void>;
}

// ------------------------------------------------------------------ module 25 resident app
export interface ResidentAppPort {
  /** The share link of a pass (8.10.3 `shareUrl`): `<RESIDENT_APP_URL or the my.* origin of APP_ORIGINS>/p/<qrToken>` (public page). */
  passShareUrl(qrToken: string): string;
}

// ------------------------------------------------------------------ module 27 guard console
export interface GateConsolePort {
  /** Called after a device is revoked so module 27 can mark its queued offline batches. Placeholder: records. */
  onDeviceRevoked(societyId: number, deviceId: number, t: Transaction): Promise<void>;
  /** Pending offline items reported by module 27 for the handover snapshot and the summary. Placeholder: 0. */
  pendingItems(societyId: number, deviceId: number): Promise<number>;
}

export interface GatePorts {
  files: GateFilesPort;
  parking: ParkingPort;
  staff: StaffPort;
  vendors: VendorsPort;
  reportsCache: ReportsCachePort;
  residentApp: ResidentAppPort;
  gateConsole: GateConsolePort;
}
export type GatePortName = keyof GatePorts;

export interface GatePortCall {
  fn: string;
  input: unknown;
  t?: Transaction;
}
/** Every call a placeholder received (tests assert the calls). */
export const gatePortCalls: GatePortCall[] = [];
const record = (fn: string, input: unknown, t?: Transaction) => {
  gatePortCalls.push({ fn, input, t });
};

/** `owner:ownerId` to file ids of the placeholder. */
export const placeholderGateLinks = new Map<string, number[]>();
const linkKey = (o: GateFileOwner, id: number) => `${o}:${id}`;
const notLinkable = (field: string) =>
  new UnprocessableError(ERR.fileNotLinkable, 'This file cannot be attached here', [
    { field, message: 'Upload the photo again' },
  ]);

export const defaultGatePorts: GatePorts = {
  files: {
    async link(ctx, fileIds, owner, ownerId, purpose, t) {
      record('files.link', { fileIds, owner, ownerId, purpose }, t);
      const societyId = ctx.society?.id;
      const key = linkKey(owner, ownerId);
      const current = placeholderGateLinks.get(key) ?? [];
      for (const fid of fileIds) {
        const f = placeholderFiles.get(fid);
        const elsewhere = [...placeholderGateLinks.entries()].some(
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
          throw notLinkable(fileIds.length > 1 ? 'fileIds' : 'photoFileId');
      }
      placeholderGateLinks.set(key, [...new Set([...current, ...fileIds])]);
    },
    async downloadUrl(fileId, ttlMinutes) {
      const f = placeholderFiles.get(fileId);
      if (!f || f.status !== 'CLEAN') return null;
      return { url: `/api/v1/dev/files/${fileId}`, expiresAt: addMinutes(now(), ttlMinutes) };
    },
    async deleteForRetention(fileId) {
      record('files.deleteForRetention', { fileId });
      const f = placeholderFiles.get(fileId);
      if (f) f.status = 'DELETED';
    },
    list: (owner, ownerId) => placeholderGateLinks.get(linkKey(owner, ownerId)) ?? [],
  },
  parking: {
    guestCheckIn: async (_ctx, input, t) => record('parking.guestCheckIn', input, t),
    guestCheckOut: async (_ctx, visitorEntryId, t) => record('parking.guestCheckOut', { visitorEntryId }, t),
    onUnknownVehicle: async (_ctx, input, t) => record('parking.onUnknownVehicle', input, t),
  },
  staff: {
    onBlacklistChanged: async (t, societyId, input) =>
      record('staff.onBlacklistChanged', { societyId, ...input }, t),
    recordGuardDuty: async (_ctx, input, t) => record('staff.recordGuardDuty', input, t),
  },
  vendors: { isVendorUser: async () => false },
  reportsCache: { touch: (societyId, area) => record('reports.touch', { societyId, area }) },
  // module 25: the public pass page of the resident app, same origin rule as modules 22/23 (read at call time)
  residentApp: {
    passShareUrl: token =>
      `${(process.env.RESIDENT_APP_URL || appUrl('RESIDENT', '')).replace(/\/+$/, '')}/p/${encodeURIComponent(token)}`,
  },
  gateConsole: {
    onDeviceRevoked: async (societyId, deviceId, t) =>
      record('gateConsole.onDeviceRevoked', { societyId, deviceId }, t),
    pendingItems: async () => 0,
  },
};

let current: GatePorts = defaultGatePorts;
const replaced = new Set<GatePortName>();
export const gatePorts = (): GatePorts => current;

/** Replace some ports (the owner module at start-up, or tests). Pass nothing to restore the placeholders. */
export function setGatePorts(p?: { [K in keyof GatePorts]?: Partial<GatePorts[K]> }): void {
  if (!p) {
    current = defaultGatePorts;
    replaced.clear();
    gatePortCalls.length = 0;
    placeholderGateLinks.clear();
    return;
  }
  const next = { ...current } as Record<string, unknown>;
  for (const [k, v] of Object.entries(p)) {
    next[k] = { ...(current as unknown as Record<string, object>)[k], ...v };
    replaced.add(k as GatePortName);
  }
  current = next as unknown as GatePorts;
}

/** Ports whose placeholder is not allowed in production (module 01 files: photos must really be stored and purged). */
export const PRODUCTION_REQUIRED_PORTS: readonly GatePortName[] = ['files'];
export const fakePortsInUse = (): GatePortName[] => PRODUCTION_REQUIRED_PORTS.filter(n => !replaced.has(n));
export function assertGatePortsReady(nodeEnv: string | undefined = process.env.NODE_ENV): void {
  if (nodeEnv !== 'production') return;
  const fakes = fakePortsInUse();
  if (fakes.length)
    throw new Error(`Gate ports still use the placeholder in production: ${fakes.join(', ')}`);
}
