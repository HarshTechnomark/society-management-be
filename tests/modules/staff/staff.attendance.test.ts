import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { AuditLog, StaffAttendance, StaffShift, closeDb } from '../../../src/models';
import { setNow } from '../../../src/lib/clock';
import { drainQueues } from '../../../src/lib/queue';
import { resetRateLimits } from '../../../src/middlewares/rateLimit.middleware';
import { ReadTimeoutError } from '../../../src/modules/gate/gate.public';
import { runStaffAbsenceScan } from '../../../src/modules/staff/staff.attendance.jobs';
import { staffPortCalls } from '../../../src/modules/staff/staff.ports';
import { lifecycle, staffReports, staffStats } from '../../../src/modules/staff/staff.public';
import { idem } from '../../helpers/access';
import { notifiedUsers } from '../../helpers/gate';
import { featureOff } from '../../helpers/society-setup';
import {
  makeHelp,
  makeLeave,
  makeLink,
  makeShift,
  makeStaff,
  makeVisit,
  resetStaff,
  staffWorld,
  type StaffWorld,
} from '../../helpers/staff';

afterAll(closeDb);

/**
 * Part 20.3 attendance register (8.17, BR-20-40, BR-20-44, 8.26 readers, jobs `staff-absence-scan` and `export-attendance`; T20-06 route,
 * T20-24, T20-48, T20-49, T20-21 visit ids). Clock: Monday 2026-11-16 10:00 IST.
 */
let w: StaffWorld;
let other: StaffWorld;
beforeAll(async () => {
  await resetStaff();
  w = await staffWorld('PREMIUM');
  other = await staffWorld('PREMIUM');
}, 240_000);
beforeEach(async () => {
  setNow('2026-11-16T04:30:00Z');
  staffPortCalls.length = 0;
  await resetRateLimits();
});
const touches = () => staffPortCalls.filter(c => c.fn === 'reports.touch').length;
const manual = (body: object) => w.c('post', '/staff/attendance/visits', body, { headers: idem() });

describe('manual visits, corrections and voids (BR-20-40)', () => {
  it('a manual visit is matched to the shift with lateMinutes and whole worked minutes (8.17 example)', async () => {
    const { staff } = await makeStaff(w.sid, { name: 'Ramesh Yadav' });
    const shift = await makeShift(w.sid, staff.id, '2026-11-13');
    const r = await manual({
      personType: 'STAFF',
      personId: staff.id,
      inAt: '2026-11-13T03:55:10.000Z',
      outAt: '2026-11-13T12:31:40.000Z',
      inLocationNodeId: w.gateNodeId,
      reason: 'Forgot to scan',
    });
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    expect(r.body.data).toMatchObject({
      personType: 'STAFF',
      personId: staff.id,
      name: 'Ramesh Yadav',
      workDate: '2026-11-13',
      inMethod: 'MANUAL',
      outMethod: 'MANUAL',
      shift: { id: shift.id, shiftName: 'General', startTime: '09:00' },
      lateMinutes: 25,
      isLate: true,
      workedMinutes: 516,
      missingExit: false,
      correctionReason: 'Forgot to scan',
      voided: false,
      version: 1,
    });
    expect(r.body.data.gate).toContain('Main gate');
    expect(
      await AuditLog.count({
        where: { action: 'staff.attendance.manual_created', entityId: String(r.body.data.id) },
      }),
    ).toBe(1);
    expect(touches()).toBe(1);
    // an earlier visit of the same shift becomes the first: lateness moves to it (BR-20-30 first visit only)
    const r2 = await manual({
      personType: 'STAFF',
      personId: staff.id,
      inAt: '2026-11-13T02:00:00.000Z',
      outAt: '2026-11-13T03:00:00.000Z',
      reason: 'Came early',
    });
    expect(r2.body.data).toMatchObject({ shift: { id: shift.id }, lateMinutes: 0 });
    expect((await StaffAttendance.findByPk(r.body.data.id))!.lateMinutes).toBeNull();
    // voiding the earlier one gives the lateness back
    const v = await w.c('post', `/staff/attendance/visits/${r2.body.data.id}/void`, {
      reason: 'Wrong person',
      version: 1,
    });
    expect(v.status).toBe(200);
    expect(v.body.data).toMatchObject({ voided: true, version: 2 });
    expect((await StaffAttendance.findByPk(r.body.data.id))!.lateMinutes).toBe(25);
    const edit = await w.c('patch', `/staff/attendance/visits/${r2.body.data.id}`, {
      outAt: '2026-11-13T12:00:00.000Z',
      reason: 'Fix it',
      version: 2,
    });
    expect([edit.status, edit.body.code]).toEqual([409, 'INVALID_STATE']);
    const again = await w.c('post', `/staff/attendance/visits/${r2.body.data.id}/void`, {
      reason: 'Wrong person',
      version: 2,
    });
    expect([again.status, again.body.code]).toEqual([409, 'INVALID_STATE']);
  });

  it('rules: overlap 409, times 422, unknown people 404, T20-24 accountant 403', async () => {
    const { staff } = await makeStaff(w.sid);
    await makeVisit(w.sid, 'STAFF', staff.id, new Date('2026-11-12T04:00:00Z'), {
      outAt: new Date('2026-11-12T10:00:00Z'),
    });
    const base = { personType: 'STAFF', personId: staff.id, reason: 'Manual entry' };
    const over = await manual({ ...base, inAt: '2026-11-12T09:00:00Z', outAt: '2026-11-12T11:00:00Z' });
    expect([over.status, over.body.code]).toEqual([409, 'VISIT_OVERLAP']);
    const cases: [object, string][] = [
      [{ inAt: '2026-11-12T12:00:00Z', outAt: '2026-11-12T11:00:00Z' }, 'VISIT_TIME_INVALID'],
      [{ inAt: '2026-11-16T04:00:00Z', outAt: '2026-11-16T05:00:00Z' }, 'VISIT_TIME_INVALID'],
      [{ inAt: '2026-09-01T04:00:00Z', outAt: '2026-09-01T05:00:00Z' }, 'VISIT_TIME_INVALID'],
      [{ inAt: '2026-11-10T00:00:00Z', outAt: '2026-11-11T01:00:00Z' }, 'VISIT_TIME_INVALID'],
    ];
    for (const [times, code] of cases) {
      const r = await manual({ ...base, ...times });
      expect([r.status, r.body.code], JSON.stringify(times)).toEqual([422, code]);
    }
    const t = { inAt: '2026-11-11T04:00:00Z', outAt: '2026-11-11T05:00:00Z', reason: 'Manual entry' };
    const s404 = await manual({ personType: 'STAFF', personId: 99_999_999, ...t });
    expect([s404.status, s404.body.code]).toEqual([404, 'STAFF_NOT_FOUND']);
    const { help: theirs } = await makeHelp(other.sid);
    const h404 = await manual({ personType: 'HELP', personId: theirs.id, ...t });
    expect([h404.status, h404.body.code]).toEqual([404, 'HELP_NOT_FOUND']);
    const acc = await w.accountant.c(
      'post',
      '/staff/attendance/visits',
      { ...base, ...t },
      { headers: idem() },
    );
    expect([acc.status, acc.body.code]).toEqual([403, 'PERMISSION_DENIED']);
  });

  it('a correction closes an auto-closed visit (missingExit cleared), re-derives the shift and checks the version', async () => {
    const { staff } = await makeStaff(w.sid);
    const shift = await makeShift(w.sid, staff.id, '2026-11-14', { startTime: '08:00', endTime: '16:00' });
    const at = new Date('2026-11-14T02:40:00Z'); // 08:10 IST
    const v = await makeVisit(w.sid, 'STAFF', staff.id, at, {
      outAt: at,
      method: 'SELF_QR',
      missingExit: true,
      staffShiftId: shift.id,
      lateMinutes: 10,
    });
    await v.update({ outMethod: 'AUTO_CLOSE' });
    const stale = await w.c('patch', `/staff/attendance/visits/${v.id}`, {
      outAt: '2026-11-14T10:30:00Z',
      reason: 'Left at 4',
      version: 9,
    });
    expect([stale.status, stale.body.code]).toEqual([409, 'STALE_VERSION']);
    const c = await w.c('patch', `/staff/attendance/visits/${v.id}`, {
      outAt: '2026-11-14T10:30:00Z',
      reason: 'Left at 4',
      version: 1,
    });
    expect(c.status, JSON.stringify(c.body)).toBe(200);
    expect(c.body.data).toMatchObject({
      outMethod: 'MANUAL',
      missingExit: false,
      workedMinutes: 470,
      lateMinutes: 10,
      shift: { id: shift.id },
      correctionReason: 'Left at 4',
      version: 2,
    });
    const moved = await w.c('patch', `/staff/attendance/visits/${v.id}`, {
      inAt: '2026-11-14T00:30:00Z',
      reason: 'Came earlier',
      version: 2,
    });
    expect(moved.body.data).toMatchObject({ lateMinutes: 0, workDate: '2026-11-14' });
    expect(
      await AuditLog.count({ where: { action: 'staff.attendance.corrected', entityId: String(v.id) } }),
    ).toBe(2);
    const empty = await w.c('patch', `/staff/attendance/visits/${v.id}`, { reason: 'Nothing', version: 3 });
    expect([empty.status, empty.body.code]).toEqual([400, 'VALIDATION_FAILED']);
  });

  it('T20-21: another society’s visit id is 404 ATTENDANCE_NOT_FOUND on PATCH and void', async () => {
    const { staff } = await makeStaff(other.sid);
    const v = await makeVisit(other.sid, 'STAFF', staff.id, new Date('2026-11-15T04:00:00Z'), {
      outAt: new Date('2026-11-15T05:00:00Z'),
    });
    const p = await w.c('patch', `/staff/attendance/visits/${v.id}`, {
      outAt: '2026-11-15T06:00:00Z',
      reason: 'Not ours',
      version: 1,
    });
    expect([p.status, p.body.code]).toEqual([404, 'ATTENDANCE_NOT_FOUND']);
    const x = await w.c('post', `/staff/attendance/visits/${v.id}/void`, { reason: 'Not ours', version: 1 });
    expect([x.status, x.body.code]).toEqual([404, 'ATTENDANCE_NOT_FOUND']);
  });
});

describe('register and inside', () => {
  it('lists visits by date range (≤ 62 days) with filters and pagination; inside now shows staff and help with flats', async () => {
    const { staff } = await makeStaff(w.sid, { name: 'Inside Guard', category: 'SECURITY_GUARD' });
    const { help } = await makeHelp(w.sid, { name: 'Inside Maid', helpType: 'MAID' });
    await makeLink(w.sid, help.id, w.units[0]!.id, w.adminId);
    await makeLink(w.sid, help.id, w.units[2]!.id, w.adminId);
    const sv = await makeVisit(w.sid, 'STAFF', staff.id, new Date('2026-11-16T03:00:00Z'));
    const hv = await makeVisit(w.sid, 'HELP', help.id, new Date('2026-11-16T03:10:00Z'));
    await makeVisit(w.sid, 'HELP', help.id, new Date('2026-11-15T03:10:00Z'), {
      outAt: new Date('2026-11-15T04:00:00Z'),
      voided: true,
    });
    const inside = await w.c('get', '/staff/attendance/inside');
    expect(inside.status).toBe(200);
    expect(inside.body.data.staff.find((r: any) => r.visitId === sv.id)).toMatchObject({
      name: 'Inside Guard',
      label: 'SECURITY_GUARD',
      units: [],
    });
    expect(inside.body.data.help.find((r: any) => r.visitId === hv.id)).toMatchObject({
      name: 'Inside Maid',
      label: 'MAID',
      units: [w.units[0]!.label, w.units[2]!.label].sort(),
    });
    const list = await w.c('get', '/staff/attendance', undefined, {
      query: { fromDate: '2026-11-15', toDate: '2026-11-16', domesticHelpId: String(help.id), limit: '1' },
    });
    expect(list.status).toBe(200);
    expect(list.body.pagination).toMatchObject({ total: 1, limit: 1 });
    const withVoid = await w.c('get', '/staff/attendance', undefined, {
      query: {
        fromDate: '2026-11-15',
        toDate: '2026-11-16',
        domesticHelpId: String(help.id),
        includeVoid: 'true',
      },
    });
    expect(withVoid.body.pagination.total).toBe(2);
    const long = await w.c('get', '/staff/attendance', undefined, {
      query: { fromDate: '2026-09-01', toDate: '2026-11-16' },
    });
    expect([long.status, long.body.code]).toEqual([422, 'VISIT_RANGE_INVALID']);
  });
});

describe('BR-20-44 summary, 8.26 readers', () => {
  it('T20-06 (route), T20-49: counts add up; register rows match with masked mobiles; 1 ms deadline times out', async () => {
    const { staff } = await makeStaff(w.sid, {
      name: 'Aaa Summary',
      category: 'ELECTRICIAN',
      mobile: '9876543210',
    });
    const p1 = await makeShift(w.sid, staff.id, '2026-11-02');
    const p2 = await makeShift(w.sid, staff.id, '2026-11-03');
    await makeShift(w.sid, staff.id, '2026-11-04'); // absent
    const leave = await makeLeave(w.sid, 'STAFF', staff.id, '2026-11-05', '2026-11-05');
    await makeShift(w.sid, staff.id, '2026-11-05', { status: 'ON_LEAVE', leaveId: leave.id });
    await makeShift(w.sid, staff.id, '2026-11-20'); // upcoming
    await makeShift(w.sid, staff.id, '2026-11-21', { status: 'DRAFT' }); // not scheduled
    await makeVisit(w.sid, 'STAFF', staff.id, new Date('2026-11-02T03:30:00Z'), {
      outAt: new Date('2026-11-02T12:00:00Z'),
      staffShiftId: p1.id,
      lateMinutes: 0,
    }); // 510 min, extra 30
    await makeVisit(w.sid, 'STAFF', staff.id, new Date('2026-11-03T04:00:00Z'), {
      outAt: new Date('2026-11-03T11:30:00Z'),
      staffShiftId: p2.id,
      lateMinutes: 30,
    }); // late, 450 min
    await makeVisit(w.sid, 'STAFF', staff.id, new Date('2026-11-08T04:00:00Z'), {
      outAt: new Date('2026-11-08T04:00:00Z'),
      missingExit: true,
    }); // unscheduled
    const s = await w.c('get', '/staff/attendance/summary', undefined, {
      query: { month: '2026-11', category: 'ELECTRICIAN' },
    });
    expect(s.status, JSON.stringify(s.body)).toBe(200);
    expect(s.body.data.month).toBe('2026-11');
    expect(s.body.data.lateGraceMinutes).toBe(10);
    const row = s.body.data.items.find((r: any) => r.staffId === staff.id);
    expect(row).toMatchObject({
      name: 'Aaa Summary',
      scheduledShifts: 5,
      presentShifts: 2,
      lateShifts: 1,
      absentShifts: 1,
      onLeaveShifts: 1,
      upcomingShifts: 1,
      leaveDays: '1.0',
      workedMinutes: 960,
      extraMinutes: 30,
      missingExits: 1,
      unscheduledVisits: 1,
    });
    expect(row.presentShifts + row.absentShifts + row.onLeaveShifts + row.upcomingShifts).toBe(
      row.scheduledShifts,
    );
    expect(s.body.data.totals.staff).toBe(s.body.data.items.length);
    const future = await w.c('get', '/staff/attendance/summary', undefined, { query: { month: '2026-12' } });
    expect([future.status, future.body.code]).toEqual([400, 'VALIDATION_FAILED']);
    expect((await lifecycle.monthSummary(w.sid, '2026-11', { staffIds: [staff.id] }))[0]).toEqual(row);

    const reg = await staffReports.attendanceRegister(
      w.sid,
      { month: '2026-11', category: 'ELECTRICIAN' },
      { page: 1, limit: 1000, sortBy: 'workedMinutes', sortDir: 'desc', deadlineMs: 10_000 },
    );
    expect(reg.rows[0]).toEqual({ ...row, maskedMobile: '98XXXXX210' });
    expect(reg.total).toBe(s.body.data.items.length);
    expect(reg.totals).toMatchObject({
      scheduledShifts: s.body.data.totals.scheduledShifts,
      presentShifts: s.body.data.totals.presentShifts,
    });
    await expect(
      staffReports.attendanceRegister(
        w.sid,
        { month: '2026-11' },
        { page: 1, limit: 10, sortBy: 'name', sortDir: 'asc', deadlineMs: 1 },
      ),
    ).rejects.toBeInstanceOf(ReadTimeoutError);
    await expect(
      staffReports.attendanceRegister(
        w.sid,
        { month: '2026-11' },
        { page: 1, limit: 1001, sortBy: 'name', sortDir: 'asc', deadlineMs: 1000 },
      ),
    ).rejects.toMatchObject({ code: 'VALIDATION_FAILED' });
    // an attendance write touches module 24 once, after commit
    staffPortCalls.length = 0;
    await manual({
      personType: 'STAFF',
      personId: staff.id,
      inAt: '2026-11-09T04:00:00Z',
      outAt: '2026-11-09T05:00:00Z',
      reason: 'Saturday call',
    });
    expect(touches()).toBe(1);
  });

  it('staffStats.today counts shifts, presence, absence, inside and help visits of the date', async () => {
    const sid = other.sid;
    const { staff: a } = await makeStaff(sid);
    const { staff: b } = await makeStaff(sid);
    const { help } = await makeHelp(sid);
    const sa = await makeShift(sid, a.id, '2026-11-16', { startTime: '06:00', endTime: '09:00' });
    await makeShift(sid, b.id, '2026-11-16', { startTime: '06:00', endTime: '09:00' }); // ended, no visit → absent
    await makeVisit(sid, 'STAFF', a.id, new Date('2026-11-16T00:40:00Z'), { staffShiftId: sa.id });
    await makeVisit(sid, 'HELP', help.id, new Date('2026-11-16T02:00:00Z'), {
      outAt: new Date('2026-11-16T03:00:00Z'),
    });
    await makeVisit(sid, 'HELP', help.id, new Date('2026-11-16T04:00:00Z'));
    expect(await staffStats.today(sid, '2026-11-16')).toEqual({
      shiftsScheduled: 2,
      staffPresent: 1,
      staffAbsent: 1,
      staffInside: 1,
      helpsInside: 1,
      helpVisits: 2,
    });
  });
});

describe('jobs', () => {
  it('staff-absence-scan: one digest for shifts past start + grace with no visit; a second run sends nothing', async () => {
    const { staff } = await makeStaff(w.sid, { name: 'Late Larry' });
    const { staff: here } = await makeStaff(w.sid, { name: 'Present Priya' });
    const s1 = await makeShift(w.sid, staff.id, '2026-11-16', { startTime: '09:00', endTime: '17:00' });
    const s2 = await makeShift(w.sid, here.id, '2026-11-16', { startTime: '09:00', endTime: '17:00' });
    await makeVisit(w.sid, 'STAFF', here.id, new Date('2026-11-16T03:25:00Z'), { staffShiftId: s2.id });
    const r1 = await runStaffAbsenceScan();
    expect(r1.alerted).toBeGreaterThanOrEqual(1);
    expect((await StaffShift.findByPk(s1.id))!.absentAlertedAt).not.toBeNull();
    expect((await StaffShift.findByPk(s2.id))!.absentAlertedAt).toBeNull();
    expect(await notifiedUsers('staff.staff_absent')).toContain(w.adminId);
    const r2 = await runStaffAbsenceScan();
    expect(r2.alerted).toBe(0);
  });

  it('T20-48: export October XLSX → 202 jobId, audit, the job stores an EXPORT_FILE and tells the requester', async () => {
    setNow('2026-11-16T04:30:00Z');
    const r = await w.c(
      'post',
      '/staff/attendance/exports',
      { month: '2026-10', format: 'XLSX', includeVisits: true },
      { headers: idem() },
    );
    expect(r.status, JSON.stringify(r.body)).toBe(202);
    expect(r.body.data.jobId).toMatch(new RegExp(`^staff-export:${w.sid}:`));
    expect(await AuditLog.count({ where: { action: 'staff.attendance.exported', societyId: w.sid } })).toBe(
      1,
    );
    await drainQueues();
    const stored = staffPortCalls.filter(c => c.fn === 'files.storeExport');
    expect(stored.length).toBe(1);
    expect((stored[0]!.input as any).name).toBe('staff-attendance-2026-10.xlsx');
    expect(await notifiedUsers('staff.attendance_export_ready')).toContain(w.adminId);
    const csv = await w.c(
      'post',
      '/staff/attendance/exports',
      { month: '2026-12', format: 'CSV' },
      { headers: idem() },
    );
    expect([csv.status, csv.body.code]).toEqual([400, 'VALIDATION_FAILED']);
    const acc = await w.accountant.c(
      'post',
      '/staff/attendance/exports',
      { month: '2026-10', format: 'CSV' },
      { headers: idem() },
    );
    expect(acc.status).toBe(202);
  });

  it('plan: without staff.attendance_register the register is 402', async () => {
    await featureOff(other.sid, 'staff.attendance_register');
    const r = await other.c('get', '/staff/attendance/inside');
    expect([r.status, r.body.code]).toEqual([402, 'FEATURE_NOT_IN_PLAN']);
  });
});
