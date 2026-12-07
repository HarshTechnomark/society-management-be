import { Op } from 'sequelize';
import { Document, DocumentFolder, DocumentJob, DocumentVersion } from '../../models';
import { addDays as addDaysAt, now } from '../../lib/clock';
import { logger } from '../../lib/logger';
import type { JobData } from '../../lib/queue';
import { computeAccess } from '../access-control/access-control.access';
import { usersWithPermission } from '../access-control/access-control.public';
import { todayIn } from '../vendors/vendors.time';
import {
  AUDIT,
  AUDIT_PACK_CATEGORIES,
  ENTITY,
  FILE_PURPOSE,
  JOBS,
  LIMITS,
  NOTIFY,
  PERM,
  type PackKind,
} from './documents.constants';
import { daysBetween, folderVisibleTo, financialYearOf } from './documents.calc';
import { setJobSlot } from './documents.jobs';
import { documentsPorts } from './documents.ports';
import {
  auditDoc,
  docTx,
  documentsSettings,
  notifyAfterCommit,
  societyCtx,
  todayOf,
} from './documents.shared';
import { setEnsureSeededStep } from './documents.seed';
import { dateText, folderMap, viewerOfRole, type FolderMap } from './documents.library.core';
import { ensureSystemFolders } from './documents.library.source';
import { storageLimitBytes } from './documents.library.service';

/**
 * Part 23.1 jobs (9.1): `documents:expiry-sweep` (BR-23-12), `documents:storage-check` (BR-23-13), `documents:retention-sweep` (BR-23-10),
 * `documents:extract-text` (BR-23-7), `documents:build-pack` (BR-23-16); the module 05 retention-expiry body (BR-23-73). Each slot re-reads
 * its rows under lock so a second run does nothing (BR-01-14). Notifications after commit.
 */

// ------------------------------------------------------------------ recipients
/** Active staff with the permission who may see the folder (a notification never names a document its reader cannot open). */
async function staffWhoSee(
  societyId: number,
  folder: DocumentFolder,
  perm: string,
  extra: (number | null)[] = [],
) {
  const ids = new Set(await usersWithPermission(societyId, perm));
  for (const x of extra) if (x) ids.add(x);
  const out: number[] = [];
  for (const userId of ids) {
    const a = await computeAccess(societyId, userId);
    if (a.status !== 'ACTIVE' || !a.permissions.includes(PERM.documentsView)) continue;
    if (
      folderVisibleTo(
        { accessMode: folder.accessMode, roleKeys: folder.roleKeys ?? null },
        { viewerClass: 'STAFF', roleKey: a.roleKey, isOwner: false },
      )
    )
      out.push(userId);
  }
  return out.sort((a, b) => a - b);
}

// ------------------------------------------------------------------ BR-23-12 expiry reminders
export async function expirySweep(societyId: number): Promise<number> {
  const ctx = await societyCtx(societyId, 'documents-expiry');
  const today = todayOf(ctx);
  const offsets = [...new Set((await documentsSettings(societyId)).expiryReminderDays)]
    .filter(n => Number.isInteger(n) && n >= 0)
    .sort((a, b) => a - b);
  const docs = await Document.findAll({
    where: { societyId, status: 'ACTIVE', validUntil: { [Op.ne]: null } },
    attributes: ['id'],
    order: [['id', 'ASC']],
  });
  let sent = 0;
  for (const { id } of docs) {
    try {
      sent += await docTx(async t => {
        const doc = await Document.findOne({ where: { id, societyId }, transaction: t, lock: t.LOCK.UPDATE });
        if (!doc || doc.status !== 'ACTIVE' || !doc.validUntil) return 0;
        const daysLeft = daysBetween(today, doc.validUntil);
        let key: string;
        if (daysLeft < 0) {
          if (doc.expiredNotifiedAt) return 0;
          key = NOTIFY.documentExpired;
          await doc.update({ expiredNotifiedAt: now() }, { transaction: t, silent: true });
        } else {
          const last = doc.lastReminderOffset ?? null;
          const d = offsets.find(o => daysLeft <= o && (last === null || o < last));
          if (d === undefined) return 0;
          key = NOTIFY.documentExpiring;
          await doc.update({ lastReminderOffset: d }, { transaction: t, silent: true });
        }
        const folder = await DocumentFolder.findOne({ where: { id: doc.folderId }, transaction: t });
        if (!folder) return 0;
        const to = await staffWhoSee(societyId, folder, PERM.documentsEdit, [doc.createdBy]);
        notifyAfterCommit(
          t,
          key,
          to,
          {
            documentId: doc.id,
            title: doc.title,
            validUntil: dateText(doc.validUntil),
            daysLeft,
            link: `/documents/library?documentId=${doc.id}`,
          },
          {
            societyId,
            sourceType: ENTITY.document,
            sourceId: doc.id,
            dedupeKey: `${key}:${doc.id}:${daysLeft < 0 ? 'x' : doc.lastReminderOffset}:${doc.validUntil}`,
          },
        );
        return 1;
      });
    } catch (err) {
      logger.error({ err, documentId: id }, 'documents expiry reminder failed');
    }
  }
  return sent;
}

// ------------------------------------------------------------------ BR-23-13 quota warning
const sizeText = (bytes: number): string => {
  const gb = bytes / 1024 ** 3;
  if (gb >= 1) return `${gb.toFixed(1)} GB`;
  return `${(bytes / 1024 ** 2).toFixed(1)} MB`;
};
/** Once per calendar month per threshold (`warnPercent`, then 95): the highest crossed threshold only. */
export async function storageCheck(societyId: number): Promise<number | null> {
  const usage = await documentsPorts().files.usage(societyId);
  const limit = await storageLimitBytes(societyId, usage.limitBytes);
  if (!limit) return null;
  const percent = Math.floor((usage.usedBytes * 100) / limit);
  const warn = (await documentsSettings(societyId)).quotaWarnPercent;
  const threshold = [95, warn].filter(x => percent >= x).sort((a, b) => b - a)[0];
  if (threshold === undefined) return null;
  const ctx = await societyCtx(societyId, 'documents-storage');
  const month = todayOf(ctx).slice(0, 7);
  const to = await usersWithPermission(societyId, PERM.documentsEdit);
  await docTx(async t => {
    notifyAfterCommit(
      t,
      NOTIFY.quotaWarning,
      to,
      {
        percent,
        usedText: sizeText(usage.usedBytes),
        limitText: sizeText(limit),
        link: '/documents/library?tab=storage',
      },
      { societyId, dedupeKey: `${NOTIFY.quotaWarning}:${societyId}:${month}:${threshold}` },
    );
  });
  return threshold;
}

// ------------------------------------------------------------------ BR-23-10 retention purge
/** Purges a LOCKED document: versions `purgedAt`, status PURGED; the file bytes go after commit (never undone by a rollback). */
async function purgeLocked(doc: Document, t: Parameters<Parameters<typeof docTx>[0]>[0], reason: string) {
  const ctx = await societyCtx(doc.societyId, 'documents-retention');
  const versions = await DocumentVersion.findAll({ where: { documentId: doc.id }, transaction: t });
  const at = now();
  const fromStatus = doc.status;
  await DocumentVersion.update(
    { purgedAt: at },
    { where: { documentId: doc.id, purgedAt: null }, transaction: t },
  );
  await doc.update(
    {
      status: 'PURGED',
      purgedAt: at,
      archivedAt: doc.archivedAt ?? at,
      extractedText: null,
      version: doc.version + 1,
    },
    { transaction: t },
  );
  await auditDoc(ctx, t, {
    action: AUDIT.documentPurged,
    entityType: ENTITY.document,
    entityId: doc.id,
    entityLabel: doc.title,
    before: { status: fromStatus },
    after: {
      status: 'PURGED',
      retentionClass: doc.retentionClass,
      retainUntil: doc.retainUntil,
      versions: versions.length,
    },
    reason,
  });
  const fileIds = [...new Set(versions.map(v => Number(v.fileId)))];
  t.afterCommit(async () => {
    for (const fid of fileIds)
      try {
        await documentsPorts().files.purge(fid);
      } catch (err) {
        logger.error({ err, fileId: fid }, 'documents retention: file purge failed');
      }
  });
}
const heldIn = (map: FolderMap, doc: Document) => !!doc.legalHold || !!map.heldBy(doc.folderId);

/** ARCHIVED documents whose retention ended (YEARS_8 / YEARS_3 past `retainUntil`; NONE 30 days after archiving), no hold. */
export async function retentionSweep(societyId: number): Promise<number[]> {
  const ctx = await societyCtx(societyId, 'documents-retention');
  const today = todayOf(ctx);
  const noneBefore = addDaysAt(now(), -LIMITS.retentionNoneArchivedDays);
  const candidates = await Document.findAll({
    where: {
      societyId,
      status: 'ARCHIVED',
      [Op.or]: [
        { retentionClass: { [Op.in]: ['YEARS_8', 'YEARS_3'] }, retainUntil: { [Op.lt]: today } },
        { retentionClass: 'NONE', archivedAt: { [Op.lte]: noneBefore } },
      ],
    },
    attributes: ['id'],
    order: [['id', 'ASC']],
  });
  const purged: number[] = [];
  for (const { id } of candidates) {
    try {
      const done = await docTx(async t => {
        const doc = await Document.findOne({ where: { id, societyId }, transaction: t, lock: t.LOCK.UPDATE });
        if (!doc || doc.status !== 'ARCHIVED' || doc.retentionClass === 'PERMANENT') return false;
        const due =
          doc.retentionClass === 'NONE'
            ? !!doc.archivedAt && doc.archivedAt <= noneBefore
            : !!doc.retainUntil && doc.retainUntil < today;
        if (!due) return false;
        if (heldIn(await folderMap(societyId, t), doc)) return false;
        await purgeLocked(doc, t, 'Retention period ended');
        return true;
      });
      if (done) purged.push(id);
    } catch (err) {
      logger.error({ err, documentId: id }, 'documents retention purge failed');
    }
  }
  return purged;
}

/**
 * Module 05 BR-05-38 retention expiry (BR-23-73): after the financial retention date of a closed society, the FINANCIAL and AUDIT_REPORT
 * documents lose their files and become PURGED tombstones (held ones are kept). Statutory tables are never touched.
 */
export async function purgeRetainedFinancial(societyId: number): Promise<{ deleted: number }> {
  const rows = await Document.findAll({
    where: { societyId, category: { [Op.in]: ['FINANCIAL', 'AUDIT_REPORT'] }, status: { [Op.ne]: 'PURGED' } },
    attributes: ['id'],
    order: [['id', 'ASC']],
  });
  let deleted = 0;
  for (const { id } of rows) {
    const done = await docTx(async t => {
      const doc = await Document.findOne({ where: { id, societyId }, transaction: t, lock: t.LOCK.UPDATE });
      if (!doc || doc.status === 'PURGED') return false;
      if (heldIn(await folderMap(societyId, t), doc)) return false;
      await purgeLocked(doc, t, 'Financial retention period ended');
      return true;
    });
    if (done) deleted++;
  }
  return { deleted };
}

// ------------------------------------------------------------------ BR-23-7 text layer (Premium; the job is skipped without the key)
export async function extractText(societyId: number, data: JobData): Promise<boolean> {
  const documentId = Number(data.documentId);
  const versionId = Number(data.versionId);
  if (!documentId || !versionId) return false;
  const doc = await Document.findOne({ where: { id: documentId, societyId } });
  if (!doc || doc.status !== 'ACTIVE' || doc.currentVersionId !== versionId || doc.extractedText)
    return false;
  const ver = await DocumentVersion.findOne({ where: { id: versionId, documentId } });
  if (!ver || ver.purgedAt) return false;
  const text = await documentsPorts().files.text(Number(ver.fileId));
  if (!text) return false;
  return docTx(async t => {
    const row = await Document.findOne({
      where: { id: documentId, societyId },
      transaction: t,
      lock: t.LOCK.UPDATE,
    });
    if (!row || row.currentVersionId !== versionId || row.extractedText) return false;
    await row.update({ extractedText: text.slice(0, 1_000_000) }, { transaction: t, silent: true });
    return true;
  });
}

// ------------------------------------------------------------------ BR-23-16 packs
const safe = (s: string) =>
  [...s]
    .map(c => (c.charCodeAt(0) < 32 || '\\/:*?"<>|'.includes(c) ? '_' : c))
    .join('')
    .trim()
    .slice(0, 120) || 'untitled';
const csvCell = (v: unknown) => {
  const s = v === null || v === undefined ? '' : String(v);
  return /[",\n\r]/.test(s) || /^[=+\-@]/.test(s)
    ? `"${(/^[=+\-@]/.test(s) ? `'${s}` : s).replace(/"/g, '""')}"`
    : s;
};
/** Documents of a pack: every ACTIVE document the requester may see; AUDIT keeps the 5 categories and the compliance evidence of the years. */
async function packDocuments(
  societyId: number,
  kind: PackKind,
  years: string[] | null,
  map: FolderMap,
  roleKey: string | null,
  tz: string,
): Promise<Document[]> {
  const visible = [...map.visibleIds(viewerOfRole(roleKey, null))];
  if (!visible.length) return [];
  const docs = await Document.findAll({
    where: { societyId, status: 'ACTIVE', folderId: { [Op.in]: visible } },
    order: [
      ['folderId', 'ASC'],
      ['title', 'ASC'],
      ['id', 'ASC'],
    ],
  });
  const compliance = [...map.byId.values()].find(f => f.systemKey === 'COMPLIANCE');
  const complianceIds = new Set(compliance ? map.subtree(compliance.id).map(f => f.id) : []);
  const fyOf = (d: Document) => d.financialYear ?? financialYearOf(todayIn(d.createdAt, tz));
  return docs.filter(d => {
    if (kind === 'HANDOVER') return !years || !d.financialYear || years.includes(d.financialYear);
    const evidence = complianceIds.has(d.folderId) || d.sourceModule === 'compliance';
    if (!AUDIT_PACK_CATEGORIES.includes(d.category) && !evidence) return false;
    return !years || years.includes(fyOf(d));
  });
}
export async function buildPack(societyId: number, data: JobData): Promise<'READY' | 'FAILED' | 'SKIPPED'> {
  const packId = Number(data.packId);
  const started = await docTx(async t => {
    const job = await DocumentJob.findOne({
      where: { id: packId, societyId },
      transaction: t,
      lock: t.LOCK.UPDATE,
    });
    if (!job || job.status !== 'QUEUED' || !['HANDOVER_PACK', 'AUDIT_PACK'].includes(job.kind)) return null;
    await job.update({ status: 'RUNNING', startedAt: now(), version: job.version + 1 }, { transaction: t });
    return job;
  });
  if (!started) return 'SKIPPED';
  const params = (started.params ?? {}) as { kind?: PackKind; financialYears?: string[] | null };
  const kind: PackKind = params.kind ?? (started.kind === 'AUDIT_PACK' ? 'AUDIT' : 'HANDOVER');
  const requester = started.requestedBy ? Number(started.requestedBy) : null;
  let result: { fileId: number; count: number } | { error: string };
  try {
    const access = requester ? await computeAccess(societyId, requester) : null;
    if (!access || access.status !== 'ACTIVE' || !access.permissions.includes(PERM.documentsEdit))
      result = { error: 'REQUESTER_NOT_ALLOWED' };
    else {
      const ctx = await societyCtx(societyId, 'documents-pack');
      const tz = ctx.society?.timezone ?? 'Asia/Kolkata';
      const map = await folderMap(societyId);
      const docs = await packDocuments(
        societyId,
        kind,
        params.financialYears ?? null,
        map,
        access.roleKey,
        tz,
      );
      const versions = new Map(
        (
          await DocumentVersion.findAll({
            where: { id: { [Op.in]: docs.map(d => d.currentVersionId).filter((x): x is number => !!x) } },
          })
        ).map(v => [v.id, v]),
      );
      const used = new Set<string>();
      const entries: { path: string; fileId?: number; content?: Buffer }[] = [];
      const index = [
        [
          'folder',
          'title',
          'category',
          'financialYear',
          'validFrom',
          'validUntil',
          'version',
          'sha256',
          'path',
        ],
      ];
      for (const d of docs) {
        const v = d.currentVersionId ? versions.get(d.currentVersionId) : undefined;
        if (!v || v.purgedAt) continue;
        const dir = map.path(d.folderId).map(safe).join('/');
        const ext = /\.[A-Za-z0-9]{1,8}$/.exec(v.fileName)?.[0] ?? '';
        let p = `${dir}/${safe(d.title)} (v${v.versionNo})${ext}`;
        for (let n = 2; used.has(p.toLowerCase()); n++)
          p = `${dir}/${safe(d.title)} (v${v.versionNo}) ${n}${ext}`;
        used.add(p.toLowerCase());
        entries.push({ path: p, fileId: Number(v.fileId) });
        index.push([
          map.path(d.folderId).join(' / '),
          d.title,
          d.category,
          d.financialYear ?? '',
          d.validFrom ?? '',
          d.validUntil ?? '',
          String(v.versionNo),
          v.sha256 ?? '',
          p,
        ]);
      }
      entries.push({
        path: 'index.csv',
        content: Buffer.from(index.map(r => r.map(csvCell).join(',')).join('\n')),
      });
      const zip = await documentsPorts().zip.build({ societyId, entries });
      const stored = await documentsPorts().files.storeSystemFile({
        societyId,
        purpose: FILE_PURPOSE.exportFile,
        name: `${kind.toLowerCase()}-pack-${packId}.zip`,
        content: zip,
        contentType: 'application/zip',
        ownerUserId: requester,
      });
      result = { fileId: stored.fileId, count: entries.length - 1 };
    }
  } catch (err) {
    logger.error({ err, packId }, 'documents pack build failed');
    result = { error: 'PACK_BUILD_FAILED' };
  }
  return docTx(async t => {
    const job = await DocumentJob.findOne({
      where: { id: packId, societyId },
      transaction: t,
      lock: t.LOCK.UPDATE,
    });
    if (!job || job.status !== 'RUNNING') return 'SKIPPED' as const;
    if ('error' in result) {
      await job.update(
        { status: 'FAILED', errorCode: result.error, completedAt: now(), version: job.version + 1 },
        { transaction: t },
      );
      return 'FAILED' as const;
    }
    await job.update(
      {
        status: 'READY',
        fileId: result.fileId,
        documentCount: result.count,
        completedAt: now(),
        expiresAt: addDaysAt(now(), LIMITS.packExpiryDays),
        version: job.version + 1,
      },
      { transaction: t },
    );
    if (requester)
      notifyAfterCommit(
        t,
        NOTIFY.packReady,
        [requester],
        { packId, kind: kind.toLowerCase(), link: `/documents/packs/${packId}` },
        { societyId, sourceType: ENTITY.pack, sourceId: packId },
      );
    return 'READY' as const;
  });
}

// ------------------------------------------------------------------ registration
let registered = false;
/** Job slots and the `ensureSeeded` step `folders`; called by `registerDocumentsJobs()` (idempotent). */
export function registerLibraryJobs(): void {
  if (registered) return;
  registered = true;
  setJobSlot(JOBS.expirySweep, async sid => void (await expirySweep(sid)));
  setJobSlot(JOBS.storageCheck, async sid => void (await storageCheck(sid)));
  setJobSlot(JOBS.retentionSweep, async sid => void (await retentionSweep(sid)));
  setJobSlot(JOBS.extractText, async (sid, data) => void (await extractText(sid, data)));
  setJobSlot(JOBS.buildPack, async (sid, data) => void (await buildPack(sid, data)));
  setEnsureSeededStep('folders', async (sid, t) => void (await ensureSystemFolders(sid, t)));
}
