import { Society, User } from '../../models';
import { nowMs } from '../../lib/clock';
import { AppError, ForbiddenError, NotFoundError } from '../../utils/errors';
import { systemCtx, type Ctx } from '../../types/context';
import { stepUpMinutesFor } from '../auth/auth.sessions';
import { computeAccess, members, roles } from '../access-control/access-control.public';
import type { FeatureKey } from '../subscriptions/subscriptions.catalogue';
import {
  featureAllowed,
  featureNotInPlan,
  getEntitlements,
  type FeatureMode,
} from '../subscriptions/entitlements.service';
import { ERR, PERM, type ReportsEntitlement } from './reports.constants';
import { reportMeta, type ReportMeta } from './reports.registry';

/**
 * Part 24.4 shared checks for exports, saved reports and schedules: report lookup, the report's own rights (BR-24-11), plan keys, step-up
 * (BR-24-14), role and member lookups through module 03, and the system context a job uses to read "as" a member (BR-24-30).
 */
export const societyIdOf = (ctx: Ctx): number => ctx.society!.id;
export const userIdOf = (ctx: Ctx): number => ctx.user!.id;

/** `404 REPORT_NOT_FOUND` for an unknown key. */
export function metaOrThrow(reportKey: string): ReportMeta {
  const m = reportMeta(reportKey);
  if (!m) throw new NotFoundError(ERR.reportNotFound, 'Report not found');
  return m;
}
export const holdsAll = (
  perms: ReadonlySet<string> | readonly string[] | undefined,
  keys: readonly string[],
): boolean => {
  const has = (k: string) => (perms ? ('has' in perms ? perms.has(k) : perms.includes(k)) : false);
  return keys.every(has);
};
/** `403 PERMISSION_DENIED` unless the caller holds every `requires` permission of the report. */
export function assertReportRights(ctx: Ctx, meta: ReportMeta): void {
  if (!holdsAll(ctx.permissions, meta.requires))
    throw new ForbiddenError(ERR.permissionDenied, 'You do not have permission to use this report');
}
/** `402 FEATURE_NOT_IN_PLAN` for the first missing key (set key and source features of the report, plus `extra`). */
export async function assertPlan(
  societyId: number,
  keys: readonly (ReportsEntitlement | string)[],
  mode: FeatureMode = 'write',
): Promise<void> {
  const ent = await getEntitlements(societyId);
  for (const key of keys)
    if (!featureAllowed(ent, key, mode)) throw await featureNotInPlan(ent, key as FeatureKey);
}
export const reportPlanKeys = (meta: ReportMeta): string[] => [meta.setKey, ...meta.sourceFeatures];
/** Plan check without throwing (jobs). */
export async function planHas(societyId: number, keys: readonly string[]): Promise<boolean> {
  const ent = await getEntitlements(societyId);
  return keys.every(k => featureAllowed(ent, k, 'write'));
}

/** BR-24-14 step-up for `unmasked: true` (same rule as `requireRecentAuth`): `401 REAUTH_REQUIRED`. */
export async function assertRecentAuth(ctx: Ctx): Promise<void> {
  const s = ctx.session;
  if (!s) throw new AppError(401, 'UNAUTHENTICATED', 'Sign in to continue');
  const window = await stepUpMinutesFor(s.clientApp, s.activeSocietyId);
  if (s.amr.includes('PIN') || nowMs() - s.authTime.getTime() > window * 60_000)
    throw new AppError(401, ERR.reauthRequired, 'Confirm it is you to continue');
}

/** True when the role key exists in the society (module 03). */
export async function roleExists(societyId: number, roleKey: string): Promise<boolean> {
  try {
    await roles.getPermissionKeys(societyId, roleKey);
    return true;
  } catch {
    return false;
  }
}

/** Effective permissions of an ACTIVE member, or null when the user is not an active member. */
export async function activePermissions(societyId: number, userId: number): Promise<Set<string> | null> {
  const snap = await computeAccess(societyId, userId);
  if (snap.status !== 'ACTIVE') return null;
  return new Set(snap.permissions);
}
/** Active member user ids holding a role. */
export async function activeUsersOfRole(societyId: number, roleKey: string): Promise<number[]> {
  return (await members.listForSociety(societyId, { roleKeys: [roleKey], statuses: ['ACTIVE'] })).map(
    m => m.userId,
  );
}
/** Membership status of a user in the society (any status), or null when never a member. */
export async function membershipStatus(societyId: number, userId: number): Promise<string | null> {
  const rows = await members.listForSociety(societyId, {
    userIds: [userId],
    statuses: ['ACTIVE', 'SUSPENDED', 'ENDED'],
  });
  if (!rows.length) return null;
  return rows.some(r => r.status === 'ACTIVE') ? 'ACTIVE' : String(rows[0]!.status);
}

/** Display names of users (owner names, USER recipients). */
export async function namesOf(ids: readonly number[]): Promise<Map<number, string | null>> {
  const uniq = [...new Set(ids)].filter(Boolean);
  if (!uniq.length) return new Map();
  const rows = await User.findAll({ where: { id: uniq }, attributes: ['id', 'name'], paranoid: false });
  return new Map(rows.map(u => [Number(u.id), u.name ?? null]));
}

/**
 * A context that reads as `userId` in the society (export jobs, scheduled runs: "the creator's report scope", BR-24-30). Null when the
 * user is no longer an active member.
 */
export async function memberCtx(societyId: number, userId: number, requestId = 'job'): Promise<Ctx | null> {
  const [society, perms, names, snap] = await Promise.all([
    Society.findByPk(societyId, { attributes: ['id', 'name', 'status', 'timezone'] }),
    activePermissions(societyId, userId),
    namesOf([userId]),
    computeAccess(societyId, userId),
  ]);
  if (!society || !perms) return null;
  const ent = await getEntitlements(societyId);
  return {
    ...systemCtx(requestId),
    user: {
      id: userId,
      name: names.get(userId) ?? null,
      mobile: null,
      email: null,
      platformRoleId: null,
      status: 'ACTIVE',
    },
    society: {
      id: societyId,
      name: society.name,
      status: String(society.status),
      timezone: society.timezone || 'Asia/Kolkata',
      planKey: String(ent.planCode ?? ''),
    },
    membership: snap.roleKey
      ? {
          id: snap.memberId!,
          roleId: snap.roleId!,
          roleKey: snap.roleKey,
          roleScope: snap.roleScope as never,
          status: 'ACTIVE',
          requiresMfa: snap.requiresMfa,
        }
      : undefined,
    permissions: perms,
    platformPermissions: new Set(),
    unitIds: [],
    unitLinks: [],
    actorRoleKey: snap.roleKey ?? 'system',
  };
}
export const canExport = (perms: ReadonlySet<string>, meta: ReportMeta): boolean =>
  perms.has(PERM.reportsExport) && holdsAll(perms, meta.requires);
export const canView = (perms: ReadonlySet<string>, meta: ReportMeta): boolean =>
  perms.has(PERM.reportsView) && holdsAll(perms, meta.requires);
