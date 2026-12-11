import { UniqueConstraintError, type Transaction } from 'sequelize';
import { ResidentPreference, Society, User, sequelize } from '../../models';
import type { HomeLayout } from '../../models/resident-preference.model';
import { now } from '../../lib/clock';
import { audit } from '../../utils/audit';
import { ConflictError, NotFoundError, UnprocessableError } from '../../utils/errors';
import type { Ctx } from '../../types/context';
import { residents } from '../residents/residents.public';
import { activeMemberships } from './resident.access';
import {
  AUDIT,
  CARD_KEYS,
  ENTITY,
  ERR,
  LIMITS,
  QUICK_ACTIONS,
  UI_LOCALES,
  type TipKey,
} from './resident.constants';

/**
 * BR-25-1: the row is created lazily with defaults, always outside the caller's transaction (two first requests at once: the unique
 * `userId` makes one insert lose, which is fine), then read, under `SELECT ... FOR UPDATE` when a transaction is given.
 */
export async function getOrCreate(userId: number, t?: Transaction): Promise<ResidentPreference> {
  const lock = t ? { transaction: t, lock: t.LOCK.UPDATE } : {};
  const found = await ResidentPreference.findOne({ where: { userId }, ...lock });
  if (found) return found;
  try {
    await ResidentPreference.create({ userId });
  } catch (err) {
    if (!(err instanceof UniqueConstraintError)) throw err;
  }
  return (await ResidentPreference.findOne({ where: { userId }, ...lock }))!;
}

/** Creates the row (if missing) before a write transaction locks it. */
export const ensureRow = async (userId: number) => {
  if (!(await ResidentPreference.count({ where: { userId } }))) await getOrCreate(userId);
};

const isUiLocale = (l: unknown): l is string =>
  typeof l === 'string' && (UI_LOCALES as readonly string[]).includes(l);

/** BR-25-24: preference, else `users.locale`, else the active society's locale, else en-IN (only the four translated locales count). */
export async function effectiveLanguage(
  pref: { language: string | null } | null,
  userId: number,
  societyId?: number | null,
): Promise<string> {
  if (isUiLocale(pref?.language)) return pref!.language!;
  const user = await User.findByPk(userId, { attributes: ['id', 'locale'] });
  if (isUiLocale(user?.locale)) return user!.locale as string;
  if (societyId) {
    const s = await Society.findByPk(societyId, { attributes: ['id', 'locale'] });
    if (isUiLocale(s?.locale)) return s!.locale as string;
  }
  return 'en-IN';
}

const iso = (d: Date | null | undefined) => (d ? new Date(d).toISOString() : null);

/** 8.3 response (export fields are not part of it). */
export function prefsDto(p: ResidentPreference, effective: string) {
  const layout = (p.homeLayout ?? {}) as HomeLayout;
  return {
    language: p.language ?? null,
    effectiveLanguage: effective,
    themeMode: p.themeMode,
    textSize: p.textSize,
    highContrast: Boolean(p.highContrast),
    simpleMode: Boolean(p.simpleMode),
    defaultUnitBySociety: { ...(p.defaultUnitBySociety ?? {}) },
    homeLayout: {
      cardOrder: layout.cardOrder ?? null,
      hiddenCards: layout.hiddenCards ?? [],
      quickActions: layout.quickActions ?? null,
    },
    dismissedTips: [...(p.dismissedTips ?? [])],
    lastSeenVersions: { ...(p.lastSeenVersions ?? {}) },
    lastHomeSeenAt: iso(p.lastHomeSeenAt),
    onboardingCompletedAt: iso(p.onboardingCompletedAt),
    pushPromptSnoozedUntil: iso(p.pushPromptSnoozedUntil),
    version: p.version,
  };
}
export type PreferencesDto = ReturnType<typeof prefsDto>;

export async function getPreferences(ctx: Ctx): Promise<PreferencesDto> {
  const userId = ctx.user!.id;
  const p = await getOrCreate(userId);
  return prefsDto(p, await effectiveLanguage(p, userId, ctx.session?.activeSocietyId));
}

export interface PatchInput {
  version: number;
  language?: string | null;
  themeMode?: 'SYSTEM' | 'LIGHT' | 'DARK';
  textSize?: 'NORMAL' | 'LARGE' | 'XLARGE';
  highContrast?: boolean;
  simpleMode?: boolean;
  defaultUnitBySociety?: Record<string, number | null>;
  homeLayout?: { cardOrder?: string[] | null; hiddenCards?: string[] | null; quickActions?: string[] | null };
  dismissedTips?: TipKey[];
  removeTips?: TipKey[];
  lastSeenVersions?: Record<string, string>;
  lastHomeSeenAt?: string;
  onboardingCompletedAt?: string | null;
  pushPromptSnoozedUntil?: string | null;
}

const layoutError = (message: string) => new UnprocessableError(ERR.layoutInvalid, message);
const unique = (a: string[]) => new Set(a).size === a.length;

/** BR-25-22: unknown or duplicate keys, a hidden header or a wrong quick action count → 422 HOME_LAYOUT_INVALID. */
export function validateLayout(l: NonNullable<PatchInput['homeLayout']>): void {
  const cards = CARD_KEYS as readonly string[];
  if (l.cardOrder) {
    if (
      !l.cardOrder.every(k => cards.includes(k)) ||
      !unique(l.cardOrder) ||
      l.cardOrder.length > cards.length
    )
      throw layoutError('Card order has an unknown or repeated card');
  }
  if (l.hiddenCards) {
    if (!l.hiddenCards.every(k => cards.includes(k)) || !unique(l.hiddenCards))
      throw layoutError('Hidden cards has an unknown or repeated card');
    if (l.hiddenCards.includes('header')) throw layoutError('The header card cannot be hidden');
  }
  if (l.quickActions) {
    const qa = QUICK_ACTIONS as readonly string[];
    if (!l.quickActions.every(k => qa.includes(k)) || !unique(l.quickActions))
      throw layoutError('Quick actions has an unknown or repeated action');
    if (l.quickActions.length < 4 || l.quickActions.length > 8)
      throw layoutError('Choose 4 to 8 quick actions');
  }
}

/**
 * BR-25-32: at most 20 societies. MySQL JSON objects keep no insertion order, so "oldest" is decided as: entries of societies the
 * user is no longer an active member of go first, then the lowest society id (README deviation D9); the entry just written stays.
 */
export function capDefaults(
  map: Record<string, number>,
  keep: string[],
  activeSocietyIds: Set<number>,
): Record<string, number> {
  const keys = Object.keys(map);
  if (keys.length <= LIMITS.maxDefaultUnits) return map;
  const candidates = keys
    .filter(k => !keep.includes(k))
    .sort((a, b) => {
      const ia = activeSocietyIds.has(Number(a)) ? 1 : 0;
      const ib = activeSocietyIds.has(Number(b)) ? 1 : 0;
      return ia - ib || Number(a) - Number(b);
    });
  const out = { ...map };
  for (const k of candidates) {
    if (Object.keys(out).length <= LIMITS.maxDefaultUnits) break;
    delete out[k];
  }
  return out;
}

const AUDITED = [
  'language',
  'themeMode',
  'textSize',
  'highContrast',
  'simpleMode',
  'homeLayout',
  'dismissedTips',
  'onboardingCompletedAt',
] as const;

/** 8.4: merge key by key under `SELECT ... FOR UPDATE`; `version` must match (409 STALE_VERSION); audit only BR-25-33 fields. */
export async function patchPreferences(ctx: Ctx, input: PatchInput): Promise<PreferencesDto> {
  const userId = ctx.user!.id;
  if (input.language !== undefined && input.language !== null && !isUiLocale(input.language))
    throw new UnprocessableError(ERR.localeNotAvailable, 'The app is not available in this language yet');
  if (input.homeLayout) validateLayout(input.homeLayout);

  // BR-25-9 / 8.4: each society must be one of the caller's, each unit one of the caller's units there (404 otherwise, no leak)
  let memberships: Set<number> | null = null;
  if (input.defaultUnitBySociety) {
    memberships = new Set((await activeMemberships(userId)).map(m => m.societyId));
    for (const [sid, unitId] of Object.entries(input.defaultUnitBySociety)) {
      if (unitId === null) continue;
      const societyId = Number(sid);
      if (!memberships.has(societyId)) throw new NotFoundError(ERR.unitNotFound, 'Flat not found');
      const mine = await residents.unitIdsForUser(societyId, userId);
      if (!mine.includes(unitId)) throw new NotFoundError(ERR.unitNotFound, 'Flat not found');
    }
  }

  await ensureRow(userId);
  const row = await sequelize.transaction(async t => {
    const p = await getOrCreate(userId, t);
    if (p.version !== input.version)
      throw new ConflictError(
        ERR.staleVersion,
        'Your settings changed on another device. Reload and try again.',
      );
    const before = Object.fromEntries(AUDITED.map(k => [k, snapshot(p, k)]));

    if (input.language !== undefined) p.language = input.language;
    if (input.themeMode !== undefined) p.themeMode = input.themeMode;
    if (input.textSize !== undefined) p.textSize = input.textSize;
    if (input.highContrast !== undefined) p.highContrast = input.highContrast;
    if (input.simpleMode !== undefined) {
      p.simpleMode = input.simpleMode;
      // BR-25-23: simple mode forces at least LARGE text
      if (input.simpleMode && (input.textSize ?? p.textSize) === 'NORMAL') p.textSize = 'LARGE';
    }
    if (input.defaultUnitBySociety) {
      const map: Record<string, number> = { ...(p.defaultUnitBySociety ?? {}) };
      for (const [sid, unitId] of Object.entries(input.defaultUnitBySociety)) {
        if (unitId === null) delete map[sid];
        else map[sid] = unitId;
      }
      p.defaultUnitBySociety = capDefaults(map, Object.keys(input.defaultUnitBySociety), memberships!);
    }
    if (input.homeLayout) {
      const layout: HomeLayout = { ...((p.homeLayout ?? {}) as HomeLayout) };
      for (const k of ['cardOrder', 'hiddenCards', 'quickActions'] as const) {
        if (!(k in input.homeLayout)) continue;
        const v = input.homeLayout[k];
        if (v === null) delete layout[k];
        else if (v !== undefined) layout[k] = v;
      }
      p.homeLayout = layout;
    }
    if (input.dismissedTips || input.removeTips) {
      let tips = [...(p.dismissedTips ?? [])];
      for (const k of input.dismissedTips ?? []) if (!tips.includes(k)) tips.push(k);
      tips = tips.filter(k => !(input.removeTips ?? []).includes(k as TipKey));
      p.dismissedTips = tips.slice(-LIMITS.maxDismissedTips);
    }
    if (input.lastSeenVersions)
      p.lastSeenVersions = { ...(p.lastSeenVersions ?? {}), ...input.lastSeenVersions };
    if (input.lastHomeSeenAt !== undefined) p.lastHomeSeenAt = new Date(input.lastHomeSeenAt);
    if (input.onboardingCompletedAt !== undefined)
      p.onboardingCompletedAt = input.onboardingCompletedAt ? new Date(input.onboardingCompletedAt) : null;
    if (input.pushPromptSnoozedUntil !== undefined)
      p.pushPromptSnoozedUntil = input.pushPromptSnoozedUntil ? new Date(input.pushPromptSnoozedUntil) : null;

    p.version = p.version + 1;
    p.updatedAt = now();
    for (const k of ['defaultUnitBySociety', 'homeLayout', 'dismissedTips', 'lastSeenVersions'] as const)
      p.changed(k, true);
    await p.save({ transaction: t });

    const after = Object.fromEntries(AUDITED.map(k => [k, snapshot(p, k)]));
    const changed = AUDITED.filter(k => JSON.stringify(before[k]) !== JSON.stringify(after[k]));
    if (changed.length)
      await audit(
        ctx,
        {
          action: AUDIT.prefsUpdated,
          entityType: ENTITY,
          entityId: p.id!,
          societyId: null,
          before: Object.fromEntries(changed.map(k => [k, before[k]])),
          after: Object.fromEntries(changed.map(k => [k, after[k]])),
        },
        t,
      );
    return p;
  });
  return prefsDto(row, await effectiveLanguage(row, userId, ctx.session?.activeSocietyId));
}

function snapshot(p: ResidentPreference, k: (typeof AUDITED)[number]): unknown {
  const v = p.get(k);
  if (v instanceof Date) return v.toISOString();
  if (k === 'highContrast' || k === 'simpleMode') return Boolean(v);
  return v === undefined ? null : JSON.parse(JSON.stringify(v));
}

/** `PUT /me/active-unit` (8.6): merge one society entry, bump `version`; not audited (UI state). */
export async function setDefaultUnit(userId: number, societyId: number, unitId: number): Promise<void> {
  const active = new Set((await activeMemberships(userId)).map(m => m.societyId));
  await ensureRow(userId);
  await sequelize.transaction(async t => {
    const p = await getOrCreate(userId, t);
    const key = String(societyId);
    p.defaultUnitBySociety = capDefaults({ ...(p.defaultUnitBySociety ?? {}), [key]: unitId }, [key], active);
    p.changed('defaultUnitBySociety', true);
    p.version = p.version + 1;
    await p.save({ transaction: t });
  });
}

/** BR-25-9: drop a stale default lazily (no version bump: it is a server-side repair, not a client change). */
export async function dropDefaultUnit(userId: number, societyId: number): Promise<void> {
  await sequelize.transaction(async t => {
    const p = await ResidentPreference.findOne({ where: { userId }, transaction: t, lock: t.LOCK.UPDATE });
    if (!p) return;
    const map = { ...(p.defaultUnitBySociety ?? {}) };
    if (!(String(societyId) in map)) return;
    delete map[String(societyId)];
    p.defaultUnitBySociety = map;
    p.changed('defaultUnitBySociety', true);
    await p.save({ transaction: t });
  });
}

/** `GET /me/home?touch=1`: `lastHomeSeenAt = now` (not audited, no version bump). */
export async function touchHome(userId: number): Promise<void> {
  await ensureRow(userId);
  await ResidentPreference.update({ lastHomeSeenAt: now() }, { where: { userId } });
}
