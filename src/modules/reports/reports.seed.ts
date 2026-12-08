import { SavedReport, ScheduledReport, Society, sequelize } from '../../models';
import { systemCtx } from '../../types/context';
import { members } from '../access-control/access-control.public';
import { entitlements } from '../subscriptions/subscriptions.public';
import { LIMIT_SCHEDULES } from './reports.constants';
import { nextRunAt } from './reports.schedules.next';
import { seedSocietySnapshots } from './reports.snapshots.seed';
import { writeRiskScores } from './reports.risk';

/**
 * Section 16 demo data, SKELETON (README section 7 "Seed"). Module 24 creates no seed rows of its own (7); the demo rows make the screens
 * non-empty. Each part fills its function and keeps it idempotent; foundation stubs report `skipped`. Sky Heights (PREMIUM) gets every
 * demo row; Green Park (STARTER) only KPI snapshots (no saved / scheduled / risk / anomaly data: its plan has none of those features).
 * Development only (never in production).
 */
export interface ReportsSeedReport {
  created: string[];
  skipped: string[];
}

export async function demoSocieties(): Promise<
  { sky: number | null; green: number | null } | { skipped: string }
> {
  if (process.env.NODE_ENV === 'production') return { skipped: 'production' };
  const [sky, green] = await Promise.all([
    Society.findOne({ where: { slug: 'sky-heights' }, attributes: ['id'] }),
    Society.findOne({ where: { slug: 'green-park' }, attributes: ['id'] }),
  ]);
  return { sky: sky?.id ?? null, green: green?.id ?? null };
}

/** 24.1: 90 days of `kpi_snapshots` (society KPIs of 5.5) for Sky Heights and Green Park. */
export async function seedKpiSnapshots(): Promise<ReportsSeedReport> {
  const demo = await demoSocieties();
  if ('skipped' in demo) return { created: [], skipped: [`kpi snapshots: ${demo.skipped}`] };
  const report: ReportsSeedReport = { created: [], skipped: [] };
  for (const [name, id] of [
    ['Sky Heights', demo.sky],
    ['Green Park', demo.green],
  ] as const) {
    if (!id) report.skipped.push(`kpi snapshots: ${name} not found`);
    else report.created.push(`${await seedSocietySnapshots(id)} kpi snapshots for ${name}`);
  }
  return report;
}
/** 24.4: two saved reports (one PRIVATE, one SHARED with treasurer) and one weekly schedule for Sky Heights. */
export async function seedSavedAndSchedules(): Promise<ReportsSeedReport> {
  const out: ReportsSeedReport = { created: [], skipped: [] };
  const soc = await demoSocieties();
  if ('skipped' in soc) return { created: [], skipped: [`saved reports and schedules: ${soc.skipped}`] };
  if (!soc.sky) return { created: [], skipped: ['saved reports and schedules: Sky Heights not seeded'] };
  const sid = soc.sky;
  const [chair] = await members.listForSociety(sid, { roleKeys: ['chairman'], statuses: ['ACTIVE'] });
  if (!chair) return { created: [], skipped: ['saved reports and schedules: Sky Heights has no chairman'] };
  const owner = chair.userId;
  const saved: {
    name: string;
    reportKey: string;
    params: Record<string, unknown>;
    shared: string[] | null;
  }[] = [
    {
      name: 'Overdue 90+ days over 5,000',
      reportKey: 'finance.defaulters',
      params: { minDaysOverdue: 90, minAmountPaise: 500000 },
      shared: null,
    },
    {
      name: 'Last month collections',
      reportKey: 'finance.collection_summary',
      params: { preset: 'LAST_MONTH' },
      shared: ['treasurer'],
    },
  ];
  for (const s of saved) {
    const [, made] = await SavedReport.findOrCreate({
      where: { societyId: sid, ownerUserId: owner, name: s.name },
      defaults: {
        societyId: sid,
        ownerUserId: owner,
        name: s.name,
        reportKey: s.reportKey,
        reportVersion: 1,
        paramsJson: s.params,
        visibility: s.shared ? 'SHARED' : 'PRIVATE',
        sharedRoleKeysJson: s.shared,
        createdBy: owner,
        updatedBy: owner,
      },
    });
    (made ? out.created : out.skipped).push(`saved report "${s.name}"`);
  }
  const name = 'Weekly helpdesk SLA';
  if (await ScheduledReport.findOne({ where: { societyId: sid, name }, attributes: ['id'] })) {
    out.skipped.push(`schedule "${name}"`);
    return out;
  }
  const slot = { frequency: 'WEEKLY' as const, dayOfWeek: 1, dayOfMonth: null, timeOfDay: '09:00' };
  await sequelize.transaction(async t => {
    await entitlements.consumeLimit(systemCtx('seed'), LIMIT_SCHEDULES as never, 1, {
      transaction: t,
      societyId: sid,
    });
    await ScheduledReport.create(
      {
        societyId: sid,
        ownerUserId: owner,
        name,
        reportKey: 'ops.helpdesk_sla',
        paramsJson: { preset: 'LAST_7_DAYS' },
        format: 'PDF',
        ...slot,
        recipientsJson: [
          { type: 'ROLE', roleKey: 'chairman' },
          { type: 'ROLE', roleKey: 'secretary' },
        ],
        status: 'ACTIVE',
        nextRunAt: nextRunAt(slot),
        createdBy: owner,
        updatedBy: owner,
      },
      { transaction: t },
    );
  });
  out.created.push(`schedule "${name}"`);
  return out;
}
/**
 * 24.5: latest `risk.default_score` unit rows for Sky Heights (PREMIUM) from its seeded payment behaviour (the nightly job's body; upsert,
 * so a re-run overwrites). Green Park (STARTER) has no risk feature and gets none.
 */
export async function seedRiskScores(): Promise<ReportsSeedReport> {
  const ids = await demoSocieties();
  if ('skipped' in ids) return { created: [], skipped: [`risk scores: ${ids.skipped}`] };
  if (!ids.sky) return { created: [], skipped: ['risk scores: no Sky Heights'] };
  const n = await writeRiskScores(ids.sky);
  return n
    ? { created: [`risk scores: ${n} flats (Sky Heights)`], skipped: [] }
    : { created: [], skipped: ['risk scores: no scored flats'] };
}
