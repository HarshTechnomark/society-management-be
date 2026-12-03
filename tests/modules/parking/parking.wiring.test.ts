import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { QueryTypes, type Transaction } from 'sequelize';
import {
  ParkingSlot,
  ParkingViolation,
  ParkingWaitlist,
  SlotAllotment,
  Unit,
  UnitResident,
  Vehicle,
  VehicleSticker,
  closeDb,
  sequelize,
} from '../../../src/models';
import { codeDefinitions } from '../../../src/modules/communication/communication.public';
import { exportProviders } from '../../../src/modules/societies/societies.exports';
import { residentPorts } from '../../../src/modules/residents/residents.ports';
import {
  ERR,
  NOTIFY,
  PARKING_QUEUE,
  VIOLATION_STATUSES,
  type ViolationStatus,
} from '../../../src/modules/parking/parking.constants';
import { violationTextVars } from '../../../src/modules/parking/parking.notify.templates';
import { renderText } from '../../../src/modules/communication/communication.render';
import { exportRow, PARKING_TABLES } from '../../../src/modules/parking/parking.exports';
import { parkingUnitGuard } from '../../../src/modules/parking/parking.hooks';
import { lifecycle } from '../../../src/modules/parking/parking.lifecycle';
import { parkingPortCalls, parkingPorts } from '../../../src/modules/parking/parking.ports';
import { guestParking, parking, parkingReports, vehicles } from '../../../src/modules/parking/parking.public';
import { purgeParking } from '../../../src/modules/parking/parking.purge';
import { seedSlotsFor } from '../../../src/modules/parking/parking.seed';
import { seedVehiclesFor } from '../../../src/modules/parking/parking.vehicles.seed';
import { residentUser } from '../../helpers/residents';
import {
  assertSlotFree,
  holdsSlotOfClass,
  lockAllotment,
  lockSlot,
  lockSlots,
  parkingSettings,
  parkingTx,
  recomputePriorityGroups,
  registeredVehicleCount,
  touchReports,
} from '../../../src/modules/parking/parking.shared';
import { parkingFile, parkingWorld, pcount, resetParking, type ParkingWorld } from '../../helpers/parking';
import { idem } from '../../helpers/access';
import { makeUnit } from '../../helpers/society-setup';

afterAll(closeDb);

/** Raw rows for the constraint checks (the parts insert through the services). */
const slot = (sid: number, slotCode: string, o: Partial<Record<string, unknown>> = {}) =>
  ParkingSlot.create({
    societyId: sid,
    slotCode,
    structureType: 'BASEMENT',
    vehicleClass: 'FOUR_WHEELER',
    createdBy: null,
    updatedBy: null,
    ...o,
  } as never);
const allot = (
  sid: number,
  slotId: number,
  unitId: number | null,
  o: Partial<Record<string, unknown>> = {},
) =>
  SlotAllotment.create({
    societyId: sid,
    slotId,
    unitId,
    tenure: 'SOCIETY_ALLOTTED',
    status: 'ACTIVE',
    fromDate: '2026-11-01',
    createdBy: null,
    updatedBy: null,
    ...o,
  } as never);
const vehicle = (sid: number, unitId: number, regNo: string, o: Partial<Record<string, unknown>> = {}) =>
  Vehicle.create({
    societyId: sid,
    unitId,
    regNo,
    regNoDisplay: regNo,
    plateFormat: 'STANDARD',
    vehicleClass: 'FOUR_WHEELER',
    status: 'ACTIVE',
    createdBy: null,
    updatedBy: null,
    ...o,
  } as never);
const sticker = (sid: number, v: Vehicle, stickerNo: string, o: Partial<Record<string, unknown>> = {}) =>
  VehicleSticker.create({
    societyId: sid,
    vehicleId: v.id,
    unitId: v.unitId,
    stickerNo,
    issuedOn: '2026-11-02',
    createdBy: null,
    updatedBy: null,
    ...o,
  } as never);
const dbError = async (p: Promise<unknown>): Promise<string> => {
  try {
    await p;
  } catch (e) {
    const err = e as { name: string; original?: { code?: string }; parent?: { code?: string } };
    return err.original?.code ?? err.parent?.code ?? err.name;
  }
  return 'OK';
};
const code = async (p: Promise<unknown>): Promise<string | null> => {
  try {
    await p;
  } catch (e) {
    return (e as { code?: string }).code ?? (e as Error).message;
  }
  return null;
};

describe('module 19 foundation wiring', () => {
  let w: ParkingWorld;
  beforeAll(async () => {
    await resetParking();
    w = await parkingWorld('PREMIUM');
  }, 120_000);
  beforeEach(() => {
    parkingPortCalls.length = 0;
  });

  it('section 10: the 26 templates are registered in module 16 with en-IN and hi-IN; blocking_alert is SAFETY with SMS', () => {
    const defs = new Map(codeDefinitions().map(d => [d.key, d]));
    for (const key of Object.values(NOTIFY)) {
      const d = defs.get(key);
      expect(d, key).toBeTruthy();
      expect(Object.keys(d!.text).sort(), key).toEqual(['en-IN', 'hi-IN']);
    }
    expect(Object.values(NOTIFY).length).toBe(26);
    const b = defs.get(NOTIFY.blockingAlert)!;
    expect([b.deliveryClass, b.defaultChannels, b.allowedChannels.includes('SMS')]).toEqual([
      'SAFETY',
      ['PUSH', 'SMS'],
      true,
    ]);
    for (const d of [defs.get(NOTIFY.violationOwner)!, defs.get(NOTIFY.blockingAlert)!])
      expect(Object.keys(d.variables).filter(v => /report/i.test(v))).toEqual([]); // BR-19-44
  });

  it('section 10: violation_update shows a readable status and violation_unidentified reads well with and without a plate', () => {
    const defs = new Map(codeDefinitions().map(d => [d.key, d]));
    const text = (key: string, locale: 'en-IN' | 'hi-IN', status: ViolationStatus, regNo: string | null) => {
      const d = defs.get(key)!;
      const data = {
        violationNo: 'PVL/2026-27/000001',
        place: 'B1-045',
        status,
        regNo: regNo ?? '',
        ...violationTextVars(status, regNo),
      };
      return renderText(d.text[locale]!.inAppBody!, d.variables, data);
    };
    expect(text(NOTIFY.violationUpdate, 'en-IN', 'ACKNOWLEDGED', 'MH12AB1234')).toBe(
      'Your parking complaint PVL/2026-27/000001 is now acknowledged by the vehicle owner.',
    );
    expect(text(NOTIFY.violationUpdate, 'hi-IN', 'RESOLVED', null)).toBe(
      'आपकी पार्किंग शिकायत PVL/2026-27/000001 अब हल हो गई है।',
    );
    for (const st of VIOLATION_STATUSES) {
      for (const loc of ['en-IN', 'hi-IN'] as const)
        expect(text(NOTIFY.violationUpdate, loc, st, null)).not.toContain(st);
      const d = defs.get(NOTIFY.violationUpdate)!;
      const push = renderText(d.text['en-IN']!.pushBody!, d.variables, {
        violationNo: 'X',
        ...violationTextVars(st, null),
      });
      expect(push).not.toContain(st);
    }
    expect(text(NOTIFY.violationUnidentified, 'en-IN', 'OPEN', '')).toBe(
      'A vehicle at B1-045 could not be matched to a flat. Please check it.',
    );
    expect(text(NOTIFY.violationUnidentified, 'en-IN', 'OPEN', 'MH12AB1234')).toBe(
      'Vehicle MH12AB1234 at B1-045 could not be matched to a flat. Please check it.',
    );
    expect(text(NOTIFY.violationUnidentified, 'hi-IN', 'OPEN', null)).toBe(
      'B1-045 पर एक वाहन किसी फ्लैट से मेल नहीं खाता। कृपया जांचें।',
    );
    expect(text(NOTIFY.violationUnidentified, 'hi-IN', 'OPEN', 'MH12AB1234')).toBe(
      'B1-045 पर वाहन MH12AB1234 किसी फ्लैट से मेल नहीं खाता। कृपया जांचें।',
    );
  });

  it('section 13: export provider covers the six tables and drops the generated keys; settings 7.7 defaults', async () => {
    const p = exportProviders().find(x => x.module === 'parking')!;
    expect(p.tables.map(t => t.name)).toEqual([...PARKING_TABLES]);
    expect(
      exportRow('parking_slots', {
        id: 1,
        activeCodeKey: 'A',
        activeUnitKey: null,
        activeMeterKey: null,
        slotCode: 'A',
      }),
    ).toEqual({
      id: 1,
      slotCode: 'A',
    });
    const s = await parkingSettings(w.sid);
    expect([
      s.maxFourWheelersPerUnit,
      s.maxTwoWheelersPerUnit,
      s.guestSlotMaxHours,
      s.defaultChargeMode,
      s.waitlistMode,
    ]).toEqual([2, 3, 4, 'BILLING_RULE', 'FIFO']);
    expect(residentPorts().parking.onUnitLinkEnded).toBeTypeOf('function');
    expect(PARKING_QUEUE).toBe('parking');
  });

  it('7.1 generated keys and CHECKs: code unique among non-archived slots, PARKING_ONLY unit once, archived code reusable', async () => {
    const a = await slot(w.sid, 'W-001');
    expect(await dbError(slot(w.sid, 'W-001'))).toBe('ER_DUP_ENTRY');
    await a.update({ status: 'ARCHIVED', archivedAt: new Date() });
    const b = await slot(w.sid, 'W-001');
    expect(b.id).toBeGreaterThan(a.id);
    await slot(w.sid, 'W-002', { unitId: w.parkingUnit.id });
    expect(await dbError(slot(w.sid, 'W-003', { unitId: w.parkingUnit.id }))).toBe('ER_DUP_ENTRY');
    expect(await dbError(slot(w.sid, 'W-004', { unitId: w.units[0]!.id, slotUsage: 'GUEST' }))).toBe(
      'ER_CHECK_CONSTRAINT_VIOLATED',
    );
    expect(await dbError(slot(w.sid, 'w-low'))).toBe('ER_CHECK_CONSTRAINT_VIOLATED');
    expect(await dbError(slot(w.sid, 'W-005', { isEvCharging: true }))).toBe('ER_CHECK_CONSTRAINT_VIOLATED');
    expect(await dbError(slot(w.sid, 'W-006', { mapX: 10 }))).toBe('ER_CHECK_CONSTRAINT_VIOLATED');
    expect(await dbError(slot(w.sid, 'W-007', { status: 'ARCHIVED' }))).toBe('ER_CHECK_CONSTRAINT_VIOLATED');
    expect(
      (await slot(w.sid, 'W-008', { isEvCharging: true, evChargerType: 'AC_TYPE2', evRatedKw: '7.4' }))
        .evRatedKw,
    ).toBe('7.4');
  });

  it('7.2 – 7.6 CHECKs and generated keys of allotments, vehicles, stickers, violations and the waitlist', async () => {
    const s = await slot(w.sid, 'X-001');
    expect(await dbError(allot(w.sid, s.id, null))).toBe('ER_CHECK_CONSTRAINT_VIOLATED'); // ck_sa_unit
    expect(await dbError(allot(w.sid, s.id, w.units[0]!.id, { tenure: 'RENTED' }))).toBe(
      'ER_CHECK_CONSTRAINT_VIOLATED',
    ); // ck_sa_parent
    expect(await dbError(allot(w.sid, s.id, w.units[0]!.id, { status: 'ENDED' }))).toBe(
      'ER_CHECK_CONSTRAINT_VIOLATED',
    ); // ck_sa_end
    expect(await dbError(allot(w.sid, s.id, w.units[0]!.id, { toDate: '2026-10-01' }))).toBe(
      'ER_CHECK_CONSTRAINT_VIOLATED',
    );
    expect(await dbError(allot(w.sid, s.id, w.units[0]!.id, { monthlyChargePaise: 10_000_001 }))).toBe(
      'ER_CHECK_CONSTRAINT_VIOLATED',
    );
    expect(await dbError(allot(w.sid, s.id, null, { tenure: 'GUEST' }))).toBe('ER_CHECK_CONSTRAINT_VIOLATED'); // ck_sa_guest
    const v1 = await vehicle(w.sid, w.units[0]!.id, 'MH12AB1234');
    expect(await dbError(vehicle(w.sid, w.units[1]!.id, 'MH12AB1234'))).toBe('ER_DUP_ENTRY'); // BR-19-25
    await v1.update({ status: 'INACTIVE', deactivationReason: 'SOLD' });
    const v2 = await vehicle(w.sid, w.units[1]!.id, 'MH12AB1234');
    expect(await dbError(vehicle(w.sid, w.units[1]!.id, 'MH12AB9999', { status: 'INACTIVE' }))).toBe(
      'ER_CHECK_CONSTRAINT_VIOLATED',
    );
    expect(await dbError(vehicle(w.sid, w.units[1]!.id, 'MH12AB9998', { isOverLimit: true }))).toBe(
      'ER_CHECK_CONSTRAINT_VIOLATED',
    );
    await sticker(w.sid, v2, 'PKS/2026-27/000001');
    expect(await dbError(sticker(w.sid, v2, 'PKS/2026-27/000002'))).toBe('ER_DUP_ENTRY'); // one ISSUED per tag type
    expect(
      await dbError(sticker(w.sid, v2, 'PKS/2026-27/000001', { tagType: 'RFID_TAG', rfidUid: '04A2B3C4' })),
    ).toBe('ER_DUP_ENTRY'); // number for ever
    expect(await dbError(sticker(w.sid, v2, 'T-1', { tagType: 'RFID_TAG' }))).toBe(
      'ER_CHECK_CONSTRAINT_VIOLATED',
    ); // ck_vs_rfid
    expect(await dbError(sticker(w.sid, v2, 'T-2', { tagType: 'RFID_TAG', rfidUid: '04a2b3c4' }))).toBe(
      'ER_CHECK_CONSTRAINT_VIOLATED',
    );
    const pv = {
      societyId: w.sid,
      violationNo: 'PVL/2026-27/000001',
      violationType: 'WRONG_SLOT',
      source: 'ADMIN',
      reportedByUserId: w.adminId,
      photoFileIds: [1],
      status: 'OPEN',
      createdBy: null,
      updatedBy: null,
    };
    expect(await dbError(ParkingViolation.create(pv as never))).toBe('ER_CHECK_CONSTRAINT_VIOLATED'); // ck_pv_place
    await ParkingViolation.create({ ...pv, slotId: s.id } as never);
    expect(await dbError(ParkingViolation.create({ ...pv, slotId: s.id } as never))).toBe('ER_DUP_ENTRY');
    expect(
      await dbError(
        ParkingViolation.create({ ...pv, violationNo: 'P2', slotId: s.id, finePaise: 50000 } as never),
      ),
    ).toBe('ER_CHECK_CONSTRAINT_VIOLATED'); // ck_pv_fine
    const e = {
      societyId: w.sid,
      unitId: w.units[2]!.id,
      vehicleClass: 'FOUR_WHEELER',
      priorityGroup: 'NO_SLOT',
      queuedAt: new Date(),
      createdBy: null,
      updatedBy: null,
    };
    await ParkingWaitlist.create(e as never);
    expect(await dbError(ParkingWaitlist.create(e as never))).toBe('ER_DUP_ENTRY'); // BR-19-52
    expect(
      await dbError(
        ParkingWaitlist.create({ ...e, vehicleClass: 'TWO_WHEELER', status: 'OFFERED' } as never),
      ),
    ).toBe('ER_CHECK_CONSTRAINT_VIOLATED'); // ck_pw_offer
    expect(
      await dbError(
        ParkingWaitlist.create({ ...e, vehicleClass: 'TWO_WHEELER', drawRef: 'PLO/2026-27/000001' } as never),
      ),
    ).toBe('ER_CHECK_CONSTRAINT_VIOLATED'); // ck_pw_draw
  });

  it('locks: archived slot 404, stale version 409, ascending multi-lock; BR-19-12 conflict with errors[0]; BR-19-52 groups', async () => {
    const s1 = await slot(w.sid, 'L-001');
    const s2 = await slot(w.sid, 'L-002', { status: 'ARCHIVED', archivedAt: new Date() });
    expect(await code(parkingTx(t => lockSlot(w.sid, s2.id, t)))).toBe(ERR.slotNotFound);
    expect(await code(parkingTx(t => lockSlot(w.sid, s1.id, t, { version: 9 })))).toBe(ERR.staleVersion);
    expect((await parkingTx(t => lockSlot(w.sid, s2.id, t, { allowArchived: true }))).id).toBe(s2.id);
    expect(await code(parkingTx(t => lockSlots(w.sid, [s1.id, 999_999], t)))).toBe(ERR.slotNotFound);
    const a = await allot(w.sid, s1.id, w.units[0]!.id, { fromDate: '2026-11-01', toDate: '2026-11-30' });
    expect(await code(parkingTx(t => lockAllotment(w.sid, a.id, t, 2)))).toBe(ERR.staleVersion);
    const clash = async (fromDate: string) => {
      try {
        await parkingTx(async t => {
          await lockSlot(w.sid, s1.id, t);
          await assertSlotFree(
            w.sid,
            s1.id,
            { fromDate, toDate: null, tenure: 'SOCIETY_ALLOTTED', parentAllotmentId: null },
            t,
          );
        });
        return null;
      } catch (e) {
        return e as { code: string; errors: unknown[] };
      }
    };
    const e = await clash('2026-11-15');
    expect(e?.code).toBe(ERR.slotAlreadyAllotted);
    expect(e?.errors[0]).toMatchObject({
      unitLabel: w.units[0]!.label,
      fromDate: '2026-11-01',
      toDate: '2026-11-30',
    });
    expect(await clash('2026-12-01')).toBeNull(); // US-19-03: next day after an inclusive end
    expect(await holdsSlotOfClass(w.sid, w.units[0]!.id, 'FOUR_WHEELER', '2026-11-16')).toBe(true);
    expect(await holdsSlotOfClass(w.sid, w.units[0]!.id, 'FOUR_WHEELER', '2026-12-01')).toBe(false);
    const entry = await ParkingWaitlist.create({
      societyId: w.sid,
      unitId: w.units[0]!.id,
      vehicleClass: 'FOUR_WHEELER',
      priorityGroup: 'NO_SLOT',
      queuedAt: new Date(),
      createdBy: null,
      updatedBy: null,
    } as never);
    expect(
      await sequelize.transaction(t => recomputePriorityGroups(w.sid, w.units[0]!.id, '2026-11-16', t)),
    ).toBe(1);
    expect((await entry.reload()).priorityGroup).toBe('ADDITIONAL');
    expect(await registeredVehicleCount(w.sid, w.units[0]!.id, 'FOUR_WHEELER')).toBe(0);
  });

  it('BR-19-62 / T19-28 unit guard on every route of module 08: a linked PARKING_ONLY unit and a flat with an allotment are blocked', async () => {
    const r = await w.c(
      'post',
      `/units/${w.parkingUnit.id}/archive`,
      { version: 1, reason: 'Merged into A-101' },
      { headers: idem() },
    );
    expect(r.status, JSON.stringify(r.body)).toBe(409);
    expect(r.body.code).toBe('UNIT_ARCHIVE_BLOCKED');
    expect(r.body.errors).toContainEqual(
      expect.objectContaining({ message: ERR.unitHasParking, module: 'parking' }),
    );
    expect(await parkingUnitGuard(w.sid, w.units[0]!.id)).toBe(ERR.unitHasParking); // ACTIVE allotment above
    expect(await parkingUnitGuard(w.sid, w.units[2]!.id)).toBeNull(); // only a WAITING entry
    await ParkingWaitlist.update(
      {
        status: 'OFFERED',
        offeredSlotId: (await slot(w.sid, 'G-001')).id,
        offerExpiresAt: new Date(),
      } as never,
      {
        where: { societyId: w.sid, unitId: w.units[2]!.id },
      },
    );
    expect(await parkingUnitGuard(w.sid, w.units[2]!.id)).toBe(ERR.unitHasParking);
  });

  it('T19-28 second half: a flat whose only allotment has ended (or was cancelled, or is a guest booking) passes the unit guard', async () => {
    const buildingId = (await Unit.findByPk(w.units[0]!.id))!.buildingId;
    const flat = await makeUnit(w.c, buildingId, '905', 9);
    const s = await slot(w.sid, 'T28-1');
    const g = await slot(w.sid, 'T28-G', { slotUsage: 'GUEST', structureType: 'OPEN' });
    const ended = await allot(w.sid, s.id, flat.id, { fromDate: '2026-10-01', toDate: '2026-10-31' });
    expect(await parkingUnitGuard(w.sid, flat.id)).toBe(ERR.unitHasParking); // still ACTIVE on paper
    await ended.update({ status: 'ENDED', endReason: 'EXPIRED', endedAt: new Date() } as never);
    await allot(w.sid, s.id, flat.id, {
      status: 'CANCELLED',
      fromDate: '2026-12-01',
      endReason: 'CANCELLED',
      endedAt: new Date(),
    });
    await allot(w.sid, g.id, flat.id, {
      tenure: 'GUEST',
      status: 'ACTIVE',
      fromDate: '2026-11-16',
      toDate: '2026-11-16',
      guestName: 'Visitor',
      guestRegNo: 'MH12AB4444',
      guestStartsAt: new Date('2026-11-16T04:00:00Z'),
      guestEndsAt: new Date('2026-11-16T08:00:00Z'),
    }); // a guest booking hosted by the flat does not count (non-guest allotments only)
    expect(await parkingUnitGuard(w.sid, flat.id)).toBeNull();
    const r = await w.c(
      'post',
      `/units/${flat.id}/archive`,
      { version: (await Unit.findByPk(flat.id))!.version, reason: 'Merged flats' },
      { headers: idem() },
    );
    expect(r.status, JSON.stringify(r.body)).toBe(200);
  });

  it('BR-19-30 / T19-29 module 09 hook: the leaving resident’s cars become INACTIVE RESIDENT_LEFT with stickers revoked; others unchanged', async () => {
    const unitId = w.units[1]!.id;
    const tenantCar = await vehicle(w.sid, unitId, 'KA01AB0001', {
      ownerResidentId: w.tenantA102.residentId,
    });
    const tag = await sticker(w.sid, tenantCar, 'PKS/2026-27/000101', {
      tagType: 'RFID_TAG',
      rfidUid: 'ABCDEF01',
    });
    const ownerCar = await vehicle(w.sid, unitId, 'KA01AB0002', { ownerResidentId: w.owners[1]!.residentId });
    // still linked: nothing changes
    await sequelize.transaction(t =>
      residentPorts().parking.onUnitLinkEnded(w.admin, unitId, w.tenantA102.residentId, t),
    );
    expect((await tenantCar.reload()).status).toBe('ACTIVE');
    await UnitResident.update({ toDate: '2026-11-16', endReason: 'TENANCY_ENDED' } as never, {
      where: { residentId: w.tenantA102.residentId, unitId },
    });
    await sequelize.transaction(t =>
      residentPorts().parking.onUnitLinkEnded(w.admin, unitId, w.tenantA102.residentId, t),
    );
    await tenantCar.reload();
    expect([tenantCar.status, tenantCar.deactivationReason, tenantCar.version]).toEqual([
      'INACTIVE',
      'RESIDENT_LEFT',
      2,
    ]);
    expect((await tag.reload()).status).toBe('REVOKED');
    expect((await ownerCar.reload()).status).toBe('ACTIVE');
    const actions = await sequelize.query<{ action: string }>(
      "SELECT action FROM audit_logs WHERE societyId = ? AND action LIKE 'parking.%' ORDER BY id",
      { replacements: [w.sid], type: QueryTypes.SELECT },
    );
    expect(actions.map(a => a.action)).toEqual(['parking.sticker.revoked', 'parking.vehicle.deactivated']);
    // the RFID UID stays unique for ever (T19-18 at the database level)
    expect(
      await dbError(
        sticker(w.sid, ownerCar, 'PKS/2026-27/000102', { tagType: 'RFID_TAG', rfidUid: 'ABCDEF01' }),
      ),
    ).toBe('ER_DUP_ENTRY');
  });

  it('8.12 public readers: slotsForUnit, listForUnit; parts filled the foundation stubs (no 501); T19-42 touchReports only after commit', async () => {
    expect(await parking.slotsForUnit(w.sid, w.units[0]!.id, '2026-11-16')).toEqual([
      { slotCode: 'L-001', tenure: 'SOCIETY_ALLOTTED' },
    ]);
    expect(await parking.slotsForUnit(w.sid, w.units[0]!.id, '2026-12-01')).toEqual([]);
    const list = await vehicles.listForUnit(w.sid, w.units[1]!.id);
    expect(list.map(v => v.regNo)).toEqual(['KA01AB0002', 'MH12AB1234']);
    expect(Object.keys(list[0]!).sort()).toEqual([
      'colour',
      'id',
      'make',
      'model',
      'regNo',
      'regNoDisplay',
      'status',
      'stickers',
      'vehicleClass',
    ]);
    expect(await code(vehicles.lookup(w.sid, 'MH12AB1234'))).toBeNull(); // filled by part 19.2 (tests/modules/parking/parking.lookup.test.ts)
    // 19.1 filled parkingReports.occupancy (tests/modules/parking/parking.slots.test.ts, T19-41)
    expect(
      Object.keys(await parkingReports.occupancy(w.sid, '2026-11-16', { deadlineMs: 5000 })).sort(),
    ).toEqual(['byClass', 'guest', 'openViolations', 'pendingVehicles', 'total', 'waitlist']);
    // 19.3 filled guestParking: no guest allotment for the visitor entry → null
    expect(await sequelize.transaction(t => guestParking.checkOut(w.admin, 1, t))).toBeNull();
    // 19.1 filled lifecycle.createHolderAllotment (tests/modules/parking/parking.allotments.test.ts)
    expect(
      await code(
        sequelize.transaction((t: Transaction) =>
          lifecycle.createHolderAllotment(w.admin, { slotId: 999_999_999 } as never, t),
        ),
      ),
    ).toBe(ERR.slotNotFound);
    await sequelize.transaction(async t => touchReports(t, w.sid));
    await code(
      sequelize.transaction(async t => {
        touchReports(t, w.sid);
        throw new Error('rollback');
      }),
    );
    expect(parkingPortCalls.filter(c => c.fn === 'reports.touch')).toEqual([
      { fn: 'reports.touch', input: { societyId: w.sid, area: 'parking' }, t: undefined },
    ]);
  });

  it('ports: module 21 meters and module 23 stubs record their calls; files placeholder links only the caller’s CLEAN files', async () => {
    expect(await parkingPorts().meters.get(w.sid, 5)).toBeNull();
    const rv = await sequelize.transaction(t =>
      parkingPorts().ruleViolations.create(
        w.admin,
        {
          unitId: w.units[0]!.id,
          ruleKey: 'PARKING',
          description: 'Parked in B1-045',
          finePaise: 50000,
          refType: 'parking_violation',
          refId: 1,
        },
        t,
      ),
    );
    expect(rv.id).toBeGreaterThan(0);
    const f = parkingFile(w.sid, w.adminId);
    await sequelize.transaction(t =>
      parkingPorts().files.link(w.admin, [f], 'parking_violation', 1, 'PARKING_RECORD', t),
    );
    expect(parkingPorts().files.list('parking_violation', 1)).toEqual([f]);
    expect(
      await code(
        sequelize.transaction(t =>
          parkingPorts().files.link(w.admin, [f], 'parking_violation', 2, 'PARKING_RECORD', t),
        ),
      ),
    ).toBe(ERR.fileNotLinkable);
    expect(
      await code(
        sequelize.transaction(t =>
          parkingPorts().files.link(
            w.admin,
            [parkingFile(w.sid, w.adminId, 'VEHICLE_DOCUMENT')],
            'vehicle',
            1,
            'PARKING_RECORD',
            t,
          ),
        ),
      ),
    ).toBe(ERR.fileNotLinkable);
    expect(parkingPortCalls.map(c => c.fn)).toEqual([
      'meters.get',
      'ruleViolations.create',
      'files.link',
      'files.link',
      'files.link',
    ]);
  });

  it("7.8 vehicle seed: each car belongs to the flat's current OWNER, not a family member or tenant linked earlier", async () => {
    const x = await parkingWorld('STANDARD');
    const flat = x.units[2]!.id;
    const family = await residentUser(x.society, flat, {
      relation: 'FAMILY',
      familyRelation: 'SPOUSE',
      name: 'Old Family',
    });
    // the first owner sold the flat: the family link is now older than the new owner's
    await UnitResident.update({ toDate: '2026-11-16', endReason: 'SOLD', isPrimary: false } as never, {
      where: { societyId: x.sid, unitId: flat, residentId: x.owners[2]!.residentId },
    });
    const buyer = await residentUser(x.society, flat, { name: 'New Owner' });
    expect(await seedVehiclesFor(x.sid)).toMatchObject({ skipped: [] });
    const owner = async (unitId: number) =>
      (await Vehicle.findOne({
        where: { societyId: x.sid, unitId, vehicleClass: 'FOUR_WHEELER' },
        order: [['id', 'ASC']],
      }))!.ownerResidentId;
    expect(await owner(flat)).toBe(buyer.resident.id);
    expect(await owner(flat)).not.toBe(family.resident.id);
    expect(await owner(x.units[1]!.id)).toBe(x.owners[1]!.residentId); // the tenant of A-102 is not the owner
    expect(await owner(x.units[0]!.id)).toBe(x.owners[0]!.residentId);
  });

  it('7.8 seed skeleton and section 13 purge: 90 slots (EV-01/02 AC_TYPE2 7.4 kW), idempotent; purge deletes every row incl. rentals', async () => {
    const other = await parkingWorld('STANDARD');
    expect(await seedSlotsFor(other.sid)).toEqual({ created: ['90 slots'], skipped: [] });
    expect(await seedSlotsFor(other.sid)).toEqual({ created: [], skipped: ['slots already present'] });
    const ev = await ParkingSlot.findOne({ where: { societyId: other.sid, slotCode: 'EV-02' } });
    expect([ev!.isEvCharging, ev!.evChargerType, ev!.evRatedKw]).toEqual([true, 'AC_TYPE2', '7.4']);
    expect(await pcount('parking_slots', other.sid, "slotUsage = 'GUEST'")).toBe(6);
    expect(await pcount('parking_slots', other.sid, "vehicleClass = 'TWO_WHEELER' AND isCovered = 1")).toBe(
      20,
    );
    // a rental child and a replaced sticker exercise the cleared self references
    const s = (await ParkingSlot.findOne({ where: { societyId: other.sid, slotCode: 'B1-001' } }))!;
    const parent = await allot(other.sid, s.id, other.units[0]!.id);
    await allot(other.sid, s.id, other.units[1]!.id, {
      tenure: 'RENTED',
      parentAllotmentId: parent.id,
      previousAllotmentId: parent.id,
    });
    const v = await vehicle(other.sid, other.units[0]!.id, 'MH12CD0001');
    const old = await sticker(other.sid, v, 'PKS/1', { status: 'REPLACED' });
    const fresh = await sticker(other.sid, v, 'PKS/2');
    await old.update({ replacedById: fresh.id });
    const r = await purgeParking(other.sid);
    expect(r.deleted).toBe(90 + 2 + 1 + 2);
    for (const t of PARKING_TABLES) expect(await pcount(t, other.sid), t).toBe(0);
    expect(await pcount('parking_slots', w.sid)).toBeGreaterThan(0); // another society untouched
  });
});
