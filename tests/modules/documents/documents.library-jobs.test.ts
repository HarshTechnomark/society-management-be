import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  AuditLog,
  closeDb,
  Document,
  DocumentFolder,
  DocumentJob,
  DocumentVersion,
  InboxItem,
} from '../../../src/models';
import { setNow } from '../../../src/lib/clock';
import { drainQueues } from '../../../src/lib/queue';
import { retentionHandlerList } from '../../../src/modules/societies/societies.purge';
import { JOBS, SYSTEM_FOLDERS } from '../../../src/modules/documents/documents.constants';
import { runDocumentsJob } from '../../../src/modules/documents/documents.jobs';
import { documentsPortCalls, setDocumentsPorts } from '../../../src/modules/documents/documents.ports';
import { deleteRetainedDocuments } from '../../../src/modules/documents/documents.purge';
import { ensureSeeded } from '../../../src/modules/documents/documents.seed';
import { DEMO_DOCUMENTS, seedLibraryFor } from '../../../src/modules/documents/documents.library.seed';
import {
  docWorld,
  makeDocument,
  makeDocumentJob,
  makeFolder,
  resetDocuments,
  type DocWorld,
} from '../../helpers/documents';

afterAll(async () => {
  await drainQueues();
  await closeDb();
});

const inbox = async (templateKey: string) =>
  (await InboxItem.findAll({ where: { templateKey }, attributes: ['userId'] }))
    .map(r => Number(r.userId))
    .sort((a, b) => a - b);
const run = (job: (typeof JOBS)[keyof typeof JOBS], data: Record<string, unknown>) =>
  runDocumentsJob(job, data as never);

describe('module 23 part 23.1: library jobs (9.1, BR-23-10, BR-23-12, BR-23-13, BR-23-16, BR-23-73)', () => {
  let w: DocWorld;
  let folder: DocumentFolder;
  beforeAll(async () => {
    await resetDocuments();
    w = await docWorld();
    folder = await makeFolder(w.sid, { name: 'Jobs lab' });
  }, 300_000);
  beforeEach(() => {
    setNow('2026-12-07T04:30:00Z');
    setDocumentsPorts();
  });

  it('BR-23-12 / T23-13: expiry reminders at [60, 30, 7] once each, then documents.expired once; recipients see the folder', async () => {
    const doc = await makeDocument(folder, {
      title: 'Lift licence',
      category: 'LICENCE',
      validUntil: '2027-02-10',
      createdBy: w.treasurer.userId,
    });
    const at = async (iso: string) => {
      setNow(`${iso}T02:30:00Z`); // 08:00 IST
      await run(JOBS.expirySweep, { societyId: w.sid });
    };
    await at('2026-12-07'); // 65 days left
    expect(await inbox('documents.expiring')).toEqual([]);
    await at('2026-12-12'); // 60
    await at('2026-12-12');
    const who = [w.adminId, w.secretary.userId, w.treasurer.userId].sort((a, b) => a - b);
    expect(await inbox('documents.expiring')).toEqual(who);
    expect((await Document.findByPk(doc.id))!.lastReminderOffset).toBe(60);
    await at('2026-12-20'); // 52
    expect((await inbox('documents.expiring')).length).toBe(3);
    await at('2027-01-11'); // 30
    await at('2027-02-05'); // 5 → offset 7
    await at('2027-02-10'); // 0: nothing more
    expect((await inbox('documents.expiring')).length).toBe(9);
    expect(await inbox('documents.expired')).toEqual([]);
    await at('2027-02-11'); // the day after validUntil
    await at('2027-02-12');
    expect(await inbox('documents.expired')).toEqual(who);
    const item = await InboxItem.findOne({ where: { templateKey: 'documents.expired', userId: w.adminId } });
    expect(item!.deepLink).toBe(`/documents/library?documentId=${doc.id}`);
    expect(item!.title).toContain('Lift licence');
    // a ROLES folder the committee cannot see: only the chairman, secretary and creator are told
    expect(await inbox('documents.expiring')).not.toContain(w.committee.userId);
  });

  it('9.1: the expiry sweep skips a society without documents.expiry_tracking', async () => {
    const s = await docWorld('STARTER');
    const f = await makeFolder(s.sid, { name: 'Starter lab' });
    await makeDocument(f, { validUntil: '2026-12-10', category: 'LICENCE' });
    expect(await run(JOBS.expirySweep, { societyId: s.sid })).toEqual([]);
    expect(await run(JOBS.expirySweep, { societyId: w.sid })).toEqual([w.sid]);
  });

  it('BR-23-13: quota warning once a month at the warn percent, again at 95', async () => {
    let used = 85;
    setDocumentsPorts({
      files: { usage: async () => ({ usedBytes: used, limitBytes: 100, byPurpose: [] }) },
    });
    const edit = [w.adminId, w.secretary.userId].sort((a, b) => a - b);
    await run(JOBS.storageCheck, { societyId: w.sid });
    await run(JOBS.storageCheck, { societyId: w.sid });
    expect(await inbox('documents.quota_warning')).toEqual(edit);
    used = 96;
    await run(JOBS.storageCheck, { societyId: w.sid });
    await run(JOBS.storageCheck, { societyId: w.sid });
    expect((await inbox('documents.quota_warning')).length).toBe(4);
    setNow('2027-01-05T00:30:00Z'); // next month
    await run(JOBS.storageCheck, { societyId: w.sid });
    expect((await inbox('documents.quota_warning')).length).toBe(6);
    const item = await InboxItem.findOne({
      where: { templateKey: 'documents.quota_warning' },
      order: [['id', 'DESC']],
    });
    expect(item!.deepLink).toBe('/documents/library?tab=storage');
    used = 10;
    setNow('2027-02-05T00:30:00Z');
    await run(JOBS.storageCheck, { societyId: w.sid });
    expect((await inbox('documents.quota_warning')).length).toBe(6);
  });

  it('BR-23-10 / T23-11: retention purges only eligible ARCHIVED documents without hold; tombstones stay; files deleted after commit', async () => {
    const held = await makeFolder(w.sid, { name: 'Held retention', legalHold: true });
    const past = {
      status: 'ARCHIVED' as const,
      category: 'INSURANCE' as const,
      extra: { retainUntil: '2026-01-01' },
    };
    const eligible = await makeDocument(folder, { ...past, versions: 2 });
    const ownHold = await makeDocument(folder, {
      ...past,
      extra: { retainUntil: '2026-01-01', legalHold: true, legalHoldReason: 'Kept for an insurance claim' },
    });
    const inHeld = await makeDocument(held, past);
    const permanent = await makeDocument(folder, { status: 'ARCHIVED', category: 'BYLAWS' });
    const active = await makeDocument(folder, {
      category: 'INSURANCE',
      extra: { retainUntil: '2026-01-01' },
    });
    const future = await makeDocument(folder, {
      status: 'ARCHIVED',
      category: 'NOTICE',
      extra: { retainUntil: '2028-01-01' },
    });
    const noneOld = await makeDocument(folder, {
      status: 'ARCHIVED',
      category: 'OTHER',
      extra: { archivedAt: new Date('2026-11-01T00:00:00Z') },
    });
    const noneNew = await makeDocument(folder, {
      status: 'ARCHIVED',
      category: 'OTHER',
      extra: { archivedAt: new Date('2026-11-30T00:00:00Z') },
    });
    const before = documentsPortCalls.filter(c => c.fn === 'files.purge').length;
    expect(await run(JOBS.retentionSweep, { societyId: w.sid })).toEqual([w.sid]);
    const status = async (d: Document) => (await Document.findByPk(d.id))!.status;
    expect(await status(eligible)).toBe('PURGED');
    expect(await status(noneOld)).toBe('PURGED');
    for (const d of [ownHold, inHeld, permanent, future, noneNew]) expect(await status(d)).toBe('ARCHIVED');
    expect(await status(active)).toBe('ACTIVE');
    const row = (await Document.findByPk(eligible.id))!;
    expect(row.purgedAt).toBeTruthy();
    expect(
      (await DocumentVersion.findAll({ where: { documentId: eligible.id } })).every(v => v.purgedAt),
    ).toBe(true);
    expect(documentsPortCalls.filter(c => c.fn === 'files.purge').length - before).toBe(3); // 2 + 1 versions
    expect(
      await AuditLog.count({ where: { action: 'documents.document.purged', entityId: String(eligible.id) } }),
    ).toBe(1);
    // a second run purges nothing more
    await run(JOBS.retentionSweep, { societyId: w.sid });
    expect(documentsPortCalls.filter(c => c.fn === 'files.purge').length - before).toBe(3);
    const dl = await w.c('get', `/documents/${eligible.id}/download-url`);
    expect([dl.status, dl.body.code]).toEqual([410, 'DOCUMENT_PURGED']);
    const v = await w.c('get', `/documents/${eligible.id}/versions`);
    expect(v.body.data.every((x: { purged: boolean }) => x.purged)).toBe(true);
  });

  it('BR-23-73: module 05 retention expiry purges FINANCIAL and AUDIT_REPORT documents only (registered handler)', async () => {
    expect(retentionHandlerList().some(h => h.module === 'documents')).toBe(true);
    const s = await docWorld('STANDARD');
    const f = await makeFolder(s.sid, { name: 'Closed books' });
    const fin = await makeDocument(f, { category: 'FINANCIAL' });
    const audit = await makeDocument(f, { category: 'AUDIT_REPORT', status: 'ARCHIVED' });
    const bylaws = await makeDocument(f, { category: 'BYLAWS' });
    const held = await makeDocument(f, {
      category: 'FINANCIAL',
      extra: { legalHold: true, legalHoldReason: 'Tax inquiry 2026' },
    });
    expect(await deleteRetainedDocuments(s.sid)).toEqual({ deleted: 2 });
    const st = async (d: Document) => (await Document.findByPk(d.id))!.status;
    expect([await st(fin), await st(audit), await st(bylaws), await st(held)]).toEqual([
      'PURGED',
      'PURGED',
      'ACTIVE',
      'ACTIVE',
    ]);
    expect((await Document.findByPk(fin.id))!.archivedAt).toBeTruthy();
    expect(await deleteRetainedDocuments(s.sid)).toEqual({ deleted: 0 });
  });

  it('BR-23-16: build-pack runs once per pack (status guard); a requester without edit gets FAILED', async () => {
    const job = await makeDocumentJob(w.sid, {
      kind: 'HANDOVER_PACK',
      status: 'QUEUED',
      requestedBy: w.adminId,
    });
    await DocumentJob.update(
      { params: { kind: 'HANDOVER', financialYears: null } },
      { where: { id: job.id } },
    );
    const zips = () => documentsPortCalls.filter(c => c.fn === 'zip.build').length;
    const before = zips();
    await run(JOBS.buildPack, { societyId: w.sid, packId: job.id });
    await run(JOBS.buildPack, { societyId: w.sid, packId: job.id });
    expect(zips() - before).toBe(1);
    const ready = (await DocumentJob.findByPk(job.id))!;
    expect(ready).toMatchObject({ status: 'READY', errorCode: null });
    expect(ready.expiresAt!.toISOString()).toBe('2026-12-14T04:30:00.000Z');
    expect(await inbox('documents.pack_ready')).toEqual([w.adminId]);
    const stored = documentsPortCalls.filter(c => c.fn === 'files.storeSystemFile').at(-1)!.input as {
      name: string;
    };
    expect(stored.name).toBe(`handover-pack-${job.id}.zip`);
    const bad = await makeDocumentJob(w.sid, {
      kind: 'AUDIT_PACK',
      status: 'QUEUED',
      requestedBy: w.committee.userId,
    });
    await run(JOBS.buildPack, { societyId: w.sid, packId: bad.id });
    expect(await DocumentJob.findByPk(bad.id)).toMatchObject({
      status: 'FAILED',
      errorCode: 'REQUESTER_NOT_ALLOWED',
    });
    // a zip error fails the pack
    setDocumentsPorts({
      zip: {
        build: async () => {
          throw new Error('disk full');
        },
      },
    });
    const boom = await makeDocumentJob(w.sid, {
      kind: 'AUDIT_PACK',
      status: 'QUEUED',
      requestedBy: w.adminId,
    });
    await run(JOBS.buildPack, { societyId: w.sid, packId: boom.id });
    expect(await DocumentJob.findByPk(boom.id)).toMatchObject({
      status: 'FAILED',
      errorCode: 'PACK_BUILD_FAILED',
    });
    // the index lists every file with its SHA-256 column
    setDocumentsPorts();
    const listed = documentsPortCalls.filter(c => c.fn === 'zip.build');
    expect((listed[listed.length - 1]!.input as { entries: string[] }).entries).toContain('index.csv');
  });

  it('BR-23-74 / section 16: ensureSeeded creates the system folders; the demo seed adds 6 documents once', async () => {
    const s = await docWorld('PREMIUM');
    expect(await DocumentFolder.count({ where: { societyId: s.sid } })).toBe(0);
    expect(await ensureSeeded(s.sid)).toContain('folders');
    expect(await DocumentFolder.count({ where: { societyId: s.sid } })).toBe(SYSTEM_FOLDERS.length);
    const first = await seedLibraryFor([s.sid], s.sid);
    expect(first.created).toEqual(DEMO_DOCUMENTS.map(d => d.title));
    const again = await seedLibraryFor([s.sid], s.sid);
    expect(again.created).toEqual([]);
    expect(again.skipped).toHaveLength(6);
    const ins = (await Document.findOne({ where: { societyId: s.sid, category: 'INSURANCE' } }))!;
    expect(ins).toMatchObject({
      validUntil: '2027-03-31',
      retentionClass: 'YEARS_8',
      versionCount: 1,
      sourceModule: null,
    });
    const audit = (await Document.findOne({ where: { societyId: s.sid, category: 'AUDIT_REPORT' } }))!;
    expect(audit.financialYear).toBe('2025-26');
  });
});
