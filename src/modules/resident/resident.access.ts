import { computeAccess, authAccess } from '../access-control/access-control.public';
import { getSocietyInfo } from '../access-control/access-control.access';
import { entitlements, flags } from '../subscriptions/subscriptions.public';
import { settings } from '../society-setup/society-setup.public';
import type { FeatureKey as PlanFeatureKey } from '../subscriptions/subscriptions.catalogue';
import { systemCtx, type Ctx } from '../../types/context';
import { FEATURES, type FeatureKey, type Features } from './resident.constants';

/** One entitlement check in read mode; a failing lookup counts as off (the card / tab is hidden, never an error). */
export async function featureOn(societyId: number, key: string): Promise<boolean> {
  try {
    return await entitlements.isFeatureOn(societyId, key as PlanFeatureKey, 'read');
  } catch {
    return false;
  }
}

/** Setting read that never throws (unknown key or failure → undefined). */
export async function settingsOf(societyId: number, keys: string[]): Promise<Record<string, unknown>> {
  try {
    return await settings.getMany(societyId, keys as never);
  } catch {
    const out: Record<string, unknown> = {};
    for (const k of keys)
      try {
        out[k] = await settings.get(societyId, k as never);
      } catch {
        out[k] = undefined;
      }
    return out;
  }
}

/**
 * `app-config.features` (8.2): every key of `FEATURES` resolved for the society and the caller's permissions. Entitlements are memoised
 * per call (module 04 caches the resolved entitlements per society anyway).
 */
export async function computeFeatures(
  societyId: number,
  permissions: ReadonlySet<string>,
): Promise<Features> {
  const ents = new Map<string, Promise<boolean>>();
  const ent = (k: string) => {
    if (!ents.has(k)) ents.set(k, featureOn(societyId, k));
    return ents.get(k)!;
  };
  const settingKeys = [
    ...new Set(Object.values(FEATURES).flatMap(f => ('setting' in f && f.setting ? [f.setting] : []))),
  ];
  const sv = await settingsOf(societyId, settingKeys);
  const out: Features = {};
  await Promise.all(
    (Object.keys(FEATURES) as FeatureKey[]).map(async key => {
      const f = FEATURES[key] as (typeof FEATURES)[FeatureKey] & {
        flag?: string;
        setting?: string;
        off?: true;
      };
      if (f.off) return void (out[key] = false);
      if (!f.perms.some(p => permissions.has(p))) return void (out[key] = false);
      if (f.ents.length && !(await Promise.all(f.ents.map(ent))).some(Boolean))
        return void (out[key] = false);
      if (f.setting && sv[f.setting] === false) return void (out[key] = false);
      if (f.flag) {
        const on = await flags.isFlagOn(f.flag, { societyId }).catch(() => false);
        if (!on) return void (out[key] = false);
      }
      out[key] = true;
    }),
  );
  return out;
}

/** The caller's ACTIVE memberships (module 03), other societies included. */
export async function activeMemberships(
  userId: number,
): Promise<{ societyId: number; societyName: string; societyStatus: string }[]> {
  const list = await authAccess.listMemberships(userId);
  return list
    .filter(m => m.status === 'ACTIVE' && m.memberId)
    .map(m => ({ societyId: m.societyId, societyName: m.societyName, societyStatus: m.societyStatus }));
}

/**
 * A member context for a society the request is not scoped to (other-society attention counts, export builder): the same fields
 * `societyMiddleware` fills, from module 03 `computeAccess`. Null when the user is not an ACTIVE member there.
 */
export async function memberCtxFor(
  base: Ctx,
  societyId: number,
  user: NonNullable<Ctx['user']>,
): Promise<Ctx | null> {
  const [society, access] = await Promise.all([getSocietyInfo(societyId), computeAccess(societyId, user.id)]);
  if (!society || access.status !== 'ACTIVE') return null;
  return {
    ...(base.requestId ? base : systemCtx('resident')),
    user,
    society,
    membership: {
      id: access.memberId!,
      roleId: access.roleId!,
      roleKey: access.roleKey!,
      roleScope: access.roleScope!,
      status: 'ACTIVE',
      requiresMfa: access.requiresMfa,
    },
    permissions: new Set(access.permissions),
    unitLinks: access.unitLinks,
    unitIds: access.unitLinks.map(l => l.unitId),
    actorRoleKey: access.roleKey!,
  };
}

export { getSocietyInfo };
