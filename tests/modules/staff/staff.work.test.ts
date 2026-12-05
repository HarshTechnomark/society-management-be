import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { closeDb } from '../../../src/models';
import { setNow } from '../../../src/lib/clock';
import { as, login, memberUser } from '../../helpers/access';
import {
  makeShift,
  makeStaff,
  makeVisit,
  resetStaff,
  staffWorld,
  type StaffWorld,
} from '../../helpers/staff';

afterAll(closeDb);

/** Part 20.3 work app reads (8.25): own card, shifts, attendance; `403 NOT_A_STAFF_MEMBER`; own mobile unmasked. */
let w: StaffWorld;
type Client = ReturnType<typeof as>;
let me: { c: Client; staffId: number };
let stranger: Client;
beforeAll(async () => {
  await resetStaff();
  w = await staffWorld('PREMIUM');
  const u = await memberUser(w.society, 'maintenance_staff', { name: 'Imran Shaikh' });
  const { staff } = await makeStaff(w.sid, {
    name: 'Imran Shaikh',
    category: 'ELECTRICIAN',
    mobile: '9811122233',
    userId: u.id,
    loginRoleKey: 'maintenance_staff',
  });
  me = { c: as(await login(u, { app: 'WORK', societyId: w.sid }), 'WORK'), staffId: staff.id };
  const other = await memberUser(w.society, 'maintenance_staff', { name: 'No Row' });
  stranger = as(await login(other, { app: 'WORK', societyId: w.sid }), 'WORK');
}, 240_000);
beforeEach(() => {
  setNow('2026-11-16T04:30:00Z');
});

describe('work app (8.25)', () => {
  it('GET /work/staff/me: own card with today’s shifts, inside status and the own mobile unmasked', async () => {
    const s = await makeShift(w.sid, me.staffId, '2026-11-16', { startTime: '09:00', endTime: '17:00' });
    await makeShift(w.sid, me.staffId, '2026-11-16', {
      startTime: '18:00',
      endTime: '20:00',
      status: 'DRAFT',
    });
    const v = await makeVisit(w.sid, 'STAFF', me.staffId, new Date('2026-11-16T03:35:00Z'), {
      staffShiftId: s.id,
      lateMinutes: 5,
    });
    const r = await me.c('get', '/work/staff/me');
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body.data).toMatchObject({
      staffId: me.staffId,
      name: 'Imran Shaikh',
      mobile: '9811122233',
      category: 'ELECTRICIAN',
      status: 'ACTIVE',
      employerType: 'SOCIETY',
      vendorName: null,
      insideNow: true,
      openVisitInAt: v.inAt!.toISOString(),
      selfCheckInEnabled: true,
    });
    expect(r.body.data.todayShifts.map((x: any) => [x.id, x.attendance])).toEqual([[s.id, 'PRESENT']]);
  });

  it('shifts: own PUBLISHED and ON_LEAVE only; range ≤ 31 days and not before today − 31', async () => {
    await makeShift(w.sid, me.staffId, '2026-11-18');
    await makeShift(w.sid, me.staffId, '2026-11-19', { status: 'DRAFT' });
    await makeShift(w.sid, me.staffId, '2026-11-20', { status: 'CANCELLED' });
    const { staff: mate } = await makeStaff(w.sid);
    await makeShift(w.sid, mate.id, '2026-11-18');
    const r = await me.c('get', '/work/staff/shifts', undefined, {
      query: { fromDate: '2026-11-17', toDate: '2026-11-22' },
    });
    expect(r.status).toBe(200);
    expect(r.body.data.items.map((x: any) => [x.staffId, x.dutyDate, x.status])).toEqual([
      [me.staffId, '2026-11-18', 'PUBLISHED'],
    ]);
    const long = await me.c('get', '/work/staff/shifts', undefined, {
      query: { fromDate: '2026-11-01', toDate: '2026-12-15' },
    });
    expect([long.status, long.body.code]).toEqual([422, 'ROSTER_RANGE_TOO_LONG']);
    const old = await me.c('get', '/work/staff/shifts', undefined, {
      query: { fromDate: '2026-10-01', toDate: '2026-10-10' },
    });
    expect([old.status, old.body.code]).toEqual([422, 'ROSTER_RANGE_TOO_LONG']);
  });

  it('attendance: own visits of the month and the own summary row; a future month is 400', async () => {
    await makeVisit(w.sid, 'STAFF', me.staffId, new Date('2026-11-10T04:00:00Z'), {
      outAt: new Date('2026-11-10T06:00:00Z'),
    });
    const r = await me.c('get', '/work/staff/attendance', undefined, { query: { month: '2026-11' } });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body.data.month).toBe('2026-11');
    expect(r.body.data.visits.every((x: any) => x.personId === me.staffId)).toBe(true);
    expect(r.body.data.summary).toMatchObject({
      staffId: me.staffId,
      name: 'Imran Shaikh',
      unscheduledVisits: 1,
      workedMinutes: 120,
    });
    const f = await me.c('get', '/work/staff/attendance', undefined, { query: { month: '2027-01' } });
    expect([f.status, f.body.code]).toEqual([400, 'VALIDATION_FAILED']);
  });

  it('a work user without a staff row is 403 NOT_A_STAFF_MEMBER on every work route; an admin role lacks the permission', async () => {
    for (const [m, p, q] of [
      ['get', '/work/staff/me', undefined],
      ['get', '/work/staff/shifts', { fromDate: '2026-11-16', toDate: '2026-11-20' }],
      ['get', '/work/staff/attendance', { month: '2026-11' }],
      ['get', '/work/staff/leave', undefined],
    ] as const) {
      const r = await stranger(m, p, undefined, q ? { query: q } : {});
      expect([r.status, r.body.code], p).toEqual([403, 'NOT_A_STAFF_MEMBER']);
    }
    const admin = await w.c('get', '/work/staff/me');
    expect([admin.status, admin.body.code]).toEqual([403, 'PERMISSION_DENIED']);
  });
});
