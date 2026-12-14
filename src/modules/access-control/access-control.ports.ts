import type { Transaction } from 'sequelize';
import { SocietyMember } from '../../models';
import type { Invitation } from '../../models/invitation.model';
import { type AppError, ForbiddenError, PaymentRequiredError } from '../../utils/errors';
import { supportPermissions } from './access-control.access';
import type { Ctx } from '../../types/context';
import type { ActiveSupportGrant, LimitKey, UnitLink } from './access-control.types';

/**
 * Ports module 03 consumes from other modules (section 8.21). Each default is a small placeholder that behaves as the spec
 * describes until the owning module exists; the owner calls `setAccessPorts({...})` at start-up (tests do the same).
 */
export interface AccessPorts {
  /** Module 04. `consumeLimit` throws `402 USAGE_LIMIT_EXCEEDED`. */
  entitlements: {
    /** `societyId` is required when `ctx.society` is not set (system contexts). */
    consumeLimit(
      ctx: Ctx,
      key: LimitKey,
      amount: number,
      opts: { transaction: Transaction; societyId?: number },
    ): Promise<void>;
    releaseLimit(
      ctx: Ctx,
      key: LimitKey,
      amount: number,
      opts: { transaction: Transaction; societyId?: number },
    ): Promise<void>;
    /** `limit` null means unlimited; `used` is the current consumption. */
    getLimit(societyId: number, key: LimitKey): Promise<{ limit: number | null; used: number }>;
    planKeyFor(societyId: number): Promise<string>;
  };
  /** Module 05. */
  support: {
    /** May throw (module 05: `403 SUPPORT_ACCESS_EXPIRED` when the session's grant has ended). */
    getActiveGrant(platformUserId: number, societyId: number): Promise<ActiveSupportGrant | null>;
    /** Permissions under a grant (BR-03-19; module 05 section 6.4 replaces the placeholder). */
    permissionsFor(societyId: number, scope: ActiveSupportGrant['scope']): Promise<string[]>;
    /** Route checks under a grant: read-only scope, `noSupportAccess` routes. Returns the error to send, or null. */
    checkRequest(input: {
      grant: ActiveSupportGrant;
      method: string;
      policy?: { noSupportAccess?: boolean };
    }): AppError | null;
    /** Called when a request under a grant finishes (module 05 read log, request and write counters). */
    onRequest(input: {
      grant: ActiveSupportGrant;
      societyId: number;
      userId: number;
      method: string;
      route: string;
      statusCode: number;
    }): void;
  };
  /** Module 09. Links with `toDate` NULL or today or later, resident ACTIVE. */
  residents: {
    getActiveUnitLinks(societyId: number, userId: number): Promise<UnitLink[]>;
    /** Module 09 calls back into `onResidentInvitationAccepted` when an invitation carries a `residentId`. */
    onResidentInvitationAccepted(tx: Transaction, invitation: Invitation, userId: number): Promise<void>;
    /** Module 08 unit labels for the member drawer. */
    getUnitLabels(societyId: number, unitIds: number[]): Promise<Record<number, string>>;
  };
  /** Module 14. */
  approvals: {
    onMemberEnded(ctx: Ctx, societyId: number, userId: number, tx: Transaction): Promise<void>;
  };
  /** Module 22 `governanceHooks.onMemberEnded` (removes the user from custom invitee lists of future meetings; keeps history). */
  governance: {
    onMemberEnded(societyId: number, userId: number, tx: Transaction): Promise<void>;
  };
  /** Module 23 (BR-23-71): compliance items stop being owned or backed up by the ended member; the Secretary is told. */
  documents: {
    onMemberEnded(societyId: number, userId: number, tx: Transaction): Promise<void>;
  };
  /** Module 26 `communityHooks.onMemberEnded` (8.24): memberships LEFT, RSVPs cancelled, listings expired, items closed, blocks lifted. */
  community: {
    onMemberEnded(societyId: number, userId: number, tx: Transaction): Promise<void>;
  };
  /** Module 01 file service: stores an export and returns a short-lived download link. */
  files: {
    storeExport(
      ctx: Ctx,
      input: { name: string; contentType: string; content: string },
    ): Promise<{ fileId: number; downloadUrl: string; expiresAt: Date }>;
  };
}

const noop = async () => {};
const exports_ = new Map<number, { name: string; contentType: string; content: string; expiresAt: Date }>();
// Clock-based outside tests (as `fileSeq` in societies.ports.ts), so a restart or a second process never reuses an id.
let exportSeq = process.env.NODE_ENV === 'test' ? 0 : Date.now() * 1000;
/** Placeholder file store for exports (memory); `dev.routes.ts` serves it outside production. */
export const placeholderExports = exports_;

export const defaultAccessPorts: AccessPorts = {
  entitlements: {
    consumeLimit: noop,
    releaseLimit: noop,
    getLimit: async (societyId, key) => ({
      limit: null,
      used:
        key === 'limit.admin_seats'
          ? await SocietyMember.count({
              where: { societyId, status: ['ACTIVE', 'SUSPENDED'] },
              include: [
                { association: 'Role', where: { consumesSeat: true }, attributes: [], required: true },
              ],
            })
          : 0,
    }),
    planKeyFor: async () => 'STANDARD',
  },
  support: {
    getActiveGrant: async () => null,
    permissionsFor: (societyId, scope) => supportPermissions(societyId, scope),
    checkRequest: ({ grant, method }) =>
      grant.scope === 'READ_ONLY' && !['GET', 'HEAD'].includes(method)
        ? new ForbiddenError(
            'SUPPORT_GRANT_READ_ONLY',
            'This support access is read only. Writes are blocked.',
          )
        : null,
    onRequest: () => undefined,
  },
  residents: {
    getActiveUnitLinks: async () => [],
    onResidentInvitationAccepted: noop,
    getUnitLabels: async () => ({}),
  },
  approvals: { onMemberEnded: noop },
  governance: { onMemberEnded: noop },
  documents: { onMemberEnded: noop },
  community: { onMemberEnded: noop },
  files: {
    storeExport: async (_ctx, input) => {
      const fileId = ++exportSeq;
      const expiresAt = new Date(Date.now() + 15 * 60_000);
      exports_.set(fileId, { ...input, expiresAt });
      return { fileId, downloadUrl: `/api/v1/dev/exports/${fileId}`, expiresAt };
    },
  },
};

let current: AccessPorts = defaultAccessPorts;
export const accessPorts = (): AccessPorts => current;

/** Replace some ports (module start-up, or tests). Pass nothing to restore the placeholders. */
export function setAccessPorts(p?: { [K in keyof AccessPorts]?: Partial<AccessPorts[K]> }): void {
  if (!p) {
    current = defaultAccessPorts;
    return;
  }
  const next: any = { ...current };
  for (const [k, v] of Object.entries(p)) next[k] = { ...(current as any)[k], ...v };
  current = next as AccessPorts;
}

/** `402 USAGE_LIMIT_EXCEEDED` with the limit name (helper for fakes and the real module 04). */
export const usageLimitExceeded = (key: LimitKey) =>
  new PaymentRequiredError('USAGE_LIMIT_EXCEEDED', `Plan limit reached (${key})`);
