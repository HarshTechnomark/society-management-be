import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { AuditLog, InboxItem, ScheduledReport, Society, SocietyMember, closeDb } from '../../../src/models';
import { now, setNow } from '../../../src/lib/clock';
import { drainQueues } from '../../../src/lib/queue';
import { resetRateLimits } from '../../../src/middlewares/rateLimit.middleware';
import { getUsage } from '../../../src/modules/subscriptions/entitlements.service';
import {
  invalidateMember,
  invalidateSociety,
} from '../../../src/modules/access-control/access-control.public';
import { JOBS, KV, LIMIT_SCHEDULES } from '../../../src/modules/reports/reports.constants';
import { setReportsSeams, type ValidatedParams } from '../../../src/modules/reports/reports.ports';
import { registerReport, type ColumnDef } from '../../../src/modules/reports/reports.registry';
import { runReportsJob } from '../../../src/modules/reports/reports.jobs';
import { loadExport } from '../../../src/modules/reports/reports.exports.service';
import { scheduleTiming } from '../../../src/modules/reports/reports.schedules.run';
import { seedSavedAndSchedules } from '../../../src/modules/reports/reports.seed';
import {
  makeSavedReport,
  makeSchedule,
  reportsWorld,
  resetReports,
  type Member,
  type ReportsWorld,
} from '../../helpers/reports';

import { kv } from '../../../src/lib/kv';

afterAll(closeDb);

const COLS: ColumnDef[] = [
  { key: 'category', label: 'Category', type: 'TEXT' },
  { key: 'tickets', label: 'Tickets', type: 'INT' },
];
let failReads = false;
const validated: string[] = [];
function fakeSeams() {
  for (const key of ['ops.helpdesk_sla', 'finance.defaulters'])
    registerReport({
      key,
      version: 1,
      columns: COLS,
      filters: [],
      sortWhitelist: [],
      defaultSort: null,
      rowKey: 'category',
      drill: [],
      read: async () => ({ rows: [], total: 0 }),
    });
  setReportsSeams({
    validateParams: async (_ctx, _key, input, mode): Promise<ValidatedParams> => {
      validated.push(mode);
      return {
        params: input.params ?? {},
        dates: { from: '2026-10-23', to: '2026-10-29', asOf: null },
        columns: input.columns ?? null,
        sortBy: input.sortBy ?? null,
        sortDir: input.sortDir ?? 'DESC',
        warnings: [],
      };
    },
    readPage: async (_ctx, _key, _v, _page, opts) => {
      if (failReads) throw new Error('reader down');
      expect(opts.piiClass).toBe('masked'); // BR-24-15
      return { rows: [{ category: 'Lift', tickets: 4 }], total: 1 };
    },
    renderCommitteePack: async () => ({
      content: Buffer.from('%PDF-1.4 pack'),
      failedSections: ['compliance'],
    }),
  });
}

const idem = () => ({ headers: { 'Idempotency-Key': randomUUID() } });
const create = (m: Member, body: Record<string, unknown>) => m.c('post', '/reports/schedules', body, idem());
const body = (name: string, o: Record<string, unknown> = {}) => ({
  name,
  reportKey: 'ops.helpdesk_sla',
  params: { preset: 'LAST_7_DAYS' },
  format: 'PDF',
  frequency: 'WEEKLY',
  dayOfWeek: 1,
  timeOfDay: '09:00',
  recipients: [{ type: 'ROLE', roleKey: 'treasurer' }],
  ...o,
});
const inbox = (templateKey: string) => InboxItem.findAll({ where: { templateKey }, attributes: ['userId'] });
const run = (sid: number, scheduleId: number, extra: Record<string, unknown> = {}) =>
  runReportsJob(JOBS.scheduledRun, { societyId: sid, scheduleId, ...extra });

describe('module 24 part 24.4: schedules (5.7, 6.3, 8.8)', () => {
  let w: ReportsWorld;
  beforeAll(async () => {
    await resetReports();
    w = await reportsWorld('PREMIUM');
  }, 180_000);
  beforeEach(async () => {
    fakeSeams();
    failReads = false;
    setNow('2026-10-27T04:30:00Z'); // Tuesday 10:00 IST
    await resetRateLimits();
  });

  it('create → 201 ACTIVE with nextRunAt Monday 09:00 IST (T24-43), nextRuns, audit, limit consumed', async () => {
    const before = (await getUsage(w.sid, LIMIT_SCHEDULES as never)).used;
    const r = await create(w.m.secretary, body('Helpdesk weekly'));
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    expect(r.body.data).toMatchObject({
      name: 'Helpdesk weekly',
      reportName: 'Helpdesk and SLA',
      status: 'ACTIVE',
      pauseReason: null,
      nextRunAt: '2026-11-02T03:30:00.000Z',
      nextRuns: ['2026-11-02T03:30:00.000Z', '2026-11-09T03:30:00.000Z', '2026-11-16T03:30:00.000Z'],
      lastRunStatus: null,
      consecutiveFailures: 0,
      recipients: [{ type: 'ROLE', roleKey: 'treasurer' }],
      isMine: true,
      version: 1,
    });
    expect(validated).toContain('schedule');
    expect((await getUsage(w.sid, LIMIT_SCHEDULES as never)).used).toBe(before + 1);
    expect(
      await AuditLog.count({
        where: { action: 'reports.schedule.created', entityId: String(r.body.data.id) },
      }),
    ).toBe(1);
    const dup = await create(w.m.secretary, body('Helpdesk weekly'));
    expect([dup.status, dup.body.code]).toEqual([409, 'DUPLICATE']);
  });

  it('422 rules: CUSTOM / from-to, asOf other than TODAY, minutes, day per frequency, committee pack monthly, format', async () => {
    const bad = async (o: Record<string, unknown>, code = 'SCHEDULE_INVALID') => {
      const r = await create(w.m.secretary, body(`Bad ${randomUUID().slice(0, 6)}`, o));
      expect([r.status, r.body.code], JSON.stringify(o)).toEqual([422, code]);
    };
    await bad({ params: { preset: 'CUSTOM', from: '2026-10-01', to: '2026-10-10' } });
    await bad({ params: { asOf: '2026-10-01' } });
    await bad({ timeOfDay: '09:07' });
    await bad({ frequency: 'DAILY' }); // dayOfWeek given for DAILY
    await bad({ frequency: 'MONTHLY', dayOfWeek: undefined });
    await bad({ reportKey: 'advanced.committee_pack', params: { month: 'LAST_MONTH' } });
    await bad(
      {
        reportKey: 'advanced.committee_pack',
        format: 'CSV',
        frequency: 'MONTHLY',
        dayOfWeek: undefined,
        dayOfMonth: 1,
      },
      'REPORT_FORMAT_NOT_SUPPORTED',
    );
    const v = await create(w.m.secretary, body('Bad day', { dayOfMonth: 31 }));
    expect(v.status).toBe(400);
  });

  it('recipients: duplicates / unknown role / inactive user → 422; unknown user → 404; USER recipient carries a name', async () => {
    const r = (recipients: unknown[]) =>
      create(w.m.secretary, body(`R ${randomUUID().slice(0, 6)}`, { recipients }));
    expect(
      (
        await r([
          { type: 'ROLE', roleKey: 'treasurer' },
          { type: 'ROLE', roleKey: 'treasurer' },
        ])
      ).body.code,
    ).toBe('SCHEDULE_RECIPIENTS_INVALID');
    expect((await r([{ type: 'ROLE', roleKey: 'astronaut' }])).body.code).toBe('SCHEDULE_RECIPIENTS_INVALID');
    expect((await r([{ type: 'USER', userId: 999999999 }])).status).toBe(404);
    const ok = await r([{ type: 'USER', userId: w.m.treasurer.userId }]);
    expect(ok.status).toBe(201);
    expect(ok.body.data.recipients).toEqual([
      { type: 'USER', userId: w.m.treasurer.userId, name: 'treasurer' },
    ]);
  });

  it('T24-28 Committee member (view only) → 403 on create and list; T24-27 Starter → 402', async () => {
    expect((await create(w.m.committee_member, body('CM'))).status).toBe(403);
    expect((await w.m.committee_member.c('get', '/reports/schedules')).status).toBe(403);
    const starter = await reportsWorld('STARTER', 'Starter sched CHS', ['chairman']);
    const s = await create(starter.m.chairman, body('Starter'));
    expect([s.status, s.body.code]).toEqual([402, 'FEATURE_NOT_IN_PLAN']);
  });

  it('T24-42 the 21st schedule → 402 USAGE_LIMIT_EXCEEDED; deleting one frees a slot (and audits)', async () => {
    const used = (await getUsage(w.sid, LIMIT_SCHEDULES as never)).used;
    const made: number[] = [];
    for (let i = used; i < 20; i++) {
      const r = await create(w.m.chairman, body(`Fill ${i}`));
      expect(r.status, JSON.stringify(r.body)).toBe(201);
      made.push(r.body.data.id);
    }
    const over = await create(w.m.chairman, body('Twenty-first'));
    expect([over.status, over.body.code]).toEqual([402, 'USAGE_LIMIT_EXCEEDED']);
    expect((await w.m.chairman.c('delete', `/reports/schedules/${made[0]}`)).status).toBe(204);
    expect(
      await AuditLog.count({ where: { action: 'reports.schedule.deleted', entityId: String(made[0]) } }),
    ).toBe(1);
    expect((await create(w.m.chairman, body('Twenty-first'))).status).toBe(201);
    // clean up so later tests have room
    for (const id of made.slice(1)) await w.m.chairman.c('delete', `/reports/schedules/${id}`);
  });

  it('T24-47 state rules; pause/resume audits; PATCH version and recompute; list filter', async () => {
    const r = await create(w.m.secretary, body('States'));
    const id = r.body.data.id;
    const p = await w.m.secretary.c('post', `/reports/schedules/${id}/pause`, {});
    expect(p.body.data).toMatchObject({ status: 'PAUSED', pauseReason: 'MANUAL', nextRunAt: null });
    expect((await w.m.secretary.c('post', `/reports/schedules/${id}/pause`, {})).body.code).toBe(
      'INVALID_STATE',
    );
    const res = await w.m.secretary.c('post', `/reports/schedules/${id}/resume`, {});
    expect(res.body.data).toMatchObject({ status: 'ACTIVE', nextRunAt: '2026-11-02T03:30:00.000Z' });
    expect((await w.m.secretary.c('post', `/reports/schedules/${id}/resume`, {})).body.code).toBe(
      'INVALID_STATE',
    );
    await ScheduledReport.update(
      { status: 'AUTO_PAUSED', pauseReason: 'FAILURES', nextRunAt: null },
      { where: { id } },
    );
    const rn = await w.m.secretary.c('post', `/reports/schedules/${id}/run-now`, {}, idem());
    expect([rn.status, rn.body.code]).toEqual([409, 'INVALID_STATE']);
    expect(
      await AuditLog.count({
        where: { action: ['reports.schedule.paused', 'reports.schedule.resumed'], entityId: String(id) },
      }),
    ).toBe(2);
    const cur = (await ScheduledReport.findByPk(id))!;
    const patch = await w.m.secretary.c('patch', `/reports/schedules/${id}`, {
      frequency: 'MONTHLY',
      dayOfMonth: 28,
      timeOfDay: '23:55',
      version: cur.version,
    });
    expect(patch.status, JSON.stringify(patch.body)).toBe(200);
    expect(patch.body.data).toMatchObject({
      frequency: 'MONTHLY',
      dayOfWeek: null,
      dayOfMonth: 28,
      nextRunAt: null,
    });
    const stale = await w.m.secretary.c('patch', `/reports/schedules/${id}`, {
      name: 'x y',
      version: cur.version,
    });
    expect(stale.body.code).toBe('STALE_VERSION');
    const list = await w.m.secretary.c('get', '/reports/schedules?status=AUTO_PAUSED');
    expect(list.body.data.map((s: { id: number }) => s.id)).toContain(id);
  });

  it('T24-08 another society’s schedule is 404 and unchanged', async () => {
    const other = await reportsWorld('PREMIUM', 'Other sched CHS', ['chairman']);
    const theirs = await makeSchedule(other.sid, other.m.chairman.userId, { name: 'Theirs' });
    expect(
      (await w.m.chairman.c('patch', `/reports/schedules/${theirs.id}`, { name: 'Mine', version: 1 })).status,
    ).toBe(404);
    for (const a of ['pause', 'resume'])
      expect((await w.m.chairman.c('post', `/reports/schedules/${theirs.id}/${a}`, {})).status).toBe(404);
    expect((await w.m.chairman.c('get', `/reports/schedules/${theirs.id}`)).status).toBe(404);
    expect((await w.m.chairman.c('delete', `/reports/schedules/${theirs.id}`)).status).toBe(404);
    expect((await ScheduledReport.findByPk(theirs.id))!.name).toBe('Theirs');
  });

  it('dispatch enqueues due schedules once and advances nextRunAt; run delivers SUCCESS with an rx_ link', async () => {
    const s = await makeSchedule(w.sid, w.m.chairman.userId, {
      name: 'Due now',
      recipients: [{ type: 'ROLE', roleKey: 'secretary' }],
      nextRunAt: new Date('2026-10-27T04:00:00Z'),
    });
    await runReportsJob(JOBS.scheduleDispatch);
    await drainQueues();
    const r = (await ScheduledReport.findByPk(s.id))!;
    expect(r.nextRunAt!.toISOString()).toBe('2026-11-02T03:30:00.000Z');
    expect([r.lastRunStatus, r.lastRunSkipped, r.consecutiveFailures]).toEqual(['SUCCESS', 0, 0]);
    expect(r.lastExportFileId).toBeTruthy();
    const notes = await InboxItem.findAll({
      where: { templateKey: 'reports.scheduled_delivery', userId: w.m.secretary.userId },
    });
    expect(notes.length).toBe(1);
    const [jobId] = await kv().listAll(KV.exportsOfUser(w.sid, w.m.secretary.userId));
    expect(notes[0]!.deepLink).toBe(`/reports/exports/${jobId}`);
    // the recipient reads the delivered export and gets a download URL
    const job = await loadExport(jobId);
    expect(job).toMatchObject({ status: 'DONE', scheduleId: s.id, piiMasked: true });
    expect((await w.m.secretary.c('get', `/reports/exports/${jobId}`)).body.data.status).toBe('DONE');
    expect((await w.m.secretary.c('get', `/reports/exports/${jobId}/download-url`)).status).toBe(200);
    expect(await AuditLog.count({ where: { action: 'reports.schedule.run', entityId: String(s.id) } })).toBe(
      1,
    );
    // the same slot again does nothing
    await run(w.sid, s.id!, { slot: Math.floor(new Date('2026-10-27T04:00:00Z').getTime() / 1000) });
    expect(await AuditLog.count({ where: { action: 'reports.schedule.run', entityId: String(s.id) } })).toBe(
      1,
    );
    await runReportsJob(JOBS.scheduleDispatch);
    expect(await AuditLog.count({ where: { action: 'reports.schedule.run', entityId: String(s.id) } })).toBe(
      1,
    );
  });

  it('T24-44 one of three recipients lost access → PARTIAL, lastRunSkipped 1, two notices', async () => {
    const s = await makeSchedule(w.sid, w.m.chairman.userId, {
      name: 'Partial',
      recipients: [
        { type: 'USER', userId: w.m.treasurer.userId },
        { type: 'USER', userId: w.m.auditor.userId },
        { type: 'USER', userId: w.m.facility_manager.userId }, // no reports permission for ops? helpdesk view decides
      ],
    });
    // the Facility Manager holds helpdesk rights; take the treasurer out instead
    await SocietyMember.update(
      { status: 'ENDED', endedAt: now() },
      { where: { societyId: w.sid, userId: w.m.accountant.userId } },
    );
    await ScheduledReport.update(
      {
        recipientsJson: [
          { type: 'USER', userId: w.m.chairman.userId },
          { type: 'USER', userId: w.m.secretary.userId },
          { type: 'USER', userId: w.m.accountant.userId },
        ],
      },
      { where: { id: s.id } },
    );
    await invalidateMember(w.sid, w.m.accountant.userId);
    await invalidateSociety(w.sid);
    const before = (await inbox('reports.scheduled_delivery')).length;
    await run(w.sid, s.id!, { manual: true });
    const r = (await ScheduledReport.findByPk(s.id))!;
    expect([r.lastRunStatus, r.lastRunSkipped]).toEqual(['PARTIAL', 1]);
    expect((await inbox('reports.scheduled_delivery')).length - before).toBe(2);
  });

  it('T24-45 failures: retries, then FAILED + notice; the third failure auto-pauses (FAILURES); manual resume resets', async () => {
    scheduleTiming.retryDelayMs = () => 0;
    failReads = true;
    const s = await makeSchedule(w.sid, w.m.chairman.userId, {
      name: 'Flaky',
      recipients: [{ type: 'ROLE', roleKey: 'secretary' }],
    });
    for (let i = 1; i <= 3; i++) {
      await run(w.sid, s.id!, { manual: true, requestId: `n${i}` });
      await drainQueues();
      const r = (await ScheduledReport.findByPk(s.id))!;
      expect([r.lastRunStatus, r.consecutiveFailures], `run ${i}`).toEqual(['FAILED', i]);
    }
    const r = (await ScheduledReport.findByPk(s.id))!;
    expect([r.status, r.pauseReason, r.nextRunAt]).toEqual(['AUTO_PAUSED', 'FAILURES', null]);
    expect(
      (await inbox('reports.schedule_failed')).filter(x => x.userId === w.m.chairman.userId).length,
    ).toBeGreaterThanOrEqual(3);
    expect((await inbox('reports.schedule_paused')).some(x => x.userId === w.m.chairman.userId)).toBe(true);
    // the schedule notices open the hub's Scheduled tab (there is no /reports/schedules screen)
    const links = await InboxItem.findAll({
      where: {
        templateKey: ['reports.schedule_failed', 'reports.schedule_paused'],
        userId: w.m.chairman.userId,
      },
      attributes: ['deepLink'],
    });
    expect(new Set(links.map(x => x.deepLink))).toEqual(new Set(['/reports?tab=scheduled']));
    failReads = false;
    const res = await w.m.chairman.c('post', `/reports/schedules/${s.id}/resume`, {});
    expect(res.body.data).toMatchObject({ status: 'ACTIVE', consecutiveFailures: 0 });
  });

  it('edge 8: no recipient left → FAILED NO_RECIPIENTS; edge 7: owner left → AUTO_PAUSED OWNER_LOST, another holder takes it over', async () => {
    const lonely = await makeSchedule(w.sid, w.m.chairman.userId, {
      name: 'Nobody',
      recipients: [{ type: 'USER', userId: w.m.accountant.userId }], // ended in an earlier test
    });
    await run(w.sid, lonely.id!, { manual: true });
    const l = (await ScheduledReport.findByPk(lonely.id))!;
    expect([l.lastRunStatus, l.lastError]).toEqual(['FAILED', 'NO_RECIPIENTS']);

    const s = await makeSchedule(w.sid, w.m.auditor.userId, { name: 'Owner leaves' });
    await SocietyMember.update(
      { status: 'ENDED', endedAt: now() },
      { where: { societyId: w.sid, userId: w.m.auditor.userId } },
    );
    await invalidateMember(w.sid, w.m.auditor.userId);
    await invalidateSociety(w.sid);
    await run(w.sid, s.id!, { slot: 1 });
    const r = (await ScheduledReport.findByPk(s.id))!;
    expect([r.status, r.pauseReason]).toEqual(['AUTO_PAUSED', 'OWNER_LOST']);
    const res = await w.m.secretary.c('post', `/reports/schedules/${s.id}/resume`, {});
    expect(res.body.data).toMatchObject({
      status: 'ACTIVE',
      ownerUserId: w.m.secretary.userId,
      isMine: true,
    });
  });

  it('T24-46 suspension sweep pauses, reactivation resumes with a future nextRunAt and no catch-up run', async () => {
    const s = await makeSchedule(w.sid, w.m.chairman.userId, {
      name: 'Suspend me',
      nextRunAt: new Date('2026-11-02T03:30:00Z'),
    });
    await Society.update(
      { status: 'SUSPENDED', suspendedAt: new Date(), suspensionCause: 'MANUAL' } as never,
      { where: { id: w.sid } },
    );
    await runReportsJob(JOBS.scheduleDispatch);
    let r = (await ScheduledReport.findByPk(s.id))!;
    expect([r.status, r.pauseReason, r.nextRunAt]).toEqual(['AUTO_PAUSED', 'SOCIETY_SUSPENDED', null]);
    setNow('2026-11-10T04:30:00Z'); // two slots missed
    await Society.update({ status: 'ACTIVE', suspendedAt: null, suspensionCause: null } as never, {
      where: { id: w.sid },
    });
    await runReportsJob(JOBS.scheduleDispatch);
    await drainQueues();
    r = (await ScheduledReport.findByPk(s.id))!;
    expect(r.status).toBe('ACTIVE');
    expect(r.nextRunAt!.toISOString()).toBe('2026-11-16T03:30:00.000Z');
    expect(r.lastRunAt).toBeNull();
  });

  it('run-now enqueues once per key and does not move nextRunAt; committee pack runs through the 24.5 seam', async () => {
    const s = await makeSchedule(w.sid, w.m.chairman.userId, {
      name: 'Run now',
      recipients: [{ type: 'ROLE', roleKey: 'secretary' }],
    });
    const o = idem();
    const a = await w.m.chairman.c('post', `/reports/schedules/${s.id}/run-now`, {}, o);
    expect(a.status, JSON.stringify(a.body)).toBe(200);
    await drainQueues();
    const r = (await ScheduledReport.findByPk(s.id))!;
    expect([r.lastRunStatus, r.nextRunAt!.toISOString()]).toEqual(['SUCCESS', '2026-11-02T03:30:00.000Z']);
    const pack = await makeSchedule(w.sid, w.m.chairman.userId, {
      name: 'Pack',
      reportKey: 'advanced.committee_pack',
      frequency: 'MONTHLY',
      dayOfMonth: 1,
      params: { month: 'LAST_MONTH' },
      recipients: [{ type: 'ROLE', roleKey: 'chairman' }],
    });
    await run(w.sid, pack.id!, { manual: true });
    const p = (await ScheduledReport.findByPk(pack.id))!;
    expect(p.lastRunStatus).toBe('SUCCESS');
  });

  it('seed: two saved reports and one weekly schedule for Sky Heights, idempotent', async () => {
    await Society.update({ slug: 'sky-heights' }, { where: { id: w.sid } });
    const a = await seedSavedAndSchedules();
    expect(a.created).toHaveLength(3);
    const b = await seedSavedAndSchedules();
    expect([b.created.length, b.skipped.length]).toEqual([0, 3]);
    await makeSavedReport(w.sid, w.m.chairman.userId, { name: 'unused' });
  });
});
