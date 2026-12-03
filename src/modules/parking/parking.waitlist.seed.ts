import { QueryTypes } from 'sequelize';
import { ParkingWaitlist, Society, Unit, sequelize } from '../../models';
import { now } from '../../lib/clock';
import type { VehicleClass } from './parking.constants';
import type { ParkingSeedReport } from './parking.seed';

/**
 * 7.8 demo rows of part 19.4: 6 WAITING entries in `sky-heights` (4 four-wheeler, 2 two-wheeler), queued over the last weeks, on flats without
 * an open holder allotment of the class when 19.1's seeder ran first (else the first flats). Priority group from the same rule (BR-19-52).
 * Development only; skipped when the society already has waitlist rows.
 */
const PLAN: { vehicleClass: VehicleClass; daysAgo: number; wantsEv?: boolean; preferCovered?: boolean }[] = [
  { vehicleClass: 'FOUR_WHEELER', daysAgo: 40, preferCovered: true },
  { vehicleClass: 'FOUR_WHEELER', daysAgo: 31, wantsEv: true },
  { vehicleClass: 'FOUR_WHEELER', daysAgo: 22 },
  { vehicleClass: 'FOUR_WHEELER', daysAgo: 9 },
  { vehicleClass: 'TWO_WHEELER', daysAgo: 18 },
  { vehicleClass: 'TWO_WHEELER', daysAgo: 4 },
];

export async function seedWaitlistDemo(): Promise<ParkingSeedReport> {
  if (process.env.NODE_ENV === 'production') return { created: [], skipped: ['production'] };
  const society = await Society.findOne({ where: { slug: 'sky-heights' } });
  if (!society) return { created: [], skipped: ['sky-heights missing'] };
  const societyId = society.id!;
  if (await ParkingWaitlist.count({ where: { societyId } }))
    return { created: [], skipped: ['waitlist already present'] };
  const flats = await Unit.findAll({
    where: { societyId, unitType: 'FLAT', status: 'ACTIVE' },
    order: [['id', 'DESC']],
    attributes: ['id'],
  });
  if (!flats.length) return { created: [], skipped: ['no flats'] };
  const holders = async (vehicleClass: VehicleClass): Promise<Set<number>> =>
    new Set(
      (
        await sequelize.query<{ unitId: number }>(
          `SELECT DISTINCT a.unitId FROM slot_allotments a JOIN parking_slots s ON s.id = a.slotId
            WHERE a.societyId = ? AND a.status IN ('SCHEDULED','ACTIVE') AND a.tenure <> 'GUEST' AND s.vehicleClass = ?`,
          { replacements: [societyId, vehicleClass], type: QueryTypes.SELECT },
        )
      ).map(r => Number(r.unitId)),
    );
  const held = { FOUR_WHEELER: await holders('FOUR_WHEELER'), TWO_WHEELER: await holders('TWO_WHEELER') };
  const used = { FOUR_WHEELER: new Set<number>(), TWO_WHEELER: new Set<number>() };
  let n = 0;
  await sequelize.transaction(async t => {
    for (const p of PLAN) {
      const pick =
        flats.find(f => !held[p.vehicleClass].has(f.id!) && !used[p.vehicleClass].has(f.id!)) ??
        flats.find(f => !used[p.vehicleClass].has(f.id!));
      if (!pick) continue;
      used[p.vehicleClass].add(pick.id!);
      await ParkingWaitlist.create(
        {
          societyId,
          unitId: pick.id!,
          vehicleClass: p.vehicleClass,
          wantsEv: p.wantsEv ?? false,
          preferCovered: p.preferCovered ?? false,
          priorityGroup: held[p.vehicleClass].has(pick.id!) ? 'ADDITIONAL' : 'NO_SLOT',
          status: 'WAITING',
          queuedAt: new Date(now().getTime() - p.daysAgo * 86_400_000),
          createdBy: null,
          updatedBy: null,
        },
        { transaction: t },
      );
      n++;
    }
  });
  return { created: [`${n} waitlist entries`], skipped: [] };
}
