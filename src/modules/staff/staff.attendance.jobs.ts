import ExcelJS from 'exceljs';
import { Op } from 'sequelize';
import { Society, SocietyStaff, StaffAttendance, StaffShift } from '../../models';
import { now } from '../../lib/clock';
import { logger } from '../../lib/logger';
import { registerProcessor, registerRepeatable, type JobData } from '../../lib/queue';
import { toCsv } from '../society-setup/society-setup.csv';
import { JOBS, JOB_SCHEDULE, NOTIFY, PERM, STAFF_QUEUE } from './staff.constants';
import { visitDtos } from './staff.dto';
import { jobMayRun } from './staff.jobs';
import { staffPorts } from './staff.ports';
import { monthSummary, totalsOf } from './staff.attendance.reports';
import type { ExportJobData } from './staff.attendance.service';
import { membersWith, staffSettings, staffTx, notifyAfterCommit, toRecipients } from './staff.shared';
import { monthRange } from './staff.time';
import type { SummaryRowDto, VisitDto } from './staff.types';
import { notify } from '../communication/communication.public';

/**
 * Part 20.3 jobs of queue `staff` (9.1): `staff-absence-scan` (every 5 minutes, BR-20-37 staff digest: PUBLISHED shifts whose `startAt +
 * lateGrace` passed within the last 3 hours with no matched visit, alerted once through a guarded `absentAlertedAt` UPDATE, one
 * `staff.staff_absent` per society to members with `staff.attendance.edit`) and `export-attendance` (on demand, 8.17).
 */
const WINDOW_MS = 3 * 3_600_000;
const MAX_GRACE_MS = 120 * 60_000;

export async function runStaffAbsenceScan(at: Date = now()): Promise<{ alerted: number; societies: number }> {
  const out = { alerted: 0, societies: 0 };
  const candidateWhere = {
    status: 'PUBLISHED',
    absentAlertedAt: null,
    startAt: { [Op.gt]: new Date(at.getTime() - WINDOW_MS - MAX_GRACE_MS), [Op.lte]: at },
  };
  const societies = (await StaffShift.findAll({
    where: candidateWhere,
    attributes: ['societyId'],
    group: ['societyId'],
    raw: true,
  })) as unknown as { societyId: number }[];
  for (const { societyId } of societies) {
    try {
      if (!(await jobMayRun(societyId, JOBS.staffAbsenceScan))) continue;
      const settings = await staffSettings(societyId);
      if (!settings.staffAbsenceAlerts) continue;
      const graceMs = settings.lateGraceMinutes * 60_000;
      const shifts = await StaffShift.findAll({
        where: {
          ...candidateWhere,
          societyId,
          startAt: {
            [Op.gt]: new Date(at.getTime() - graceMs - WINDOW_MS),
            [Op.lte]: new Date(at.getTime() - graceMs),
          },
        },
        attributes: ['id', 'staffId'],
      });
      if (!shifts.length) continue;
      const matched = new Set(
        (
          await StaffAttendance.findAll({
            where: {
              societyId,
              recordType: 'VISIT',
              voidedAt: null,
              staffShiftId: { [Op.in]: shifts.map(s => s.id) },
            },
            attributes: ['staffShiftId'],
          })
        ).map(v => Number(v.staffShiftId)),
      );
      const absent = shifts.filter(s => !matched.has(s.id));
      if (!absent.length) continue;
      await staffTx(async t => {
        const changed: number[] = [];
        for (const s of absent) {
          const [n] = await StaffShift.update(
            { absentAlertedAt: at },
            { where: { id: s.id, societyId, status: 'PUBLISHED', absentAlertedAt: null }, transaction: t },
          );
          if (n === 1) changed.push(s.staffId);
        }
        if (!changed.length) return;
        const staff = await SocietyStaff.findAll({
          where: { societyId, id: { [Op.in]: [...new Set(changed)] } },
          attributes: ['id', 'name'],
          order: [['name', 'ASC']],
          paranoid: false,
          transaction: t,
        });
        const names = staff
          .map(s => s.name)
          .join(', ')
          .slice(0, 500);
        const recipients = toRecipients(await membersWith(societyId, PERM.attendanceEdit));
        notifyAfterCommit(t, NOTIFY.staffAbsent, recipients, { count: staff.length, names }, { societyId });
        out.alerted += changed.length;
        out.societies++;
      });
    } catch (err) {
      logger.error({ err, societyId }, 'staff absence scan failed for a society');
    }
  }
  return out;
}

// ------------------------------------------------------------------ export-attendance (8.17)
const SUMMARY_HEADER = [
  'Staff id',
  'Name',
  'Category',
  'Employer',
  'Scheduled shifts',
  'Present shifts',
  'Late shifts',
  'Absent shifts',
  'On leave shifts',
  'Upcoming shifts',
  'Leave days',
  'Worked minutes',
  'Extra minutes',
  'Missing exits',
  'Unscheduled visits',
];
const summaryLine = (r: SummaryRowDto): (string | number)[] => [
  r.staffId,
  r.name,
  r.category,
  r.employerType,
  r.scheduledShifts,
  r.presentShifts,
  r.lateShifts,
  r.absentShifts,
  r.onLeaveShifts,
  r.upcomingShifts,
  r.leaveDays,
  r.workedMinutes,
  r.extraMinutes,
  r.missingExits,
  r.unscheduledVisits,
];
const VISIT_HEADER = [
  'Visit id',
  'Person',
  'Name',
  'Work date',
  'In (UTC)',
  'Out (UTC)',
  'Shift',
  'Late minutes',
  'Worked minutes',
  'Missing exit',
];
const visitLine = (v: VisitDto): (string | number)[] => [
  v.id,
  v.personType,
  v.name,
  v.workDate,
  v.inAt,
  v.outAt ?? '',
  v.shift?.shiftName ?? '',
  v.lateMinutes ?? '',
  v.workedMinutes ?? '',
  v.missingExit ? 'yes' : 'no',
];

export async function buildExport(
  d: ExportJobData,
): Promise<{ content: Buffer; contentType: string; name: string }> {
  const { lateGraceMinutes } = await staffSettings(d.societyId);
  const items = await monthSummary(d.societyId, d.month, { lateGraceMinutes });
  const totals = totalsOf(items);
  let visits: VisitDto[] = [];
  if (d.includeVisits) {
    const { from, to } = monthRange(d.month);
    const rows = await StaffAttendance.findAll({
      where: {
        societyId: d.societyId,
        recordType: 'VISIT',
        personType: 'STAFF',
        voidedAt: null,
        workDate: { [Op.between]: [from, to] },
      },
      order: [['inAt', 'ASC']],
      limit: 50_000,
    });
    visits = await visitDtos(d.societyId, rows, lateGraceMinutes);
  }
  const totalLine = [
    '',
    'Total',
    '',
    '',
    totals.scheduledShifts,
    totals.presentShifts,
    '',
    totals.absentShifts,
    totals.onLeaveShifts,
    totals.upcomingShifts,
  ];
  const base = `staff-attendance-${d.month}`;
  if (d.format === 'CSV') {
    const rows: (string | number)[][] = [...items.map(summaryLine), totalLine];
    if (visits.length) rows.push([], VISIT_HEADER, ...visits.map(visitLine));
    return { content: toCsv(SUMMARY_HEADER, rows), contentType: 'text/csv', name: `${base}.csv` };
  }
  const society = await Society.findByPk(d.societyId, { attributes: ['name'] });
  const wb = new ExcelJS.Workbook();
  const ws = wb.addWorksheet('Summary');
  ws.addRow([society?.name ?? '']).font = { bold: true, size: 13 };
  ws.addRow([`Staff attendance ${d.month}`]).font = { bold: true };
  ws.addRow([]);
  ws.addRow(SUMMARY_HEADER).font = { bold: true };
  for (const r of items) ws.addRow(summaryLine(r).map((x, i) => (i === 10 ? Number(x) : x)));
  ws.addRow(totalLine).font = { bold: true };
  if (d.includeVisits) {
    const vs = wb.addWorksheet('Visits');
    vs.addRow(VISIT_HEADER).font = { bold: true };
    for (const v of visits) vs.addRow(visitLine(v));
  }
  return {
    content: Buffer.from(await wb.xlsx.writeBuffer()),
    contentType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    name: `${base}.xlsx`,
  };
}

export async function runExportAttendance(data: JobData): Promise<{ fileId: number } | null> {
  const d = data as ExportJobData;
  if (!(await jobMayRun(d.societyId, JOBS.exportAttendance))) return null;
  const file = await buildExport(d);
  const { fileId } = await staffPorts().files.storeExport({
    societyId: d.societyId,
    name: file.name,
    content: file.content,
    contentType: file.contentType,
    ownerUserId: d.userId,
  });
  try {
    await notify(
      NOTIFY.attendanceExportReady,
      toRecipients([d.userId]),
      {
        month: d.month,
        format: d.format,
        link: '',
      },
      { societyId: d.societyId },
    );
  } catch (err) {
    logger.error({ err }, 'staff export notify failed');
  }
  return { fileId };
}

export function registerAttendanceJobs(): void {
  registerProcessor(STAFF_QUEUE, JOBS.staffAbsenceScan, () => runStaffAbsenceScan());
  registerRepeatable(STAFF_QUEUE, JOBS.staffAbsenceScan, JOB_SCHEDULE[JOBS.staffAbsenceScan]);
  registerProcessor(STAFF_QUEUE, JOBS.exportAttendance, data => runExportAttendance(data));
}
