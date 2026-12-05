import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { AuditLog, StaffShift, closeDb } from '../../../src/models';
import { setNow } from '../../../src/lib/clock';
import { resetRateLimits } from '../../../src/middlewares/rateLimit.middleware';
import { staffPortCalls } from '../../../src/modules/staff/staff.ports';
import { idem } from '../../helpers/access';
import { notifiedUsers } from '../../helpers/gate';
import { featureOff } from '../../helpers/society-setup';
import {
  makeLeave,
  makeShift,
  makeStaff,
  resetStaff,
  staffWorld,
  type StaffWorld,
} from '../../helpers/staff';

afterAll(closeDb);

/** Part 20.3 roster (8.16; BR-20-38, 39, 46, 47; T20-13, T20-14, T20-33, T20-42, T20-21 shift ids). Clock: Monday 2026-11-16 10:00 IST. */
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

const row = (
  staffId: number,
  dutyDate: string,
  startTime = '09:00',
  endTime = '17:00',
  extra: object = {},
) => ({
  staffId,
  dutyDate,
  shiftName: 'General',
  startTime,
  endTime,
  ...extra,
});
const create = (shifts: object[], publish = false) =>
  w.c('post', '/staff/shifts', { shifts, publish }, { headers: idem() });

describe('POST /staff/shifts (BR-20-38)', () => {
  it('creates rows in one transaction (published, audited) and the roster lists them by start', async () => {
    const { staff } = await makeStaff(w.sid, { name: 'Roster One' });
    const r = await create(
      [row(staff.id, '2026-11-18'), row(staff.id, '2026-11-17', '22:00', '06:00')],
      true,
    );
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    expect(r.body.data.created).toBe(2);
    expect(r.body.data.items.map((s: any) => s.dutyDate)).toEqual(['2026-11-17', '2026-11-18']);
    const night = r.body.data.items[0];
    expect(night).toMatchObject({
      staffName: 'Roster One',
      startTime: '22:00',
      endTime: '06:00',
      startAt: '2026-11-17T16:30:00.000Z',
      endAt: '2026-11-18T00:30:00.000Z',
      status: 'PUBLISHED',
      attendance: 'UPCOMING',
      version: 1,
    });
    expect(
      await AuditLog.count({ where: { action: 'staff.shift.created', societyId: w.sid } }),
    ).toBeGreaterThanOrEqual(2);
    expect(staffPortCalls.some(c => c.fn === 'reports.touch')).toBe(true);
    const list = await w.c('get', '/staff/shifts', undefined, {
      query: { fromDate: '2026-11-16', toDate: '2026-11-22', staffId: String(staff.id) },
    });
    expect(list.status).toBe(200);
    expect(list.body.data.items.map((s: any) => s.id)).toEqual(r.body.data.items.map((s: any) => s.id));
    const long = await w.c('get', '/staff/shifts', undefined, {
      query: { fromDate: '2026-11-01', toDate: '2026-12-15' },
    });
    expect([long.status, long.body.code]).toEqual([422, 'ROSTER_RANGE_TOO_LONG']);
  });

  it('T20-13: an overlapping shift (14:00–22:00 vs 20:00–04:00) is 409 SHIFT_OVERLAP naming the clashing id', async () => {
    const { staff } = await makeStaff(w.sid);
    const s1 = await makeShift(w.sid, staff.id, '2026-11-19', { startTime: '14:00', endTime: '22:00' });
    const r = await create([row(staff.id, '2026-11-19', '20:00', '04:00')]);
    expect([r.status, r.body.code]).toEqual([409, 'SHIFT_OVERLAP']);
    expect(r.body.errors[0]).toMatchObject({ field: 'shifts.0.startTime', index: 0, shiftIds: [s1.id] });
    // rows of one request clash with each other too; nothing is written
    const before = await StaffShift.count({ where: { staffId: staff.id } });
    const r2 = await create([
      row(staff.id, '2026-11-20', '09:00', '17:00'),
      row(staff.id, '2026-11-20', '16:00', '20:00'),
    ]);
    expect([r2.status, r2.body.code, r2.body.errors[0].index]).toEqual([409, 'SHIFT_OVERLAP', 1]);
    expect(await StaffShift.count({ where: { staffId: staff.id } })).toBe(before);
  });

  it('T20-42 and the row rules: duration, date range, status, approved leave, unknown staff and post', async () => {
    const { staff } = await makeStaff(w.sid);
    const { staff: off } = await makeStaff(w.sid, { status: 'SUSPENDED' });
    await makeLeave(w.sid, 'STAFF', staff.id, '2026-11-24', '2026-11-24');
    const one = async (r: object) => {
      const res = await create([r]);
      return [res.status, res.body.code, res.body.errors?.[0]?.field];
    };
    expect(await one(row(staff.id, '2026-11-21', '09:00', '09:30'))).toEqual([
      422,
      'SHIFT_TIME_INVALID',
      'shifts.0.endTime',
    ]);
    expect(await one(row(staff.id, '2026-11-08'))).toEqual([
      422,
      'SHIFT_DATE_OUT_OF_RANGE',
      'shifts.0.dutyDate',
    ]);
    expect(await one(row(staff.id, '2027-02-20'))).toEqual([
      422,
      'SHIFT_DATE_OUT_OF_RANGE',
      'shifts.0.dutyDate',
    ]);
    expect(await one(row(off.id, '2026-11-21'))).toEqual([422, 'STAFF_NOT_ACTIVE', 'shifts.0.staffId']);
    expect(await one(row(staff.id, '2026-11-24'))).toEqual([409, 'STAFF_ON_LEAVE', 'shifts.0.dutyDate']);
    const { staff: theirs } = await makeStaff(other.sid);
    expect(await one(row(theirs.id, '2026-11-21'))).toEqual([404, 'STAFF_NOT_FOUND', 'shifts.0.staffId']);
    expect(
      await one(row(staff.id, '2026-11-21', '09:00', '17:00', { locationNodeId: other.gateNodeId })),
    ).toEqual([404, 'LOCATION_NOT_FOUND', 'shifts.0.locationNodeId']);
    const post = await create([
      row(staff.id, '2026-11-21', '09:00', '17:00', { locationNodeId: w.gateNodeId }),
    ]);
    expect(post.status, JSON.stringify(post.body)).toBe(201);
    expect(post.body.data.items[0].postLabel).toContain('Main gate');
    const bad = await w.c('post', '/staff/shifts', { shifts: [], publish: false }, { headers: idem() });
    expect([bad.status, bad.body.code]).toEqual([400, 'VALIDATION_FAILED']);
  });
});

describe('PATCH and cancel (BR-20-39)', () => {
  it('editing a PUBLISHED shift tells the login; stale version 409; cancel; cancelled or ended shifts are 409 INVALID_STATE', async () => {
    const { staff } = await makeStaff(w.sid, {
      userId: w.facilityManager.userId,
      loginRoleKey: 'maintenance_staff',
    });
    const s = await makeShift(w.sid, staff.id, '2026-11-25');
    const p = await w.c('patch', `/staff/shifts/${s.id}`, {
      startTime: '08:00',
      endTime: '16:00',
      version: 1,
    });
    expect(p.status, JSON.stringify(p.body)).toBe(200);
    expect(p.body.data).toMatchObject({
      startTime: '08:00',
      endTime: '16:00',
      version: 2,
      startAt: '2026-11-25T02:30:00.000Z',
    });
    expect(await notifiedUsers('staff.shift_changed')).toContain(w.facilityManager.userId);
    const stale = await w.c('patch', `/staff/shifts/${s.id}`, { note: 'x', version: 1 });
    expect([stale.status, stale.body.code]).toEqual([409, 'STALE_VERSION']);
    const short = await w.c('post', `/staff/shifts/${s.id}/cancel`, { reason: 'no', version: 2 });
    expect([short.status, short.body.code]).toEqual([400, 'VALIDATION_FAILED']);
    const c = await w.c('post', `/staff/shifts/${s.id}/cancel`, { reason: 'Pump repair moved', version: 2 });
    expect(c.status).toBe(200);
    expect(c.body.data).toMatchObject({
      status: 'CANCELLED',
      cancelReason: 'Pump repair moved',
      attendance: null,
    });
    const again = await w.c('post', `/staff/shifts/${s.id}/cancel`, {
      reason: 'Pump repair moved',
      version: 3,
    });
    expect([again.status, again.body.code]).toEqual([409, 'INVALID_STATE']);
    const past = await makeShift(w.sid, staff.id, '2026-11-14');
    const e = await w.c('patch', `/staff/shifts/${past.id}`, { note: 'late edit', version: 1 });
    expect([e.status, e.body.code]).toEqual([409, 'INVALID_STATE']);
  });

  it('T20-21: another society’s shift id is 404 SHIFT_NOT_FOUND on PATCH and cancel', async () => {
    const { staff } = await makeStaff(other.sid);
    const s = await makeShift(other.sid, staff.id, '2026-11-25');
    const p = await w.c('patch', `/staff/shifts/${s.id}`, { note: 'x', version: 1 });
    expect([p.status, p.body.code]).toEqual([404, 'SHIFT_NOT_FOUND']);
    const c = await w.c('post', `/staff/shifts/${s.id}/cancel`, { reason: 'Not ours at all', version: 1 });
    expect([c.status, c.body.code]).toEqual([404, 'SHIFT_NOT_FOUND']);
  });
});

describe('generate and publish (BR-20-46, BR-20-47)', () => {
  it('T20-14: a week for 3 staff with Sunday off and one approved leave day: 17 created; weeklyOff 3, onLeave 1', async () => {
    const ids: number[] = [];
    for (const name of ['Gen A', 'Gen B', 'Gen C'])
      ids.push(
        (
          await makeStaff(w.sid, {
            name,
            defaultShiftStart: '09:00',
            defaultShiftEnd: '18:00',
            weeklyOffMask: 1,
          })
        ).staff.id,
      );
    const { staff: noDefault } = await makeStaff(w.sid, { name: 'No Default' });
    const body = { fromDate: '2026-11-30', toDate: '2026-12-06', staffIds: [...ids, noDefault.id] };
    const g = await w.c('post', '/staff/shifts/generate', body, { headers: idem() });
    expect(g.status, JSON.stringify(g.body)).toBe(200);
    expect(g.body.data.created).toBe(18);
    expect(g.body.data.skipped).toMatchObject({ weeklyOff: 3, onLeave: 0, noDefault: 7 });
    await makeLeave(w.sid, 'STAFF', ids[2]!, '2026-11-20', '2026-11-20');
    const g2 = await w.c(
      'post',
      '/staff/shifts/generate',
      { fromDate: '2026-11-16', toDate: '2026-11-22', staffIds: ids },
      { headers: idem() },
    );
    expect(g2.body.data).toEqual({
      created: 17,
      skipped: { weeklyOff: 3, onLeave: 1, existing: 0, holiday: 0, noDefault: 0 },
    });
    const g3 = await w.c(
      'post',
      '/staff/shifts/generate',
      { fromDate: '2026-11-16', toDate: '2026-11-22', staffIds: ids },
      { headers: idem() },
    );
    expect(g3.body.data.created).toBe(0);
    expect(g3.body.data.skipped.existing).toBe(17);
    const drafts = await StaffShift.findAll({ where: { staffId: ids[0]!, dutyDate: '2026-11-17' } });
    expect(drafts[0]).toMatchObject({ status: 'DRAFT', source: 'GENERATED', shiftName: 'General' });
    const past = await w.c(
      'post',
      '/staff/shifts/generate',
      { fromDate: '2026-11-15', toDate: '2026-11-20' },
      { headers: idem() },
    );
    expect([past.status, past.body.code]).toEqual([422, 'ROSTER_RANGE_TOO_LONG']);
    expect(await AuditLog.count({ where: { action: 'staff.shift.generated', societyId: w.sid } })).toBe(3);
  });

  it('T20-33: publish turns drafts PUBLISHED, tells logins once each; a CANCELLED shift publishes nothing', async () => {
    const { staff } = await makeStaff(w.sid, {
      userId: w.accountant.userId,
      loginRoleKey: 'maintenance_staff',
    });
    await makeShift(w.sid, staff.id, '2026-12-08', { status: 'DRAFT' });
    await makeShift(w.sid, staff.id, '2026-12-09', { status: 'DRAFT' });
    const cancelled = await makeShift(w.sid, staff.id, '2026-12-10', { status: 'CANCELLED' });
    const p = await w.c('post', '/staff/shifts/publish', {
      fromDate: '2026-12-08',
      toDate: '2026-12-10',
      staffIds: [staff.id],
    });
    expect(p.status, JSON.stringify(p.body)).toBe(200);
    expect(p.body.data).toEqual({ published: 2 });
    expect(await notifiedUsers('staff.roster_published')).toContain(w.accountant.userId);
    expect(await StaffShift.count({ where: { staffId: staff.id, status: 'PUBLISHED' } })).toBe(2);
    expect((await StaffShift.findByPk(cancelled.id))!.status).toBe('CANCELLED');
    const again = await w.c('post', '/staff/shifts/publish', {
      fromDate: '2026-12-10',
      toDate: '2026-12-10',
    });
    expect(again.body.data).toEqual({ published: 0 });
  });
});

describe('plan and permissions', () => {
  it('without staff.shifts_and_rosters the roster is 402; the accountant (V X) cannot create shifts', async () => {
    const r = await w.accountant.c(
      'post',
      '/staff/shifts',
      { shifts: [row(1, '2026-11-20')] },
      { headers: idem() },
    );
    expect([r.status, r.body.code]).toEqual([403, 'PERMISSION_DENIED']);
    const read = await w.accountant.c('get', '/staff/shifts', undefined, {
      query: { fromDate: '2026-11-16', toDate: '2026-11-22' },
    });
    expect(read.status).toBe(200);
    await featureOff(other.sid, 'staff.shifts_and_rosters');
    const g = await other.c('post', '/staff/shifts/publish', {
      fromDate: '2026-11-16',
      toDate: '2026-11-22',
    });
    expect([g.status, g.body.code]).toEqual([402, 'FEATURE_NOT_IN_PLAN']);
  });
});
