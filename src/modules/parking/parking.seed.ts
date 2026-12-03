import { Society, ParkingSlot, sequelize } from '../../models';
import type { EvChargerType, SlotUsage, StructureType, VehicleClass } from './parking.constants';
import { bulkCodes, defaultIsCovered } from './parking.rules';

/**
 * Section 7.8 demo data, SKELETON: the foundation seeds the slot register of `sky-heights` (90 slots); the parts add their rows with one line
 * each in `seeders/parking.ts` (`PARKING_SEEDERS`): 19.1 the 58 holder allotments (10 OWNED, 48 SOCIETY_ALLOTTED BILLING_RULE 50000), 1 RENTED and
 * 2 SCHEDULED; 19.2 the 95 vehicles (80 ACTIVE, 6 PENDING_VERIFICATION incl. 1 OTHER, 2 BLOCKED, 7 INACTIVE), 70 stickers and 2 RFID tags;
 * 19.3 the 5 violations (one escalated, one fined) and 1 active guest session; 19.4 the 6 waitlist entries. Development only; idempotent
 * (skipped when the society already has slots). Every seeder returns what it created or skipped.
 * Green Park (STARTER in the subscriptions seed) and Tulip Gardens (empty states) get no parking rows: see README open questions.
 */
export interface ParkingSeedReport {
  created: string[];
  skipped: string[];
}

interface SlotGroup {
  range: { prefix: string; from: number; to: number; padding: number };
  structureType: StructureType;
  vehicleClass: VehicleClass;
  slotUsage: SlotUsage;
  levelLabel: string | null;
  ev?: { evChargerType: EvChargerType; evRatedKw: string };
}
/** 7.8 Sky Heights: B1-001…B1-060 basement four-wheeler, S-01…S-20 stilt two-wheeler, G-01…G-06 guest, R-01…R-02 reserved, EV-01/EV-02. */
export const SKY_HEIGHTS_SLOTS: SlotGroup[] = [
  { range: { prefix: 'B1-', from: 1, to: 60, padding: 3 }, structureType: 'BASEMENT', vehicleClass: 'FOUR_WHEELER', slotUsage: 'RESIDENT', levelLabel: 'B1' },
  { range: { prefix: 'S-', from: 1, to: 20, padding: 2 }, structureType: 'STILT', vehicleClass: 'TWO_WHEELER', slotUsage: 'RESIDENT', levelLabel: 'Stilt' },
  { range: { prefix: 'G-', from: 1, to: 6, padding: 2 }, structureType: 'OPEN', vehicleClass: 'FOUR_WHEELER', slotUsage: 'GUEST', levelLabel: null },
  { range: { prefix: 'R-', from: 1, to: 2, padding: 2 }, structureType: 'OPEN', vehicleClass: 'FOUR_WHEELER', slotUsage: 'RESERVED', levelLabel: null },
  {
    range: { prefix: 'EV-', from: 1, to: 2, padding: 2 },
    structureType: 'BASEMENT',
    vehicleClass: 'FOUR_WHEELER',
    slotUsage: 'RESIDENT',
    levelLabel: 'B1',
    ev: { evChargerType: 'AC_TYPE2', evRatedKw: '7.4' },
  },
]; // prettier-ignore

/** The slot register of one society from `groups` (one transaction, all-or-nothing). Skipped when the society has any slot. */
export async function seedSlotsFor(
  societyId: number,
  groups: SlotGroup[] = SKY_HEIGHTS_SLOTS,
): Promise<ParkingSeedReport> {
  if (await ParkingSlot.count({ where: { societyId } }))
    return { created: [], skipped: ['slots already present'] };
  let n = 0;
  await sequelize.transaction(async t => {
    for (const g of groups)
      for (const slotCode of bulkCodes(g.range)) {
        await ParkingSlot.create(
          {
            societyId,
            slotCode,
            structureType: g.structureType,
            vehicleClass: g.vehicleClass,
            slotUsage: g.slotUsage,
            isCovered: defaultIsCovered(g.structureType),
            levelLabel: g.levelLabel,
            isEvCharging: !!g.ev,
            evChargerType: g.ev?.evChargerType ?? null,
            evRatedKw: g.ev?.evRatedKw ?? null,
            createdBy: null,
            updatedBy: null,
          },
          { transaction: t },
        );
        n++;
      }
  });
  return { created: [`${n} slots`], skipped: [] };
}

/** 7.8 slot register for the demo society `sky-heights` (development only). */
export async function seedParkingDemo(): Promise<ParkingSeedReport> {
  if (process.env.NODE_ENV === 'production') return { created: [], skipped: ['production'] };
  const society = await Society.findOne({ where: { slug: 'sky-heights' } });
  if (!society) return { created: [], skipped: ['sky-heights missing'] };
  return seedSlotsFor(society.id!);
}
