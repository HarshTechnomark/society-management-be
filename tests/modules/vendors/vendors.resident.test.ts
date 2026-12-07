import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { Unit, closeDb } from '../../../src/models';
import { setNow } from '../../../src/lib/clock';
import { rawUnits } from '../../helpers/society-setup';
import { makeMeter, makeReading, resetVendors, vendorsWorld, type VendorsWorld } from '../../helpers/vendors';

afterAll(closeDb);

/** Part 21.5 resident consumption view (8.9.6): own flat only, APPROVED by month, anonymous median with ≥ 10 flats, plan gate. */
let w: VendorsWorld;
beforeAll(async () => {
  await resetVendors();
  w = await vendorsWorld('PREMIUM');
}, 300_000);
beforeEach(() => setNow('2026-11-16T04:30:00Z'));

const get = (q: Record<string, unknown>) =>
  w.owner.c('get', '/me/utility-readings', undefined, {
    query: Object.fromEntries(Object.entries(q).map(([k, v]) => [k, String(v)])),
  });

describe('GET /me/utility-readings', () => {
  it('own flat: APPROVED consumption by month (window of `months`), estimated flag, no median below 10 flats', async () => {
    const m = await makeMeter(w.sid, { meterCode: 'RES-W1', unitId: w.owner.unitId, isBillable: true });
    for (const [d, c, st] of [
      ['2026-05-31', 9_999, 'APPROVED'],
      ['2026-09-30', 17_000, 'APPROVED'],
      ['2026-10-15', 8_000, 'APPROVED'],
      ['2026-10-31', 10_400, 'APPROVED'],
      ['2026-11-10', 5_000, 'RECORDED'],
    ] as const)
      await makeReading(w.sid, m.id, { readingDate: d, consumptionMilli: c, status: st });
    const est = await makeReading(w.sid, m.id, {
      readingDate: '2026-09-15',
      consumptionMilli: 250,
      status: 'APPROVED',
    });
    await est.update({ readingType: 'ESTIMATED' });
    const r = await get({ unitId: w.owner.unitId });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body.data).toEqual({
      unit: { id: w.owner.unitId, label: w.units[0]!.label },
      meterType: 'WATER',
      uom: 'KL',
      hasBillableMeter: true,
      months: [
        { month: '2026-09', consumptionMilli: 17_250, isEstimated: true },
        { month: '2026-10', consumptionMilli: 18_400, isEstimated: false },
      ],
      societyMedianMilli: null,
    });
    const long = await get({ unitId: w.owner.unitId, months: 7 });
    expect(long.body.data.months.map((x: any) => x.month)).toEqual(['2026-05', '2026-09', '2026-10']);
    const elec = await get({ unitId: w.owner.unitId, meterType: 'ELECTRICITY' });
    expect(elec.body.data).toMatchObject({
      meterType: 'ELECTRICITY',
      uom: 'KWH',
      hasBillableMeter: false,
      months: [],
      societyMedianMilli: null,
    });
  });

  it('median of billable flats for the latest month once 10 flats have readings; never other flats’ values', async () => {
    const a = (await Unit.findByPk(w.units[0]!.id))!;
    await rawUnits(w.sid, a.buildingId, 'A', 10);
    const extra = await Unit.findAll({
      where: { societyId: w.sid, unitNumber: Array.from({ length: 10 }, (_, i) => `R${100 + i}`) },
    });
    for (const [i, u] of extra.entries()) {
      const m = await makeMeter(w.sid, { meterCode: `MED-${i}`, unitId: u.id, isBillable: true });
      await makeReading(w.sid, m.id, {
        readingDate: '2026-10-31',
        consumptionMilli: 10_000 + i * 1_000,
        status: 'APPROVED',
      });
    }
    const r = await get({ unitId: w.owner.unitId });
    // 11 flats in 2026-10: 10,000 … 19,000 and the owner's 18,400 → median is the 6th value = 15,000
    expect(r.body.data.societyMedianMilli).toBe(15_000);
    expect(JSON.stringify(r.body.data)).not.toContain('MED-');
  });

  it('a flat that is not the caller’s → 404 UNIT_NOT_FOUND; missing unitId → 400', async () => {
    const r = await get({ unitId: w.units[1]!.id });
    expect([r.status, r.body.code]).toEqual([404, 'UNIT_NOT_FOUND']);
    const v = await get({});
    expect(v.status).toBe(400);
  });

  it('STANDARD lacks assets.resident_consumption_view → 402', async () => {
    const std = await vendorsWorld('STANDARD');
    const r = await std.owner.c('get', '/me/utility-readings', undefined, {
      query: { unitId: String(std.owner.unitId) },
    });
    expect([r.status, r.body.code]).toEqual([402, 'FEATURE_NOT_IN_PLAN']);
  }, 240_000);
});
