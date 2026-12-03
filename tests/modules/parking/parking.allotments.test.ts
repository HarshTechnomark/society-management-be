import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { QueryTypes } from 'sequelize';
import {
  AuditLog,
  InboxItem,
  Notification,
  ParkingWaitlist,
  SlotAllotment,
  Unit,
  sequelize,
} from '../../../src/models';
import { setNow } from '../../../src/lib/clock';
import { dailyFor } from '../../../src/modules/parking/parking.allotments.jobs';
import { lifecycle } from '../../../src/modules/parking/parking.lifecycle';
import { realMoney, setParkingPorts } from '../../../src/modules/parking/parking.ports';
import { AppError } from '../../../src/utils/errors';
import { lockSlot, lockUnit, parkingTx } from '../../../src/modules/parking/parking.shared';
import { createLink } from '../../../src/modules/residents/residents.links.service';
import { systemCtx } from '../../../src/types/context';
import { events } from '../../helpers/auth';
import { idemKey, makeUnit, memberOf } from '../../helpers/society-setup';
import { parkingFile, parkingWorld, resetParking, type ParkingWorld } from '../../helpers/parking';

/**
 * Part 19.1 allotments through the API (8.6 to 8.9, BR-19-10 … BR-19-18): US-19-02, T19-09, T19-10, T19-12, T19-13, T19-14, T19-28 (route half),
 * T19-31 allotment ids, T19-34 (swap / RENTED on Standard), T19-35 (charge ceiling), and the 19.4 seam `lifecycle.createHolderAllotment`.
 * Money goes through the REAL module 11 `createAdHoc` (charge head PARKING of the society).
 */

let w: ParkingWorld; // PREMIUM
let std: ParkingWorld; // STANDARD
let seq = 0;

beforeAll(async () => {
  await resetParking();
  w = await parkingWorld('PREMIUM');
  std = await parkingWorld('STANDARD');
  // BR-19-13: A-101's owner also owns the PARKING_ONLY unit P-001
  await sequelize.transaction(t =>
    createLink(
      systemCtx('test'),
      w.sid,
      {
        residentId: w.owners[0]!.residentId,
        unitId: w.parkingUnit.id,
        relation: 'OWNER',
        fromDate: '2026-01-01',
      } as never,
      t,
      { internal: true, checkFeature: false } as never,
    ),
  );
}, 300_000);
afterEach(() => setNow('2026-11-16T04:30:00Z'));

const post = (x: ParkingWorld, path: string, body: unknown) =>
  x.c('post', path, body, { headers: idemKey() });
const mkSlot = async (x: ParkingWorld, o: Record<string, unknown> = {}) => {
  const r = await post(x, '/parking/slots', {
    slotCode: `AL-${++seq}`,
    structureType: 'BASEMENT',
    vehicleClass: 'FOUR_WHEELER',
    ...o,
  });
  expect(r.status, JSON.stringify(r.body)).toBe(201);
  return r.body.data as { id: number; version: number; slotCode: string };
};
const body = (x: ParkingWorld, slotId: number, unitIdx = 0, o: Record<string, unknown> = {}) => ({
  slotId,
  unitId: x.units[unitIdx]!.id,
  tenure: 'SOCIETY_ALLOTTED',
  fromDate: '2026-11-16',
  chargeMode: 'NONE',
  ...o,
});
const allot = async (x: ParkingWorld, slotId: number, unitIdx = 0, o: Record<string, unknown> = {}) => {
  const r = await post(x, '/parking/allotments', body(x, slotId, unitIdx, o));
  expect(r.status, JSON.stringify(r.body)).toBe(201);
  return r.body.data as { id: number; version: number; status: string; invoices: unknown[] };
};
const err = (r: { status: number; body: { code?: string } }) => [r.status, r.body.code];

describe('POST /parking/allotments (8.7)', () => {
  it('US-19-02 MONTHLY_ADHOC 50000 from 16 November raises one invoice of 25000 now; audit, realtime, notification', async () => {
    const s = await mkSlot(w);
    events.length = 0;
    const r = await post(
      w,
      '/parking/allotments',
      body(w, s.id, 0, { chargeMode: 'MONTHLY_ADHOC', monthlyChargePaise: 50_000 }),
    );
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    expect(r.body.data).toMatchObject({
      slot: { id: s.id, slotCode: s.slotCode, vehicleClass: 'FOUR_WHEELER' },
      unit: { id: w.units[0]!.id, label: w.units[0]!.label },
      tenure: 'SOCIETY_ALLOTTED',
      source: 'ADMIN',
      status: 'ACTIVE',
      fromDate: '2026-11-16',
      toDate: null,
      chargeMode: 'MONTHLY_ADHOC',
      monthlyChargePaise: 50_000,
      lastBilledMonth: '2026-11',
      oneTimeInvoiceId: null,
      version: 2,
    });
    expect(r.body.data.invoices).toEqual([
      { invoiceId: expect.any(Number), invoiceNo: expect.any(String), totalPaise: 25_000 },
    ]);
    const id = r.body.data.id;
    expect(
      await AuditLog.count({
        where: { societyId: w.sid, entityId: id, action: 'parking.allotment.created' },
      }),
    ).toBe(1);
    const charged = await AuditLog.findOne({
      where: { societyId: w.sid, entityId: id, action: 'parking.allotment.charged' },
    });
    expect(charged!.after).toMatchObject({ amountPaise: 25_000, month: '2026-11' });
    expect(events).toContainEqual({
      room: `unit:${w.units[0]!.id}`,
      event: 'parking.changed',
      payload: { unitId: w.units[0]!.id },
    });
    const d = await w.c('get', `/parking/allotments/${id}`);
    expect(d.body.data.invoices).toEqual([
      expect.objectContaining({ invoiceId: r.body.data.invoices[0].invoiceId, totalPaise: 25_000 }),
    ]);
    expect(d.body.data).toMatchObject({ rentals: [], previous: null });
  });

  it('one-time charge raises its own invoice and stores oneTimeInvoiceId; T19-35 a charge of 10000001 is 400', async () => {
    const s = await mkSlot(w);
    const r = await post(w, '/parking/allotments', body(w, s.id, 1, { oneTimeChargePaise: 100_000 }));
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    expect(r.body.data.oneTimeInvoiceId).toBe(r.body.data.invoices[0].invoiceId);
    expect(r.body.data.invoices[0].totalPaise).toBe(100_000);
    const big = await post(w, '/parking/allotments', body(w, s.id, 2, { monthlyChargePaise: 10_000_001 }));
    expect(err(big)).toEqual([400, 'VALIDATION_FAILED']);
    const zero = await post(
      w,
      '/parking/allotments',
      body(w, (await mkSlot(w)).id, 2, { chargeMode: 'MONTHLY_ADHOC', monthlyChargePaise: 0 }),
    );
    expect(err(zero)).toEqual([422, 'CHARGE_INVALID']);
  });

  it('T19-09 ten parallel allotments of one free slot: one 201, nine 409 SLOT_ALREADY_ALLOTTED naming the winner', async () => {
    const buildingId = (await Unit.findByPk(w.units[0]!.id))!.buildingId;
    const flats = [...w.units];
    for (let i = 0; i < 7; i++) flats.push(await makeUnit(w.c, buildingId, `9${i}0`, 9));
    const s = await mkSlot(w);
    const res = await Promise.all(
      flats.map(f =>
        post(w, '/parking/allotments', {
          slotId: s.id,
          unitId: f.id,
          tenure: 'SOCIETY_ALLOTTED',
          fromDate: '2026-11-16',
          chargeMode: 'NONE',
        }),
      ),
    );
    const wins = res.filter(r => r.status === 201);
    expect(wins).toHaveLength(1);
    const losers = res.filter(r => r.status !== 201);
    expect(losers.map(r => r.body.code)).toEqual(Array(9).fill('SLOT_ALREADY_ALLOTTED'));
    expect(losers[0]!.body.errors[0]).toMatchObject({
      unitLabel: wins[0]!.body.data.unit.label,
      fromDate: '2026-11-16',
      toDate: null,
    });
    expect(await SlotAllotment.count({ where: { societyId: w.sid, slotId: s.id } })).toBe(1);
  });

  it('BR-19-10, BR-19-3, BR-19-11, BR-19-18 refusals; back-to-back ranges are allowed', async () => {
    const guest = await mkSlot(w, { slotUsage: 'GUEST', structureType: 'OPEN' });
    expect(err(await post(w, '/parking/allotments', body(w, guest.id)))).toEqual([
      422,
      'SLOT_NOT_ALLOTTABLE',
    ]);
    const oos = await mkSlot(w);
    await w.c('patch', `/parking/slots/${oos.id}`, { version: 1, status: 'OUT_OF_SERVICE' });
    expect(err(await post(w, '/parking/allotments', body(w, oos.id)))).toEqual([422, 'SLOT_OUT_OF_SERVICE']);
    const s = await mkSlot(w);
    const pu = await post(w, '/parking/allotments', { ...body(w, s.id), unitId: w.parkingUnit.id });
    expect(err(pu)).toEqual([422, 'UNIT_NOT_ELIGIBLE']);
    expect(err(await post(w, '/parking/allotments', { ...body(w, s.id), unitId: std.units[0]!.id }))).toEqual(
      [404, 'UNIT_NOT_FOUND'],
    );
    expect(err(await post(w, '/parking/allotments', body(w, 999_999)))).toEqual([404, 'SLOT_NOT_FOUND']);
    const da = await mkSlot(w, { slotUsage: 'DIFFERENTLY_ABLED' });
    expect(err(await post(w, '/parking/allotments', body(w, da.id)))).toEqual([422, 'REASON_REQUIRED']);
    await allot(w, da.id, 0, { reason: 'Wheelchair user in A-101' });
    expect(err(await post(w, '/parking/allotments', body(w, s.id, 0, { fromDate: '2027-11-17' })))).toEqual([
      422,
      'ALLOTMENT_DATES_INVALID',
    ]);
    expect(err(await post(w, '/parking/allotments', body(w, s.id, 0, { toDate: '2026-11-15' })))).toEqual([
      422,
      'ALLOTMENT_DATES_INVALID',
    ]);
    // edge case: one ends 30 November, the next starts 1 December
    await allot(w, s.id, 0, { toDate: '2026-11-30' });
    const next = await allot(w, s.id, 1, { fromDate: '2026-12-01' });
    expect(next.status).toBe('SCHEDULED');
    // BR-19-18: offered to another flat
    const off = await mkSlot(w);
    await ParkingWaitlist.create({
      societyId: w.sid,
      unitId: w.units[2]!.id,
      vehicleClass: 'FOUR_WHEELER',
      priorityGroup: 'NO_SLOT',
      queuedAt: new Date(),
      status: 'OFFERED',
      offeredSlotId: off.id,
      offerSource: 'FIFO',
      offeredAt: new Date(),
      offerExpiresAt: new Date(Date.now() + 86_400_000),
      createdBy: null,
      updatedBy: null,
    } as never);
    expect(err(await post(w, '/parking/allotments', body(w, off.id, 0)))).toEqual([409, 'SLOT_ON_OFFER']);
    // 19.4 seam: the offered flat itself may take it (waitlist accept)
    const seam = await parkingTx(async t => {
      await lockUnit(w.sid, w.units[2]!.id, t);
      await lockSlot(w.sid, off.id, t);
      return lifecycle.createHolderAllotment(
        w.admin,
        {
          slotId: off.id,
          unitId: w.units[2]!.id,
          tenure: 'SOCIETY_ALLOTTED',
          fromDate: '2026-11-16',
          source: 'WAITLIST',
        },
        t,
      );
    });
    expect(seam.allotment).toMatchObject({
      source: 'WAITLIST',
      status: 'ACTIVE',
      unit: { id: w.units[2]!.id },
    });
    expect(seam.invoices).toEqual([]);
  });

  it('T19-14 BR-19-13 OWNED on a PARKING_ONLY slot: owner mismatch is 422; the owner with a document is 201; no document is 422', async () => {
    const s = await mkSlot(w, { unitId: w.parkingUnit.id });
    const mismatch = await post(
      w,
      '/parking/allotments',
      body(w, s.id, 1, { tenure: 'OWNED', documentFileId: parkingFile(w.sid, w.adminId) }),
    );
    expect(err(mismatch)).toEqual([422, 'PARKING_UNIT_OWNER_MISMATCH']);
    expect(err(await post(w, '/parking/allotments', body(w, s.id, 0, { tenure: 'OWNED' })))).toEqual([
      422,
      'DOCUMENT_REQUIRED',
    ]);
    const ok = await allot(w, s.id, 0, { tenure: 'OWNED', documentFileId: parkingFile(w.sid, w.adminId) });
    expect(ok).toMatchObject({ status: 'ACTIVE', chargeMode: 'NONE' });
    const mig = await allot(w, (await mkSlot(w)).id, 1, {
      tenure: 'OWNED',
      source: 'MIGRATION',
      chargeMode: undefined,
    });
    expect(mig).toMatchObject({ source: 'MIGRATION', chargeMode: 'NONE', documentFileId: null });
  });

  it('T19-12 BR-19-14 rentals: outside parent, child of a rental, same flat; a valid rental shows as current.user; Standard is 402', async () => {
    const s = await mkSlot(w);
    const parent = await allot(w, s.id, 0, { toDate: '2026-12-31' });
    const rent = (o: Record<string, unknown>) =>
      post(
        w,
        '/parking/allotments',
        body(w, s.id, 1, { tenure: 'RENTED', parentAllotmentId: parent.id, ...o }),
      );
    expect(err(await rent({ toDate: '2027-01-15' }))).toEqual([422, 'RENTAL_OUTSIDE_PARENT']);
    expect(err(await rent({ toDate: null }))).toEqual([422, 'RENTAL_OUTSIDE_PARENT']);
    expect(
      err(
        await post(
          w,
          '/parking/allotments',
          body(w, s.id, 0, { tenure: 'RENTED', parentAllotmentId: parent.id, toDate: '2026-12-01' }),
        ),
      ),
    ).toEqual([422, 'RENTAL_SAME_UNIT']);
    const child = await rent({ toDate: '2026-12-15' });
    expect(child.status, JSON.stringify(child.body)).toBe(201);
    const grand = await post(
      w,
      '/parking/allotments',
      body(w, s.id, 2, { tenure: 'RENTED', parentAllotmentId: child.body.data.id, toDate: '2026-12-01' }),
    );
    expect(err(grand)).toEqual([422, 'RENTAL_OF_RENTED']);
    const second = await rent({ fromDate: '2026-12-01', toDate: '2026-12-10' });
    expect(err(second)).toEqual([409, 'SLOT_ALREADY_ALLOTTED']);
    const item = (await w.c('get', `/parking/slots/${s.id}`)).body.data;
    expect(item.current).toMatchObject({
      allotmentId: parent.id,
      user: { allotmentId: child.body.data.id, unitLabel: w.units[1]!.label, toDate: '2026-12-15' },
    });
    const d = (await w.c('get', `/parking/allotments/${parent.id}`)).body.data;
    expect(d.rentals.map((x: { id: number }) => x.id)).toEqual([child.body.data.id]);
    // ending the parent ends the rental on the same day (BR-19-14)
    const end = await post(w, `/parking/allotments/${parent.id}/end`, {
      version: parent.version,
      toDate: '2026-11-30',
      endReason: 'RELEASED',
    });
    expect(end.status, JSON.stringify(end.body)).toBe(200);
    expect(end.body.data).toMatchObject({ status: 'ACTIVE', toDate: '2026-11-30', endReason: 'RELEASED' });
    expect(await SlotAllotment.findByPk(child.body.data.id)).toMatchObject({
      toDate: '2026-11-30',
      endReason: 'PARENT_ENDED',
      status: 'ACTIVE',
    });
    const sStd = await mkSlot(std);
    const pStd = await allot(std, sStd.id, 0);
    const rStd = await post(
      std,
      '/parking/allotments',
      body(std, sStd.id, 1, { tenure: 'RENTED', parentAllotmentId: pStd.id }),
    );
    expect(err(rStd)).toEqual([402, 'FEATURE_NOT_IN_PLAN']);
  });
});

describe('PATCH, end, cancel (8.8)', () => {
  it('end with a past date ends now; again is INVALID_STATE; beyond a year is 422; cancel only SCHEDULED', async () => {
    const s = await mkSlot(w);
    const a = await allot(w, s.id, 0, { fromDate: '2026-11-01' });
    expect(
      err(
        await post(w, `/parking/allotments/${a.id}/end`, {
          version: a.version,
          toDate: '2027-12-01',
          endReason: 'RELEASED',
        }),
      ),
    ).toEqual([422, 'ALLOTMENT_DATES_INVALID']);
    expect(
      err(
        await post(w, `/parking/allotments/${a.id}/end`, {
          version: 9,
          toDate: '2026-11-10',
          endReason: 'RELEASED',
        }),
      ),
    ).toEqual([409, 'STALE_VERSION']);
    const e = await post(w, `/parking/allotments/${a.id}/end`, {
      version: a.version,
      toDate: '2026-11-10',
      endReason: 'REVOKED',
      endNote: 'Misuse',
    });
    expect(e.status, JSON.stringify(e.body)).toBe(200);
    expect(e.body.data).toMatchObject({ status: 'ENDED', toDate: '2026-11-10', endReason: 'REVOKED' });
    const again = await post(w, `/parking/allotments/${a.id}/end`, {
      version: e.body.data.version,
      toDate: '2026-11-10',
      endReason: 'RELEASED',
    });
    expect(err(again)).toEqual([409, 'INVALID_STATE']);
    expect(
      err(await post(w, `/parking/allotments/${a.id}/cancel`, { version: e.body.data.version })),
    ).toEqual([409, 'INVALID_STATE']);
    const sch = await allot(w, s.id, 1, { fromDate: '2026-12-01' });
    const c = await post(w, `/parking/allotments/${sch.id}/cancel`, {
      version: sch.version,
      endNote: 'Changed mind',
    });
    expect(c.body.data).toMatchObject({ status: 'CANCELLED', endReason: 'CANCELLED' });
    expect(
      await AuditLog.count({
        where: { societyId: w.sid, entityId: sch.id, action: 'parking.allotment.cancelled' },
      }),
    ).toBe(1);
  });

  it('PATCH: charge fields, stale version, extension re-checks BR-19-12, shortening keeps it open until the job', async () => {
    const s = await mkSlot(w);
    const a = await allot(w, s.id, 0, { toDate: '2026-11-30' });
    await allot(w, s.id, 1, { fromDate: '2026-12-05' });
    expect(
      err(await w.c('patch', `/parking/allotments/${a.id}`, { version: 99, monthlyChargePaise: 1 })),
    ).toEqual([409, 'STALE_VERSION']);
    const bad = await w.c('patch', `/parking/allotments/${a.id}`, {
      version: a.version,
      chargeMode: 'MONTHLY_ADHOC',
      monthlyChargePaise: 0,
    });
    expect(err(bad)).toEqual([422, 'CHARGE_INVALID']);
    const clash = await w.c('patch', `/parking/allotments/${a.id}`, { version: a.version, toDate: null });
    expect(err(clash)).toEqual([409, 'SLOT_ALREADY_ALLOTTED']);
    const ext = await w.c('patch', `/parking/allotments/${a.id}`, {
      version: a.version,
      toDate: '2026-12-04',
      chargeMode: 'BILLING_RULE',
      monthlyChargePaise: 40_000,
    });
    expect(ext.status, JSON.stringify(ext.body)).toBe(200);
    expect(ext.body.data).toMatchObject({
      toDate: '2026-12-04',
      chargeMode: 'BILLING_RULE',
      monthlyChargePaise: 40_000,
      status: 'ACTIVE',
    });
    const sh = await w.c('patch', `/parking/allotments/${a.id}`, {
      version: ext.body.data.version,
      toDate: '2026-11-20',
    });
    expect(sh.body.data).toMatchObject({ toDate: '2026-11-20', status: 'ACTIVE', endReason: null });
    expect(
      await AuditLog.count({
        where: { societyId: w.sid, entityId: a.id, action: 'parking.allotment.updated' },
      }),
    ).toBe(2);
  });
});

describe('POST transfer and swap (8.9, BR-19-16, BR-19-17)', () => {
  it('transfer ends the old on transferDate − 1 and creates the new from transferDate (source TRANSFER, previous chain)', async () => {
    const s = await mkSlot(w);
    const a = await allot(w, s.id, 0, { chargeMode: 'BILLING_RULE', monthlyChargePaise: 30_000 });
    const same = await post(w, `/parking/allotments/${a.id}/transfer`, {
      version: a.version,
      toUnitId: w.units[0]!.id,
      transferDate: '2026-11-20',
    });
    expect(err(same)).toEqual([422, 'UNIT_NOT_ELIGIBLE']);
    const early = await post(w, `/parking/allotments/${a.id}/transfer`, {
      version: a.version,
      toUnitId: w.units[1]!.id,
      transferDate: '2026-11-16',
    });
    expect(err(early)).toEqual([422, 'ALLOTMENT_DATES_INVALID']);
    const r = await post(w, `/parking/allotments/${a.id}/transfer`, {
      version: a.version,
      toUnitId: w.units[1]!.id,
      transferDate: '2026-11-20',
    });
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    expect(r.body.data.ended).toMatchObject({
      id: a.id,
      status: 'ACTIVE',
      toDate: '2026-11-19',
      endReason: 'TRANSFERRED',
    });
    expect(r.body.data.created).toMatchObject({
      unit: { id: w.units[1]!.id },
      status: 'SCHEDULED',
      source: 'TRANSFER',
      fromDate: '2026-11-20',
      chargeMode: 'BILLING_RULE',
      monthlyChargePaise: 30_000,
    });
    const d = (await w.c('get', `/parking/allotments/${r.body.data.created.id}`)).body.data;
    expect(d.previous).toEqual({ id: a.id, unitLabel: w.units[0]!.label });
    expect(
      await AuditLog.count({
        where: { societyId: w.sid, entityId: a.id, action: 'parking.allotment.transferred' },
      }),
    ).toBe(1);
  });

  it('T19-13 swap with one stale version changes nothing; class mismatch, rental and Standard refusals; a valid swap exchanges slots', async () => {
    const s1 = await mkSlot(w);
    const s2 = await mkSlot(w);
    const a = await allot(w, s1.id, 0, { fromDate: '2026-11-01' });
    const b = await allot(w, s2.id, 1, { fromDate: '2026-11-01' });
    const stale = await post(w, '/parking/allotments/swap', {
      a: { allotmentId: a.id, version: a.version },
      b: { allotmentId: b.id, version: b.version + 5 },
      swapDate: '2026-11-20',
    });
    expect(err(stale)).toEqual([409, 'STALE_VERSION']);
    expect(await SlotAllotment.findByPk(a.id)).toMatchObject({
      status: 'ACTIVE',
      toDate: null,
      version: a.version,
    });
    expect(await SlotAllotment.count({ where: { societyId: w.sid, slotId: [s1.id, s2.id] } })).toBe(2);
    const twice = await post(w, '/parking/allotments/swap', {
      a: { allotmentId: a.id, version: 1 },
      b: { allotmentId: a.id, version: 1 },
      swapDate: '2026-11-20',
    });
    expect(twice.status).toBe(400);
    const tw = await mkSlot(w, { vehicleClass: 'TWO_WHEELER', structureType: 'STILT' });
    const c = await allot(w, tw.id, 2, { fromDate: '2026-11-01' });
    const cls = await post(w, '/parking/allotments/swap', {
      a: { allotmentId: a.id, version: a.version },
      b: { allotmentId: c.id, version: c.version },
      swapDate: '2026-11-20',
    });
    expect(err(cls)).toEqual([422, 'SLOT_CLASS_MISMATCH']);
    const r = await post(w, '/parking/allotments/swap', {
      a: { allotmentId: a.id, version: a.version },
      b: { allotmentId: b.id, version: b.version },
      swapDate: '2026-11-16',
    });
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    expect(
      r.body.data.ended.map((x: { status: string; endReason: string; toDate: string }) => [
        x.status,
        x.endReason,
        x.toDate,
      ]),
    ).toEqual([
      ['ENDED', 'SWAPPED', '2026-11-15'],
      ['ENDED', 'SWAPPED', '2026-11-15'],
    ]);
    expect(
      r.body.data.created.map((x: { unit: { id: number }; slot: { id: number }; source: string }) => [
        x.unit.id,
        x.slot.id,
        x.source,
      ]),
    ).toEqual([
      [w.units[0]!.id, s2.id, 'SWAP'],
      [w.units[1]!.id, s1.id, 'SWAP'],
    ]);
    // a holder with an open rental cannot be swapped
    const p = r.body.data.created[0];
    await allot(w, s2.id, 2, { tenure: 'RENTED', parentAllotmentId: p.id, toDate: '2026-12-01' });
    const q = r.body.data.created[1];
    const withRental = await post(w, '/parking/allotments/swap', {
      a: { allotmentId: p.id, version: p.version },
      b: { allotmentId: q.id, version: q.version },
      swapDate: '2026-11-20',
    });
    expect(err(withRental)).toEqual([409, 'ALLOTMENT_HAS_RENTAL']);
    const sStd = await post(std, '/parking/allotments/swap', {
      a: { allotmentId: 1, version: 1 },
      b: { allotmentId: 2, version: 1 },
      swapDate: '2026-11-20',
    });
    expect(err(sStd)).toEqual([402, 'FEATURE_NOT_IN_PLAN']);
  });
});

describe('jobs and guards', () => {
  it('T19-10 SCHEDULED for tomorrow becomes ACTIVE in the next day’s parking:daily (audit activated); a clash stays SCHEDULED; expiry ends', async () => {
    const s = await mkSlot(w);
    const a = await allot(w, s.id, 0, { fromDate: '2026-11-17' });
    expect(a.status).toBe('SCHEDULED');
    const s2 = await mkSlot(w);
    const ok = await allot(w, s2.id, 1, { fromDate: '2026-11-01', toDate: '2026-11-16' });
    // a clashing row written around the service (should never exist): the job must not activate on top of it
    const s3 = await mkSlot(w);
    await allot(w, s3.id, 2, { fromDate: '2026-11-01' });
    const rogue = await SlotAllotment.create({
      societyId: w.sid,
      slotId: s3.id,
      unitId: w.units[0]!.id,
      tenure: 'SOCIETY_ALLOTTED',
      status: 'SCHEDULED',
      fromDate: '2026-11-17',
      createdBy: null,
      updatedBy: null,
    } as never);
    setNow('2026-11-17T00:40:00Z'); // 06:10 IST on 17 November
    const out = await dailyFor(w.sid);
    expect(out.activated).toBeGreaterThanOrEqual(1);
    expect(out.conflicts).toBeGreaterThanOrEqual(1);
    expect(await SlotAllotment.findByPk(a.id)).toMatchObject({ status: 'ACTIVE' });
    expect(await SlotAllotment.findByPk(rogue.id)).toMatchObject({ status: 'SCHEDULED' });
    expect(await SlotAllotment.findByPk(ok.id)).toMatchObject({ status: 'ENDED', endReason: 'EXPIRED' });
    expect(
      await AuditLog.count({
        where: { societyId: w.sid, entityId: a.id, action: 'parking.allotment.activated' },
      }),
    ).toBe(1);
    const again = await dailyFor(w.sid);
    expect(again.activated).toBe(0);
    expect(
      await AuditLog.count({
        where: { societyId: w.sid, entityId: a.id, action: 'parking.allotment.activated' },
      }),
    ).toBe(1);
    await rogue.update({ status: 'CANCELLED', endReason: 'CANCELLED' });
  });

  it('T19-28 route half: a flat with an ACTIVE allotment cannot be archived; with only an ENDED one it can', async () => {
    const buildingId = (await Unit.findByPk(w.units[0]!.id))!.buildingId;
    const flat = await makeUnit(w.c, buildingId, '801', 8);
    const s = await mkSlot(w);
    const r = await post(w, '/parking/allotments', {
      slotId: s.id,
      unitId: flat.id,
      tenure: 'SOCIETY_ALLOTTED',
      fromDate: '2026-11-01',
      chargeMode: 'NONE',
    });
    expect(r.status).toBe(201);
    const blocked = await post(w, `/units/${flat.id}/archive`, {
      version: flat.version,
      reason: 'Merged flats',
    });
    expect(err(blocked)).toEqual([409, 'UNIT_ARCHIVE_BLOCKED']);
    expect(blocked.body.errors).toContainEqual(
      expect.objectContaining({ message: 'UNIT_HAS_PARKING', module: 'parking' }),
    );
    await post(w, `/parking/allotments/${r.body.data.id}/end`, {
      version: r.body.data.version,
      toDate: '2026-11-10',
      endReason: 'RELEASED',
    });
    const v = (await Unit.findByPk(flat.id))!.version;
    const ok = await post(w, `/units/${flat.id}/archive`, { version: v, reason: 'Merged flats' });
    expect(ok.status, JSON.stringify(ok.body)).toBe(200);
  });

  it('T19-31 another society’s allotment id is 404 ALLOTMENT_NOT_FOUND on every allotment route; list filters', async () => {
    const fs = await mkSlot(std);
    const fa = await allot(std, fs.id, 0);
    const id = fa.id;
    const calls = [
      w.c('get', `/parking/allotments/${id}`),
      w.c('patch', `/parking/allotments/${id}`, { version: 1, reason: 'Some reason' }),
      post(w, `/parking/allotments/${id}/end`, { version: 1, toDate: '2026-11-20', endReason: 'RELEASED' }),
      post(w, `/parking/allotments/${id}/cancel`, { version: 1 }),
      post(w, `/parking/allotments/${id}/transfer`, {
        version: 1,
        toUnitId: w.units[1]!.id,
        transferDate: '2026-11-20',
      }),
    ];
    for (const r of await Promise.all(calls)) expect(err(r)).toEqual([404, 'ALLOTMENT_NOT_FOUND']);
    const list = await w.c('get', '/parking/allotments', undefined, {
      query: {
        unitId: String(w.units[0]!.id),
        status: 'ACTIVE,SCHEDULED',
        sortBy: 'slotCode',
        sortOrder: 'asc',
      },
    });
    expect(list.status, JSON.stringify(list.body)).toBe(200);
    expect(list.body.data.every((x: { unit: { id: number } }) => x.unit.id === w.units[0]!.id)).toBe(true);
    expect(list.body.data.length).toBeGreaterThan(0);
    expect(list.body.pagination.total).toBe(list.body.data.length);
    const ended = await w.c('get', '/parking/allotments', undefined, {
      query: { status: 'ENDED', tenure: 'SOCIETY_ALLOTTED' },
    });
    expect(ended.body.data.every((x: { status: string }) => x.status === 'ENDED')).toBe(true);
    expect((await w.c('get', '/parking/allotments', undefined, { query: { status: 'NOPE' } })).status).toBe(
      400,
    );
  });
});

describe('gap tests: T19-33, BR-19-21 rollback, BR-19-14 / 16 rentals, §10 notifications, BR-19-52, BR-19-61', () => {
  /** Rows of one template for one allotment: in-app (`inbox_items`) plus external channels (`notifications`). */
  const sent = async (templateKey: string, sourceId: number, userId?: number) => {
    const where = { societyId: w.sid, templateKey, sourceId, ...(userId ? { userId } : {}) };
    return (await InboxItem.count({ where })) + (await Notification.count({ where }));
  };

  it('T19-33 the default Accountant role gets 403 PERMISSION_DENIED on POST /parking/allotments and writes nothing', async () => {
    const s = await mkSlot(w);
    const acc = await memberOf(w.society, 'accountant');
    const r = await acc.c('post', '/parking/allotments', body(w, s.id), { headers: idemKey() });
    expect(err(r)).toEqual([403, 'PERMISSION_DENIED']);
    expect(await SlotAllotment.count({ where: { societyId: w.sid, slotId: s.id } })).toBe(0);
  });

  it('BR-19-21 a module 11 refusal (CHARGE_HEAD_NOT_FOUND, CHARGE_HEAD_ARCHIVED, NO_BILL_TO) rolls the allotment back', async () => {
    const refusals: [number, string][] = [
      [404, 'CHARGE_HEAD_NOT_FOUND'],
      [422, 'CHARGE_HEAD_ARCHIVED'],
      [422, 'NO_BILL_TO'],
    ];
    try {
      for (const [status, code] of refusals) {
        // activation charge refused
        setParkingPorts({
          money: {
            createAdHoc: async () => {
              throw new AppError(status, code, 'module 11 says no');
            },
          },
        });
        const s = await mkSlot(w);
        const before = await AuditLog.count({
          where: { societyId: w.sid, action: 'parking.allotment.created' },
        });
        events.length = 0;
        const r = await post(
          w,
          '/parking/allotments',
          body(w, s.id, 0, { chargeMode: 'MONTHLY_ADHOC', monthlyChargePaise: 50_000 }),
        );
        expect(err(r), code).toEqual([status, code]);
        expect(await SlotAllotment.count({ where: { societyId: w.sid, slotId: s.id } })).toBe(0);
        expect(
          await AuditLog.count({ where: { societyId: w.sid, action: 'parking.allotment.created' } }),
        ).toBe(before);
        expect(events.filter(e => String(e.event).startsWith('parking.'))).toEqual([]);
        // the activation charge passes, the one-time charge is refused: both roll back
        let n = 0;
        setParkingPorts({
          money: {
            createAdHoc: async (ctx, input, t) => {
              if (++n === 2) throw new AppError(status, code, 'module 11 says no');
              return realMoney.createAdHoc(ctx, input, t);
            },
          },
        });
        const r2 = await post(
          w,
          '/parking/allotments',
          body(w, s.id, 0, {
            chargeMode: 'MONTHLY_ADHOC',
            monthlyChargePaise: 50_000,
            oneTimeChargePaise: 10_000,
          }),
        );
        expect(err(r2), `${code} one-time`).toEqual([status, code]);
        expect(n).toBe(2);
        expect(await SlotAllotment.count({ where: { societyId: w.sid, slotId: s.id } })).toBe(0);
        expect(
          await sequelize.query(
            `SELECT id FROM invoices WHERE societyId = ? AND refType = 'slot_allotment' AND refId NOT IN (SELECT id FROM slot_allotments)`,
            {
              replacements: [w.sid],
              type: QueryTypes.SELECT,
            },
          ),
        ).toEqual([]);
      }
    } finally {
      setParkingPorts();
    }
  });

  it('BR-19-14 cancelling a SCHEDULED parent cancels its open rental with PARENT_ENDED', async () => {
    const s = await mkSlot(w);
    const parent = await allot(w, s.id, 0, { fromDate: '2026-12-01', toDate: '2026-12-31' });
    expect(parent.status).toBe('SCHEDULED');
    const child = await allot(w, s.id, 1, {
      tenure: 'RENTED',
      parentAllotmentId: parent.id,
      fromDate: '2026-12-05',
      toDate: '2026-12-20',
    });
    const c = await post(w, `/parking/allotments/${parent.id}/cancel`, { version: parent.version });
    expect(c.status, JSON.stringify(c.body)).toBe(200);
    expect(await SlotAllotment.findByPk(child.id)).toMatchObject({
      status: 'CANCELLED',
      endReason: 'PARENT_ENDED',
    });
    expect(
      await AuditLog.count({
        where: {
          societyId: w.sid,
          entityId: child.id,
          action: 'parking.allotment.cancelled',
          reason: 'PARENT_ENDED',
        },
      }),
    ).toBe(1);
  });

  it('BR-19-16 transferring a parent ends its open rental on transferDate − 1 with PARENT_ENDED; both flats are told', async () => {
    const s = await mkSlot(w);
    const parent = await allot(w, s.id, 0, { fromDate: '2026-11-01' });
    const child = await allot(w, s.id, 1, {
      tenure: 'RENTED',
      parentAllotmentId: parent.id,
      toDate: '2026-12-15',
    });
    const r = await post(w, `/parking/allotments/${parent.id}/transfer`, {
      version: parent.version,
      toUnitId: w.units[2]!.id,
      transferDate: '2026-11-20',
    });
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    expect(await SlotAllotment.findByPk(child.id)).toMatchObject({
      status: 'ACTIVE',
      toDate: '2026-11-19',
      endReason: 'PARENT_ENDED',
    });
    await vi.waitFor(
      async () => expect(await sent('parking.allotment_ended', parent.id)).toBeGreaterThan(0),
      { timeout: 30_000, interval: 100 },
    );
    await vi.waitFor(async () => expect(await sent('parking.allotment_ended', child.id)).toBeGreaterThan(0), {
      timeout: 30_000,
      interval: 100,
    });
    await vi.waitFor(
      async () => expect(await sent('parking.allotment_created', r.body.data.created.id)).toBeGreaterThan(0),
      { timeout: 30_000, interval: 100 },
    );
    // the rental ends with the job on 20 November
    setNow('2026-11-20T00:40:00Z');
    await dailyFor(w.sid);
    expect(await SlotAllotment.findByPk(child.id)).toMatchObject({
      status: 'ENDED',
      endReason: 'PARENT_ENDED',
    });
  });

  it('§10 allotment_created on create, allotment_ended on end and on the daily expiry (once), allotment_conflict to admins', async () => {
    const s = await mkSlot(w);
    const a = await allot(w, s.id, 0, { fromDate: '2026-11-01', toDate: '2026-11-17' });
    await vi.waitFor(async () => expect(await sent('parking.allotment_created', a.id)).toBeGreaterThan(0), {
      timeout: 30_000,
      interval: 100,
    });
    await vi.waitFor(
      async () =>
        expect(await sent('parking.allotment_created', a.id, w.owners[0]!.userId)).toBeGreaterThan(0),
      { timeout: 30_000, interval: 100 },
    );
    expect(await sent('parking.allotment_ended', a.id)).toBe(0);
    // the daily job expires it on 18 November and tells the flat once, also when the run is repeated
    setNow('2026-11-18T00:40:00Z');
    await dailyFor(w.sid);
    expect(await SlotAllotment.findByPk(a.id)).toMatchObject({ status: 'ENDED', endReason: 'EXPIRED' });
    await vi.waitFor(async () => expect(await sent('parking.allotment_ended', a.id)).toBeGreaterThan(0), {
      timeout: 30_000,
      interval: 100,
    });
    const once = await sent('parking.allotment_ended', a.id);
    expect(once).toBeGreaterThan(0);
    await SlotAllotment.update({ status: 'ACTIVE', endReason: null }, { where: { id: a.id } });
    await dailyFor(w.sid); // a retried run (the row put back as if the first commit was lost after notify)
    expect(await sent('parking.allotment_ended', a.id)).toBe(once);
    setNow('2026-11-16T04:30:00Z');
    // ended by a route: told once by the route
    const s2 = await mkSlot(w);
    const b = await allot(w, s2.id, 1, { fromDate: '2026-11-01' });
    const e = await post(w, `/parking/allotments/${b.id}/end`, {
      version: b.version,
      toDate: '2026-11-10',
      endReason: 'RELEASED',
    });
    expect(e.status).toBe(200);
    await vi.waitFor(async () => expect(await sent('parking.allotment_ended', b.id)).toBeGreaterThan(0), {
      timeout: 30_000,
      interval: 100,
    });
    // a clash the daily job cannot activate: admins with parking.slots.edit are told
    const s3 = await mkSlot(w);
    await allot(w, s3.id, 2, { fromDate: '2026-11-01' });
    const rogue = await SlotAllotment.create({
      societyId: w.sid,
      slotId: s3.id,
      unitId: w.units[1]!.id,
      tenure: 'SOCIETY_ALLOTTED',
      status: 'SCHEDULED',
      fromDate: '2026-11-16',
      createdBy: null,
      updatedBy: null,
    } as never);
    await dailyFor(w.sid);
    await vi.waitFor(
      async () => expect(await sent('parking.allotment_conflict', rogue.id, w.adminId)).toBeGreaterThan(0),
      { timeout: 30_000, interval: 100 },
    );
    await rogue.update({ status: 'CANCELLED', endReason: 'CANCELLED' });
  });

  it('BR-19-52 a WAITING entry moves NO_SLOT → ADDITIONAL when an allotment starts (route and daily job) and back when it ends', async () => {
    const buildingId = (await Unit.findByPk(w.units[0]!.id))!.buildingId;
    const flat = await makeUnit(w.c, buildingId, '702', 7);
    const e = await ParkingWaitlist.create({
      societyId: w.sid,
      unitId: flat.id,
      vehicleClass: 'FOUR_WHEELER',
      priorityGroup: 'NO_SLOT',
      queuedAt: new Date(),
      createdBy: null,
      updatedBy: null,
    } as never);
    const group = async () => (await ParkingWaitlist.findByPk(e.id))!.priorityGroup;
    const s = await mkSlot(w);
    const r = await post(w, '/parking/allotments', {
      slotId: s.id,
      unitId: flat.id,
      tenure: 'SOCIETY_ALLOTTED',
      fromDate: '2026-11-01',
      chargeMode: 'NONE',
    });
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    expect(await group()).toBe('ADDITIONAL');
    const end = await post(w, `/parking/allotments/${r.body.data.id}/end`, {
      version: r.body.data.version,
      toDate: '2026-11-10',
      endReason: 'RELEASED',
    });
    expect(end.status).toBe(200);
    expect(await group()).toBe('NO_SLOT');
    // a SCHEDULED allotment changes nothing until the daily job starts it
    const later = await post(w, '/parking/allotments', {
      slotId: s.id,
      unitId: flat.id,
      tenure: 'SOCIETY_ALLOTTED',
      fromDate: '2026-11-17',
      toDate: '2026-11-17',
      chargeMode: 'NONE',
    });
    expect(later.body.data.status).toBe('SCHEDULED');
    expect(await group()).toBe('NO_SLOT');
    setNow('2026-11-17T00:40:00Z');
    await dailyFor(w.sid);
    expect(await group()).toBe('ADDITIONAL');
    // and the expiry on the 18th moves it back
    setNow('2026-11-18T00:40:00Z');
    await dailyFor(w.sid);
    expect(await group()).toBe('NO_SLOT');
    await e.destroy();
  });

  it('BR-19-61 allotment writes and the daily job send parking.vehicles.changed (once per commit) to the gate room', async () => {
    const gate = () =>
      events.filter(e => e.room === `society:${w.sid}:gate` && e.event === 'parking.vehicles.changed');
    const s = await mkSlot(w);
    events.length = 0;
    const a = await allot(w, s.id, 1, { fromDate: '2026-11-17', toDate: '2026-11-17' });
    expect(gate()).toHaveLength(1);
    expect(gate()[0]!.payload).toEqual({ changedAt: expect.any(String) });
    events.length = 0;
    setNow('2026-11-17T00:40:00Z');
    await dailyFor(w.sid);
    expect(gate().length).toBeGreaterThanOrEqual(1);
    events.length = 0;
    setNow('2026-11-18T00:40:00Z');
    await dailyFor(w.sid);
    expect(await SlotAllotment.findByPk(a.id)).toMatchObject({ status: 'ENDED' });
    expect(gate().length).toBeGreaterThanOrEqual(1);
    setNow('2026-11-16T04:30:00Z');
    const s2 = await mkSlot(w);
    const b = await allot(w, s2.id, 1, { fromDate: '2026-11-01' });
    events.length = 0;
    const t = await post(w, `/parking/allotments/${b.id}/transfer`, {
      version: b.version,
      toUnitId: w.units[2]!.id,
      transferDate: '2026-11-20',
    });
    expect(t.status).toBe(201);
    expect(gate()).toHaveLength(1); // one event for the transfer's end + create
    const sch = await allot(w, (await mkSlot(w)).id, 0, { fromDate: '2026-12-01' });
    events.length = 0;
    await post(w, `/parking/allotments/${sch.id}/cancel`, { version: sch.version });
    expect(gate()).toHaveLength(1);
  });
});
