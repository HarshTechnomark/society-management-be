import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import {
  AuditLog,
  InboxItem,
  Invitation,
  Notification,
  SocietyStaff,
  Vendor,
  closeDb,
} from '../../../src/models';
import { advance, setNow } from '../../../src/lib/clock';
import { putPlaceholderFile } from '../../../src/modules/society-setup/society-setup.ports';
import { kycExpiryVendorsForSociety } from '../../../src/modules/vendors/vendors.vendors.jobs';
import { idem, memberUser, as, login } from '../../helpers/access';
import { setSetting } from '../../helpers/committee';
import { gstinFor, setupSociety } from '../../helpers/society-setup';
import { makeStaff } from '../../helpers/staff';
import {
  VALID_GSTIN,
  makeContract,
  makePurchaseOrder,
  makeVendor,
  makeWorkOrder,
  resetVendors,
  vendorMobile,
  vendorsWorld,
  type VendorsWorld,
} from '../../helpers/vendors';

afterAll(closeDb);

const notified = async (templateKey: string): Promise<number[]> => {
  const [a, b] = await Promise.all([
    InboxItem.findAll({ where: { templateKey }, attributes: ['userId'] }),
    Notification.findAll({ where: { templateKey }, attributes: ['userId'] }),
  ]);
  return [...new Set([...a, ...b].map(x => x.userId).filter((x): x is number => !!x))];
};
const body = (o: Record<string, unknown> = {}) => ({
  legalName: 'Shree Ganesh Lift Services Pvt Ltd',
  tradeName: 'SG Lifts',
  entityType: 'PRIVATE_LIMITED',
  primaryCategory: 'LIFT',
  gstRegistrationType: 'REGULAR',
  gstin: '27AABCS1234F1ZR',
  contactName: 'Ganesh Kulkarni',
  mobile: vendorMobile(),
  defaultTdsSection: '194C',
  ...o,
});
const doc = (sid: number, userId: number, name = 'gst.pdf') =>
  putPlaceholderFile({
    societyId: sid,
    ownerUserId: userId,
    name,
    purpose: 'VENDOR_DOCUMENT',
    contentType: 'application/pdf',
    content: Buffer.from('%PDF-1.4 kyc'),
  });

describe('21.1 vendors (8.1.1 – 8.1.5)', () => {
  let w: VendorsWorld;
  beforeEach(async () => {
    await resetVendors();
    w = await vendorsWorld('PREMIUM');
  }, 180_000);

  it('POST /vendors: VEN-0001, PAN and state from the GSTIN, audit; T21-10 duplicate GSTIN; BR-21-2 … 4 errors', async () => {
    const r = await w.c('post', '/vendors', body({ msmeUdyamNo: 'udyam-mh-26-0012345' }), {
      headers: idem(),
    });
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    expect(r.body.message).toBe('Vendor added');
    expect(r.body.data).toMatchObject({
      vendorCode: 'VEN-0001',
      gstin: '27AABCS1234F1ZR',
      pan: 'AABCS1234F',
      stateCode: '27',
      status: 'ACTIVE',
      bankStatus: 'NONE',
      bankMasked: null,
      msmeUdyamNo: 'UDYAM-MH-26-0012345',
      defaultTdsRatePct: null,
      pendingBank: null,
      kycDocuments: [],
      portalMembership: null,
      counts: {
        openPurchaseOrders: 0,
        unpaidBills: 0,
        outstandingPaise: 0,
        activeContracts: 0,
        openWorkOrders: 0,
        assetsSupplied: 0,
      },
      createdBy: { id: w.adminId },
      version: 1,
      warnings: [],
    });
    expect(
      await AuditLog.count({ where: { action: 'vendors.vendor.created', entityId: String(r.body.data.id) } }),
    ).toBe(1);
    const dup = await w.c('post', '/vendors', body({ legalName: 'Other' }), { headers: idem() });
    expect([dup.status, dup.body.code, dup.body.errors?.[0]?.vendorId]).toEqual([
      409,
      'VENDOR_GSTIN_EXISTS',
      r.body.data.id,
    ]);
    const cases: [Record<string, unknown>, number, string][] = [
      [{ gstin: '27AABCS1234F1ZX' }, 400, 'INVALID_GSTIN'],
      [{ gstin: gstinFor('39', 'AABCS1234F') }, 400, 'INVALID_GSTIN'],
      [{ gstin: VALID_GSTIN, pan: 'AABCS1234F' }, 400, 'GSTIN_PAN_MISMATCH'],
      [{ gstin: null, gstRegistrationType: 'UNREGISTERED', pan: 'ABC12' }, 400, 'INVALID_PAN'],
      [{ gstin: VALID_GSTIN, gstRegistrationType: 'UNREGISTERED' }, 400, 'VALIDATION_FAILED'],
      [{ gstin: null }, 400, 'VALIDATION_FAILED'],
      [{ gstin: VALID_GSTIN, stateCode: '29' }, 400, 'VALIDATION_FAILED'],
      [{ gstin: null, gstRegistrationType: 'UNREGISTERED' }, 400, 'VALIDATION_FAILED'], // no state code
    ];
    for (const [o, status, code] of cases) {
      const x = await w.c('post', '/vendors', body(o), { headers: idem() });
      expect([x.status, x.body.code], JSON.stringify(o)).toEqual([status, code]);
    }
    const ind = await w.c(
      'post',
      '/vendors',
      body({
        legalName: 'Ramesh Yadav',
        entityType: 'INDIVIDUAL',
        gstRegistrationType: 'UNREGISTERED',
        gstin: null,
        pan: 'bqrpk7788d',
        stateCode: '27',
      }),
      { headers: idem() },
    );
    expect(ind.status, JSON.stringify(ind.body)).toBe(201);
    expect(ind.body.data).toMatchObject({
      vendorCode: 'VEN-0002',
      gstin: null,
      pan: 'BQRPK7788D',
      stateCode: '27',
    });
  });

  it('BR-21-1 / edge case: concurrent creates get distinct codes; a deleted code is never reused and its GSTIN may be added again', async () => {
    const rs = await Promise.all(
      [0, 1, 2].map(i =>
        w.c(
          'post',
          '/vendors',
          body({ gstin: null, gstRegistrationType: 'UNREGISTERED', stateCode: '27', legalName: `Par ${i}` }),
          {
            headers: idem(),
          },
        ),
      ),
    );
    expect(rs.map(r => r.status)).toEqual([201, 201, 201]);
    expect(rs.map(r => r.body.data.vendorCode).sort()).toEqual(['VEN-0001', 'VEN-0002', 'VEN-0003']);
    const g = await w.c('post', '/vendors', body(), { headers: idem() });
    expect(g.body.data.vendorCode).toBe('VEN-0004');
    const del = await w.c('delete', `/vendors/${g.body.data.id}`, { version: 1 });
    expect(del.status, JSON.stringify(del.body)).toBe(204);
    expect(await AuditLog.count({ where: { action: 'vendors.vendor.deleted' } })).toBe(1);
    expect((await w.c('get', `/vendors/${g.body.data.id}`)).body.code).toBe('VENDOR_NOT_FOUND');
    const again = await w.c('post', '/vendors', body(), { headers: idem() });
    expect([again.status, again.body.data?.vendorCode]).toEqual([201, 'VEN-0005']);
  });

  it('KYC documents (BR-21-11): files linked, flags computed, expired → kycHasExpired; unlinkable file 422; PATCH replaces the list', async () => {
    const f1 = doc(w.sid, w.adminId);
    const f2 = doc(w.sid, w.adminId, 'ins.pdf');
    const r = await w.c(
      'post',
      '/vendors',
      body({
        kycDocuments: [
          { docType: 'GST_CERTIFICATE', fileId: f1, validUntil: null },
          { docType: 'INSURANCE', fileId: f2, validUntil: '2026-12-01' },
        ],
      }),
      { headers: idem() },
    );
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    expect(r.body.data.kycNextExpiryOn).toBe('2026-12-01');
    expect(r.body.data.kycHasExpired).toBe(false);
    expect(r.body.data.kycDocuments[1]).toMatchObject({
      docType: 'INSURANCE',
      validUntil: '2026-12-01',
      file: { id: f2, name: 'ins.pdf', contentType: 'application/pdf' },
    });
    expect(r.body.data.kycDocuments[1].file.url).toBeTruthy();
    // another society's file, or a file of the wrong purpose
    const other = await setupSociety({ plan: 'PREMIUM', name: 'Other CHS' });
    const foreign = doc(other.society.id!, other.user.id);
    const bad = await w.c(
      'post',
      '/vendors',
      body({
        gstin: VALID_GSTIN,
        kycDocuments: [{ docType: 'PAN_COPY', fileId: foreign, validUntil: null }],
      }),
      { headers: idem() },
    );
    expect([bad.status, bad.body.code]).toEqual([422, 'FILE_NOT_LINKABLE']);
    const f3 = doc(w.sid, w.adminId, 'lic.pdf');
    const p = await w.c('patch', `/vendors/${r.body.data.id}`, {
      version: 1,
      kycDocuments: [{ docType: 'TRADE_LICENCE', fileId: f3, validUntil: '2026-11-10' }],
    });
    expect(p.status, JSON.stringify(p.body)).toBe(200);
    expect(p.body.data).toMatchObject({
      kycHasExpired: true,
      kycNextExpiryOn: null,
      version: 2,
      warnings: [],
    });
    expect(p.body.data.kycDocuments.map((d: any) => d.file.id)).toEqual([f3]);
    const list = await w.c('get', '/vendors', undefined, { query: { kycExpiring: 'true' } });
    expect(list.body.data.map((v: any) => v.id)).toEqual([r.body.data.id]);
    // STANDARD lacks procurement.* altogether
  });

  it('PATCH: version check, GSTIN change re-derives PAN, audit has only the changed fields; GET list filters and detail counts', async () => {
    const v = await makeVendor(w.sid, { gstin: VALID_GSTIN, legalName: 'Universal Pumps' });
    const stale = await w.c('patch', `/vendors/${v.id}`, { version: 9, city: 'Pune' });
    expect([stale.status, stale.body.code]).toEqual([409, 'STALE_VERSION']);
    const g2 = gstinFor('27', 'AABCS1234F');
    const p = await w.c('patch', `/vendors/${v.id}`, {
      version: 1,
      gstin: g2,
      city: 'Pune',
      defaultTdsRatePct: '1.0000',
    });
    expect(p.status, JSON.stringify(p.body)).toBe(200);
    expect(p.body.data).toMatchObject({
      gstin: g2,
      pan: 'AABCS1234F',
      city: 'Pune',
      defaultTdsRatePct: '1.0000',
      version: 2,
    });
    const a = await AuditLog.findOne({ where: { action: 'vendors.vendor.updated' } });
    expect(Object.keys(a!.after as object).sort()).toEqual(['city', 'defaultTdsRatePct', 'gstin', 'pan']);
    const back = await w.c('patch', `/vendors/${v.id}`, { version: 2, defaultTdsRatePct: null });
    expect(back.body.data.defaultTdsRatePct).toBeNull();
    const alt = await w.c('patch', `/vendors/${v.id}`, { version: 3, altMobile: v.mobile });
    expect([alt.status, alt.body.code]).toEqual([400, 'VALIDATION_FAILED']);
    // list: INACTIVE hidden by default, q matches code / gstin
    const inactive = await makeVendor(w.sid, { status: 'INACTIVE', legalName: 'Old Painter' });
    await makeContract(w.sid, v.id, { status: 'ACTIVE' });
    await makePurchaseOrder(w.sid, v.id, { status: 'ISSUED' });
    await makeWorkOrder(w.sid, { assigneeVendorId: v.id, status: 'ASSIGNED' });
    const l = await w.c('get', '/vendors');
    expect(l.body.data.map((x: any) => x.id)).toEqual([v.id]);
    expect(l.body.data[0]).toMatchObject({
      vendorCode: v.vendorCode,
      stateCode: '27',
      gstRegistrationType: 'REGULAR',
      ratingAvg: null,
    });
    expect(
      (await w.c('get', '/vendors', undefined, { query: { status: 'INACTIVE' } })).body.data.map(
        (x: any) => x.id,
      ),
    ).toEqual([inactive.id]);
    expect((await w.c('get', '/vendors', undefined, { query: { q: g2.slice(0, 8) } })).body.data.length).toBe(
      1,
    );
    expect(
      (await w.c('get', '/vendors', undefined, { query: { q: 'nothing-like-it' } })).body.data.length,
    ).toBe(0);
    const d = await w.c('get', `/vendors/${v.id}`);
    expect(d.body.data.counts).toMatchObject({
      openPurchaseOrders: 1,
      activeContracts: 1,
      openWorkOrders: 1,
    });
  });

  it('BR-21-12 DELETE: VENDOR_IN_USE with blocking counts; PORTAL_ACCESS_ACTIVE; stale version', async () => {
    const v = await makeVendor(w.sid);
    await makePurchaseOrder(w.sid, v.id, { status: 'ISSUED' });
    await makeContract(w.sid, v.id, { status: 'DRAFT' });
    const r = await w.c('delete', `/vendors/${v.id}`, { version: 1 });
    expect([r.status, r.body.code]).toEqual([409, 'VENDOR_IN_USE']);
    expect(r.body.errors.map((e: any) => [e.field, e.count])).toEqual([
      ['purchaseOrders', 1],
      ['contracts', 1],
    ]);
    const p = await makeVendor(w.sid, { portalStatus: 'ENABLED' });
    expect((await w.c('delete', `/vendors/${p.id}`, { version: 1 })).body.code).toBe('PORTAL_ACCESS_ACTIVE');
    const s = await makeVendor(w.sid);
    expect((await w.c('delete', `/vendors/${s.id}`, { version: 2 })).body.code).toBe('STALE_VERSION');
  });

  it('8.1.5 status: suspend suspends agency staff (BR-21-10); blacklist needs step-up and a future date; openItems; 6.1 guards', async () => {
    const v = await makeVendor(w.sid);
    const { staff } = await makeStaff(w.sid, { category: 'SECURITY_GUARD' });
    await SocietyStaff.update({ employerType: 'AGENCY', vendorId: v.id } as never, {
      where: { id: staff.id },
    });
    const po = await makePurchaseOrder(w.sid, v.id, { status: 'ISSUED' });
    const c = await makeContract(w.sid, v.id, { status: 'ACTIVE' });
    const s = await w.c('post', `/vendors/${v.id}/status`, {
      status: 'SUSPENDED',
      reason: 'Late on three calls',
      version: 1,
    });
    expect(s.status, JSON.stringify(s.body)).toBe(200);
    expect(s.body.data).toMatchObject({
      status: 'SUSPENDED',
      statusReason: 'Late on three calls',
      version: 2,
      warnings: [],
      openItems: {
        purchaseOrders: [{ id: po.po.id, poNumber: po.po.poNumber, status: 'ISSUED' }],
        workOrders: [],
        contracts: [{ id: c.id, title: c.title, status: 'ACTIVE' }],
      },
    });
    expect((await SocietyStaff.findByPk(staff.id))!.status).toBe('SUSPENDED');
    expect(await AuditLog.count({ where: { action: 'vendors.vendor.status_changed' } })).toBe(1);
    const same = await w.c('post', `/vendors/${v.id}/status`, {
      status: 'SUSPENDED',
      reason: 'Late on three calls',
      version: 2,
    });
    expect([same.status, same.body.code]).toEqual([409, 'INVALID_STATE']);
    const past = await w.c('post', `/vendors/${v.id}/status`, {
      status: 'BLACKLISTED',
      reason: 'Fraudulent invoices found',
      blacklistedUntil: '2026-11-16',
      version: 2,
    });
    expect([past.status, past.body.code]).toEqual([400, 'VALIDATION_FAILED']);
    advance(10 * 60_000);
    const noStep = await w.c('post', `/vendors/${v.id}/status`, {
      status: 'BLACKLISTED',
      reason: 'Fraudulent invoices found',
      version: 2,
    });
    expect([noStep.status, noStep.body.code]).toEqual([401, 'REAUTH_REQUIRED']);
    // a status that is not BLACKLISTED needs no step-up
    const inact = await w.c('post', `/vendors/${v.id}/status`, {
      status: 'INACTIVE',
      reason: 'No longer engaged',
      version: 2,
    });
    expect(inact.status, JSON.stringify(inact.body)).toBe(200);
    const bad = await w.c('post', `/vendors/${v.id}/status`, {
      status: 'SUSPENDED',
      reason: 'Try a wrong move',
      version: 3,
    });
    expect([bad.status, bad.body.code]).toEqual([409, 'INVALID_STATE']);
  });

  it('T21-45 blacklist: step-up done, portal revoked, agency staff suspended, blacklistedUntil kept; kyc-expiry job reinstates after the date', async () => {
    const chair = await memberUser(w.society, 'chairman', { name: 'Chair Two' });
    const c2 = as(await login(chair));
    const v = await makeVendor(w.sid);
    const inv = await w.c('post', `/vendors/${v.id}/portal-invite`, { version: 1 }, { headers: idem() });
    expect(inv.status, JSON.stringify(inv.body)).toBe(201);
    const guards = [
      await makeStaff(w.sid, { category: 'SECURITY_GUARD' }),
      await makeStaff(w.sid, { category: 'SECURITY_GUARD' }),
    ];
    for (const g of guards)
      await SocietyStaff.update({ employerType: 'AGENCY', vendorId: v.id } as never, {
        where: { id: g.staff.id },
      });
    const r = await c2('post', `/vendors/${v.id}/status`, {
      status: 'BLACKLISTED',
      reason: 'Fraudulent invoices found',
      blacklistedUntil: '2026-11-20',
      version: 2,
    });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body.data).toMatchObject({
      status: 'BLACKLISTED',
      blacklistedUntil: '2026-11-20',
      portalStatus: 'REVOKED',
    });
    expect((await Invitation.findByPk(inv.body.data.invitationId))!.status).toBe('REVOKED');
    for (const g of guards) expect((await SocietyStaff.findByPk(g.staff.id))!.status).toBe('SUSPENDED');
    setNow('2026-11-20T03:00:00Z');
    expect((await kycExpiryVendorsForSociety(w.sid)).reinstated).toBe(0);
    setNow('2026-11-21T03:00:00Z');
    expect((await kycExpiryVendorsForSociety(w.sid)).reinstated).toBe(1);
    const row = (await Vendor.findByPk(v.id))!;
    expect([row.status, row.blacklistedUntil, row.version]).toEqual(['ACTIVE', null, 4]);
    expect((await kycExpiryVendorsForSociety(w.sid)).reinstated).toBe(0);
  });

  it('BR-21-13 portal: invite (INVITED membership), already enabled, user in use, not active; revoke ends access', async () => {
    const v = await makeVendor(w.sid);
    const r = await w.c('post', `/vendors/${v.id}/portal-invite`, { version: 1 }, { headers: idem() });
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    expect(r.body.data).toMatchObject({ vendorId: v.id, portalStatus: 'ENABLED', version: 2 });
    const inv = (await Invitation.findByPk(r.body.data.invitationId))!;
    expect([inv.status, inv.mobile, inv.locationLabel]).toEqual([
      'PENDING',
      v.mobile,
      `Vendor · ${v.vendorCode}`,
    ]);
    const d = await w.c('get', `/vendors/${v.id}`);
    expect(d.body.data).toMatchObject({ portalStatus: 'ENABLED', portalMembership: 'INVITED' });
    const again = await w.c('post', `/vendors/${v.id}/portal-invite`, { version: 2 }, { headers: idem() });
    expect([again.status, again.body.code]).toEqual([409, 'PORTAL_ALREADY_ENABLED']);
    const twin = await makeVendor(w.sid);
    await Vendor.update({ mobile: v.mobile }, { where: { id: twin.id } });
    const inUse = await w.c('post', `/vendors/${twin.id}/portal-invite`, { version: 1 }, { headers: idem() });
    expect([inUse.status, inUse.body.code]).toEqual([409, 'PORTAL_USER_IN_USE']);
    const susp = await makeVendor(w.sid, { status: 'SUSPENDED' });
    expect(
      (await w.c('post', `/vendors/${susp.id}/portal-invite`, { version: 1 }, { headers: idem() })).body.code,
    ).toBe('VENDOR_NOT_ACTIVE');
    const rv = await w.c('post', `/vendors/${v.id}/portal-revoke`, { reason: 'Contract over', version: 2 });
    expect(rv.status, JSON.stringify(rv.body)).toBe(200);
    expect(rv.body.data).toEqual({ vendorId: v.id, portalStatus: 'REVOKED', version: 3 });
    expect((await Invitation.findByPk(inv.id))!.status).toBe('REVOKED');
    expect(
      await AuditLog.count({
        where: { action: ['vendors.vendor.portal_invited', 'vendors.vendor.portal_revoked'] },
      }),
    ).toBe(2);
    const twice = await w.c('post', `/vendors/${v.id}/portal-revoke`, {
      reason: 'Contract over',
      version: 3,
    });
    expect([twice.status, twice.body.code]).toEqual([409, 'INVALID_STATE']);
    // re-invite after revoke works (same person)
    const re = await w.c('post', `/vendors/${v.id}/portal-invite`, { version: 3 }, { headers: idem() });
    expect(re.status, JSON.stringify(re.body)).toBe(201);
  });

  it('D1 /vendors/options and D2 /vendors/meta: no bank / PAN / mobile; settings; reachable with PO view only', async () => {
    await w.society.update({ gstin: null, state: 'Maharashtra' } as never);
    await makeVendor(w.sid, { gstin: VALID_GSTIN, legalName: 'Bee Pumps', bankVerified: true });
    await makeVendor(w.sid, { status: 'SUSPENDED', legalName: 'Aye Lifts' });
    const o = await w.accountant.c('get', '/vendors/options');
    expect(o.status, JSON.stringify(o.body)).toBe(200);
    expect(o.body.data.map((x: any) => x.legalName)).toEqual(['Bee Pumps']);
    expect(Object.keys(o.body.data[0]).sort()).toEqual(
      [
        'bankStatus',
        'defaultTdsRatePct',
        'defaultTdsSection',
        'gstRegistrationType',
        'id',
        'legalName',
        'paymentTermsDays',
        'stateCode',
        'status',
        'tradeName',
        'vendorCode',
      ].sort(),
    );
    const all = await w.c('get', '/vendors/options', undefined, { query: { includeInactive: 'true' } });
    expect(all.body.data.map((x: any) => x.legalName)).toEqual(['Aye Lifts', 'Bee Pumps']);
    await setSetting(w.sid, 'vendors.kycBlockOnExpiry', true);
    const m = await w.accountant.c('get', '/vendors/meta');
    expect(m.status, JSON.stringify(m.body)).toBe(200);
    expect(m.body.data).toMatchObject({
      societyStateCode: '27',
      societyGstin: null,
      settings: {
        minQuotations: 3,
        quotationsRequiredAbovePaise: 2_500_000,
        kycBlockOnExpiry: true,
        readingPhotoRequired: true,
      },
    });
  });

  it('T21-34 / T21-35 / T21-31: auditor cannot create, STANDARD is 402, another society’s vendor is 404 on every id route', async () => {
    const aud = await memberUser(w.society, 'auditor', { name: 'Auditor' });
    const a = as(await login(aud));
    const r = await a('post', '/vendors', body(), { headers: idem() });
    expect([r.status, r.body.code]).toEqual([403, 'PERMISSION_DENIED']);
    expect((await a('get', '/vendors')).status).toBe(200);
    const std = await setupSociety({ plan: 'STANDARD', name: 'Std CHS' });
    const g = await std.c('get', '/vendors');
    expect([g.status, g.body.code]).toEqual([402, 'FEATURE_NOT_IN_PLAN']);
    // isolation
    const other = await setupSociety({ plan: 'PREMIUM', name: 'Other CHS' });
    const theirs = await makeVendor(other.society.id!, { bankVerified: true });
    const cases: [string, string, unknown][] = [
      ['get', `/vendors/${theirs.id}`, undefined],
      ['patch', `/vendors/${theirs.id}`, { version: 1, city: 'Pune' }],
      ['delete', `/vendors/${theirs.id}`, { version: 1 }],
      [
        'post',
        `/vendors/${theirs.id}/status`,
        { status: 'SUSPENDED', reason: 'Testing isolation', version: 1 },
      ],
      ['post', `/vendors/${theirs.id}/portal-invite`, { version: 1 }],
      ['post', `/vendors/${theirs.id}/portal-revoke`, { reason: 'Testing', version: 1 }],
      [
        'put',
        `/vendors/${theirs.id}/bank-details`,
        {
          accountHolder: 'X Y',
          ifsc: 'HDFC0001234',
          accountNumber: '123456789',
          confirmAccountNumber: '123456789',
          version: 1,
        },
      ],
      ['post', `/vendors/${theirs.id}/bank-details/verify`, { decision: 'APPROVE', version: 1 }],
      ['post', `/vendors/${theirs.id}/bank-details/reveal`, {}],
    ];
    for (const [m, path, b] of cases) {
      const x = await w.c(m as 'get', path, b, { headers: idem() });
      expect([x.status, x.body.code], `${m} ${path}`).toEqual([404, 'VENDOR_NOT_FOUND']);
    }
  });

  it('kyc-expiry job (vendor part): flags recomputed, 30 / 7-day and lapse reminders once per day to editors and the portal user', async () => {
    const f = doc(w.sid, w.adminId);
    const r = await w.c(
      'post',
      '/vendors',
      body({ kycDocuments: [{ docType: 'INSURANCE', fileId: f, validUntil: '2026-12-16' }] }),
      { headers: idem() },
    );
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    const id = r.body.data.id;
    expect((await kycExpiryVendorsForSociety(w.sid)).reminders).toBe(1); // 30 days left today
    expect((await notified('vendors.kyc_expiring')).sort()).toContain(w.facilityManager.userId);
    expect((await kycExpiryVendorsForSociety(w.sid)).reminders).toBe(1); // same day: deduped by key
    expect(
      await InboxItem.count({
        where: { templateKey: 'vendors.kyc_expiring', userId: w.facilityManager.userId },
      }),
    ).toBe(1);
    setNow('2026-12-17T03:00:00Z');
    const out = await kycExpiryVendorsForSociety(w.sid);
    expect(out).toMatchObject({ recomputed: 1, reminders: 1 });
    const row = (await Vendor.findByPk(id))!;
    expect([row.kycHasExpired, row.kycNextExpiryOn, row.version]).toEqual([true, null, 1]);
  });
});
