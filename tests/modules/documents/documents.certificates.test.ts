import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { ApprovalRequest, AuditLog, CertificateRequest, Invoice, closeDb } from '../../../src/models';
import request from 'supertest';
import { idem } from '../../helpers/access';
import { app } from '../../helpers/auth';
import { ensureSystemUser, requestOf } from '../../helpers/approvals-decide';
import { payInvoice } from '../../helpers/amenities-booking';
import { residentUser } from '../../helpers/residents';
import {
  docWorld,
  makeCertificateRequest,
  makeFile,
  makeMemberEntry,
  resetDocuments,
  type DocWorld,
} from '../../helpers/documents';
import {
  addDues,
  familyOn,
  inboxOf,
  raise,
  releaseOnCancel,
  setBillingPorts,
  setCertConfig,
  settle,
  tenantOn,
} from '../../helpers/documents-certificates';

/** Part 23.2: certificate desk routes (8.5), resident requests, cancel / waive / revoke / regenerate / download, lists, bulk, permissions, isolation. */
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

describe('8.5 certificate types', () => {
  it('GET /certificate-types lists the 7 types with the 7.14 defaults; changes to certificates.config show at once', async () => {
    const r = await w.c('get', '/certificate-types');
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body.data).toHaveLength(7);
    expect(r.body.data.find((x: any) => x.certificateType === 'NO_DUES')).toEqual({
      certificateType: 'NO_DUES',
      label: 'No Dues Certificate',
      enabled: true,
      feePaise: 0,
      duesPolicy: 'REQUIRE_CLEAR',
      requesters: 'OWNER',
      validityDays: 30,
      templateVersion: 1,
      needsRegisters: false,
    });
    expect(r.body.data.find((x: any) => x.certificateType === 'MEMBERSHIP').needsRegisters).toBe(true);
    await setCertConfig(w.sid, { NOC_LOAN: { enabled: false }, NO_DUES: { feePaise: 20_000 } });
    const again = await w.c('get', '/certificate-types');
    expect(again.body.data.find((x: any) => x.certificateType === 'NOC_LOAN').enabled).toBe(false);
    expect(again.body.data.find((x: any) => x.certificateType === 'NO_DUES').feePaise).toBe(20_000);
  });

  it('GET /me/certificate-types: requestable types per unit (D15 blocksOnDues); the tenant only gets ADDRESS_PROOF', async () => {
    const r = await o1().c('get', '/me/certificate-types');
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body.data.map((x: any) => x.certificateType)).toEqual([
      'NOC_SALE',
      'NOC_RENT',
      'NOC_LOAN',
      'ADDRESS_PROOF',
      'NO_DUES',
    ]); // no register entry yet: MEMBERSHIP and SHARE_DUPLICATE are not requestable
    const noDues = r.body.data.find((x: any) => x.certificateType === 'NO_DUES');
    expect(noDues).toMatchObject({ blocksOnDues: true, feePaise: 0, validityDays: 30 });
    expect(noDues.units).toEqual([
      { unitId: o1().unitId, unitLabel: w.units[0]!.label, allowed: true, reasonCode: null },
    ]);
    expect(noDues).not.toHaveProperty('duesPolicy');
    await makeMemberEntry(w.sid, o1().unitId, o1().residentId);
    const withEntry = await o1().c('get', '/me/certificate-types');
    expect(withEntry.body.data.map((x: any) => x.certificateType)).toContain('MEMBERSHIP');
    const tenant = await tenantOn(w);
    const t = await tenant.c('get', '/me/certificate-types');
    expect(t.body.data.map((x: any) => x.certificateType)).toEqual(['ADDRESS_PROOF']);
  });

  it('GET /me/certificate-types: an open request gives CERTIFICATE_REQUEST_OPEN, dues on a REQUIRE_CLEAR type CERTIFICATE_BLOCKED_DUES', async () => {
    expect((await raise(o1(), 'ADDRESS_PROOF', { addressUse: 'Bank KYC' })).status).toBe(201);
    const r = await o1().c('get', '/me/certificate-types');
    const unitOf = (type: string) => r.body.data.find((x: any) => x.certificateType === type)?.units[0];
    expect(unitOf('ADDRESS_PROOF')).toMatchObject({ allowed: false, reasonCode: 'CERTIFICATE_REQUEST_OPEN' });
    expect(unitOf('NO_DUES')).toMatchObject({ allowed: true, reasonCode: null });
    await addDues(w, o1().unitId, 50_000);
    const d = await o1().c('get', '/me/certificate-types');
    const noDues = d.body.data.find((x: any) => x.certificateType === 'NO_DUES');
    expect(noDues.units[0]).toMatchObject({ allowed: false, reasonCode: 'CERTIFICATE_BLOCKED_DUES' });
  });
});

describe('8.5 resident requests (BR-23-17..20, 28)', () => {
  it('NO_DUES with no fee → 201 PENDING_APPROVAL, approval raised by the system, resident shape hides dues and the code', async () => {
    const r = await raise(o1(), 'NO_DUES', {}, { purposeText: 'Bank loan' });
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    expect(r.body.data).toMatchObject({
      unitId: o1().unitId,
      unitLabel: w.units[0]!.label,
      certificateType: 'NO_DUES',
      typeLabel: 'No Dues Certificate',
      status: 'PENDING_APPROVAL',
      requesterName: 'Owner One',
      requesterRole: 'OWNER',
      raisedBy: 'RESIDENT',
      duesPolicy: 'REQUIRE_CLEAR',
      details: { asOnDate: '2026-12-07' },
      feePaise: 0,
      certificateNo: null,
      pdfStatus: 'NOT_APPLICABLE',
      canCancel: true,
      canDownload: false,
      version: 1,
    });
    for (const k of ['duesBalancePaise', 'verifyCode', 'requesterResidentId'])
      expect(r.body.data).not.toHaveProperty(k);
    expect(r.body.data.approval).toMatchObject({ status: 'PENDING' });
    expect(r.body.data.timeline).toEqual([
      { at: expect.any(String), status: 'PENDING_APPROVAL', note: null },
    ]);
    const req = await requestOf('CERTIFICATE_REQUEST', r.body.data.id);
    // submitted as the requester (module 14 maker-checker keeps them from approving it)
    expect(req).toMatchObject({
      requesterKind: 'RESIDENT',
      requesterUserId: o1().userId,
      categoryKey: 'NO_DUES',
      unitId: o1().unitId,
    });
    expect(req!.title).toBe(`No Dues Certificate · ${w.units[0]!.label}`);
    const admin = await w.c('get', `/certificate-requests/${r.body.data.id}`);
    expect(admin.body.data).toMatchObject({
      duesBalancePaise: 0,
      verifyCode: null,
      requesterResidentId: o1().residentId,
    });
    // 9.3: no details or purpose text in the audit row
    const audit = await AuditLog.findOne({ where: { action: 'documents.certificate_request.created' } });
    expect(JSON.stringify(audit!.after)).not.toContain('Bank loan');
    expect(audit!.after).toMatchObject({ status: 'PENDING_APPROVAL', detailsLength: expect.any(Number) });
  });

  it('T23-15 NOC_SALE as a tenant → 422 CERTIFICATE_NOT_ALLOWED; ADDRESS_PROOF as a tenant works; a family member cannot request (403 matrix) and an admin on their behalf gets 422', async () => {
    const tenant = await tenantOn(w);
    const sale = await raise(tenant, 'NOC_SALE', { buyerName: 'Buyer Person' });
    expect([sale.status, sale.body.code]).toEqual([422, 'CERTIFICATE_NOT_ALLOWED']);
    const addr = await raise(tenant, 'ADDRESS_PROOF', { addressUse: 'Bank KYC' });
    expect(addr.status, JSON.stringify(addr.body)).toBe(201);
    expect(addr.body.data.requesterRole).toBe('TENANT');
    const fam = await familyOn(w);
    const famReq = await raise(fam, 'ADDRESS_PROOF', { addressUse: 'Bank KYC' });
    expect(famReq.status).toBe(403); // ROLES_AND_PERMISSIONS: family_member holds resident.documents view only
    const onBehalf = await w.c(
      'post',
      '/certificate-requests',
      { unitId: fam.unitId, certificateType: 'NO_DUES', requesterResidentId: fam.residentId, details: {} },
      { headers: idem() },
    );
    expect([onBehalf.status, onBehalf.body.code]).toEqual([422, 'CERTIFICATE_NOT_ALLOWED']);
    const other = await w.c(
      'post',
      '/certificate-requests',
      { unitId: o1().unitId, certificateType: 'NO_DUES', requesterResidentId: o2().residentId, details: {} },
      { headers: idem() },
    );
    expect([other.status, other.body.code]).toEqual([422, 'CERTIFICATE_NOT_ALLOWED']);
  });

  it('T23-16 NO_DUES with a balance of 500 → 422 CERTIFICATE_BLOCKED_DUES with balancePaise; MENTION and IGNORE pass; cleared → 201', async () => {
    await addDues(w, o1().unitId, 500);
    const r = await raise(o1(), 'NO_DUES');
    expect([r.status, r.body.code]).toEqual([422, 'CERTIFICATE_BLOCKED_DUES']);
    expect(r.body.errors[0]).toMatchObject({ balancePaise: 500 });
    const rent = await raise(o1(), 'NOC_RENT', {
      tenantName: 'Licensee',
      startDate: '2027-01-01',
      endDate: '2027-12-31',
    });
    expect(rent.status, JSON.stringify(rent.body)).toBe(201);
    expect((await w.c('get', `/certificate-requests/${rent.body.data.id}`)).body.data.duesBalancePaise).toBe(
      500,
    );
    expect((await raise(o1(), 'ADDRESS_PROOF', { addressUse: 'Passport' })).status).toBe(201);
    await addDues(w, o1().unitId, -500);
    expect((await raise(o1(), 'NO_DUES')).status).toBe(201);
  });

  it('disabled type → 422 CERTIFICATE_TYPE_DISABLED; MEMBERSHIP without a register entry → 422 MEMBER_ENTRY_REQUIRED; a unit not mine → 404', async () => {
    await setCertConfig(w.sid, { NOC_LOAN: { enabled: false } });
    const loan = await raise(o1(), 'NOC_LOAN', { lenderName: 'State Bank', loanAmountPaise: 500_000_000 });
    expect([loan.status, loan.body.code]).toEqual([422, 'CERTIFICATE_TYPE_DISABLED']);
    const m = await raise(o1(), 'MEMBERSHIP', {});
    expect([m.status, m.body.code]).toEqual([422, 'MEMBER_ENTRY_REQUIRED']);
    await makeMemberEntry(w.sid, o1().unitId, o1().residentId);
    expect((await raise(o1(), 'MEMBERSHIP', { membershipUse: 'Passport' })).status).toBe(201);
    const foreign = await raise({ c: o1().c, unitId: o2().unitId }, 'NO_DUES');
    expect([foreign.status, foreign.body.code]).toEqual([404, 'NOT_FOUND']);
  });

  it('BR-23-18 details are strict per type: unknown keys, dates, 36 months, lengths → 400 VALIDATION_FAILED', async () => {
    const bad = async (type: any, details: Record<string, unknown>, extra = {}) => {
      const r = await raise(o1(), type, details, extra);
      expect([r.status, r.body.code], JSON.stringify(details)).toEqual([400, 'VALIDATION_FAILED']);
    };
    await bad('NO_DUES', { foo: 1 });
    await bad('NO_DUES', { asOnDate: '2026-12-08' });
    await bad('NO_DUES', { asOnDate: '2026-10-01' });
    await bad('NOC_SALE', { buyerName: 'Buyer', expectedSaleDate: '2026-12-01' });
    await bad('NOC_RENT', { tenantName: 'Licensee', startDate: '2027-01-01', endDate: '2030-01-02' });
    await bad('NOC_RENT', { tenantName: 'Licensee', startDate: '2027-01-01', endDate: '2026-12-31' });
    await bad('NOC_RENT', {
      tenantName: 'Licensee',
      startDate: '2027-01-01',
      endDate: '2027-06-01',
      tenantMobile: '12345',
    });
    await bad('ADDRESS_PROOF', { addressUse: 'x'.repeat(101) });
    await bad('NOC_SALE', { buyerName: 'Buyer' }, { purposeText: 'p'.repeat(301) });
    await bad('SHARE_DUPLICATE', { reason: 'STOLEN' });
    const ok = await raise(o1(), 'NOC_RENT', {
      tenantName: 'Licensee',
      startDate: '2027-01-01',
      endDate: '2030-01-01',
    });
    expect(ok.status, JSON.stringify(ok.body)).toBe(201); // exactly 36 months
  });

  it('T23-21 second open request for the same unit and type → 409 CERTIFICATE_REQUEST_OPEN; the 11th request in a day → 429', async () => {
    expect((await raise(o1(), 'NO_DUES')).status).toBe(201);
    const again = await raise(o1(), 'NO_DUES');
    expect([again.status, again.body.code]).toEqual([409, 'CERTIFICATE_REQUEST_OPEN']);
    expect((await raise(o2(), 'NO_DUES')).status).toBe(201); // another flat
    for (let i = 3; i <= 10; i++) expect((await raise(o1(), 'NO_DUES')).status).toBe(409);
    const eleventh = await raise(o1(), 'ADDRESS_PROOF', { addressUse: 'Bank KYC' });
    expect([eleventh.status, eleventh.body.code]).toEqual([429, 'RATE_LIMITED']);
  });

  it('BR-23-20 fee 200 → AWAITING_FEE with a CERTIFICATE_FEE invoice due in 7 days and the fee_due notice; no approval yet', async () => {
    await setCertConfig(w.sid, { NO_DUES: { feePaise: 20_000 } });
    const r = await raise(o1(), 'NO_DUES');
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    expect(r.body.data).toMatchObject({ status: 'AWAITING_FEE', feePaise: 20_000, approval: null });
    expect(r.body.data.feeInvoiceNo).toMatch(/^INV\//);
    const inv = (await Invoice.findByPk(r.body.data.feeInvoiceId))!;
    expect(inv).toMatchObject({ refType: 'certificate_request', dueDate: '2026-12-14', status: 'ISSUED' });
    expect(Number(inv.refId)).toBe(r.body.data.id);
    expect(Number(inv.totalPaise)).toBe(20_000);
    expect(await requestOf('CERTIFICATE_REQUEST', r.body.data.id)).toBeNull();
    const inbox = await inboxOf(o1().userId, 'certificates.fee_due');
    expect(inbox).toHaveLength(1);
    expect(inbox[0]!.deepLink).toBe(`/me/certificates/${r.body.data.id}`);
  });
});

describe('8.5 cancel and waive (BR-23-21, BR-23-27)', () => {
  it('the requester cancels: CANCELLED, approval cancelled; again → 409; stale version → 409; a co-owner sees it but cannot cancel', async () => {
    const r = await raise(o1(), 'NO_DUES');
    const id = r.body.data.id;
    const stale = await o1().c('post', `/me/certificate-requests/${id}/cancel`, { version: 9 });
    expect([stale.status, stale.body.code]).toEqual([409, 'STALE_VERSION']);
    const c = await o1().c('post', `/me/certificate-requests/${id}/cancel`, {
      version: 1,
      reason: 'Not needed',
    });
    expect(c.status, JSON.stringify(c.body)).toBe(200);
    expect(c.body.data).toMatchObject({ status: 'CANCELLED', canCancel: false, version: 2 });
    expect(c.body.data.cancelledAt).toBeTruthy();
    expect(c.body.data.timeline.map((x: any) => x.status)).toEqual(['PENDING_APPROVAL', 'CANCELLED']);
    expect((await requestOf('CERTIFICATE_REQUEST', id))!.status).toBe('CANCELLED');
    const again = await o1().c('post', `/me/certificate-requests/${id}/cancel`, {});
    expect([again.status, again.body.code]).toEqual([409, 'INVALID_STATE']);
    const co = await residentUser(w.society, o1().unitId, { relation: 'CO_OWNER', name: 'Co Owner' });
    const r2 = await raise(o1(), 'ADDRESS_PROOF', { addressUse: 'Bank KYC' });
    const seen = await co.c('get', `/me/certificate-requests/${r2.body.data.id}`);
    expect(seen.status, JSON.stringify(seen.body)).toBe(200);
    expect(seen.body.data.canCancel).toBe(false);
    expect((await co.c('post', `/me/certificate-requests/${r2.body.data.id}/cancel`, {})).status).toBe(403);
  });

  it('cancel with an unpaid fee cancels the invoice; T23-23 cancel with a paid fee credits it to the advance', async () => {
    await setCertConfig(w.sid, { NO_DUES: { feePaise: 20_000 }, ADDRESS_PROOF: { feePaise: 10_000 } });
    const unpaid = await raise(o1(), 'NO_DUES');
    expect((await o1().c('post', `/me/certificate-requests/${unpaid.body.data.id}/cancel`, {})).status).toBe(
      200,
    );
    expect((await Invoice.findByPk(unpaid.body.data.feeInvoiceId))!.status).toBe('CANCELLED');
    releaseOnCancel(w.sid);
    const paid = await raise(o1(), 'ADDRESS_PROOF', { addressUse: 'Bank KYC' });
    await payInvoice(w.sid, paid.body.data.feeInvoiceId);
    const c = await w.c('post', `/certificate-requests/${paid.body.data.id}/cancel`, {
      reason: 'Raised by mistake',
    });
    expect(c.status, JSON.stringify(c.body)).toBe(200);
    expect(c.body.data.status).toBe('CANCELLED');
    expect(Number((await Invoice.findByPk(paid.body.data.feeInvoiceId))!.creditedPaise)).toBe(10_000);
  });

  it('waive fee (approve holders): invoice cancelled, PENDING_APPROVAL, approval raised; paid invoice → 409; committee member → 403', async () => {
    await setCertConfig(w.sid, { NO_DUES: { feePaise: 20_000 }, ADDRESS_PROOF: { feePaise: 10_000 } });
    const r = await raise(o1(), 'NO_DUES');
    const path = `/certificate-requests/${r.body.data.id}/waive-fee`;
    expect((await w.committee.c('post', path, { reason: 'Senior citizen' })).status).toBe(403);
    expect((await w.treasurer.c('post', path, { reason: 'no' })).status).toBe(400);
    const ok = await w.treasurer.c('post', path, { reason: 'Senior citizen' });
    expect(ok.status, JSON.stringify(ok.body)).toBe(200);
    expect(ok.body.data).toMatchObject({ status: 'PENDING_APPROVAL', feeWaiveReason: 'Senior citizen' });
    expect(ok.body.data.approval).toMatchObject({ status: 'PENDING' });
    expect((await Invoice.findByPk(r.body.data.feeInvoiceId))!.status).toBe('CANCELLED');
    const twice = await w.treasurer.c('post', path, { reason: 'Senior citizen' });
    expect([twice.status, twice.body.code]).toEqual([409, 'INVALID_STATE']);
    const paid = await raise(o1(), 'ADDRESS_PROOF', { addressUse: 'Bank KYC' });
    await payInvoice(w.sid, paid.body.data.feeInvoiceId);
    const late = await w.c('post', `/certificate-requests/${paid.body.data.id}/waive-fee`, {
      reason: 'Senior citizen',
    });
    expect([late.status, late.body.code]).toEqual([409, 'CERTIFICATE_FEE_PAID']);
    // the view carries the live fee invoice status (FE hides "Waive fee" once it is PAID)
    const view = await w.c('get', `/certificate-requests/${paid.body.data.id}`);
    expect(view.body.data).toMatchObject({ status: 'AWAITING_FEE', feeInvoiceStatus: 'PAID' });
    const list = await w.c('get', '/certificate-requests');
    expect(list.body.data.find((x: any) => x.id === paid.body.data.id).feeInvoiceStatus).toBe('PAID');
    expect(ok.body.data.feeInvoiceStatus).toBe('CANCELLED');
  });

  it('waive fee keeps the requester as the approval maker; the requester cannot waive their own fee (409 MAKER_CHECKER_VIOLATION)', async () => {
    await setCertConfig(w.sid, { NO_DUES: { feePaise: 20_000 }, ADDRESS_PROOF: { feePaise: 10_000 } });
    const r = await raise(o1(), 'NO_DUES');
    expect(r.body.data.feeInvoiceStatus).toBe('ISSUED');
    const ok = await w.treasurer.c('post', `/certificate-requests/${r.body.data.id}/waive-fee`, {
      reason: 'Senior citizen',
    });
    expect(ok.status, JSON.stringify(ok.body)).toBe(200);
    const req = await requestOf('CERTIFICATE_REQUEST', r.body.data.id);
    expect(req).toMatchObject({ requesterKind: 'RESIDENT', requesterUserId: o1().userId });
    // the treasurer (the waiver) is not the maker
    expect(req!.requesterUserId).not.toBe(w.treasurer.userId);
    // a request whose requester is the treasurer (a committee member who is also a resident): they cannot waive it
    const own = await raise(o1(), 'ADDRESS_PROOF', { addressUse: 'Bank KYC' });
    await CertificateRequest.update({ requesterUserId: w.treasurer.userId } as never, {
      where: { id: own.body.data.id },
    });
    const self = await w.treasurer.c('post', `/certificate-requests/${own.body.data.id}/waive-fee`, {
      reason: 'Senior citizen',
    });
    expect([self.status, self.body.code, self.body.message]).toEqual([
      409,
      'MAKER_CHECKER_VIOLATION',
      'Someone else has to approve this.',
    ]);
    expect((await CertificateRequest.findByPk(own.body.data.id))!.status).toBe('AWAITING_FEE');
  });
});

describe('8.5 revoke, regenerate, download (BR-23-24, 26, 30)', () => {
  it('T23-22 revoke an ISSUED certificate: REVOKED, requester notified; not issued → 409; short reason → 400; committee → 403', async () => {
    const issued = await makeCertificateRequest(w.sid, o1().unitId, o1().residentId, {
      status: 'ISSUED',
      requesterUserId: o1().userId,
    });
    const pending = await makeCertificateRequest(w.sid, o2().unitId, o2().residentId);
    const reason = { reason: 'Issued in error to the flat' };
    expect((await w.committee.c('post', `/certificate-requests/${issued.id}/revoke`, reason)).status).toBe(
      403,
    );
    expect((await w.c('post', `/certificate-requests/${issued.id}/revoke`, { reason: 'short' })).status).toBe(
      400,
    );
    const no = await w.c('post', `/certificate-requests/${pending.id}/revoke`, reason);
    expect([no.status, no.body.code]).toEqual([409, 'INVALID_STATE']);
    const r = await w.c('post', `/certificate-requests/${issued.id}/revoke`, reason);
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body.data).toMatchObject({ status: 'REVOKED', revokeReason: 'Issued in error to the flat' });
    expect(r.body.data.revokedAt).toBeTruthy();
    expect(await inboxOf(o1().userId, 'certificates.revoked')).toHaveLength(1);
    const again = await w.c('post', `/certificate-requests/${issued.id}/revoke`, reason);
    expect([again.status, again.body.code]).toEqual([409, 'INVALID_STATE']);
  });

  it('regenerate-pdf only when FAILED (202, then READY with the same number); otherwise 409', async () => {
    const row = await makeCertificateRequest(w.sid, o1().unitId, o1().residentId, { status: 'APPROVED' });
    await row.update({ pdfStatus: 'FAILED' } as never);
    const r = await w.c('post', `/certificate-requests/${row.id}/regenerate-pdf`, {});
    expect(r.status, JSON.stringify(r.body)).toBe(202);
    expect(r.body.data).toEqual({ id: row.id, pdfStatus: 'PENDING' });
    await settle();
    const after = (await CertificateRequest.findByPk(row.id))!;
    expect(after).toMatchObject({ status: 'ISSUED', pdfStatus: 'READY', certificateNo: row.certificateNo });
    expect(after.pdfSha256).toMatch(/^[0-9a-f]{64}$/);
    const no = await w.c('post', `/certificate-requests/${row.id}/regenerate-pdf`, {});
    expect([no.status, no.body.code]).toEqual([409, 'INVALID_STATE']);
  });

  it('download: staff and the owners of the flat get a 5-minute link; before issue 409; PDF pending FILE_NOT_READY; others 404', async () => {
    const fileId = makeFile(w.sid, { purpose: 'CERTIFICATE_PDF' });
    const issued = await makeCertificateRequest(w.sid, o1().unitId, o1().residentId, { status: 'ISSUED' });
    await issued.update({ pdfFileId: fileId } as never);
    const r = await w.c('get', `/certificate-requests/${issued.id}/download-url`);
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body.data).toMatchObject({ url: expect.any(String), fileName: expect.stringMatching(/\.pdf$/) });
    expect(Date.parse(r.body.data.expiresAt) - Date.parse('2026-12-07T04:30:00Z')).toBe(5 * 60_000);
    expect(r.headers['cache-control']).toBe('no-store');
    expect((await o1().c('get', `/me/certificate-requests/${issued.id}/download-url`)).status).toBe(200);
    expect(await AuditLog.count({ where: { action: 'documents.certificate_request.downloaded' } })).toBe(2);
    const otherOwner = await o2().c('get', `/me/certificate-requests/${issued.id}/download-url`);
    expect([otherOwner.status, otherOwner.body.code]).toEqual([404, 'NOT_FOUND']);
    const tenant = await tenantOn(w);
    expect((await tenant.c('get', `/me/certificate-requests/${issued.id}/download-url`)).status).toBe(404);
    expect((await tenant.c('get', `/me/certificate-requests/${issued.id}`)).status).toBe(404);
    const pending = await makeCertificateRequest(w.sid, o2().unitId, o2().residentId);
    const early = await w.c('get', `/certificate-requests/${pending.id}/download-url`);
    expect([early.status, early.body.code]).toEqual([409, 'INVALID_STATE']);
    const noPdf = await makeCertificateRequest(w.sid, o2().unitId, o2().residentId, {
      status: 'ISSUED',
      certificateType: 'ADDRESS_PROOF',
    });
    await noPdf.update({ pdfStatus: 'PENDING' } as never);
    const notReady = await w.c('get', `/certificate-requests/${noPdf.id}/download-url`);
    expect([notReady.status, notReady.body.code]).toEqual([409, 'FILE_NOT_READY']);
    // a PDF whose bytes are gone (the dev memory store after a restart): 404 FILE_NOT_FOUND, also on the dev file route
    const gone = await makeCertificateRequest(w.sid, o1().unitId, o1().residentId, {
      status: 'ISSUED',
      certificateType: 'ADDRESS_PROOF',
    });
    await gone.update({ pdfFileId: 987_654_321, pdfStatus: 'READY' } as never);
    const lost = await w.c('get', `/certificate-requests/${gone.id}/download-url`);
    expect([lost.status, lost.body.code, lost.body.message]).toEqual([
      404,
      'FILE_NOT_FOUND',
      'This file was kept in memory and is gone after a restart.',
    ]);
    const dev = await request(app).get('/api/v1/dev/files/987654321');
    expect([dev.status, dev.body.code]).toEqual([404, 'FILE_NOT_FOUND']);
  });
});

describe('8.5 lists, bulk, permissions, isolation', () => {
  it('GET /certificate-requests filters by status, type, unit, flat label and created date; sorts and pages', async () => {
    await raise(o1(), 'NO_DUES');
    await raise(o2(), 'ADDRESS_PROOF', { addressUse: 'Bank KYC' });
    await makeCertificateRequest(w.sid, w.owners[2]!.unitId, w.owners[2]!.residentId, { status: 'ISSUED' });
    const all = await w.c('get', '/certificate-requests');
    expect(all.status, JSON.stringify(all.body)).toBe(200);
    expect(all.body.pagination).toEqual({ page: 1, limit: 20, total: 3, totalPages: 1 });
    expect(all.body.data[0]).toHaveProperty('requesterName');
    const q = (query: Record<string, unknown>) =>
      w.c('get', '/certificate-requests', undefined, {
        query: Object.fromEntries(Object.entries(query).map(([k, v]) => [k, String(v)])),
      });
    expect((await q({ status: 'ISSUED' })).body.data).toHaveLength(1);
    expect((await q({ status: 'ISSUED,PENDING_APPROVAL' })).body.data).toHaveLength(3);
    expect((await q({ certificateType: 'ADDRESS_PROOF' })).body.data).toHaveLength(1);
    expect((await q({ unitId: o1().unitId })).body.data).toHaveLength(1);
    expect((await q({ q: w.units[2]!.label })).body.data).toHaveLength(1);
    expect((await q({ from: '2026-12-07', to: '2026-12-07' })).body.data).toHaveLength(3);
    expect((await q({ from: '2026-12-08' })).body.data).toHaveLength(0);
    const paged = await q({ limit: 2, page: 2, sortBy: 'createdAt', sortOrder: 'asc' });
    expect(paged.body.pagination).toEqual({ page: 2, limit: 2, total: 3, totalPages: 2 });
    expect((await q({ status: 'NOPE' })).status).toBe(400);
    const mine = await o1().c('get', '/me/certificate-requests');
    expect(mine.body.data).toHaveLength(1);
    expect(mine.body.data[0]).not.toHaveProperty('duesBalancePaise');
    expect(mine.body.data[0]).not.toHaveProperty('verifyCode');
  });

  it('bulk (Premium): one transaction per unit; created ids and per-unit failures; Standard → 402', async () => {
    await addDues(w, o2().unitId, 1_000);
    const r = await w.c(
      'post',
      '/certificate-requests/bulk',
      {
        certificateType: 'NO_DUES',
        unitIds: [o1().unitId, o2().unitId, w.owners[2]!.unitId, w.emptyUnitId],
      },
      { headers: idem() },
    );
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body.data.created.map((x: any) => x.unitId)).toEqual([o1().unitId, w.owners[2]!.unitId]);
    expect(r.body.data.failed).toEqual([
      { unitId: o2().unitId, code: 'CERTIFICATE_BLOCKED_DUES', message: expect.any(String) },
      { unitId: w.emptyUnitId, code: 'CERTIFICATE_NOT_ALLOWED', message: expect.any(String) },
    ]);
    const bad = await w.c(
      'post',
      '/certificate-requests/bulk',
      { certificateType: 'NOC_SALE', unitIds: [o1().unitId] },
      { headers: idem() },
    );
    expect(bad.status).toBe(400);
    const rows = await CertificateRequest.findAll({ where: { societyId: w.sid } });
    expect(rows.every(x => x.raisedBy === 'ADMIN')).toBe(true);
    const std = await docWorld('STANDARD');
    const deny = await std.c(
      'post',
      '/certificate-requests/bulk',
      { certificateType: 'NO_DUES', unitIds: [std.owners[0]!.unitId] },
      { headers: idem() },
    );
    expect([deny.status, deny.body.code]).toEqual([402, 'FEATURE_NOT_IN_PLAN']);
  });

  it('permissions (ROLES_AND_PERMISSIONS): committee and auditor view only; residents cannot use admin routes; admin raise needs Idempotency-Key', async () => {
    const body = {
      unitId: o1().unitId,
      certificateType: 'NO_DUES',
      requesterResidentId: o1().residentId,
      details: {},
    };
    expect((await w.committee.c('post', '/certificate-requests', body, { headers: idem() })).status).toBe(
      403,
    );
    expect((await w.auditor.c('get', '/certificate-requests')).status).toBe(200);
    expect((await w.auditor.c('post', '/certificate-requests', body, { headers: idem() })).status).toBe(403);
    expect((await o1().c('get', '/certificate-requests')).status).toBe(403);
    expect((await o1().c('get', '/certificate-types')).status).toBe(403);
    expect((await w.c('post', '/certificate-requests', body)).status).toBe(400);
    const ok = await w.c('post', '/certificate-requests', body, { headers: idem() });
    expect(ok.status, JSON.stringify(ok.body)).toBe(201);
    expect(ok.body.data).toMatchObject({ raisedBy: 'ADMIN', requesterRole: 'OWNER', canCancel: true });
    expect((await requestOf('CERTIFICATE_REQUEST', ok.body.data.id))!.requesterUserId).toBe(w.adminId);
  });

  it("T23-01 tenant isolation: another society's request is 404 on every id route (tenant-isolation.test.ts entries)", async () => {
    const other = await docWorld();
    const foreign = await makeCertificateRequest(
      other.sid,
      other.owners[0]!.unitId,
      other.owners[0]!.residentId,
      { status: 'ISSUED' },
    );
    const nf = async (p: Promise<{ status: number; body: any }>) => {
      const r = await p;
      expect([r.status, r.body.code]).toEqual([404, 'NOT_FOUND']);
    };
    await nf(w.c('get', `/certificate-requests/${foreign.id}`));
    await nf(w.c('post', `/certificate-requests/${foreign.id}/cancel`, {}));
    await nf(w.c('post', `/certificate-requests/${foreign.id}/waive-fee`, { reason: 'Senior citizen' }));
    await nf(
      w.c('post', `/certificate-requests/${foreign.id}/revoke`, { reason: 'Issued in error to the flat' }),
    );
    await nf(w.c('post', `/certificate-requests/${foreign.id}/regenerate-pdf`, {}));
    await nf(w.c('get', `/certificate-requests/${foreign.id}/download-url`));
    await nf(o1().c('get', `/me/certificate-requests/${foreign.id}`));
    await nf(o1().c('post', `/me/certificate-requests/${foreign.id}/cancel`, {}));
    await nf(o1().c('get', `/me/certificate-requests/${foreign.id}/download-url`));
    expect((await CertificateRequest.findByPk(foreign.id))!.status).toBe('ISSUED');
    expect(await ApprovalRequest.count()).toBe(0);
  });
});
