import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import {
  Asset,
  AuditLog,
  InboxItem,
  Notification,
  Vendor,
  VendorContract,
  closeDb,
} from '../../../src/models';
import { setNow } from '../../../src/lib/clock';
import { putPlaceholderFile } from '../../../src/modules/society-setup/society-setup.ports';
import {
  contractRemindersForSociety,
  reminderDue,
} from '../../../src/modules/vendors/vendors.contracts.jobs';
import { renewalTitle } from '../../../src/modules/vendors/vendors.contracts.service';
import { idem } from '../../helpers/access';
import { setSetting } from '../../helpers/committee';
import { setupSociety } from '../../helpers/society-setup';
import {
  makeAsset,
  makeContract,
  makeVendor,
  resetVendors,
  vendorsWorld,
  type VendorsWorld,
} from '../../helpers/vendors';

afterAll(closeDb);

const sent = async (templateKey: string): Promise<number> =>
  (await InboxItem.count({ where: { templateKey } })) +
  (await Notification.count({ where: { templateKey, channel: 'EMAIL' } as never }));
const inbox = (templateKey: string, userId: number) => InboxItem.count({ where: { templateKey, userId } });
const body = (vendorId: number, o: Record<string, unknown> = {}) => ({
  vendorId,
  title: 'Lift AMC 2026-27',
  contractType: 'AMC',
  startDate: '2026-04-01',
  endDate: '2027-03-31',
  valuePaise: 6_400_000,
  billingCycle: 'QUARTERLY',
  ...o,
});

describe('21.1 vendor contracts (8.2, BR-21-15 … 20)', () => {
  let w: VendorsWorld;
  beforeEach(async () => {
    await resetVendors();
    w = await vendorsWorld('PREMIUM');
  }, 180_000);

  it('create DRAFT with assets and documents; list and detail shapes; BR-21-15 dates; asset checks', async () => {
    const v = await makeVendor(w.sid, { legalName: 'Shree Ganesh Lift Services Pvt Ltd' });
    const [l1, l2] = [
      await makeAsset(w.sid, { category: 'LIFT' }),
      await makeAsset(w.sid, { category: 'LIFT' }),
    ];
    const f = putPlaceholderFile({
      societyId: w.sid,
      ownerUserId: w.adminId,
      name: 'amc.pdf',
      purpose: 'VENDOR_DOCUMENT',
      contentType: 'application/pdf',
      content: Buffer.from('%PDF amc'),
    });
    const r = await w.c(
      'post',
      '/vendor-contracts',
      body(v.id, {
        assetIds: [l1.id, l2.id],
        fileIds: [f],
        slaResponseHours: 4,
        reminderDays: [7, 60, 30],
        installmentPaise: 1_600_000,
      }),
      { headers: idem() },
    );
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    expect(r.body.message).toBe('Contract saved as draft');
    expect(r.body.data).toMatchObject({
      vendor: {
        id: v.id,
        vendorCode: v.vendorCode,
        legalName: 'Shree Ganesh Lift Services Pvt Ltd',
        tradeName: null,
      },
      status: 'DRAFT',
      valuePaise: 6_400_000,
      installmentPaise: 1_600_000,
      reminderDays: [60, 30, 7],
      daysToExpiry: 135,
      coveredAssetCount: 2,
      coveredAssets: [
        { id: l1.id, assetCode: l1.assetCode, name: l1.name },
        { id: l2.id, assetCode: l2.assetCode, name: l2.name },
      ],
      documents: [{ id: f, name: 'amc.pdf', contentType: 'application/pdf' }],
      previous: null,
      renewal: null,
      version: 1,
      warnings: [],
    });
    expect((await Asset.findByPk(l1.id))!.amcContractId).toBe(r.body.data.id);
    expect(await AuditLog.count({ where: { action: 'vendors.contract.created' } })).toBe(1);
    const list = await w.c('get', '/vendor-contracts', undefined, { query: { vendorId: String(v.id) } });
    expect(list.body.data).toEqual([
      expect.objectContaining({
        id: r.body.data.id,
        contractRef: null,
        coveredAssetCount: 2,
        billingCycle: 'QUARTERLY',
      }),
    ]);
    expect(list.body.pagination.total).toBe(1);
    // default reminder days from the setting
    const d = await w.c('post', '/vendor-contracts', body(v.id, { title: 'Second' }), { headers: idem() });
    expect(d.body.data.reminderDays).toEqual([60, 30, 7]);
    const cases: [Record<string, unknown>, number, string][] = [
      [{ endDate: '2026-03-31' }, 422, 'INVALID_CONTRACT_DATES'],
      [{ endDate: '2036-04-01' }, 422, 'INVALID_CONTRACT_DATES'],
      [{ installmentPaise: 7_000_000 }, 400, 'VALIDATION_FAILED'],
      [{ slaResponseHours: 10, slaResolutionHours: 5 }, 400, 'VALIDATION_FAILED'],
      [{ vendorId: 999_999 }, 404, 'VENDOR_NOT_FOUND'],
      [{ assetIds: [999_999] }, 404, 'ASSET_NOT_FOUND'],
      [{ assetIds: [(await makeAsset(w.sid, { status: 'RETIRED' })).id] }, 422, 'ASSET_NOT_ACTIVE'],
    ];
    for (const [o, status, code] of cases) {
      const x = await w.c('post', '/vendor-contracts', { ...body(v.id), ...o }, { headers: idem() });
      expect([x.status, x.body.code], JSON.stringify(o)).toEqual([status, code]);
    }
    const ok10 = await w.c('post', '/vendor-contracts', body(v.id, { endDate: '2036-03-31' }), {
      headers: idem(),
    });
    expect(ok10.status).toBe(201);
  });

  it('PATCH: DRAFT edits anything; ACTIVE only the listed fields (409 INVALID_STATE); assets replaced; stale version', async () => {
    const v = await makeVendor(w.sid);
    const a1 = await makeAsset(w.sid);
    const a2 = await makeAsset(w.sid);
    const r = await w.c('post', '/vendor-contracts', body(v.id, { assetIds: [a1.id] }), { headers: idem() });
    const id = r.body.data.id;
    const p = await w.c('patch', `/vendor-contracts/${id}`, {
      version: 1,
      valuePaise: 7_000_000,
      assetIds: [a2.id],
    });
    expect(p.status, JSON.stringify(p.body)).toBe(200);
    expect(p.body.data).toMatchObject({ valuePaise: 7_000_000, coveredAssets: [{ id: a2.id }], version: 2 });
    expect((await Asset.findByPk(a1.id))!.amcContractId).toBeNull();
    const bad = await w.c('patch', `/vendor-contracts/${id}`, { version: 2, endDate: '2026-01-01' });
    expect([bad.status, bad.body.code]).toEqual([422, 'INVALID_CONTRACT_DATES']);
    expect((await w.c('patch', `/vendor-contracts/${id}`, { version: 1, scope: 'x' })).body.code).toBe(
      'STALE_VERSION',
    );
    expect((await w.c('post', `/vendor-contracts/${id}/activate`, { version: 2 })).status).toBe(200);
    const locked = await w.c('patch', `/vendor-contracts/${id}`, { version: 3, valuePaise: 1 });
    expect([locked.status, locked.body.code]).toEqual([409, 'INVALID_STATE']);
    const fine = await w.c('patch', `/vendor-contracts/${id}`, {
      version: 3,
      scope: 'Monthly visits',
      reminderDays: [15],
      slaResponseHours: 6,
    });
    expect(fine.status, JSON.stringify(fine.body)).toBe(200);
    expect(fine.body.data).toMatchObject({
      scope: 'Monthly visits',
      reminderDays: [15],
      slaResponseHours: 6,
      version: 4,
    });
    const a = await AuditLog.findOne({
      where: { action: 'vendors.contract.updated' },
      order: [['id', 'DESC']],
    });
    expect(Object.keys(a!.after as object).sort()).toEqual(['reminderDays', 'scope', 'slaResponseHours']);
  });

  it('BR-21-16 activate: vendor must be ACTIVE (422 codes), end date not passed, KYC expired blocks or warns', async () => {
    const v = await makeVendor(w.sid);
    const c = await makeContract(w.sid, v.id, { status: 'DRAFT' });
    await Vendor.update({ status: 'SUSPENDED' }, { where: { id: v.id } });
    expect((await w.c('post', `/vendor-contracts/${c.id}/activate`, { version: 1 })).body.code).toBe(
      'VENDOR_NOT_ACTIVE',
    );
    await Vendor.update({ status: 'BLACKLISTED' }, { where: { id: v.id } });
    expect((await w.c('post', `/vendor-contracts/${c.id}/activate`, { version: 1 })).body.code).toBe(
      'VENDOR_BLACKLISTED',
    );
    await Vendor.update(
      { status: 'ACTIVE', kycDocuments: [{ docType: 'INSURANCE', fileId: 1, validUntil: '2026-10-01' }] },
      { where: { id: v.id } },
    );
    await setSetting(w.sid, 'vendors.kycBlockOnExpiry', true);
    const blocked = await w.c('post', `/vendor-contracts/${c.id}/activate`, { version: 1 });
    expect([blocked.status, blocked.body.code]).toEqual([422, 'VENDOR_KYC_EXPIRED']);
    await setSetting(w.sid, 'vendors.kycBlockOnExpiry', false);
    const ok = await w.c('post', `/vendor-contracts/${c.id}/activate`, { version: 1 });
    expect(ok.status, JSON.stringify(ok.body)).toBe(200);
    expect(ok.body.data).toMatchObject({ status: 'ACTIVE', activatedBy: { id: w.adminId }, version: 2 });
    expect(ok.body.data.warnings).toEqual([{ code: 'VENDOR_KYC_EXPIRED', message: expect.any(String) }]);
    const twice = await w.c('post', `/vendor-contracts/${c.id}/activate`, { version: 2 });
    expect([twice.status, twice.body.code]).toEqual([409, 'INVALID_STATE']);
    const old = await makeContract(w.sid, v.id, {
      status: 'DRAFT',
      startDate: '2025-04-01',
      endDate: '2026-03-31',
    });
    expect((await w.c('post', `/vendor-contracts/${old.id}/activate`, { version: 1 })).body.code).toBe(
      'INVALID_CONTRACT_DATES',
    );
  });

  it('8.2.3: a renewal without a title gets the next period title', async () => {
    expect(renewalTitle('Lift AMC 2026-27', '2026-04-01', '2027-04-01')).toBe('Lift AMC 2027-28');
    expect(renewalTitle('AMC 2026-2027', '2026-04-01', '2028-04-01')).toBe('AMC 2028-2029');
    expect(renewalTitle('Pest control 2026', '2026-01-01', '2027-01-01')).toBe('Pest control 2027');
    expect(renewalTitle('Annual maintenance', '2026-04-01', '2027-02-01')).toBe('Annual maintenance 2026-27');
    expect(renewalTitle('Lift AMC 2026-27', '2026-04-01', '2026-10-01')).toBe('Lift AMC 2026-27');
    const v = await makeVendor(w.sid);
    const c = await makeContract(w.sid, v.id, { status: 'ACTIVE', title: 'Lift AMC 2026-27' });
    const rn = await w.c(
      'post',
      `/vendor-contracts/${c.id}/renew`,
      { version: 1, startDate: '2027-04-01', endDate: '2028-03-31', valuePaise: 7_000_000 },
      { headers: idem() },
    );
    expect(rn.status, JSON.stringify(rn.body)).toBe(201);
    expect(rn.body.data).toMatchObject({
      status: 'DRAFT',
      title: 'Lift AMC 2027-28',
      previousContractId: c.id,
    });
  });

  it('BR-21-19 / 20: terminate, renew (ALREADY_RENEWED), activating the renewal moves the assets and marks the old RENEWED; delete DRAFT only', async () => {
    const v = await makeVendor(w.sid);
    const c = await makeContract(w.sid, v.id, { status: 'ACTIVE' });
    const lift = await makeAsset(w.sid, { category: 'LIFT' });
    await Asset.update({ amcContractId: c.id }, { where: { id: lift.id } });
    const early = await w.c(
      'post',
      `/vendor-contracts/${c.id}/renew`,
      { version: 1, startDate: '2026-04-01', endDate: '2027-03-31', valuePaise: 1 },
      { headers: idem() },
    );
    expect([early.status, early.body.code]).toEqual([422, 'INVALID_CONTRACT_DATES']);
    const rn = await w.c(
      'post',
      `/vendor-contracts/${c.id}/renew`,
      {
        version: 1,
        startDate: '2027-04-01',
        endDate: '2028-03-31',
        valuePaise: 7_000_000,
        title: 'Lift AMC 2027-28',
      },
      { headers: idem() },
    );
    expect(rn.status, JSON.stringify(rn.body)).toBe(201);
    expect(rn.body.data).toMatchObject({
      status: 'DRAFT',
      title: 'Lift AMC 2027-28',
      previousContractId: c.id,
      previous: { id: c.id, status: 'ACTIVE' },
      coveredAssetCount: 0,
      reminderDays: [60, 30, 7],
    });
    const again = await w.c(
      'post',
      `/vendor-contracts/${c.id}/renew`,
      { version: 1, startDate: '2027-04-01', endDate: '2028-03-31', valuePaise: 1 },
      { headers: idem() },
    );
    expect([again.status, again.body.code]).toEqual([409, 'ALREADY_RENEWED']);
    expect((await w.c('get', `/vendor-contracts/${c.id}`)).body.data.renewal).toMatchObject({
      id: rn.body.data.id,
      status: 'DRAFT',
    });
    const act = await w.c('post', `/vendor-contracts/${rn.body.data.id}/activate`, { version: 1 });
    expect(act.status, JSON.stringify(act.body)).toBe(200);
    expect(act.body.data.coveredAssets).toEqual([
      { id: lift.id, assetCode: lift.assetCode, name: lift.name },
    ]);
    expect((await VendorContract.findByPk(c.id))!.status).toBe('RENEWED');
    // terminate
    const t = await makeContract(w.sid, v.id, { status: 'ACTIVE', title: 'Pest control' });
    const future = await w.c('post', `/vendor-contracts/${t.id}/terminate`, {
      terminatedOn: '2026-12-01',
      reason: 'Poor service quality',
      version: 1,
    });
    expect([future.status, future.body.code]).toEqual([422, 'INVALID_CONTRACT_DATES']);
    const tm = await w.c('post', `/vendor-contracts/${t.id}/terminate`, {
      terminatedOn: '2026-11-15',
      reason: 'Poor service quality',
      version: 1,
    });
    expect(tm.status, JSON.stringify(tm.body)).toBe(200);
    expect(tm.body.data).toMatchObject({
      status: 'TERMINATED',
      terminatedOn: '2026-11-15',
      terminationReason: 'Poor service quality',
    });
    expect(
      (
        await w.c(
          'post',
          `/vendor-contracts/${t.id}/renew`,
          { version: 2, startDate: '2027-04-01', endDate: '2028-03-31', valuePaise: 1 },
          { headers: idem() },
        )
      ).body.code,
    ).toBe('INVALID_STATE');
    // delete: DRAFT only, frees the assets
    expect((await w.c('delete', `/vendor-contracts/${t.id}`, { version: 2 })).body.code).toBe(
      'INVALID_STATE',
    );
    const pump = await makeAsset(w.sid);
    const dr = await w.c('post', '/vendor-contracts', body(v.id, { assetIds: [pump.id] }), {
      headers: idem(),
    });
    expect((await w.c('delete', `/vendor-contracts/${dr.body.data.id}`, { version: 1 })).status).toBe(204);
    expect((await Asset.findByPk(pump.id))!.amcContractId).toBeNull();
    expect(await VendorContract.count({ where: { id: dr.body.data.id } })).toBe(0);
    expect(await AuditLog.count({ where: { action: 'vendors.contract.deleted' } })).toBe(1);
  });

  it('T21-41 reminders on 30 Jan, 1 Mar, 24 Mar 2027 (one per day, no burst); BR-21-18 expiry; late activation gets only the nearest', async () => {
    expect(reminderDue([60, 30, 7], 25, null)).toBe(30);
    expect(reminderDue([60, 30, 7], 25, 30)).toBeNull();
    expect(reminderDue([60, 30, 7], 61, null)).toBeNull();
    const v = await makeVendor(w.sid);
    const c = await makeContract(w.sid, v.id, { status: 'ACTIVE' }); // ends 2027-03-31
    const late = await makeContract(w.sid, v.id, {
      status: 'ACTIVE',
      startDate: '2026-04-01',
      endDate: '2027-02-05',
      title: 'Late one',
    });
    const days: [string, number][] = [
      ['2027-01-29T03:30:00Z', 1], // 61 days: nothing for c; late (7 days) → its 7-day reminder only
      ['2027-01-30T03:30:00Z', 1], // 60 days → 60
      ['2027-01-31T03:30:00Z', 0],
      ['2027-03-01T03:30:00Z', 1], // 30 → 30
      ['2027-03-24T03:30:00Z', 1], // 7 → 7
      ['2027-03-25T03:30:00Z', 0],
    ];
    const before = await sent('vendors.contract_expiring');
    let total = 0;
    for (const [at, n] of days) {
      setNow(at);
      const r = await contractRemindersForSociety(w.sid);
      expect(r.reminders, at).toBe(n);
      total += n;
    }
    expect(total).toBe(4);
    expect((await VendorContract.findByPk(c.id))!.lastReminderDays).toBe(7);
    expect((await VendorContract.findByPk(late.id))!.status).toBe('EXPIRED');
    expect(await inbox('vendors.contract_expiring', w.treasurer.userId)).toBe(4);
    expect(await inbox('vendors.contract_expiring', w.secretary.userId)).toBe(4);
    expect(await sent('vendors.contract_expiring')).toBeGreaterThan(before);
    setNow('2027-04-01T03:30:00Z');
    expect(await contractRemindersForSociety(w.sid)).toEqual({ expired: 1, reminders: 0 });
    expect((await VendorContract.findByPk(c.id))!.status).toBe('EXPIRED');
    expect(await AuditLog.count({ where: { action: 'vendors.contract.expired' } })).toBe(2);
    expect(await inbox('vendors.contract_expired', w.treasurer.userId)).toBe(2);
    expect(await contractRemindersForSociety(w.sid)).toEqual({ expired: 0, reminders: 0 });
  });

  it('T21-31 another society’s contract is 404 CONTRACT_NOT_FOUND on every id route; STANDARD is 402', async () => {
    const other = await setupSociety({ plan: 'PREMIUM', name: 'Other CHS' });
    const ov = await makeVendor(other.society.id!);
    const oc = await makeContract(other.society.id!, ov.id, { status: 'ACTIVE' });
    const cases: [string, string, unknown][] = [
      ['get', `/vendor-contracts/${oc.id}`, undefined],
      ['patch', `/vendor-contracts/${oc.id}`, { version: 1, scope: 'x' }],
      ['post', `/vendor-contracts/${oc.id}/activate`, { version: 1 }],
      [
        'post',
        `/vendor-contracts/${oc.id}/terminate`,
        { terminatedOn: '2026-11-15', reason: 'Testing isolation', version: 1 },
      ],
      [
        'post',
        `/vendor-contracts/${oc.id}/renew`,
        { version: 1, startDate: '2027-04-01', endDate: '2028-03-31', valuePaise: 1 },
      ],
      ['delete', `/vendor-contracts/${oc.id}`, { version: 1 }],
    ];
    for (const [m, path, b] of cases) {
      const x = await w.c(m as 'get', path, b, { headers: idem() });
      expect([x.status, x.body.code], `${m} ${path}`).toEqual([404, 'CONTRACT_NOT_FOUND']);
    }
    expect((await w.c('post', '/vendor-contracts', body(ov.id), { headers: idem() })).body.code).toBe(
      'VENDOR_NOT_FOUND',
    );
    expect((await w.c('get', '/vendor-contracts')).body.data).toEqual([]);
    const std = await setupSociety({ plan: 'STANDARD', name: 'Std CHS' });
    expect((await std.c('get', '/vendor-contracts')).body.code).toBe('FEATURE_NOT_IN_PLAN');
  });
});
