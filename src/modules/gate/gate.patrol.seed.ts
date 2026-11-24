import { Op } from 'sequelize';
import { GuardDevice, GuardShift, LocationNode, Society, SocietySetting, User } from '../../models';
import { now } from '../../lib/clock';
import { SETTING } from './gate.constants';
import { scheduleSocietyRounds } from './gate.patrol.jobs';
import { addDaysToDate, localDate, localToUtc } from './gate.rules';
import type { PatrolPlan } from './gate.types';

/**
 * Part 17.1 demo seeder `devices-shifts-patrol` (7.16). The foundation demo (`seedGateDemo`) already adds the 3 devices, today's roster, the 8
 * checkpoints, the "Night round" plan and the last 7 days of rounds. This seeder tops it up so the screens stay alive on a developer database:
 * a roster for the next 3 days (day 06:00 to 18:00 and night 18:00 to 06:00, guards in turn, both gates) and the SCHEDULED rounds of the next
 * 24 hours (the `patrol-schedule` job body). Idempotent: shifts that would overlap a guard's existing shift are skipped; rounds are unique.
 */
const GUARD_MOBILES = ['9700000171', '9700000172', '9700000173'];

export async function seedDevicesShiftsPatrol(): Promise<{ created: string[]; skipped: string[] }> {
  const report = { created: [] as string[], skipped: [] as string[] };
  if (process.env.NODE_ENV === 'production') {
    report.skipped.push('production');
    return report;
  }
  const society = await Society.findOne({ where: { slug: 'sky-heights' } });
  if (!society || !(await GuardDevice.count({ where: { societyId: society.id! } }))) {
    report.skipped.push('sky-heights has no gate demo data');
    return report;
  }
  const sid = society.id!;
  const guards = await User.findAll({
    where: { mobile: { [Op.in]: GUARD_MOBILES } },
    attributes: ['id'],
    order: [['mobile', 'ASC']],
  });
  const gates = await LocationNode.findAll({
    where: { societyId: sid, areaType: 'GATE', status: 'ACTIVE' },
    order: [['id', 'ASC']],
    limit: 2,
  });
  if (!guards.length || !gates.length) {
    report.skipped.push('no demo guards or gates');
    return report;
  }

  // ---- roster: next 3 days, a day and a night shift per gate, guards in turn
  const at = now();
  const today = localDate(at);
  let shifts = 0;
  let k = 0;
  for (let d = 1; d <= 3; d++) {
    const day = addDaysToDate(today, d);
    for (const [start, end] of [
      [localToUtc(day, '06:00'), localToUtc(day, '18:00')],
      [localToUtc(day, '18:00'), localToUtc(addDaysToDate(day, 1), '06:00')],
    ] as const)
      for (const gate of gates) {
        const guardUserId = guards[k % guards.length]!.id!;
        k += 1;
        const clash = await GuardShift.count({
          where: {
            societyId: sid,
            guardUserId,
            status: { [Op.in]: ['SCHEDULED', 'ON_DUTY'] },
            plannedStart: { [Op.lt]: end },
            plannedEnd: { [Op.gt]: start },
          },
        });
        if (clash) continue;
        await GuardShift.create({
          societyId: sid,
          guardUserId,
          gateNodeId: gate.id,
          plannedStart: start,
          plannedEnd: end,
          status: 'SCHEDULED',
          startedAt: null,
          startDeviceId: null,
          sessionId: null,
          endedAt: null,
          endReason: null,
          handoverNote: null,
          handoverChecklist: null,
          handoverSnapshot: null,
          handoverToUserId: null,
          handoverAcknowledgedAt: null,
          handoverAcknowledgedBy: null,
          cancelReason: null,
          createdBy: null,
          updatedBy: null,
        });
        shifts += 1;
      }
  }
  if (shifts) report.created.push(`${shifts} roster shifts (next 3 days)`);
  else report.skipped.push('roster of the next 3 days already there');

  // ---- the SCHEDULED rounds of the next 24 hours
  const setting = await SocietySetting.findOne({
    where: { societyId: sid, settingKey: SETTING.patrolPlans },
  });
  const plans = (setting?.valueJson as PatrolPlan[] | null) ?? [];
  const rounds = plans.length ? await scheduleSocietyRounds(sid, plans, at) : 0;
  if (rounds) report.created.push(`${rounds} scheduled patrol rounds (next 24 hours)`);
  else report.skipped.push('patrol rounds of the next 24 hours already there');
  return report;
}
