import { Op } from 'sequelize';
import { Role, SocietyMember, SocietyStaff, User } from '../../models';
import { now } from '../../lib/clock';
import type { StaffCategory } from './staff.constants';
import { sealPasscode, drawPasscode } from './staff.credentials';
import { demoSocietyId, type StaffSeedReport } from './staff.seed';
import { addDaysYmd, todayIn } from './staff.time';

/**
 * Part 20.1 demo seed (7.10, `sky-heights` only): 8 society staff — 3 security guards (SOCIETY employer until module 21 exists; morning, evening
 * and night default shifts), 2 housekeeping, plumber Ramesh Yadav, electrician Imran Shaikh and a manager. Idempotent by mobile (a person who
 * already exists is skipped); development only. Credentials are drawn like the service does (BR-20-21). The 3 guards are the module 17 demo
 * guard logins (Pradeep Singh, Mukesh Kumar, Ravi Thakur: `userId` + `loginRoleKey: 'guard'`, their name and mobile) when the gate seed ran
 * first and they hold the society's `guard` membership; otherwise the listed names without a login.
 */
const PEOPLE: {
  code: string;
  name: string;
  mobile: string;
  category: StaffCategory;
  designation: string | null;
  shift: [string, string, string] | null;
  joinedDaysAgo: number;
  /** Module 17 demo guard login (`gate.seed.ts` GUARDS) this row stands for. */
  guardMobile?: string;
}[] = [
  {
    code: 'SH-001',
    name: 'Suresh Patil',
    mobile: '9876500101',
    category: 'SECURITY_GUARD',
    designation: 'Main gate',
    shift: ['Morning', '06:00', '14:00'],
    joinedDaysAgo: 900,
    guardMobile: '9700000171',
  },
  {
    code: 'SH-002',
    name: 'Mahesh Jadhav',
    mobile: '9876500102',
    category: 'SECURITY_GUARD',
    designation: 'Main gate',
    shift: ['Evening', '14:00', '22:00'],
    joinedDaysAgo: 700,
    guardMobile: '9700000172',
  },
  {
    code: 'SH-003',
    name: 'Baban Shinde',
    mobile: '9876500103',
    category: 'SECURITY_GUARD',
    designation: 'Night patrol',
    shift: ['Night', '22:00', '06:00'],
    joinedDaysAgo: 400,
    guardMobile: '9700000173',
  },
  {
    code: 'SH-004',
    name: 'Lata Gaikwad',
    mobile: '9876500104',
    category: 'HOUSEKEEPING',
    designation: 'Head housekeeper',
    shift: ['General', '09:00', '18:00'],
    joinedDaysAgo: 1200,
  },
  {
    code: 'SH-005',
    name: 'Rekha More',
    mobile: '9876500105',
    category: 'HOUSEKEEPING',
    designation: null,
    shift: ['General', '09:00', '18:00'],
    joinedDaysAgo: 300,
  },
  {
    code: 'SH-014',
    name: 'Ramesh Yadav',
    mobile: '9876500106',
    category: 'PLUMBER',
    designation: null,
    shift: ['General', '10:00', '18:00'],
    joinedDaysAgo: 600,
  },
  {
    code: 'SH-015',
    name: 'Imran Shaikh',
    mobile: '9876500107',
    category: 'ELECTRICIAN',
    designation: null,
    shift: ['General', '10:00', '18:00'],
    joinedDaysAgo: 500,
  },
  {
    code: 'SH-020',
    name: 'Anil Deshmukh',
    mobile: '9876500108',
    category: 'MANAGER',
    designation: 'Estate manager',
    shift: ['General', '09:30', '18:30'],
    joinedDaysAgo: 1500,
  },
];

export async function seedStaffPeople(): Promise<StaffSeedReport> {
  const demo = await demoSocietyId();
  if ('skipped' in demo) return { created: [], skipped: [demo.skipped] };
  const societyId = demo.societyId;
  const today = todayIn(now());
  const report: StaffSeedReport = { created: [], skipped: [] };
  const guardRole = await Role.findOne({ where: { societyId, key: 'guard' }, attributes: ['id'] });
  for (const p of PEOPLE) {
    const login =
      p.guardMobile && guardRole ? await guardLogin(societyId, guardRole.id!, p.guardMobile) : null;
    const mobiles = [p.mobile, ...(p.guardMobile ? [p.guardMobile] : [])];
    if (await SocietyStaff.count({ where: { societyId, mobile: { [Op.in]: mobiles } } })) {
      report.skipped.push(`${login?.name ?? p.name} exists`);
      continue;
    }
    await SocietyStaff.create({
      societyId,
      employeeCode: p.code,
      name: login?.name ?? p.name,
      mobile: login?.mobile ?? p.mobile,
      userId: login?.id ?? null,
      loginRoleKey: login ? 'guard' : null,
      category: p.category,
      designation: p.designation,
      employerType: 'SOCIETY',
      joiningDate: addDaysYmd(today, -p.joinedDaysAgo),
      status: 'ACTIVE',
      defaultShiftName: p.shift?.[0] ?? null,
      defaultShiftStart: p.shift?.[1] ?? null,
      defaultShiftEnd: p.shift?.[2] ?? null,
      weeklyOffMask: 1,
      verificationStatus: 'NOT_SUBMITTED',
      ...sealPasscode(societyId, drawPasscode('STAFF')),
      qrVersion: 1,
      createdBy: null,
      updatedBy: null,
      version: 1,
    } as never);
    report.created.push(login ? `${login.name} (guard login)` : p.name);
  }
  return report;
}

/** The module 17 demo guard user with this mobile, when an ACTIVE member of the society with the `guard` role and not already on the staff. */
async function guardLogin(
  societyId: number,
  roleId: number,
  mobile: string,
): Promise<{ id: number; name: string; mobile: string } | null> {
  const user = await User.findOne({ where: { mobile }, attributes: ['id', 'name', 'mobile'] });
  if (!user) return null;
  const member = await SocietyMember.findOne({
    where: { societyId, userId: user.id!, roleId, status: 'ACTIVE' },
  });
  if (!member) return null;
  if (await SocietyStaff.count({ where: { societyId, userId: user.id!, status: { [Op.ne]: 'EXITED' } } }))
    return null;
  return { id: user.id!, name: user.name ?? 'Guard', mobile };
}
