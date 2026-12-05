import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import {
  AuditLog,
  DomesticHelp,
  DomesticHelpUnit,
  Society,
  SocietyStaff,
  StaffAttendance,
  StaffVerification,
  closeDb,
  sequelize,
} from '../../../src/models';
import { now, setNow } from '../../../src/lib/clock';
import { resetRateLimits } from '../../../src/middlewares/rateLimit.middleware';
import { flushAcl } from '../../../src/modules/access-control/access-control.cache';
import { checkinCode } from '../../../src/modules/staff/staff.credentials';
import {
  runAbsenceScan,
  runAutoCloseVisits,
  runRetention,
} from '../../../src/modules/staff/staff.presence.jobs';
import { seedHelps, seedReviews } from '../../../src/modules/staff/staff.helps.seed';
import { seedStaffPeople } from '../../../src/modules/staff/staff.people.seed';
import { seedVisits } from '../../../src/modules/staff/staff.presence.seed';
import { staffAttendance } from '../../../src/modules/staff/staff.public';
import { lifecycleColumns, login, as, memberUser } from '../../helpers/access';
import { setSetting } from '../../helpers/committee';
import { ceid, notifiedUsers } from '../../helpers/gate';
import { featureOff, makeBuilding, makeUnit } from '../../helpers/society-setup';
import {
  makeHelp,
  makeLeave,
  makeLink,
  makeShift,
  makeStaff,
  makeVerification,
  makeVisit,
  resetStaff,
  scount,
  staffWorld,
  type StaffWorld,
} from '../../helpers/staff';

afterAll(closeDb);

describe('20.4 self check-in, guard duty, jobs and seed', () => {
  let w: StaffWorld;
  beforeEach(async () => {
    await resetStaff();
    await resetRateLimits();
    w = await staffWorld('PREMIUM');
  });

  async function staffUser(status: 'ACTIVE' | 'SUSPENDED' = 'ACTIVE') {
    const u = await memberUser(w.society, 'maintenance_staff', { name: 'Ramesh Yadav' });
    const { staff } = await makeStaff(w.sid, { userId: u.id, loginRoleKey: 'maintenance_staff', status });
    return { staff, c: as(await login(u, { app: 'WORK', societyId: w.sid }), 'WORK'), userId: u.id };
  }
  const checkIn = (c: ReturnType<typeof as>, o: Record<string, unknown> = {}) =>
    c('post', '/work/staff/attendance', {
      clientEventId: ceid(),
      direction: 'IN',
      checkinCode: checkinCode(w.sid, now()),
      ...o,
    });

  it('self check-in: IN and OUT with SELF_QR, shift matched; replay; expired and foreign codes refused', async () => {
    const s = await staffUser();
    const shift = await makeShift(w.sid, s.staff.id, '2026-11-16', { startTime: '10:00', endTime: '18:00' });
    const id = ceid();
    const r = await checkIn(s.c, { clientEventId: id });
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    expect(r.body.data).toMatchObject({
      personType: 'STAFF',
      personId: s.staff.id,
      direction: 'IN',
      lateMinutes: 0,
    });
    const v = (await StaffAttendance.findByPk(r.body.data.visitId))!;
    expect([v.inMethod, v.inRecordedBy, v.staffShiftId]).toEqual(['SELF_QR', s.userId, shift.id]);
    const again = await checkIn(s.c, { clientEventId: id });
    expect([again.status, again.body.data.replayed]).toEqual([200, true]);
    const old = checkinCode(w.sid, new Date(now().getTime() - 3 * 60_000));
    expect((await checkIn(s.c, { direction: 'OUT', checkinCode: old })).body.code).toBe(
      'CHECKIN_CODE_EXPIRED',
    );
    expect(
      (await checkIn(s.c, { direction: 'OUT', checkinCode: checkinCode(w.sid + 1, now()) })).body.code,
    ).toBe('CHECKIN_CODE_INVALID');
    const out = await checkIn(s.c, { direction: 'OUT' });
    expect([out.status, out.body.data.outAt]).toEqual([201, now().toISOString()]);
  });

  it('T20-20 no staff row → 403 NOT_A_STAFF_MEMBER; SUSPENDED staff → 422 STAFF_NOT_ACTIVE; setting off → 422; SUSPENDED society still works', async () => {
    const u = await memberUser(w.society, 'maintenance_staff', { name: 'No Row' });
    const c = as(await login(u, { app: 'WORK', societyId: w.sid }), 'WORK');
    const none = await checkIn(c);
    expect([none.status, none.body.code]).toEqual([403, 'NOT_A_STAFF_MEMBER']);
    const sus = await staffUser('SUSPENDED');
    expect((await checkIn(sus.c)).body.code).toBe('STAFF_NOT_ACTIVE');
    const ok = await staffUser();
    await Society.update(lifecycleColumns('SUSPENDED') as never, { where: { id: w.sid } });
    await flushAcl();
    expect((await checkIn(ok.c)).status).toBe(201);
    await Society.update(lifecycleColumns('ACTIVE') as never, { where: { id: w.sid } });
    await flushAcl();
    await setSetting(w.sid, 'staff.selfCheckInEnabled', false);
    expect((await checkIn(ok.c, { direction: 'OUT' })).body.code).toBe('SELF_CHECKIN_DISABLED');
  });

  it('BR-20-35 recordGuardDuty records a GUARD_SHIFT visit in a savepoint and never throws', async () => {
    const guard = await memberUser(w.society, 'guard', { name: 'Ankit Guard' });
    const { staff } = await makeStaff(w.sid, {
      userId: guard.id,
      category: 'SECURITY_GUARD',
      loginRoleKey: 'guard',
    });
    const r = await sequelize.transaction(t =>
      staffAttendance.recordGuardDuty(
        w.admin,
        { userId: guard.id, direction: 'IN', at: now(), clientEventId: ceid(), locationNodeId: w.gateNodeId },
        t,
      ),
    );
    expect(r?.visitId).toBeGreaterThan(0);
    const v = (await StaffAttendance.findByPk(r!.visitId))!;
    expect([v.staffId, v.inMethod, v.inLocationNodeId]).toEqual([staff.id, 'GUARD_SHIFT', w.gateNodeId]);
    // a second IN is ALREADY_INSIDE: logged and null, and the outer transaction still commits
    const second = await sequelize.transaction(t =>
      staffAttendance.recordGuardDuty(
        w.admin,
        { userId: guard.id, direction: 'IN', at: now(), clientEventId: ceid() },
        t,
      ),
    );
    expect(second).toBeNull();
    expect(await scount('staff_attendance', w.sid)).toBe(1);
  });

  it('BR-20-34 auto-close job: closes visits older than autoCloseHours (also while SUSPENDED), once', async () => {
    const { staff } = await makeStaff(w.sid);
    const { help } = await makeHelp(w.sid);
    const stale = await makeVisit(w.sid, 'STAFF', staff.id, new Date(now().getTime() - 17 * 3_600_000));
    const fresh = await makeVisit(w.sid, 'HELP', help.id, new Date(now().getTime() - 2 * 3_600_000));
    await Society.update(lifecycleColumns('SUSPENDED') as never, { where: { id: w.sid } });
    expect(await runAutoCloseVisits()).toEqual({ closed: 1 });
    await stale.reload();
    await fresh.reload();
    expect([stale.outMethod, stale.missingExit, fresh.outAt]).toEqual(['AUTO_CLOSE', true, null]);
    expect(await runAutoCloseVisits()).toEqual({ closed: 0 });
    expect(await AuditLog.count({ where: { action: 'staff.attendance.auto_closed' } })).toBe(1);
  });

  it('T20-34 absence scan at 08:15 for a 07:30 slot (grace 45): one staff.help_absent; second run nothing; a visit suppresses it', async () => {
    const { help } = await makeHelp(w.sid, { name: 'Sunita Pawar' });
    const l = await makeLink(w.sid, help.id, w.units[0]!.id, w.adminId);
    const { help: came } = await makeHelp(w.sid);
    await makeLink(w.sid, came.id, w.units[2]!.id, w.adminId);
    setNow('2026-11-16T02:44:00Z'); // 08:14 IST: not yet
    expect(await runAbsenceScan()).toEqual({ alerted: 0 });
    await makeVisit(w.sid, 'HELP', came.id, new Date('2026-11-16T02:10:00Z'));
    setNow('2026-11-16T02:45:00Z'); // 08:15 IST
    expect(await runAbsenceScan()).toEqual({ alerted: 1 });
    expect(await notifiedUsers('staff.help_absent')).toEqual([w.owners[0]!.userId]);
    expect((await DomesticHelpUnit.findByPk(l.id))!.lastAbsenceAlertDate).toBe('2026-11-16');
    setNow('2026-11-16T02:50:00Z');
    expect(await runAbsenceScan()).toEqual({ alerted: 0 });
  });

  it('T20-35 an approved absence suppresses the alert on every link; the feature off skips the society', async () => {
    const { help } = await makeHelp(w.sid);
    await makeLink(w.sid, help.id, w.units[0]!.id, w.adminId);
    await makeLink(w.sid, help.id, w.units[2]!.id, w.adminId);
    await makeLeave(w.sid, 'HELP', help.id, '2026-11-16', '2026-11-16', {
      reportedForUnitId: w.units[0]!.id,
    });
    setNow('2026-11-16T02:45:00Z');
    expect(await runAbsenceScan()).toEqual({ alerted: 0 });
    const { help: h2 } = await makeHelp(w.sid);
    await makeLink(w.sid, h2.id, w.units[1]!.id, w.adminId);
    await featureOff(w.sid, 'staff.help_no_show_alert');
    expect(await runAbsenceScan()).toEqual({ alerted: 0 });
  });

  it('BR-20-58 retention: help visits older than 24 months and documents of people exited 3+ years ago; staff visits stay', async () => {
    const { staff } = await makeStaff(w.sid);
    const { staff: gone } = await makeStaff(w.sid, { status: 'EXITED' });
    await gone.update({ exitDate: '2023-01-10', exitReason: 'RESIGNED' });
    const { help } = await makeHelp(w.sid);
    await makeVisit(w.sid, 'HELP', help.id, new Date('2024-10-01T03:00:00Z'), {
      outAt: new Date('2024-10-01T04:00:00Z'),
    });
    await makeVisit(w.sid, 'HELP', help.id, new Date('2025-12-01T03:00:00Z'), {
      outAt: new Date('2025-12-01T04:00:00Z'),
    });
    await makeVisit(w.sid, 'STAFF', staff.id, new Date('2024-10-01T03:00:00Z'), {
      outAt: new Date('2024-10-01T04:00:00Z'),
    });
    await makeVerification(w.sid, 'STAFF', gone.id);
    await makeVerification(w.sid, 'STAFF', staff.id);
    expect(await runRetention()).toEqual({ visits: 0, verifications: 0 }); // not day 1
    expect(await runRetention({ force: true })).toEqual({ visits: 1, verifications: 1 });
    expect(await scount('staff_attendance', w.sid)).toBe(2);
    expect(await StaffVerification.count({ where: { societyId: w.sid } })).toBe(1);
  });

  it('seed `visits`: 30 days for active helps and staff of sky-heights; idempotent', async () => {
    await w.society.update({ slug: 'sky-heights' } as never);
    const { help } = await makeHelp(w.sid);
    await makeLink(w.sid, help.id, w.units[0]!.id, w.adminId);
    await makeStaff(w.sid, { defaultShiftStart: '09:00', defaultShiftEnd: '17:00' });
    const { staff: night } = await makeStaff(w.sid, { defaultShiftStart: '22:00', defaultShiftEnd: '06:00' });
    const r = await seedVisits();
    // an overnight default shift gets visits too, ending the next morning
    const nights = await StaffAttendance.findAll({
      where: { societyId: w.sid, staffId: night.id, recordType: 'VISIT' },
    });
    expect(nights.length).toBeGreaterThan(20);
    for (const v of nights) expect(v.outAt!.getTime() - v.inAt!.getTime()).toBeGreaterThan(7 * 3_600_000);
    expect(r.created[0]).toMatch(/visits over 30 days/);
    const n = await scount('staff_attendance', w.sid);
    expect(n).toBeGreaterThan(40);
    expect(await scount('staff_attendance', w.sid, 'outAt IS NULL')).toBe(0);
    expect((await seedVisits()).skipped).toEqual(['visits already present']);
  });

  it('seed `staff`, `helps`, `reviews` (7.10): guards are the module 17 guard logins; 5 PUBLISHED reviews on 5 helps, text fits the help type', async () => {
    await w.society.update({ slug: 'sky-heights' } as never);
    const b = await makeBuilding(w.c, { code: 'B' });
    for (let i = 1; i <= 17; i++) await makeUnit(w.c, b.id, String(100 + i), 1);
    const guards = [];
    for (const [i, name] of ['Pradeep Singh', 'Mukesh Kumar', 'Ravi Thakur'].entries())
      guards.push(await memberUser(w.society, 'guard', { name, mobile: `970000017${i + 1}` }));
    expect((await seedStaffPeople()).created).toContain('Pradeep Singh (guard login)');
    const sg = await SocietyStaff.findAll({
      where: { societyId: w.sid, category: 'SECURITY_GUARD' },
      order: [['id', 'ASC']],
    });
    expect(sg.map(g => [g.name, g.userId, g.loginRoleKey])).toEqual(
      guards.map(g => [expect.any(String), g.id, 'guard']),
    );
    expect(sg[0]!.name).toBe('Pradeep Singh');
    expect((await seedStaffPeople()).created).toEqual([]);
    expect((await seedHelps()).created).toEqual(['12 helps', '20 flat links']);
    expect((await seedReviews()).created).toEqual(['5 published reviews']);
    const reviews = await DomesticHelpUnit.findAll({
      where: { societyId: w.sid, reviewStatus: 'PUBLISHED' },
      include: [{ model: DomesticHelp, as: 'help', attributes: ['helpType'] }],
    });
    expect(reviews).toHaveLength(5);
    expect(new Set(reviews.map(r => r.domesticHelpId)).size).toBe(5);
    for (const r of reviews) {
      const type = (r as unknown as { help: DomesticHelp }).help.helpType;
      if (r.reviewText?.includes('cook')) expect(type).toBe('COOK');
      if (r.reviewText?.includes('driver')) expect(type).toBe('DRIVER');
      if (r.reviewText?.includes('children')) expect(type).toBe('NANNY');
    }
    // the 3 owner flats (resident logins) are linked by their residents and those reviews have the owner as author
    const own = reviews.filter(r => r.addedVia === 'RESIDENT');
    expect(own).toHaveLength(3);
    for (const r of own) expect(r.reviewedByUserId).toBe(r.addedByUserId);
    expect((await seedReviews()).skipped).toEqual(['reviews already present']);
  });
});
