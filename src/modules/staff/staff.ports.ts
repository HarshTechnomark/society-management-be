import { Op, type Transaction } from 'sequelize';
import { addMinutes, now } from '../../lib/clock';
import { Invitation, SocietyMember } from '../../models';
import type { Ctx } from '../../types/context';
import { UnprocessableError } from '../../utils/errors';
import { createInvitation, endMember } from '../access-control/access-control.public';
import { blacklist } from '../gate/gate.public';
import { nextPlaceholderFileId, placeholderFiles } from '../societies/societies.ports';
import {
  ERR,
  FILE_PURPOSE,
  STAFF_DOCUMENT_MAX_BYTES,
  STAFF_DOCUMENT_TYPES,
  type LoginRoleKey,
  type PersonType,
  type StaffFilePurpose,
} from './staff.constants';

/**
 * What module 20 needs from other modules, behind one seam so tests can replace a call (same pattern as `parking.ports.ts`).
 *
 * - `blacklist` (module 17, BUILT): the REAL `blacklist.check`, `blacklist.add` (needs a mobile; never calls back `onBlacklistChanged`) and
 *   `blacklist.lift` (BR-20-24, BR-20-27, BR-20-53).
 * - `vendors` (module 21, NOT BUILT): stub `get` returns null, so `employerType = 'AGENCY'` is refused with `404 VENDOR_NOT_FOUND` (BR-20-5,
 *   section 16). Module 21 replaces it with `setStaffPorts({ vendors: { get } })` and calls `staffHooks.onVendorBlocked`.
 * - `memberships` (module 03, BUILT): `loginStatus` reads `society_members` (ACTIVE / SUSPENDED) and PENDING `invitations` read-only in one
 *   batch (8.2 `login.status`; `authAccess.listMemberships` lists no invitations and takes one user); `invite` calls `createInvitation` with a
 *   SystemCtx acting for the caller (BR-20-10); `end` calls `endMember` (BR-20-11).
 * - `files` (module 01 purposes `STAFF_DOCUMENT` NEW, `USER_PHOTO`, `EXPORT_FILE`): placeholder over the module 05 memory store
 *   (`placeholderFiles`), as modules 17 to 19 do; the owner replaces it at start-up.
 * - `reportsCache` (module 24, NOT BUILT): records `touch(societyId, 'staff')` (T20-49).
 * Modules 04, 05, 08, 09 and 16 are imported directly where needed (built, no seam).
 */
export type StaffFileOwner = 'society_staff' | 'domestic_help' | 'staff_verification';

// ------------------------------------------------------------------ module 17 (BR-20-24, 27, 53)
export interface StaffBlacklistPort {
  check(
    societyId: number,
    input: { mobile?: string; personType?: PersonType; personId?: number },
  ): Promise<{ entryId: number; reason: string } | null>;
  add(
    ctx: Ctx,
    input: { personType: PersonType; personId: number; name: string; mobile: string; reason: string },
    t: Transaction,
  ): Promise<{ entryId: number }>;
  lift(ctx: Ctx, entryId: number, reason: string, t: Transaction): Promise<void>;
}

// ------------------------------------------------------------------ module 21 (BR-20-5)
export interface StaffVendorsPort {
  get(societyId: number, vendorId: number): Promise<{ id: number; name: string; status: string } | null>;
}

// ------------------------------------------------------------------ module 03 (BR-20-10, 11, 12; 8.2 login)
export type LoginStatus = 'ACTIVE' | 'SUSPENDED' | 'INVITED';
export interface StaffMembershipsPort {
  /** Per user id: the membership in this society (`ACTIVE` / `SUSPENDED` with `memberId`), else a PENDING invitation (`INVITED`), else absent. */
  loginStatus(
    societyId: number,
    userIds: number[],
    t?: Transaction,
  ): Promise<Map<number, { status: LoginStatus; memberId: number | null; invitationId: number | null }>>;
  invite(
    ctx: Ctx,
    input: {
      societyId: number;
      name: string;
      mobile: string;
      email?: string;
      roleKey: LoginRoleKey;
      locationLabel?: string;
    },
    t: Transaction,
  ): Promise<{ id: number; invitedUserId: number; status: string; expiresAt: Date }>;
  end(ctx: Ctx, memberId: number, reason: string, t: Transaction): Promise<void>;
}

// ------------------------------------------------------------------ module 01 files (BR-20-49, 58; 8.17 export)
export interface StaffFilesPort {
  /** `files.service.link(ctx, fileIds, entityType, id, purpose)`: CLEAN files of the society with that purpose; else `422 FILE_NOT_LINKABLE`. */
  link(
    ctx: Ctx,
    fileIds: number[],
    owner: StaffFileOwner,
    ownerId: number,
    purpose: StaffFilePurpose,
    t: Transaction,
  ): Promise<void>;
  /** `files.service.getDownloadUrl` after this module's own access check; null when the file is gone or not CLEAN (`409 FILE_NOT_READY`). */
  downloadUrl(
    fileId: number,
    ttlMinutes: number,
    disposition?: 'inline' | 'attachment',
  ): Promise<{ url: string; expiresAt: Date } | null>;
  /** `files.service.storeSystemFile(societyId, 'EXPORT_FILE', …)` (8.17 export). */
  storeExport(input: {
    societyId: number;
    name: string;
    content: Buffer;
    contentType: string;
    ownerUserId: number | null;
  }): Promise<{ fileId: number }>;
  /** `files.service.deleteForRetention(systemCtx, fileId)` (BR-20-58, purge); deleting a deleted file is a no-op. */
  deleteForRetention(fileId: number): Promise<void>;
  list(owner: StaffFileOwner, ownerId: number): number[];
}

// ------------------------------------------------------------------ module 24 (8.26)
export interface StaffReportsCachePort {
  touch(societyId: number, area: 'staff'): void | Promise<void>;
}

export interface StaffPorts {
  blacklist: StaffBlacklistPort;
  vendors: StaffVendorsPort;
  memberships: StaffMembershipsPort;
  files: StaffFilesPort;
  reportsCache: StaffReportsCachePort;
}
export type StaffPortName = keyof StaffPorts;

export interface StaffPortCall {
  fn: string;
  input: unknown;
  t?: Transaction;
}
/** Every call a placeholder or stub received (tests assert the calls and that they ran in the caller's transaction). */
export const staffPortCalls: StaffPortCall[] = [];
const record = (fn: string, input: unknown, t?: Transaction) => {
  staffPortCalls.push({ fn, input, t });
};

/** `owner:ownerId` → file ids of the placeholder. */
export const placeholderStaffLinks = new Map<string, number[]>();
const linkKey = (o: StaffFileOwner, id: number) => `${o}:${id}`;

/** BR-20-10: a SystemCtx acting for the caller (no user, so module 03's BR-03-5 grant check and seat check do not apply). */
export const systemCtxFor = (ctx: Ctx): Ctx => ({ ...ctx, user: undefined, actorRoleKey: 'system' });

export const realBlacklist: StaffBlacklistPort = {
  check: (societyId, input) => blacklist.check(societyId, input),
  add: (ctx, input, t) => blacklist.add(ctx, input, t),
  lift: (ctx, entryId, reason, t) => blacklist.lift(ctx, entryId, reason, t),
};

export const realMemberships: StaffMembershipsPort = {
  async loginStatus(societyId, userIds, t) {
    const out = new Map<
      number,
      { status: LoginStatus; memberId: number | null; invitationId: number | null }
    >();
    const ids = [...new Set(userIds.filter(Boolean))];
    if (!ids.length) return out;
    const members = await SocietyMember.findAll({
      where: { societyId, userId: { [Op.in]: ids }, status: { [Op.in]: ['ACTIVE', 'SUSPENDED'] } },
      attributes: ['id', 'userId', 'status'],
      transaction: t,
    });
    for (const m of members)
      out.set(m.userId, { status: m.status as LoginStatus, memberId: m.id ?? null, invitationId: null });
    const pending = await Invitation.findAll({
      where: {
        societyId,
        invitedUserId: { [Op.in]: ids.filter(id => !out.has(id)) },
        status: 'PENDING',
        expiresAt: { [Op.gt]: now() },
      },
      attributes: ['id', 'invitedUserId'],
      transaction: t,
    });
    for (const i of pending)
      out.set(i.invitedUserId, { status: 'INVITED', memberId: null, invitationId: i.id ?? null });
    return out;
  },
  async invite(ctx, input, t) {
    const inv = await createInvitation(systemCtxFor(ctx), input, t);
    return { id: inv.id!, invitedUserId: inv.invitedUserId, status: inv.status, expiresAt: inv.expiresAt };
  },
  async end(ctx, memberId, reason, t) {
    await endMember(ctx, memberId, reason, t);
  },
};

export const defaultStaffPorts: StaffPorts = {
  blacklist: realBlacklist,
  vendors: {
    get: async (societyId, vendorId) => {
      record('vendors.get', { societyId, vendorId });
      return null;
    },
  },
  memberships: realMemberships,
  files: {
    async link(ctx, fileIds, owner, ownerId, purpose, t) {
      record('files.link', { fileIds, owner, ownerId, purpose }, t);
      const societyId = ctx.society?.id;
      const key = linkKey(owner, ownerId);
      const current = placeholderStaffLinks.get(key) ?? [];
      for (const fid of fileIds) {
        const f = placeholderFiles.get(fid);
        const elsewhere = [...placeholderStaffLinks.entries()].some(
          ([k, ids]) => k !== key && ids.includes(fid),
        );
        // module 20 section 7.8: a STAFF_DOCUMENT is PDF, PNG, JPEG or WebP of at most 10 MB
        const badDoc =
          !!f &&
          purpose === FILE_PURPOSE.document &&
          (!(STAFF_DOCUMENT_TYPES as readonly string[]).includes(
            f.contentType.split(';')[0]!.trim().toLowerCase(),
          ) ||
            (f.content?.length ?? 0) > STAFF_DOCUMENT_MAX_BYTES);
        if (
          !f ||
          f.societyId !== societyId ||
          f.status !== 'CLEAN' ||
          f.purpose !== purpose ||
          elsewhere ||
          badDoc
        )
          throw new UnprocessableError(ERR.fileNotLinkable, 'This file cannot be attached here', [
            {
              field: purpose === FILE_PURPOSE.photo ? 'photoFileId' : 'documentFileId',
              message: 'Upload the file again',
            },
          ]);
      }
      placeholderStaffLinks.set(key, [...new Set([...current, ...fileIds])]);
    },
    async downloadUrl(fileId, ttlMinutes) {
      const f = placeholderFiles.get(fileId);
      if (!f || f.status !== 'CLEAN') return null;
      return { url: `/api/v1/dev/files/${fileId}`, expiresAt: addMinutes(now(), ttlMinutes) };
    },
    async storeExport(input) {
      const fileId = nextPlaceholderFileId();
      placeholderFiles.set(fileId, {
        fileId,
        societyId: input.societyId,
        purpose: FILE_PURPOSE.export,
        name: input.name,
        contentType: input.contentType,
        content: input.content,
        ownerUserId: input.ownerUserId,
        status: 'CLEAN',
      } as never);
      record('files.storeExport', { societyId: input.societyId, name: input.name, fileId });
      return { fileId };
    },
    async deleteForRetention(fileId) {
      record('files.deleteForRetention', { fileId });
      const f = placeholderFiles.get(fileId);
      if (f) f.status = 'DELETED';
    },
    list: (owner, ownerId) => placeholderStaffLinks.get(linkKey(owner, ownerId)) ?? [],
  },
  reportsCache: { touch: (societyId, area) => record('reports.touch', { societyId, area }) },
};

let current: StaffPorts = defaultStaffPorts;
const replaced = new Set<StaffPortName>();
export const staffPorts = (): StaffPorts => current;

/** Replace some functions of some ports (the owner module at start-up, or tests). Pass nothing to restore the defaults. */
export function setStaffPorts(p?: { [K in keyof StaffPorts]?: Partial<StaffPorts[K]> }): void {
  if (!p) {
    current = defaultStaffPorts;
    replaced.clear();
    staffPortCalls.length = 0;
    placeholderStaffLinks.clear();
    return;
  }
  const next = { ...current } as Record<string, unknown>;
  for (const [k, v] of Object.entries(p)) {
    next[k] = { ...(current as unknown as Record<string, object>)[k], ...v };
    replaced.add(k as StaffPortName);
  }
  current = next as unknown as StaffPorts;
}

/**
 * Placeholders not allowed in production: module 01 files (documents and photos must really be stored). Modules 21 and 24 are stubs by design
 * until they are built (section 16 step 6), so they are not listed.
 */
export const PRODUCTION_REQUIRED_PORTS: readonly StaffPortName[] = ['files'];
export const fakePortsInUse = (): StaffPortName[] => PRODUCTION_REQUIRED_PORTS.filter(n => !replaced.has(n));
export function assertStaffPortsReady(nodeEnv: string | undefined = process.env.NODE_ENV): void {
  if (nodeEnv !== 'production') return;
  const fakes = fakePortsInUse();
  if (fakes.length)
    throw new Error(`Staff ports still use the placeholder in production: ${fakes.join(', ')}`);
}
