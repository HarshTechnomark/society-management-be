import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AuditLog, closeDb, Document, DocumentFolder, DocumentJob, sequelize } from '../../../src/models';
import { drainQueues } from '../../../src/lib/queue';
import { placeholderFiles } from '../../../src/modules/societies/societies.ports';
import { documents } from '../../../src/modules/documents/documents.public';
import { documentsPortCalls, documentsPorts } from '../../../src/modules/documents/documents.ports';
import { docTx } from '../../../src/modules/documents/documents.shared';
import { idem } from '../../helpers/access';
import { residentUser } from '../../helpers/residents';
import {
  docWorld,
  makeDocument,
  makeDocumentJob,
  makeFile,
  makeFolder,
  resetDocuments,
  type DocWorld,
} from '../../helpers/documents';

afterAll(async () => {
  await drainQueues();
  await closeDb();
});

const audits = (action: string, entityId?: number) =>
  AuditLog.count({ where: { action, ...(entityId ? { entityId: String(entityId) } : {}) } });
const folderOf = async (sid: number, key: string) =>
  (await DocumentFolder.findOne({ where: { societyId: sid, systemKey: key } }))!;

describe('module 23 part 23.1: documents (8.4, BR-23-4..10, BR-23-14..16)', () => {
  let w: DocWorld;
  let other: DocWorld;
  let starter: DocWorld;
  beforeAll(async () => {
    await resetDocuments();
    w = await docWorld();
    other = await docWorld();
    starter = await docWorld('STARTER');
    for (const x of [w, other, starter]) await x.c('get', '/document-folders'); // seeds the system folders
  }, 300_000);

  const create = (c: DocWorld['c'], body: Record<string, unknown>) =>
    c('post', '/documents', body, { headers: idem() });

  it('BR-23-4 / BR-23-10: create files version 1, links the file, computes retention, audits; detail and list shapes', async () => {
    const folder = await folderOf(w.sid, 'INSURANCE');
    const fileId = makeFile(w.sid, { ownerUserId: w.adminId, name: 'policy.pdf' });
    const r = await create(w.c, {
      folderId: folder.id,
      title: 'Building insurance policy 2026-27',
      category: 'INSURANCE',
      description: 'Fire and allied perils',
      tags: ['Insurance', 'fire', 'insurance'],
      documentNo: 'POL-8841',
      financialYear: '2026-27',
      validFrom: '2026-04-01',
      validUntil: '2027-03-31',
      fileId,
      changeNote: 'First upload',
    });
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    expect(r.body.data).toMatchObject({
      folderId: folder.id,
      folderName: 'Insurance',
      title: 'Building insurance policy 2026-27',
      category: 'INSURANCE',
      tags: ['insurance', 'fire'],
      documentNo: 'POL-8841',
      financialYear: '2026-27',
      validFrom: '2026-04-01',
      validUntil: '2027-03-31',
      status: 'ACTIVE',
      versionCount: 1,
      currentVersion: { versionNo: 1, fileName: 'policy.pdf', mimeType: 'application/pdf', sizeBytes: 64 },
      legalHold: false,
      retentionClass: 'YEARS_8',
      retainUntil: '2035-03-31',
      sourceManaged: false,
      source: null,
      heldByFolder: null,
      createdBy: { id: w.adminId, name: 'Documents CHS' },
      version: 1,
    });
    expect(r.body.data.versions).toHaveLength(1);
    expect(r.body.data.versions[0]).toMatchObject({
      versionNo: 1,
      fileId,
      isCurrent: true,
      changeNote: 'First upload',
      purged: false,
    });
    const id = r.body.data.id;
    expect(
      documentsPortCalls.some(c => c.fn === 'files.link' && (c.input as { ownerId: number }).ownerId > 0),
    ).toBe(true);
    expect(await audits('documents.document.created', id)).toBe(1);
    const auditRow = await AuditLog.findOne({
      where: { action: 'documents.document.created', entityId: String(id) },
    });
    expect(JSON.stringify(auditRow!.after)).not.toContain('Fire and allied perils'); // 9.3: no descriptions
    // the same file cannot be linked twice
    const twice = await create(w.c, { folderId: folder.id, title: 'Copy', category: 'OTHER', fileId });
    expect([twice.status, twice.body.code]).toEqual([422, 'FILE_NOT_LINKABLE']);
    const list = await w.c('get', '/documents', undefined, { query: { folderId: String(folder.id) } });
    expect(list.status).toBe(200);
    expect(list.body.pagination).toMatchObject({ page: 1, limit: 20, total: 1, totalPages: 1 });
    expect(list.body.data[0]).toMatchObject({
      id,
      title: 'Building insurance policy 2026-27',
      versionCount: 1,
    });
    expect(list.body.data[0].description).toBeUndefined();
    const fin = await create(w.c, {
      folderId: (await folderOf(w.sid, 'FINANCE')).id,
      title: 'Balance sheet 2025-26',
      category: 'FINANCIAL',
      financialYear: '2025-26',
      fileId: makeFile(w.sid, { ownerUserId: w.adminId }),
    });
    expect(fin.body.data).toMatchObject({ retentionClass: 'YEARS_8', retainUntil: '2034-03-31' });
  });

  it('BR-23-4 / BR-23-5 / T23-05..07: validation, file state, plan and folder visibility', async () => {
    const folder = await folderOf(w.sid, 'GENERAL');
    const base = { folderId: folder.id, title: 'Some document', category: 'OTHER' };
    const f = () => makeFile(w.sid, { ownerUserId: w.adminId });
    const tags = Array.from({ length: 11 }, (_, i) => `t${i}`);
    for (const body of [
      { ...base, fileId: f(), tags },
      { ...base, fileId: f(), financialYear: '2025-27' },
      { ...base, fileId: f(), validFrom: '2026-05-01', validUntil: '2026-04-01' },
      { ...base, category: 'FINANCIAL', fileId: f() },
      { ...base, category: 'AUDIT_REPORT', fileId: f() },
      { ...base, category: 'INSURANCE', fileId: f() }, // validity required with expiry tracking on
      { ...base, fileId: f(), validUntil: '2057-01-01' }, // more than 30 years ahead
      { ...base, fileId: f(), tags: ['#bad'] },
      { ...base, fileId: f(), extra: 1 },
    ]) {
      const r = await create(w.c, body);
      expect([JSON.stringify(body), r.status, r.body.code]).toEqual([
        JSON.stringify(body),
        400,
        'VALIDATION_FAILED',
      ]);
    }
    const scanning = f();
    placeholderFiles.set(scanning, { ...placeholderFiles.get(scanning)!, status: 'PENDING_SCAN' } as never);
    expect((await create(w.c, { ...base, fileId: scanning })).body.code).toBe('FILE_NOT_READY');
    const infected = f();
    placeholderFiles.set(infected, { ...placeholderFiles.get(infected)!, status: 'INFECTED' } as never);
    expect((await create(w.c, { ...base, fileId: infected })).body.code).toBe('FILE_INFECTED');
    const someoneElse = makeFile(w.sid, { ownerUserId: w.secretary.userId });
    const se = await create(w.c, { ...base, fileId: someoneElse });
    expect([se.status, se.body.code]).toEqual([422, 'FILE_NOT_LINKABLE']);
    const otherSociety = makeFile(other.sid, { ownerUserId: w.adminId });
    expect((await create(w.c, { ...base, fileId: otherSociety })).body.code).toBe('FILE_NOT_LINKABLE');
    const missing = await create(w.c, { ...base, fileId: 99_999_999 });
    expect(missing.body.code).toBe('FILE_NOT_LINKABLE');
    // nothing half-written
    expect(await Document.count({ where: { societyId: w.sid, title: 'Some document' } })).toBe(0);
    // T23-07: Starter has no expiry tracking
    const sf = await folderOf(starter.sid, 'GENERAL');
    const plan = await create(starter.c, {
      folderId: sf.id,
      title: 'Lift licence',
      category: 'LICENCE',
      validUntil: '2027-01-01',
      fileId: makeFile(starter.sid, { ownerUserId: starter.adminId }),
    });
    expect([plan.status, plan.body.code]).toEqual([402, 'FEATURE_NOT_IN_PLAN']);
    // without dates a Starter LICENCE is fine (dates are required only when the feature is on)
    const okStarter = await create(starter.c, {
      folderId: sf.id,
      title: 'Lift licence',
      category: 'LICENCE',
      fileId: makeFile(starter.sid, { ownerUserId: starter.adminId }),
    });
    expect(okStarter.status, JSON.stringify(okStarter.body)).toBe(201);
    expect(
      (await starter.c('get', '/documents', undefined, { query: { expiringInDays: '30' } })).status,
    ).toBe(402);
    // a folder the caller cannot see, another society's folder
    const hidden = await makeFolder(w.sid, {
      name: 'Chair only',
      accessMode: 'ROLES',
      roleKeys: ['chairman'],
    });
    const tr = await create(w.treasurer.c, {
      ...base,
      folderId: hidden.id,
      fileId: makeFile(w.sid, { ownerUserId: w.treasurer.userId }),
    });
    expect([tr.status, tr.body.code]).toEqual([404, 'FOLDER_NOT_FOUND']);
    const theirs = await folderOf(other.sid, 'GENERAL');
    expect((await create(w.c, { ...base, folderId: theirs.id, fileId: f() })).body.code).toBe(
      'FOLDER_NOT_FOUND',
    );
    // the treasurer may create (documents.documents.create) in a visible folder
    const ok = await create(w.treasurer.c, {
      ...base,
      folderId: (await folderOf(w.sid, 'CONTRACTS')).id,
      title: 'Housekeeping contract',
      category: 'CONTRACT',
      fileId: makeFile(w.sid, { ownerUserId: w.treasurer.userId }),
    });
    expect(ok.status, JSON.stringify(ok.body)).toBe(201);
    expect(
      (await w.committee.c('post', '/documents', { ...base, fileId: f() }, { headers: idem() })).status,
    ).toBe(403);
  });

  it('BR-23-7: search, filters, sorting and archived lists; only visible folders', async () => {
    const folder = await makeFolder(w.sid, { name: 'Search lab', accessMode: 'ALL_MEMBERS' });
    const mk = async (title: string, extra: Record<string, unknown>) =>
      (
        await create(w.c, {
          folderId: folder.id,
          title,
          fileId: makeFile(w.sid, { ownerUserId: w.adminId }),
          ...extra,
        })
      ).body.data;
    const a = await mk('Fire safety audit report', {
      category: 'OTHER',
      tags: ['fire'],
      documentNo: 'FS-77',
    });
    const b = await mk('Clubhouse booking policy', { category: 'POLICY', tags: ['clubhouse'] });
    await mk('Annual accounts', { category: 'FINANCIAL', financialYear: '2024-25' });
    const q = (query: Record<string, string>) =>
      w.c('get', '/documents', undefined, { query: { folderId: String(folder.id), ...query } });
    expect((await q({ q: 'safety' })).body.data.map((d: { id: number }) => d.id)).toEqual([a.id]);
    expect((await q({ q: 'FS-77' })).body.data.map((d: { id: number }) => d.id)).toEqual([a.id]);
    expect((await q({ q: 'Policy' })).body.data.map((d: { id: number }) => d.id)).toEqual([b.id]); // category label too
    expect((await q({ tag: 'clubhouse' })).body.data.map((d: { id: number }) => d.id)).toEqual([b.id]);
    expect((await q({ category: 'FINANCIAL' })).body.data).toHaveLength(1);
    expect((await q({ financialYear: '2024-25' })).body.data).toHaveLength(1);
    expect(
      (await q({ sortBy: 'title', sortOrder: 'asc' })).body.data.map((d: { title: string }) => d.title),
    ).toEqual(['Annual accounts', 'Clubhouse booking policy', 'Fire safety audit report']);
    expect((await q({ q: 'x' })).status).toBe(400); // 2-100 characters
    await w.c('post', `/documents/${b.id}/archive`, { version: 1, reason: 'Superseded by the 2027 policy' });
    expect((await q({})).body.data).toHaveLength(2);
    expect((await q({ status: 'ARCHIVED' })).body.data.map((d: { id: number }) => d.id)).toEqual([b.id]);
    expect(
      (await w.auditor.c('get', '/documents', undefined, { query: { status: 'PURGED' } })).body.data,
    ).toEqual([]);
    // a hidden folder's documents never show
    const hidden = await makeFolder(w.sid, {
      name: 'Hidden lab',
      accessMode: 'ROLES',
      roleKeys: ['chairman'],
    });
    await makeDocument(hidden, { title: 'Fire safety secret' });
    const tr = await w.treasurer.c('get', '/documents', undefined, { query: { q: 'safety' } });
    expect(tr.body.data.map((d: { title: string }) => d.title)).not.toContain('Fire safety secret');
    const filtered = await w.treasurer.c('get', '/documents', undefined, {
      query: { folderId: String(hidden.id) },
    });
    expect(filtered.body.data).toEqual([]);
  });

  it('BR-23-9 / BR-23-11 / T23-10: archive needs a reason, refuses holds and source documents; unarchive; document holds', async () => {
    const folder = await makeFolder(w.sid, { name: 'Archive lab' });
    const doc = await makeDocument(folder, { title: 'Old circular', category: 'NOTICE' });
    const short = await w.c('post', `/documents/${doc.id}/archive`, { version: 1, reason: 'old' });
    expect(short.status).toBe(400);
    const hold = await w.c('post', `/documents/${doc.id}/legal-hold`, {
      reason: 'Needed for the 2026 inquiry',
    });
    expect(hold.status, JSON.stringify(hold.body)).toBe(200);
    expect(hold.body.data).toMatchObject({
      legalHold: true,
      legalHoldBy: { id: w.adminId, name: 'Documents CHS' },
      version: 2,
    });
    expect(
      (await w.c('post', `/documents/${doc.id}/legal-hold`, { reason: 'Needed for the 2026 inquiry' })).body
        .code,
    ).toBe('INVALID_STATE');
    const blocked = await w.c('post', `/documents/${doc.id}/archive`, {
      version: 2,
      reason: 'Superseded circular',
    });
    expect([blocked.status, blocked.body.code]).toEqual([409, 'LEGAL_HOLD_ACTIVE']);
    const rel = await w.c('delete', `/documents/${doc.id}/legal-hold`, {
      reason: 'Inquiry closed in December',
    });
    expect(rel.body.data).toMatchObject({ legalHold: false, legalHoldBy: null, version: 3 });
    // folder hold covers the document (heldByFolder)
    const heldFolder = await makeFolder(w.sid, { name: 'Held lab', legalHold: true });
    const sub = await makeFolder(w.sid, { parent: heldFolder, name: 'Sub' });
    const inHeld = await makeDocument(sub);
    const det = await w.c('get', `/documents/${inHeld.id}`);
    expect(det.body.data.heldByFolder).toEqual({ id: heldFolder.id, name: 'Held lab' });
    expect(
      (await w.c('post', `/documents/${inHeld.id}/archive`, { version: 1, reason: 'Clearing out' })).body
        .code,
    ).toBe('LEGAL_HOLD_ACTIVE');
    // moving out of a held folder is refused; tags can still change
    const move = await w.c('patch', `/documents/${inHeld.id}`, { version: 1, folderId: folder.id });
    expect([move.status, move.body.code]).toEqual([409, 'LEGAL_HOLD_ACTIVE']);
    expect((await w.c('patch', `/documents/${inHeld.id}`, { version: 1, tags: ['kept'] })).status).toBe(200);
    // source-managed
    const src = await makeDocument(folder, { source: { module: 'governance', type: 'meeting', id: 9 } });
    const srcArchive = await w.c('post', `/documents/${src.id}/archive`, {
      version: 1,
      reason: 'Clearing out',
    });
    expect([srcArchive.status, srcArchive.body.code]).toEqual([409, 'DOCUMENT_SOURCE_MANAGED']);
    // archive, then unarchive
    const stale = await w.c('post', `/documents/${doc.id}/archive`, {
      version: 1,
      reason: 'Superseded circular',
    });
    expect(stale.body.code).toBe('STALE_VERSION');
    const arc = await w.c('post', `/documents/${doc.id}/archive`, {
      version: 3,
      reason: 'Superseded circular',
    });
    expect(arc.body.data).toMatchObject({
      status: 'ARCHIVED',
      archiveReason: 'Superseded circular',
      archivedAt: '2026-12-07T04:30:00.000Z',
    });
    expect(
      (await w.c('post', `/documents/${doc.id}/archive`, { version: 4, reason: 'Superseded circular' })).body
        .code,
    ).toBe('INVALID_STATE');
    const un = await w.c('post', `/documents/${doc.id}/unarchive`, { version: 4 });
    expect(un.body.data).toMatchObject({
      status: 'ACTIVE',
      archivedAt: null,
      archiveReason: null,
      version: 5,
    });
    expect(await audits('documents.document.archived', doc.id)).toBe(1);
    expect(await audits('documents.document.unarchived', doc.id)).toBe(1);
    expect(await audits('documents.document.hold_set', doc.id)).toBe(1);
    // archive needs documents.documents.delete; unarchive needs edit
    expect(
      (await w.treasurer.c('post', `/documents/${doc.id}/archive`, { version: 5, reason: 'Not allowed' }))
        .status,
    ).toBe(403);
  });

  it('BR-23-14: PATCH of a source document changes only title, tags and description; category change recomputes retention', async () => {
    const folder = await makeFolder(w.sid, { name: 'Patch lab' });
    const src = await makeDocument(folder, {
      source: { module: 'governance', type: 'meeting', id: 10 },
      category: 'MINUTES',
    });
    const ok = await w.c('patch', `/documents/${src.id}`, {
      version: 1,
      title: 'AGM minutes 2026',
      tags: ['agm'],
      description: 'Signed copy',
    });
    expect(ok.status, JSON.stringify(ok.body)).toBe(200);
    expect(ok.body.data).toMatchObject({
      title: 'AGM minutes 2026',
      tags: ['agm'],
      description: 'Signed copy',
      sourceManaged: true,
      source: { module: 'governance', type: 'meeting', id: 10 },
      version: 2,
    });
    const cat = await w.c('patch', `/documents/${src.id}`, { version: 2, category: 'NOTICE' });
    expect([cat.status, cat.body.code]).toEqual([409, 'DOCUMENT_SOURCE_MANAGED']);
    const plain = await makeDocument(folder, { category: 'OTHER' });
    const r = await w.c('patch', `/documents/${plain.id}`, { version: 1, category: 'NOTICE' });
    expect(r.body.data).toMatchObject({
      category: 'NOTICE',
      retentionClass: 'YEARS_3',
      retainUntil: '2029-12-07',
    });
    const fin = await w.c('patch', `/documents/${plain.id}`, { version: 2, category: 'FINANCIAL' });
    expect([fin.status, fin.body.code]).toEqual([400, 'VALIDATION_FAILED']); // financial year required
    const fin2 = await w.c('patch', `/documents/${plain.id}`, {
      version: 2,
      category: 'FINANCIAL',
      financialYear: '2023-24',
    });
    expect(fin2.body.data).toMatchObject({ retentionClass: 'YEARS_8', retainUntil: '2032-03-31' });
    const target = await makeFolder(w.sid, { name: 'Patch target' });
    const moved = await w.c('patch', `/documents/${plain.id}`, { version: 3, folderId: target.id });
    expect(moved.body.data).toMatchObject({ folderId: target.id, folderName: 'Patch target' });
    const a = await AuditLog.findOne({
      where: { action: 'documents.document.updated', entityId: String(src.id) },
    });
    expect(JSON.stringify(a!.after)).not.toContain('Signed copy');
    expect(a!.after).toMatchObject({ descriptionLength: 11 });
    // the treasurer has no edit
    expect(
      (await w.treasurer.c('patch', `/documents/${plain.id}`, { version: 4, title: 'Nope' })).status,
    ).toBe(403);
  });

  it('BR-23-8 / T23-12: downloads are audited per viewer class; ARCHIVED only for edit holders; PURGED 410; access log', async () => {
    const folder = await makeFolder(w.sid, { name: 'Download lab', accessMode: 'ALL_MEMBERS' });
    const doc = await makeDocument(folder, { title: 'Parking map', versions: 2 });
    const r = await w.c('get', `/documents/${doc.id}/download-url`, undefined, {
      query: { disposition: 'inline' },
    });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.headers['cache-control']).toBe('no-store');
    expect(r.body.data).toMatchObject({
      fileName: 'v2.pdf',
      versionNo: 2,
      expiresAt: '2026-12-07T04:35:00.000Z',
    });
    expect(r.body.data.url).toMatch(/^\/api\/v1\/dev\/files\/\d+$/);
    const v1 = await w.auditor.c('get', `/documents/${doc.id}/download-url`, undefined, {
      query: { versionNo: '1' },
    });
    expect(v1.body.data).toMatchObject({ versionNo: 1, fileName: 'v1.pdf' });
    expect(
      (await w.c('get', `/documents/${doc.id}/download-url`, undefined, { query: { versionNo: '9' } }))
        .status,
    ).toBe(404);
    const mine = await w.owners[0]!.c('get', `/me/society-documents/${doc.id}/download-url`);
    expect(mine.status, JSON.stringify(mine.body)).toBe(200);
    const log = await w.c('get', `/documents/${doc.id}/access-log`);
    expect(log.status).toBe(200);
    expect(log.body.pagination.total).toBe(3);
    expect(
      log.body.data.map((x: { viewerClass: string; versionNo: number; userName: string }) => [
        x.viewerClass,
        x.versionNo,
        x.userName,
      ]),
    ).toEqual(
      expect.arrayContaining([
        ['STAFF', 2, 'Documents CHS'],
        ['STAFF', 1, 'Auditor'],
        ['RESIDENT', 2, 'Owner One'],
      ]),
    );
    const row = await AuditLog.findOne({
      where: { action: 'documents.document.downloaded', entityId: String(doc.id), actorUserId: w.adminId },
    });
    expect(row!.after).toEqual({ versionNo: 2, folderId: folder.id, viewerClass: 'STAFF' });
    expect((await w.auditor.c('get', `/documents/${doc.id}/access-log`)).status).toBe(403); // edit only
    // archived: edit holders yes, view-only and residents no
    const arc = await makeDocument(folder, { status: 'ARCHIVED' });
    expect((await w.c('get', `/documents/${arc.id}/download-url`)).status).toBe(200);
    expect((await w.auditor.c('get', `/documents/${arc.id}/download-url`)).body.code).toBe(
      'DOCUMENT_NOT_FOUND',
    );
    expect((await w.owners[0]!.c('get', `/me/society-documents/${arc.id}/download-url`)).body.code).toBe(
      'DOCUMENT_NOT_FOUND',
    );
    const gone = await makeDocument(folder, { status: 'PURGED' });
    const p = await w.c('get', `/documents/${gone.id}/download-url`);
    expect([p.status, p.body.code]).toEqual([410, 'DOCUMENT_PURGED']);
    expect((await w.owners[0]!.c('get', `/me/society-documents/${gone.id}/download-url`)).status).toBe(410);
  });

  it('BR-23-15 / T23-02: residents see ALL_MEMBERS; owners also OWNERS_ONLY; tenants not; committee folders never', async () => {
    const open = await makeFolder(w.sid, { name: 'Resident open', accessMode: 'ALL_MEMBERS' });
    const owners = await makeFolder(w.sid, { name: 'Owners only', accessMode: 'OWNERS_ONLY' });
    const closed = await makeFolder(w.sid, { name: 'Committee closed' });
    const dOpen = await makeDocument(open, { title: 'Gym timings', category: 'NOTICE' });
    const dOwn = await makeDocument(owners, { title: 'Sinking fund plan', category: 'POLICY' });
    const dClosed = await makeDocument(closed, { title: 'Legal opinion' });
    await makeDocument(open, { title: 'Old gym timings', status: 'ARCHIVED' });
    const tenant = await residentUser(w.society, w.owners[0]!.unitId, {
      relation: 'TENANT',
      name: 'Tenant One',
    });
    const titles = async (c: DocWorld['c'], query: Record<string, string> = {}) =>
      (
        (await c('get', '/me/society-documents', undefined, { query: { limit: '100', ...query } })).body
          .data as { title: string }[]
      ).map(x => x.title);
    const own = await titles(w.owners[0]!.c);
    expect(own).toEqual(expect.arrayContaining(['Gym timings', 'Sinking fund plan']));
    expect(own).not.toContain('Legal opinion');
    expect(own).not.toContain('Old gym timings');
    const ten = await titles(tenant.c);
    expect(ten).toContain('Gym timings');
    expect(ten).not.toContain('Sinking fund plan');
    expect(await titles(w.owners[0]!.c, { q: 'gym' })).toEqual(['Gym timings']);
    expect(await titles(w.owners[0]!.c, { folderId: String(closed.id) })).toEqual([]);
    const item = (
      await w.owners[0]!.c('get', '/me/society-documents', undefined, {
        query: { folderId: String(open.id) },
      })
    ).body.data[0];
    expect(item).toMatchObject({
      id: dOpen.id,
      title: 'Gym timings',
      category: 'NOTICE',
      folderId: open.id,
      folderName: 'Resident open',
      versionNo: 1,
      versionDate: '2026-12-07',
    });
    expect(Object.keys(item).sort()).toEqual([
      'category',
      'financialYear',
      'folderId',
      'folderName',
      'id',
      'title',
      'updatedAt',
      'versionDate',
      'versionNo',
    ]);
    expect((await tenant.c('get', `/me/society-documents/${dOwn.id}/download-url`)).body.code).toBe(
      'DOCUMENT_NOT_FOUND',
    );
    expect((await w.owners[0]!.c('get', `/me/society-documents/${dClosed.id}/download-url`)).body.code).toBe(
      'DOCUMENT_NOT_FOUND',
    );
    expect((await tenant.c('get', `/me/society-documents/${dOpen.id}/download-url`)).status).toBe(200);
    // residents cannot use the admin library
    expect((await w.owners[0]!.c('get', '/documents')).status).toBe(403);
  });

  it('BR-23-12 / BR-23-13: expiring list with daysLeft; storage usage by purpose and category', async () => {
    const folder = await makeFolder(w.sid, { name: 'Expiry lab' });
    const soon = await makeDocument(folder, {
      title: 'Lift licence',
      category: 'LICENCE',
      validUntil: '2026-12-20',
    });
    const past = await makeDocument(folder, {
      title: 'Fire NOC',
      category: 'LICENCE',
      validUntil: '2026-12-01',
    });
    await makeDocument(folder, { title: 'Far away', category: 'LICENCE', validUntil: '2027-06-01' });
    const r = await w.c('get', '/documents/expiring', undefined, { query: { days: '30' } });
    expect(r.status).toBe(200);
    const mine = r.body.data.filter((d: { folderId: number }) => d.folderId === folder.id);
    expect(mine.map((d: { id: number; daysLeft: number }) => [d.id, d.daysLeft])).toEqual([
      [past.id, -6],
      [soon.id, 13],
    ]);
    const s = await w.c('get', '/documents/storage');
    expect(s.status).toBe(200);
    expect(s.body.data).toMatchObject({ warnPercent: 80 });
    expect(s.body.data.usedBytes).toBeGreaterThan(0);
    expect(
      s.body.data.byPurpose.find((p: { purpose: string }) => p.purpose === 'DOCUMENT').bytes,
    ).toBeGreaterThan(0);
    expect(s.body.data.byCategory.find((c: { category: string }) => c.category === 'LICENCE').bytes).toBe(
      64 * 3,
    );
    expect(s.body.data.percent === null || typeof s.body.data.percent === 'number').toBe(true);
    expect((await w.treasurer.c('get', '/documents/storage')).status).toBe(403);
  });

  it('BR-23-16 / T23-14: packs build a ZIP with index.csv; one running pack per society; only its requester reads it', async () => {
    const folder = await folderOf(w.sid, 'AUDIT_REPORTS');
    await makeDocument(folder, {
      title: 'Audit report 2025-26',
      category: 'AUDIT_REPORT',
      financialYear: '2025-26',
    });
    await makeDocument(folder, {
      title: 'Audit report 2024-25',
      category: 'AUDIT_REPORT',
      financialYear: '2024-25',
    });
    const r = await w.c(
      'post',
      '/documents/packs',
      { kind: 'AUDIT', financialYears: ['2025-26'] },
      { headers: idem() },
    );
    expect(r.status, JSON.stringify(r.body)).toBe(202);
    expect(r.body.data).toMatchObject({
      kind: 'AUDIT',
      status: 'QUEUED',
      financialYears: ['2025-26'],
      url: null,
    });
    await drainQueues();
    const st = await w.c('get', `/documents/packs/${r.body.data.id}`);
    expect(st.status).toBe(200);
    expect(st.body.data).toMatchObject({
      status: 'READY',
      errorCode: null,
      completedAt: '2026-12-07T04:30:00.000Z',
    });
    expect(st.body.data.url).toMatch(/^\/api\/v1\/dev\/files\//);
    const zip = documentsPortCalls.filter(c => c.fn === 'zip.build').at(-1)!.input as { entries: string[] };
    expect(zip.entries).toContain('index.csv');
    expect(zip.entries.some(p => p.startsWith('Finance/Audit reports/Audit report 2025-26 (v1)'))).toBe(true);
    expect(zip.entries.some(p => p.includes('2024-25'))).toBe(false);
    expect(st.body.data.documentCount).toBe(zip.entries.length - 1);
    expect(await audits('documents.pack.requested', r.body.data.id)).toBe(1);
    // the requester only
    expect((await w.secretary.c('get', `/documents/packs/${r.body.data.id}`)).body.code).toBe('NOT_FOUND');
    expect((await other.c('get', `/documents/packs/${r.body.data.id}`)).status).toBe(404);
    // a running pack blocks a second one
    await makeDocumentJob(w.sid, { kind: 'HANDOVER_PACK', status: 'RUNNING', requestedBy: w.adminId });
    const busy = await w.c('post', '/documents/packs', { kind: 'HANDOVER' }, { headers: idem() });
    expect([busy.status, busy.body.code]).toEqual([409, 'PACK_ALREADY_RUNNING']);
    await DocumentJob.update({ status: 'FAILED' }, { where: { societyId: w.sid, status: 'RUNNING' } });
    const handover = await w.c('post', '/documents/packs', { kind: 'HANDOVER' }, { headers: idem() });
    expect(handover.status).toBe(202);
    await drainQueues();
    const hz = documentsPortCalls.filter(c => c.fn === 'zip.build').at(-1)!.input as { entries: string[] };
    expect(hz.entries.length).toBeGreaterThan(zip.entries.length);
    // packs need the edit permission
    expect(
      (await w.treasurer.c('post', '/documents/packs', { kind: 'HANDOVER' }, { headers: idem() })).status,
    ).toBe(403);
  });

  it('8.11 documents.fileFromSource / archiveBySource (BR-23-14): create in the system folder, add a version, idempotent, holds', async () => {
    const file1 = makeFile(w.sid, { purpose: 'DOCUMENT', name: 'minutes-v1.pdf' });
    const input = {
      sourceModule: 'governance',
      sourceType: 'meeting',
      sourceId: 77,
      folderKey: 'MINUTES_GENERAL',
      title: 'AGM 2026 minutes',
      category: 'MINUTES' as const,
      fileId: file1,
    };
    const first = await documents.fileFromSource(w.admin, input, null);
    expect(first.versionNo).toBe(1);
    const doc = (await Document.findByPk(first.documentId))!;
    expect(doc).toMatchObject({
      sourceModule: 'governance',
      sourceType: 'meeting',
      retentionClass: 'PERMANENT',
    });
    expect(doc.folderId).toBe((await folderOf(w.sid, 'MINUTES_GENERAL')).id);
    expect(await documents.fileFromSource(w.admin, input, null)).toEqual(first); // same file: idempotent
    const file2 = makeFile(w.sid, { purpose: 'DOCUMENT', name: 'minutes-v2.pdf' });
    const second = await docTx(t =>
      documents.fileFromSource(w.admin, { ...input, fileId: file2, changeNote: 'Corrected' }, t),
    );
    expect(second).toEqual({ documentId: first.documentId, versionNo: 2 });
    // the seam other parts use goes to the same code
    const third = await documentsPorts().library.fileFromSource(w.admin, { ...input, fileId: file2 }, null);
    expect(third).toEqual(second);
    // archive by source: hold refuses unless force
    await w.c('post', `/documents/${first.documentId}/legal-hold`, { reason: 'Held for an inquiry 2026' });
    await expect(
      docTx(t =>
        documents.archiveBySource(
          w.admin,
          { sourceModule: 'governance', sourceType: 'meeting', sourceId: 77, reason: 'Meeting cancelled' },
          t,
        ),
      ),
    ).rejects.toMatchObject({ code: 'LEGAL_HOLD_ACTIVE' });
    await docTx(t =>
      documents.archiveBySource(
        w.admin,
        {
          sourceModule: 'governance',
          sourceType: 'meeting',
          sourceId: 77,
          reason: 'Meeting cancelled',
          force: true,
        },
        t,
      ),
    );
    expect((await Document.findByPk(first.documentId))!.status).toBe('ARCHIVED');
    // unknown source: no-op
    await docTx(t =>
      documents.archiveBySource(
        w.admin,
        { sourceModule: 'governance', sourceType: 'meeting', sourceId: 999, reason: 'Nothing' },
        t,
      ),
    );
    // unknown folder key
    await expect(
      documents.fileFromSource(w.admin, { ...input, sourceId: 78, folderKey: 'NOPE' }, null),
    ).rejects.toMatchObject({ code: 'FOLDER_NOT_FOUND' });
  });

  it("T23-01: another society's document is 404 DOCUMENT_NOT_FOUND on every route", async () => {
    const theirs = await makeDocument(await folderOf(other.sid, 'NOTICES'), { title: 'Their notice' });
    const id = theirs.id;
    const f = makeFile(w.sid, { ownerUserId: w.adminId });
    for (const [m, p, body] of [
      ['get', `/documents/${id}`, undefined],
      ['patch', `/documents/${id}`, { version: 1, title: 'Mine' }],
      ['post', `/documents/${id}/versions`, { version: 1, fileId: f }],
      ['get', `/documents/${id}/versions`, undefined],
      ['post', `/documents/${id}/versions/1/restore`, { version: 1 }],
      ['get', `/documents/${id}/download-url`, undefined],
      ['post', `/documents/${id}/archive`, { version: 1, reason: 'Not ours at all' }],
      ['post', `/documents/${id}/unarchive`, { version: 1 }],
      ['post', `/documents/${id}/legal-hold`, { reason: 'Not ours at all, sorry' }],
      ['delete', `/documents/${id}/legal-hold`, { reason: 'Not ours at all, sorry' }],
      ['get', `/documents/${id}/access-log`, undefined],
    ] as const) {
      const r = await w.c(m, p, body, m === 'post' && p.endsWith('/versions') ? { headers: idem() } : {});
      expect([p, r.status, r.body.code]).toEqual([p, 404, 'DOCUMENT_NOT_FOUND']);
    }
    const res = await w.owners[0]!.c('get', `/me/society-documents/${id}/download-url`);
    expect([res.status, res.body.code]).toEqual([404, 'DOCUMENT_NOT_FOUND']);
    const pack = await makeDocumentJob(other.sid, {
      kind: 'AUDIT_PACK',
      status: 'READY',
      requestedBy: w.adminId,
    });
    expect((await w.c('get', `/documents/packs/${pack.id}`)).status).toBe(404);
    // a register-export job is not a pack
    const exp = await makeDocumentJob(w.sid, { kind: 'REGISTER_EXPORT', requestedBy: w.adminId });
    expect((await w.c('get', `/documents/packs/${exp.id}`)).status).toBe(404);
    void sequelize;
  });
});
