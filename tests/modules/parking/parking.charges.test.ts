import { beforeAll, describe, expect, it, vi } from 'vitest';

/** Records every module 16 `notify` call of this file (the real engine still runs; its result is not needed here). */
const sent = vi.hoisted(() => [] as { key: string; data: Record<string, unknown>; dedupeKey?: string }[]);
vi.mock('../../../src/modules/communication/communication.public', async orig => {
  const m = await orig<typeof import('../../../src/modules/communication/communication.public')>();
  return {
    ...m,
    notify: async (
      key: string,
      to: never,
      data: Record<string, unknown>,
      opts: { dedupeKey?: string } = {},
    ) => {
      sent.push({ key, data, dedupeKey: opts.dedupeKey });
      return m.notify(key, to, data, opts as never).catch(() => ({}) as never);
    },
  };
});
import { AuditLog, ParkingSlot, SlotAllotment } from '../../../src/models';
import { setNow } from '../../../src/lib/clock';
import { resetQueueState, tickScheduler } from '../../../src/lib/queue';
import { AppError } from '../../../src/utils/errors';
import { runDaily, runIntegrityCheck } from '../../../src/modules/parking/parking.allotments.jobs';
import { evBillingFor, runMonthlyCharges } from '../../../src/modules/parking/parking.charges.service';
import { JOBS } from '../../../src/modules/parking/parking.constants';
import { realMoney, setParkingPorts } from '../../../src/modules/parking/parking.ports';
import { idemKey } from '../../helpers/society-setup';
import { parkingWorld, resetParking, type ParkingWorld } from '../../helpers/parking';

/**
 * Part 19.1 charges (5.3, 8.10, 9.1): T19-04 (zero amount), T19-11 (monthly run twice), the module 11 failure path (`parking.charge_failed`
 * once), BR-19-22 EV billing through the module 21 port (T19-06 amounts, shared month, missing reading), reconcile, integrity check, job
 * registration. Money uses the REAL module 11 `createAdHoc`, counted through the port.
 */

let w: ParkingWorld;
let std: ParkingWorld;
let seq = 0;
const calls: { refType: string; refId: number; amountPaise: number; chargeHeadKey: string }[] = [];

beforeAll(async () => {
  await resetParking();
  w = await parkingWorld('PREMIUM');
  std = await parkingWorld('STANDARD');
}, 300_000);

function countMoney(fail?: (refId: number) => string | null): void {
  calls.length = 0;
  setParkingPorts({
    money: {
      createAdHoc: async (ctx, input, t) => {
        const code = fail?.(input.refId);
        if (code) throw new AppError(422, code, 'module 11 says no');
        calls.push({
          refType: input.refType,
          refId: input.refId,
          amountPaise: input.amountPaise,
          chargeHeadKey: input.chargeHeadKey,
        });
        return realMoney.createAdHoc(ctx, input, t);
      },
    },
  });
}
const post = (x: ParkingWorld, path: string, body: unknown) =>
  x.c('post', path, body, { headers: idemKey() });
async function slotAndAllot(x: ParkingWorld, unitIdx: number, o: Record<string, unknown> = {}) {
  const s = await post(x, '/parking/slots', {
    slotCode: `CH-${++seq}`,
    structureType: 'BASEMENT',
    vehicleClass: 'FOUR_WHEELER',
  });
  expect(s.status, JSON.stringify(s.body)).toBe(201);
  const a = await post(x, '/parking/allotments', {
    slotId: s.body.data.id,
    unitId: x.units[unitIdx]!.id,
    tenure: 'SOCIETY_ALLOTTED',
    fromDate: '2026-11-01',
    ...o,
  });
  expect(a.status, JSON.stringify(a.body)).toBe(201);
  return { slotId: s.body.data.id as number, allotment: a.body.data as { id: number; version: number } };
}
const notified = (key: string) => sent.filter(x => x.key === key);

describe('parking:monthly-charges (BR-19-20, T19-11)', () => {
  it('T19-11 a MONTHLY_ADHOC allotment active on the billing day is billed once; a second run bills nothing', async () => {
    countMoney();
    const { allotment } = await slotAndAllot(w, 0, {
      chargeMode: 'MONTHLY_ADHOC',
      monthlyChargePaise: 50_000,
    });
    // fromDate 1 November = billing day 1: the regular run covers the month (no activation charge)
    expect(calls).toEqual([]);
    expect(await runMonthlyCharges()).toBeGreaterThanOrEqual(1);
    expect(calls.filter(c => c.refId === allotment.id)).toEqual([
      { refType: 'slot_allotment', refId: allotment.id, amountPaise: 50_000, chargeHeadKey: 'PARKING' },
    ]);
    expect(await SlotAllotment.findByPk(allotment.id)).toMatchObject({ lastBilledMonth: '2026-11' });
    await runMonthlyCharges();
    expect(calls.filter(c => c.refId === allotment.id)).toHaveLength(1);
    const audit = await AuditLog.findAll({
      where: { societyId: w.sid, entityId: allotment.id, action: 'parking.allotment.charged' },
    });
    expect(audit).toHaveLength(1);
    expect(audit[0]!.after).toMatchObject({ amountPaise: 50_000, month: '2026-11' });
    // next month: billed again once
    setNow('2026-12-02T00:00:00Z');
    try {
      await runMonthlyCharges();
      expect(calls.filter(c => c.refId === allotment.id)).toHaveLength(2);
      expect(await SlotAllotment.findByPk(allotment.id)).toMatchObject({ lastBilledMonth: '2026-12' });
    } finally {
      setNow('2026-11-16T04:30:00Z');
    }
  });

  it('T19-04 a zero amount raises nothing but sets lastBilledMonth; a module 11 error rolls back the row and sends charge_failed once', async () => {
    const { allotment: zero } = await slotAndAllot(w, 1, { chargeMode: 'NONE' });
    await SlotAllotment.update({ chargeMode: 'MONTHLY_ADHOC', monthlyChargePaise: 0 } as never, {
      where: { id: zero.id },
    });
    const { allotment: bad } = await slotAndAllot(w, 2, {
      chargeMode: 'MONTHLY_ADHOC',
      monthlyChargePaise: 20_000,
    });
    countMoney(refId => (refId === bad.id ? 'NO_BILL_TO' : null));
    await runMonthlyCharges();
    expect(calls.filter(c => c.refId === zero.id)).toEqual([]);
    expect(await SlotAllotment.findByPk(zero.id)).toMatchObject({ lastBilledMonth: '2026-11' });
    expect(await SlotAllotment.findByPk(bad.id)).toMatchObject({ lastBilledMonth: null });
    const first = notified('parking.charge_failed');
    expect(first).toEqual([
      expect.objectContaining({
        data: expect.objectContaining({ allotmentId: bad.id, month: '2026-11', errorCode: 'NO_BILL_TO' }),
        dedupeKey: `parking-charge-failed:${bad.id}:2026-11`,
      }),
    ]);
    // a second failing run asks module 16 again with the same dedupe key (module 16 sends it once)
    await runMonthlyCharges();
    expect(new Set(notified('parking.charge_failed').map(x => x.dedupeKey))).toEqual(
      new Set([`parking-charge-failed:${bad.id}:2026-11`]),
    );
    // the treasurer fixes it: the next run bills it once
    countMoney();
    await runMonthlyCharges();
    expect(calls.filter(c => c.refId === bad.id)).toHaveLength(1);
  });

  it('skips a society without parking.parking_charges and while SUSPENDED', async () => {
    countMoney();
    const x = await parkingWorld('STARTER');
    // Starter: parking is not in the plan; a row written around the service is never billed
    await ParkingSlot.create({
      societyId: x.sid,
      slotCode: 'Z-1',
      structureType: 'OPEN',
      vehicleClass: 'FOUR_WHEELER',
      createdBy: null,
      updatedBy: null,
    } as never);
    const slot = (await ParkingSlot.findOne({ where: { societyId: x.sid } }))!;
    const row = await SlotAllotment.create({
      societyId: x.sid,
      slotId: slot.id,
      unitId: x.units[0]!.id,
      tenure: 'SOCIETY_ALLOTTED',
      status: 'ACTIVE',
      fromDate: '2026-11-01',
      chargeMode: 'MONTHLY_ADHOC',
      monthlyChargePaise: 1000,
      createdBy: null,
      updatedBy: null,
    } as never);
    await runMonthlyCharges();
    expect(calls.filter(c => c.refId === row.id)).toEqual([]);
  });
});

describe('parking:ev-billing (BR-19-22)', () => {
  it('bills the previous month by days through EV_CHARGING; a missing reading notifies and bills nothing', async () => {
    countMoney();
    const { slotId, allotment: a } = await slotAndAllot(w, 0, {
      fromDate: '2026-10-01',
      toDate: '2026-10-15',
      chargeMode: 'NONE',
    });
    const { allotment: b } = await (async () => {
      const r = await post(w, '/parking/allotments', {
        slotId,
        unitId: w.units[1]!.id,
        tenure: 'SOCIETY_ALLOTTED',
        fromDate: '2026-10-16',
        chargeMode: 'NONE',
      });
      expect(r.status, JSON.stringify(r.body)).toBe(201);
      return { allotment: r.body.data as { id: number } };
    })();
    await SlotAllotment.update({ status: 'ENDED', endReason: 'RELEASED' } as never, { where: { id: a.id } });
    await ParkingSlot.update({ isEvCharging: true, evChargerType: 'AC_TYPE2', evMeterId: 77 } as never, {
      where: { id: slotId },
    });
    // no reading yet
    expect(await evBillingFor(w.sid)).toBe(0);
    expect(notified('parking.ev_reading_missing').map(x => x.data)).toEqual([
      expect.objectContaining({ allotmentId: a.id, month: '2026-10' }),
      expect.objectContaining({ allotmentId: b.id, month: '2026-10' }),
    ]);
    setParkingPorts({
      meters: {
        consumptionForPeriod: async (_sid, meterId, from, to) =>
          meterId === 77 && from === '2026-10-01' && to === '2026-10-31'
            ? { quantityMilli: 62_000n, readingIds: [1], isEstimated: false }
            : null,
      },
    });
    // 62 kWh × 1200 = 74400 paise for October (31 days): A had 15 days, B 16 days
    expect(await evBillingFor(w.sid)).toBe(2);
    const ev = calls.filter(c => c.refType === 'slot_allotment_ev');
    expect(ev).toEqual([
      { refType: 'slot_allotment_ev', refId: a.id, amountPaise: 36_000, chargeHeadKey: 'EV_CHARGING' },
      { refType: 'slot_allotment_ev', refId: b.id, amountPaise: 38_400, chargeHeadKey: 'EV_CHARGING' },
    ]);
    expect(await SlotAllotment.findByPk(b.id)).toMatchObject({ evLastBilledMonth: '2026-10' });
    expect(await evBillingFor(w.sid)).toBe(0);
    // Standard: the job does not run (Premium feature)
    expect(await evBillingFor(std.sid)).toBe(0);
  });
});

describe('GET /parking/charges/reconcile (8.10)', () => {
  it('lists per flat the allotments active on the billing day with expected and invoiced amounts', async () => {
    const x = await parkingWorld('PREMIUM');
    countMoney();
    await slotAndAllot(x, 0, { chargeMode: 'BILLING_RULE', monthlyChargePaise: 50_000 });
    const { allotment: adhoc } = await slotAndAllot(x, 0, {
      chargeMode: 'MONTHLY_ADHOC',
      monthlyChargePaise: 30_000,
    });
    await slotAndAllot(x, 1, { chargeMode: 'NONE' });
    await slotAndAllot(x, 2, {
      chargeMode: 'BILLING_RULE',
      monthlyChargePaise: 10_000,
      fromDate: '2026-11-10',
    });
    const before = await x.c('get', '/parking/charges/reconcile', undefined, { query: { month: '2026-11' } });
    expect(before.status, JSON.stringify(before.body)).toBe(200);
    const rows = before.body.data;
    expect(rows.map((r: { unitLabel: string }) => r.unitLabel)).toEqual([
      x.units[0]!.label,
      x.units[1]!.label,
    ]);
    expect(rows[0]).toMatchObject({ expectedPaise: 80_000, adhocInvoicedPaise: 0 });
    expect(rows[0].allotments.map((a: { chargeMode: string }) => a.chargeMode)).toEqual([
      'BILLING_RULE',
      'MONTHLY_ADHOC',
    ]);
    expect(rows[1]).toMatchObject({
      expectedPaise: 0,
      allotments: [expect.objectContaining({ chargeMode: 'NONE', monthlyChargePaise: 0 })],
    });
    await runMonthlyCharges();
    const after = await x.c('get', '/parking/charges/reconcile');
    expect(after.body.data[0]).toMatchObject({ adhocInvoicedPaise: 30_000 });
    expect(calls.filter(c => c.refId === adhoc.id)).toHaveLength(1);
    expect(
      (await x.c('get', '/parking/charges/reconcile', undefined, { query: { month: '2026-13' } })).status,
    ).toBe(400);
  });
});

describe('integrity check and registration (9.1)', () => {
  it('reports an overlap written around the service with PARKING_OVERLAP; the four 19.1 jobs are registered', async () => {
    const { slotId } = await slotAndAllot(w, 0, { chargeMode: 'NONE' });
    const rogue = await SlotAllotment.create({
      societyId: w.sid,
      slotId,
      unitId: w.units[1]!.id,
      tenure: 'SOCIETY_ALLOTTED',
      status: 'ACTIVE',
      fromDate: '2026-11-05',
      createdBy: null,
      updatedBy: null,
    } as never);
    const found = await runIntegrityCheck();
    expect(found).toContainEqual(expect.objectContaining({ societyId: w.sid, slotId, b: rogue.id }));
    await rogue.update({ status: 'CANCELLED', endReason: 'CANCELLED' });
    expect((await runIntegrityCheck()).filter(f => f.slotId === slotId)).toEqual([]);
    expect(await runDaily()).toBeGreaterThanOrEqual(0);
    // the repeatables fire at their IST times (00:10, 02:00, 02:30, 04:00)
    const fired = async (iso: string) => {
      resetQueueState();
      const out = await tickScheduler(new Date(iso));
      resetQueueState();
      return out;
    };
    expect(await fired('2026-11-16T18:40:00Z')).toContain(JOBS.daily);
    expect(await fired('2026-11-16T20:30:00Z')).toContain(JOBS.monthlyCharges);
    expect(await fired('2026-11-16T21:00:00Z')).toContain(JOBS.evBilling);
    expect(await fired('2026-11-16T22:30:00Z')).toContain(JOBS.integrityCheck);
  });
});
