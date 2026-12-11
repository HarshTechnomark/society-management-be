import { randomUUID } from 'node:crypto';
import { Op, type Transaction } from 'sequelize';
import { ResidentPreference, sequelize } from '../../models';
import { addDays, addHours, addMinutes, now } from '../../lib/clock';
import { kv } from '../../lib/kv';
import { env } from '../../lib/env';
import { logger } from '../../lib/logger';
import { enqueue } from '../../lib/queue';
import { emitToUser } from '../../lib/realtime';
import { audit } from '../../utils/audit';
import { ConflictError, NotFoundError, RateLimitedError } from '../../utils/errors';
import { systemCtx, type Ctx } from '../../types/context';
import { notify } from '../communication/communication.public';
import { NOTIFY } from '../communication/communication.constants';
import { placeholderFiles, societyPorts } from '../societies/societies.ports';
import { AUDIT, ENTITY, ERR, EVENT_EXPORT, JOBS, LIMITS, RESIDENT_QUEUE } from './resident.constants';
import { ensureRow, getOrCreate } from './resident.preferences.service';
import { buildPersonalExport } from './resident.export.builder';

const SYS = { userId: null, name: 'System', role: 'system' };
const iso = (d: Date | null | undefined) => (d ? new Date(d).toISOString() : null);
const fileName = (at: Date) => `societyapp-my-data-${at.toISOString().slice(0, 10)}.zip`;
/** Size and presence through the file store (placeholder store until module 01 files exist; a deleted file reads as missing). */
const fileOf = (fileId: number | null | undefined) => {
  if (!fileId) return null;
  const f = placeholderFiles.get(fileId);
  return f && f.status !== 'DELETED' ? f : null;
};
const sizeOf = (fileId: number | null | undefined): number | null => fileOf(fileId)?.content.length ?? null;

/** When the next request is allowed (BR-25-26): 24 h after the last one, except right after a failure. */
function canRequestAfter(p: ResidentPreference | null): Date | null {
  if (!p?.dataExportRequestedAt || p.dataExportStatus === 'FAILED') return null;
  const at = addHours(new Date(p.dataExportRequestedAt), LIMITS.exportCooldownHours);
  return at > now() ? at : null;
}

/** 8.9 `GET /me/data-export`. */
export async function exportStatus(userId: number) {
  const p = await ResidentPreference.findOne({ where: { userId } });
  if (!p || p.dataExportStatus === 'NONE')
    return {
      status: 'NONE',
      requestedAt: null,
      readyAt: null,
      expiresAt: null,
      canRequestAfter: null,
      sizeBytes: null,
      error: null,
    };
  return {
    status: p.dataExportStatus,
    requestedAt: iso(p.dataExportRequestedAt),
    readyAt: iso(p.dataExportReadyAt),
    expiresAt: iso(p.dataExportExpiresAt),
    canRequestAfter: iso(canRequestAfter(p)),
    sizeBytes: p.dataExportStatus === 'READY' ? sizeOf(p.dataExportFileId) : null,
    error: p.dataExportError ?? null,
  };
}

const deleteFileLater = (t: Transaction, fileId: number) =>
  t.afterCommit(() =>
    societyPorts()
      .files.deleteFile(fileId)
      .catch(err => logger.warn({ err, fileId }, 'resident export file delete failed')),
  );

/** 8.8 `POST /me/data-export` (6.1 guards). Step-up and Idempotency-Key are route middleware. */
export async function requestExport(ctx: Ctx) {
  const userId = ctx.user!.id;
  const at = now();
  await ensureRow(userId);
  const row = await sequelize.transaction(async t => {
    const p = await getOrCreate(userId, t);
    if (p.dataExportStatus === 'QUEUED' || p.dataExportStatus === 'RUNNING')
      throw new ConflictError(ERR.exportInProgress, 'Your data export is already being prepared');
    const after = canRequestAfter(p);
    if (after) throw new RateLimitedError((after.getTime() - at.getTime()) / 1000);
    if (p.dataExportFileId) deleteFileLater(t, p.dataExportFileId);
    p.dataExportStatus = 'QUEUED';
    p.dataExportRequestedAt = at;
    p.dataExportReadyAt = null;
    p.dataExportExpiresAt = null;
    p.dataExportFileId = null;
    p.dataExportError = null;
    await p.save({ transaction: t });
    await audit(
      ctx,
      {
        action: AUDIT.exportRequested,
        entityType: ENTITY,
        entityId: p.id!,
        societyId: null,
        after: { status: 'QUEUED' },
      },
      t,
    );
    t.afterCommit(async () => {
      try {
        // a run id keeps job ids and retry counters apart when two requests share a millisecond (request after a failure)
        const runId = randomUUID();
        await enqueue(
          RESIDENT_QUEUE,
          JOBS.buildExport,
          { userId, requestedAt: at.getTime(), runId },
          { jobId: `resident-export:${userId}:${runId}` },
        );
      } catch (err) {
        logger.error({ err, userId }, 'failed to enqueue the personal export');
      }
      emitToUser(userId, EVENT_EXPORT, { status: 'QUEUED' });
    });
    return p;
  });
  return {
    status: 'QUEUED',
    requestedAt: at.toISOString(),
    canRequestAfter: iso(addHours(new Date(row.dataExportRequestedAt!), LIMITS.exportCooldownHours)),
  };
}

/** 8.10 `GET /me/data-export/download-url`: own row only; 404 when there is nothing to download, 409 while not READY. */
export async function exportDownloadUrl(ctx: Ctx) {
  const userId = ctx.user!.id;
  const p = await ResidentPreference.findOne({ where: { userId } });
  if (!p || ['NONE', 'EXPIRED'].includes(p.dataExportStatus))
    throw new NotFoundError(ERR.exportNotFound, 'There is no data export to download');
  if (p.dataExportStatus !== 'READY')
    throw new ConflictError(ERR.exportNotReady, 'Your data export is not ready yet');
  if (!fileOf(p.dataExportFileId) || (p.dataExportExpiresAt && new Date(p.dataExportExpiresAt) <= now()))
    throw new NotFoundError(ERR.exportNotFound, 'There is no data export to download');
  const link = await societyPorts().files.downloadUrl(p.dataExportFileId!, LIMITS.downloadUrlMinutes);
  await audit(ctx, {
    action: AUDIT.exportDownloaded,
    entityType: ENTITY,
    entityId: p.id!,
    societyId: null,
    after: { fileId: p.dataExportFileId },
  });
  return {
    url: link.url,
    expiresAt: link.expiresAt.toISOString(),
    fileName: fileName(new Date(p.dataExportReadyAt ?? now())),
    sizeBytes: sizeOf(p.dataExportFileId),
  };
}

const attemptsKey = (userId: number, run: string) => `resident-export-attempts:${userId}:${run}`;
const appLink = () => {
  const o = env().appOrigins.find(x => /\/\/my\./.test(x)) ?? env().appOrigins[0];
  return o ? `${o.replace(/\/$/, '')}/profile/privacy` : undefined;
};

/** Test seam: replaces the builder (T25-38 "force the build to throw"). */
let builder = buildPersonalExport;
export const setExportBuilder = (fn: typeof buildPersonalExport | null): void => {
  builder = fn ?? buildPersonalExport;
};

/**
 * Job `resident:build-personal-export` (9.1). Discards the run when the row is no longer this request (new request, anonymised).
 * Errors are rethrown for the queue to retry until the third attempt; then the export is FAILED and the user notified.
 */
export async function runBuildExport(data: {
  userId?: unknown;
  requestedAt?: unknown;
  runId?: unknown;
}): Promise<void> {
  const userId = Number(data.userId);
  const requestedAt = Number(data.requestedAt);
  const run = typeof data.runId === 'string' ? data.runId : String(requestedAt);
  const ctx = systemCtx('job:resident-export');
  const matches = (p: ResidentPreference | null) =>
    p &&
    ['QUEUED', 'RUNNING'].includes(p.dataExportStatus) &&
    p.dataExportRequestedAt &&
    new Date(p.dataExportRequestedAt).getTime() === requestedAt;

  const started = await sequelize.transaction(async t => {
    const p = await ResidentPreference.findOne({ where: { userId }, transaction: t, lock: t.LOCK.UPDATE });
    if (!matches(p)) return null;
    p!.dataExportStatus = 'RUNNING';
    await p!.save({ transaction: t });
    return p;
  });
  if (!started) return;
  emitToUser(userId, EVENT_EXPORT, { status: 'RUNNING' });

  let built: { content: Buffer; generatedAt: Date };
  try {
    built = await builder(userId);
  } catch (err) {
    const attempts = await kv().counterIncr(attemptsKey(userId, run));
    logger.warn({ err, userId, attempts }, 'personal export build failed');
    if (attempts < LIMITS.exportAttempts) throw err;
    await failExport(ctx, userId, requestedAt, 'BUILD_FAILED');
    return;
  }

  const stored = await societyPorts().files.storeSystemFile({
    societyId: null as unknown as number, // user-level file (8.8: `societyId` NULL)
    purpose: 'EXPORT_FILE',
    content: built.content,
    name: fileName(built.generatedAt),
    contentType: 'application/zip',
    ownerUserId: userId,
  });
  const done = await sequelize.transaction(async t => {
    const p = await ResidentPreference.findOne({ where: { userId }, transaction: t, lock: t.LOCK.UPDATE });
    if (!matches(p)) {
      deleteFileLater(t, stored.fileId); // 9.4: the row is gone or replaced; discard the output
      return null;
    }
    const at = now();
    p!.dataExportStatus = 'READY';
    p!.dataExportFileId = stored.fileId;
    p!.dataExportReadyAt = at;
    p!.dataExportExpiresAt = addDays(at, LIMITS.exportValidDays);
    p!.dataExportError = null;
    await p!.save({ transaction: t });
    await audit(
      ctx,
      {
        action: AUDIT.exportCompleted,
        entityType: ENTITY,
        entityId: p!.id!,
        societyId: null,
        after: { fileId: stored.fileId },
        actor: SYS,
      },
      t,
    );
    return p;
  });
  if (!done) return;
  emitToUser(userId, EVENT_EXPORT, { status: 'READY' });
  const link = appLink();
  await notify(NOTIFY.residentExportReady, [{ userId }], link ? { link } : {}, {
    dedupeKey: `resident-export:${userId}:${run}`,
  }).catch(err => logger.warn({ err, userId }, 'export ready notification failed'));
}

async function failExport(
  ctx: Ctx,
  userId: number,
  requestedAt: number | null,
  code: string,
): Promise<boolean> {
  const failed = await sequelize.transaction(async t => {
    const p = await ResidentPreference.findOne({ where: { userId }, transaction: t, lock: t.LOCK.UPDATE });
    if (!p || !['QUEUED', 'RUNNING'].includes(p.dataExportStatus)) return null;
    if (requestedAt !== null && new Date(p.dataExportRequestedAt!).getTime() !== requestedAt) return null;
    p.dataExportStatus = 'FAILED';
    p.dataExportError = code;
    await p.save({ transaction: t });
    await audit(
      ctx,
      {
        action: AUDIT.exportFailed,
        entityType: ENTITY,
        entityId: p.id!,
        societyId: null,
        after: { error: code },
        actor: SYS,
      },
      t,
    );
    return p;
  });
  if (!failed) return false;
  emitToUser(userId, EVENT_EXPORT, { status: 'FAILED' });
  await notify(
    NOTIFY.residentExportFailed,
    [{ userId }],
    {},
    {
      dedupeKey: `resident-export:${userId}:${new Date(failed.dataExportRequestedAt!).getTime()}`,
    },
  ).catch(err => logger.warn({ err, userId }, 'export failed notification failed'));
  return true;
}

/** Job `resident:expire-exports` (9.1): READY past expiry → EXPIRED (file deleted); QUEUED/RUNNING stuck > 30 min → FAILED `STUCK`. */
export async function runExpireExports(): Promise<{ expired: number; stuck: number }> {
  const ctx = systemCtx('job:resident-expire');
  const at = now();
  let expired = 0;
  let stuck = 0;
  const due = await ResidentPreference.findAll({
    where: { dataExportStatus: 'READY', dataExportExpiresAt: { [Op.lte]: at } },
    attributes: ['id', 'userId'],
  });
  for (const r of due) {
    try {
      await sequelize.transaction(async t => {
        const p = await ResidentPreference.findByPk(r.id, { transaction: t, lock: t.LOCK.UPDATE });
        if (!p || p.dataExportStatus !== 'READY' || !p.dataExportExpiresAt || p.dataExportExpiresAt > at)
          return;
        if (p.dataExportFileId) deleteFileLater(t, p.dataExportFileId);
        p.dataExportStatus = 'EXPIRED';
        p.dataExportFileId = null;
        await p.save({ transaction: t });
        t.afterCommit(() => emitToUser(p.userId, EVENT_EXPORT, { status: 'EXPIRED' }));
        expired++;
      });
    } catch (err) {
      logger.error({ err, id: r.id }, 'resident export expiry failed');
    }
  }
  const old = await ResidentPreference.findAll({
    where: {
      dataExportStatus: { [Op.in]: ['QUEUED', 'RUNNING'] },
      updatedAt: { [Op.lte]: addMinutes(at, -LIMITS.exportStuckMinutes) },
    },
    attributes: ['id', 'userId'],
  });
  for (const r of old)
    try {
      if (await failExport(ctx, r.userId, null, 'STUCK')) stuck++;
    } catch (err) {
      logger.error({ err, id: r.id }, 'resident stuck export scan failed');
    }
  return { expired, stuck };
}

/**
 * 9.4 `residentApp.onUserAnonymised(userId, t)`: deletes the row inside module 02's transaction and the export file after commit.
 * Idempotent (no row → nothing). Audits `resident.data_export.purged` only when a file existed.
 */
export async function onUserAnonymised(userId: number, t: Transaction): Promise<void> {
  const p = await ResidentPreference.findOne({ where: { userId }, transaction: t, lock: t.LOCK.UPDATE });
  if (!p) return;
  const fileId = p.dataExportFileId;
  await p.destroy({ transaction: t });
  if (!fileId) return;
  deleteFileLater(t, fileId);
  await audit(
    systemCtx('hook:anonymise'),
    {
      action: AUDIT.exportPurged,
      entityType: ENTITY,
      entityId: p.id!,
      societyId: null,
      before: { fileId },
      actor: SYS,
    },
    t,
  );
}
