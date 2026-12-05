import { Op } from 'sequelize';
import { SocietyStaff, StaffAttendance, StaffShift } from '../../models';
import { now } from '../../lib/clock';
import { demoSocietyId, type StaffSeedReport } from './staff.seed';
import { maskHas } from './staff.rules';
import { addDaysYmd, datesBetween, hhmm, shiftInstants, todayIn, weekdayOf } from './staff.time';

/**
 * Part 20.3 demo seed (7.10, Sky Heights only): `roster` = PUBLISHED shifts from the staff members' default shifts for the current and the next
 * week (Monday to Sunday, weekly offs skipped); `leave` = one PENDING casual leave next week. Idempotent; reads the staff of 20.1's seeder.
 */
export async function seedRosterDemo(): Promise<StaffSeedReport> {
  const report: StaffSeedReport = { created: [], skipped: [] };
  const d = await demoSocietyId();
  if ('skipped' in d) return { created: [], skipped: [d.skipped] };
  const societyId = d.societyId;
  const today = todayIn(now());
  const monday = addDaysYmd(today, -((weekdayOf(today) + 6) % 7));
  const dates = datesBetween(monday, addDaysYmd(monday, 13));
  const staff = await SocietyStaff.findAll({
    where: { societyId, status: 'ACTIVE' },
    order: [['id', 'ASC']],
  });
  let created = 0;
  for (const s of staff) {
    const start = hhmm(s.defaultShiftStart);
    const end = hhmm(s.defaultShiftEnd);
    if (!start || !end) continue;
    const existing = new Set(
      (
        await StaffShift.findAll({
          where: { societyId, staffId: s.id, dutyDate: { [Op.in]: dates }, status: { [Op.ne]: 'CANCELLED' } },
          attributes: ['dutyDate'],
        })
      ).map(x => x.dutyDate),
    );
    for (const day of dates) {
      if (existing.has(day) || maskHas(s.weeklyOffMask, weekdayOf(day))) continue;
      const inst = shiftInstants(day, start, end);
      await StaffShift.create({
        societyId,
        staffId: s.id,
        dutyDate: day,
        shiftName: (s.defaultShiftName ?? 'General').slice(0, 40),
        startTime: start,
        endTime: end,
        startAt: inst.startAt,
        endAt: inst.endAt,
        status: 'PUBLISHED',
        source: 'GENERATED',
        publishedAt: now(),
        createdBy: null,
        updatedBy: null,
      });
      created++;
    }
  }
  if (created) report.created.push(`${created} published shifts (${dates[0]} to ${dates[13]})`);
  else report.skipped.push(staff.length ? 'roster already seeded' : 'no staff to roster');
  return report;
}

export async function seedLeaveDemo(): Promise<StaffSeedReport> {
  const d = await demoSocietyId();
  if ('skipped' in d) return { created: [], skipped: [d.skipped] };
  const societyId = d.societyId;
  const pending = await StaffAttendance.count({
    where: { societyId, recordType: 'LEAVE', personType: 'STAFF', leaveStatus: 'PENDING' },
  });
  if (pending) return { created: [], skipped: ['pending leave exists'] };
  const staff = await SocietyStaff.findOne({
    where: { societyId, status: 'ACTIVE', category: 'HOUSEKEEPING' },
    order: [['id', 'ASC']],
  });
  const who =
    staff ?? (await SocietyStaff.findOne({ where: { societyId, status: 'ACTIVE' }, order: [['id', 'ASC']] }));
  if (!who) return { created: [], skipped: ['no staff for leave'] };
  const from = addDaysYmd(todayIn(now()), 8);
  const to = addDaysYmd(from, 1);
  await StaffAttendance.create({
    societyId,
    recordType: 'LEAVE',
    personType: 'STAFF',
    staffId: who.id,
    leaveType: 'CASUAL',
    leaveFrom: from,
    leaveTo: to,
    isHalfDay: false,
    leaveDays: '2.0',
    leaveStatus: 'PENDING',
    leaveReason: 'Family function in the village',
    requestedBy: who.userId ?? null,
    requestedVia: who.userId ? 'WORK_APP' : 'ADMIN',
    createdBy: who.userId ?? null,
    updatedBy: null,
  } as never);
  return { created: [`PENDING casual leave for ${who.name} (${from} to ${to})`], skipped: [] };
}
