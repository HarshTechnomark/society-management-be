import { Op } from 'sequelize';
import {
  ParkingSlot,
  ParkingViolation,
  Society,
  SlotAllotment,
  Unit,
  Vehicle,
  sequelize,
} from '../../models';
import { addHours, addMinutes, now } from '../../lib/clock';
import {
  NUMBER_SERIES,
  REGISTERED_STATUSES,
  type ViolationSource,
  type ViolationStatus,
  type ViolationType,
} from './parking.constants';
import type { ParkingSeedReport } from './parking.seed';
import { parkingPorts } from './parking.ports';
import { nextParkingNo, societyCtx } from './parking.shared';
import { DEFAULT_TZ, localDateOf } from './parking.time';

/**
 * Part 19.3 demo rows of 7.8 for `sky-heights` (development only, idempotent: skipped when the society has a violation): five violations (one
 * matched to a registered vehicle when 19.2's vehicles exist, a BLOCKING report acknowledged by the flat, one ESCALATED without a plate, one
 * RESOLVED and fined through the module 23 `ruleViolations.create` port (a real rule violation once `wireDocumentsPorts()` ran), one
 * DISMISSED) and one ACTIVE guest session on the first guest slot. Photos are not seeded
 * (the module 01 placeholder store is in memory), so `photoFileIds` is empty as after photo retention.
 */
export async function seedParkingViolationsDemo(): Promise<ParkingSeedReport> {
  if (process.env.NODE_ENV === 'production') return { created: [], skipped: ['production'] };
  const society = await Society.findOne({ where: { slug: 'sky-heights' } });
  if (!society) return { created: [], skipped: ['sky-heights missing'] };
  const societyId = society.id!;
  if (await ParkingViolation.count({ where: { societyId } }))
    return { created: [], skipped: ['violations already present'] };
  const flats = await Unit.findAll({
    where: { societyId, unitType: 'FLAT', status: 'ACTIVE' },
    order: [['id', 'ASC']],
    limit: 4,
  });
  const slots = await ParkingSlot.findAll({ where: { societyId }, order: [['id', 'ASC']] });
  const resident = slots.filter(s => s.slotUsage === 'RESIDENT');
  const guest = slots.find(s => s.slotUsage === 'GUEST' && s.status === 'ACTIVE');
  if (flats.length < 2 || resident.length < 3) return { created: [], skipped: ['flats or slots missing'] };
  const vehicle = await Vehicle.findOne({
    where: { societyId, status: { [Op.in]: [...REGISTERED_STATUSES] }, regNo: { [Op.ne]: null } },
    order: [['id', 'ASC']],
  });
  const at = now();
  const ago = (min: number) => addMinutes(at, -min);
  const created: string[] = [];
  await sequelize.transaction(async t => {
    const make = async (o: {
      violationType: ViolationType;
      source: ViolationSource;
      status: ViolationStatus;
      slotId?: number | null;
      locationText?: string | null;
      regNo: string | null;
      offenderUnitId?: number | null;
      vehicleId?: number | null;
      reporterUnitId?: number | null;
      createdAt: Date;
      extra?: Record<string, unknown>;
    }) => {
      const violationNo = await nextParkingNo(societyId, NUMBER_SERIES.violation, t);
      const row = await ParkingViolation.create(
        {
          societyId,
          violationNo,
          violationType: o.violationType,
          source: o.source,
          reportedByUserId: null,
          reporterUnitId: o.reporterUnitId ?? null,
          slotId: o.slotId ?? null,
          locationText: o.locationText ?? null,
          regNo: o.regNo,
          regNoDisplay: o.regNo,
          vehicleId: o.vehicleId ?? null,
          offenderUnitId: o.offenderUnitId ?? null,
          photoFileIds: [],
          status: o.status,
          ownerNotifiedAt: o.offenderUnitId ? o.createdAt : null,
          createdAt: o.createdAt,
          createdBy: null,
          updatedBy: null,
          ...(o.extra ?? {}),
        } as never,
        { transaction: t },
      );
      created.push(`${violationNo} ${o.violationType} ${o.status}`);
      return row;
    };
    const offender = vehicle ? vehicle.unitId : flats[1]!.id;
    await make({
      violationType: 'WRONG_SLOT',
      source: 'RESIDENT',
      status: 'OWNER_NOTIFIED',
      slotId: resident[0]!.id,
      regNo: vehicle?.regNo ?? 'MH14XY9999',
      offenderUnitId: offender,
      vehicleId: vehicle?.id ?? null,
      reporterUnitId: flats[0]!.id,
      createdAt: ago(20),
    });
    await make({
      violationType: 'BLOCKING',
      source: 'RESIDENT',
      status: 'ACKNOWLEDGED',
      slotId: resident[1]!.id,
      regNo: 'MH12CD4321',
      offenderUnitId: flats[1]!.id,
      reporterUnitId: flats[2]?.id ?? flats[0]!.id,
      createdAt: ago(45),
      extra: { acknowledgedAt: ago(40) },
    });
    await make({
      violationType: 'NO_PARKING_ZONE',
      source: 'GUARD',
      status: 'ESCALATED',
      locationText: 'Driveway near Tower A entrance',
      regNo: null,
      createdAt: ago(180),
      extra: { escalatedAt: ago(60) },
    });
    const fined = await make({
      violationType: 'DOUBLE_PARKING',
      source: 'ADMIN',
      status: 'RESOLVED',
      slotId: resident[2]!.id,
      regNo: 'MH12EF1111',
      offenderUnitId: flats[0]!.id,
      createdAt: ago(3 * 24 * 60),
      extra: {
        resolvedAt: ago(3 * 24 * 60 - 30),
        isConfirmed: true,
        resolutionNote: 'Owner moved the car',
      },
    });
    // the fine goes through module 23 like `fineViolation` (FK fk_pv_rule_violation: no fake ids)
    const rv = await parkingPorts().ruleViolations.create(
      await societyCtx(societyId, 'seed'),
      {
        unitId: flats[0]!.id,
        ruleKey: 'PARKING',
        description: 'Double parking blocking slot (demo)',
        finePaise: 50000,
        refType: 'parking_violation',
        refId: fined.id,
      },
      t,
    );
    await fined.update(
      { finePaise: 50000, ruleViolationId: rv.id, fineLeviedAt: ago(2 * 24 * 60) } as never,
      { transaction: t },
    );
    await make({
      violationType: 'GUEST_OVERSTAY',
      source: 'GUARD',
      status: 'DISMISSED',
      locationText: 'Guest parking',
      regNo: 'GJ05AB2020',
      createdAt: ago(5 * 24 * 60),
      extra: {
        resolvedAt: ago(5 * 24 * 60 - 20),
        isConfirmed: false,
        resolutionNote: 'Guest had permission from the committee',
      },
    });
    if (guest) {
      const startsAt = addHours(at, -1);
      const endsAt = addHours(at, 3);
      await SlotAllotment.create(
        {
          societyId,
          slotId: guest.id,
          unitId: flats[0]!.id,
          tenure: 'GUEST',
          source: 'GATE',
          status: 'ACTIVE',
          fromDate: localDateOf(startsAt, society.timezone || DEFAULT_TZ),
          toDate: localDateOf(endsAt, society.timezone || DEFAULT_TZ),
          guestStartsAt: startsAt,
          guestEndsAt: endsAt,
          guestCheckedInAt: startsAt,
          guestRegNo: 'GJ01CD5678',
          guestName: 'Kunal Mehta',
          createdBy: null,
          updatedBy: null,
        },
        { transaction: t },
      );
      created.push(`guest session ${guest.slotCode}`);
    }
  });
  return { created, skipped: [] };
}
