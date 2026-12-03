import { Op } from 'sequelize';
import { Society, Unit, UnitResident, Vehicle, VehicleSticker, sequelize } from '../../models';
import { now } from '../../lib/clock';
import { NUMBER_SERIES, type VehicleClass, type VehicleStatus } from './parking.constants';
import type { ParkingSeedReport } from './parking.seed';
import { classifyPlate, yearYYOf } from './parking.rules';
import { nextParkingNo } from './parking.shared';
import { todayIn } from './parking.time';

/**
 * Part 19.2 demo seed (7.8, `sky-heights` only): 95 vehicles (80 ACTIVE, 6 PENDING_VERIFICATION including one OTHER-format temporary number,
 * 2 BLOCKED, 7 INACTIVE), 70 stickers and 2 RFID tags on ACTIVE vehicles. Every flat gets one car; the first 23 flats also a two-wheeler.
 * Owners are the flats' current OWNER residents (else the first CO_OWNER, else the first linked resident). Idempotent (skipped when the
 * society already has vehicles); development only.
 */
const TOTAL = 95;
const STATUS_PLAN: { status: VehicleStatus; n: number }[] = [
  { status: 'ACTIVE', n: 80 },
  { status: 'PENDING_VERIFICATION', n: 6 },
  { status: 'BLOCKED', n: 2 },
  { status: 'INACTIVE', n: 7 },
];
const MAKES = [
  ['Hyundai', 'Creta', 'White'],
  ['Maruti', 'Swift', 'Red'],
  ['Tata', 'Nexon', 'Blue'],
  ['Honda', 'City', 'Silver'],
  ['Mahindra', 'XUV700', 'Black'],
] as const;
const BIKES = [
  ['Honda', 'Activa', 'Grey'],
  ['TVS', 'Jupiter', 'Blue'],
  ['Bajaj', 'Pulsar', 'Black'],
] as const;

export async function seedVehiclesFor(societyId: number): Promise<ParkingSeedReport> {
  if (await Vehicle.count({ where: { societyId } }))
    return { created: [], skipped: ['vehicles already present'] };
  const flats = await Unit.findAll({
    where: { societyId, unitType: { [Op.in]: ['FLAT', 'SHOP', 'OFFICE'] }, status: 'ACTIVE' },
    order: [['id', 'ASC']],
  });
  if (!flats.length) return { created: [], skipped: ['no flats'] };
  const links = await UnitResident.findAll({
    where: { societyId, unitId: { [Op.in]: flats.map(f => f.id!) }, toDate: null },
    order: [['id', 'ASC']],
  });
  // the flat's current OWNER (then CO_OWNER, then the first other link): never a family member or tenant linked before a new owner
  const rank = (r: string) => ['OWNER', 'CO_OWNER'].indexOf(r) + 1 || 9;
  const ownerOf = new Map<number, number>();
  for (const l of [...links].sort((a, b) => rank(a.relation) - rank(b.relation) || a.id! - b.id!))
    if (!ownerOf.has(l.unitId)) ownerOf.set(l.unitId, l.residentId);
  const today = todayIn(now());
  const yy = yearYYOf(today);
  const statuses = STATUS_PLAN.flatMap(p => Array.from({ length: p.n }, () => p.status));
  const plan: { unitId: number; vehicleClass: VehicleClass; i: number }[] = [];
  for (let i = 0; plan.length < TOTAL; i++) {
    const f = flats[i % flats.length]!;
    if (i < flats.length) plan.push({ unitId: f.id!, vehicleClass: 'FOUR_WHEELER', i: plan.length });
    else
      plan.push({
        unitId: flats[(i - flats.length) % flats.length]!.id!,
        vehicleClass: 'TWO_WHEELER',
        i: plan.length,
      });
  }
  let stickers = 0;
  let rfid = 0;
  await sequelize.transaction(async t => {
    for (const p of plan) {
      const status = statuses[p.i]!;
      const other = p.i === 85; // the OTHER-format pending vehicle
      const typed = other
        ? 'TR 01 2026 1234'
        : p.vehicleClass === 'FOUR_WHEELER'
          ? `MH 12 AB ${String(1001 + p.i).padStart(4, '0')}`
          : `MH 12 CD ${String(2001 + p.i).padStart(4, '0')}`;
      const plate = classifyPlate(typed, yy)!;
      const [make, model, colour] = (p.vehicleClass === 'FOUR_WHEELER' ? MAKES : BIKES)[
        p.i % (p.vehicleClass === 'FOUR_WHEELER' ? MAKES.length : BIKES.length)
      ]!;
      const v = await Vehicle.create(
        {
          societyId,
          unitId: p.unitId,
          ownerResidentId: ownerOf.get(p.unitId) ?? null,
          registeredByUserId: null,
          regNo: plate.regNo,
          regNoDisplay: typed,
          plateFormat: plate.plateFormat,
          vehicleClass: p.vehicleClass,
          fuelType: p.i % 9 === 0 ? 'EV' : 'PETROL',
          make,
          model,
          colour,
          status,
          insuranceValidTo: `${Number(today.slice(0, 4)) + 1}-0${(p.i % 9) + 1}-15`,
          pucValidTo: p.i % 4 === 0 ? `${today.slice(0, 7)}-28` : null,
          blockedReason: status === 'BLOCKED' ? 'Repeated wrong-slot parking' : null,
          deactivatedAt: status === 'INACTIVE' ? now() : null,
          deactivationReason: status === 'INACTIVE' ? 'SOLD' : null,
          verifiedAt: status === 'ACTIVE' || status === 'BLOCKED' ? now() : null,
          createdBy: null,
          updatedBy: null,
        },
        { transaction: t },
      );
      if (status !== 'ACTIVE') continue;
      const tags: ('STICKER' | 'RFID_TAG')[] = [];
      if (stickers < 70) tags.push('STICKER');
      if (rfid < 2) tags.push('RFID_TAG');
      for (const tagType of tags) {
        await VehicleSticker.create(
          {
            societyId,
            vehicleId: v.id,
            unitId: v.unitId,
            tagType,
            stickerNo: await nextParkingNo(societyId, NUMBER_SERIES.sticker, t),
            rfidUid: tagType === 'RFID_TAG' ? `A1B2C3D4E5F6${String(rfid).padStart(4, '0')}` : null,
            status: 'ISSUED',
            issuedOn: today,
            createdBy: null,
            updatedBy: null,
          },
          { transaction: t },
        );
        if (tagType === 'STICKER') stickers++;
        else rfid++;
      }
    }
  });
  return { created: [`${plan.length} vehicles`, `${stickers} stickers`, `${rfid} RFID tags`], skipped: [] };
}

/** 7.8 vehicles of `sky-heights` (development only). */
export async function seedParkingVehicles(): Promise<ParkingSeedReport> {
  if (process.env.NODE_ENV === 'production') return { created: [], skipped: ['production'] };
  const society = await Society.findOne({ where: { slug: 'sky-heights' } });
  if (!society) return { created: [], skipped: ['sky-heights missing'] };
  return seedVehiclesFor(society.id!);
}
