import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  AuditLog,
  BlacklistEntry,
  InboxItem,
  Invitation,
  Notification,
  Society,
  SocietyMember,
  SocietyStaff,
  StaffAttendance,
  StaffShift,
  closeDb,
  sequelize,
} from '../../../src/models';
import { listRoutes } from '../../../src/modules/access-control/access-control.registry';
import { gatePorts } from '../../../src/modules/gate/gate.ports';
import { mobileHash } from '../../../src/modules/gate/gate.crypto';
import { setStaffPorts } from '../../../src/modules/staff/staff.ports';
import { staffHooks } from '../../../src/modules/staff/staff.public';
import { flushAcl } from '../../../src/modules/access-control/access-control.cache';
import { lifecycleColumns, idem, memberUser } from '../../helpers/access';
import { app } from '../../helpers/auth';
import { setupSociety } from '../../helpers/society-setup';
import {
  makeHelp,
  makeLeave,
  makeLink,
  makeShift,
  makeStaff,
  makeVerification,
  makeVisit,
  nextMobile,
  resetStaff,
  staffFile,
  staffWorld,
  type StaffWorld,
} from '../../helpers/staff';
import { makeVendor } from '../../helpers/vendors';

afterAll(closeDb);

const notified = async (templateKey: string): Promise<number[]> => {
  const [a, b] = await Promise.all([
    InboxItem.findAll({ where: { templateKey }, attributes: ['userId'] }),
    Notification.findAll({ where: { templateKey }, attributes: ['userId'] }),
  ]);
  return [...new Set([...a, ...b].map(x => x.userId).filter((x): x is number => !!x))];
};
const audits = (action: string) => AuditLog.count({ where: { action } });
const body = (o: Record<string, unknown> = {}) => ({
  name: 'Ramesh Yadav',
  mobile: '+91 98200 11145',
  category: 'PLUMBER',
  joiningDate: '2026-06-01',
  ...o,
});

describe('20.1 society staff register (8.2 – 8.4)', () => {
  let w: StaffWorld;
  beforeEach(async () => {
    await resetStaff();
    w = await staffWorld('PREMIUM');
  }, 180_000);

  it('POST /staff answers the StaffDto (masked phones, General shift name, no secrets in audit); T20-08 mobile reuse after exit', async () => {
    const photo = staffFile(w.sid, w.adminId, 'USER_PHOTO');
    const r = await w.c(
      'post',
      '/staff',
      body({
        employeeCode: 'SH-014',
        photoFileId: photo,
        defaultShiftStart: '09:00',
        defaultShiftEnd: '17:00',
        emergencyContactName: 'Sita Yadav',
        emergencyContactMobile: '9820011146',
        notes: 'Has keys to the pump room',
      }),
      { headers: idem() },
    );
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    expect(r.body.data).toMatchObject({
      employeeCode: 'SH-014',
      name: 'Ramesh Yadav',
      mobile: '98XXXXX145',
      category: 'PLUMBER',
      employerType: 'SOCIETY',
      vendor: null,
      status: 'ACTIVE',
      verificationStatus: 'NOT_SUBMITTED',
      photoFileId: photo,
      login: null,
      insideNow: false,
      defaultShiftName: 'General',
      defaultShiftStart: '09:00',
      defaultShiftEnd: '17:00',
      weeklyOffMask: 1,
      emergencyContactMobile: '98XXXXX146',
      qrVersion: 1,
      version: 1,
    });
    const a = await AuditLog.findOne({ where: { action: 'staff.staff.created' } });
    const text = JSON.stringify(a!.after);
    expect(text).not.toMatch(/passcode|9820011145/);
    expect(text).toContain('98XXXXX145');
    // BR-20-3 / BR-20-4
    const dup = await w.c('post', '/staff', body({ name: 'Other Person' }), { headers: idem() });
    expect([dup.status, dup.body.code, dup.body.errors?.[0]?.staffId]).toEqual([
      409,
      'STAFF_MOBILE_EXISTS',
      r.body.data.id,
    ]);
    const code = await w.c('post', '/staff', body({ mobile: nextMobile(), employeeCode: 'SH-014' }), {
      headers: idem(),
    });
    expect([code.status, code.body.code]).toEqual([409, 'EMPLOYEE_CODE_EXISTS']);
    // T20-08: after the first exits, the mobile is free again
    const ex = await w.c('post', `/staff/${r.body.data.id}/exit`, {
      exitDate: '2026-11-16',
      exitReason: 'RESIGNED',
      reason: 'Moved to his village',
      version: 1,
    });
    expect(ex.status, JSON.stringify(ex.body)).toBe(200);
    const again = await w.c('post', '/staff', body({ name: 'Ramesh Yadav' }), { headers: idem() });
    expect(again.status, JSON.stringify(again.body)).toBe(201);
  });

  it('field rules: 400 for names, dates, shifts and emergency mobile; T20-09 agency vendor rules', async () => {
    for (const [o, field] of [
      [{ name: 'R2D2' }, 'name'],
      [{ mobile: '12345' }, 'mobile'],
      [{ dateOfBirth: '2015-01-01' }, 'dateOfBirth'],
      [{ joiningDate: '2027-01-30' }, 'joiningDate'],
      [{ defaultShiftStart: '09:00' }, 'defaultShiftEnd'],
      [{ defaultShiftStart: '09:00', defaultShiftEnd: '09:30' }, 'defaultShiftEnd'],
      [{ emergencyContactMobile: '9820011145' }, 'emergencyContactMobile'],
      [{ agencyStaffRef: 'AG-1' }, 'agencyStaffRef'],
    ] as const) {
      const r = await w.c(
        'post',
        '/staff',
        body({
          mobile: nextMobile(),
          ...o,
          ...(field === 'emergencyContactMobile' ? { mobile: '9820011145' } : {}),
        }),
        { headers: idem() },
      );
      expect([r.status, r.body.code], JSON.stringify(o)).toEqual([400, 'VALIDATION_FAILED']);
      expect(r.body.errors.map((e: { field: string }) => e.field).join(','), JSON.stringify(o)).toContain(
        field,
      );
    }
    const noVendor = await w.c('post', '/staff', body({ employerType: 'AGENCY' }), { headers: idem() });
    expect([noVendor.status, noVendor.body.code]).toEqual([422, 'VENDOR_REQUIRED']);
    const societyWithVendor = await w.c('post', '/staff', body({ vendorId: 5 }), { headers: idem() });
    expect([societyWithVendor.status, societyWithVendor.body.code]).toEqual([422, 'VENDOR_REQUIRED']);
    // module 21 is a stub: unknown vendor
    const unknown = await w.c('post', '/staff', body({ employerType: 'AGENCY', vendorId: 5 }), {
      headers: idem(),
    });
    expect([unknown.status, unknown.body.code]).toEqual([404, 'VENDOR_NOT_FOUND']);
    // society_staff.vendorId references vendors since module 21: real rows, the port answers the status
    const blockedVendor = await makeVendor(w.sid, { legalName: 'SecureForce Blocked' });
    const agency = await makeVendor(w.sid, { legalName: 'SecureForce' });
    setStaffPorts({
      vendors: {
        get: async (_s, id) => ({
          id,
          name: 'SecureForce',
          status: id === blockedVendor.id ? 'BLOCKED' : 'ACTIVE',
        }),
      },
    });
    const blocked = await w.c(
      'post',
      '/staff',
      body({ employerType: 'AGENCY', vendorId: blockedVendor.id }),
      {
        headers: idem(),
      },
    );
    expect([blocked.status, blocked.body.code]).toEqual([422, 'VENDOR_NOT_ACTIVE']);
    const ok = await w.c(
      'post',
      '/staff',
      body({ employerType: 'AGENCY', vendorId: agency.id, agencyStaffRef: 'SF-77' }),
      { headers: idem() },
    );
    expect(ok.status, JSON.stringify(ok.body)).toBe(201);
    expect(ok.body.data).toMatchObject({
      employerType: 'AGENCY',
      vendor: { id: agency.id, name: 'SecureForce' },
      agencyStaffRef: 'SF-77',
    });
  });

  it('GET /staff filters (q prefix, last 4 digits, status default, hasLogin, category) and sorts; login.status from module 03', async () => {
    const guardUser = await memberUser(w.society, 'guard', { name: 'Suresh Patil' });
    await makeStaff(w.sid, {
      name: 'Suresh Patil',
      category: 'SECURITY_GUARD',
      mobile: '9876500101',
      userId: guardUser.id,
      loginRoleKey: 'guard',
      employeeCode: 'SH-001',
    });
    await makeStaff(w.sid, { name: 'Lata Gaikwad', category: 'HOUSEKEEPING', mobile: '9876500104' });
    await makeStaff(w.sid, { name: 'Anil Old', category: 'MANAGER', status: 'EXITED' });
    const all = await w.c('get', '/staff');
    expect(all.status, JSON.stringify(all.body)).toBe(200);
    expect(all.body.data.map((s: { name: string }) => s.name)).toEqual(['Lata Gaikwad', 'Suresh Patil']);
    expect(all.body.pagination).toMatchObject({ total: 2, page: 1 });
    expect(all.body.data[1].login).toEqual({ roleKey: 'guard', status: 'ACTIVE' });
    const q = async (query: Record<string, string>) =>
      (await w.c('get', '/staff', undefined, { query })).body.data.map((s: { name: string }) => s.name);
    expect(await q({ q: 'sur' })).toEqual(['Suresh Patil']);
    expect(await q({ q: 'SH-0' })).toEqual(['Suresh Patil']);
    expect(await q({ q: '0104' })).toEqual(['Lata Gaikwad']);
    expect(await q({ status: 'EXITED' })).toEqual(['Anil Old']);
    expect(await q({ status: 'ACTIVE,EXITED', sortBy: 'name', sortOrder: 'desc' })).toEqual([
      'Suresh Patil',
      'Lata Gaikwad',
      'Anil Old',
    ]);
    expect(await q({ hasLogin: 'true' })).toEqual(['Suresh Patil']);
    expect(await q({ hasLogin: 'false' })).toEqual(['Lata Gaikwad']);
    expect(await q({ category: 'HOUSEKEEPING,MANAGER' })).toEqual(['Lata Gaikwad']);
    expect((await w.c('get', '/staff', undefined, { query: { status: 'GONE' } })).status).toBe(400);
  });

  it('GET /staff/:id detail; T20-26 reveal=contacts needs residents.contacts.view and is audited', async () => {
    const { staff } = await makeStaff(w.sid, { name: 'Imran Shaikh', mobile: '9820012345' });
    await makeVerification(w.sid, 'STAFF', staff.id, { verificationType: 'POLICE', status: 'VERIFIED' });
    await makeShift(w.sid, staff.id, '2026-11-17');
    await makeShift(w.sid, staff.id, '2026-11-10'); // past
    await makeVisit(w.sid, 'STAFF', staff.id, new Date('2026-11-16T03:30:00Z'));
    const d = await w.c('get', `/staff/${staff.id}`);
    expect(d.status, JSON.stringify(d.body)).toBe(200);
    expect(d.body.data).toMatchObject({
      id: staff.id,
      mobile: '98XXXXX345',
      insideNow: true,
      exitDate: null,
      blacklisted: false,
      currentVerifications: [{ verificationType: 'POLICE', status: 'VERIFIED', expiresOn: '2028-09-10' }],
      thisMonth: { staffId: staff.id, name: 'Imran Shaikh', category: staff.category }, // 20.3's lifecycle.monthSummary
    });
    expect(d.body.data.thisMonth.scheduledShifts).toBe(2);
    expect(d.body.data.upcomingShifts.map((s: { dutyDate: string }) => s.dutyDate)).toEqual(['2026-11-17']);
    // committee member: staff view but no residents.contacts.view
    const denied = await w.committee.c('get', `/staff/${staff.id}`, undefined, {
      query: { reveal: 'contacts' },
    });
    expect([denied.status, denied.body.code]).toEqual([403, 'PERMISSION_DENIED']);
    expect((await w.committee.c('get', `/staff/${staff.id}`)).body.data.mobile).toBe('98XXXXX345');
    const shown = await w.c('get', `/staff/${staff.id}`, undefined, { query: { reveal: 'contacts' } });
    expect(shown.body.data.mobile).toBe('9820012345');
    expect(await audits('staff.staff.contacts_revealed')).toBe(1);
  });

  it('PATCH: version, EXITED, mobile clash, employer switch; DELETE (BR-20-9)', async () => {
    const { staff } = await makeStaff(w.sid, { name: 'Lata Gaikwad', category: 'HOUSEKEEPING' });
    const { staff: other } = await makeStaff(w.sid, { name: 'Rekha More', mobile: '9876500105' });
    const p = await w.c('patch', `/staff/${staff.id}`, {
      designation: 'Head housekeeper',
      defaultShiftStart: '22:00',
      defaultShiftEnd: '06:00',
      version: 1,
    });
    expect(p.status, JSON.stringify(p.body)).toBe(200);
    expect(p.body.data).toMatchObject({
      designation: 'Head housekeeper',
      defaultShiftName: 'General',
      defaultShiftStart: '22:00',
      version: 2,
    });
    const stale = await w.c('patch', `/staff/${staff.id}`, { designation: 'X', version: 1 });
    expect([stale.status, stale.body.code]).toEqual([409, 'STALE_VERSION']);
    const clash = await w.c('patch', `/staff/${staff.id}`, { mobile: '9876500105', version: 2 });
    expect([clash.status, clash.body.code, clash.body.errors[0].staffId]).toEqual([
      409,
      'STAFF_MOBILE_EXISTS',
      other.id,
    ]);
    const agency = await w.c('patch', `/staff/${staff.id}`, { employerType: 'AGENCY', version: 2 });
    expect([agency.status, agency.body.code]).toEqual([422, 'VENDOR_REQUIRED']);
    // DELETE: records block it, then a clean row goes (204)
    await makeVerification(w.sid, 'STAFF', other.id, { status: 'SUBMITTED' });
    const rec = await w.c('delete', `/staff/${other.id}`, { reason: 'Created by mistake', version: 1 });
    expect([rec.status, rec.body.code]).toEqual([409, 'PERSON_HAS_RECORDS']);
    const { staff: withLogin } = await makeStaff(w.sid, {
      userId: w.accountant.userId,
      loginRoleKey: 'maintenance_staff',
    });
    const login = await w.c('delete', `/staff/${withLogin.id}`, { reason: 'Created by mistake', version: 1 });
    expect([login.status, login.body.code]).toEqual([409, 'STAFF_HAS_LOGIN']);
    const del = await w.c('delete', `/staff/${staff.id}`, { reason: 'Created by mistake', version: 2 });
    expect(del.status, JSON.stringify(del.body)).toBe(204);
    expect(await SocietyStaff.findByPk(staff.id)).toBeNull();
    expect((await w.c('get', `/staff/${staff.id}`)).body.code).toBe('STAFF_NOT_FOUND');
    expect(await audits('staff.staff.deleted')).toBe(1);
    // EXITED is final
    const { staff: gone } = await makeStaff(w.sid, { status: 'EXITED' });
    const ex = await w.c('patch', `/staff/${gone.id}`, { designation: 'X', version: 1 });
    expect([ex.status, ex.body.code]).toEqual([409, 'INVALID_STATE']);
  });
});

describe('20.1 state actions, login, credentials, blacklist (8.5 – 8.8)', () => {
  let w: StaffWorld;
  beforeEach(async () => {
    await resetStaff();
    w = await staffWorld('PREMIUM');
  }, 180_000);

  it('suspend / reactivate (6.1); reactivate refused while module 17 lists the mobile', async () => {
    const { staff } = await makeStaff(w.sid);
    const s = await w.c('post', `/staff/${staff.id}/suspend`, {
      reason: 'Absent without notice',
      version: 1,
    });
    expect([s.status, s.body.data?.status, s.body.data?.version]).toEqual([200, 'SUSPENDED', 2]);
    const twice = await w.c('post', `/staff/${staff.id}/suspend`, {
      reason: 'Absent without notice',
      version: 2,
    });
    expect([twice.status, twice.body.code]).toEqual([409, 'INVALID_STATE']);
    setStaffPorts({ blacklist: { check: async () => ({ entryId: 9, reason: 'Theft reported' }) } });
    const bl = await w.c('post', `/staff/${staff.id}/reactivate`, { version: 2 });
    expect([bl.status, bl.body.code, bl.body.errors?.[0]]).toEqual([
      422,
      'PERSON_BLACKLISTED',
      { field: 'person', message: 'Theft reported' },
    ]);
    setStaffPorts();
    const re = await w.c('post', `/staff/${staff.id}/reactivate`, { version: 2 });
    expect([re.status, re.body.data?.status]).toEqual([200, 'ACTIVE']);
    expect(await audits('staff.staff.suspended')).toBe(1);
    expect(await audits('staff.staff.reactivated')).toBe(1);
  });

  it('T20-10 login invite: role rule, PENDING invitation, no admin seat; T20-11 exit blocked by it; login-end without membership', async () => {
    const { staff } = await makeStaff(w.sid, { category: 'PLUMBER', mobile: '9820077001' });
    const bad = await w.c(
      'post',
      `/staff/${staff.id}/login-invite`,
      { roleKey: 'guard', version: 1 },
      { headers: idem() },
    );
    expect([bad.status, bad.body.code]).toEqual([422, 'LOGIN_ROLE_NOT_ALLOWED']);
    const inv = await w.c(
      'post',
      `/staff/${staff.id}/login-invite`,
      { roleKey: 'maintenance_staff', version: 1 },
      { headers: idem() },
    );
    expect(inv.status, JSON.stringify(inv.body)).toBe(201);
    expect(inv.body.data).toMatchObject({
      staffId: staff.id,
      loginRoleKey: 'maintenance_staff',
      invitation: { status: 'PENDING' },
    });
    const row = (await SocietyStaff.findByPk(staff.id))!;
    expect(row.userId).toBe(inv.body.data.userId);
    expect(row.invitationId).toBe(inv.body.data.invitation.id);
    expect((await Invitation.findByPk(inv.body.data.invitation.id))!.mobile).toBe('9820077001');
    const list = await w.c('get', '/staff');
    expect(list.body.data[0].login).toEqual({ roleKey: 'maintenance_staff', status: 'INVITED' });
    const again = await w.c(
      'post',
      `/staff/${staff.id}/login-invite`,
      { roleKey: 'maintenance_staff', version: 2 },
      { headers: idem() },
    );
    expect([again.status, again.body.code]).toEqual([409, 'STAFF_INVITATION_PENDING']);
    // T20-11
    await makeShift(w.sid, staff.id, '2026-11-20');
    const ex = await w.c('post', `/staff/${staff.id}/exit`, {
      exitDate: '2026-11-16',
      exitReason: 'RESIGNED',
      reason: 'Left the job',
      version: 2,
    });
    expect([ex.status, ex.body.code]).toEqual([409, 'STAFF_INVITATION_PENDING']);
    expect((await SocietyStaff.findByPk(staff.id))!.status).toBe('ACTIVE');
    expect(await StaffShift.count({ where: { staffId: staff.id, status: 'PUBLISHED' } })).toBe(1);
    const end = await w.c('post', `/staff/${staff.id}/login-end`, { reason: 'Not needed now', version: 2 });
    expect([end.status, end.body.code]).toEqual([409, 'STAFF_INVITATION_PENDING']);
    const { staff: none } = await makeStaff(w.sid);
    const noLogin = await w.c('post', `/staff/${none.id}/login-end`, {
      reason: 'Not needed now',
      version: 1,
    });
    expect([noLogin.status, noLogin.body.code]).toEqual([409, 'NO_STAFF_LOGIN']);
    // BR-20-12: the mobile already belongs to another staff login
    const u = await memberUser(w.society, 'maintenance_staff', {
      name: 'Shared Phone',
      mobile: '9820077002',
    });
    await makeStaff(w.sid, {
      name: 'First Login',
      mobile: '9820077003',
      userId: u.id,
      loginRoleKey: 'maintenance_staff',
    });
    const { staff: second } = await makeStaff(w.sid, {
      name: 'Second',
      mobile: '9820077002',
      category: 'HOUSEKEEPING',
    });
    const clash = await w.c(
      'post',
      `/staff/${second.id}/login-invite`,
      { roleKey: 'maintenance_staff', version: 1 },
      { headers: idem() },
    );
    expect([clash.status, clash.body.code]).toEqual([409, 'STAFF_HAS_LOGIN']);
  });

  it('T20-12 exit: membership ended via endMember, shifts and leave cancelled, open visit closed, one transaction', async () => {
    const u = await memberUser(w.society, 'maintenance_staff', {
      name: 'Imran Shaikh',
      mobile: '9820088001',
    });
    const { staff } = await makeStaff(w.sid, {
      name: 'Imran Shaikh',
      mobile: '9820088001',
      category: 'ELECTRICIAN',
      userId: u.id,
      loginRoleKey: 'maintenance_staff',
    });
    const past = await makeShift(w.sid, staff.id, '2026-11-16');
    const f1 = await makeShift(w.sid, staff.id, '2026-11-18');
    const f2 = await makeShift(w.sid, staff.id, '2026-11-19', { status: 'DRAFT' });
    const leave = await makeLeave(w.sid, 'STAFF', staff.id, '2026-11-25', '2026-11-26', {
      leaveStatus: 'PENDING',
    });
    const visit = await makeVisit(w.sid, 'STAFF', staff.id, new Date('2026-11-16T03:30:00Z'));
    const bad = await w.c('post', `/staff/${staff.id}/exit`, {
      exitDate: '2025-01-01',
      exitReason: 'RESIGNED',
      reason: 'Left the job',
      version: 1,
    });
    expect([bad.status, bad.body.code]).toEqual([422, 'EXIT_DATE_INVALID']);
    const r = await w.c('post', `/staff/${staff.id}/exit`, {
      exitDate: '2026-11-17',
      exitReason: 'RESIGNED',
      reason: 'Left the job',
      version: 1,
    });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body.data).toMatchObject({
      status: 'EXITED',
      cancelledShifts: 2,
      cancelledLeave: 1,
      closedVisit: true,
      loginEnded: true,
      login: null,
    });
    expect((await SocietyMember.findByPk(u.memberId))!.status).toBe('ENDED');
    expect((await StaffShift.findByPk(past.id))!.status).toBe('PUBLISHED');
    for (const s of [f1, f2])
      expect((await StaffShift.findByPk(s.id))!).toMatchObject({
        status: 'CANCELLED',
        cancelReason: 'STAFF_EXITED',
      });
    expect((await StaffAttendance.findByPk(leave.id))!.leaveStatus).toBe('CANCELLED');
    expect((await StaffAttendance.findByPk(visit.id))!).toMatchObject({ outMethod: 'AUTO_CLOSE' });
    const row = (await SocietyStaff.findByPk(staff.id))!;
    expect(row).toMatchObject({
      exitDate: '2026-11-17',
      exitReason: 'RESIGNED',
      loginRoleKey: null,
      userId: u.id,
    });
    expect(await audits('staff.staff.exited')).toBe(1);
    expect(await audits('staff.shift.cancelled')).toBe(2);
    const twice = await w.c('post', `/staff/${staff.id}/exit`, {
      exitDate: '2026-11-17',
      exitReason: 'RESIGNED',
      reason: 'Left the job',
      version: 2,
    });
    expect([twice.status, twice.body.code]).toEqual([409, 'INVALID_STATE']);
  });

  it('login-end ends the ACTIVE membership (BR-20-11)', async () => {
    const u = await memberUser(w.society, 'guard', { name: 'Night Guard', mobile: '9820088002' });
    const { staff } = await makeStaff(w.sid, {
      mobile: '9820088002',
      category: 'SECURITY_GUARD',
      userId: u.id,
      loginRoleKey: 'guard',
    });
    const r = await w.c('post', `/staff/${staff.id}/login-end`, { reason: 'Moved to day duty', version: 1 });
    expect([r.status, r.body.data]).toEqual([200, { staffId: staff.id, loginRoleKey: null }]);
    expect((await SocietyMember.findByPk(u.memberId))!.status).toBe('ENDED');
    expect((await SocietyStaff.findByPk(staff.id))!).toMatchObject({ loginRoleKey: null, userId: u.id });
    expect(await audits('staff.staff.login_ended')).toBe(1);
  });

  it('credentials (8.7): read audited, regenerate passcode and QR, refused for EXITED; routes are noSupportAccess', async () => {
    const { staff, passcode } = await makeStaff(w.sid);
    const g = await w.c('get', `/staff/${staff.id}/credential`);
    expect(g.status, JSON.stringify(g.body)).toBe(200);
    expect(g.body.data).toMatchObject({ personType: 'STAFF', personId: staff.id, passcode, qrVersion: 1 });
    expect(g.body.data.qrPayload).toMatch(new RegExp(`^SA1\\.${w.sid}\\.S\\.${staff.id}\\.1\\.`));
    expect(await audits('staff.staff.credential_viewed')).toBe(1);
    const none = await w.c('post', `/staff/${staff.id}/credential/regenerate`, {
      passcode: false,
      qr: false,
      version: 1,
    });
    expect(none.status).toBe(400);
    const r = await w.c('post', `/staff/${staff.id}/credential/regenerate`, {
      passcode: true,
      qr: true,
      version: 1,
    });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body.data.qrVersion).toBe(2);
    expect(r.body.data.passcode).toMatch(/^[1-4]\d{5}$/);
    const a = await AuditLog.findOne({ where: { action: 'staff.staff.credential_regenerated' } });
    expect(JSON.stringify(a)).not.toContain(r.body.data.passcode);
    const { staff: gone } = await makeStaff(w.sid, { status: 'EXITED' });
    expect((await w.c('get', `/staff/${gone.id}/credential`)).body.code).toBe('INVALID_STATE');
    const routes = listRoutes(app);
    for (const p of [
      'GET /staff/:id/credential',
      'POST /staff/:id/credential/regenerate',
      'GET /staff/verifications/:id/document-url',
    ])
      expect(routes.find(x => `${x.method} ${x.path}` === p)?.noSupportAccess, p).toBe(true);
  });

  it('blacklist / unblacklist through module 17 (BR-20-53)', async () => {
    const { staff } = await makeStaff(w.sid, { mobile: '9820099001' });
    const b = await w.c('post', `/staff/${staff.id}/blacklist`, { reason: 'Caught stealing', version: 1 });
    expect(b.status, JSON.stringify(b.body)).toBe(200);
    expect(b.body.data).toMatchObject({ id: staff.id, status: 'BLACKLISTED' });
    const entry = await BlacklistEntry.findByPk(b.body.data.blacklistEntryId);
    expect(entry).toMatchObject({ status: 'ACTIVE', subjectType: 'STAFF', subjectId: staff.id });
    const again = await w.c('post', `/staff/${staff.id}/blacklist`, {
      reason: 'Caught stealing',
      version: 2,
    });
    expect([again.status, again.body.code]).toEqual([409, 'ALREADY_BLACKLISTED']);
    const u = await w.c('post', `/staff/${staff.id}/unblacklist`, {
      reason: 'Police cleared him',
      version: 2,
    });
    expect([u.status, u.body.data]).toEqual([
      200,
      { id: staff.id, status: 'SUSPENDED', blacklistEntryId: null },
    ]);
    expect((await BlacklistEntry.findByPk(entry!.id))!.status).toBe('REMOVED');
    const not = await w.c('post', `/staff/${staff.id}/unblacklist`, {
      reason: 'Police cleared him',
      version: 3,
    });
    expect([not.status, not.body.code]).toEqual([409, 'NOT_BLACKLISTED']);
    // accountant has staff view only
    const denied = await w.accountant.c('post', `/staff/${staff.id}/blacklist`, {
      reason: 'Caught stealing',
      version: 3,
    });
    expect([denied.status, denied.body.code]).toEqual([403, 'PERMISSION_DENIED']);
    // BR-20-54: removing the module 20 entry on the module 17 blacklist screen lifts it here too (SUSPENDED)
    const { staff: s2 } = await makeStaff(w.sid, { mobile: '9820099002' });
    const b2 = await w.c('post', `/staff/${s2.id}/blacklist`, { reason: 'Caught stealing', version: 1 });
    const e2 = (await BlacklistEntry.findByPk(b2.body.data.blacklistEntryId))!;
    const rm = await w.c('post', `/visitors/blacklist/${e2.id}/remove`, {
      reason: 'Police cleared him',
      version: e2.version,
    });
    expect(rm.status, JSON.stringify(rm.body)).toBe(200);
    expect((await SocietyStaff.findByPk(s2.id))!).toMatchObject({
      status: 'SUSPENDED',
      blacklistEntryId: null,
    });
  });

  it('T20-44 module 17 hook (staff and help) and BR-20-6 vendor hook', async () => {
    const { staff } = await makeStaff(w.sid, { mobile: '9820055001' });
    const { help } = await makeHelp(w.sid, { mobile: '9820055001', name: 'Sunita Pawar' });
    await makeLink(w.sid, help.id, w.units[0]!.id, w.owners[0]!.userId);
    // a module 17 VISITOR entry for that mobile (the admin blacklist calls the hook with the clear mobile)
    const entry = await BlacklistEntry.create({
      societyId: w.sid,
      personName: 'Unknown visitor',
      mobileHash: mobileHash(w.sid, '9820055001'),
      mobileLast4: '5001',
      vehicleNumber: null,
      action: 'BLOCK',
      reason: 'Reported by residents',
      photoFileId: null,
      subjectType: 'VISITOR',
      subjectId: null,
      expiresAt: null,
      removedAt: null,
      removedBy: null,
      removeReason: null,
      lastHitAt: null,
      createdBy: w.adminId,
      updatedBy: w.adminId,
    } as never);
    await sequelize.transaction(t =>
      gatePorts().staff.onBlacklistChanged(t, w.sid, {
        mobile: '9820055001',
        entryId: entry.id,
        active: true,
      }),
    );
    expect((await SocietyStaff.findByPk(staff.id))!).toMatchObject({
      status: 'BLACKLISTED',
      blacklistEntryId: entry.id,
    });
    expect(await help.reload()).toMatchObject({ status: 'BLACKLISTED', blacklistEntryId: entry.id });
    await vi.waitFor(
      async () => expect(await notified('staff.help_blocked')).toContain(w.owners[0]!.userId),
      { timeout: 30_000, interval: 100 },
    );
    // idempotent
    await sequelize.transaction(t =>
      staffHooks.onBlacklistChanged(t, w.sid, { mobile: '9820055001', entryId: entry.id, active: true }),
    );
    expect(await audits('staff.staff.blacklisted')).toBe(1);
    // no mobile matches nobody
    await sequelize.transaction(t =>
      staffHooks.onBlacklistChanged(t, w.sid, { mobile: null, entryId: 1, active: true }),
    );
    await sequelize.transaction(t =>
      staffHooks.onBlacklistChanged(t, w.sid, { mobile: null, entryId: entry.id, active: false }),
    );
    expect((await SocietyStaff.findByPk(staff.id))!).toMatchObject({
      status: 'SUSPENDED',
      blacklistEntryId: null,
    });
    expect((await help.reload()).status).toBe('SUSPENDED');
    // BR-20-6
    await SocietyStaff.update({ status: 'ACTIVE' }, { where: { id: staff.id } });
    const agency = await makeVendor(w.sid, { legalName: 'SecureForce' }); // society_staff.vendorId → vendors (module 21)
    await SocietyStaff.update({ employerType: 'AGENCY', vendorId: agency.id }, { where: { id: staff.id } });
    setStaffPorts({
      vendors: { get: async () => ({ id: agency.id, name: 'SecureForce', status: 'BLOCKED' }) },
    });
    await sequelize.transaction(t => staffHooks.onVendorBlocked(t, w.sid, agency.id));
    expect((await SocietyStaff.findByPk(staff.id))!).toMatchObject({
      status: 'SUSPENDED',
      statusReason: 'VENDOR_BLOCKED',
    });
    await vi.waitFor(
      async () => expect(await notified('staff.agency_staff_suspended')).toContain(w.adminId),
      { timeout: 30_000, interval: 100 },
    );
  });
});

describe('20.1 plan, society state and tenant isolation', () => {
  beforeEach(async () => {
    await resetStaff();
  }, 180_000);

  it("T20-28 Starter is 402; T20-43 POST /staff while SUSPENDED is 423; T20-21 another society's staff id is 404 on every 20.1 route", async () => {
    const starter = await staffWorld('STARTER');
    const s = await starter.c('get', '/staff');
    expect([s.status, s.body.code]).toEqual([402, 'FEATURE_NOT_IN_PLAN']);
    const w = await staffWorld('PREMIUM');
    const other = await setupSociety({ plan: 'PREMIUM', name: 'Other Chair' });
    const { staff: foreign } = await makeStaff(other.society.id!);
    const v = { version: 1 };
    const cases: [string, string, unknown][] = [
      ['get', `/staff/${foreign.id}`, undefined],
      ['patch', `/staff/${foreign.id}`, { designation: 'X', ...v }],
      ['delete', `/staff/${foreign.id}`, { reason: 'Wrong society', ...v }],
      ['post', `/staff/${foreign.id}/suspend`, { reason: 'Wrong society', ...v }],
      ['post', `/staff/${foreign.id}/reactivate`, v],
      [
        'post',
        `/staff/${foreign.id}/exit`,
        { exitDate: '2026-11-16', exitReason: 'OTHER', reason: 'Wrong society', ...v },
      ],
      ['post', `/staff/${foreign.id}/login-invite`, { roleKey: 'maintenance_staff', ...v }],
      ['post', `/staff/${foreign.id}/login-end`, { reason: 'Wrong society', ...v }],
      ['get', `/staff/${foreign.id}/credential`, undefined],
      ['post', `/staff/${foreign.id}/credential/regenerate`, { passcode: true, qr: false, ...v }],
      ['post', `/staff/${foreign.id}/blacklist`, { reason: 'Wrong society', ...v }],
      ['post', `/staff/${foreign.id}/unblacklist`, { reason: 'Wrong society', ...v }],
    ];
    for (const [m, path, b] of cases) {
      const r = await w.c(m as 'get', path, b, { headers: idem() });
      expect([r.status, r.body.code], `${m} ${path}`).toEqual([404, 'STAFF_NOT_FOUND']);
    }
    expect((await SocietyStaff.findByPk(foreign.id))!.version).toBe(1);
    await Society.update(lifecycleColumns('SUSPENDED') as never, { where: { id: w.sid } });
    await flushAcl();
    const susp = await w.c('post', '/staff', body(), { headers: idem() });
    expect([susp.status, susp.body.code]).toEqual([423, 'SOCIETY_SUSPENDED']);
    expect((await w.c('get', '/staff')).status).toBe(200);
  });
});
