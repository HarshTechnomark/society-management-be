import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  Asset,
  AuditLog,
  MaintenanceSchedule,
  Society,
  UtilityMeter,
  UtilityReading,
  closeDb,
} from '../../../src/models';
import { seedMeters } from '../../../src/modules/vendors/vendors.meters.seed';
import { setNow } from '../../../src/lib/clock';
import { idem } from '../../helpers/access';
import {
  makeAsset,
  makeMeter,
  makeReading,
  resetVendors,
  vendorsWorld,
  type VendorsWorld,
} from '../../helpers/vendors';

afterAll(closeDb);

/** Part 21.5 meters (8.8, BR-21-62, BR-21-71), README 3.7 shapes, T21-31 isolation for meter id routes. */
let w: VendorsWorld;
let other: VendorsWorld;
let fm: VendorsWorld['facilityManager']['c'];
beforeAll(async () => {
  await resetVendors();
  other = await vendorsWorld('PREMIUM');
  w = await vendorsWorld('PREMIUM');
  fm = w.facilityManager.c;
}, 300_000);
beforeEach(() => setNow('2026-11-16T04:30:00Z'));

let seq = 0;
const code = (p = 'MT') => `${p}-${++seq}${Date.now() % 10000}`;
const create = (body: Record<string, unknown>) => fm('post', '/utility-meters', body, { headers: idem() });

describe('create and read (8.8.1, 8.8.2)', () => {
  it('creates a billable UNIT water meter: uom derived, code upper-cased, detail shape, audit', async () => {
    const c = code('wm').toLowerCase();
    const r = await create({
      meterCode: c,
      meterType: 'WATER',
      scope: 'UNIT',
      unitId: w.units[0]!.id,
      isBillable: true,
      serialNo: 'SN-1',
      installedOn: '2026-04-01',
    });
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    expect(r.body.data).toMatchObject({
      meterCode: c.toUpperCase(),
      meterType: 'WATER',
      scope: 'UNIT',
      uom: 'KL',
      multiplier: '1.0000',
      isBillable: true,
      status: 'ACTIVE',
      initialReadingMilli: 0,
      lastReadingMilli: null,
      unit: { id: w.units[0]!.id, label: w.units[0]!.label },
      asset: null,
      replacedBy: null,
      recentReadings: [],
      version: 1,
    });
    expect(r.body.data).not.toHaveProperty('billableKey');
    expect(
      await AuditLog.count({ where: { action: 'vendors.meter.created', entityId: String(r.body.data.id) } }),
    ).toBe(1);
  });

  it('BR-21-62: code taken → 409 METER_CODE_EXISTS; a second active billable meter → 409 BILLABLE_METER_EXISTS; billable COMMON → 400', async () => {
    const c = code();
    expect(
      (
        await create({
          meterCode: c,
          meterType: 'GAS',
          scope: 'UNIT',
          unitId: w.units[1]!.id,
          isBillable: true,
        })
      ).status,
    ).toBe(201);
    const dup = await create({ meterCode: c, meterType: 'GAS', scope: 'COMMON' });
    expect([dup.status, dup.body.code]).toEqual([409, 'METER_CODE_EXISTS']);
    const two = await create({
      meterCode: code(),
      meterType: 'GAS',
      scope: 'UNIT',
      unitId: w.units[1]!.id,
      isBillable: true,
    });
    expect([two.status, two.body.code]).toEqual([409, 'BILLABLE_METER_EXISTS']);
    const com = await create({ meterCode: code(), meterType: 'WATER', scope: 'COMMON', isBillable: true });
    expect([com.status, com.body.code]).toEqual([400, 'VALIDATION_FAILED']);
    const dg = await create({
      meterCode: code(),
      meterType: 'DG_RUN_HOURS',
      scope: 'UNIT',
      unitId: w.units[1]!.id,
      isBillable: true,
    });
    expect(dg.status).toBe(400);
  });

  it('UNIT of another society → 404 UNIT_NOT_FOUND; retired asset → 404 ASSET_NOT_FOUND; live asset OK with uom HOURS', async () => {
    const u = await create({
      meterCode: code(),
      meterType: 'WATER',
      scope: 'UNIT',
      unitId: other.units[0]!.id,
    });
    expect([u.status, u.body.code]).toEqual([404, 'UNIT_NOT_FOUND']);
    const retired = await makeAsset(w.sid, { status: 'RETIRED' } as never);
    const a = await create({
      meterCode: code(),
      meterType: 'DG_RUN_HOURS',
      scope: 'ASSET',
      assetId: retired.id,
    });
    expect([a.status, a.body.code]).toEqual([404, 'ASSET_NOT_FOUND']);
    const dg = await makeAsset(w.sid, { category: 'DG_SET' } as never);
    const ok = await create({
      meterCode: code('DG-HRS'),
      meterType: 'DG_RUN_HOURS',
      scope: 'ASSET',
      assetId: dg.id,
      initialReadingMilli: 5_000_000,
    });
    expect(ok.status, JSON.stringify(ok.body)).toBe(201);
    expect(ok.body.data).toMatchObject({
      uom: 'HOURS',
      asset: { id: dg.id, assetCode: dg.assetCode, name: dg.name },
      initialReadingMilli: 5_000_000,
    });
  });

  it('list: filters (type, scope, unit, asset, building, billable, q) and the README item (+ multiplier, serialNo)', async () => {
    const dg = await makeAsset(w.sid, { category: 'DG_SET' } as never);
    const m = await makeMeter(w.sid, { meterCode: code('LST'), meterType: 'DG_RUN_HOURS', assetId: dg.id });
    await m.update({ serialNo: 'ZX-99', multiplier: '2.5000' });
    const r = await fm('get', '/utility-meters', undefined, {
      query: { assetId: String(dg.id), meterType: 'DG_RUN_HOURS', q: 'zx-9' },
    });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body.data).toEqual([
      {
        id: m.id,
        meterCode: m.meterCode,
        meterType: 'DG_RUN_HOURS',
        scope: 'ASSET',
        unit: null,
        asset: { id: dg.id, assetCode: dg.assetCode },
        uom: 'HOURS',
        multiplier: '2.5000',
        isBillable: false,
        serialNo: 'ZX-99',
        status: 'ACTIVE',
        lastReadingMilli: null,
        lastReadingDate: null,
      },
    ]);
    const bill = await fm('get', '/utility-meters', undefined, {
      query: { isBillable: 'true', scope: 'UNIT', limit: '100' },
    });
    expect(bill.body.data.every((x: any) => x.isBillable && x.scope === 'UNIT')).toBe(true);
    const theirs = await makeMeter(other.sid, { meterCode: code() });
    const all = await fm('get', '/utility-meters', undefined, { query: { limit: '100' } });
    expect(all.body.data.some((x: any) => x.id === theirs.id)).toBe(false);
  });
});

describe('patch (8.8.2)', () => {
  it('edits with version; initial reading only before readings; REMOVED is closed; status change stamps statusChangedAt', async () => {
    const m = await makeMeter(w.sid, { meterCode: code(), scope: 'COMMON' });
    const p = await fm('patch', `/utility-meters/${m.id}`, {
      initialReadingMilli: 2_000,
      multiplier: '1.5000',
      notes: 'roof',
      version: 1,
    });
    expect(p.status, JSON.stringify(p.body)).toBe(200);
    expect(p.body.data).toMatchObject({
      initialReadingMilli: 2_000,
      multiplier: '1.5000',
      notes: 'roof',
      version: 2,
    });
    const st = await fm('patch', `/utility-meters/${m.id}`, { notes: 'x', version: 1 });
    expect([st.status, st.body.code]).toEqual([409, 'STALE_VERSION']);
    await makeReading(w.sid, m.id, { readingDate: '2026-11-01' });
    const init = await fm('patch', `/utility-meters/${m.id}`, { initialReadingMilli: 3_000, version: 2 });
    expect([init.status, init.body.code]).toEqual([409, 'INVALID_STATE']);
    const rm = await fm('patch', `/utility-meters/${m.id}`, { status: 'REMOVED', version: 2 });
    expect(rm.body.data).toMatchObject({ status: 'REMOVED', version: 3 });
    expect(rm.body.data.statusChangedAt).not.toBeNull();
    const closed = await fm('patch', `/utility-meters/${m.id}`, { notes: 'again', version: 3 });
    expect([closed.status, closed.body.code]).toEqual([409, 'INVALID_STATE']);
  });
  it('turning a meter billable when the flat already has one → 409 BILLABLE_METER_EXISTS', async () => {
    const unitId = w.units[2]!.id;
    await makeMeter(w.sid, { meterCode: code(), unitId, meterType: 'ELECTRICITY', isBillable: true });
    const m = await makeMeter(w.sid, { meterCode: code(), unitId, meterType: 'ELECTRICITY' });
    const r = await fm('patch', `/utility-meters/${m.id}`, { isBillable: true, version: 1 });
    expect([r.status, r.body.code]).toEqual([409, 'BILLABLE_METER_EXISTS']);
  });
});

describe('replace (8.8.3, BR-21-71)', () => {
  it('records the final reading, marks the old REPLACED with replacedBy, creates the new meter with the same flat, type and billable flag', async () => {
    const unitId = w.units[0]!.id;
    const old = await makeMeter(w.sid, {
      meterCode: code('OLD'),
      unitId,
      meterType: 'GAS',
      isBillable: true,
    });
    await makeReading(w.sid, old.id, { readingDate: '2026-11-01', readingMilli: 10_000 });
    await old.update({ lastReadingMilli: 10_000, lastReadingDate: '2026-11-01' });
    const before = await fm(
      'post',
      `/utility-meters/${old.id}/replace`,
      { replacedOn: '2026-11-01', newMeterCode: code(), newInitialReadingMilli: 0, version: 1 },
      { headers: idem() },
    );
    expect([before.status, before.body.code]).toEqual([409, 'READING_OUT_OF_ORDER']);
    const newCode = code('NEW');
    const r = await fm(
      'post',
      `/utility-meters/${old.id}/replace`,
      {
        replacedOn: '2026-11-15',
        finalReadingMilli: 10_800,
        newMeterCode: newCode,
        newSerialNo: 'N-1',
        newInitialReadingMilli: 0,
        version: 1,
      },
      { headers: idem() },
    );
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    expect(r.body.data.oldMeterId).toBe(old.id);
    const fresh = await UtilityMeter.findByPk(r.body.data.newMeterId);
    expect(fresh).toMatchObject({
      meterCode: newCode,
      unitId,
      meterType: 'GAS',
      scope: 'UNIT',
      isBillable: true,
      status: 'ACTIVE',
      serialNo: 'N-1',
    });
    await old.reload();
    expect([old.status, old.replacedByMeterId]).toEqual(['REPLACED', fresh!.id]);
    const final = await UtilityReading.findOne({ where: { meterId: old.id, readingDate: '2026-11-15' } });
    expect(Number(final!.consumptionMilli)).toBe(800);
    const d = await fm('get', `/utility-meters/${old.id}`);
    expect(d.body.data.replacedBy).toEqual({ id: fresh!.id, meterCode: newCode });
    expect(d.body.data.recentReadings.map((x: any) => x.readingDate)).toEqual(['2026-11-15', '2026-11-01']);
    const again = await fm(
      'post',
      `/utility-meters/${old.id}/replace`,
      { replacedOn: '2026-11-16', newMeterCode: code(), newInitialReadingMilli: 0, version: 2 },
      { headers: idem() },
    );
    expect([again.status, again.body.code]).toEqual([409, 'INVALID_STATE']);
    const taken = await fm(
      'post',
      `/utility-meters/${fresh!.id}/replace`,
      { replacedOn: '2026-11-16', newMeterCode: newCode, newInitialReadingMilli: 0, version: 1 },
      { headers: idem() },
    );
    expect([taken.status, taken.body.code]).toEqual([409, 'METER_CODE_EXISTS']);
  });
});

describe('isolation and permissions', () => {
  it('another society’s meter → 404 METER_NOT_FOUND on GET, PATCH and replace (T21-31)', async () => {
    const theirs = await makeMeter(other.sid, { meterCode: code(), scope: 'COMMON' });
    const g = await fm('get', `/utility-meters/${theirs.id}`);
    const p = await fm('patch', `/utility-meters/${theirs.id}`, { notes: 'x', version: 1 });
    const r = await fm(
      'post',
      `/utility-meters/${theirs.id}/replace`,
      { replacedOn: '2026-11-15', newMeterCode: code(), newInitialReadingMilli: 0, version: 1 },
      { headers: idem() },
    );
    for (const x of [g, p, r]) expect([x.status, x.body.code]).toEqual([404, 'METER_NOT_FOUND']);
  });
  it('a resident cannot reach meters (403)', async () => {
    const r = await w.owner.c('get', '/utility-meters');
    expect(r.status).toBe(403);
  });
});

describe('seed (7.11, part 21.5 lines)', () => {
  it('DG-HRS-001 on DG-001 with the 250 h schedule and Tower A water meters with 3 APPROVED month-end readings; idempotent', async () => {
    await Society.update({ slug: 'sky-heights' }, { where: { id: w.sid } });
    await makeAsset(w.sid, { category: 'DG_SET', name: 'DG set 250 kVA' });
    const dg = (await Asset.findOne({ where: { societyId: w.sid, assetCode: 'DG-001' } }))!;
    const first = await seedMeters();
    expect(first.created.join('|')).toContain('DG-HRS-001 (on DG-001)');
    const meter = await UtilityMeter.findOne({ where: { societyId: w.sid, meterCode: 'DG-HRS-001' } });
    expect(meter).toMatchObject({ scope: 'ASSET', assetId: dg.id, lastReadingDate: '2026-10-31' });
    const sch = await MaintenanceSchedule.findOne({ where: { societyId: w.sid, title: 'DG 250 h service' } });
    expect(sch).toMatchObject({ triggerType: 'METER', meterId: meter!.id });
    expect(Number(sch!.meterIntervalMilli)).toBe(250_000);
    const water = await UtilityMeter.findAll({
      where: { societyId: w.sid, meterType: 'WATER', meterCode: w.units.map(u => `WM-${u.label}`) },
    });
    // A-101 already has a billable water meter from the first test: the seeder skips it instead of breaking BR-21-62
    expect(
      first.skipped.filter((x: string) => x.includes('already has a billable water meter')),
    ).toHaveLength(w.units.length - water.length);
    expect(water.length).toBeGreaterThanOrEqual(2);
    const rs = await UtilityReading.findAll({
      where: { meterId: water[0]!.id },
      order: [['readingDate', 'ASC']],
    });
    expect(rs.map(r => [r.readingDate, r.status])).toEqual([
      ['2026-08-31', 'APPROVED'],
      ['2026-09-30', 'APPROVED'],
      ['2026-10-31', 'APPROVED'],
    ]);
    const again = await seedMeters();
    expect(again.created).toEqual([]);
  });
});
