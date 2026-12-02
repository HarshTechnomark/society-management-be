import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import {
  AuditLog,
  InboxItem,
  Notification,
  ParkingSlot,
  ParkingViolation,
  Society,
  SlotAllotment,
  UnitResident,
  Vehicle,
  VehicleSticker,
  closeDb,
  sequelize,
} from '../../../src/models';
import { setNow } from '../../../src/lib/clock';
import { parkingPortCalls } from '../../../src/modules/parking/parking.ports';
import {
  runDocumentReminders,
  runReconcileResidents,
  runRetention,
  runStickerRenewals,
} from '../../../src/modules/parking/parking.vehicles.jobs';
import { idem, lifecycleColumns } from '../../helpers/access';
import { parkingFile, parkingWorld, resetParking, type ParkingWorld } from '../../helpers/parking';

afterAll(closeDb);

const notified = async (templateKey: string): Promise<number[]> => {
  const [a, b] = await Promise.all([
    InboxItem.findAll({ where: { templateKey }, attributes: ['userId'] }),
    Notification.findAll({ where: { templateKey }, attributes: ['userId'] }),
  ]);
  return [...new Set([...a, ...b].map(x => x.userId).filter((x): x is number => !!x))];
};

describe('9.1 part 19.2 jobs', () => {
  let w: ParkingWorld;
  const car = async (unit: number, regNo: string, o: Record<string, unknown> = {}) => {
    const r = await w.c(
      'post',
      '/vehicles',
      { unitId: w.units[unit]!.id, regNo, vehicleClass: 'FOUR_WHEELER', ...o },
      { headers: idem() },
    );
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    return r.body.data as { id: number; version: number };
  };
  beforeEach(async () => {
    await resetParking();
    w = await parkingWorld('PREMIUM');
  }, 180_000);

  it('document-reminders (BR-19-29): 30 days, 7 days, expiry; once per stage; owner resident is told', async () => {
    const v = await car(0, 'MH12AB1234', {
      insuranceValidTo: '2026-12-16',
      ownerResidentId: w.owners[0]!.residentId,
    });
    expect(await runDocumentReminders()).toBe(1);
    expect(await runDocumentReminders()).toBe(0);
    expect((await Vehicle.findByPk(v.id))!.insuranceReminderStage).toBe(1);
    expect(await notified('parking.document_expiring')).toEqual([w.owners[0]!.userId]);
    setNow('2026-12-10T04:30:00Z');
    expect(await runDocumentReminders()).toBe(1);
    setNow('2026-12-16T04:30:00Z');
    expect(await runDocumentReminders()).toBe(1);
    expect((await Vehicle.findByPk(v.id))!.insuranceReminderStage).toBe(3);
    expect(await notified('parking.document_expired')).toEqual([w.owners[0]!.userId]);
    expect(await runDocumentReminders()).toBe(0);
    // a suspended society is skipped
    setNow('2026-11-16T04:30:00Z');
    await car(1, 'MH12AB5678', { pucValidTo: '2026-11-20' });
    await Society.update(lifecycleColumns('SUSPENDED') as never, { where: { id: w.sid } });
    expect(await runDocumentReminders()).toBe(0);
  });

  it('sticker-renewals (BR-19-38): 30 days before validTo, once per validTo', async () => {
    const v = await car(0, 'MH12AB1234');
    const st = await w.c('post', '/parking/stickers', { vehicleId: v.id }, { headers: idem() });
    await VehicleSticker.update({ validTo: '2026-12-10' }, { where: { id: st.body.data.id } });
    expect(await runStickerRenewals()).toBe(1);
    expect(await runStickerRenewals()).toBe(0);
    expect((await VehicleSticker.findByPk(st.body.data.id))!.renewalReminderFor).toBe('2026-12-10');
    expect(await notified('parking.sticker_renewal_due')).toContain(w.owners[0]!.userId);
  });

  it('reconcile-residents (BR-19-30): owner left → RESIDENT_LEFT with stickers revoked; archived unit → UNIT_ARCHIVED; others unchanged', async () => {
    const left = await car(1, 'MH12AB1111', { ownerResidentId: w.tenantA102.residentId });
    const stays = await car(1, 'MH12AB2222', { ownerResidentId: w.owners[1]!.residentId });
    await w.c('post', '/parking/stickers', { vehicleId: left.id }, { headers: idem() });
    const archived = await car(2, 'MH12AB3333');
    await UnitResident.update(
      { toDate: '2026-11-10', endReason: 'MOVED_OUT' } as never,
      { where: { societyId: w.sid, residentId: w.tenantA102.residentId } },
    );
    await sequelize.query(`UPDATE units SET status = 'ARCHIVED', archivedAt = NOW(3) WHERE id = ?`, {
      replacements: [w.units[2]!.id],
    });
    expect(await runReconcileResidents()).toBe(2);
    const [a, b, c] = await Promise.all([left, stays, archived].map(x => Vehicle.findByPk(x.id)));
    expect([a!.status, a!.deactivationReason]).toEqual(['INACTIVE', 'RESIDENT_LEFT']);
    expect(b!.status).toBe('ACTIVE');
    expect([c!.status, c!.deactivationReason]).toEqual(['INACTIVE', 'UNIT_ARCHIVED']);
    expect((await VehicleSticker.findAll({ where: { vehicleId: left.id } })).map(s => s.status)).toEqual([
      'REVOKED',
    ]);
    expect(await runReconcileResidents()).toBe(0);
  });

  it('retention (BR-19-65): vehicles anonymised with files deleted, violation photos unlinked, guest names dropped', async () => {
    const rc = parkingFile(w.sid, w.adminId, 'VEHICLE_DOCUMENT', 'rc.pdf');
    const old = await car(0, 'MH12AB1234', { rcFileId: rc, make: 'Tata' });
    const recent = await car(1, 'MH12AB5678');
    const vOld = (await Vehicle.findByPk(old.id))!;
    await w.c('post', `/vehicles/${old.id}/deactivate`, { version: vOld.version, reason: 'SOLD' });
    const vRecent = (await Vehicle.findByPk(recent.id))!;
    await w.c('post', `/vehicles/${recent.id}/deactivate`, { version: vRecent.version, reason: 'SOLD' });
    await Vehicle.update({ deactivatedAt: new Date('2025-10-01T00:00:00Z') }, { where: { id: old.id } });
    const slot = await ParkingSlot.create({
      societyId: w.sid,
      slotCode: 'G-01',
      structureType: 'OPEN',
      vehicleClass: 'FOUR_WHEELER',
      slotUsage: 'GUEST',
      createdBy: null,
      updatedBy: null,
    } as never);
    const viol = await ParkingViolation.create({
      societyId: w.sid,
      violationNo: 'PVL/2025-26/000001',
      violationType: 'WRONG_SLOT',
      source: 'ADMIN',
      reportedByUserId: w.adminId,
      slotId: slot.id,
      photoFileIds: [901, 902],
      status: 'RESOLVED',
      resolvedAt: new Date('2025-10-01T00:00:00Z'),
      isConfirmed: true,
      createdBy: null,
      updatedBy: null,
    } as never);
    const guest = await SlotAllotment.create({
      societyId: w.sid,
      slotId: slot.id,
      unitId: w.units[0]!.id,
      tenure: 'GUEST',
      source: 'GATE',
      status: 'ENDED',
      endReason: 'CHECKED_OUT',
      fromDate: '2026-08-01',
      toDate: '2026-08-01',
      guestStartsAt: new Date('2026-08-01T05:00:00Z'),
      guestEndsAt: new Date('2026-08-01T08:00:00Z'),
      endedAt: new Date('2026-08-01T08:00:00Z'),
      guestRegNo: 'MH14GG4321',
      guestName: 'Ravi Guest',
      createdBy: null,
      updatedBy: null,
    } as never);
    parkingPortCalls.length = 0;
    expect(await runRetention()).toBe(3);
    const a = (await Vehicle.findByPk(old.id))!;
    expect([a.regNo, a.regNoDisplay, a.make, a.rcFileId, a.ownerResidentId, !!a.anonymisedAt]).toEqual([
      null,
      '[removed]',
      null,
      null,
      null,
      true,
    ]);
    expect((await Vehicle.findByPk(recent.id))!.regNo).toBe('MH12AB5678');
    const deleted = parkingPortCalls
      .filter(c => c.fn === 'files.deleteForRetention')
      .map(c => (c.input as { fileId: number }).fileId);
    expect(deleted.sort((x, y) => x - y)).toEqual([rc, 901, 902].sort((x, y) => x - y));
    const pv = (await ParkingViolation.findByPk(viol.id))!;
    expect([pv.photoFileIds, !!pv.photosPurgedAt]).toEqual([[], true]);
    const g = (await SlotAllotment.findByPk(guest.id))!;
    expect([g.guestName, g.guestRegNo]).toEqual([null, null]);
    expect(await AuditLog.count({ where: { action: 'parking.vehicle.anonymised' } })).toBe(1);
    expect(await runRetention()).toBe(0);
  });
});
