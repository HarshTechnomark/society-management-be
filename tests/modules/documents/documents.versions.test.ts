import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AuditLog, closeDb, Document, DocumentFolder, DocumentVersion } from '../../../src/models';
import { drainQueues } from '../../../src/lib/queue';
import { placeholderFiles } from '../../../src/modules/societies/societies.ports';
import { JOBS } from '../../../src/modules/documents/documents.constants';
import { runDocumentsJob } from '../../../src/modules/documents/documents.jobs';
import { documentsPortCalls } from '../../../src/modules/documents/documents.ports';
import { idem } from '../../helpers/access';
import {
  docWorld,
  makeDocument,
  makeFile,
  makeFolder,
  resetDocuments,
  type DocWorld,
} from '../../helpers/documents';

afterAll(async () => {
  await drainQueues();
  await closeDb();
});

const audits = (action: string, entityId: number) =>
  AuditLog.count({ where: { action, entityId: String(entityId) } });

describe('module 23 part 23.1: versions (BR-23-6, BR-23-7, BR-23-12)', () => {
  let w: DocWorld;
  let folder: DocumentFolder;
  beforeAll(async () => {
    await resetDocuments();
    w = await docWorld();
    folder = await makeFolder(w.sid, { name: 'Versions lab' });
  }, 300_000);

  const upload = async (title: string, extra: Record<string, unknown> = {}) => {
    const r = await w.c(
      'post',
      '/documents',
      {
        folderId: folder.id,
        title,
        category: 'OTHER',
        fileId: makeFile(w.sid, { ownerUserId: w.adminId }),
        ...extra,
      },
      { headers: idem() },
    );
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    return r.body.data as { id: number; version: number };
  };
  const addVersion = (id: number, body: Record<string, unknown>) =>
    w.c('post', `/documents/${id}/versions`, body, { headers: idem() });

  it('BR-23-6: a new version moves current, keeps the old one immutable, lists newest first, audits', async () => {
    const d = await upload('Society brochure');
    const f2 = makeFile(w.sid, { ownerUserId: w.adminId, name: 'brochure-2.pdf' });
    const r = await addVersion(d.id, { version: 1, fileId: f2, changeNote: 'New photos' });
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    expect(r.body.data).toMatchObject({
      versionCount: 2,
      version: 2,
      currentVersion: { versionNo: 2, fileName: 'brochure-2.pdf' },
    });
    const list = await w.c('get', `/documents/${d.id}/versions`);
    expect(
      list.body.data.map((v: { versionNo: number; isCurrent: boolean }) => [v.versionNo, v.isCurrent]),
    ).toEqual([
      [2, true],
      [1, false],
    ]);
    expect(list.body.data[0]).toMatchObject({
      fileId: f2,
      changeNote: 'New photos',
      restoredFromVersionNo: null,
      createdBy: { id: w.adminId },
    });
    expect(await audits('documents.document.version_added', d.id)).toBe(1);
    // the version rows are append-only (model hook)
    const v1 = (await DocumentVersion.findOne({ where: { documentId: d.id, versionNo: 1 } }))!;
    await expect(v1.update({ changeNote: 'edited' })).rejects.toThrow(/immutable/);
    // stale version, someone else's file, a file still scanning
    expect(
      (await addVersion(d.id, { version: 1, fileId: makeFile(w.sid, { ownerUserId: w.adminId }) })).body.code,
    ).toBe('STALE_VERSION');
    expect(
      (await addVersion(d.id, { version: 2, fileId: makeFile(w.sid, { ownerUserId: w.secretary.userId }) }))
        .body.code,
    ).toBe('FILE_NOT_LINKABLE');
    const scanning = makeFile(w.sid, { ownerUserId: w.adminId });
    placeholderFiles.set(scanning, { ...placeholderFiles.get(scanning)!, status: 'PENDING_SCAN' } as never);
    expect((await addVersion(d.id, { version: 2, fileId: scanning })).body.code).toBe('FILE_NOT_READY');
    expect(await DocumentVersion.count({ where: { documentId: d.id } })).toBe(2);
    // the treasurer (no edit) cannot add a version
    const tr = await w.treasurer.c(
      'post',
      `/documents/${d.id}/versions`,
      { version: 2, fileId: makeFile(w.sid, { ownerUserId: w.treasurer.userId }) },
      { headers: idem() },
    );
    expect(tr.status).toBe(403);
  });

  it('T23-08: two parallel "add version" calls with the same version: one 201, one 409 STALE_VERSION, versionNo unique', async () => {
    const d = await upload('Parallel doc');
    const [a, b] = await Promise.all([
      addVersion(d.id, { version: 1, fileId: makeFile(w.sid, { ownerUserId: w.adminId }) }),
      addVersion(d.id, { version: 1, fileId: makeFile(w.sid, { ownerUserId: w.adminId }) }),
    ]);
    expect([a.status, b.status].sort()).toEqual([201, 409]);
    expect([a, b].find(x => x.status === 409)!.body.code).toBe('STALE_VERSION');
    const nos = (await DocumentVersion.findAll({ where: { documentId: d.id } })).map(v => v.versionNo).sort();
    expect(nos).toEqual([1, 2]);
  });

  it('BR-23-6 / T23-09: restore creates a new version on the same file (no new link); restoring the current one is 409', async () => {
    const d = await upload('Restore doc');
    const f1 = (await DocumentVersion.findOne({ where: { documentId: d.id, versionNo: 1 } }))!.fileId;
    await addVersion(d.id, { version: 1, fileId: makeFile(w.sid, { ownerUserId: w.adminId }) });
    const linksBefore = documentsPortCalls.filter(c => c.fn === 'files.link').length;
    const r = await w.c('post', `/documents/${d.id}/versions/1/restore`, {
      version: 2,
      changeNote: 'Back to the original',
    });
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    expect(r.body.data.currentVersion).toMatchObject({ versionNo: 3 });
    const v3 = r.body.data.versions[0];
    expect(v3).toMatchObject({
      versionNo: 3,
      fileId: Number(f1),
      restoredFromVersionNo: 1,
      changeNote: 'Back to the original',
      isCurrent: true,
    });
    expect(documentsPortCalls.filter(c => c.fn === 'files.link').length).toBe(linksBefore);
    expect(await audits('documents.document.version_restored', d.id)).toBe(1);
    const cur = await w.c('post', `/documents/${d.id}/versions/3/restore`, { version: 3 });
    expect([cur.status, cur.body.code]).toEqual([409, 'INVALID_STATE']);
    expect((await w.c('post', `/documents/${d.id}/versions/9/restore`, { version: 3 })).status).toBe(404);
    expect((await w.c('post', `/documents/${d.id}/versions/1/restore`, { version: 1 })).body.code).toBe(
      'STALE_VERSION',
    );
    // download a restored version: the shared file
    const dl = await w.c('get', `/documents/${d.id}/download-url`, undefined, { query: { versionNo: '3' } });
    expect(dl.body.data.url).toBe(`/api/v1/dev/files/${f1}`);
  });

  it('BR-23-6: at most 50 versions (422 VERSION_LIMIT_REACHED); archived and purged documents take no version', async () => {
    const full = await makeDocument(folder, { versions: 50 });
    const r = await addVersion(full.id, {
      version: full.version,
      fileId: makeFile(w.sid, { ownerUserId: w.adminId }),
    });
    expect([r.status, r.body.code]).toEqual([422, 'VERSION_LIMIT_REACHED']);
    const restore = await w.c('post', `/documents/${full.id}/versions/1/restore`, { version: full.version });
    expect(restore.body.code).toBe('VERSION_LIMIT_REACHED');
    const arc = await makeDocument(folder, { status: 'ARCHIVED' });
    expect(
      (await addVersion(arc.id, { version: 1, fileId: makeFile(w.sid, { ownerUserId: w.adminId }) })).body
        .code,
    ).toBe('INVALID_STATE');
    const gone = await makeDocument(folder, { status: 'PURGED' });
    const p = await addVersion(gone.id, { version: 1, fileId: makeFile(w.sid, { ownerUserId: w.adminId }) });
    expect([p.status, p.body.code]).toEqual([410, 'DOCUMENT_PURGED']);
  });

  it('BR-23-12: a version that changes validUntil resets the reminders and recomputes retention; a held document still takes versions', async () => {
    const d = await upload('Lift licence', {
      category: 'LICENCE',
      validFrom: '2026-01-01',
      validUntil: '2026-12-31',
    });
    await Document.update(
      { lastReminderOffset: 30, expiredNotifiedAt: new Date('2026-12-01T04:30:00Z') },
      { where: { id: d.id } },
    );
    await w.c('post', `/documents/${d.id}/legal-hold`, { reason: 'Inspection dispute pending' });
    const r = await addVersion(d.id, {
      version: 2,
      fileId: makeFile(w.sid, { ownerUserId: w.adminId }),
      validFrom: '2027-01-01',
      validUntil: '2027-12-31',
    });
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    expect(r.body.data).toMatchObject({
      validFrom: '2027-01-01',
      validUntil: '2027-12-31',
      retainUntil: '2035-12-31',
      legalHold: true,
    });
    const row = (await Document.findByPk(d.id))!;
    expect([row.lastReminderOffset, row.expiredNotifiedAt]).toEqual([null, null]);
    const bad = await addVersion(d.id, {
      version: 3,
      fileId: makeFile(w.sid, { ownerUserId: w.adminId }),
      validFrom: '2028-01-01',
    });
    expect([bad.status, bad.body.code]).toEqual([400, 'VALIDATION_FAILED']); // from after the stored until
  });

  it('BR-23-7: documents:extract-text fills the text layer of the current PDF version; text search (Premium) finds it', async () => {
    const fileId = makeFile(w.sid, { ownerUserId: w.adminId, name: 'scan.pdf' });
    placeholderFiles.set(fileId, {
      ...placeholderFiles.get(fileId)!,
      content: Buffer.from('%PDF-1.4 stream BT (Hydrant pressure readings north wing) ET endstream'),
    } as never);
    const r = await w.c(
      'post',
      '/documents',
      { folderId: folder.id, title: 'Scan 14', category: 'OTHER', fileId },
      { headers: idem() },
    );
    expect(r.status).toBe(201);
    await drainQueues(); // the upload enqueued the extraction after commit
    const row = (await Document.findByPk(r.body.data.id))!;
    expect(row.extractedText).toContain('Hydrant pressure readings');
    // a second run does nothing
    expect(
      await runDocumentsJob(JOBS.extractText, {
        societyId: w.sid,
        documentId: row.id,
        versionId: row.currentVersionId,
      }),
    ).toEqual([w.sid]);
    const found = await w.c('get', '/documents', undefined, { query: { q: 'hydrant' } });
    expect(found.body.data.map((x: { id: number }) => x.id)).toEqual([row.id]);
    // a new version clears the text until its own extraction
    await addVersion(row.id, {
      version: 1,
      fileId: makeFile(w.sid, { ownerUserId: w.adminId, contentType: 'image/png', name: 'x.png' }),
    });
    expect((await Document.findByPk(row.id))!.extractedText).toBeNull();
  });

  it('BR-23-7: STANDARD plan has no text search; extract-text is skipped', async () => {
    const s = await docWorld('STANDARD');
    const f = await makeFolder(s.sid, { name: 'Std' });
    const d = await makeDocument(f);
    const ran = await runDocumentsJob(JOBS.extractText, {
      societyId: s.sid,
      documentId: d.id,
      versionId: d.currentVersionId,
    });
    expect(ran).toEqual([]);
  });
});
