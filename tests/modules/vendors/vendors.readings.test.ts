import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { AuditLog, UtilityMeter, UtilityReading, WorkOrder, closeDb, sequelize } from '../../../src/models';
import { setNow } from '../../../src/lib/clock';
import { drainQueues, registerProcessor } from '../../../src/lib/queue';
import { billingPorts } from '../../../src/modules/billing/billing.ports';
import { settings } from '../../../src/modules/society-setup/society-setup.public';
import { JOBS, VENDORS_QUEUE } from '../../../src/modules/vendors/vendors.constants';
import { utilityReadings } from '../../../src/modules/vendors/vendors.public';
import { runPmGenerate } from '../../../src/modules/vendors/vendors.workorders.jobs';
import { idem } from '../../helpers/access';
import {
  makeAsset,
  makeMeter,
  makeReading,
  resetVendors,
  vendorFile,
  vendorsWorld,
  type VendorsWorld,
} from '../../helpers/vendors';

afterAll(closeDb);

/** Part 21.5 readings (8.9, BR-21-63 … 70), module 11 hand-off (BR-21-61, 68, 69), T21-08, T21-28 … 31, T21-36, T21-37. */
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

const photo = () => vendorFile(w.sid, w.facilityManager.userId, 'WORK_PHOTO', { contentType: 'image/jpeg' });
const post = (readings: unknown[]) => fm('post', '/utility-readings', { readings }, { headers: idem() });
const setSetting = (key: string, value: unknown) =>
  sequelize.transaction(t =>
    settings.set({ ...w.admin, user: undefined }, w.sid, key as never, value as never, t),
  );
let seq = 0;
const code = (p = 'WM') => `${p}-${++seq}${Date.now() % 10000}`;

describe('record (8.9.2)', () => {
  it('saves in (meter, date) order, keeps the request order, computes consumption with the multiplier (T21-08) and moves the meter', async () => {
    const m = await makeMeter(w.sid, { meterCode: code('EM'), meterType: 'ELECTRICITY', scope: 'COMMON' });
    await m.update({ multiplier: '40.0000', initialReadingMilli: 100_000 });
    const r = await post([
      { meterId: m.id, readingDate: '2026-11-10', readingMilli: 102_500 },
      { meterId: m.id, readingDate: '2026-11-05', readingMilli: 101_250, note: 'first' },
    ]);
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    expect(r.body.message).toBe('2 readings saved');
    const [b, a] = r.body.data.readings;
    expect(a).toMatchObject({
      readingDate: '2026-11-05',
      previousReadingMilli: 100_000,
      consumptionMilli: 50_000,
      flag: 'NONE',
      status: 'RECORDED',
      version: 1,
    });
    expect(b).toMatchObject({
      readingDate: '2026-11-10',
      previousReadingMilli: 101_250,
      consumptionMilli: 50_000,
    });
    await m.reload();
    expect([Number(m.lastReadingMilli), m.lastReadingDate]).toEqual([102_500, '2026-11-10']);
    expect(
      await AuditLog.count({
        where: { action: 'vendors.reading.recorded', entityId: [String(a.id), String(b.id)] },
      }),
    ).toBe(2);
  });

  it('BR-21-63: date not after the latest live reading → 409 READING_OUT_OF_ORDER; future date too', async () => {
    const m = await makeMeter(w.sid, { meterCode: code(), scope: 'COMMON' });
    await makeReading(w.sid, m.id, { readingDate: '2026-11-01', readingMilli: 5_000 });
    const r = await post([{ meterId: m.id, readingDate: '2026-10-31', readingMilli: 6_000 }]);
    expect([r.status, r.body.code, r.body.errors?.[0]?.field]).toEqual([
      409,
      'READING_OUT_OF_ORDER',
      'readings[0].readingDate',
    ]);
    const f = await post([{ meterId: m.id, readingDate: '2026-11-17', readingMilli: 6_000 }]);
    expect([f.status, f.body.code]).toEqual([409, 'READING_OUT_OF_ORDER']);
  });

  it('BR-21-64: lower than previous with NORMAL → 422 READING_DECREASED (T21-28); RESET takes the given consumption', async () => {
    const m = await makeMeter(w.sid, { meterCode: code(), scope: 'COMMON' });
    await makeReading(w.sid, m.id, { readingDate: '2026-11-01', readingMilli: 9_000 });
    const r = await post([{ meterId: m.id, readingDate: '2026-11-02', readingMilli: 8_000 }]);
    expect([r.status, r.body.code, r.body.errors?.[0]?.field]).toEqual([
      422,
      'READING_DECREASED',
      'readings[0].readingMilli',
    ]);
    const ok = await post([
      {
        meterId: m.id,
        readingDate: '2026-11-02',
        readingMilli: 50,
        readingType: 'RESET',
        consumptionMilli: 1_200,
        resetReason: 'Meter rolled over at 9999',
      },
    ]);
    expect(ok.status, JSON.stringify(ok.body)).toBe(201);
    expect(ok.body.data.readings[0]).toMatchObject({ consumptionMilli: 1_200, readingMilli: 50 });
  });

  it('BR-21-66: a billable meter needs a photo (422 READING_PHOTO_REQUIRED) unless the setting is off; the photo is linked', async () => {
    const m = await makeMeter(w.sid, { meterCode: code(), unitId: w.units[1]!.id, isBillable: true });
    const r = await post([{ meterId: m.id, readingDate: '2026-11-10', readingMilli: 1_000 }]);
    expect([r.status, r.body.code, r.body.errors?.[0]?.field]).toEqual([
      422,
      'READING_PHOTO_REQUIRED',
      'readings[0].photoFileId',
    ]);
    const ok = await post([
      { meterId: m.id, readingDate: '2026-11-10', readingMilli: 1_000, photoFileId: photo() },
    ]);
    expect(ok.status, JSON.stringify(ok.body)).toBe(201);
    const bad = await post([
      { meterId: m.id, readingDate: '2026-11-11', readingMilli: 1_100, photoFileId: 999_999 },
    ]);
    expect([bad.status, bad.body.code]).toEqual([422, 'FILE_NOT_LINKABLE']);
    await setSetting('vendors.readingPhotoRequired', false);
    try {
      const off = await post([{ meterId: m.id, readingDate: '2026-11-12', readingMilli: 1_200 }]);
      expect(off.status, JSON.stringify(off.body)).toBe(201);
    } finally {
      await setSetting('vendors.readingPhotoRequired', true);
    }
  });

  it('BR-21-65 flags: HIGH above 3 × the mean of the last 3 approved; ZERO for 0 on a UNIT meter; NONE otherwise', async () => {
    const m = await makeMeter(w.sid, { meterCode: code(), scope: 'COMMON' });
    let prev: number | null = null;
    for (const [d, v, c] of [
      ['2026-08-01', 10_000, 1_000],
      ['2026-09-01', 11_000, 1_000],
      ['2026-10-01', 12_000, 1_000],
    ] as const) {
      const r = await makeReading(w.sid, m.id, {
        readingDate: d,
        readingMilli: v,
        consumptionMilli: c,
        status: 'APPROVED',
        previousReadingId: prev,
      });
      prev = r.id;
    }
    const high = await post([{ meterId: m.id, readingDate: '2026-11-01', readingMilli: 15_001 }]);
    expect(high.body.data.readings[0]).toMatchObject({ consumptionMilli: 3_001, flag: 'HIGH' });
    const u = await makeMeter(w.sid, { meterCode: code(), unitId: w.units[2]!.id });
    const zero = await post([{ meterId: u.id, readingDate: '2026-11-01', readingMilli: 0 }]);
    expect(zero.body.data.readings[0]).toMatchObject({ consumptionMilli: 0, flag: 'ZERO' });
  });

  it('all-or-nothing: a bad item saves nothing; REPLACED meter → 409 INVALID_STATE; another society’s meter → 404 METER_NOT_FOUND', async () => {
    const a = await makeMeter(w.sid, { meterCode: code(), scope: 'COMMON' });
    const gone = await makeMeter(w.sid, { meterCode: code(), scope: 'COMMON', status: 'REPLACED' });
    const r = await post([
      { meterId: a.id, readingDate: '2026-11-10', readingMilli: 1_000 },
      { meterId: gone.id, readingDate: '2026-11-10', readingMilli: 1_000 },
    ]);
    expect([r.status, r.body.code, r.body.errors?.[0]?.field]).toEqual([
      409,
      'INVALID_STATE',
      'readings[1].meterId',
    ]);
    expect(await UtilityReading.count({ where: { meterId: a.id } })).toBe(0);
    const theirs = await makeMeter(other.sid, { meterCode: code(), scope: 'COMMON' });
    const x = await post([{ meterId: theirs.id, readingDate: '2026-11-10', readingMilli: 1 }]);
    expect([x.status, x.body.code, x.body.errors?.[0]?.field]).toEqual([
      404,
      'METER_NOT_FOUND',
      'readings[0].meterId',
    ]);
  });

  it('after commit, readings on PM meters queue vendors:pm-generate with { societyId, meterIds }', async () => {
    const seen: unknown[] = [];
    registerProcessor(VENDORS_QUEUE, JOBS.pmGenerate, async d => void seen.push(d));
    const dg = await makeMeter(w.sid, { meterCode: code('DG'), meterType: 'DG_RUN_HOURS', scope: 'COMMON' });
    const water = await makeMeter(w.sid, { meterCode: code(), scope: 'COMMON' });
    await post([
      { meterId: dg.id, readingDate: '2026-11-10', readingMilli: 1_000 },
      { meterId: water.id, readingDate: '2026-11-10', readingMilli: 1_000 },
    ]);
    await drainQueues();
    expect(seen).toEqual([expect.objectContaining({ societyId: w.sid, meterIds: [dg.id] })]);
  });

  it('T21-24: DG reading 5,050,000 with target 5,070,000 and warning 20,000 creates work order M:5070000 through vendors:pm-generate', async () => {
    registerProcessor(VENDORS_QUEUE, JOBS.pmGenerate, d => runPmGenerate(d)); // the real 21.4 processor (the test above replaced it)
    const dg = await makeAsset(w.sid, { category: 'DG_SET', name: 'DG 250 kVA' });
    const meter = await makeMeter(w.sid, {
      meterCode: code('DGH'),
      meterType: 'DG_RUN_HOURS',
      scope: 'ASSET',
      assetId: dg.id,
    });
    const s = await fm(
      'post',
      '/maintenance-schedules',
      {
        title: 'DG 250 h service',
        assetId: dg.id,
        triggerType: 'METER',
        frequency: null,
        dayOfMonth: null,
        startDate: '2026-11-01',
        meterId: meter.id,
        meterIntervalMilli: 250_000,
        earlyWarningMilli: 20_000,
        lastServiceMeterMilli: 4_820_000,
      },
      { headers: idem() },
    );
    expect(s.status, JSON.stringify(s.body)).toBe(201);
    const r = await post([{ meterId: meter.id, readingDate: '2026-11-16', readingMilli: 5_050_000 }]);
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    await drainQueues();
    const wos = await WorkOrder.findAll({ where: { societyId: w.sid, scheduleId: s.body.data.id } });
    expect(wos.map(x => x.occurrenceKey)).toEqual(['M:5070000']);
  });
});

describe('list (8.9.1) and route grid', () => {
  it('filters by meter, status, flag and dates; item has meter, previousReadingMilli, note, recordedBy, hasPhoto', async () => {
    const m = await makeMeter(w.sid, { meterCode: code('LS'), unitId: w.units[0]!.id });
    await post([{ meterId: m.id, readingDate: '2026-11-03', readingMilli: 2_000, note: 'gate side' }]);
    const r = await fm('get', '/utility-readings', undefined, {
      query: {
        meterId: String(m.id),
        status: 'RECORDED,APPROVED',
        from: '2026-11-01',
        to: '2026-11-30',
        flag: 'NONE',
      },
    });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body.data).toHaveLength(1);
    expect(r.body.data[0]).toMatchObject({
      meter: { id: m.id, meterCode: m.meterCode, unitLabel: w.units[0]!.label, uom: 'KL' },
      readingDate: '2026-11-03',
      readingMilli: 2_000,
      previousReadingMilli: 0,
      consumptionMilli: 2_000,
      readingType: 'NORMAL',
      source: 'MANUAL',
      hasPhoto: false,
      recordedBy: { id: w.facilityManager.userId, name: 'Facility Manager' },
      billedAt: null,
      note: 'gate side',
    });
    // flag takes a comma list like status (FE "flagged" filter)
    const flagged = await fm('get', '/utility-readings', undefined, {
      query: { meterId: String(m.id), flag: 'HIGH,ZERO' },
    });
    expect([flagged.status, flagged.body.data]).toEqual([200, []]);
    const any = await fm('get', '/utility-readings', undefined, {
      query: { meterId: String(m.id), flag: 'NONE,HIGH' },
    });
    expect(any.body.data).toHaveLength(1);
    expect((await fm('get', '/utility-readings', undefined, { query: { flag: 'NONE,BAD' } })).status).toBe(
      400,
    );
    const long = await fm('get', '/utility-readings', undefined, {
      query: { from: '2025-01-01', to: '2026-11-30' },
    });
    expect(long.status).toBe(400);
  });

  it('route=true: one row per ACTIVE meter with lastReading, averageConsumptionMilli (≥ 3 approved) and photoRequired', async () => {
    const m = await makeMeter(w.sid, {
      meterCode: code('RT'),
      unitId: w.units[1]!.id,
      isBillable: true,
      meterType: 'GAS',
    });
    await makeMeter(w.sid, {
      meterCode: code('RT'),
      unitId: w.units[1]!.id,
      meterType: 'GAS',
      status: 'REMOVED',
    });
    let prev: number | null = null;
    for (const [d, v, c] of [
      ['2026-08-01', 1_000, 300],
      ['2026-09-01', 1_400, 400],
      ['2026-10-01', 1_900, 500],
    ] as const)
      prev = (
        await makeReading(w.sid, m.id, {
          readingDate: d,
          readingMilli: v,
          consumptionMilli: c,
          status: 'APPROVED',
          previousReadingId: prev,
        })
      ).id;
    await m.update({ lastReadingMilli: 1_900, lastReadingDate: '2026-10-01' });
    const r = await fm('get', '/utility-readings', undefined, { query: { route: 'true', meterType: 'GAS' } });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body.data).toEqual([
      {
        meter: {
          id: m.id,
          meterCode: m.meterCode,
          meterType: 'GAS',
          scope: 'UNIT',
          uom: 'SCM',
          multiplier: '1.0000',
          isBillable: true,
          unit: { id: w.units[1]!.id, label: w.units[1]!.label },
        },
        lastReading: { readingDate: '2026-10-01', readingMilli: 1_900 },
        averageConsumptionMilli: 400,
        photoRequired: true,
      },
    ]);
    // the route grid asks for a whole tower at once; plain lists keep the 100 cap
    const big = await fm('get', '/utility-readings', undefined, { query: { route: 'true', limit: '500' } });
    expect(big.status, JSON.stringify(big.body)).toBe(200);
    expect((await fm('get', '/utility-readings', undefined, { query: { limit: '500' } })).status).toBe(400);
  });
});

describe('patch, delete, reject, void (8.9.3)', () => {
  async function two() {
    const m = await makeMeter(w.sid, { meterCode: code('PD'), scope: 'COMMON' });
    const r = await post([
      { meterId: m.id, readingDate: '2026-11-01', readingMilli: 1_000 },
      { meterId: m.id, readingDate: '2026-11-02', readingMilli: 1_500 },
    ]);
    const [a, b] = r.body.data.readings;
    return { m, a, b };
  }
  it('PATCH the latest RECORDED reading recomputes; an earlier one → 409 READING_NOT_LATEST; stale → 409; decreased → 422', async () => {
    const { m, a, b } = await two();
    const p = await fm('patch', `/utility-readings/${b.id}`, {
      readingMilli: 1_700,
      note: 'fixed',
      version: 1,
    });
    expect(p.status, JSON.stringify(p.body)).toBe(200);
    expect(p.body.data).toMatchObject({
      id: b.id,
      readingMilli: 1_700,
      consumptionMilli: 700,
      note: 'fixed',
      version: 2,
    });
    expect(Number((await m.reload()).lastReadingMilli)).toBe(1_700);
    const early = await fm('patch', `/utility-readings/${a.id}`, { readingMilli: 1_100, version: 1 });
    expect([early.status, early.body.code]).toEqual([409, 'READING_NOT_LATEST']);
    const st = await fm('patch', `/utility-readings/${b.id}`, { readingMilli: 1_800, version: 1 });
    expect([st.status, st.body.code]).toEqual([409, 'STALE_VERSION']);
    const dec = await fm('patch', `/utility-readings/${b.id}`, { readingMilli: 900, version: 2 });
    expect([dec.status, dec.body.code]).toEqual([422, 'READING_DECREASED']);
  });

  it('DELETE and reject move the meter back to the previous live reading', async () => {
    const { m, a, b } = await two();
    const d = await fm('delete', `/utility-readings/${b.id}`, { version: 1 });
    expect(d.status).toBe(204);
    await m.reload();
    expect([Number(m.lastReadingMilli), m.lastReadingDate]).toEqual([1_000, '2026-11-01']);
    const rj = await fm('post', `/utility-readings/${a.id}/reject`, {
      reason: 'Photo shows another meter',
      version: 1,
    });
    expect(rj.status, JSON.stringify(rj.body)).toBe(200);
    expect(rj.body.data).toMatchObject({ status: 'REJECTED', version: 2 });
    await m.reload();
    expect([m.lastReadingMilli, m.lastReadingDate]).toEqual([null, null]);
    const again = await fm('post', `/utility-readings/${a.id}/reject`, {
      reason: 'Photo shows another meter',
      version: 2,
    });
    expect([again.status, again.body.code]).toEqual([409, 'INVALID_STATE']);
  });

  it('void: RECORDED → 409 INVALID_STATE (T21-37); billed → 409 READING_BILLED; latest APPROVED unbilled → VOID', async () => {
    const { m, a, b } = await two();
    const rec = await fm('post', `/utility-readings/${b.id}/void`, {
      reason: 'Wrong meter photographed',
      version: 1,
    });
    expect([rec.status, rec.body.code]).toEqual([409, 'INVALID_STATE']);
    const ap = await fm('post', '/utility-readings/approve', { readingIds: [a.id, b.id] });
    expect(ap.body.data).toMatchObject({ approved: 2, failed: [] });
    await sequelize.transaction(t => utilityReadings.markBilled(w.admin, [b.id], 'BR-2026-11', t));
    const billed = await fm('post', `/utility-readings/${b.id}/void`, {
      reason: 'Wrong meter photographed',
      version: 2,
    });
    expect([billed.status, billed.body.code]).toEqual([409, 'READING_BILLED']);
    await UtilityReading.update({ billedAt: null, billedRef: null }, { where: { id: b.id } });
    const ok = await fm('post', `/utility-readings/${b.id}/void`, {
      reason: 'Wrong meter photographed',
      version: 2,
    });
    expect(ok.status, JSON.stringify(ok.body)).toBe(200);
    expect(ok.body.data).toMatchObject({ status: 'VOID' });
    expect((await m.reload()).lastReadingDate).toBe('2026-11-01');
  });

  it('another society’s reading → 404 READING_NOT_FOUND on PATCH, DELETE, reject and void (T21-31)', async () => {
    const theirs = await makeMeter(other.sid, { meterCode: code(), scope: 'COMMON' });
    const r = await makeReading(other.sid, theirs.id, { readingDate: '2026-11-01' });
    for (const [m, p, body] of [
      ['patch', `/utility-readings/${r.id}`, { readingMilli: 20_000, version: 1 }],
      ['delete', `/utility-readings/${r.id}`, { version: 1 }],
      ['post', `/utility-readings/${r.id}/reject`, { reason: 'Not ours at all', version: 1 }],
      ['post', `/utility-readings/${r.id}/void`, { reason: 'Not ours at all', version: 1 }],
    ] as const) {
      const x = await fm(m, p, body);
      expect([x.status, x.body.code], p).toEqual([404, 'READING_NOT_FOUND']);
    }
  });
});

describe('approve (8.9.4)', () => {
  it('filter: date order per meter; flagged skipped unless includeFlagged; previous still RECORDED skipped', async () => {
    const m = await makeMeter(w.sid, {
      meterCode: code('AP'),
      unitId: w.units[2]!.id,
      meterType: 'ELECTRICITY',
    });
    const r = await post([
      { meterId: m.id, readingDate: '2026-11-01', readingMilli: 0 },
      { meterId: m.id, readingDate: '2026-11-02', readingMilli: 100 },
    ]);
    const [zero, next] = r.body.data.readings;
    expect(zero.flag).toBe('ZERO');
    const f = { meterType: 'ELECTRICITY', from: '2026-11-01', to: '2026-11-02', buildingId: undefined };
    const a1 = await fm('post', '/utility-readings/approve', {
      filter: { meterType: f.meterType, from: f.from, to: f.to },
    });
    expect(a1.status, JSON.stringify(a1.body)).toBe(200);
    expect(a1.body.data).toMatchObject({ skippedFlagged: 1, skippedPreviousPending: 1 });
    const a2 = await fm('post', '/utility-readings/approve', {
      filter: { meterType: f.meterType, from: f.from, to: f.to },
      includeFlagged: true,
    });
    expect(a2.body.data).toMatchObject({ approved: 2, skippedFlagged: 0, skippedPreviousPending: 0 });
    expect((await UtilityReading.findByPk(next.id))!.status).toBe('APPROVED');
    const audits = await AuditLog.count({
      where: { action: 'vendors.reading.approved', entityId: [String(zero.id), String(next.id)] },
    });
    expect(audits).toBe(2);
  });
  it('ids: unknown or other society → failed READING_NOT_FOUND; already approved → INVALID_STATE; both selectors → 400', async () => {
    const theirs = await makeMeter(other.sid, { meterCode: code(), scope: 'COMMON' });
    const x = await makeReading(other.sid, theirs.id);
    const m = await makeMeter(w.sid, { meterCode: code(), scope: 'COMMON' });
    const done = await makeReading(w.sid, m.id, { status: 'APPROVED' });
    const r = await fm('post', '/utility-readings/approve', { readingIds: [x.id, done.id] });
    expect(r.body.data).toEqual({
      approved: 0,
      skippedFlagged: 0,
      skippedPreviousPending: 0,
      failed: [
        { id: x.id, code: 'READING_NOT_FOUND' },
        { id: done.id, code: 'INVALID_STATE' },
      ],
    });
    const both = await fm('post', '/utility-readings/approve', {
      readingIds: [done.id],
      filter: { from: '2026-11-01', to: '2026-11-02' },
    });
    expect(both.status).toBe(400);
  });
});

describe('import (8.9.5, BR-21-70)', () => {
  const csv = (rows: string[]) =>
    vendorFile(w.sid, w.facilityManager.userId, 'IMPORT_FILE', {
      content: Buffer.from(['meterCode,readingDate,readingValue,note', ...rows].join('\n')),
      name: 'r.csv',
    });
  it('dry run with one bad row → 200, 1 error, nothing saved (T21-30); real run with errors → 422 IMPORT_INVALID', async () => {
    const m = await makeMeter(w.sid, {
      meterCode: code('IM'),
      unitId: w.units[0]!.id,
      isBillable: true,
      meterType: 'ELECTRICITY',
    });
    const fileId = csv([
      `${m.meterCode},2026-11-01,12.5,`,
      `${m.meterCode},2026-11-02,10,lower`,
      `${m.meterCode},2026-11-03,13.25,"a, b"`,
    ]);
    const r = await fm('post', '/utility-readings/import', { fileId, dryRun: true }, { headers: idem() });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body.data).toMatchObject({
      rows: 3,
      valid: 2,
      saved: 0,
      errors: [{ row: 2, code: 'READING_DECREASED' }],
    });
    expect(await UtilityReading.count({ where: { meterId: m.id } })).toBe(0);
    const real = await fm('post', '/utility-readings/import', { fileId, dryRun: false }, { headers: idem() });
    expect([real.status, real.body.code]).toEqual([422, 'IMPORT_INVALID']);
    expect(real.body.errors[0]).toMatchObject({ field: 'rows[2]', code: 'READING_DECREASED' });
    expect(await UtilityReading.count({ where: { meterId: m.id } })).toBe(0);
  });
  it('saves all rows with source IMPORT and importRef = Idempotency-Key, no photo rule, one summary audit row', async () => {
    const m = await makeMeter(w.sid, {
      meterCode: code('IM'),
      unitId: w.units[1]!.id,
      isBillable: true,
      meterType: 'ELECTRICITY',
    });
    const fileId = csv([
      `${m.meterCode.toLowerCase()},2026-11-02,2.5,second`,
      `${m.meterCode},2026-11-01,1.25,first`,
    ]);
    const key = idem();
    const r = await fm('post', '/utility-readings/import', { fileId, dryRun: false }, { headers: key });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body.data).toEqual({ rows: 2, valid: 2, errors: [], saved: 2 });
    const rows = await UtilityReading.findAll({ where: { meterId: m.id }, order: [['readingDate', 'ASC']] });
    expect(rows.map(x => [x.readingDate, Number(x.consumptionMilli), x.source, x.importRef])).toEqual([
      ['2026-11-01', 1_250, 'IMPORT', key['Idempotency-Key']],
      ['2026-11-02', 1_250, 'IMPORT', key['Idempotency-Key']],
    ]);
    expect(
      await AuditLog.count({
        where: { action: 'vendors.reading.imported', entityId: key['Idempotency-Key'] },
      }),
    ).toBe(1);
  });
  it('2,001 rows → 422 IMPORT_TOO_LARGE; wrong header → 422 IMPORT_HEADER_INVALID; another user’s file → 404 FILE_NOT_FOUND', async () => {
    const big = csv(Array.from({ length: 2001 }, (_, i) => `X-${i},2026-11-01,1,`));
    const r = await fm(
      'post',
      '/utility-readings/import',
      { fileId: big, dryRun: true },
      { headers: idem() },
    );
    expect([r.status, r.body.code]).toEqual([422, 'IMPORT_TOO_LARGE']);
    const hdr = vendorFile(w.sid, w.facilityManager.userId, 'IMPORT_FILE', {
      content: Buffer.from('code,date,value\nA,2026-11-01,1'),
    });
    const h = await fm(
      'post',
      '/utility-readings/import',
      { fileId: hdr, dryRun: true },
      { headers: idem() },
    );
    expect([h.status, h.body.code]).toEqual([422, 'IMPORT_HEADER_INVALID']);
    const foreign = vendorFile(w.sid, w.adminId, 'IMPORT_FILE', {
      content: Buffer.from('meterCode,readingDate,readingValue,note\n'),
    });
    const nf = await fm(
      'post',
      '/utility-readings/import',
      { fileId: foreign, dryRun: true },
      { headers: idem() },
    );
    expect([nf.status, nf.body.code]).toEqual([404, 'FILE_NOT_FOUND']);
  });
});

describe('module 11 hand-off (8.10)', () => {
  it('forBilling sums approved readings of a flat’s two meters in the period (T21-29) and flags estimates', async () => {
    const unitId = w.units[2]!.id;
    const old = await makeMeter(w.sid, {
      meterCode: code('FB'),
      unitId,
      isBillable: true,
      status: 'REPLACED',
    });
    const neu = await makeMeter(w.sid, { meterCode: code('FB'), unitId, isBillable: true });
    const r1 = await makeReading(w.sid, old.id, {
      readingDate: '2026-10-10',
      consumptionMilli: 4_000,
      status: 'APPROVED',
    });
    const r2 = await makeReading(w.sid, neu.id, {
      readingDate: '2026-10-31',
      consumptionMilli: 6_000,
      status: 'APPROVED',
    });
    await r2.update({ readingType: 'ESTIMATED' });
    await makeReading(w.sid, neu.id, {
      readingDate: '2026-11-01',
      consumptionMilli: 9_000,
      status: 'APPROVED',
    });
    await makeReading(w.sid, neu.id, {
      readingDate: '2026-10-20',
      consumptionMilli: 9_000,
      status: 'RECORDED',
    });
    const out = await utilityReadings.forBilling(w.sid, '2026-10-01', '2026-10-31');
    expect(out.find(q => q.unitId === unitId && q.meterType === 'WATER')).toEqual({
      meterType: 'WATER',
      unitId,
      quantityMilli: 10_000n,
      readingIds: [r1.id, r2.id],
      meterIds: [old.id, neu.id],
      isEstimated: true,
    });
    const src = billingPorts().meters.getSource('WATER');
    const map = await src!.consumptionForPeriod(w.sid, '2026-10-01', '2026-10-31');
    expect(map.get(unitId)).toEqual({
      quantityMilli: 10_000n,
      readingIds: [r1.id, r2.id],
      isEstimated: true,
    });
    await expect(utilityReadings.forBilling(w.sid, '2026-01-01', '2027-01-31')).rejects.toMatchObject({
      code: 'VALIDATION_FAILED',
    });
  });
  it('markBilled stamps APPROVED unbilled readings only and audits once', async () => {
    const m = await makeMeter(w.sid, { meterCode: code('MB'), scope: 'COMMON' });
    const a = await makeReading(w.sid, m.id, { readingDate: '2026-10-01', status: 'APPROVED' });
    const b = await makeReading(w.sid, m.id, { readingDate: '2026-10-02', status: 'RECORDED' });
    const n1 = await sequelize.transaction(t =>
      utilityReadings.markBilled(w.admin, [a.id, b.id], 'RUN-1', t),
    );
    const n2 = await sequelize.transaction(t => utilityReadings.markBilled(w.admin, [a.id], 'RUN-2', t));
    expect([n1, n2]).toEqual([1, 0]);
    expect((await UtilityReading.findByPk(a.id))!.billedRef).toBe('RUN-1');
    expect(await AuditLog.count({ where: { action: 'vendors.reading.billed', entityId: 'RUN-1' } })).toBe(1);
  });
});

describe('plan (BR-21-60, T21-36)', () => {
  it('STANDARD (billing.metered_water_slabs) may record readings; STARTER → 402 with both keys', async () => {
    const std = await vendorsWorld('STANDARD');
    const m = await makeMeter(std.sid, { meterCode: code(), scope: 'COMMON' });
    const r = await std.facilityManager.c(
      'post',
      '/utility-readings',
      { readings: [{ meterId: m.id, readingDate: '2026-11-10', readingMilli: 1 }] },
      { headers: idem() },
    );
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    const st = await vendorsWorld('STARTER');
    const x = await st.facilityManager.c('get', '/utility-readings');
    expect([x.status, x.body.code]).toEqual([402, 'FEATURE_NOT_IN_PLAN']);
    expect(x.body.errors[0]).toMatchObject({ alsoUnlockedBy: 'billing.metered_water_slabs' });
    expect(await UtilityMeter.count({ where: { societyId: st.sid } })).toBe(0);
  }, 240_000);
});
