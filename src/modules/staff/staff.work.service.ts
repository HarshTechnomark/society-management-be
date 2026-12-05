import { Op } from 'sequelize';
import { SocietyStaff, StaffAttendance, StaffShift } from '../../models';
import { ForbiddenError, UnprocessableError } from '../../utils/errors';
import type { Ctx } from '../../types/context';
import { ERR, LIMITS } from './staff.constants';
import { shiftDtos, visitDtos } from './staff.dto';
import { assertSummaryMonth, monthSummary } from './staff.attendance.reports';
import { staffPorts } from './staff.ports';
import { assertRosterRange } from './staff.rules';
import { insideSets, societyIdOf, staffSettings, todayOf } from './staff.shared';
import { addDaysYmd, monthRange } from './staff.time';
import type { ShiftDto, SummaryRowDto, VisitDto, WorkMeDto } from './staff.types';

/**
 * Part 20.3 work app reads (8.25, except `POST /work/staff/attendance` which is 20.4). Every route first resolves the caller's own staff row
 * (`userId` = caller, not deleted) or answers `403 NOT_A_STAFF_MEMBER`. The own mobile is shown unmasked (BR-20-55).
 */
export async function workStaffOf(ctx: Ctx): Promise<SocietyStaff> {
  const userId = ctx.user?.id;
  const staff = userId
    ? await SocietyStaff.findOne({ where: { societyId: societyIdOf(ctx), userId } })
    : null;
  if (!staff) throw new ForbiddenError(ERR.notAStaffMember, 'You are not on the staff of this society');
  return staff;
}

export async function workMe(ctx: Ctx, staff: SocietyStaff): Promise<WorkMeDto> {
  const sid = societyIdOf(ctx);
  const today = todayOf(ctx);
  const [settings, inside, shifts, vendor] = await Promise.all([
    staffSettings(sid),
    insideSets(sid, 'STAFF', [staff.id]),
    StaffShift.findAll({
      where: {
        societyId: sid,
        staffId: staff.id,
        dutyDate: today,
        status: { [Op.in]: ['PUBLISHED', 'ON_LEAVE'] },
      },
      order: [['startAt', 'ASC']],
    }),
    staff.vendorId ? staffPorts().vendors.get(sid, staff.vendorId) : Promise.resolve(null),
  ]);
  const open = inside.get(staff.id);
  return {
    staffId: staff.id,
    name: staff.name,
    mobile: staff.mobile,
    category: staff.category,
    status: staff.status,
    employerType: staff.employerType,
    vendorName: vendor?.name ?? null,
    photoFileId: staff.photoFileId ?? null,
    todayShifts: await shiftDtos(sid, shifts, settings.lateGraceMinutes),
    insideNow: !!open,
    openVisitInAt: open ? open.inAt.toISOString() : null,
    selfCheckInEnabled: !!settings.selfCheckInEnabled,
  };
}

/** Own PUBLISHED and ON_LEAVE shifts; range ≤ 31 days and `fromDate` ≥ today − 31 (`422 ROSTER_RANGE_TOO_LONG`). */
export async function workShifts(
  ctx: Ctx,
  staff: SocietyStaff,
  q: { fromDate: string; toDate: string },
): Promise<{ items: ShiftDto[] }> {
  const sid = societyIdOf(ctx);
  assertRosterRange(q.fromDate, q.toDate);
  if (q.fromDate < addDaysYmd(todayOf(ctx), -LIMITS.rosterMaxDays))
    throw new UnprocessableError(ERR.rosterRangeTooLong, 'Shifts are shown for the last 31 days only', [
      { field: 'fromDate', message: 'Too far back' },
    ]);
  const rows = await StaffShift.findAll({
    where: {
      societyId: sid,
      staffId: staff.id,
      dutyDate: { [Op.between]: [q.fromDate, q.toDate] },
      status: { [Op.in]: ['PUBLISHED', 'ON_LEAVE'] },
    },
    order: [
      ['startAt', 'ASC'],
      ['id', 'ASC'],
    ],
  });
  return { items: await shiftDtos(sid, rows, (await staffSettings(sid)).lateGraceMinutes) };
}

/** Own non-void visits of the month and the own 8.17 summary row. */
export async function workAttendance(
  ctx: Ctx,
  staff: SocietyStaff,
  month: string,
): Promise<{ month: string; visits: VisitDto[]; summary: SummaryRowDto }> {
  const sid = societyIdOf(ctx);
  assertSummaryMonth(month, todayOf(ctx));
  const { lateGraceMinutes } = await staffSettings(sid);
  const { from, to } = monthRange(month);
  const [visits, rows] = await Promise.all([
    StaffAttendance.findAll({
      where: {
        societyId: sid,
        recordType: 'VISIT',
        personType: 'STAFF',
        staffId: staff.id,
        voidedAt: null,
        workDate: { [Op.between]: [from, to] },
      },
      order: [['inAt', 'DESC']],
      limit: 500,
    }),
    monthSummary(sid, month, { staffIds: [staff.id], lateGraceMinutes }),
  ]);
  return { month, visits: await visitDtos(sid, visits, lateGraceMinutes), summary: rows[0]! };
}
