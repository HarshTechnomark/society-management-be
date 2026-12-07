import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { Asset, AuditLog, InboxItem, MaintenanceSchedule, Notification, closeDb } from '../../../src/models';
import { drainQueues, queueInspector } from '../../../src/lib/queue';
import { VENDORS_QUEUE } from '../../../src/modules/vendors/vendors.constants';
import { setVendorsPorts, vendorsPortCalls, vendorsPorts } from '../../../src/modules/vendors/vendors.ports';
import { wireDocumentsPorts } from '../../../src/modules/documents/documents.wire';
import { assets } from '../../../src/modules/vendors/vendors.public';
import { warrantyReminders } from '../../../src/modules/vendors/vendors.assets.service';
import { idem } from '../../helpers/access';
import {
  makeAsset,
  makeContract,
  makeMeter,
  makeSchedule,
  makeVendor,
  makeWorkOrder,
  resetVendors,
  vendorFile,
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
const audits = (action: string) => AuditLog.count({ where: { action } });

describe('module 21 assets (part 21.4, 8.5)', () => {
  let w: VendorsWorld;
  beforeEach(async () => {
    await resetVendors();
    w = await vendorsWorld();
    // module 23 is built: statutory items are real compliance items (FK fk_assets_compliance_item); calls are still recorded
    wireDocumentsPorts();
    const real = vendorsPorts().compliance;
    setVendorsPorts({
      compliance: {
        upsertForAsset: async (ctx, input, t) => {
          vendorsPortCalls.push({ fn: 'compliance.upsertForAsset', input, t });
          return real.upsertForAsset(ctx, input, t);
        },
        closeForAsset: async (ctx, input, t) => {
          vendorsPortCalls.push({ fn: 'compliance.closeForAsset', input, t });
          return real.closeForAsset(ctx, input, t);
        },
      },
    });
  });
  const fm = () => w.facilityManager.c;
  const create = (body: Record<string, unknown>) =>
    fm()(
      'post',
      '/assets',
      { category: 'LIFT', name: 'Lift 1, Tower A', locationText: 'Tower A lobby', ...body },
      { headers: idem() },
    );

  it('BR-21-45 / 50 / 51 create: codes per category, critical default, QR url, statutory item through the port', async () => {
    const r1 = await create({
      statutoryType: 'LIFT_LICENCE',
      statutoryValidUntil: '2026-12-31',
      statutoryCertificateNo: 'LL-77',
    });
    expect(r1.status, JSON.stringify(r1.body)).toBe(201);
    expect(r1.body.data).toMatchObject({
      assetCode: 'LIFT-001',
      category: 'LIFT',
      status: 'ACTIVE',
      isCritical: true,
      locationLabel: 'Tower A lobby',
      statutory: { type: 'LIFT_LICENCE', validUntil: '2026-12-31' },
      version: 1,
    });
    expect(r1.body.data.qrUrl).toMatch(/^https:\/\/work\.societyapp\.in\/a\/[A-Za-z0-9]{16}$/);
    expect(r1.body.data.statutory.complianceItemId).toEqual(expect.any(Number));
    const call = vendorsPortCalls.find(c => c.fn === 'compliance.upsertForAsset');
    expect(call?.input).toMatchObject({
      assetCode: 'LIFT-001',
      type: 'LIFT_LICENCE',
      title: 'Lift 1, Tower A · Lift licence',
    });
    expect(call?.t).toBeTruthy();
    const r2 = await create({ name: 'Lift 2' });
    expect(r2.body.data.assetCode).toBe('LIFT-002');
    const pump = await create({ category: 'GYM_EQUIPMENT', name: 'Treadmill' });
    expect(pump.body.data).toMatchObject({ assetCode: 'GYM-001', isCritical: false, statutory: null });
    expect(await audits('vendors.asset.created')).toBe(3);
  });

  it('BR-21-46 location and parent rules', async () => {
    const noLoc = await fm()('post', '/assets', { category: 'PUMP', name: 'Pump' }, { headers: idem() });
    expect(noLoc.status).toBe(400);
    const missingParent = await create({ parentAssetId: 999999 });
    expect(missingParent.status).toBe(404);
    expect(missingParent.body.code).toBe('ASSET_NOT_FOUND');
    const a = await makeAsset(w.sid);
    const b = await makeAsset(w.sid);
    const c = await makeAsset(w.sid);
    await b.update({ parentAssetId: a.id });
    await c.update({ parentAssetId: b.id });
    const tooDeep = await create({ parentAssetId: c.id });
    expect(tooDeep.status).toBe(422);
    expect(tooDeep.body.code).toBe('INVALID_PARENT_ASSET');
    // cycle: a under c
    const cyc = await fm()('patch', `/assets/${a.id}`, { parentAssetId: c.id, version: a.version });
    expect(cyc.status).toBe(422);
    expect(cyc.body.code).toBe('INVALID_PARENT_ASSET');
    const ok = await create({ parentAssetId: b.id });
    expect(ok.status).toBe(201);
  });

  it('8.5.1 list filters and items; detail with book value (T21-09), components, schedules, meters and media', async () => {
    const vendor = await makeVendor(w.sid, { legalName: 'Shree Lifts' });
    const amc = await makeContract(w.sid, vendor.id, { title: 'Lift AMC', endDate: '2027-03-31' });
    const media = vendorFile(w.sid, w.facilityManager.userId, 'ASSET_MEDIA', { contentType: 'image/png' });
    const r = await create({
      amcContractId: amc.id,
      purchaseCostPaise: 1_000_000,
      salvageValuePaise: 100_000,
      depreciationMethod: 'SLM',
      usefulLifeYears: 10,
      purchaseDate: '2024-11-16',
      warrantyUntil: '2026-12-01',
      supplierVendorId: vendor.id,
      fileIds: [media],
    });
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    const id = r.body.data.id;
    const child = await makeAsset(w.sid, { category: 'OTHER', name: 'Lift 1 motor' });
    await child.update({ parentAssetId: id });
    await makeSchedule(w.sid, { assetId: id, title: 'Monthly lift service' });
    await makeMeter(w.sid, { meterType: 'OTHER', assetId: id, meterCode: 'LIFT-HRS' });
    await makeWorkOrder(w.sid, { assetId: id });
    await makeAsset(w.sid, { category: 'PUMP', name: 'Pump', status: 'BREAKDOWN' });

    const list = await fm()('get', '/assets', undefined, { query: { category: 'LIFT' } });
    expect(list.status).toBe(200);
    expect(list.body.data).toHaveLength(1);
    expect(list.body.data[0]).toEqual({
      id,
      assetCode: 'LIFT-001',
      name: 'Lift 1, Tower A',
      category: 'LIFT',
      status: 'ACTIVE',
      locationLabel: 'Tower A lobby',
      isCritical: true,
      amc: { contractId: amc.id, vendorName: 'Shree Lifts', endDate: '2027-03-31', status: 'ACTIVE' },
      warrantyUntil: '2026-12-01',
      statutory: null,
      openWorkOrders: 1,
    });
    const q = (query: Record<string, string>) =>
      fm()('get', '/assets', undefined, { query }).then(x => x.body.data.length);
    expect(await q({ status: 'BREAKDOWN' })).toBe(1);
    expect(await q({ amcStatus: 'ACTIVE' })).toBe(1);
    expect(await q({ amcStatus: 'NONE' })).toBe(2);
    expect(await q({ warrantyExpiringWithinDays: '30' })).toBe(1);
    expect(await q({ q: 'motor' })).toBe(1);
    expect(await q({ isCritical: 'true' })).toBe(1);

    const d = await w.committee.c('get', `/assets/${id}`);
    expect(d.status, JSON.stringify(d.body)).toBe(200);
    expect(d.body.data).toMatchObject({
      id,
      bookValuePaise: 820_000,
      purchaseCostPaise: 1_000_000,
      supplier: { id: vendor.id, vendorCode: vendor.vendorCode, legalName: 'Shree Lifts', tradeName: null },
      components: [{ id: child.id, assetCode: child.assetCode, name: 'Lift 1 motor' }],
      schedules: [{ title: 'Monthly lift service', nextDueDate: '2026-12-05', status: 'ACTIVE' }],
      meters: [{ meterCode: 'LIFT-HRS', meterType: 'OTHER' }],
      media: [{ id: media, contentType: 'image/png' }],
      parent: null,
      location: null,
      locationLabel: 'Tower A lobby',
      version: 1,
    });
    expect(d.body.data.recentWorkOrders).toHaveLength(1);
    expect(d.body.data.media[0].url).toBeTruthy();
    expect(d.body.data.qrUrl).toContain(d.body.data.qrToken);
  });

  it('8.5.2 patch: version, statutory change and close, disposed assets are frozen', async () => {
    const r = await create({ statutoryType: 'LIFT_LICENCE', statutoryValidUntil: '2026-12-31' });
    const id = r.body.data.id;
    const stale = await fm()('patch', `/assets/${id}`, { name: 'Lift A', version: 9 });
    expect(stale.status).toBe(409);
    expect(stale.body.code).toBe('STALE_VERSION');
    const p = await fm()('patch', `/assets/${id}`, { statutoryValidUntil: '2027-12-31', version: 1 });
    expect(p.status, JSON.stringify(p.body)).toBe(200);
    expect(p.body.data).toMatchObject({ version: 2, statutory: { validUntil: '2027-12-31' } });
    const none = await fm()('patch', `/assets/${id}`, {
      statutoryType: 'NONE',
      statutoryValidUntil: null,
      version: 2,
    });
    expect(none.status, JSON.stringify(none.body)).toBe(200);
    expect(none.body.data).toMatchObject({ statutory: null, complianceItemId: null });
    expect(vendorsPortCalls.filter(c => c.fn === 'compliance.closeForAsset')).toHaveLength(1);
    const half = await fm()('patch', `/assets/${id}`, { depreciationMethod: 'WDV', version: 3 });
    expect(half.status).toBe(400);
    const a = await makeAsset(w.sid, { status: 'RETIRED' });
    await a.update({ status: 'DISPOSED' });
    const frozen = await fm()('patch', `/assets/${a.id}`, { name: 'New name', version: a.version });
    expect(frozen.status).toBe(409);
    expect(frozen.body.code).toBe('INVALID_STATE');
  });

  it('BR-21-47 / 48 status: breakdown clock, retire archives schedules and closes the statutory item, dispose', async () => {
    const r = await create({ statutoryType: 'FIRE_NOC', statutoryValidUntil: '2026-12-31' });
    const id = r.body.data.id;
    const s = await makeSchedule(w.sid, { assetId: id });
    const st = (body: Record<string, unknown>) => fm()('post', `/assets/${id}/status`, body);
    const b = await st({ status: 'BREAKDOWN', version: 1 });
    expect(b.status, JSON.stringify(b.body)).toBe(200);
    const since = (await Asset.findByPk(id))!.breakdownSince!;
    // 90 min 1 s of downtime (moving the clock would expire the session)
    await Asset.update(
      { breakdownSince: new Date(since.getTime() - (90 * 60_000 + 1000)) },
      { where: { id } },
    );
    const back = await st({ status: 'ACTIVE', version: 2 });
    expect(back.body.data).toEqual({ id, status: 'ACTIVE', totalDowntimeMinutes: 91, version: 3 });
    expect(
      (await st({ status: 'DISPOSED', reason: 'Sold as scrap metal', disposalValuePaise: 0, version: 3 }))
        .body.code,
    ).toBe('INVALID_STATE');
    expect((await st({ status: 'RETIRED', reason: 'short', version: 3 })).status).toBe(400);
    const ret = await st({ status: 'RETIRED', reason: 'Replaced with a new lift', version: 3 });
    expect(ret.status).toBe(200);
    expect((await MaintenanceSchedule.findByPk(s.id))!.status).toBe('ARCHIVED');
    expect(vendorsPortCalls.some(c => c.fn === 'compliance.closeForAsset')).toBe(true);
    expect((await st({ status: 'DISPOSED', reason: 'Sold as scrap metal', version: 4 })).status).toBe(400);
    const disp = await st({
      status: 'DISPOSED',
      reason: 'Sold as scrap metal',
      disposalValuePaise: 50_000,
      version: 4,
    });
    expect(disp.body.data.status).toBe('DISPOSED');
    expect(await audits('vendors.asset.status_changed')).toBe(4);
  });

  it('BR-21-52 delete: refused while in use, then soft-deleted', async () => {
    const a = await makeAsset(w.sid);
    const wo = await makeWorkOrder(w.sid, { assetId: a.id });
    const busy = await fm()('delete', `/assets/${a.id}`, { version: a.version });
    expect(busy.status).toBe(409);
    expect(busy.body.code).toBe('ASSET_IN_USE');
    await wo.update({ status: 'CANCELLED' });
    const del = await w.c('delete', `/assets/${a.id}`, { version: a.version });
    expect(del.status, JSON.stringify(del.body)).toBe(204);
    expect(await Asset.findByPk(a.id)).toBeNull();
    expect((await fm()('get', `/assets/${a.id}`)).status).toBe(404);
  });

  it('BR-21-50 QR: scan in the own society only, rotate kills the old token, QR sheet job', async () => {
    const r = await create({});
    const id = r.body.data.id;
    const token = r.body.data.qrUrl.split('/').pop();
    await makeWorkOrder(w.sid, { assetId: id, title: 'Door sensor' });
    const done = await makeWorkOrder(w.sid, { assetId: id, title: 'Service', status: 'VERIFIED' });
    await done.update({ completedAt: new Date('2026-11-10T10:00:00Z') });
    const scan = await fm()('get', `/assets/scan/${token}`);
    expect(scan.status, JSON.stringify(scan.body)).toBe(200);
    expect(scan.body.data).toMatchObject({
      id,
      assetCode: 'LIFT-001',
      openWorkOrders: [
        {
          title: 'Door sensor',
          status: 'OPEN',
          priority: expect.stringMatching(/^P[1-4]$/),
          dueAt: '2026-11-20T12:30:00.000Z',
        },
      ],
      lastService: { workOrderNo: done.workOrderNo, completedAt: '2026-11-10T10:00:00.000Z' },
    });
    expect(
      (
        await fm()(
          'get',
          `/assets/scan/${token.toLowerCase() === token ? token.toUpperCase() : token.toLowerCase()}`,
        )
      ).status,
    ).toBe(404);
    expect((await fm()('get', '/assets/scan/bad-token')).body.code).toBe('ASSET_NOT_FOUND');
    const other = await vendorsWorld();
    const foreign = await makeAsset(other.sid);
    expect((await fm()('get', `/assets/scan/${foreign.qrToken}`)).status).toBe(404);
    const rot = await fm()('post', `/assets/${id}/qr-token/rotate`, { version: 1 });
    expect(rot.status).toBe(200);
    expect(rot.body.data.version).toBe(2);
    expect(rot.body.data.qrUrl).not.toContain(token);
    expect((await fm()('get', `/assets/scan/${token}`)).status).toBe(404);
    expect((await fm()('get', `/assets/scan/${rot.body.data.qrUrl.split('/').pop()}`)).status).toBe(200);

    expect(
      (await fm()('post', '/assets/qr-tags', { assetIds: [id, foreign.id], layout: 'A4_24' })).status,
    ).toBe(404);
    const sheet = await fm()('post', '/assets/qr-tags', { assetIds: [id], layout: 'A4_8' });
    expect(sheet.status, JSON.stringify(sheet.body)).toBe(202);
    expect(sheet.body.data.jobId).toMatch(/^qr-sheet:/);
    await drainQueues();
    expect(vendorsPortCalls.some(c => c.fn === 'renderer.qrSheetPdf')).toBe(true);
    expect(vendorsPortCalls.find(c => c.fn === 'files.storeSystemFile')?.input).toMatchObject({
      purpose: 'EXPORT_FILE',
    });
    expect(await notified('vendors.qr_sheet_ready')).toEqual([w.facilityManager.userId]);
  });

  it('README 3.5 QR sheet download: 409 while rendering, then { url, expiresAt, fileId } for the requester only', async () => {
    const a = await makeAsset(w.sid);
    await queueInspector().pause(VENDORS_QUEUE);
    let jobId: string;
    try {
      const sheet = await fm()('post', '/assets/qr-tags', { assetIds: [a.id], layout: 'A4_24' });
      expect(sheet.status, JSON.stringify(sheet.body)).toBe(202);
      jobId = sheet.body.data.jobId;
      const pending = await fm()('get', `/assets/qr-tags/${jobId}/pdf-url`);
      expect([pending.status, pending.body.code]).toEqual([409, 'PDF_NOT_READY']);
    } finally {
      await queueInspector().resume(VENDORS_QUEUE);
    }
    await drainQueues();
    const ready = await fm()('get', `/assets/qr-tags/${jobId}/pdf-url`);
    expect(ready.status, JSON.stringify(ready.body)).toBe(200);
    const stored = vendorsPortCalls.filter(c => c.fn === 'files.storeSystemFile').pop()!.input as {
      fileId: number;
    };
    expect(ready.body.data).toEqual({
      url: `/api/v1/dev/files/${stored.fileId}`,
      expiresAt: expect.any(String),
      fileId: stored.fileId,
    });
    // the PDF is the requester's only (8.5.4); unknown or malformed job ids
    const other = await w.c('get', `/assets/qr-tags/${jobId}/pdf-url`);
    expect([other.status, other.body.code]).toEqual([404, 'FILE_NOT_FOUND']);
    const unknown = await fm()('get', '/assets/qr-tags/qr-sheet:req_unknown/pdf-url');
    expect([unknown.status, unknown.body.code]).toEqual([404, 'FILE_NOT_FOUND']);
    expect((await fm()('get', '/assets/qr-tags/po-pdf:1/pdf-url')).status).toBe(400);
    const foreign = await vendorsWorld();
    expect((await foreign.c('get', `/assets/qr-tags/${jobId}/pdf-url`)).status).toBe(404);
  });

  it('T21-31 isolation, permissions and plan', async () => {
    const other = await vendorsWorld();
    const foreign = await makeAsset(other.sid);
    for (const [m, p, b] of [
      ['get', `/assets/${foreign.id}`, undefined],
      ['patch', `/assets/${foreign.id}`, { name: 'Hijack', version: 1 }],
      ['delete', `/assets/${foreign.id}`, { version: 1 }],
      ['post', `/assets/${foreign.id}/status`, { status: 'STANDBY', version: 1 }],
      ['post', `/assets/${foreign.id}/qr-token/rotate`, { version: 1 }],
    ] as const) {
      const r = await fm()(m, p, b);
      expect(r.status, `${m} ${p}`).toBe(404);
      expect(r.body.code).toBe('ASSET_NOT_FOUND');
    }
    const denied = await w.committee.c(
      'post',
      '/assets',
      { category: 'PUMP', name: 'Pump', locationText: 'Basement' },
      { headers: idem() },
    );
    expect(denied.status).toBe(403);
    const std = await vendorsWorld('STANDARD');
    const r = await std.c('get', '/assets');
    expect(r.status).toBe(402);
    expect(r.body.code).toBe('FEATURE_NOT_IN_PLAN');
  });

  it('kyc-expiry warranty part and 8.10 assets.summary', async () => {
    const a = await makeAsset(w.sid, { name: 'DG set' });
    await a.update({ warrantyUntil: '2026-12-10' });
    await makeAsset(w.sid, { status: 'BREAKDOWN' });
    expect(await warrantyReminders(w.sid, '2026-11-16')).toBe(1);
    expect(await warrantyReminders(w.sid, '2026-11-16')).toBe(0);
    expect(await notified('vendors.warranty_expiring')).toContain(w.facilityManager.userId);
    const sum = await assets.summary(w.sid);
    expect(sum).toMatchObject({ total: 2, byStatus: { ACTIVE: 1, BREAKDOWN: 1 }, openWorkOrders: 0 });
  });
});
