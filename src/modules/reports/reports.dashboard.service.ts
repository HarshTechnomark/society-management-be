import { Op } from 'sequelize';
import { logger } from '../../lib/logger';
import { now } from '../../lib/clock';
import { KpiSnapshot } from '../../models';
import { AppError, NotFoundError } from '../../utils/errors';
import type { Ctx } from '../../types/context';
import type { FeatureKey } from '../subscriptions/subscriptions.catalogue';
import { featureAllowed, featureNotInPlan, getEntitlements } from '../subscriptions/entitlements.service';
import type { ResolvedEntitlements } from '../subscriptions/subscriptions.types';
import { buildings } from '../society-setup/society-setup.public';
import { cachedRun, domainVersions, resultKey, ttlOf } from './reports.cache';
import {
  ENT,
  ERR,
  LAYOUT_ROLES,
  LIMITS,
  PERM,
  type Layout,
  type ReportDomain,
  type ReportsEntitlement,
} from './reports.constants';
import { addDaysTo, monthOf, societyToday } from './reports.dates';
import { isReadTimeout, read, readers, readOpts } from './reports.readers';
import { KPI_META, kpiMeta, PLATFORM_KPI_KEYS, type KpiMeta } from './reports.registry';
import { reportsSeams } from './reports.ports';
import { snapshotSeries } from './reports.snapshots-store';
import type { Drill, KpiItemDto, PlatformTrendDto, Tile, TodayDto, TrendDto } from './reports.types';

/** Part 24.1 (README section 7): Today (8.1), KPI registry and trends (8.2), platform trend (8.10). */

const TZ_DEFAULT = 'Asia/Kolkata';
const tzOf = (ctx: Ctx): string => ctx.society?.timezone || TZ_DEFAULT;
const sidOf = (ctx: Ctx): number => ctx.society!.id;
const has = (ctx: Ctx, perm: string | null): boolean => perm === null || Boolean(ctx.permissions?.has(perm));

// ------------------------------------------------------------------ Today (8.1)

type OkTile = Extract<Tile, { state: 'OK' }>;
type TileValue = Pick<OkTile, 'value' | 'unit' | 'secondary'>;
type BillingSummary = Awaited<ReturnType<ReturnType<typeof readers>['billingReports']['summary']>>;
/** One `billingReports.summary` call feeds two tiles (This month, Outstanding dues): read once per request. */
interface Shared {
  billingSummary(): Promise<BillingSummary>;
}
interface TileDef {
  key: string;
  label: string;
  permission: string;
  /** Plan feature (read mode); null = always on (2.1 table). */
  feature: ReportsEntitlement | null;
  /** Cache domains of the 15 s tile cache (BR-24-35); null = never cached (per user). */
  domains: readonly ReportDomain[] | null;
  drill: Drill;
  compute(ctx: Ctx, today: string, shared: Shared): Promise<TileValue>;
}

const tileOpts = () => readOpts('tile');
const R = (reportKey: string, params: Record<string, unknown>): Drill => ({
  type: 'REPORT',
  reportKey,
  params,
});

/** 8.1 tile keys in order. */
export const TILES: readonly TileDef[] = [
  {
    key: 'collection.today',
    label: 'Collected today',
    permission: PERM.billingView,
    feature: null,
    domains: ['finance'],
    drill: R('finance.payments_register', { preset: 'TODAY' }),
    async compute(ctx, today) {
      const o = tileOpts();
      const s = await read(
        () => readers().paymentsReports.summary(sidOf(ctx), today, today, o),
        o.deadlineMs,
      );
      return {
        value: s.receivedPaise,
        unit: 'PAISE',
        secondary: { label: 'payments', value: s.paymentCount, unit: 'COUNT' },
      };
    },
  },
  {
    key: 'collection.month',
    label: 'This month',
    permission: PERM.billingView,
    feature: null,
    domains: ['dues'],
    drill: R('finance.collection_summary', { preset: 'THIS_MONTH' }),
    async compute(_ctx, _today, shared) {
      const s = await shared.billingSummary();
      return {
        value: s.efficiencyPct,
        unit: 'PERCENT',
        secondary: {
          label: 'collected of billed',
          value: s.collectedPaise,
          unit: 'PAISE',
          of: s.billedPaise,
        },
      };
    },
  },
  {
    key: 'dues.outstanding',
    label: 'Outstanding dues',
    permission: PERM.billingView,
    feature: null,
    domains: ['dues'],
    drill: R('finance.ageing_by_unit', { asOf: 'TODAY' }),
    async compute(_ctx, _today, shared) {
      const s = await shared.billingSummary();
      return {
        value: s.outstandingPaise,
        unit: 'PAISE',
        secondary: { label: 'flats overdue', value: s.overdueFlats, unit: 'COUNT' },
      };
    },
  },
  {
    key: 'issues.open',
    label: 'Open issues',
    permission: PERM.ticketsView,
    feature: null,
    domains: ['helpdesk'],
    drill: { type: 'ROUTE', route: '/issues' },
    async compute(ctx) {
      const o = tileOpts();
      const c = await read(() => readers().helpdeskReports.openCounts(sidOf(ctx)), o.deadlineMs);
      return { value: c.open, unit: 'COUNT', secondary: { label: 'urgent', value: c.p1, unit: 'COUNT' } };
    },
  },
  {
    key: 'approvals.pending',
    label: 'Pending approvals',
    permission: PERM.approvalsView,
    feature: null,
    domains: null, // per user, computed live, never snapshotted (5.5)
    drill: { type: 'ROUTE', route: '/approvals' },
    async compute(ctx) {
      const o = tileOpts();
      const n = await read(() => readers().approvals.countForUser(sidOf(ctx), ctx.user!.id), o.deadlineMs);
      return { value: n, unit: 'COUNT' };
    },
  },
  {
    key: 'visitors.today',
    label: 'Visitors today',
    permission: PERM.visitorsView,
    feature: ENT.gateDashboard,
    domains: ['gate'],
    drill: R('security.gate_traffic', { preset: 'TODAY' }),
    async compute(ctx, today) {
      const o = tileOpts();
      const [rows, guards] = await Promise.all([
        read(() => readers().gateStats.daily(sidOf(ctx), today, today), o.deadlineMs),
        read(() => readers().guardShifts.listOnDuty(sidOf(ctx)), o.deadlineMs),
      ]);
      const entries = rows.find(r => r.date === today)?.entries ?? 0;
      return {
        value: entries,
        unit: 'COUNT',
        secondary: { label: 'guards on duty', value: guards.length, unit: 'COUNT' },
      };
    },
  },
  {
    key: 'staff.present',
    label: 'Staff present',
    permission: PERM.attendanceView,
    feature: ENT.attendanceRegister,
    domains: ['staff'],
    drill: R('ops.staff_attendance', {}),
    async compute(ctx, today) {
      const o = tileOpts();
      const s = await read(() => readers().staffStats.today(sidOf(ctx), today), o.deadlineMs);
      return {
        value: s.staffPresent,
        unit: 'COUNT',
        secondary: { label: 'scheduled', value: s.shiftsScheduled, unit: 'COUNT' },
      };
    },
  },
  {
    key: 'compliance.expiring',
    label: 'Expiring compliance',
    permission: PERM.complianceView,
    feature: ENT.complianceCalendar,
    domains: ['compliance'],
    drill: R('ops.compliance_status', { status: 'DUE_SOON' }),
    async compute(ctx) {
      const o = tileOpts();
      const c = await read(
        () => readers().complianceReports.expiringCount(sidOf(ctx), LIMITS.dueSoonDays),
        o.deadlineMs,
      );
      return {
        value: c.expiring,
        unit: 'COUNT',
        secondary: { label: 'overdue', value: c.overdue, unit: 'COUNT' },
      };
    },
  },
];

/**
 * 8.1 layout: SECURITY (Security Supervisor, only with `reports.guard_supervisor_dashboard`), TREASURER, CHAIRMAN, else ADMIN. A member has
 * one role key (module 03); a custom role falls through to ADMIN.
 */
export function layoutFor(roleKey: string | undefined, ent: ResolvedEntitlements): Layout {
  const role = roleKey ?? '';
  if (LAYOUT_ROLES.SECURITY.includes(role) && featureAllowed(ent, ENT.guardSupervisorDashboard, 'read'))
    return 'SECURITY';
  if (LAYOUT_ROLES.TREASURER.includes(role)) return 'TREASURER';
  if (LAYOUT_ROLES.CHAIRMAN.includes(role)) return 'CHAIRMAN';
  return 'ADMIN';
}

/** `errorCode` of a failed tile: timeouts `REPORT_TIMEOUT`, an AppError its code, anything else `INTERNAL_ERROR`. */
const errorCodeOf = (err: unknown): string =>
  isReadTimeout(err) ? ERR.timeout : err instanceof AppError ? err.code : 'INTERNAL_ERROR';

async function tileValue(ctx: Ctx, def: TileDef, today: string, shared: Shared): Promise<TileValue> {
  if (!def.domains) return def.compute(ctx, today, shared);
  const sid = sidOf(ctx);
  // society-wide figures only (no PII), 15 s (BR-24-35); the date is in the key so midnight starts a new entry
  const key = resultKey(
    sid,
    `today.${def.key}`,
    { date: today },
    { piiClass: 'masked' },
    await domainVersions(sid, def.domains),
  );
  return (await cachedRun(key, ttlOf('today'), () => def.compute(ctx, today, shared))).value;
}

export async function today(ctx: Ctx): Promise<TodayDto> {
  const sid = sidOf(ctx);
  const timezone = tzOf(ctx);
  const asOf = now();
  const date = societyToday(timezone, asOf);
  const ent = await getEntitlements(sid);
  const on = (key: ReportsEntitlement | null) => key === null || featureAllowed(ent, key, 'read');
  const drillOn = featureAllowed(ent, ENT.kpiDrillDown, 'read');

  let billing: Promise<BillingSummary> | undefined;
  const shared: Shared = {
    billingSummary: () => {
      billing ??= (async () => {
        const o = tileOpts();
        return read(() => readers().billingReports.summary(sid, monthOf(date), o), o.deadlineMs);
      })();
      return billing;
    },
  };

  // 2.1: a tile the viewer cannot see is not returned; a plan-locked one is listed in `locked` for subscription viewers only
  const visible = TILES.filter(t => has(ctx, t.permission));
  const shown = visible.filter(t => on(t.feature));
  const locked = has(ctx, PERM.subscriptionView)
    ? visible.filter(t => !on(t.feature)).map(t => ({ key: t.key, featureKey: String(t.feature) }))
    : [];

  // BR-24-36: tiles in parallel, 2.5 s each; one failing tile never fails the page (edge case 2)
  const [balanceResult, ...results] = await Promise.allSettled([
    has(ctx, PERM.accountsView) && on(ENT.liveSocietyBalance)
      ? readers().balance.get(sid) // BR-24-10: never cached, always the primary
      : Promise.resolve(null),
    ...shown.map(t => tileValue(ctx, t, date, shared)),
  ]);

  const tiles: Tile[] = shown.map((t, i) => {
    const r = results[i]!;
    if (r.status === 'rejected') {
      logger.warn({ err: r.reason, requestId: ctx.requestId, tile: t.key }, 'today tile failed');
      return { key: t.key, label: t.label, state: 'ERROR', errorCode: errorCodeOf(r.reason) };
    }
    return { key: t.key, label: t.label, state: 'OK', ...r.value, drill: drillOn ? t.drill : null };
  });

  let balance: TodayDto['balance'] = null;
  if (balanceResult.status === 'fulfilled' && balanceResult.value) {
    const b = balanceResult.value;
    balance = {
      totalPaise: b.totalPaise,
      inBankPaise: b.inBankPaise,
      clearingPaise: b.clearingPaise,
      cashPaise: b.cashPaise,
      chequesPaise: b.chequesPaise,
      lastChangedAt: b.lastChangedAt,
      freshness: 'LIVE',
      drill: { type: 'ROUTE', route: '/money?tab=balance' },
    };
  } else if (balanceResult.status === 'rejected') {
    logger.warn({ err: balanceResult.reason, requestId: ctx.requestId }, 'today balance card failed');
  }

  return {
    asOf: asOf.toISOString(),
    timezone,
    layout: layoutFor(ctx.membership?.roleKey, ent),
    balance,
    tiles,
    locked,
  };
}

// ------------------------------------------------------------------ KPI registry and trend (8.2)

/** A KPI the viewer may see: listed, its permission held and its plan feature on (read mode). */
function kpiVisible(ctx: Ctx, k: KpiMeta, ent: ResolvedEntitlements): boolean {
  return k.listed && has(ctx, k.permission) && (k.feature === null || featureAllowed(ent, k.feature, 'read'));
}

export async function listKpis(ctx: Ctx): Promise<KpiItemDto[]> {
  const sid = sidOf(ctx);
  const ent = await getEntitlements(sid);
  const drillOn = featureAllowed(ent, ENT.kpiDrillDown, 'read');
  const anomalyOn = featureAllowed(ent, ENT.anomalyFlags, 'read');
  const kpis = KPI_META.filter(k => kpiVisible(ctx, k, ent));
  const latest = new Map<string, { value: number; asOf: string }>();
  if (kpis.length) {
    const today = societyToday(tzOf(ctx), now());
    const rows = await KpiSnapshot.findAll({
      attributes: ['kpiKey', 'snapshotDate', 'valueInt'],
      where: {
        scope: 'SOCIETY',
        societyId: sid,
        dimensionKey: 'ALL',
        kpiKey: { [Op.in]: kpis.map(k => k.key) },
        snapshotDate: { [Op.between]: [addDaysTo(today, -(LIMITS.retentionDaysAll - 1)), today] },
      },
      order: [['snapshotDate', 'DESC']],
    });
    for (const r of rows)
      if (!latest.has(r.kpiKey))
        latest.set(r.kpiKey, { value: Number(r.valueInt), asOf: String(r.snapshotDate) });
  }
  return kpis.map(k => ({
    key: k.key,
    label: k.label,
    unit: k.unit,
    definition: k.definition,
    drill: drillOn ? k.drill : null,
    // BR-24-42: anomaly flags are shown only to Premium societies (`reports.anomaly_flags`)
    anomaly: k.anomaly && anomalyOn,
    // BR-24-39: only these KPIs keep `building:<id>` rows, so only they offer a Building choice in the trend
    dimensions: k.perBuilding ? ['building'] : [],
    value: latest.get(k.key)?.value ?? null,
    asOf: latest.get(k.key)?.asOf ?? null,
  }));
}

export async function kpiTrend(
  ctx: Ctx,
  kpiKey: string,
  q: { days: number; dimensionKey: string },
): Promise<TrendDto> {
  const sid = sidOf(ctx);
  const ent = await getEntitlements(sid);
  const k = kpiMeta(kpiKey);
  // unknown, platform / risk (never listed) or a permission the viewer lacks: 404 (8.2 "not visible to this viewer")
  if (!k || !k.listed || !has(ctx, k.permission)) throw new NotFoundError(ERR.kpiNotFound, 'KPI not found');
  if (k.feature && !featureAllowed(ent, k.feature, 'read'))
    throw await featureNotInPlan(ent, k.feature as FeatureKey);
  if (q.dimensionKey !== 'ALL') {
    const buildingId = Number(q.dimensionKey.slice('building:'.length));
    const own = await buildings.list(sid, { includeArchived: true });
    if (!own.some(b => b.id === buildingId))
      throw new AppError(400, ERR.validation, 'Validation failed', [
        { field: 'dimensionKey', message: 'Not a building of this society' },
      ]);
  }
  const today = societyToday(tzOf(ctx), now());
  const days = Math.min(q.days, LIMITS.trendMaxPoints);
  const anomalyCapable =
    k.anomaly && q.dimensionKey === 'ALL' && featureAllowed(ent, ENT.anomalyFlags, 'read');
  // one read covers the trend window and the 180-day anomaly window (BR-24-42)
  const series = await snapshotSeries(
    sid,
    k.key,
    Math.max(days, anomalyCapable ? LIMITS.anomalyWindowDays : 0),
    { dimensionKey: q.dimensionKey, endDate: today },
  );
  const from = addDaysTo(today, -(days - 1));
  const points = series.filter(p => p.date >= from).slice(-LIMITS.trendMaxPoints);
  let anomaly: TrendDto['anomaly'] = null;
  if (anomalyCapable) {
    const windowFrom = addDaysTo(today, -(LIMITS.anomalyWindowDays - 1));
    try {
      anomaly = reportsSeams().anomalyOf(
        k.key,
        series.filter(p => p.date >= windowFrom),
      );
    } catch (err) {
      logger.warn({ err, kpiKey }, 'anomaly seam failed'); // the trend still answers, without a flag
    }
  }
  return { kpiKey: k.key, unit: k.unit, dimensionKey: q.dimensionKey, points, anomaly };
}

// ------------------------------------------------------------------ platform trend (8.10)

export async function platformTrend(
  _ctx: Ctx,
  q: { kpiKey: string; days: number },
): Promise<PlatformTrendDto> {
  const k = kpiMeta(q.kpiKey);
  if (!k || !(PLATFORM_KPI_KEYS as readonly string[]).includes(k.key))
    throw new NotFoundError(ERR.kpiNotFound, 'KPI not found');
  const points = await snapshotSeries(null, k.key, Math.min(q.days, LIMITS.trendMaxPoints), {
    endDate: societyToday(TZ_DEFAULT, now()),
  });
  return { kpiKey: k.key, unit: k.unit, points };
}
