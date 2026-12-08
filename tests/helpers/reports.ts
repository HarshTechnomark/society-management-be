import { KpiSnapshot, SavedReport, ScheduledReport, type Society } from '../../src/models';
import { setNow } from '../../src/lib/clock';
import { setKv } from '../../src/lib/kv';
import { resetRateLimits } from '../../src/middlewares/rateLimit.middleware';
import { registerReports } from '../../src/modules/reports/reports.public';
import { resetReaders } from '../../src/modules/reports/reports.readers';
import { resetReportsSeams } from '../../src/modules/reports/reports.ports';
import type {
  ExportFormat,
  Frequency,
  KpiUnit,
  ScheduleRecipient,
} from '../../src/modules/reports/reports.constants';
import type { Ctx } from '../../src/types/context';
import { as, login, memberUser } from './access';
import { makeBuilding, makeUnit, resetSetup, setupSociety } from './society-setup';
import { sctx } from './staff';

export { sctx };

/**
 * Module 24 test helpers. `resetReports()` in `beforeEach`: module 08 reset, fresh memory KV (cache, export state, rate limits), real readers
 * and default seams, `registerReports()`, clock frozen at 2026-10-30 10:05 IST (a Friday, the spec examples' date).
 * `reportsWorld(plan)` builds a society with towers A and B (A-101, A-102, B-101) and one signed-in member per society role of ROLES 3.3.
 * Factories insert rows directly (no services), with values that pass every CHECK, so parts can test in parallel.
 */
export async function resetReports(): Promise<void> {
  await resetSetup();
  setKv(undefined);
  await resetRateLimits();
  resetReaders();
  resetReportsSeams();
  registerReports();
  setNow('2026-10-30T04:35:00Z');
}

type Client = ReturnType<typeof as>;
export interface Member {
  userId: number;
  name: string;
  roleKey: string;
  c: Client;
  ctx: Ctx;
}
export const SOCIETY_ROLES = [
  'chairman',
  'secretary',
  'treasurer',
  'committee_member',
  'society_admin',
  'accountant',
  'facility_manager',
  'security_supervisor',
  'auditor',
] as const;
export type SocietyRole = (typeof SOCIETY_ROLES)[number];
export interface ReportsWorld {
  society: Society;
  sid: number;
  buildingIds: { A: number; B: number };
  unitIds: number[];
  /** One signed-in member per requested society role (the chairman, the society's creator, always). */
  m: Record<SocietyRole, Member>;
}

export async function reportsWorld(
  plan: 'STARTER' | 'STANDARD' | 'PREMIUM' = 'PREMIUM',
  name = 'Reports CHS',
  /** Roles to sign in (the Starter seat limit refuses all nine); missing roles are absent from `m`. */
  roles: readonly SocietyRole[] = SOCIETY_ROLES,
): Promise<ReportsWorld> {
  const { society, c, user } = await setupSociety({ plan, name });
  const sid = society.id!;
  const a = await makeBuilding(c, { code: 'A' });
  const b = await makeBuilding(c, { code: 'B' });
  const units = [
    await makeUnit(c, a.id, '101', 1),
    await makeUnit(c, a.id, '102', 1),
    await makeUnit(c, b.id, '101', 1),
  ];
  const m = {
    chairman: {
      userId: user.id,
      name: 'Chair',
      roleKey: 'chairman',
      c,
      ctx: sctx(society, user.id, { name: 'Chair' }),
    },
  } as Record<SocietyRole, Member>;
  for (const roleKey of roles.filter(r => r !== 'chairman')) {
    const u = await memberUser(society, roleKey, { name: roleKey });
    m[roleKey] = {
      userId: u.id,
      name: roleKey,
      roleKey,
      c: as(await login(u)),
      ctx: sctx(society, u.id, { name: roleKey, roleKey }),
    };
  }
  return { society, sid, buildingIds: { A: a.id, B: b.id }, unitIds: units.map(u => u.id), m };
}

export async function makeSavedReport(
  societyId: number,
  ownerUserId: number,
  o: Partial<{
    name: string;
    reportKey: string;
    params: Record<string, unknown>;
    columns: string[] | null;
    visibility: 'PRIVATE' | 'SHARED';
    sharedRoleKeys: string[] | null;
  }> = {},
): Promise<SavedReport> {
  const shared = o.visibility === 'SHARED';
  return SavedReport.create({
    societyId,
    ownerUserId,
    name: o.name ?? `Saved ${Math.random().toString(36).slice(2, 8)}`,
    reportKey: o.reportKey ?? 'finance.defaulters',
    reportVersion: 1,
    paramsJson: o.params ?? { minDaysOverdue: 90, minAmountPaise: 500000 },
    columnsJson: o.columns ?? null,
    visibility: shared ? 'SHARED' : 'PRIVATE',
    sharedRoleKeysJson: shared ? (o.sharedRoleKeys ?? ['treasurer']) : null,
    createdBy: ownerUserId,
    updatedBy: ownerUserId,
  });
}

export async function makeSchedule(
  societyId: number,
  ownerUserId: number,
  o: Partial<{
    name: string;
    reportKey: string;
    params: Record<string, unknown>;
    format: ExportFormat;
    frequency: Frequency;
    dayOfWeek: number | null;
    dayOfMonth: number | null;
    timeOfDay: string;
    recipients: ScheduleRecipient[];
    status: 'ACTIVE' | 'PAUSED' | 'AUTO_PAUSED';
    pauseReason: string | null;
    nextRunAt: Date | null;
  }> = {},
): Promise<ScheduledReport> {
  const frequency = o.frequency ?? 'WEEKLY';
  const status = o.status ?? 'ACTIVE';
  return ScheduledReport.create({
    societyId,
    ownerUserId,
    name: o.name ?? `Schedule ${Math.random().toString(36).slice(2, 8)}`,
    reportKey: o.reportKey ?? 'ops.helpdesk_sla',
    paramsJson: o.params ?? { preset: 'LAST_7_DAYS' },
    format: o.format ?? 'PDF',
    frequency,
    dayOfWeek: frequency === 'WEEKLY' ? (o.dayOfWeek ?? 1) : null,
    dayOfMonth: frequency === 'MONTHLY' ? (o.dayOfMonth ?? 1) : null,
    timeOfDay: o.timeOfDay ?? '09:00',
    recipientsJson: o.recipients ?? [{ type: 'ROLE', roleKey: 'treasurer' }],
    status,
    pauseReason: status === 'ACTIVE' ? null : ((o.pauseReason as never) ?? 'MANUAL'),
    nextRunAt: status === 'ACTIVE' ? (o.nextRunAt ?? new Date('2026-11-02T03:30:00.000Z')) : null,
    createdBy: ownerUserId,
    updatedBy: ownerUserId,
  });
}

/** Inserts snapshot rows directly (no generated column written). */
export async function makeSnapshots(
  societyId: number | null,
  kpiKey: string,
  points: { date: string; value: number }[],
  o: { unit?: KpiUnit; dimensionKey?: string } = {},
): Promise<void> {
  const at = new Date();
  await KpiSnapshot.bulkCreate(
    points.map(p => ({
      scope: societyId === null ? ('PLATFORM' as const) : ('SOCIETY' as const),
      societyId,
      snapshotDate: p.date,
      kpiKey,
      dimensionKey: o.dimensionKey ?? 'ALL',
      valueInt: p.value,
      unit: o.unit ?? 'COUNT',
      computedAt: at,
      createdAt: at,
      updatedAt: at,
    })),
    {
      fields: [
        'scope',
        'societyId',
        'snapshotDate',
        'kpiKey',
        'dimensionKey',
        'valueInt',
        'unit',
        'computedAt',
        'createdAt',
        'updatedAt',
      ],
    },
  );
}
