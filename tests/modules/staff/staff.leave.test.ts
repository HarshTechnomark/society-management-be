import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { AuditLog, StaffAttendance, StaffShift, closeDb } from '../../../src/models';
import { setNow } from '../../../src/lib/clock';
import { resetRateLimits } from '../../../src/middlewares/rateLimit.middleware';
import { as, idem, login, memberUser } from '../../helpers/access';
import { notifiedUsers } from '../../helpers/gate';
import {
  makeHelp,
  makeLeave,
  makeShift,
  makeStaff,
  resetStaff,
  staffWorld,
  type StaffWorld,
} from '../../helpers/staff';

afterAll(closeDb);

/**
 * Part 20.3 leave (8.18 admin, 8.25 work app; BR-20-41 … 43; T20-33 leave, T20-36, T20-37, T20-42 leave, T20-21 leave ids). Clock: Monday
 * 2026-11-16 10:00 IST.
 */
let w: StaffWorld;
let other: StaffWorld;
type Client = ReturnType<typeof as>;
let supervisor: { userId: number; c: Client; work: Client; staffId: number };
beforeAll(async () => {
  await resetStaff();
  w = await staffWorld('PREMIUM');
  other = await staffWorld('PREMIUM');
  // a supervisor who is both an admin (facility manager: staff.attendance.edit) and on the staff with a work login
  const { staff } = await makeStaff(w.sid, {
    name: 'Supervisor Sam',
    category: 'SECURITY_SUPERVISOR',
    userId: w.facilityManager.userId,
    loginRoleKey: 'maintenance_staff',
  });
  const mu = await memberUser(w.society, 'maintenance_staff', { name: 'Work Sam' });
  await staff.update({ userId: mu.id });
  supervisor = {
    userId: mu.id,
    c: w.facilityManager.c,
    work: as(await login(mu, { app: 'WORK', societyId: w.sid }), 'WORK'),
    staffId: staff.id,
  };
}, 240_000);
beforeEach(async () => {
  setNow('2026-11-16T04:30:00Z');
  await resetRateLimits();
});

const adminLeave = (body: object, c = w.c) => c('post', '/staff/leave', body, { headers: idem() });

describe('admin leave (8.18)', () => {
  it('T20-36: approval puts 2 published shifts ON_LEAVE; cancel before it starts returns them to PUBLISHED', async () => {
    const { staff } = await makeStaff(w.sid, {
      userId: w.committee.userId,
      loginRoleKey: 'maintenance_staff',
    });
    const s1 = await makeShift(w.sid, staff.id, '2026-11-20');
    const s2 = await makeShift(w.sid, staff.id, '2026-11-21');
    const r = await adminLeave({
      staffId: staff.id,
      leaveType: 'SICK',
      fromDate: '2026-11-20',
      toDate: '2026-11-21',
      reason: 'Fever',
    });
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    expect(r.body.data).toMatchObject({
      personType: 'STAFF',
      leaveStatus: 'PENDING',
      leaveDays: '2.0',
      requestedVia: 'ADMIN',
      requestedByUserId: w.adminId,
      staffUserId: w.committee.userId,
      // B1: PENDING counts the shifts approval would move (read-only)
      affectedShifts: 2,
    });
    const id = r.body.data.id;
    expect((await StaffShift.findByPk(s1.id))!).toMatchObject({ status: 'PUBLISHED', leaveId: null });
    const listed = await w.c('get', '/staff/leave?leaveStatus=PENDING&limit=100');
    expect(listed.body.data.find((l: { id: number }) => l.id === id)?.affectedShifts).toBe(2);
    const a = await supervisor.c('post', `/staff/leave/${id}/approve`, { note: 'Get well', version: 1 });
    expect(a.status, JSON.stringify(a.body)).toBe(200);
    expect(a.body.data).toMatchObject({
      leaveStatus: 'APPROVED',
      affectedShifts: 2,
      decidedByName: 'Facility Manager',
      version: 2,
    });
    expect((await StaffShift.findByPk(s1.id))!).toMatchObject({ status: 'ON_LEAVE', leaveId: id });
    expect(await notifiedUsers('staff.leave_decided')).toContain(w.committee.userId);
    // T20-33: approving an APPROVED leave is 409 INVALID_STATE
    const twice = await supervisor.c('post', `/staff/leave/${id}/approve`, { version: 2 });
    expect([twice.status, twice.body.code]).toEqual([409, 'INVALID_STATE']);
    // a shift cannot be added on the leave date
    const sh = await w.c(
      'post',
      '/staff/shifts',
      {
        shifts: [
          {
            staffId: staff.id,
            dutyDate: '2026-11-20',
            shiftName: 'Extra',
            startTime: '18:00',
            endTime: '22:00',
          },
        ],
      },
      { headers: idem() },
    );
    expect([sh.status, sh.body.code]).toEqual([409, 'STAFF_ON_LEAVE']);
    const c = await w.c('post', `/staff/leave/${id}/cancel`, { reason: 'Recovered early', version: 2 });
    expect(c.status, JSON.stringify(c.body)).toBe(200);
    expect(c.body.data.leaveStatus).toBe('CANCELLED');
    expect((await StaffShift.findByPk(s1.id))!).toMatchObject({ status: 'PUBLISHED', leaveId: null });
    expect((await StaffShift.findByPk(s2.id))!.status).toBe('PUBLISHED');
    expect(await AuditLog.count({ where: { action: 'staff.leave.cancelled', entityId: String(id) } })).toBe(
      1,
    );
  });

  it('approveNow is APPROVED at once; overlap 409; range rules 422 (T20-42: 61 days); non-active staff 422; half day leaves shifts alone', async () => {
    const { staff } = await makeStaff(w.sid);
    const draft = await makeShift(w.sid, staff.id, '2026-11-25', { status: 'DRAFT' });
    const now1 = await adminLeave({
      staffId: staff.id,
      leaveType: 'CASUAL',
      fromDate: '2026-11-25',
      toDate: '2026-11-25',
      approveNow: true,
    });
    expect(now1.body.data).toMatchObject({
      leaveStatus: 'APPROVED',
      decidedByName: expect.any(String),
      affectedShifts: 1,
    });
    expect((await StaffShift.findByPk(draft.id))!.status).toBe('ON_LEAVE');
    const over = await adminLeave({
      staffId: staff.id,
      leaveType: 'CASUAL',
      fromDate: '2026-11-24',
      toDate: '2026-11-26',
    });
    expect([over.status, over.body.code]).toEqual([409, 'LEAVE_OVERLAP']);
    const cases: [object, string][] = [
      [{ fromDate: '2026-12-01', toDate: '2027-01-30' }, 'LEAVE_RANGE_INVALID'],
      [{ fromDate: '2026-12-02', toDate: '2026-12-01' }, 'LEAVE_RANGE_INVALID'],
      [{ fromDate: '2026-12-01', toDate: '2026-12-02', isHalfDay: true }, 'LEAVE_RANGE_INVALID'],
      [{ fromDate: '2026-10-10', toDate: '2026-10-10' }, 'LEAVE_RANGE_INVALID'],
    ];
    for (const [d, code] of cases) {
      const r = await adminLeave({ staffId: staff.id, leaveType: 'CASUAL', ...d });
      expect([r.status, r.body.code], JSON.stringify(d)).toEqual([422, code]);
    }
    const back = await adminLeave({
      staffId: staff.id,
      leaveType: 'UNPAID',
      fromDate: '2026-10-20',
      toDate: '2026-10-20',
    });
    expect(back.status).toBe(201);
    const half = await makeShift(w.sid, staff.id, '2026-12-03');
    const h = await adminLeave({
      staffId: staff.id,
      leaveType: 'CASUAL',
      fromDate: '2026-12-03',
      toDate: '2026-12-03',
      isHalfDay: true,
      approveNow: true,
    });
    expect(h.body.data).toMatchObject({ leaveDays: '0.5', affectedShifts: 0 });
    expect((await StaffShift.findByPk(half.id))!.status).toBe('PUBLISHED');
    const { staff: off } = await makeStaff(w.sid, { status: 'SUSPENDED' });
    const na = await adminLeave({
      staffId: off.id,
      leaveType: 'CASUAL',
      fromDate: '2026-12-01',
      toDate: '2026-12-01',
    });
    expect([na.status, na.body.code]).toEqual([422, 'STAFF_NOT_ACTIVE']);
    const ht = await adminLeave({
      staffId: staff.id,
      leaveType: 'HELP_ABSENCE',
      fromDate: '2026-12-01',
      toDate: '2026-12-01',
    });
    expect([ht.status, ht.body.code]).toEqual([400, 'VALIDATION_FAILED']);
  });

  it('reject needs a note; the list filters by status and person type (help absences); admin cancels a help absence', async () => {
    const { staff } = await makeStaff(w.sid, { name: 'Reject Me' });
    const r = await adminLeave({
      staffId: staff.id,
      leaveType: 'EARNED',
      fromDate: '2026-12-10',
      toDate: '2026-12-12',
    });
    const id = r.body.data.id;
    const noNote = await supervisor.c('post', `/staff/leave/${id}/reject`, { version: 1 });
    expect([noNote.status, noNote.body.code]).toEqual([400, 'VALIDATION_FAILED']);
    const rej = await supervisor.c('post', `/staff/leave/${id}/reject`, {
      note: 'Year-end audit week',
      version: 1,
    });
    expect(rej.body.data).toMatchObject({
      leaveStatus: 'REJECTED',
      decisionNote: 'Year-end audit week',
      staffUserId: null, // staff without a login
    });
    const list = await w.c('get', '/staff/leave', undefined, {
      query: { leaveStatus: 'REJECTED', staffId: String(staff.id) },
    });
    expect(list.status).toBe(200);
    expect(list.body.data.map((x: any) => x.id)).toEqual([id]);
    const { help } = await makeHelp(w.sid, { name: 'Away Help' });
    const abs = await makeLeave(w.sid, 'HELP', help.id, '2026-11-18', '2026-11-19');
    const hl = await w.c('get', '/staff/leave', undefined, { query: { personType: 'HELP' } });
    expect(hl.body.data.find((x: any) => x.id === abs.id)).toMatchObject({
      personType: 'HELP',
      name: 'Away Help',
      staffUserId: null,
      leaveType: 'HELP_ABSENCE',
    });
    const ca = await w.c('post', `/staff/leave/${abs.id}/cancel`, { reason: 'She is back', version: 1 });
    expect(ca.body.data.leaveStatus).toBe('CANCELLED');
    expect(
      await AuditLog.count({ where: { action: 'staff.help_absence.cancelled', entityId: String(abs.id) } }),
    ).toBe(1);
  });

  it('T20-21: another society’s leave id is 404 LEAVE_NOT_FOUND on approve, reject and cancel', async () => {
    const { staff } = await makeStaff(other.sid);
    const l = await makeLeave(other.sid, 'STAFF', staff.id, '2026-11-25', '2026-11-25', {
      leaveStatus: 'PENDING',
    });
    for (const [path, body] of [
      ['approve', { version: 1 }],
      ['reject', { note: 'Not ours here', version: 1 }],
      ['cancel', { reason: 'Not ours here', version: 1 }],
    ] as const) {
      const r = await w.c('post', `/staff/leave/${l.id}/${path}`, body);
      expect([r.status, r.body.code], path).toEqual([404, 'LEAVE_NOT_FOUND']);
    }
  });
});

describe('work app leave (8.25)', () => {
  it('T20-37: the supervisor requests leave in the work app, admins are told, and cannot approve it himself', async () => {
    const r = await supervisor.work(
      'post',
      '/work/staff/leave',
      { leaveType: 'CASUAL', fromDate: '2026-11-27', toDate: '2026-11-27', reason: 'Wedding' },
      { headers: idem() },
    );
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    expect(r.body.data).toMatchObject({
      leaveStatus: 'PENDING',
      requestedVia: 'WORK_APP',
      requestedByUserId: supervisor.userId,
      staffUserId: supervisor.userId,
    });
    expect(await notifiedUsers('staff.leave_requested')).toContain(w.adminId);
    const id = r.body.data.id;
    // the supervisor's admin login stands for the requester (one person, two apps): the decider is the requester → refused
    await StaffAttendance.update({ requestedBy: w.facilityManager.userId }, { where: { id } });
    const self = await supervisor.c('post', `/staff/leave/${id}/approve`, { version: 1 });
    expect([self.status, self.body.code]).toEqual([409, 'MAKER_CHECKER_VIOLATION']);
    const past = await supervisor.work(
      'post',
      '/work/staff/leave',
      { leaveType: 'SICK', fromDate: '2026-11-15', toDate: '2026-11-15' },
      { headers: idem() },
    );
    expect([past.status, past.body.code]).toEqual([422, 'LEAVE_RANGE_INVALID']);
    const mine = await supervisor.work('get', '/work/staff/leave');
    expect(mine.status).toBe(200);
    expect(mine.body.data[0].id).toBe(id);
  });

  it('BR-20-43: cancel while PENDING, or APPROVED before it starts; not once started; another person’s leave is 404', async () => {
    const r = await supervisor.work(
      'post',
      '/work/staff/leave',
      { leaveType: 'CASUAL', fromDate: '2026-12-14', toDate: '2026-12-15' },
      { headers: idem() },
    );
    const c = await supervisor.work('post', `/work/staff/leave/${r.body.data.id}/cancel`, { version: 1 });
    expect(c.status, JSON.stringify(c.body)).toBe(200);
    expect(c.body.data.leaveStatus).toBe('CANCELLED');
    const started = await makeLeave(w.sid, 'STAFF', supervisor.staffId, '2026-11-16', '2026-11-17', {
      requestedBy: supervisor.userId,
    });
    const s = await supervisor.work('post', `/work/staff/leave/${started.id}/cancel`, { version: 1 });
    expect([s.status, s.body.code]).toEqual([409, 'INVALID_STATE']);
    const { staff } = await makeStaff(w.sid);
    const theirs = await makeLeave(w.sid, 'STAFF', staff.id, '2026-12-20', '2026-12-20', {
      leaveStatus: 'PENDING',
    });
    const x = await supervisor.work('post', `/work/staff/leave/${theirs.id}/cancel`, { version: 1 });
    expect([x.status, x.body.code]).toEqual([404, 'LEAVE_NOT_FOUND']);
    // an admin still may cancel the started leave (past ON_LEAVE shifts stay)
    const a = await w.c('post', `/staff/leave/${started.id}/cancel`, {
      reason: 'Came back to work',
      version: 1,
    });
    expect(a.body.data.leaveStatus).toBe('CANCELLED');
  });
});
