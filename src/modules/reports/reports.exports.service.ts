import { randomBytes } from 'node:crypto';
import { Op } from 'sequelize';
import { SavedReport, ScheduledReport, Society, sequelize } from '../../models';
import { kv } from '../../lib/kv';
import { env } from '../../lib/env';
import { logger } from '../../lib/logger';
import { addDays, now, nowMs } from '../../lib/clock';
import { enqueue } from '../../lib/queue';
import { emitToUser } from '../../lib/realtime';
import { audit } from '../../utils/audit';
import {
  AppError,
  ConflictError,
  ForbiddenError,
  GoneError,
  NotFoundError,
  RateLimitedError,
  UnprocessableError,
  ValidationError,
} from '../../utils/errors';
import { systemCtx, type Ctx } from '../../types/context';
import { notify } from '../communication/communication.public';
import { societyPorts } from '../societies/societies.ports';
import {
  ACTIVE_EXPORT_STATUSES,
  AUDIT,
  ENTITY,
  ENT,
  ERR,
  EVENTS,
  EXPORT_FORMATS,
  JOBS,
  KV,
  LIMITS,
  NOTIFY,
  PACK_SECTIONS,
  PERM,
  REPORTS_QUEUE,
  type ExportFormat,
  type ExportStatus,
  type PackSection,
  type PiiClass,
  type SortDir,
} from './reports.constants';
import { reportsSeams, type ValidatedParams } from './reports.ports';
import { reportDefinition, reportMeta, type ColumnDef, type ReportMeta } from './reports.registry';
import { isReadTimeout } from './reports.readers';
import { pagination } from './reports.paging';
import { societyToday } from './reports.dates';
import { piiClassFor } from './reports.mask';
import { exportEmailLink, exportLink, rowsLabel } from './reports.links';
import type { ExportJobDto, ExportState, ListResult } from './reports.types';
import { CONTENT_TYPE, EXTENSION, writeExport, type ExportTable } from './reports.writers';
import {
  activePermissions,
  assertPlan,
  assertRecentAuth,
  canExport,
  canView,
  memberCtx,
  reportPlanKeys,
  societyIdOf,
  userIdOf,
} from './reports.exports.access';
import { visibleSaved } from './reports.saved.service';

/**
 * Part 24.4 (README section 7): export requests and jobs (6.2, 8.5, 8.6, 9.1, BR-24-14…20). Job state lives in the KV store (README D2)
 * under `reports:export:<jobId>`; a job id is listed for its requester (and, for scheduled deliveries, for every recipient) and for the
 * society (the 3-active limit). Files go through module 05's files port (README D3).
 */
export interface ExportRequest {
  format: ExportFormat;
  params?: Record<string, unknown>;
  columns?: string[];
  sortBy?: string;
  sortDir?: SortDir;
  unmasked?: boolean;
  savedReportId?: number;
}

/** KV state of a job: the foundation `ExportState` plus the validated setup, retry count and scheduled-delivery recipients. */
export interface StoredExport extends ExportState {
  dates: ValidatedParams['dates'];
  warnings: string[];
  attempts: number;
  /** Scheduled deliveries (BR-24-32): recipients who may read and download the job besides its requester. */
  recipientUserIds: number[];
}

const CROCKFORD = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
/** README D12: `rx_` + 12 Crockford characters (7 of time, 5 random). */
export function newExportJobId(): string {
  let t = nowMs();
  let time = '';
  for (let i = 0; i < 7; i++) {
    time = CROCKFORD[t % 32] + time;
    t = Math.floor(t / 32);
  }
  let tail = '';
  for (const b of randomBytes(5)) tail += CROCKFORD[b % 32];
  return `rx_${time}${tail}`;
}

const ttlDays = (): number => env().REPORTS_EXPORT_TTL_DAYS;
const DAY_S = 86_400;

// ------------------------------------------------------------------ KV state
export async function loadExport(jobId: string): Promise<StoredExport | null> {
  const raw = await kv().cacheGet(KV.exportState(jobId));
  return raw ? (JSON.parse(raw) as StoredExport) : null;
}
/** TTL: the 7 days plus one, so an `EXPIRED` state stays readable for a day (README D2). */
export async function saveExport(s: StoredExport): Promise<void> {
  const base = s.expiresAt
    ? new Date(s.expiresAt).getTime()
    : new Date(s.requestedAt).getTime() + ttlDays() * DAY_S * 1000;
  const ttl = Math.max(60, Math.ceil((base - nowMs()) / 1000) + DAY_S);
  await kv().cacheSet(KV.exportState(s.jobId), JSON.stringify(s), ttl);
}
async function listJob(s: StoredExport, userIds: number[]): Promise<void> {
  for (const u of new Set(userIds)) await kv().listPush(KV.exportsOfUser(s.societyId, u), s.jobId, 200);
  await kv().listPush(KV.exportsOfSociety(s.societyId), s.jobId, 500);
}

/** The status shown: a `DONE` job past its expiry reads as `EXPIRED` even before the cleanup job ran. */
export const effectiveStatus = (s: StoredExport): ExportStatus =>
  s.status === 'DONE' && s.expiresAt && new Date(s.expiresAt).getTime() <= nowMs() ? 'EXPIRED' : s.status;

export function toDto(s: StoredExport): ExportJobDto {
  return {
    jobId: s.jobId,
    status: effectiveStatus(s),
    reportKey: s.reportKey,
    reportName: reportMeta(s.reportKey)?.name ?? s.reportKey,
    format: s.format,
    rows: s.rows,
    progressPct: s.progressPct,
    fileId: s.fileId,
    fileName: s.fileName,
    sizeBytes: s.sizeBytes,
    requestedAt: s.requestedAt,
    finishedAt: s.finishedAt,
    expiresAt: s.expiresAt,
    errorCode: s.errorCode,
    failedSections: s.failedSections ?? [],
  };
}

/** 13 / 8.6: the job of this society read by its requester or a recipient; anything else is `404 NOT_FOUND`. */
async function visibleJob(ctx: Ctx, jobId: string): Promise<StoredExport> {
  const s = await loadExport(jobId);
  const me = userIdOf(ctx);
  if (!s || s.societyId !== societyIdOf(ctx) || (s.userId !== me && !(s.recipientUserIds ?? []).includes(me)))
    throw new NotFoundError(ERR.notFound, 'Export not found');
  return s;
}

// ------------------------------------------------------------------ table building (shared with scheduled runs)
/**
 * Columns written to the file: the chosen keys in their order, else the default-visible columns. A read result's own `columns` (24.3
 * views, README 4.2) replace the definition's: `result.columns ?? def.columns`.
 */
export function exportColumns(
  meta: ReportMeta,
  chosen: string[] | null,
  resultColumns?: readonly ColumnDef[],
): ColumnDef[] {
  const def = reportDefinition(meta.key);
  if (!def) throw new NotFoundError(ERR.reportNotFound, 'Report not found');
  const all = resultColumns ?? def.columns;
  if (chosen?.length) {
    const byKey = new Map(all.map(c => [c.key, c]));
    const picked = chosen.map(k => byKey.get(k)).filter((c): c is ColumnDef => Boolean(c));
    if (picked.length) return picked;
  }
  return all.filter(c => c.defaultVisible !== false);
}
export function filterLines(v: Pick<ValidatedParams, 'params' | 'dates'>): string[] {
  const out: string[] = [];
  if (v.dates.from && v.dates.to) out.push(`Period: ${v.dates.from} to ${v.dates.to}`);
  if (v.dates.asOf) out.push(`As of: ${v.dates.asOf}`);
  for (const [k, val] of Object.entries(v.params)) {
    if (['preset', 'from', 'to', 'asOf'].includes(k) || val === null || val === undefined) continue;
    out.push(`${k}: ${Array.isArray(val) ? val.join(', ') : String(val)}`);
  }
  return out;
}
export const periodLabel = (v: Pick<ValidatedParams, 'dates' | 'params'>): string =>
  v.dates.from && v.dates.to
    ? `${v.dates.from} to ${v.dates.to}`
    : v.dates.asOf
      ? `as of ${v.dates.asOf}`
      : typeof v.params.month === 'string'
        ? v.params.month
        : 'current data';

const isPack = (meta: ReportMeta) => meta.key === 'advanced.committee_pack';
function packInput(v: Pick<ValidatedParams, 'params' | 'dates'>): { month: string; sections: PackSection[] } {
  const month =
    typeof v.params.month === 'string' ? v.params.month : (v.dates.from ?? v.dates.asOf ?? '').slice(0, 7);
  const asked = Array.isArray(v.params.sections) ? (v.params.sections as string[]) : [...PACK_SECTIONS];
  return { month, sections: PACK_SECTIONS.filter(s => asked.includes(s)) };
}

export interface Produced {
  content: Buffer;
  rows: number;
  failedSections: string[];
}
/**
 * Reads every page (1,000 rows a call, job deadline) and writes the file. Row count drift above the format limit fails with
 * `EXPORT_TOO_LARGE` (edge case 6). The committee pack goes through the 24.5 seam.
 */
export async function produceExport(
  ctx: Ctx,
  meta: ReportMeta,
  v: ValidatedParams,
  format: ExportFormat,
  piiClass: PiiClass,
  onProgress?: (pct: number) => Promise<void>,
): Promise<Produced> {
  const societyId = societyIdOf(ctx);
  if (isPack(meta)) {
    const input = packInput(v);
    const out = await reportsSeams().renderCommitteePack(ctx, societyId, { ...input, format });
    return { content: out.content, rows: input.sections.length, failedSections: out.failedSections };
  }
  let columns = exportColumns(meta, v.columns);
  const limit = LIMITS.exportPageRows;
  const deadlineMs = env().REPORTS_JOB_TIMEOUT_MS;
  const rows: Record<string, unknown>[] = [];
  let totals: Record<string, unknown> | undefined;
  for (let page = 1; ; page++) {
    const r = await reportsSeams().readPage(ctx, meta.key, v, { page, limit }, { piiClass, deadlineMs });
    if (page === 1) {
      totals = r.totals;
      if (r.columns) columns = exportColumns(meta, v.columns, r.columns);
    }
    if (r.total > LIMITS.rowLimit[format] || rows.length + r.rows.length > LIMITS.rowLimit[format])
      throw new UnprocessableError(ERR.exportTooLarge, 'The report has more rows than this format allows');
    rows.push(...r.rows);
    if (onProgress) await onProgress(r.total ? Math.min(99, Math.floor((rows.length * 100) / r.total)) : 99);
    if (!r.rows.length || rows.length >= r.total || r.rows.length < limit) break;
  }
  const society = await Society.findByPk(societyId, { attributes: ['name', 'timezone'] });
  const table: ExportTable = {
    title: meta.name,
    societyName: society?.name ?? ctx.society?.name ?? '',
    timezone: society?.timezone || ctx.society?.timezone || 'Asia/Kolkata',
    generatedAt: now().toISOString(),
    filters: filterLines(v),
    columns,
    rows,
    totals,
  };
  return { content: await writeExport(format, table), rows: rows.length, failedSections: [] };
}

/** 8.6 file name `<reportKey>_<YYYYMMDD>_<society-slug>.<ext>` (society-local date). */
export async function exportFileName(
  societyId: number,
  reportKey: string,
  format: ExportFormat,
): Promise<string> {
  const s = await Society.findByPk(societyId, { attributes: ['slug', 'timezone'] });
  const day = societyToday(s?.timezone || 'Asia/Kolkata').replace(/-/g, '');
  return `${reportKey}_${day}_${s?.slug ?? societyId}.${EXTENSION[format]}`;
}
export async function storeExportFile(
  societyId: number,
  ownerUserId: number,
  reportKey: string,
  format: ExportFormat,
  content: Buffer,
): Promise<{ fileId: number; fileName: string; sizeBytes: number }> {
  const fileName = await exportFileName(societyId, reportKey, format);
  const stored = await societyPorts().files.storeSystemFile({
    societyId,
    purpose: 'EXPORT_FILE',
    content,
    name: fileName,
    contentType: CONTENT_TYPE[format],
    ownerUserId,
  });
  return { fileId: stored.fileId, fileName, sizeBytes: stored.sizeBytes };
}

/** A `DONE` job for a scheduled delivery (BR-24-32): readable and downloadable by the owner and the recipients for 7 days. */
export async function recordDeliveredExport(input: {
  societyId: number;
  ownerUserId: number;
  scheduleId: number;
  reportKey: string;
  format: ExportFormat;
  v: ValidatedParams;
  produced: Produced;
  file: { fileId: number; fileName: string; sizeBytes: number };
  recipientUserIds: number[];
}): Promise<StoredExport> {
  const at = now();
  const s: StoredExport = {
    jobId: newExportJobId(),
    status: 'DONE',
    reportKey: input.reportKey,
    format: input.format,
    rows: input.produced.rows,
    progressPct: 100,
    fileId: input.file.fileId,
    fileName: input.file.fileName,
    sizeBytes: input.file.sizeBytes,
    requestedAt: at.toISOString(),
    finishedAt: at.toISOString(),
    expiresAt: addDays(at, ttlDays()).toISOString(),
    errorCode: null,
    failedSections: input.produced.failedSections,
    societyId: input.societyId,
    userId: input.ownerUserId,
    params: input.v.params,
    dates: input.v.dates,
    warnings: input.v.warnings,
    columns: input.v.columns,
    sortBy: input.v.sortBy,
    sortDir: input.v.sortDir,
    piiMasked: true,
    scheduleId: input.scheduleId,
    attempts: 1,
    recipientUserIds: input.recipientUserIds,
  };
  await saveExport(s);
  await listJob(s, [input.ownerUserId, ...input.recipientUserIds]);
  return s;
}

// ------------------------------------------------------------------ 8.5 request
export async function requestExport(ctx: Ctx, meta: ReportMeta, body: ExportRequest): Promise<ExportJobDto> {
  const societyId = societyIdOf(ctx);
  const me = userIdOf(ctx);
  if (!meta.exportFormats.includes(body.format))
    throw new UnprocessableError(ERR.formatNotSupported, `This report cannot be exported as ${body.format}`);
  if (body.unmasked) {
    if (!ctx.permissions?.has(PERM.contactsView))
      throw new ForbiddenError(ERR.permissionDenied, 'You cannot export unmasked phone numbers and e-mails');
    await assertRecentAuth(ctx);
  }
  let setup: {
    params?: Record<string, unknown>;
    columns?: string[] | null;
    sortBy?: string | null;
    sortDir?: SortDir | null;
  } = { params: body.params, columns: body.columns, sortBy: body.sortBy, sortDir: body.sortDir };
  let saved: SavedReport | null = null;
  if (body.savedReportId) {
    saved = await visibleSaved(ctx, body.savedReportId);
    if (saved.reportKey !== meta.key)
      throw new ValidationError([
        { field: 'savedReportId', message: 'The saved report is for another report' },
      ]);
    setup = {
      params: body.params ?? saved.paramsJson,
      columns: body.columns ?? saved.columnsJson,
      sortBy: body.sortBy ?? saved.sortBy,
      sortDir: body.sortDir ?? saved.sortDir,
    };
  }
  if (setup.columns?.length && body.columns) await assertPlan(societyId, [ENT.customReportBuilder]);
  const v = await reportsSeams().validateParams(ctx, meta.key, setup, 'export');
  const piiClass = piiClassFor(ctx, { export: true, unmasked: body.unmasked });

  // BR-24-16: count first (the reader returns `total`)
  let rows: number;
  if (isPack(meta)) rows = packInput(v).sections.length;
  else {
    const first = await reportsSeams().readPage(
      ctx,
      meta.key,
      v,
      { page: 1, limit: 1 },
      { piiClass, deadlineMs: env().REPORTS_INTERACTIVE_TIMEOUT_MS },
    );
    rows = first.total;
  }
  if (rows > LIMITS.rowLimit[body.format]) {
    const fits = EXPORT_FORMATS.filter(f => meta.exportFormats.includes(f) && rows <= LIMITS.rowLimit[f]);
    throw new UnprocessableError(
      ERR.exportTooLarge,
      `${rows} rows is more than ${body.format} allows (${LIMITS.rowLimit[body.format]})`,
      fits.map(f => ({
        field: 'format',
        message: `${f} allows up to ${LIMITS.rowLimit[f]} rows`,
        format: f,
      })),
    );
  }
  // BR-24-17: at most 3 QUEUED or RUNNING jobs per society
  let active = 0;
  for (const id of new Set(await kv().listAll(KV.exportsOfSociety(societyId)))) {
    const s = await loadExport(id);
    if (s && ACTIVE_EXPORT_STATUSES.includes(s.status)) active++;
  }
  if (active >= LIMITS.activeExportsPerSociety) throw new RateLimitedError(60);

  const state: StoredExport = {
    jobId: newExportJobId(),
    status: 'QUEUED',
    reportKey: meta.key,
    format: body.format,
    rows,
    progressPct: 0,
    fileId: null,
    fileName: null,
    sizeBytes: null,
    requestedAt: now().toISOString(),
    finishedAt: null,
    expiresAt: null,
    errorCode: null,
    failedSections: [],
    societyId,
    userId: me,
    params: v.params,
    dates: v.dates,
    warnings: v.warnings,
    columns: v.columns,
    sortBy: v.sortBy,
    sortDir: v.sortDir,
    piiMasked: piiClass === 'masked',
    scheduleId: null,
    attempts: 0,
    recipientUserIds: [],
  };
  await saveExport(state); // edge case 18: no KV, no job (500 through the error handler)
  await listJob(state, [me]);
  await sequelize.transaction(async t => {
    await audit(
      ctx,
      {
        action: AUDIT.exportRequested,
        entityType: ENTITY.export,
        entityId: state.jobId,
        entityLabel: meta.name,
        societyId,
        before: null,
        after: {
          reportKey: meta.key,
          format: body.format,
          params: v.params,
          dates: v.dates,
          rows,
          piiMasked: state.piiMasked,
        },
        reason: state.piiMasked ? null : PERM.contactsView,
      },
      t,
    );
    if (saved)
      await SavedReport.update(
        { lastRunAt: now() },
        { where: { id: saved.id }, transaction: t, silent: true },
      );
  });
  await enqueue(
    REPORTS_QUEUE,
    JOBS.export,
    { societyId, jobId: state.jobId, requestId: ctx.requestId },
    { jobId: state.jobId },
  );
  return toDto(state);
}

// ------------------------------------------------------------------ 8.6 reads and actions
export async function listExports(
  ctx: Ctx,
  q: { status?: ExportStatus; page: number; limit: number },
): Promise<ListResult<ExportJobDto>> {
  const societyId = societyIdOf(ctx);
  const me = userIdOf(ctx);
  const since = nowMs() - ttlDays() * DAY_S * 1000;
  const all: ExportJobDto[] = [];
  for (const id of new Set(await kv().listAll(KV.exportsOfUser(societyId, me)))) {
    const s = await loadExport(id);
    if (!s || s.societyId !== societyId || new Date(s.requestedAt).getTime() < since) continue;
    if (s.userId !== me && !(s.recipientUserIds ?? []).includes(me)) continue;
    const dto = toDto(s);
    if (q.status && dto.status !== q.status) continue;
    all.push(dto);
  }
  all.sort((a, b) =>
    a.requestedAt !== b.requestedAt ? (a.requestedAt < b.requestedAt ? 1 : -1) : a.jobId < b.jobId ? 1 : -1,
  );
  return {
    data: all.slice((q.page - 1) * q.limit, q.page * q.limit),
    pagination: pagination(q.page, q.limit, all.length),
  };
}

/**
 * BR-24-31/32: a scheduled-delivery recipient (not the requester) reads and downloads with `reports.reports.view` + the report's
 * `requires`, re-checked on every call; the requester keeps the export rule (`reports.reports.export` to download).
 */
function assertJobRights(ctx: Ctx, s: StoredExport, download: boolean): ReportMeta | undefined {
  const meta = reportMeta(s.reportKey);
  const perms = ctx.permissions ?? new Set<string>();
  if (s.userId !== userIdOf(ctx)) {
    if (!meta || !canView(perms, meta))
      throw new ForbiddenError(ERR.permissionDenied, 'You can no longer open this report');
  } else if (download && !perms.has(PERM.reportsExport)) {
    throw new ForbiddenError(ERR.permissionDenied, 'You do not have permission to download exports');
  }
  return meta;
}

export async function getExport(ctx: Ctx, jobId: string): Promise<ExportJobDto> {
  const s = await visibleJob(ctx, jobId);
  assertJobRights(ctx, s, false);
  return toDto(s);
}

export async function downloadUrl(ctx: Ctx, jobId: string): Promise<{ url: string; expiresAt: string }> {
  const s = await visibleJob(ctx, jobId);
  const meta = assertJobRights(ctx, s, true);
  const status = effectiveStatus(s);
  if (status === 'QUEUED' || status === 'RUNNING')
    throw new ConflictError(ERR.exportNotReady, 'The export is not ready yet');
  if (status === 'EXPIRED' || (status === 'DONE' && !s.fileId))
    throw new GoneError(ERR.exportExpired, 'This export has expired. Request it again.');
  if (status !== 'DONE') throw new ConflictError(ERR.invalidState, `The export is ${status.toLowerCase()}`);
  const link = await societyPorts().files.downloadUrl(s.fileId!, LIMITS.downloadUrlMinutes);
  await sequelize.transaction(t =>
    audit(
      ctx,
      {
        action: AUDIT.exportDownloaded,
        entityType: ENTITY.export,
        entityId: s.jobId,
        entityLabel: meta?.name ?? s.reportKey,
        societyId: s.societyId,
        after: { reportKey: s.reportKey, format: s.format, fileId: s.fileId, piiMasked: s.piiMasked },
      },
      t,
    ),
  );
  return { url: link.url, expiresAt: link.expiresAt.toISOString() };
}

export async function cancelExport(ctx: Ctx, jobId: string): Promise<ExportJobDto> {
  const s = await visibleJob(ctx, jobId);
  if (s.userId !== userIdOf(ctx)) throw new NotFoundError(ERR.notFound, 'Export not found');
  if (s.status !== 'QUEUED')
    throw new ConflictError(ERR.invalidState, 'Only a queued export can be cancelled');
  s.status = 'CANCELLED';
  s.finishedAt = now().toISOString();
  await saveExport(s);
  return toDto(s);
}

// ------------------------------------------------------------------ job `reports:export` (9.1)
export const EXPORT_ATTEMPTS = 3;
/** Codes that a retry cannot fix: the job fails at once. */
const FINAL_CODES = new Set<string>([
  ERR.exportTooLarge,
  ERR.permissionDenied,
  ERR.featureNotInPlan,
  ERR.notImplemented,
  ERR.validation,
  ERR.reportNotFound,
]);

async function failExport(s: StoredExport, code: string): Promise<void> {
  s.status = 'FAILED';
  s.errorCode = code;
  s.finishedAt = now().toISOString();
  await saveExport(s);
  const name = reportMeta(s.reportKey)?.name ?? s.reportKey;
  await sequelize
    .transaction(t =>
      audit(
        systemCtx('job'),
        {
          action: AUDIT.exportFailed,
          entityType: ENTITY.export,
          entityId: s.jobId,
          entityLabel: name,
          societyId: s.societyId,
          after: { reportKey: s.reportKey, format: s.format, errorCode: code },
        },
        t,
      ),
    )
    .catch(err => logger.error({ err }, 'export failure audit failed'));
  await notify(
    NOTIFY.exportFailed,
    [{ userId: s.userId }],
    { reportName: name, errorCode: code, link: exportLink(s.jobId) },
    { societyId: s.societyId },
  ).catch(err => logger.error({ err }, 'export failed notice failed'));
  emitToUser(s.userId, EVENTS.exportFailed, { jobId: s.jobId, reportKey: s.reportKey, errorCode: code });
}

/**
 * The job body. Re-checks membership, rights and plan (edge case 5), reads, writes, stores the file and notifies. Errors a retry may fix
 * are rethrown until the third attempt (the queue retries); then the job is `FAILED` and the requester notified.
 */
export async function runExportJob(societyId: number, data: Record<string, unknown>): Promise<void> {
  const s = await loadExport(String(data.jobId));
  if (!s || s.societyId !== societyId || !ACTIVE_EXPORT_STATUSES.includes(s.status)) return;
  const meta = reportMeta(s.reportKey);
  if (!meta) return failExport(s, ERR.reportNotFound);
  s.attempts = (s.attempts ?? 0) + 1;
  s.status = 'RUNNING';
  await saveExport(s);
  try {
    const perms = await activePermissions(societyId, s.userId);
    if (!perms || !canExport(perms, meta)) return await failExport(s, ERR.permissionDenied);
    const ctx = await memberCtx(societyId, s.userId, String(data.requestId ?? 'job'));
    if (!ctx) return await failExport(s, ERR.permissionDenied);
    try {
      await assertPlan(societyId, [ENT.asyncExports, ...reportPlanKeys(meta)], 'read');
    } catch {
      return await failExport(s, ERR.featureNotInPlan);
    }
    const v: ValidatedParams = {
      params: s.params,
      dates: s.dates,
      columns: s.columns,
      sortBy: s.sortBy,
      sortDir: s.sortDir,
      warnings: s.warnings ?? [],
    };
    const produced = await produceExport(
      ctx,
      meta,
      v,
      s.format,
      s.piiMasked ? 'masked' : 'unmasked',
      async pct => {
        s.progressPct = pct;
        await saveExport(s);
      },
    );
    // the file is stored only once the whole content exists, so a retry never leaves a half-written file behind
    const file = await storeExportFile(societyId, s.userId, meta.key, s.format, produced.content);
    const at = now();
    Object.assign(s, {
      status: 'DONE' as const,
      progressPct: 100,
      rows: produced.rows,
      fileId: file.fileId,
      fileName: file.fileName,
      sizeBytes: file.sizeBytes,
      finishedAt: at.toISOString(),
      expiresAt: addDays(at, ttlDays()).toISOString(),
      failedSections: produced.failedSections,
      errorCode: null,
    });
    await saveExport(s);
    await notify(
      NOTIFY.exportReady,
      [{ userId: s.userId }],
      {
        reportName: meta.name,
        format: s.format,
        rows: s.rows,
        rowsLabel: rowsLabel(s.rows ?? 0),
        link: exportLink(s.jobId),
        emailLink: exportEmailLink(s.jobId),
        expiresAt: s.expiresAt,
      },
      { societyId },
    ).catch(err => logger.error({ err }, 'export ready notice failed'));
    emitToUser(s.userId, EVENTS.exportReady, { jobId: s.jobId, reportKey: s.reportKey, format: s.format });
  } catch (err) {
    const code = isReadTimeout(err) ? ERR.timeout : err instanceof AppError ? err.code : 'INTERNAL_ERROR';
    if (FINAL_CODES.has(code) || s.attempts >= EXPORT_ATTEMPTS) return failExport(s, code);
    s.status = 'QUEUED';
    await saveExport(s);
    throw err;
  }
}

// ------------------------------------------------------------------ job `reports:export-cleanup` (9.1, BR-24-18)
/** Deletes files of expired jobs, marks them `EXPIRED` and clears `lastExportFileId` of schedules whose file expired. Idempotent. */
export async function cleanupExports(): Promise<{ expired: number; schedules: number }> {
  let expired = 0;
  const societies = await Society.findAll({ attributes: ['id'] });
  for (const soc of societies) {
    for (const id of new Set(await kv().listAll(KV.exportsOfSociety(Number(soc.id))))) {
      const s = await loadExport(id);
      if (!s || s.status !== 'DONE' || effectiveStatus(s) !== 'EXPIRED') continue;
      if (s.fileId)
        await societyPorts()
          .files.deleteFile(s.fileId)
          .catch(err => logger.warn({ err }, 'export file delete failed'));
      s.status = 'EXPIRED';
      await saveExport(s);
      expired++;
    }
  }
  const stale = await ScheduledReport.findAll({
    where: { lastExportExpiresAt: { [Op.lte]: now() }, lastExportFileId: { [Op.ne]: null } },
    attributes: ['id', 'lastExportFileId'],
  });
  if (stale.length)
    await ScheduledReport.update(
      { lastExportFileId: null, lastExportExpiresAt: null },
      { where: { id: stale.map(r => r.id!) }, silent: true },
    );
  return { expired, schedules: stale.length };
}
