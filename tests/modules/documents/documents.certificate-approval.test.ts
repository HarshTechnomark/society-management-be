import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { setNow } from '../../../src/lib/clock';
import {
  ApprovalRequest,
  AuditLog,
  CertificateRequest,
  Invoice,
  ShareCertificate,
  Society,
  closeDb,
} from '../../../src/models';
import { JOBS } from '../../../src/modules/documents/documents.constants';
import { runDocumentsJob } from '../../../src/modules/documents/documents.jobs';
import { seedCertificates } from '../../../src/modules/documents/documents.seed';
import { documentsPortCalls, setDocumentsPorts } from '../../../src/modules/documents/documents.ports';
import { idem } from '../../helpers/access';
import { payInvoice } from '../../helpers/amenities-booking';
import { autoApproveType, ensureSystemUser, requestOf } from '../../helpers/approvals-decide';
import { events } from '../../helpers/auth';
import {
  docWorld,
  makeCertificateRequest,
  makeFile,
  makeMemberEntry,
  makeShareCertificate,
  resetDocuments,
  type DocWorld,
} from '../../helpers/documents';
import {
  addDues,
  decide,
  inboxOf,
  raise,
  releaseOnCancel,
  setBillingPorts,
  setCertConfig,
  settle,
} from '../../helpers/documents-certificates';

/** Part 23.2: module 14 decisions (BR-23-22, 23, 27, 29), fee sync (BR-23-21) and the PDF job (BR-23-24). */
afterAll(closeDb);

let w: DocWorld;
beforeEach(async () => {
  await resetDocuments();
  await ensureSystemUser();
  setBillingPorts();
  w = await docWorld();
});
const o1 = () => w.owners[0]!;
const o2 = () => w.owners[1]!;
const row = (id: number) => CertificateRequest.findByPk(id).then(r => r!);

describe('BR-23-23 / 24 approval, number, verify code, PDF', () => {
  it('T23-19 approve: CRT/2026-27/000001, 16-char code, validity, PDF READY, ISSUED, requester notified, realtime ids only', async () => {
    const models: Record<string, any>[] = [];
    setDocumentsPorts({
      renderer: {
        certificatePdf: async input => {
          models.push(input.model);
          return Buffer.from('%PDF-1.4 test certificate');
        },
      },
    });
    const r = await raise(o1(), 'NOC_SALE', { buyerName: 'Buyer Person', remarks: 'Sale in Jan' });
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    const d = await decide(w, r.body.data.id);
    expect(d.status, JSON.stringify(d.body)).toBe(200);
    await settle();
    const cr = await row(r.body.data.id);
    expect(cr).toMatchObject({
      status: 'ISSUED',
      pdfStatus: 'READY',
      certificateNo: 'CRT/2026-27/000001',
      issuedOn: '2026-12-07',
      validUntil: '2027-03-06', // 90 days including the issue date
      templateVersion: 1,
    });
    expect(cr.verifyCode).toMatch(/^[A-Za-z0-9]{16}$/);
    expect(cr.pdfSha256).toMatch(/^[0-9a-f]{64}$/);
    expect(cr.pdfFileId).toBeTruthy();
    expect(models).toHaveLength(1);
    const m = models[0]!;
    expect(m.title).toBe('No Objection Certificate (Sale)');
    expect(m.body).toBe(
      `This is to certify that Owner One is the member of Documents CHS holding flat ${w.units[0]!.label}. The society has no objection to the sale of the flat to Buyer Person, subject to the bye-laws and transfer procedure.`,
    );
    expect(m.qrUrl).toBe(`https://my.societyapp.in/verify/${cr.verifyCode}`);
    expect(m.footer).toBe('Verify at my.societyapp.in/verify');
    expect(m.approvedBy).toBe('Approved by Secretary, Secretary');
    expect(m.letterhead).toMatchObject({ name: 'Documents CHS' });
    expect(m.duesLine).toBeNull();
    expect(documentsPortCalls.some(c => c.fn === 'files.link')).toBe(true);
    const inbox = await inboxOf(o1().userId, 'certificates.issued');
    expect(inbox).toHaveLength(1);
    expect(inbox[0]!.deepLink).toBe(`/me/certificates/${cr.id}`);
    const rt = events.filter(
      e => e.room === `user:${o1().userId}` && e.event === 'documents.certificate.changed',
    );
    expect(rt.map(e => (e.payload as any).status)).toEqual(['PENDING_APPROVAL', 'APPROVED', 'ISSUED']);
    expect(Object.keys(rt[0]!.payload as object).sort()).toEqual(['requestId', 'status']);
    const detail = await o1().c('get', `/me/certificate-requests/${cr.id}`);
    expect(detail.body.data).toMatchObject({
      status: 'ISSUED',
      canDownload: true,
      approval: { status: 'APPROVED' },
    });
    expect(detail.body.data.timeline.map((x: any) => x.status)).toEqual([
      'PENDING_APPROVAL',
      'APPROVED',
      'ISSUED',
    ]);
    expect(await AuditLog.count({ where: { action: 'documents.certificate_request.approved' } })).toBe(1);
    expect(await AuditLog.count({ where: { action: 'documents.certificate_request.issued' } })).toBe(1);
    expect((await o1().c('get', `/me/certificate-requests/${cr.id}/download-url`)).status).toBe(200);
  });

  it('T23-20 reject → REJECTED without a number, requester told the reason; raised again; parallel approvals take consecutive numbers', async () => {
    const r = await raise(o1(), 'NO_DUES');
    const d = await decide(w, r.body.data.id, 'reject', w.secretary.c, 'Society records disagree');
    expect(d.status, JSON.stringify(d.body)).toBe(200);
    const rejected = await row(r.body.data.id);
    expect(rejected).toMatchObject({
      status: 'REJECTED',
      certificateNo: null,
      decisionNote: 'Society records disagree',
    });
    expect(await inboxOf(o1().userId, 'certificates.rejected')).toHaveLength(1);
    const again = await raise(o1(), 'NO_DUES');
    expect(again.status).toBe(201);
    const b = await raise(o2(), 'NO_DUES');
    const [x, y] = await Promise.all([
      decide(w, again.body.data.id, 'approve', w.secretary.c),
      decide(w, b.body.data.id, 'approve', w.c),
    ]);
    expect([x.status, y.status]).toEqual([200, 200]);
    await settle();
    const nos = [
      (await row(again.body.data.id)).certificateNo,
      (await row(b.body.data.id)).certificateNo,
    ].sort();
    expect(nos).toEqual(['CRT/2026-27/000001', 'CRT/2026-27/000002']);
    expect((await row(again.body.data.id)).validUntil).toBe('2027-01-05'); // NO_DUES 30 days
  });

  it('BR-23-23 dues appear before approval: the approval fails with 422 CERTIFICATE_BLOCKED_DUES and the request stays pending', async () => {
    const r = await raise(o1(), 'NO_DUES');
    await addDues(w, o1().unitId, 300);
    const d = await decide(w, r.body.data.id);
    expect([d.status, d.body.code]).toEqual([422, 'CERTIFICATE_BLOCKED_DUES']);
    expect((await row(r.body.data.id)).status).toBe('PENDING_APPROVAL');
    expect((await requestOf('CERTIFICATE_REQUEST', r.body.data.id))!.status).toBe('PENDING');
    await addDues(w, o1().unitId, -300);
    expect((await decide(w, r.body.data.id)).status).toBe(200);
  });

  it('BR-23-19 MENTION prints the dues at approval in the PDF', async () => {
    const models: Record<string, any>[] = [];
    setDocumentsPorts({
      renderer: { certificatePdf: async input => (models.push(input.model), Buffer.from('%PDF')) },
    });
    await addDues(w, o1().unitId, 150_000);
    const r = await raise(o1(), 'NOC_RENT', {
      tenantName: 'Licensee',
      startDate: '2027-01-01',
      endDate: '2027-12-31',
    });
    await addDues(w, o1().unitId, 50_000);
    expect((await decide(w, r.body.data.id)).status).toBe(200);
    await settle();
    expect(Number((await row(r.body.data.id)).duesBalancePaise)).toBe(200_000);
    expect(models[0]!.duesLine).toBe('Outstanding dues at the date of issue: ₹2,000');
    expect(models[0]!.body).toContain('to Licensee from 2027-01-01 for 12 months');
  });

  it('BR-23-31 an admin raises on behalf: the admin cannot approve it (module 14 maker-checker), the secretary can', async () => {
    const r = await w.c(
      'post',
      '/certificate-requests',
      {
        unitId: o1().unitId,
        certificateType: 'ADDRESS_PROOF',
        requesterResidentId: o1().residentId,
        details: { addressUse: 'Bank KYC' },
      },
      { headers: idem() },
    );
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    const own = await decide(w, r.body.data.id, 'approve', w.c);
    expect(own.status).not.toBe(200);
    expect((await row(r.body.data.id)).status).toBe('PENDING_APPROVAL');
    expect((await decide(w, r.body.data.id, 'approve', w.secretary.c)).status).toBe(200);
    await settle();
    expect((await row(r.body.data.id)).status).toBe('ISSUED');
  });

  it('an auto-approve rule issues at once; a request cancelled after approval → 409 INVALID_STATE', async () => {
    await autoApproveType('CERTIFICATE_REQUEST', w.sid);
    const r = await raise(o1(), 'ADDRESS_PROOF', { addressUse: 'Bank KYC' });
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    expect(r.body.data).toMatchObject({
      status: 'APPROVED',
      certificateNo: 'CRT/2026-27/000001',
      pdfStatus: 'PENDING',
    });
    await settle();
    expect((await row(r.body.data.id)).status).toBe('ISSUED');
    const c = await o1().c('post', `/me/certificate-requests/${r.body.data.id}/cancel`, {});
    expect([c.status, c.body.code]).toEqual([409, 'INVALID_STATE']);
  });
});

describe('BR-23-21 fee sync, expiry, refunds', () => {
  it('T23-17 fee 200: paid → the sync job moves it to PENDING_APPROVAL and raises the approval; a second run does nothing', async () => {
    await setCertConfig(w.sid, { NO_DUES: { feePaise: 20_000 } });
    const r = await raise(o1(), 'NO_DUES');
    expect(await runDocumentsJob(JOBS.feeSync, { societyId: w.sid })).toEqual([w.sid]);
    expect((await row(r.body.data.id)).status).toBe('AWAITING_FEE'); // unpaid, not due yet
    await payInvoice(w.sid, r.body.data.feeInvoiceId);
    await runDocumentsJob(JOBS.feeSync, { societyId: w.sid });
    const cr = await row(r.body.data.id);
    expect(cr.status).toBe('PENDING_APPROVAL');
    expect(cr.feePaidAt).toBeTruthy();
    expect(cr.approvalRequestId).toBeTruthy();
    await runDocumentsJob(JOBS.feeSync, { societyId: w.sid });
    expect(await ApprovalRequest.count({ where: { type: 'CERTIFICATE_REQUEST' } })).toBe(1);
    const detail = await w.c('get', `/certificate-requests/${cr.id}`);
    expect(detail.body.data.timeline.map((x: any) => x.status)).toEqual(['AWAITING_FEE', 'PENDING_APPROVAL']);
  });

  it('T23-18 fee unpaid past the due date → EXPIRED, invoice cancelled by source, requester notified', async () => {
    await setCertConfig(w.sid, { NO_DUES: { feePaise: 20_000 } });
    const r = await raise(o1(), 'NO_DUES');
    setNow('2026-12-14T10:00:00Z'); // due date 14 Dec: not yet late
    await runDocumentsJob(JOBS.feeSync, { societyId: w.sid });
    expect((await row(r.body.data.id)).status).toBe('AWAITING_FEE');
    setNow('2026-12-15T04:30:00Z');
    await runDocumentsJob(JOBS.feeSync, { societyId: w.sid });
    expect((await row(r.body.data.id)).status).toBe('EXPIRED');
    expect((await Invoice.findByPk(r.body.data.feeInvoiceId))!.status).toBe('CANCELLED');
    expect(await inboxOf(o1().userId, 'certificates.expired')).toHaveLength(1);
    expect(await AuditLog.count({ where: { action: 'documents.certificate_request.expired' } })).toBe(1);
  });

  it('BR-23-27 rejection with a paid fee credits the invoice to the advance', async () => {
    releaseOnCancel(w.sid);
    await setCertConfig(w.sid, { ADDRESS_PROOF: { feePaise: 10_000 } });
    const r = await raise(o1(), 'ADDRESS_PROOF', { addressUse: 'Bank KYC' });
    await payInvoice(w.sid, r.body.data.feeInvoiceId);
    await runDocumentsJob(JOBS.feeSync, { societyId: w.sid });
    expect((await decide(w, r.body.data.id, 'reject')).status).toBe(200);
    expect((await row(r.body.data.id)).status).toBe('REJECTED');
    expect(Number((await Invoice.findByPk(r.body.data.feeInvoiceId))!.creditedPaise)).toBe(10_000);
  });
});

describe('BR-23-24 PDF failures', () => {
  it('5 failed attempts → FAILED, staff notified; regenerate → READY with the same number', async () => {
    let calls = 0;
    setDocumentsPorts({
      renderer: {
        certificatePdf: async () => {
          calls += 1;
          throw new Error('renderer down');
        },
      },
    });
    const r = await raise(o1(), 'NO_DUES');
    expect((await decide(w, r.body.data.id)).status).toBe(200);
    await settle();
    expect(calls).toBe(5);
    const failed = await row(r.body.data.id);
    expect(failed).toMatchObject({
      status: 'APPROVED',
      pdfStatus: 'FAILED',
      certificateNo: 'CRT/2026-27/000001',
    });
    expect(await inboxOf(w.secretary.userId, 'certificates.pdf_failed')).toHaveLength(1);
    expect(await inboxOf(o1().userId, 'certificates.pdf_failed', 0)).toHaveLength(0);
    setDocumentsPorts();
    const re = await w.c('post', `/certificate-requests/${failed.id}/regenerate-pdf`, {});
    expect(re.status).toBe(202);
    await settle();
    expect(await row(failed.id)).toMatchObject({
      status: 'ISSUED',
      pdfStatus: 'READY',
      certificateNo: 'CRT/2026-27/000001',
    });
  });

  it('BR-23-19 dues just before the render: FAILED without a PDF; a job for a row that is not pending does nothing', async () => {
    const cr = await makeCertificateRequest(w.sid, o1().unitId, o1().residentId, { status: 'APPROVED' });
    await cr.update({ pdfStatus: 'PENDING' } as never);
    await addDues(w, o1().unitId, 100);
    await runDocumentsJob(JOBS.renderPdf, { societyId: w.sid, requestId: cr.id });
    expect(await row(cr.id)).toMatchObject({ status: 'APPROVED', pdfStatus: 'FAILED' });
    const before = documentsPortCalls.length;
    await runDocumentsJob(JOBS.renderPdf, { societyId: w.sid, requestId: cr.id });
    expect(documentsPortCalls.length).toBe(before);
  });

  it('a share certificate PDF job goes to the 23.3 builder seam', async () => {
    const seen: number[] = [];
    setDocumentsPorts({ registers: { renderSharePdf: async (_s, id) => void seen.push(id) } });
    await runDocumentsJob(JOBS.renderPdf, { societyId: w.sid, shareCertificateId: 77 });
    expect(seen).toEqual([77]);
  });
});

describe('BR-23-29 SHARE_DUPLICATE', () => {
  it('T23-32 lost without an indemnity → 422 INDEMNITY_REQUIRED; with it the approval runs the 23.3 duplicate seam and the request is ISSUED without a CRT number', async () => {
    const entry = await makeMemberEntry(w.sid, o1().unitId, o1().residentId);
    const cert = await makeShareCertificate(entry);
    const lost = await raise(o1(), 'SHARE_DUPLICATE', { reason: 'LOST' });
    expect([lost.status, lost.body.code]).toEqual([422, 'INDEMNITY_REQUIRED']);
    const fileId = makeFile(w.sid, { ownerUserId: o1().userId });
    const r = await raise(o1(), 'SHARE_DUPLICATE', { reason: 'LOST', indemnityFileId: fileId });
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    expect(r.body.data.details).toMatchObject({ shareCertificateId: cert.id, indemnityFileId: fileId });
    const calls: { input: any; inTx: boolean }[] = [];
    setDocumentsPorts({
      registers: {
        duplicateFromRequest: async (_ctx, input, t) => {
          calls.push({ input, inTx: !!t });
          return { shareCertificateId: cert.id };
        },
      },
    });
    expect((await decide(w, r.body.data.id)).status).toBe(200);
    expect(calls).toEqual([
      {
        input: {
          requestId: r.body.data.id,
          unitId: o1().unitId,
          shareCertificateId: cert.id,
          reason: 'LOST',
          indemnityFileId: fileId,
        },
        inTx: true,
      },
    ]);
    const cr = await row(r.body.data.id);
    expect(cr).toMatchObject({
      status: 'ISSUED',
      shareCertificateId: cert.id,
      certificateNo: null,
      verifyCode: null,
    });
    expect(await inboxOf(o1().userId, 'certificates.issued')).toHaveLength(1);
    // a flat without an issued share certificate cannot ask for a duplicate
    await makeMemberEntry(w.sid, o2().unitId, o2().residentId);
    const none = await raise(o2(), 'SHARE_DUPLICATE', { reason: 'DAMAGED' });
    expect([none.status, none.body.code]).toEqual([422, 'CERTIFICATE_NOT_ALLOWED']);
    expect(await ShareCertificate.count()).toBe(1);
  });
});

describe('section 16 demo seed', () => {
  it('Sky Heights gets one ISSUED NOC with its PDF and one PENDING_APPROVAL NO_DUES in the inbox; a second run adds nothing', async () => {
    expect(await seedCertificates()).toEqual({ created: [], skipped: ['sky-heights missing'] });
    await Society.update({ slug: 'sky-heights' } as never, { where: { id: w.sid } });
    const first = await seedCertificates();
    expect(first.created).toHaveLength(2);
    const rows = await CertificateRequest.findAll({ where: { societyId: w.sid }, order: [['id', 'ASC']] });
    expect(rows.map(r => [r.certificateType, r.status, r.pdfStatus])).toEqual([
      ['NOC_RENT', 'ISSUED', 'READY'],
      ['NO_DUES', 'PENDING_APPROVAL', 'NOT_APPLICABLE'],
    ]);
    expect(rows[0]!.certificateNo).toBe('CRT/2026-27/000001');
    expect((await requestOf('CERTIFICATE_REQUEST', rows[1]!.id))!.status).toBe('PENDING');
    const second = await seedCertificates();
    expect(second.created).toEqual([]);
    expect(await CertificateRequest.count({ where: { societyId: w.sid } })).toBe(2);
  });
});
