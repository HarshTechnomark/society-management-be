import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { AuditLog, InboxItem, Notification, Vendor, closeDb } from '../../../src/models';
import { advance } from '../../../src/lib/clock';
import { putPlaceholderFile } from '../../../src/modules/society-setup/society-setup.ports';
import { as, idem, login, memberUser } from '../../helpers/access';
import { setupSociety } from '../../helpers/society-setup';
import { activeGrant, enterAsSupport, platformAs } from '../../helpers/societies';
import { makeVendor, resetVendors, vendorsWorld, type VendorsWorld } from '../../helpers/vendors';

afterAll(closeDb);

const notified = async (templateKey: string): Promise<number[]> => {
  const [a, b] = await Promise.all([
    InboxItem.findAll({ where: { templateKey }, attributes: ['userId'] }),
    Notification.findAll({ where: { templateKey }, attributes: ['userId'] }),
  ]);
  return [...new Set([...a, ...b].map(x => x.userId).filter((x): x is number => !!x))].sort((x, y) => x - y);
};
const bank = (o: Record<string, unknown> = {}) => ({
  accountHolder: 'Shree Ganesh Lift Services Pvt Ltd',
  ifsc: 'hdfc0001234',
  accountNumber: '50100234564821',
  confirmAccountNumber: '50100234564821',
  version: 1,
  ...o,
});

describe('21.1 vendor bank details (8.1.6 – 8.1.8, BR-21-6 … 9)', () => {
  let w: VendorsWorld;
  beforeEach(async () => {
    await resetVendors();
    w = await vendorsWorld('PREMIUM');
  }, 180_000);

  it('PUT proposes (pending, masked, encrypted, audit masked, security notice); T21-11 maker cannot verify; checker approves; reveal', async () => {
    const v = await makeVendor(w.sid);
    const cheque = putPlaceholderFile({
      societyId: w.sid,
      ownerUserId: w.facilityManager.userId,
      name: 'cheque.jpg',
      purpose: 'VENDOR_DOCUMENT',
      contentType: 'image/jpeg',
      content: Buffer.from('jpeg'),
    });
    const r = await w.c('put', `/vendors/${v.id}/bank-details`, bank({ cancelledChequeFileId: cheque }));
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body.data).toEqual({
      id: v.id,
      bankStatus: 'PENDING_VERIFICATION',
      bankMasked: null,
      pendingBank: {
        holder: 'Shree Ganesh Lift Services Pvt Ltd',
        ifsc: 'HDFC0001234',
        masked: 'XXXXXX4821',
      },
      warnings: [],
      version: 2,
    });
    const raw = (await Vendor.scope('withBankSecret').findByPk(v.id))!;
    expect(raw.pendingBankAccountNumberEnc).toBeTruthy();
    expect(raw.pendingBankAccountNumberEnc!.toString('utf8')).not.toContain('50100234564821');
    expect(raw.pendingBankAccountHash).toMatch(/^[0-9a-f]{64}$/);
    expect(raw.kycDocuments).toEqual([{ docType: 'CANCELLED_CHEQUE', fileId: cheque, validUntil: null }]);
    const a = await AuditLog.findOne({ where: { action: 'vendors.vendor.bank_details_changed' } });
    expect(JSON.stringify([a!.before, a!.after])).not.toMatch(/50100234564821|Enc|Hash/);
    expect(JSON.stringify(a!.after)).toContain('XXXXXX4821');
    // Chairman + Treasurer + holders of finance.bank.view (accountant)
    const to = await notified('vendors.bank_details_changed');
    expect(to).toEqual(expect.arrayContaining([w.adminId, w.treasurer.userId, w.accountant.userId]));
    expect(to).not.toContain(w.facilityManager.userId);
    const detail = await w.c('get', `/vendors/${v.id}`);
    expect(detail.body.data.pendingBank).toMatchObject({
      masked: 'XXXXXX4821',
      ifsc: 'HDFC0001234',
      requestedBy: { id: w.adminId },
      sharedWithVendorCode: null,
    });
    expect(JSON.stringify(detail.body.data)).not.toMatch(/50100234564821|Hash|Enc"/);
    // T21-11
    const own = await w.c(
      'post',
      `/vendors/${v.id}/bank-details/verify`,
      { decision: 'APPROVE', version: 2 },
      { headers: idem() },
    );
    expect([own.status, own.body.code]).toEqual([409, 'MAKER_CHECKER_VIOLATION']);
    // FM edits vendors but lacks finance.bank.view
    const fm = await w.facilityManager.c(
      'post',
      `/vendors/${v.id}/bank-details/verify`,
      { decision: 'APPROVE', version: 2 },
      { headers: idem() },
    );
    expect([fm.status, fm.body.code]).toEqual([403, 'PERMISSION_DENIED']);
    const ok = await w.treasurer.c(
      'post',
      `/vendors/${v.id}/bank-details/verify`,
      { decision: 'APPROVE', version: 2 },
      { headers: idem() },
    );
    expect(ok.status, JSON.stringify(ok.body)).toBe(200);
    expect(ok.body.data).toEqual({
      id: v.id,
      bankStatus: 'VERIFIED',
      bankMasked: 'XXXXXX4821',
      bankIfsc: 'HDFC0001234',
      bankAccountHolder: 'Shree Ganesh Lift Services Pvt Ltd',
      pendingBank: null,
      version: 3,
    });
    expect(await notified('vendors.bank_details_decided')).toEqual([w.adminId]);
    const decided = await InboxItem.findOne({ where: { templateKey: 'vendors.bank_details_decided' } });
    expect(decided?.title).toBe('Bank details verified');
    const d2 = await w.c('get', `/vendors/${v.id}`);
    expect(d2.body.data).toMatchObject({
      bankVerifiedBy: { id: w.treasurer.userId },
      pendingBank: null,
      bankStatus: 'VERIFIED',
    });
    const nothing = await w.treasurer.c(
      'post',
      `/vendors/${v.id}/bank-details/verify`,
      { decision: 'APPROVE', version: 3 },
      { headers: idem() },
    );
    expect([nothing.status, nothing.body.code]).toEqual([409, 'INVALID_STATE']);
    // reveal
    const rv = await w.c('post', `/vendors/${v.id}/bank-details/reveal`, {});
    expect(rv.status, JSON.stringify(rv.body)).toBe(200);
    expect(rv.headers['cache-control']).toContain('no-store');
    expect(rv.body.data).toEqual({
      accountNumber: '50100234564821',
      ifsc: 'HDFC0001234',
      accountHolder: 'Shree Ganesh Lift Services Pvt Ltd',
    });
    const ra = await AuditLog.findOne({ where: { action: 'vendors.vendor.bank_details_revealed' } });
    expect(JSON.stringify(ra!.after)).not.toContain('50100234564821');
    // BANK_DETAILS_UNCHANGED
    const same = await w.c('put', `/vendors/${v.id}/bank-details`, bank({ version: 3 }));
    expect([same.status, same.body.code]).toEqual([409, 'BANK_DETAILS_UNCHANGED']);
  });

  it('T21-12 reveal: 401 without step-up, 403 without finance.bank.view, 409 without verified details', async () => {
    const v = await makeVendor(w.sid);
    const none = await w.c('post', `/vendors/${v.id}/bank-details/reveal`, {});
    expect([none.status, none.body.code]).toEqual([409, 'INVALID_STATE']);
    const fm = await w.facilityManager.c('post', `/vendors/${v.id}/bank-details/reveal`, {});
    expect([fm.status, fm.body.code]).toEqual([403, 'PERMISSION_DENIED']);
    advance(10 * 60_000);
    const late = await w.c('post', `/vendors/${v.id}/bank-details/reveal`, {});
    expect([late.status, late.body.code]).toEqual([401, 'REAUTH_REQUIRED']);
    const put = await w.c('put', `/vendors/${v.id}/bank-details`, bank());
    expect([put.status, put.body.code]).toEqual([401, 'REAUTH_REQUIRED']);
  });

  it('T21-12 reveal under support access: 403 SUPPORT_ROUTE_FORBIDDEN (module 05 rule for noSupportAccess routes; README 6 deviation from the 404 in spec 21)', async () => {
    const v = await makeVendor(w.sid, { bankVerified: true });
    const agent = await platformAs('platform_support');
    const rw = await enterAsSupport(
      agent.cookies,
      (await activeGrant(w.sid, agent.user.id, 'READ_WRITE')).id!,
    );
    const r = await rw.c('post', `/vendors/${v.id}/bank-details/reveal`, {});
    expect([r.status, r.body.code]).toEqual([403, 'SUPPORT_ROUTE_FORBIDDEN']);
    expect(await AuditLog.count({ where: { action: 'vendors.vendor.bank_details_revealed' } })).toBe(0);
  });

  it('reject keeps the verified details (or goes to NONE); a second change replaces the first and the latest maker is the one blocked', async () => {
    const v = await makeVendor(w.sid);
    expect((await w.facilityManager.c('put', `/vendors/${v.id}/bank-details`, bank())).status).toBe(200);
    // second change by the chairman replaces the first; FM may now verify? FM lacks finance.bank.view, so the treasurer decides
    const second = await w.c(
      'put',
      `/vendors/${v.id}/bank-details`,
      bank({ accountNumber: '123456789012', confirmAccountNumber: '123456789012', version: 2 }),
    );
    expect(second.body.data.pendingBank.masked).toBe('XXXXXX9012');
    expect(await AuditLog.count({ where: { action: 'vendors.vendor.bank_details_changed' } })).toBe(2);
    const short = await w.treasurer.c(
      'post',
      `/vendors/${v.id}/bank-details/verify`,
      { decision: 'REJECT', reason: 'no', version: 3 },
      { headers: idem() },
    );
    expect([short.status, short.body.code]).toEqual([400, 'VALIDATION_FAILED']);
    const rej = await w.treasurer.c(
      'post',
      `/vendors/${v.id}/bank-details/verify`,
      { decision: 'REJECT', reason: 'Cheque does not match the account', version: 3 },
      { headers: idem() },
    );
    expect(rej.status, JSON.stringify(rej.body)).toBe(200);
    expect(rej.body.data).toMatchObject({ bankStatus: 'NONE', bankMasked: null, pendingBank: null });
    expect(await AuditLog.count({ where: { action: 'vendors.vendor.bank_details_rejected' } })).toBe(1);
    // with verified details a reject goes back to VERIFIED
    expect((await w.c('put', `/vendors/${v.id}/bank-details`, bank({ version: 4 }))).status).toBe(200);
    expect(
      (
        await w.treasurer.c(
          'post',
          `/vendors/${v.id}/bank-details/verify`,
          { decision: 'APPROVE', version: 5 },
          { headers: idem() },
        )
      ).status,
    ).toBe(200);
    expect(
      (
        await w.c(
          'put',
          `/vendors/${v.id}/bank-details`,
          bank({ accountNumber: '999988887777', confirmAccountNumber: '999988887777', version: 6 }),
        )
      ).status,
    ).toBe(200);
    const rej2 = await w.treasurer.c(
      'post',
      `/vendors/${v.id}/bank-details/verify`,
      { decision: 'REJECT', reason: 'Vendor did not ask for this', version: 7 },
      { headers: idem() },
    );
    expect(rej2.body.data).toMatchObject({ bankStatus: 'VERIFIED', bankMasked: 'XXXXXX4821' });
  });

  it('BR-21-8 shared account warning; 400 INVALID_IFSC; mismatched confirmation 400; plan and role gates', async () => {
    const a = await makeVendor(w.sid);
    const b = await makeVendor(w.sid);
    expect((await w.c('put', `/vendors/${a.id}/bank-details`, bank())).status).toBe(200);
    const r = await w.c('put', `/vendors/${b.id}/bank-details`, bank());
    expect(r.body.data.warnings).toEqual([
      { code: 'BANK_ACCOUNT_SHARED', message: expect.any(String), vendorCode: a.vendorCode },
    ]);
    expect((await w.c('get', `/vendors/${b.id}`)).body.data.pendingBank.sharedWithVendorCode).toBe(
      a.vendorCode,
    );
    const ifsc = await w.c('put', `/vendors/${b.id}/bank-details`, bank({ ifsc: 'HDFC1001234', version: 2 }));
    expect([ifsc.status, ifsc.body.code]).toEqual([400, 'INVALID_IFSC']);
    const conf = await w.c(
      'put',
      `/vendors/${b.id}/bank-details`,
      bank({ confirmAccountNumber: '50100234564822', version: 2 }),
    );
    expect([conf.status, conf.body.code]).toEqual([400, 'VALIDATION_FAILED']);
    // STANDARD plan: 402 on the bank routes
    const std = await setupSociety({ plan: 'STANDARD', name: 'Std CHS' });
    const sv = await makeVendor(std.society.id!);
    expect((await std.c('put', `/vendors/${sv.id}/bank-details`, bank())).body.code).toBe(
      'FEATURE_NOT_IN_PLAN',
    );
    // the auditor holds vendors view and finance.bank.view but not edit
    const aud = await memberUser(w.society, 'auditor', { name: 'Auditor' });
    const ac = as(await login(aud));
    expect((await ac('put', `/vendors/${a.id}/bank-details`, bank({ version: 2 }))).status).toBe(403);
  });
});
