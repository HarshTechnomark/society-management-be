import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  ApprovalRequest,
  AuditLog,
  MemberRegisterEntry,
  ShareCertificate,
  closeDb,
  sequelize,
} from '../../../src/models';
import { drainQueues } from '../../../src/lib/queue';
import { documentsPorts, setDocumentsPorts } from '../../../src/modules/documents/documents.ports';
import { shareCertificates } from '../../../src/modules/documents/documents.public';
import { idem } from '../../helpers/access';
import { committeeApprove, committeeReject, requestOf } from '../../helpers/approvals-decide';
import {
  docWorld,
  makeFile,
  makeMemberEntry,
  makeShareCertificate,
  resetDocuments,
  type DocWorld,
} from '../../helpers/documents';
import { coOwnerOn } from '../../helpers/documents-registers';

/** Part 23.3: share certificates (8.7, BR-23-37..42, 6.3); T23-31, T23-32, cancel, verify seam, downloads, isolation. */
afterAll(closeDb);

const TYPE = 'SHARE_CERTIFICATE_ACTION';
const audits = (action: string, entityId?: number) =>
  AuditLog.count({ where: { action, ...(entityId ? { entityId: String(entityId) } : {}) } });
const cert = (id: number) => ShareCertificate.findByPk(id).then(c => c!);
const approveOpen = async (id: number) => {
  const req = await requestOf(TYPE, id);
  expect(req?.status).toBe('PENDING');
  await committeeApprove(Number(req!.id));
  await drainQueues();
};

let w: DocWorld;
let other: DocWorld;
let ord: MemberRegisterEntry;
let joint: MemberRegisterEntry;
beforeAll(async () => {
  await resetDocuments();
  w = await docWorld();
  other = await docWorld();
  const o = w.owners[0]!;
  ord = await makeMemberEntry(w.sid, o.unitId, o.residentId, {
    name: 'Owner One',
    shares: null,
    admissionDate: '2026-02-01',
  });
  const co = await coOwnerOn(w, 0, 'Joint Holder');
  joint = await makeMemberEntry(w.sid, o.unitId, co.residentId, {
    memberClass: 'JOINT',
    name: 'Joint Holder',
    admissionDate: '2026-02-01',
  });
}, 300_000);

describe('BR-23-37 / 38 create, submit, issue', () => {
  let id: number;
  it('T23-31 draft with defaults: holders ORDINARY first, 5 shares of ₹50, numbers 1–5; second live certificate 409; no ordinary 422', async () => {
    const r = await w.c('post', '/share-certificates', { unitId: w.owners[0]!.unitId }, { headers: idem() });
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    id = r.body.data.id;
    expect(r.body.data).toMatchObject({
      status: 'DRAFT',
      certificateType: 'ORIGINAL',
      certificateNo: null,
      holderNames: 'Owner One and Joint Holder',
      sharesCount: 5,
      shareNoFrom: 1,
      shareNoTo: 5,
      faceValuePaise: 5000,
      totalValuePaise: 25_000,
      paidUpPaise: 25_000,
      pendingAction: null,
      pdfStatus: 'NOT_APPLICABLE',
      version: 1,
    });
    expect(r.body.data.holders.map((h: { registerEntryId: number }) => h.registerEntryId)).toEqual([
      ord.id,
      joint.id,
    ]);
    const again = await w.c(
      'post',
      '/share-certificates',
      { unitId: w.owners[0]!.unitId },
      { headers: idem() },
    );
    expect([again.status, again.body.code]).toEqual([409, 'SHARE_CERTIFICATE_EXISTS']);
    const none = await w.c(
      'post',
      '/share-certificates',
      { unitId: w.owners[1]!.unitId },
      { headers: idem() },
    );
    expect([none.status, none.body.code]).toEqual([422, 'MEMBER_ENTRY_REQUIRED']);
    expect(await audits('documents.share_certificate.created', id)).toBe(1);
  });

  it('PATCH a draft: holders, sharesCount (range grows in place when last), paidUp above total is 400, stale 409', async () => {
    const tooMuch = await w.c('patch', `/share-certificates/${id}`, { version: 1, paidUpPaise: 999_999 });
    expect([tooMuch.status, tooMuch.body.code]).toEqual([400, 'VALIDATION_FAILED']);
    const notHolder = await w.c('patch', `/share-certificates/${id}`, { version: 1, holders: [99_999] });
    expect([notHolder.status, notHolder.body.code]).toEqual([400, 'VALIDATION_FAILED']);
    const r = await w.c('patch', `/share-certificates/${id}`, {
      version: 1,
      sharesCount: 10,
      holders: [ord.id],
    });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body.data).toMatchObject({
      sharesCount: 10,
      shareNoFrom: 1,
      shareNoTo: 10,
      totalValuePaise: 50_000,
      paidUpPaise: 50_000,
      holderNames: 'Owner One',
      version: 2,
    });
    const back = await w.c('patch', `/share-certificates/${id}`, {
      version: 2,
      sharesCount: 5,
      holders: [joint.id, ord.id],
    });
    expect(back.body.data).toMatchObject({
      shareNoTo: 5,
      holderNames: 'Owner One and Joint Holder',
      version: 3,
    });
    const stale = await w.c('patch', `/share-certificates/${id}`, { version: 1, paidUpPaise: 1 });
    expect([stale.status, stale.body.code]).toEqual([409, 'STALE_VERSION']);
  });

  it('submit → PENDING_APPROVAL with an approval; rejection returns it to DRAFT with the note; a resubmit is approved: SHR number, entries, PDF', async () => {
    const s = await w.c('post', `/share-certificates/${id}/submit`, { version: 3 });
    expect(s.status, JSON.stringify(s.body)).toBe(200);
    expect(s.body.data).toMatchObject({ status: 'PENDING_APPROVAL', pendingAction: 'ISSUE' });
    const edit = await w.c('patch', `/share-certificates/${id}`, {
      version: s.body.data.version,
      paidUpPaise: 1,
    });
    expect([edit.status, edit.body.code]).toEqual([409, 'INVALID_STATE']);
    const req = await requestOf(TYPE, id);
    expect(req!.payload).toEqual({ action: 'ISSUE' });
    await committeeReject(Number(req!.id), 'Holder names need checking');
    let c = await cert(id);
    expect(c).toMatchObject({
      status: 'DRAFT',
      approvalRequestId: null,
      decisionNote: 'Holder names need checking',
      certificateNo: null,
    });
    const s2 = await w.c('post', `/share-certificates/${id}/submit`, { version: c.version });
    expect(s2.status, JSON.stringify(s2.body)).toBe(200);
    await approveOpen(id);
    c = await cert(id);
    expect(c).toMatchObject({
      status: 'ISSUED',
      certificateNo: 'SHR/2026-27/000001',
      issueDate: '2026-12-07',
      approvalRequestId: null,
      // PREMIUM: digital share certificates; integration: the render-pdf job (23.2 slot) runs inline after commit
      pdfStatus: 'READY',
    });
    expect(c.verifyCode).toMatch(/^[A-Za-z0-9]{16}$/);
    const entries = await MemberRegisterEntry.findAll({
      where: { id: [ord.id, joint.id] },
      order: [['id', 'ASC']],
    });
    expect(
      entries.map(e => [
        e.shareCertificateId,
        e.sharesHeld,
        e.shareNoFrom,
        e.shareNoTo,
        Number(e.amountPaidPaise),
      ]),
    ).toEqual([
      [id, 5, 1, 5, 25_000],
      [id, 0, null, null, 0],
    ]);
    expect(await audits('documents.share_certificate.issued', id)).toBe(1);
    await c.update({ pdfStatus: 'PENDING' } as never); // replay the window before the job ran
    const pending = await w.c('get', `/share-certificates/${id}/download-url`);
    expect([pending.status, pending.body.code]).toEqual([409, 'FILE_NOT_READY']);
    await documentsPorts().registers.renderSharePdf(w.sid, id);
    c = await cert(id);
    expect(c.pdfStatus).toBe('READY');
    expect(c.pdfSha256).toMatch(/^[0-9a-f]{64}$/);
    const dl = await w.c('get', `/share-certificates/${id}/download-url`);
    expect(dl.status, JSON.stringify(dl.body)).toBe(200);
    expect(dl.body.data.fileName).toBe('SHR-2026-27-000001.pdf');
    const mine = await w.owners[0]!.c('get', `/me/membership/share-certificates/${id}/download-url`);
    expect(mine.status, JSON.stringify(mine.body)).toBe(200);
    const notMine = await w.owners[1]!.c('get', `/me/membership/share-certificates/${id}/download-url`);
    expect([notMine.status, notMine.body.code]).toEqual([404, 'NOT_FOUND']);
    // BR-23-42
    expect(await shareCertificates.currentForUnit(w.sid, w.owners[0]!.unitId)).toMatchObject({
      id,
      certificateNo: 'SHR/2026-27/000001',
      sharesCount: 5,
      issueDate: '2026-12-07',
    });
    expect(await shareCertificates.currentForUnit(w.sid, w.owners[1]!.unitId)).toBeNull();
  });

  it('numbers are gapless across flats; discard cancels a draft without approval; render failures end FAILED', async () => {
    const o = w.owners[2]!;
    const e = await makeMemberEntry(w.sid, o.unitId, o.residentId, {
      shares: null,
      admissionDate: '2026-02-01',
    });
    const r = await w.c(
      'post',
      '/share-certificates',
      { unitId: o.unitId, sharesCount: 3 },
      { headers: idem() },
    );
    expect(r.body.data).toMatchObject({ shareNoFrom: 6, shareNoTo: 8 });
    const d = await w.c('post', `/share-certificates/${r.body.data.id}/discard`, { version: 1 });
    expect(d.status, JSON.stringify(d.body)).toBe(200);
    expect(d.body.data).toMatchObject({ status: 'CANCELLED', cancelReason: 'Draft discarded' });
    expect(await audits('documents.share_certificate.discarded', r.body.data.id)).toBe(1);
    const twice = await w.c('post', `/share-certificates/${r.body.data.id}/discard`, { version: 2 });
    expect([twice.status, twice.body.code]).toEqual([409, 'INVALID_STATE']);
    const c = await makeShareCertificate(e, { from: 50, certificateNo: 'SHR/2026-27/000090' });
    await c.update({ pdfStatus: 'PENDING' } as never);
    setDocumentsPorts({
      renderer: { shareCertificatePdf: async () => Promise.reject(new Error('renderer down')) },
    });
    await documentsPorts().registers.renderSharePdf(w.sid, c.id);
    setDocumentsPorts();
    expect((await cert(c.id)).pdfStatus).toBe('FAILED');
    const dl = await w.c('get', `/share-certificates/${c.id}/download-url`);
    expect([dl.status, dl.body.code]).toEqual([409, 'INVALID_STATE']);
    await c.update({ status: 'CANCELLED', cancelReason: 'Cleanup for the next test' } as never);
  });
});

describe('BR-23-39 duplicate, BR-23-40 cancel, verification', () => {
  let originalId: number;
  let dupId: number;
  it('T23-32 LOST without indemnity 422; with it a DUPLICATE draft submitted; a second duplicate 409; approval supersedes the original', async () => {
    const original = await ShareCertificate.findOne({
      where: { societyId: w.sid, certificateNo: 'SHR/2026-27/000001' },
    });
    originalId = original!.id;
    const lost = await w.c(
      'post',
      `/share-certificates/${originalId}/duplicate`,
      { reason: 'LOST' },
      { headers: idem() },
    );
    expect([lost.status, lost.body.code]).toEqual([422, 'INDEMNITY_REQUIRED']);
    const fileId = makeFile(w.sid, { ownerUserId: w.adminId, name: 'indemnity.pdf' });
    const r = await w.c(
      'post',
      `/share-certificates/${originalId}/duplicate`,
      { reason: 'LOST', indemnityFileId: fileId },
      { headers: idem() },
    );
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    dupId = r.body.data.id;
    expect(r.body.data).toMatchObject({
      certificateType: 'DUPLICATE',
      status: 'PENDING_APPROVAL',
      pendingAction: 'DUPLICATE',
      duplicateOf: { id: originalId, certificateNo: 'SHR/2026-27/000001' },
      duplicateReason: 'LOST',
      indemnityFileId: fileId,
      shareNoFrom: 1,
      shareNoTo: 5,
    });
    const second = await w.c(
      'post',
      `/share-certificates/${originalId}/duplicate`,
      { reason: 'DAMAGED' },
      { headers: idem() },
    );
    expect([second.status, second.body.code]).toEqual([409, 'DUPLICATE_ALREADY_PENDING']);
    const v = await documentsPorts().registers.verifyShare((await cert(originalId)).verifyCode!);
    expect(v).toMatchObject({
      kind: 'SHARE',
      status: 'VALID',
      holderNameMasked: 'O*** O*** and J*** H***',
      shareCount: 5,
    });
    await approveOpen(dupId);
    const [o, d] = [await cert(originalId), await cert(dupId)];
    expect(o).toMatchObject({ status: 'SUPERSEDED', supersededById: dupId, supersededOn: '2026-12-07' });
    expect(d).toMatchObject({
      status: 'ISSUED',
      certificateNo: 'SHR/2026-27/000002',
      approvalRequestId: null,
    });
    expect(d.endorsementText).toContain('Duplicate of certificate SHR/2026-27/000001');
    expect((await MemberRegisterEntry.findByPk(ord.id))!.shareCertificateId).toBe(dupId);
    expect((await documentsPorts().registers.verifyShare(o.verifyCode!))?.status).toBe('SUPERSEDED');
    expect(await documentsPorts().registers.verifyShare('ZZZZZZZZZZZZZZZZ')).toBeNull();
    const notIssued = await w.c(
      'post',
      `/share-certificates/${originalId}/duplicate`,
      { reason: 'DAMAGED' },
      { headers: idem() },
    );
    expect([notIssued.status, notIssued.body.code]).toEqual([409, 'INVALID_STATE']);
  });

  it('BR-23-40 cancel: DRAFT refused, ISSUED through module 14; a second action 409 APPROVAL_ALREADY_PENDING; approval cancels', async () => {
    const d = await cert(dupId);
    const short = await w.c('post', `/share-certificates/${dupId}/cancel`, {
      version: d.version,
      reason: 'short',
    });
    expect([short.status, short.body.code]).toEqual([400, 'VALIDATION_FAILED']);
    const r = await w.c('post', `/share-certificates/${dupId}/cancel`, {
      version: d.version,
      reason: 'Shares surrendered on cessation',
    });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body.data).toMatchObject({ status: 'ISSUED', pendingAction: 'CANCEL' });
    const again = await w.c('post', `/share-certificates/${dupId}/cancel`, {
      version: r.body.data.version,
      reason: 'Shares surrendered on cessation',
    });
    expect([again.status, again.body.code]).toEqual([409, 'APPROVAL_ALREADY_PENDING']);
    const dup = await w.c(
      'post',
      `/share-certificates/${dupId}/duplicate`,
      { reason: 'DAMAGED' },
      { headers: idem() },
    );
    expect([dup.status, dup.body.code]).toEqual([409, 'APPROVAL_ALREADY_PENDING']);
    await approveOpen(dupId);
    expect(await cert(dupId)).toMatchObject({
      status: 'CANCELLED',
      cancelledOn: '2026-12-07',
      cancelReason: 'Shares surrendered on cessation',
      approvalRequestId: null,
    });
    expect((await documentsPorts().registers.verifyShare((await cert(dupId)).verifyCode!))?.status).toBe(
      'CANCELLED',
    );
    expect(await shareCertificates.currentForUnit(w.sid, w.owners[0]!.unitId)).toBeNull();
    const draftCancel = await w.c('post', `/share-certificates/${dupId}/cancel`, {
      version: 99,
      reason: 'Already cancelled',
    });
    expect(draftCancel.status).toBe(409);
  });

  it('seam registers.duplicateFromRequest (23.2 SHARE_DUPLICATE): a duplicate issued at once in the approval transaction', async () => {
    const o = w.owners[1]!;
    const e = await makeMemberEntry(w.sid, o.unitId, o.residentId, {
      shares: { from: 100, to: 104 },
      admissionDate: '2026-02-01',
    });
    const c = await makeShareCertificate(e, { from: 100, certificateNo: 'SHR/2026-27/000091' });
    await e.update({ shareCertificateId: c.id } as never);
    const lost = sequelize.transaction(t =>
      documentsPorts().registers.duplicateFromRequest(
        w.admin,
        { requestId: 1, unitId: o.unitId, shareCertificateId: null, reason: 'LOST', indemnityFileId: null },
        t,
      ),
    );
    await expect(lost).rejects.toMatchObject({ code: 'INDEMNITY_REQUIRED' });
    const out = await sequelize.transaction(t =>
      documentsPorts().registers.duplicateFromRequest(
        w.admin,
        {
          requestId: 1,
          unitId: o.unitId,
          shareCertificateId: null,
          reason: 'DAMAGED',
          indemnityFileId: null,
        },
        t,
      ),
    );
    const d = await cert(out.shareCertificateId);
    expect(d).toMatchObject({
      certificateType: 'DUPLICATE',
      status: 'ISSUED',
      duplicateOfId: c.id,
      shareNoFrom: 100,
    });
    expect((await cert(c.id)).status).toBe('SUPERSEDED');
    expect((await MemberRegisterEntry.findByPk(e.id))!.shareCertificateId).toBe(d.id);
    expect(await ApprovalRequest.count({ where: { type: TYPE, entityId: d.id } })).toBe(0);
  });

  it('STANDARD plan: no PDF (NOT_APPLICABLE), download 409 INVALID_STATE, verification of the code is null', async () => {
    const s = await docWorld('STANDARD');
    const o = s.owners[0]!;
    await makeMemberEntry(s.sid, o.unitId, o.residentId, { shares: null, admissionDate: '2026-02-01' });
    const r = await s.c('post', '/share-certificates', { unitId: o.unitId }, { headers: idem() });
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    await s.c('post', `/share-certificates/${r.body.data.id}/submit`, { version: 1 });
    await approveOpen(r.body.data.id);
    const c = await cert(r.body.data.id);
    expect(c).toMatchObject({
      status: 'ISSUED',
      pdfStatus: 'NOT_APPLICABLE',
      certificateNo: 'SHR/2026-27/000001',
    });
    const dl = await s.c('get', `/share-certificates/${c.id}/download-url`);
    expect(dl.status).toBe(402); // the route needs documents.digital_share_certificates
    expect(await documentsPorts().registers.verifyShare(c.verifyCode!)).toBeNull();
  });
});

describe('lists, permissions and isolation', () => {
  it('GET /share-certificates filters and sorts; residents 403', async () => {
    const all = await w.c('get', '/share-certificates', undefined, {
      query: { status: 'ISSUED,SUPERSEDED', sortBy: 'certificateNo' },
    });
    expect(all.status, JSON.stringify(all.body)).toBe(200);
    expect(all.body.data.map((c: { status: string }) => c.status).sort()).toEqual([
      'ISSUED',
      'SUPERSEDED',
      'SUPERSEDED',
    ]);
    const q = await w.c('get', '/share-certificates', undefined, { query: { q: 'SHR/2026-27/000002' } });
    expect(q.body.data).toHaveLength(1);
    expect((await w.owners[0]!.c('get', '/share-certificates')).status).toBe(403);
  });

  it('T23-01 another society’s share certificate is 404 on every id route', async () => {
    const o = other.owners[0]!;
    const e = await makeMemberEntry(other.sid, o.unitId, o.residentId);
    const c = await makeShareCertificate(e, { status: 'DRAFT' });
    const calls: [string, string, unknown?][] = [
      ['get', `/share-certificates/${c.id}`],
      ['patch', `/share-certificates/${c.id}`, { version: 1, paidUpPaise: 1 }],
      ['post', `/share-certificates/${c.id}/submit`, { version: 1 }],
      ['post', `/share-certificates/${c.id}/discard`, { version: 1 }],
      ['post', `/share-certificates/${c.id}/cancel`, { version: 1, reason: 'Testing isolation here' }],
      ['get', `/share-certificates/${c.id}/download-url`],
    ];
    for (const [m, p, body] of calls) {
      const r = await w.c(m as never, p, body);
      expect([p, r.status, r.body.code]).toEqual([p, 404, 'NOT_FOUND']);
    }
    const dup = await w.c(
      'post',
      `/share-certificates/${c.id}/duplicate`,
      { reason: 'DAMAGED' },
      { headers: idem() },
    );
    expect([dup.status, dup.body.code]).toEqual([404, 'NOT_FOUND']);
  });
});
