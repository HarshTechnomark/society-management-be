import { Op } from 'sequelize';
import { DomesticHelp, DomesticHelpUnit, SocietyStaff, StaffAttendance, StaffShift } from '../../models';
import { now } from '../../lib/clock';
import { demoSocietyId, type StaffSeedReport } from './staff.seed';
import { isWorkDay, lateMinutesFor, maskHas, matchShift } from './staff.rules';
import { addDaysYmd, hhmm, minutesOf, todayIn, weekdayOf, zonedToUtc } from './staff.time';

/**
 * Part 20.4 demo seeder `visits` (7.10): 30 days of closed visits in Sky Heights for every ACTIVE help with an ACTIVE link (one visit per work
 * day, from the earliest slot start to the latest slot end of her flats, a few minutes either way) and every ACTIVE staff member with a default
 * shift (each day not in `weeklyOffMask`; an overnight shift's visit ends the next morning, so past night shifts show Present). Deterministic offsets; idempotent: skipped when the society already has visits.
 */
const TZ = 'Asia/Kolkata';
const DAYS = 30;
const jitter = (a: number, b: number) => ((a * 7 + b * 13) % 11) - 5;

export async function seedVisits(): Promise<StaffSeedReport> {
  const report: StaffSeedReport = { created: [], skipped: [] };
  const demo = await demoSocietyId();
  if ('skipped' in demo) return { ...report, skipped: [demo.skipped] };
  const societyId = demo.societyId;
  if (await StaffAttendance.count({ where: { societyId, recordType: 'VISIT' } }))
    return { ...report, skipped: ['visits already present'] };
  const today = todayIn(now(), TZ);
  const at = now();
  const rows: Record<string, unknown>[] = [];
  const visit = (
    personType: 'STAFF' | 'HELP',
    personId: number,
    day: string,
    from: string,
    to: string,
    seed: number,
    toDay = day,
  ) => {
    const inAt = new Date(zonedToUtc(day, from, TZ).getTime() + jitter(seed, minutesOf(from)) * 60_000);
    const outAt = new Date(zonedToUtc(toDay, to, TZ).getTime() + jitter(seed + 3, minutesOf(to)) * 60_000);
    if (outAt > at || outAt <= inAt) return;
    // a staff visit is matched to that person's published shift (BR-20-30), so the seeded roster shows Present / Late, not Absent
    const shift = personType === 'STAFF' ? matchShift(shiftsOf.get(personId) ?? [], inAt) : null;
    rows.push({
      societyId,
      recordType: 'VISIT',
      personType,
      staffId: personType === 'STAFF' ? personId : null,
      domesticHelpId: personType === 'HELP' ? personId : null,
      workDate: day,
      staffShiftId: shift?.id ?? null,
      lateMinutes: shift ? lateMinutesFor(shift.startAt, inAt, true) : null,
      inAt,
      outAt,
      inMethod: personType === 'STAFF' ? 'SELF_QR' : 'GUARD_PASSCODE',
      outMethod: personType === 'STAFF' ? 'SELF_QR' : 'GUARD_PASSCODE',
      createdBy: null,
      updatedBy: null,
    });
  };
  const links = await DomesticHelpUnit.findAll({
    where: { societyId, status: 'ACTIVE' },
    include: [{ model: DomesticHelp, as: 'help', where: { status: 'ACTIVE' }, attributes: ['id'] }],
  });
  const byHelp = new Map<number, DomesticHelpUnit[]>();
  for (const l of links) byHelp.set(l.domesticHelpId, [...(byHelp.get(l.domesticHelpId) ?? []), l]);
  const staff = await SocietyStaff.findAll({
    where: {
      societyId,
      status: 'ACTIVE',
      defaultShiftStart: { [Op.ne]: null },
      defaultShiftEnd: { [Op.ne]: null },
    },
  });
  const shiftsOf = new Map<number, StaffShift[]>();
  for (const sh of await StaffShift.findAll({
    where: { societyId, staffId: { [Op.in]: staff.map(s => s.id) }, status: 'PUBLISHED' },
    attributes: ['id', 'staffId', 'startAt', 'endAt'],
  }))
    shiftsOf.set(sh.staffId, [...(shiftsOf.get(sh.staffId) ?? []), sh]);
  for (let d = DAYS; d >= 1; d--) {
    const day = addDaysYmd(today, -d);
    for (const [helpId, ls] of byHelp) {
      const working = ls.filter(l => isWorkDay(l.workDaysMask, day));
      if (!working.length || (helpId + d) % 13 === 0) continue; // an occasional day off
      const from = working.map(l => hhmm(l.slot1From)!).sort()[0]!;
      const to = working
        .map(l => hhmm(l.slot2To) ?? hhmm(l.slot1To)!)
        .sort()
        .reverse()[0]!;
      visit('HELP', helpId, day, from, to, helpId + d);
    }
    for (const s of staff) {
      if (maskHas(s.weeklyOffMask, weekdayOf(day))) continue;
      const from = hhmm(s.defaultShiftStart)!;
      const to = hhmm(s.defaultShiftEnd)!;
      // an overnight shift (end <= start) ends the next morning
      visit(
        'STAFF',
        s.id,
        day,
        from,
        to,
        s.id + d,
        minutesOf(to) <= minutesOf(from) ? addDaysYmd(day, 1) : day,
      );
    }
  }
  if (rows.length) await StaffAttendance.bulkCreate(rows as never);
  report.created.push(`${rows.length} visits over ${DAYS} days`);
  return report;
}
