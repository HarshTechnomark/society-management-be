import { Op } from 'sequelize';
import { ParkingSlot, Society, SlotAllotment, Unit, sequelize } from '../../models';
import { now } from '../../lib/clock';
import type { ParkingSeedReport } from './parking.seed';
import { DEFAULT_TZ, addDaysYmd, addMonthsYmd, todayIn } from './parking.time';

/**
 * Part 19.1 demo seed (7.8, `sky-heights` only): 58 holder allotments on B1-001…B1-058 to the first 58 flats (10 OWNED on B1-001…B1-010, 48
 * SOCIETY_ALLOTTED with BILLING_RULE 50000), 1 RENTED child (the 59th flat uses B1-003 for six months) and 2 SCHEDULED allotments (B1-059,
 * B1-060 to the 60th and 61st flats from today + 14 days). Rows are onboarding records (`source = MIGRATION`), so the OWNED rows carry no
 * document file (the module 01 placeholder store is in memory in development). Idempotent: skipped when the society already has allotments.
 */
export async function seedAllotmentsDemo(): Promise<ParkingSeedReport> {
  if (process.env.NODE_ENV === 'production') return { created: [], skipped: ['production'] };
  const society = await Society.findOne({ where: { slug: 'sky-heights' } });
  if (!society) return { created: [], skipped: ['sky-heights missing'] };
  const societyId = society.id!;
  if (await SlotAllotment.count({ where: { societyId } }))
    return { created: [], skipped: ['allotments already present'] };
  const slots = await ParkingSlot.findAll({
    where: { societyId, slotCode: { [Op.like]: 'B1-%' }, status: 'ACTIVE' },
    order: [['slotCode', 'ASC']],
  });
  const flats = await Unit.findAll({
    where: { societyId, unitType: 'FLAT', status: 'ACTIVE' },
    order: [['label', 'ASC']],
  });
  if (slots.length < 60 || flats.length < 61)
    return {
      created: [],
      skipped: [`need 60 B1 slots and 61 flats (have ${slots.length}, ${flats.length})`],
    };
  const today = todayIn(now(), DEFAULT_TZ);
  const from = addMonthsYmd(today, -6);
  let holders = 0;
  await sequelize.transaction(async t => {
    const rows: SlotAllotment[] = [];
    for (let i = 0; i < 58; i++) {
      const owned = i < 10;
      rows.push(
        await SlotAllotment.create(
          {
            societyId,
            slotId: slots[i]!.id,
            unitId: flats[i]!.id!,
            tenure: owned ? 'OWNED' : 'SOCIETY_ALLOTTED',
            source: 'MIGRATION',
            status: 'ACTIVE',
            fromDate: from,
            chargeMode: owned ? 'NONE' : 'BILLING_RULE',
            monthlyChargePaise: owned ? 0 : 50_000,
            createdBy: null,
            updatedBy: null,
          },
          { transaction: t },
        ),
      );
      holders++;
    }
    await SlotAllotment.create(
      {
        societyId,
        slotId: slots[2]!.id,
        unitId: flats[58]!.id!,
        tenure: 'RENTED',
        source: 'ADMIN',
        status: 'ACTIVE',
        parentAllotmentId: rows[2]!.id,
        fromDate: today,
        toDate: addDaysYmd(addMonthsYmd(today, 6), -1),
        chargeMode: 'BILLING_RULE',
        monthlyChargePaise: 50_000,
        createdBy: null,
        updatedBy: null,
      },
      { transaction: t },
    );
    for (const k of [59, 60])
      await SlotAllotment.create(
        {
          societyId,
          slotId: slots[k - 1]!.id,
          unitId: flats[k]!.id!,
          tenure: 'SOCIETY_ALLOTTED',
          source: 'ADMIN',
          status: 'SCHEDULED',
          fromDate: addDaysYmd(today, 14),
          chargeMode: 'BILLING_RULE',
          monthlyChargePaise: 50_000,
          createdBy: null,
          updatedBy: null,
        },
        { transaction: t },
      );
  });
  return { created: [`${holders} holder allotments`, '1 rental', '2 scheduled allotments'], skipped: [] };
}
