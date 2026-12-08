import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ScheduledReport, closeDb } from '../../../src/models';
import { setNow } from '../../../src/lib/clock';
import { drainQueues } from '../../../src/lib/queue';
import { kv } from '../../../src/lib/kv';
import { JOBS, KV } from '../../../src/modules/reports/reports.constants';
import { runReportsJob } from '../../../src/modules/reports/reports.jobs';
import { loadExport } from '../../../src/modules/reports/reports.exports.service';
import { makeSchedule, reportsWorld, resetReports, type ReportsWorld } from '../../helpers/reports';

/**
 * Integration (24.4 + 24.2/24.3 real seams): a scheduled delivery runs through the real `validateParams` / `readPage` and the real
 * ops.helpdesk_sla definition; BR-24-31/32: a recipient with only `reports.reports.view` (+ the report's rights) reads and downloads
 * the delivered export (`/reports/exports/rx_…`, the link of the delivery notice), while a requester still needs
 * `reports.reports.export` and a non-recipient gets 404.
 */
afterAll(async () => {
  await drainQueues();
  await closeDb();
});

describe('scheduled delivery to a view-only recipient (BR-24-31/32)', () => {
  let w: ReportsWorld;
  beforeAll(async () => {
    await resetReports();
    w = await reportsWorld('PREMIUM', 'Delivery CHS', ['chairman', 'committee_member', 'facility_manager']);
    setNow('2026-10-27T04:30:00Z'); // Tuesday 10:00 IST
  }, 180_000);

  it('the committee member recipient reads and downloads the delivered export; others keep the export rule', async () => {
    const cm = w.m.committee_member;
    // the committee member views reports but cannot export (ROLES 3.3, T24-28)
    const own = await cm.c(
      'post',
      '/reports/ops.helpdesk_sla/export',
      { format: 'CSV' },
      { headers: { 'Idempotency-Key': randomUUID() } },
    );
    expect(own.status).toBe(403);

    const s = await makeSchedule(w.sid, w.m.chairman.userId, {
      name: 'Weekly SLA for committee',
      reportKey: 'ops.helpdesk_sla',
      format: 'CSV',
      recipients: [{ type: 'ROLE', roleKey: 'committee_member' }],
      nextRunAt: new Date('2026-10-27T04:00:00Z'),
    });
    await runReportsJob(JOBS.scheduleDispatch);
    await drainQueues();
    const r = (await ScheduledReport.findByPk(s.id))!;
    expect([r.lastRunStatus, r.lastRunSkipped]).toEqual(['SUCCESS', 0]);

    const [jobId] = await kv().listAll(KV.exportsOfUser(w.sid, cm.userId));
    expect(jobId).toMatch(/^rx_/);
    expect(await loadExport(jobId!)).toMatchObject({ status: 'DONE', scheduleId: s.id, piiMasked: true });

    const get = await cm.c('get', `/reports/exports/${jobId}`);
    expect([get.status, get.body.data?.status]).toEqual([200, 'DONE']);
    const dl = await cm.c('get', `/reports/exports/${jobId}/download-url`);
    expect(dl.status).toBe(200);
    expect(dl.body.data.url).toEqual(expect.any(String));

    // the schedule owner (requester, holds reports.reports.export) downloads too
    expect((await w.m.chairman.c('get', `/reports/exports/${jobId}/download-url`)).status).toBe(200);
    // a member who is not a recipient: 404 (13 / 8.6)
    const fm = await w.m.facility_manager.c('get', `/reports/exports/${jobId}/download-url`);
    expect([fm.status, fm.body.code]).toEqual([404, 'NOT_FOUND']);
  });
});
