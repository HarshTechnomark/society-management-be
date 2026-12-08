import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import ExcelJS from 'exceljs';
import { AuditLog, InboxItem, closeDb } from '../../../src/models';
import { advance, setNow } from '../../../src/lib/clock';
import { configureMemoryQueue, drainQueues } from '../../../src/lib/queue';
import { setRealtimeSink, type RealtimeEvent } from '../../../src/lib/realtime';
import { kv } from '../../../src/lib/kv';
import { resetRateLimits } from '../../../src/middlewares/rateLimit.middleware';
import { placeholderFiles } from '../../../src/modules/societies/societies.ports';
import { KV, LIMITS, PERM } from '../../../src/modules/reports/reports.constants';
import { setReportsSeams, type ValidatedParams } from '../../../src/modules/reports/reports.ports';
import { registerReport, type ColumnDef } from '../../../src/modules/reports/reports.registry';
import { cleanupExports, loadExport, saveExport } from '../../../src/modules/reports/reports.exports.service';
import { runReportsJob } from '../../../src/modules/reports/reports.jobs';
import { JOBS } from '../../../src/modules/reports/reports.constants';
import { maskRows } from '../../../src/modules/reports/reports.mask';
import {
  makeSavedReport,
  reportsWorld,
  resetReports,
  type Member,
  type ReportsWorld,
} from '../../helpers/reports';

import { computeAccess } from '../../../src/modules/access-control/access-control.public';
import { listRoutes } from '../../../src/modules/access-control/access-control.registry';
import { app } from '../../helpers/auth';

afterAll(closeDb);

/** Fake 24.2 seams (README: parts may set fakes): params echoed, rows generated, masking per `piiClass`. */
const COLS: ColumnDef[] = [
  { key: 'unitId', label: 'Unit id', type: 'INT', defaultVisible: false },
  { key: 'unitLabel', label: 'Flat', type: 'TEXT' },
  { key: 'ownerMobile', label: 'Mobile', type: 'PHONE' },
  { key: 'overduePaise', label: 'Overdue', type: 'MONEY' },
];
let TOTAL = 3;
const piiSeen: string[] = [];
let readFails: Error | null = null;
function fakeSeams() {
  registerReport({
    key: 'finance.defaulters',
    version: 1,
    columns: COLS,
    filters: [{ name: 'minDaysOverdue', type: 'INT' }],
    sortWhitelist: ['overduePaise'],
    defaultSort: null,
    rowKey: 'unitId',
    drill: [],
    read: async () => ({ rows: [], total: 0 }),
  });
  setReportsSeams({
    validateParams: async (_ctx, _key, input): Promise<ValidatedParams> => ({
      params: input.params ?? {},
      dates: { from: null, to: null, asOf: '2026-10-30' },
      columns: input.columns ?? null,
      sortBy: input.sortBy ?? null,
      sortDir: input.sortDir ?? 'DESC',
      warnings: [],
    }),
    readPage: async (_ctx, _key, _v, page, opts) => {
      piiSeen.push(opts.piiClass);
      if (readFails) throw readFails;
      const start = (page.page - 1) * page.limit;
      const n = Math.max(0, Math.min(page.limit, Math.min(TOTAL, 2000) - start));
      const rows = Array.from({ length: n }, (_, i) => ({
        unitId: start + i + 1,
        unitLabel: i === 0 && start === 0 ? '=HYPERLINK("x")' : `A-${start + i + 1}`,
        ownerMobile: '9876543111',
        overduePaise: 1234567,
      }));
      return { rows: maskRows(rows, COLS, opts.piiClass), total: TOTAL };
    },
  });
}

const idem = () => ({ headers: { 'Idempotency-Key': randomUUID() } });
const exp = (m: Member, body: Record<string, unknown>, key = 'finance.defaulters', o = idem()) =>
  m.c('post', `/reports/${key}/export`, body, o);
const inbox = async (templateKey: string, userId: number) =>
  InboxItem.count({ where: { templateKey, userId } });
const audits = (action: string, entityId: string) => AuditLog.findAll({ where: { action, entityId } });

describe('module 24 part 24.4: exports (6.2, 8.5, 8.6, BR-24-14…20)', () => {
  let w: ReportsWorld;
  const events: RealtimeEvent[] = [];
  beforeAll(async () => {
    await resetReports();
    configureMemoryQueue({ backoffMs: 1 });
    setRealtimeSink({ emit: e => events.push(e), disconnectSession: () => undefined });
    w = await reportsWorld('PREMIUM');
  }, 180_000);
  afterAll(() => setRealtimeSink(undefined));
  beforeEach(async () => {
    fakeSeams();
    TOTAL = 3;
    readFails = null;
    piiSeen.length = 0;
    await resetRateLimits();
    await kv().listClear(KV.exportsOfSociety(w.sid));
  });

  it('T24-21 lifecycle QUEUED → DONE, notice, realtime, download URL and audits; masked by default (T24-18)', async () => {
    const t = w.m.treasurer;
    const r = await exp(t, { format: 'XLSX', params: { minDaysOverdue: 90 } });
    expect(r.status, JSON.stringify(r.body)).toBe(202);
    expect(r.body.data).toMatchObject({
      status: 'QUEUED',
      reportKey: 'finance.defaulters',
      format: 'XLSX',
      rows: 3,
      fileId: null,
    });
    const jobId = r.body.data.jobId as string;
    expect(jobId).toMatch(/^rx_[0-9A-Z]{12}$/);
    await drainQueues();
    const s = await t.c('get', `/reports/exports/${jobId}`);
    expect(s.body.data).toMatchObject({
      status: 'DONE',
      progressPct: 100,
      rows: 3,
      errorCode: null,
      reportName: 'Defaulters',
    });
    expect(s.body.data.fileName).toMatch(/^finance\.defaulters_20261030_.+\.xlsx$/);
    expect(s.body.data.expiresAt).toBe('2026-11-06T04:35:00.000Z');
    // the file: masked numbers even though the treasurer may see contacts on screen (BR-24-14)
    const file = placeholderFiles.get(s.body.data.fileId)!;
    expect(file.purpose).toBe('EXPORT_FILE');
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.load(file.content as never);
    const cells = wb.worksheets[0]!.getSheetValues().flat().map(String);
    expect(cells).toContain('98XXXXX111');
    expect(cells).not.toContain('9876543111');
    expect(new Set(piiSeen)).toEqual(new Set(['masked']));
    const req = await audits('reports.export.requested', jobId);
    expect(req).toHaveLength(1);
    expect(req[0]!.after).toMatchObject({
      reportKey: 'finance.defaulters',
      format: 'XLSX',
      rows: 3,
      piiMasked: true,
    });
    expect(await inbox('reports.export_ready', t.userId)).toBe(1);
    // HIGH #1: the bell opens this export, not a constant path; LOW #14: "3 rows"
    const ready = (await InboxItem.findOne({
      where: { templateKey: 'reports.export_ready', userId: t.userId },
    }))!;
    expect(ready.deepLink).toBe(`/reports/exports/${jobId}`);
    expect(ready.body).toMatch(/^3 rows as XLSX\./);
    expect(
      events.some(
        e => e.event === 'reports.export.ready' && (e.payload as { jobId: string }).jobId === jobId,
      ),
    ).toBe(true);
    const d = await t.c('get', `/reports/exports/${jobId}/download-url`);
    expect(d.status).toBe(200);
    expect(d.headers['cache-control']).toBe('no-store');
    expect(d.body.data.url).toBe(`/api/v1/dev/files/${file.fileId}`);
    expect((await audits('reports.export.downloaded', jobId)).length).toBe(1);
    // listed newest first
    const list = await t.c('get', '/reports/exports');
    expect(list.body.data.map((j: { jobId: string }) => j.jobId)).toContain(jobId);
    expect(list.body.pagination.total).toBeGreaterThanOrEqual(1);
  });

  it('T24-19 unmasked: 403 without residents.contacts.view, 401 without a recent login', async () => {
    const perms = async (m: Member) => new Set((await computeAccess(w.sid, m.userId)).permissions);
    let without: Member | null = null;
    let withIt: Member | null = null;
    for (const m of Object.values(w.m)) {
      const p = await perms(m);
      if (!p.has(PERM.reportsExport) || !p.has('finance.billing.view')) continue;
      if (p.has(PERM.contactsView)) withIt ??= m;
      else without ??= m;
    }
    expect(without && withIt).toBeTruthy();
    const r1 = await exp(without!, { format: 'CSV', unmasked: true });
    expect([r1.status, r1.body.code]).toEqual([403, 'PERMISSION_DENIED']);
    advance(10 * 60_000);
    const stale = await exp(withIt!, { format: 'CSV', unmasked: true });
    expect([stale.status, stale.body.code]).toEqual([401, 'REAUTH_REQUIRED']);
    setNow('2026-10-30T04:35:00Z');
  });

  it('T24-20 row limits per format with the formats that fit in errors[]; one row less passes', async () => {
    for (const [format, max] of Object.entries(LIMITS.rowLimit)) {
      TOTAL = max + 1;
      const r = await exp(w.m.chairman, { format });
      expect([r.status, r.body.code], format).toEqual([422, 'EXPORT_TOO_LARGE']);
      expect(r.body.errors.every((e: { format: string }) => LIMITS.rowLimit[e.format as 'CSV'] > max)).toBe(
        true,
      );
    }
    TOTAL = 5000;
    const ok = await exp(w.m.chairman, { format: 'PDF' });
    expect(ok.status).toBe(202);
  });

  /** The in-process queue runs a job at once; re-queue the state and run the slot by hand to control the reader. */
  const requeue = async (jobId: string) => {
    await drainQueues();
    const s = (await loadExport(jobId))!;
    await saveExport({ ...s, status: 'QUEUED', fileId: null, attempts: 0, progressPct: 0 });
  };
  const runJob = (jobId: string) => runReportsJob(JOBS.export, { societyId: w.sid, jobId });

  it('edge 6: row count drift above the limit fails the job with EXPORT_TOO_LARGE and notifies', async () => {
    TOTAL = 10;
    const r = await exp(w.m.secretary, { format: 'PDF' });
    await requeue(r.body.data.jobId);
    TOTAL = 5001;
    await runJob(r.body.data.jobId);
    const s = await loadExport(r.body.data.jobId);
    expect([s!.status, s!.errorCode, s!.fileId]).toEqual(['FAILED', 'EXPORT_TOO_LARGE', null]);
    expect(await inbox('reports.export_failed', w.m.secretary.userId)).toBe(1);
    expect((await audits('reports.export.failed', s!.jobId)).length).toBe(1);
  });

  it('retries a failing read up to 3 attempts, then FAILED with the error code', async () => {
    const r = await exp(w.m.auditor, { format: 'CSV' });
    const jobId = r.body.data.jobId;
    await requeue(jobId);
    readFails = new Error('boom');
    for (let i = 1; i <= 2; i++) {
      await expect(runJob(jobId)).rejects.toThrow('boom');
      expect((await loadExport(jobId))!).toMatchObject({ status: 'QUEUED', attempts: i });
    }
    await runJob(jobId);
    const s = await loadExport(jobId);
    expect([s!.status, s!.errorCode, s!.attempts]).toEqual(['FAILED', 'INTERNAL_ERROR', 3]);
  });

  it('T24-22 download before DONE → 409 EXPORT_NOT_READY; after 7 days → 410 EXPORT_EXPIRED; cleanup marks EXPIRED', async () => {
    const t = w.m.treasurer;
    const r = await exp(t, { format: 'CSV' });
    const jobId = r.body.data.jobId;
    const early = await t.c('get', `/reports/exports/${jobId}/download-url`);
    // the in-process queue may already have run it; force the QUEUED state to test the rule
    const s = (await loadExport(jobId))!;
    await drainQueues();
    const done = (await loadExport(jobId))!;
    await saveExport({ ...s, status: 'QUEUED' });
    expect((await t.c('get', `/reports/exports/${jobId}/download-url`)).body.code).toBe('EXPORT_NOT_READY');
    expect([200, 409]).toContain(early.status);
    // 7 days later (the clock is not moved: sessions would expire): the job's expiry is in the past
    await saveExport({
      ...done,
      expiresAt: new Date(Date.parse('2026-10-30T04:35:00Z') - 1000).toISOString(),
    });
    expect((await t.c('get', `/reports/exports/${jobId}`)).body.data.status).toBe('EXPIRED');
    const g = await t.c('get', `/reports/exports/${jobId}/download-url`);
    expect([g.status, g.body.code]).toEqual([410, 'EXPORT_EXPIRED']);
    const out = await cleanupExports();
    expect(out.expired).toBeGreaterThanOrEqual(1);
    expect((await loadExport(jobId))!.status).toBe('EXPIRED');
    expect(placeholderFiles.get(done.fileId!)!.status).toBe('DELETED');
    await runReportsJob(JOBS.exportCleanup); // idempotent through the slot
  });

  it('cancel: only QUEUED (409 INVALID_STATE otherwise); only the requester', async () => {
    const t = w.m.treasurer;
    const r = await exp(t, { format: 'CSV' });
    const jobId = r.body.data.jobId;
    await drainQueues();
    expect((await t.c('post', `/reports/exports/${jobId}/cancel`, {})).body.code).toBe('INVALID_STATE');
    const s = (await loadExport(jobId))!;
    await saveExport({ ...s, status: 'QUEUED', fileId: null });
    expect((await w.m.chairman.c('post', `/reports/exports/${jobId}/cancel`, {})).status).toBe(404);
    const c = await t.c('post', `/reports/exports/${jobId}/cancel`, {});
    expect([c.status, c.body.data.status]).toEqual([200, 'CANCELLED']);
    // the job does nothing for a cancelled state
    await runReportsJob(JOBS.export, { societyId: w.sid, jobId });
    expect((await loadExport(jobId))!.status).toBe('CANCELLED');
  });

  it('T24-07 another user’s job and another society’s job are 404', async () => {
    const r = await exp(w.m.treasurer, { format: 'CSV' });
    const jobId = r.body.data.jobId;
    for (const path of [`/reports/exports/${jobId}`, `/reports/exports/${jobId}/download-url`])
      expect((await w.m.chairman.c('get', path)).status, path).toBe(404);
    const other = await reportsWorld('PREMIUM', 'Other CHS', ['chairman']);
    expect((await other.m.chairman.c('get', `/reports/exports/${jobId}`)).status).toBe(404);
    expect((await other.m.chairman.c('post', `/reports/exports/${jobId}/cancel`, {})).status).toBe(404);
  });

  it('T24-23 same Idempotency-Key → same job; different body → 409 IDEMPOTENCY_KEY_REUSED', async () => {
    const o = idem();
    const a = await exp(w.m.chairman, { format: 'CSV' }, 'finance.defaulters', o);
    const b = await exp(w.m.chairman, { format: 'CSV' }, 'finance.defaulters', o);
    expect(b.body.data.jobId).toBe(a.body.data.jobId);
    const c = await exp(w.m.chairman, { format: 'PDF' }, 'finance.defaulters', o);
    expect([c.status, c.body.code]).toEqual([409, 'IDEMPOTENCY_KEY_REUSED']);
  });

  it('T24-24 10 requests an hour per user; 3 active jobs per society → 429', async () => {
    const m = w.m.secretary;
    for (let i = 0; i < 10; i++) expect((await exp(m, { format: 'CSV' })).status).toBe(202);
    const r = await exp(m, { format: 'CSV' });
    expect([r.status, r.body.code]).toEqual([429, 'RATE_LIMITED']);
    await drainQueues();
    await resetRateLimits();
    // three active jobs of the society (state forced to QUEUED) block the fourth
    const ids = await kv().listAll(KV.exportsOfSociety(w.sid));
    for (const id of ids.slice(0, 3)) await saveExport({ ...(await loadExport(id))!, status: 'QUEUED' });
    const fourth = await exp(w.m.chairman, { format: 'CSV' });
    expect([fourth.status, fourth.body.code]).toEqual([429, 'RATE_LIMITED']);
  });

  it('format, plan, permission and validation errors (8.5)', async () => {
    const pack = await exp(
      w.m.chairman,
      { format: 'CSV', params: { month: '2026-10' } },
      'advanced.committee_pack',
    );
    expect([pack.status, pack.body.code]).toEqual([422, 'REPORT_FORMAT_NOT_SUPPORTED']);
    expect((await exp(w.m.chairman, { format: 'CSV', piiClass: 'unmasked' })).status).toBe(400);
    expect((await exp(w.m.chairman, { format: 'CSV', params: { piiClass: 'unmasked' } })).status).toBe(400);
    expect((await exp(w.m.chairman, { format: 'DOCX' })).status).toBe(400);
    expect((await exp(w.m.chairman, { format: 'CSV' }, 'finance.nope')).body.code).toBe('REPORT_NOT_FOUND');
    // T24-28 (README D11: Committee member instead of Society Admin)
    const cm = await exp(w.m.committee_member, { format: 'CSV' });
    expect([cm.status, cm.body.code]).toEqual([403, 'PERMISSION_DENIED']);
    // the Facility Manager lacks finance.billing.view (the report's requires)
    expect((await w.m.facility_manager.c('get', '/reports/exports')).status).toBe(200);
  });

  it('savedReportId supplies the setup; a saved report of another owner (PRIVATE) is 404', async () => {
    const mine = await makeSavedReport(w.sid, w.m.chairman.userId, {
      name: 'Mine',
      params: { minDaysOverdue: 30 },
    });
    const r = await exp(w.m.chairman, { format: 'CSV', savedReportId: mine.id });
    expect(r.status).toBe(202);
    expect((await loadExport(r.body.data.jobId))!.params).toEqual({ minDaysOverdue: 30 });
    const other = await exp(w.m.treasurer, { format: 'CSV', savedReportId: mine.id });
    expect(other.status).toBe(404);
  });

  it('T24-59 export and download-url refuse support sessions (route metadata)', async () => {
    const routes = listRoutes(app).filter(
      r => r.path === '/reports/:reportKey/export' || r.path === '/reports/exports/:jobId/download-url',
    );
    expect(routes).toHaveLength(2);
    for (const r of routes) expect((r as { noSupportAccess?: boolean }).noSupportAccess).toBe(true);
    expect(PERM.reportsExport).toBe('reports.reports.export');
  });
});
