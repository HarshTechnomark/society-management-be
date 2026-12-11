import { Society, ResidentPreference } from '../../models';
import { env } from '../../lib/env';
import { now } from '../../lib/clock';
import type { Ctx } from '../../types/context';
import { residents } from '../residents/residents.public';
import { unreadCount } from '../communication/communication.public';
import { vapidPublicKey } from '../communication/communication.push.service';
import {
  getSocietyInfo,
  activeMemberships,
  computeFeatures,
  featureOn,
  memberCtxFor,
  settingsOf,
} from './resident.access';
import {
  APP_LIMITS,
  COMMUNITY_FEATURES,
  EMERGENCY_NUMBERS,
  LIMITS,
  PERM,
  UI_LOCALES,
  VISITOR_TAB_FEATURES,
  type Features,
} from './resident.constants';
import { orderedUnits } from './resident.units.service';
import { effectiveLanguage } from './resident.preferences.service';
import { sources } from './resident.sources';

const DEFAULT_MIN = '2026.10.0';

/** `YYYY.M.patch` → comparable tuple; anything unparsable compares as 0.0.0. */
export function parseVersion(v: string | undefined | null): [number, number, number] {
  const m = /^(\d{1,4})\.(\d{1,2})(?:\.(\d{1,4}))?$/.exec((v ?? '').trim());
  return m ? [Number(m[1]), Number(m[2]), Number(m[3] ?? 0)] : [0, 0, 0];
}
export function versionLess(a: string, b: string): boolean {
  const x = parseVersion(a);
  const y = parseVersion(b);
  for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i]! < y[i]!;
  return false;
}

function clientInfo(clientVersion: string | undefined) {
  const minVersion = process.env.RESIDENT_APP_MIN_VERSION || DEFAULT_MIN;
  const latestVersion = process.env.RESIDENT_APP_LATEST_VERSION || minVersion;
  return {
    minVersion,
    latestVersion,
    reloadRequired: Boolean(clientVersion) && versionLess(clientVersion!, minVersion),
  };
}

export const adminAppUrl = (): string | null =>
  process.env.ADMIN_APP_URL || env().appOrigins.find(o => /\/\/admin\./.test(o)) || null;

/** BR-25-34: the society's logo through the file store (development placeholder route; null without a logo). */
const logoUrl = (fileId: number | null | undefined): string | null =>
  fileId ? `/api/v1/dev/files/${fileId}` : null;

function pushAvailable(): boolean {
  try {
    vapidPublicKey();
    return true;
  } catch {
    return false;
  }
}

/** 8.2 tab rules. */
export function tabsFor(features: Features, permissions: ReadonlySet<string>) {
  const any = (keys: (keyof Features)[]) => keys.some(k => features[k]);
  return [
    { key: 'HOME', visible: true },
    { key: 'PAY', visible: permissions.has(PERM.dues) || permissions.has(PERM.paymentsView) },
    { key: 'VISITORS', visible: permissions.has(PERM.visitorsView) && any(VISITOR_TAB_FEATURES) },
    { key: 'HELP', visible: permissions.has(PERM.helpdeskView) || permissions.has(PERM.home) },
    { key: 'COMMUNITY', visible: any(COMMUNITY_FEATURES) },
    { key: 'PROFILE', visible: true },
  ];
}

/**
 * 8.2 `GET /me/app-config` (user-level). Reads the session's active society itself; a CLOSED society is reported, not refused
 * (BR-25-30). Other memberships appear in `attention` with two counts read only through the caller's own units.
 */
export async function appConfig(ctx: Ctx, clientVersion?: string) {
  const user = ctx.user!;
  const societyId = ctx.session?.activeSocietyId ?? null;
  const pref = await ResidentPreference.findOne({ where: { userId: user.id } });
  const resolvedLocale = await effectiveLanguage(pref, user.id, societyId);
  const memberships = await activeMemberships(user.id);
  const base = {
    client: clientInfo(clientVersion),
    serverTime: now().toISOString(),
    i18n: { uiLocales: [...UI_LOCALES], resolvedLocale },
    push: { available: pushAvailable(), vapidKeyPath: '/api/v1/public/push/vapid-public-key' },
    emergencyNumbers: { ...EMERGENCY_NUMBERS },
    limits: { ...APP_LIMITS },
  };
  const attention = await attentionFor(
    ctx,
    memberships.filter(m => m.societyId !== societyId),
  );

  const mctx =
    societyId && memberships.some(m => m.societyId === societyId)
      ? await memberCtxFor(ctx, societyId, user)
      : null;
  const row = mctx ? await Society.findByPk(societyId!) : null;
  if (!mctx || !row) {
    return {
      ...base,
      society: null,
      units: [],
      tabs: [
        { key: 'HOME', visible: true },
        { key: 'PROFILE', visible: true },
      ],
      features: {},
      finance: { visible: false, level: null },
      settings: {},
      attention,
      banner: null,
    };
  }
  const info = await getSocietyInfo(societyId!);
  const status = info?.status ?? row.status;
  const sv = await settingsOf(societyId!, [
    'payments.allowPartialPayments',
    'payments.allowAdvancePayments',
    'visitors.deliveryDefault',
    'structure.groundFloorLabel',
    'structure.areaDisplayUnit',
    'committee.showOnResidentApp',
    'finance.showFinancesToResidents',
    'profile.contactPhone',
    'profile.contactEmail',
    'office.openTime',
    'office.closeTime',
  ]);
  const society = {
    id: row.id!,
    name: row.name,
    city: row.city ?? null,
    status,
    timezone: row.timezone,
    locale: row.locale ?? 'en-IN',
    logoUrl: logoUrl(row.logoFileId),
    contactPhone: (sv['profile.contactPhone'] as string | null) ?? null,
    contactEmail: (sv['profile.contactEmail'] as string | null) ?? null,
    officeHours: {
      open: (sv['office.openTime'] as string) ?? '09:00',
      close: (sv['office.closeTime'] as string) ?? '18:00',
    },
    branding: null,
  };
  const units = (await orderedUnits(mctx)).map(u => ({
    unitId: u.unitId,
    label: u.label,
    relation: u.relation,
  }));
  if (status === 'CLOSED')
    return {
      ...base,
      society,
      units,
      tabs: [],
      features: {},
      finance: { visible: false, level: null },
      settings: {},
      attention,
      banner: { kind: 'CLOSED', textKey: 'banner.closed' },
    };

  const permissions = mctx.permissions!;
  const features = await computeFeatures(societyId!, permissions);
  const financeLevel = features.finances
    ? (await featureOn(societyId!, 'accounting.transparency_dashboard'))
      ? 'FULL'
      : 'BALANCE'
    : null;
  return {
    ...base,
    society,
    units,
    tabs: tabsFor(features, permissions),
    features,
    finance: { visible: Boolean(features.finances), level: financeLevel },
    settings: {
      allowPartialPayments: sv['payments.allowPartialPayments'] ?? true,
      allowAdvancePayments: sv['payments.allowAdvancePayments'] ?? true,
      deliveryDefault: sv['visitors.deliveryDefault'] ?? 'ASK_RESIDENT',
      groundFloorLabel: sv['structure.groundFloorLabel'] ?? 'G',
      areaDisplayUnit: sv['structure.areaDisplayUnit'] ?? 'SQFT',
      committeeVisible: Boolean(features.committee),
    },
    attention,
    banner: status === 'SUSPENDED' ? { kind: 'SUSPENDED', textKey: 'banner.suspended' } : null,
  };
}

/** 8.2 `attention`: other ACTIVE memberships (max 10, CLOSED skipped), unread inbox items and WAITING walk-ins of the user's own units. */
async function attentionFor(
  ctx: Ctx,
  others: { societyId: number; societyName: string; societyStatus: string }[],
) {
  const list = others.filter(m => m.societyStatus !== 'CLOSED').slice(0, LIMITS.attentionSocieties);
  return Promise.all(
    list.map(async m => {
      const [unread, unitIds] = await Promise.all([
        unreadCount(ctx.user!.id, { societyId: m.societyId }).catch(() => 0),
        residents.unitIdsForUser(m.societyId, ctx.user!.id).catch(() => [] as number[]),
      ]);
      const waiting = await sources()
        .waitingCounts(m.societyId, unitIds)
        .catch(() => new Map<number, number>());
      return {
        societyId: m.societyId,
        societyName: m.societyName,
        unread,
        pendingVisitors: [...waiting.values()].reduce((a, b) => a + b, 0),
      };
    }),
  );
}
