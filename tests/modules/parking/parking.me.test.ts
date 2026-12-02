import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { LocationNode, ParkingSlot, ParkingWaitlist, SlotAllotment, closeDb } from '../../../src/models';
import { idem } from '../../helpers/access';
import { parkingWorld, resetParking, type ParkingWorld } from '../../helpers/parking';

afterAll(closeDb);

describe('8.18 GET /me/parking', () => {
  let w: ParkingWorld;
  beforeEach(async () => {
    await resetParking();
    w = await parkingWorld('PREMIUM');
  }, 180_000);

  it('composes slots, vehicles with stickers, limits, waitlist, guest bookings and open violations per flat', async () => {
    const u = w.units[0]!;
    const slot = await ParkingSlot.create({
      societyId: w.sid,
      slotCode: 'B1-045',
      structureType: 'BASEMENT',
      vehicleClass: 'FOUR_WHEELER',
      locationNodeId: w.basementNodeId,
      createdBy: null,
      updatedBy: null,
    } as never);
    const a = await SlotAllotment.create({
      societyId: w.sid,
      slotId: slot.id,
      unitId: u.id,
      tenure: 'SOCIETY_ALLOTTED',
      status: 'ACTIVE',
      fromDate: '2026-11-16',
      chargeMode: 'MONTHLY_ADHOC',
      monthlyChargePaise: 50000,
      createdBy: null,
      updatedBy: null,
    } as never);
    // an ended allotment is not shown
    await SlotAllotment.create({
      societyId: w.sid,
      slotId: slot.id,
      unitId: u.id,
      tenure: 'SOCIETY_ALLOTTED',
      status: 'ENDED',
      endReason: 'RELEASED',
      fromDate: '2026-01-01',
      toDate: '2026-10-31',
      createdBy: null,
      updatedBy: null,
    } as never);
    const car = await w.c(
      'post',
      '/vehicles',
      { unitId: u.id, regNo: 'MH 12 AB 1234', vehicleClass: 'FOUR_WHEELER', insuranceValidTo: '2027-03-10' },
      { headers: idem() },
    );
    const st = await w.c('post', '/parking/stickers', { vehicleId: car.body.data.id }, { headers: idem() });
    await ParkingWaitlist.create({
      societyId: w.sid,
      unitId: u.id,
      vehicleClass: 'TWO_WHEELER',
      priorityGroup: 'NO_SLOT',
      status: 'WAITING',
      queuedAt: new Date('2026-11-01T00:00:00Z'),
      createdBy: null,
      updatedBy: null,
    } as never);
    const node = (await LocationNode.findByPk(w.basementNodeId))!;
    const r = await w.owners[0]!.c('get', '/me/parking');
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body.data.units).toHaveLength(1);
    const unit = r.body.data.units[0];
    expect(unit).toMatchObject({
      unitId: u.id,
      unitLabel: u.label,
      slots: [
        {
          allotmentId: a.id,
          slotId: a.slotId, // README deviation: lets a resident report "my slot" with slotId (BR-19-42 merge)
          slotCode: 'B1-045',
          tenure: 'SOCIETY_ALLOTTED',
          fromDate: '2026-11-16',
          toDate: null,
          location: expect.stringContaining(node.name),
          isEvCharging: false,
          monthlyChargePaise: 50000,
        },
      ],
      vehicles: [
        {
          id: car.body.data.id,
          regNoDisplay: 'MH 12 AB 1234',
          vehicleClass: 'FOUR_WHEELER',
          status: 'ACTIVE',
          insuranceValidTo: '2027-03-10',
          stickers: [st.body.data.stickerNo],
          version: car.body.data.version,
        },
      ],
      limits: { FOUR_WHEELER: { limit: 2, current: 1 }, TWO_WHEELER: { limit: 3, current: 0 } },
      guestBookings: [],
      openViolationsAgainstUnit: 0,
    });
    expect(unit.waitlist).toHaveLength(1);
    expect(unit.waitlist[0]).toMatchObject({
      vehicleClass: 'TWO_WHEELER',
      status: 'WAITING',
      queuePosition: 1,
    });
    // only the caller's flats: another flat id is 404 UNIT_NOT_FOUND; unitId filter works
    const other = await w.owners[0]!.c('get', '/me/parking', undefined, {
      query: { unitId: String(w.units[1]!.id) },
    });
    expect([other.status, other.body.code]).toEqual([404, 'UNIT_NOT_FOUND']);
    const mine = await w.owners[0]!.c('get', '/me/parking', undefined, { query: { unitId: String(u.id) } });
    expect(mine.body.data.units.map((x: any) => x.unitId)).toEqual([u.id]);
    // the tenant of A-102 sees A-102 only, without A-101's car
    const t = await w.tenantA102.c('get', '/me/parking');
    expect(t.body.data.units.map((x: any) => [x.unitId, x.vehicles.length])).toEqual([[w.units[1]!.id, 0]]);
  });
});
