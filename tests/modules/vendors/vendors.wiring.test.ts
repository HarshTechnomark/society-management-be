import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { QueryTypes } from 'sequelize';
import { closeDb, sequelize } from '../../../src/models';
import { listRoutes } from '../../../src/modules/access-control/access-control.registry';
import { accountsPorts } from '../../../src/modules/accounts/accounts.ports';
import { getHandlers } from '../../../src/modules/approvals/approvals.registry';
import { codeDefinitions } from '../../../src/modules/communication/communication.public';
import { helpdeskPorts } from '../../../src/modules/helpdesk/helpdesk.ports';
import { exportProviders } from '../../../src/modules/societies/societies.exports';
import { purgeHandlerList } from '../../../src/modules/societies/societies.purge';
import { purgeVendors } from '../../../src/modules/vendors/vendors.purge';
import { staffPorts } from '../../../src/modules/staff/staff.ports';
import { APPROVAL_TYPE, NOTIFY, UNIT_GUARD_REASON } from '../../../src/modules/vendors/vendors.constants';
import { VENDORS_TABLES } from '../../../src/modules/vendors/vendors.exports';
import {
  assertVendorsPortsReady,
  fakePortsInUse,
  setVendorsPorts,
  vendorsPorts,
} from '../../../src/modules/vendors/vendors.ports';
import { unitHasActiveMeter, vendorBills, vendors } from '../../../src/modules/vendors/vendors.public';
import { vendorsSettings } from '../../../src/modules/vendors/vendors.shared';
import { app } from '../../helpers/auth';
import { featureOff } from '../../helpers/society-setup';
import { makeStaff } from '../../helpers/staff';
import {
  makeAsset,
  makeBill,
  makeContract,
  makeMeter,
  makePurchaseOrder,
  makeReading,
  makeSchedule,
  makeVendor,
  makeWorkOrder,
  resetVendors,
  vendorsWorld,
  type VendorsWorld,
} from '../../helpers/vendors';

afterAll(closeDb);

const dbError = async (p: Promise<unknown>): Promise<string> => {
  try {
    await p;
  } catch (e) {
    const err = e as { name: string; original?: { code?: string }; parent?: { code?: string } };
    return err.original?.code ?? err.parent?.code ?? err.name;
  }
  return 'OK';
};
const PREFIXES = [
  '/vendors',
  '/vendor-contracts',
  '/purchase-orders',
  '/vendor-bills',
  '/assets',
  '/maintenance-schedules',
  '/work-orders',
  '/utility-meters',
  '/utility-readings',
];
const ours = (p: string) =>
  p === '/me/utility-readings' || PREFIXES.some(x => p === x || p.startsWith(`${x}/`));

describe('module 21 foundation wiring', () => {
  let w: VendorsWorld;
  beforeAll(async () => {
    await resetVendors();
    w = await vendorsWorld('PREMIUM');
  }, 180_000);

  it('section 7: the ten tables, their CHECKs and generated columns exist', async () => {
    const rows = await sequelize.query<{ t: string }>(
      `SELECT TABLE_NAME AS t FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME IN (?)`,
      { replacements: [[...VENDORS_TABLES]], type: QueryTypes.SELECT },
    );
    expect(rows.map(r => r.t).sort()).toEqual([...VENDORS_TABLES].sort());
    const checks = await sequelize.query<{ t: string; n: number }>(
      `SELECT TABLE_NAME AS t, COUNT(*) AS n FROM information_schema.TABLE_CONSTRAINTS
        WHERE TABLE_SCHEMA = DATABASE() AND CONSTRAINT_TYPE = 'CHECK' AND TABLE_NAME IN (?) GROUP BY TABLE_NAME`,
      { replacements: [[...VENDORS_TABLES]], type: QueryTypes.SELECT },
    );
    expect(checks.length).toBeGreaterThanOrEqual(8);
    const gen = await sequelize.query<{ c: string }>(
      `SELECT CONCAT(TABLE_NAME, '.', COLUMN_NAME) AS c FROM information_schema.COLUMNS
        WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME IN (?) AND EXTRA LIKE '%GENERATED%'`,
      { replacements: [[...VENDORS_TABLES]], type: QueryTypes.SELECT },
    );
    expect(gen.length).toBeGreaterThan(0);
  });

  it('factories insert valid rows; keys and FKs hold', async () => {
    const v = await makeVendor(w.sid);
    expect(v.vendorCode).toMatch(/^VEN-\d{4}$/);
    await makeContract(w.sid, v.id);
    const asset = await makeAsset(w.sid);
    const { po, lines } = await makePurchaseOrder(w.sid, v.id, { status: 'ISSUED' });
    expect(lines.length).toBe(1);
    expect(Number(po.totalPaise)).toBe(2_124_000);
    await makeBill(w.sid, v.id);
    const meter = await makeMeter(w.sid, { unitId: w.units[1]!.id });
    await makeReading(w.sid, meter.id);
    await makeSchedule(w.sid, { assetId: asset.id });
    await makeWorkOrder(w.sid, { assetId: asset.id });
    expect(await dbError(makeMeter(w.sid, { meterCode: meter.meterCode }))).toBe('ER_DUP_ENTRY');
    // module 20 society_staff.vendorId now references vendors (RESTRICT)
    const { staff } = await makeStaff(w.sid, { name: 'Agency Guard' });
    expect(
      await dbError(
        sequelize.query(
          "UPDATE society_staff SET employerType = 'AGENCY', vendorId = 99999999 WHERE id = ?",
          { replacements: [staff.id] },
        ),
      ),
    ).toBe('ER_NO_REFERENCED_ROW_2');
    await sequelize.query("UPDATE society_staff SET employerType = 'AGENCY', vendorId = ? WHERE id = ?", {
      replacements: [v.id, staff.id],
    });
  });

  it('section 10 / 13: templates, approvals, exports, purge and settings are registered', async () => {
    const defs = new Map(codeDefinitions().map(d => [d.key, d]));
    for (const key of Object.values(NOTIFY)) {
      expect(defs.get(key), key).toBeTruthy();
      expect(Object.keys(defs.get(key)!.text).sort(), key).toEqual(['en-IN', 'hi-IN']);
    }
    expect(exportProviders().some(p => p.module === 'vendors')).toBe(true);
    expect(purgeHandlerList().some(h => h.module === 'vendors')).toBe(true);
    for (const t of Object.values(APPROVAL_TYPE)) expect(typeof getHandlers(t)?.describe, t).toBe('function');
    const v = await makeVendor(w.sid, { legalName: 'Aqua Pumps LLP' });
    const { po } = await makePurchaseOrder(w.sid, v.id, { status: 'PENDING_APPROVAL' });
    const d = await getHandlers(APPROVAL_TYPE.purchaseOrder)!.describe({
      entityId: po.id,
      societyId: w.sid,
    } as never);
    expect(d.facts.map(f => f.label)).toEqual(expect.arrayContaining(['Vendor', 'PO total']));
    expect(d.facts.find(f => f.label === 'Vendor')!.value).toBe('Aqua Pumps LLP');
    const s = await vendorsSettings(w.sid);
    for (const [k, val] of Object.entries(s)) expect(val, k).not.toBeUndefined();
  });

  it('section 13 purge: operational rows go, a renewal chain is deleted, a vendor with a bill is kept and anonymised', async () => {
    const p = await vendorsWorld();
    const kept = await makeVendor(p.sid, { bankVerified: true });
    await makeBill(p.sid, kept.id, { status: 'APPROVED' });
    const gone = await makeVendor(p.sid);
    const old = await makeContract(p.sid, gone.id, { status: 'ACTIVE' });
    const next = await makeContract(p.sid, gone.id, {
      status: 'DRAFT',
      startDate: '2027-04-01',
      endDate: '2028-03-31',
    });
    await next.update({ previousContractId: old.id });
    await makeAsset(p.sid);
    const r = await purgeVendors(p.sid);
    expect(r.anonymised).toBe(1);
    const left = await sequelize.query<{ t: string; n: number }>(
      `SELECT 'vendors' t, COUNT(*) n FROM vendors WHERE societyId = :s UNION ALL
       SELECT 'vendor_contracts', COUNT(*) FROM vendor_contracts WHERE societyId = :s UNION ALL
       SELECT 'assets', COUNT(*) FROM assets WHERE societyId = :s`,
      { replacements: { s: p.sid }, type: QueryTypes.SELECT },
    );
    expect(Object.fromEntries(left.map(x => [x.t, Number(x.n)]))).toEqual({
      vendors: 1,
      vendor_contracts: 0,
      assets: 0,
    });
  });

  it('ports and public readers: real readers wired into modules 07, 15 and 20', async () => {
    expect(() => assertVendorsPortsReady('test')).not.toThrow();
    // only module 01 files is still a placeholder: the PO PDF (21.2) and QR sheet (21.4) renderers are the real defaults
    expect(fakePortsInUse()).toEqual(['files']);
    expect(() => assertVendorsPortsReady('production')).toThrow(/files/);
    setVendorsPorts({ files: { list: () => [] } });
    expect(() => assertVendorsPortsReady('production')).not.toThrow();
    setVendorsPorts();
    for (const layout of ['A4_24', 'A4_8'] as const) {
      const tags = Array.from({ length: 25 }, (_, i) => ({
        assetCode: `LIFT-${String(i + 1).padStart(3, '0')}`,
        name: `Lift ${i + 1}`,
        url: 'https://work.societyapp.in/a/k3T9xQ2mLp7Wc4Rz',
      }));
      const pdf = await vendorsPorts().renderer.qrSheetPdf({ societyId: w.sid, layout, tags });
      expect(pdf.subarray(0, 5).toString()).toBe('%PDF-');
      // 25 tags: 2 pages of 24, 4 pages of 8
      expect(pdf.toString('latin1').match(/\/Type \/Page\b/g)?.length).toBe(layout === 'A4_24' ? 2 : 4);
      expect(pdf.toString('latin1')).toContain('LIFT-025');
    }
    expect(typeof vendorsPorts().files.link).toBe('function');
    const active = await makeVendor(w.sid, { legalName: 'Shree Ganesh Lift Services', bankVerified: true });
    const blocked = await makeVendor(w.sid, { status: 'SUSPENDED' });
    expect(await vendors.get(w.sid + 999_999, active.id)).toBeNull();
    expect(await staffPorts().vendors.get(w.sid, active.id)).toMatchObject({
      id: active.id,
      status: 'ACTIVE',
    });
    expect(await helpdeskPorts().vendors.getAssignable(w.sid, active.id)).toEqual({
      id: active.id,
      name: 'Shree Ganesh Lift Services',
    });
    expect(await helpdeskPorts().vendors.getAssignable(w.sid, blocked.id)).toBeNull();
    expect(await accountsPorts().vendors.exists(w.sid, active.id)).toBe(true);
    const bill = await makeBill(w.sid, active.id, { status: 'APPROVED' });
    expect(await accountsPorts().vendors.getBill(w.sid, bill.id)).toMatchObject({
      id: bill.id,
      vendorId: active.id,
    });
    expect(await vendorBills.getPayable(w.sid + 999_999, bill.id)).toBeNull();
  });

  it('unit guard: a unit with an ACTIVE unit meter cannot be archived', async () => {
    const u = w.units[2]!.id;
    expect(await sequelize.transaction(t => unitHasActiveMeter(w.sid, u, t))).toBeNull();
    await makeMeter(w.sid, { unitId: u });
    expect(await sequelize.transaction(t => unitHasActiveMeter(w.sid, u, t))).toBe(UNIT_GUARD_REASON);
  });

  it('routes: every module 21 route is a society route with a permission; the chairman reaches every list (200)', async () => {
    const routes = listRoutes(app).filter(r => ours(r.path));
    expect(routes.length).toBe(80); // + GET /assets/qr-tags/:jobId/pdf-url (README 3.5)
    for (const r of routes) {
      expect(r.kind, `${r.method} ${r.path}`).toBe('society');
      expect(r.permissions.length, `${r.method} ${r.path}`).toBeGreaterThan(0);
      // D2 /vendors/meta is plan-free on purpose (settings for the STANDARD meter screens, BR-21-60)
      if (r.path !== '/vendors/meta') expect(r.features.length, `${r.method} ${r.path}`).toBeGreaterThan(0);
    }
    // every list route is filled by its part (21.1-21.5)
    for (const p of [
      '/vendors',
      '/vendors/options',
      '/vendor-contracts',
      '/purchase-orders',
      '/vendor-bills',
      '/assets',
      '/maintenance-schedules',
      '/work-orders',
      '/utility-meters',
      '/utility-readings',
    ]) {
      const res = await w.c('get', p);
      expect([p, res.status]).toEqual([p, 200]);
    }
  });

  it('permissions: a resident and a committee member are refused where their role lacks the key (403 PERMISSION_DENIED)', async () => {
    for (const p of ['/vendors', '/purchase-orders', '/vendor-bills', '/assets', '/utility-meters']) {
      const res = await w.owner.c('get', p);
      expect([p, res.status, res.body.code]).toEqual([p, 403, 'PERMISSION_DENIED']);
    }
    const post = await w.owner.c('post', '/vendors', { legalName: 'X' });
    expect(post.status).toBe(403);
  });
});

describe('module 21 plan gates', () => {
  beforeAll(async () => {
    await resetVendors();
  }, 180_000);

  it('STARTER is 402 FEATURE_NOT_IN_PLAN on every area', async () => {
    const s = await vendorsWorld('STARTER');
    for (const p of [
      '/vendors',
      '/vendor-contracts',
      '/purchase-orders',
      '/vendor-bills',
      '/assets',
      '/maintenance-schedules',
      '/work-orders',
      '/utility-meters',
      '/utility-readings',
    ]) {
      const res = await s.c('get', p);
      expect([p, res.status, res.body.code]).toEqual([p, 402, 'FEATURE_NOT_IN_PLAN']);
    }
  });

  it('BR-21-60: meters and readings open with billing.metered_water_slabs alone (STANDARD); assets stay 402', async () => {
    const s = await vendorsWorld('STANDARD');
    expect((await s.c('get', '/utility-meters')).status).toBe(200); // 21.5 filled
    expect((await s.c('get', '/utility-readings')).status).toBe(200);
    expect((await s.c('get', '/assets')).status).toBe(402);
    await featureOff(s.sid, 'billing.metered_water_slabs');
    const r = await s.c('get', '/utility-meters');
    expect([r.status, r.body.code]).toEqual([402, 'FEATURE_NOT_IN_PLAN']);
    expect(r.body.errors?.[0]?.alsoUnlockedBy).toBe('billing.metered_water_slabs');
  });
});
