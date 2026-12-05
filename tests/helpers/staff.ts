import { QueryTypes } from 'sequelize';
import {
  DomesticHelp,
  DomesticHelpUnit,
  NotificationTemplate,
  Society,
  SocietyStaff,
  StaffAttendance,
  StaffShift,
  StaffVerification,
  sequelize,
} from '../../src/models';
import { setNow } from '../../src/lib/clock';
import { registerResidents } from '../../src/modules/residents/residents.public';
import { setResidentPorts } from '../../src/modules/residents/residents.ports';
import { placeholderFiles } from '../../src/modules/societies/societies.ports';
import { createNode } from '../../src/modules/society-setup/society-setup.locations.service';
import { putPlaceholderFile } from '../../src/modules/society-setup/society-setup.ports';
import { setGatePorts } from '../../src/modules/gate/gate.ports';
import { setHelpdeskPorts } from '../../src/modules/helpdesk/helpdesk.ports';
import { setStaffPorts } from '../../src/modules/staff/staff.ports';
import { registerStaff } from '../../src/modules/staff/staff.public';
import { STAFF_TEMPLATE_KEYS } from '../../src/modules/staff/staff.notify.templates';
import { sealPasscode, drawPasscode } from '../../src/modules/staff/staff.credentials';
import type {
  HelpStatus,
  HelpType,
  LeaveStatus,
  LeaveType,
  LinkStatus,
  PersonType,
  RecordStatus,
  ShiftStatus,
  StaffCategory,
  StaffStatus,
  VerificationType,
  VisitMethod,
} from '../../src/modules/staff/staff.constants';
import { shiftInstants, localDateOf } from '../../src/modules/staff/staff.time';
import { dropTemplateCache } from '../../src/modules/communication/communication.templates';
import type { Ctx } from '../../src/types/context';
import { systemCtx } from '../../src/types/context';
import { as, login, memberUser } from './access';
import { gateDeviceRow } from './gate';
import { residentUser } from './residents';
import { makeBuilding, makeUnit, resetSetup, setupSociety } from './society-setup';

/**
 * Module 20 test helpers. `resetStaff()` in `beforeEach`; `staffWorld(plan)` builds a society with tower A, three flats with owners who can sign in,
 * a tenant on A-102 (A-102's owner does not reside there: T20-29), a facility manager, an accountant, a committee member and a "Main gate" GATE
 * node. The clock is frozen at 2026-11-16 10:00 IST (a Monday). Factories insert rows directly (no HTTP) with valid credentials.
 */
export async function resetStaff(): Promise<void> {
  await resetSetup();
  setStaffPorts();
  setResidentPorts();
  setGatePorts();
  setHelpdeskPorts();
  registerResidents();
  registerStaff();
  placeholderFiles.clear();
  // resetAll() keeps notification_templates (a platform seed), so a pool DB can hold staff rows written by older template text; drop them so
  // the lazy path re-creates each row from the current definitions (same fix as resetParking)
  await NotificationTemplate.destroy({ where: { templateKey: [...STAFF_TEMPLATE_KEYS] } });
  dropTemplateCache();
  setNow('2026-11-16T04:30:00Z');
}

/** A Ctx for service-level tests (no HTTP). */
export const sctx = (
  society: Society,
  userId: number,
  o: {
    unitIds?: number[];
    name?: string;
    roleKey?: string;
    permissions?: string[];
    relation?: 'OWNER' | 'TENANT' | 'FAMILY';
    planKey?: string;
  } = {},
): Ctx => ({
  ...systemCtx('t'),
  user: {
    id: userId,
    name: o.name ?? 'Tester',
    mobile: null,
    email: null,
    platformRoleId: null,
    status: 'ACTIVE',
  },
  actorRoleKey: o.roleKey ?? 'chairman',
  society: {
    id: society.id!,
    name: society.name,
    status: society.status as string,
    timezone: 'Asia/Kolkata',
    planKey: o.planKey ?? 'PREMIUM',
  },
  permissions: new Set(o.permissions ?? []),
  unitIds: o.unitIds ?? [],
  unitLinks: (o.unitIds ?? []).map(unitId => ({ unitId, relation: o.relation ?? ('OWNER' as const) })),
});

type Client = ReturnType<typeof as>;
export interface StaffWorld {
  society: Society;
  sid: number;
  /** The chairman (HTTP client and Ctx). */
  admin: Ctx;
  adminId: number;
  c: Client;
  facilityManager: { userId: number; c: Client };
  accountant: { userId: number; c: Client };
  committee: { userId: number; c: Client };
  gateNodeId: number;
  /** A-101, A-102, A-201 (owners in the same order). */
  units: { id: number; label: string }[];
  owners: { ctx: Ctx; userId: number; residentId: number; c: Client }[];
  tenantA102: { ctx: Ctx; userId: number; residentId: number; c: Client };
}

export async function staffWorld(plan: 'STARTER' | 'STANDARD' | 'PREMIUM' = 'PREMIUM'): Promise<StaffWorld> {
  const { society, c, user } = await setupSociety({ plan, name: 'Staff CHS' });
  const sid = society.id!;
  const a = await makeBuilding(c, { code: 'A' });
  const units = [
    await makeUnit(c, a.id, '101', 1),
    await makeUnit(c, a.id, '102', 1),
    await makeUnit(c, a.id, '201', 2),
  ];
  const admin = sctx(society, user.id, { name: 'Chair' });
  const gate = await createNode(admin, sid, {
    parentId: null,
    nodeType: 'AREA',
    areaType: 'GATE',
    name: 'Main gate',
  });
  const member = async (roleKey: string, name: string) => {
    const u = await memberUser(society, roleKey, { name });
    return { userId: u.id, c: as(await login(u)) };
  };
  const facilityManager = await member('facility_manager', 'Facility Manager');
  const accountant = await member('accountant', 'Accountant');
  const committee = await member('committee_member', 'Committee Member');
  const owners = [];
  for (const [i, u] of units.entries()) {
    const r = await residentUser(society, u.id, { name: `Owner ${i + 1}` });
    owners.push({
      userId: r.user.id,
      residentId: r.resident.id!,
      c: r.c,
      ctx: sctx(society, r.user.id, { unitIds: [u.id], name: `Owner ${i + 1}`, roleKey: 'owner' }),
    });
  }
  const t = await residentUser(society, units[1]!.id, { relation: 'TENANT', name: 'Tenant Two' });
  return {
    society,
    sid,
    admin,
    adminId: user.id,
    c,
    facilityManager,
    accountant,
    committee,
    gateNodeId: gate.id,
    units: units.map(u => ({ id: u.id, label: u.label })),
    owners,
    tenantA102: {
      userId: t.user.id,
      residentId: t.resident.id!,
      c: t.c,
      ctx: sctx(society, t.user.id, {
        unitIds: [units[1]!.id],
        name: 'Tenant Two',
        roleKey: 'tenant',
        relation: 'TENANT',
      }),
    },
  };
}

/** A signed-in security guard on a paired device (gate app; the device cookie as module 17 tests use it). */
export async function staffGuard(w: StaffWorld) {
  const guard = await memberUser(w.society, 'guard', { name: 'Gate Guard' });
  const { token } = await gateDeviceRow(w.sid);
  const cookies = await login(guard, { app: 'GATE', societyId: w.sid });
  return {
    userId: guard.id,
    c: as({ ...cookies, sa_gate_device: token }, 'GATE'),
    noDevice: as(cookies, 'GATE'),
  };
}

// ------------------------------------------------------------------ factories (direct inserts, valid credentials)
let mobileSeq = 0;
/** A fresh valid mobile (`9 + 9 digits`, unique within the run). */
export const nextMobile = (): string => `9${String(800_000_000 + ++mobileSeq).padStart(9, '0')}`;

/** A society staff row. Returns the row and its clear passcode. */
export async function makeStaff(
  societyId: number,
  o: Partial<{
    name: string;
    mobile: string;
    category: StaffCategory;
    status: StaffStatus;
    joiningDate: string;
    defaultShiftStart: string | null;
    defaultShiftEnd: string | null;
    defaultShiftName: string | null;
    weeklyOffMask: number;
    userId: number | null;
    loginRoleKey: 'guard' | 'maintenance_staff' | null;
    employeeCode: string | null;
  }> = {},
): Promise<{ staff: SocietyStaff; passcode: string }> {
  const passcode = drawPasscode('STAFF');
  const staff = await SocietyStaff.create({
    societyId,
    name: o.name ?? 'Ramesh Yadav',
    mobile: o.mobile ?? nextMobile(),
    category: o.category ?? 'PLUMBER',
    status: o.status ?? 'ACTIVE',
    employerType: 'SOCIETY',
    joiningDate: o.joiningDate ?? '2026-01-01',
    defaultShiftName: o.defaultShiftName ?? (o.defaultShiftStart ? 'General' : null),
    defaultShiftStart: o.defaultShiftStart ?? null,
    defaultShiftEnd: o.defaultShiftEnd ?? null,
    weeklyOffMask: o.weeklyOffMask ?? 1,
    userId: o.userId ?? null,
    loginRoleKey: o.loginRoleKey ?? null,
    employeeCode: o.employeeCode ?? null,
    ...sealPasscode(societyId, passcode),
    createdBy: null,
    updatedBy: null,
  } as never);
  return { staff, passcode };
}

/** A domestic help row. Returns the row and its clear passcode. */
export async function makeHelp(
  societyId: number,
  o: Partial<{
    name: string;
    mobile: string | null;
    helpType: HelpType;
    status: HelpStatus;
    addedVia: 'RESIDENT' | 'ADMIN';
    createdBy: number | null;
  }> = {},
): Promise<{ help: DomesticHelp; passcode: string }> {
  const passcode = drawPasscode('HELP');
  const help = await DomesticHelp.create({
    societyId,
    name: o.name ?? 'Sunita Pawar',
    mobile: o.mobile === undefined ? nextMobile() : o.mobile,
    helpType: o.helpType ?? 'COOK',
    status: o.status ?? 'ACTIVE',
    addedVia: o.addedVia ?? 'ADMIN',
    ...sealPasscode(societyId, passcode),
    createdBy: o.createdBy ?? null,
    updatedBy: null,
  } as never);
  return { help, passcode };
}

/** A help link to a flat (default Mon–Sat 07:30–09:00, notify on entry). */
export async function makeLink(
  societyId: number,
  helpId: number,
  unitId: number,
  addedByUserId: number,
  o: Partial<{
    status: LinkStatus;
    workDaysMask: number;
    slot1From: string;
    slot1To: string;
    slot2From: string | null;
    slot2To: string | null;
    startDate: string;
    addedVia: 'RESIDENT' | 'ADMIN';
    notifyOnEntry: boolean;
    notifyOnExit: boolean;
    absenceAlert: boolean;
  }> = {},
): Promise<DomesticHelpUnit> {
  return DomesticHelpUnit.create({
    societyId,
    domesticHelpId: helpId,
    unitId,
    status: o.status ?? 'ACTIVE',
    workDaysMask: o.workDaysMask ?? 126,
    slot1From: o.slot1From ?? '07:30',
    slot1To: o.slot1To ?? '09:00',
    slot2From: o.slot2From ?? null,
    slot2To: o.slot2To ?? null,
    notifyOnEntry: o.notifyOnEntry ?? true,
    notifyOnExit: o.notifyOnExit ?? false,
    absenceAlert: o.absenceAlert ?? true,
    startDate: o.startDate ?? '2026-10-01',
    addedVia: o.addedVia ?? 'ADMIN',
    addedByUserId,
    createdBy: addedByUserId,
    updatedBy: null,
  } as never);
}

/** A shift on `dutyDate` (times in Asia/Kolkata; `endTime ≤ startTime` ends the next day). */
export async function makeShift(
  societyId: number,
  staffId: number,
  dutyDate: string,
  o: Partial<{
    startTime: string;
    endTime: string;
    status: ShiftStatus;
    shiftName: string;
    leaveId: number | null;
  }> = {},
): Promise<StaffShift> {
  const startTime = o.startTime ?? '09:00';
  const endTime = o.endTime ?? '17:00';
  const { startAt, endAt } = shiftInstants(dutyDate, startTime, endTime, 'Asia/Kolkata');
  const status = o.status ?? 'PUBLISHED';
  return StaffShift.create({
    societyId,
    staffId,
    dutyDate,
    shiftName: o.shiftName ?? 'General',
    startTime,
    endTime,
    startAt,
    endAt,
    status,
    leaveId: o.leaveId ?? null,
    publishedAt: status === 'DRAFT' ? null : startAt,
    cancelReason: status === 'CANCELLED' ? 'Cancelled in test' : null,
    createdBy: null,
    updatedBy: null,
  } as never);
}

/** A VISIT row (open when `outAt` is omitted). */
export async function makeVisit(
  societyId: number,
  personType: PersonType,
  personId: number,
  inAt: Date,
  o: Partial<{
    outAt: Date | null;
    method: VisitMethod;
    staffShiftId: number | null;
    lateMinutes: number | null;
    missingExit: boolean;
    voided: boolean;
  }> = {},
): Promise<StaffAttendance> {
  return StaffAttendance.create({
    societyId,
    recordType: 'VISIT',
    personType,
    staffId: personType === 'STAFF' ? personId : null,
    domesticHelpId: personType === 'HELP' ? personId : null,
    workDate: localDateOf(inAt, 'Asia/Kolkata'),
    inAt,
    outAt: o.outAt ?? null,
    inMethod: o.method ?? 'GUARD_QR',
    outMethod: o.outAt ? (o.method ?? 'GUARD_QR') : null,
    staffShiftId: o.staffShiftId ?? null,
    lateMinutes: o.lateMinutes ?? null,
    missingExit: o.missingExit ?? false,
    voidedAt: o.voided ? inAt : null,
    voidReason: o.voided ? 'Voided in test' : null,
    createdBy: null,
    updatedBy: null,
  } as never);
}

/** A LEAVE row (staff leave, or `HELP_ABSENCE` for a help). */
export async function makeLeave(
  societyId: number,
  personType: PersonType,
  personId: number,
  leaveFrom: string,
  leaveTo: string,
  o: Partial<{
    leaveType: LeaveType;
    leaveStatus: LeaveStatus;
    requestedBy: number | null;
    isHalfDay: boolean;
    reportedForUnitId: number | null;
  }> = {},
): Promise<StaffAttendance> {
  const days = Math.round((Date.parse(leaveTo) - Date.parse(leaveFrom)) / 86_400_000) + 1;
  return StaffAttendance.create({
    societyId,
    recordType: 'LEAVE',
    personType,
    staffId: personType === 'STAFF' ? personId : null,
    domesticHelpId: personType === 'HELP' ? personId : null,
    leaveType: o.leaveType ?? (personType === 'HELP' ? 'HELP_ABSENCE' : 'CASUAL'),
    leaveFrom,
    leaveTo,
    isHalfDay: o.isHalfDay ?? false,
    leaveDays: o.isHalfDay ? '0.5' : `${days}.0`,
    leaveStatus: o.leaveStatus ?? 'APPROVED',
    requestedBy: o.requestedBy ?? null,
    requestedVia: personType === 'HELP' ? 'ADMIN' : 'ADMIN',
    reportedForUnitId: o.reportedForUnitId ?? null,
    createdBy: o.requestedBy ?? null,
    updatedBy: null,
  } as never);
}

/** A verification record (current; VERIFIED ones get a `STAFF_DOCUMENT` file). */
export async function makeVerification(
  societyId: number,
  personType: PersonType,
  personId: number,
  o: Partial<{
    verificationType: VerificationType;
    status: RecordStatus;
    verifiedOn: string | null;
    expiresOn: string | null;
    documentFileId: number | null;
    isCurrent: boolean;
  }> = {},
): Promise<StaffVerification> {
  const status = o.status ?? 'VERIFIED';
  return StaffVerification.create({
    societyId,
    personType,
    staffId: personType === 'STAFF' ? personId : null,
    domesticHelpId: personType === 'HELP' ? personId : null,
    verificationType: o.verificationType ?? 'POLICE',
    status,
    submittedOn: '2026-09-01',
    verifiedOn: o.verifiedOn ?? (status === 'VERIFIED' || status === 'EXPIRED' ? '2026-09-10' : null),
    expiresOn: o.expiresOn ?? (status === 'VERIFIED' ? '2028-09-10' : null),
    documentFileId: o.documentFileId ?? null,
    rejectionReason: status === 'REJECTED' ? 'Rejected in test' : null,
    isCurrent: o.isCurrent ?? true,
    createdBy: null,
    updatedBy: null,
  } as never);
}

/** A CLEAN file in the placeholder store (`STAFF_DOCUMENT` documents, `USER_PHOTO` photos). */
export function staffFile(
  societyId: number,
  ownerUserId: number,
  purpose: 'STAFF_DOCUMENT' | 'USER_PHOTO' = 'STAFF_DOCUMENT',
  name = purpose === 'STAFF_DOCUMENT' ? 'police.pdf' : 'photo.jpg',
): number {
  return putPlaceholderFile({
    societyId,
    ownerUserId,
    name,
    purpose,
    contentType: name.endsWith('.pdf') ? 'application/pdf' : 'image/jpeg',
    content: Buffer.from(name.endsWith('.pdf') ? '%PDF-1.4 test' : 'jpeg-bytes'),
  });
}

/** Rows of a module 20 table for one society (optional extra SQL condition). */
export const scount = async (table: string, societyId: number, where = '1=1'): Promise<number> =>
  Number(
    (
      await sequelize.query<{ n: number }>(
        `SELECT COUNT(*) AS n FROM ${table} WHERE societyId = ? AND ${where}`,
        {
          replacements: [societyId],
          type: QueryTypes.SELECT,
        },
      )
    )[0]!.n,
  );

/**
 * Tenant-isolation scaffolding (T20-21, T20-22): every route of 8.1 with an id param, by owning part. When a part mounts its routes it copies its
 * block into the `covered` set of `tests/modules/access-control/tenant-isolation.test.ts` (with a comment naming its proving test file), as
 * modules 17 to 19 did; the permission-matrix test needs no list (it walks every mounted route).
 */
export const STAFF_ISOLATION_ROUTES: Record<'20.1' | '20.2' | '20.3' | '20.4', string[]> = {
  '20.1': [
    'GET /staff/:id',
    'PATCH /staff/:id',
    'DELETE /staff/:id',
    'POST /staff/:id/suspend',
    'POST /staff/:id/reactivate',
    'POST /staff/:id/exit',
    'POST /staff/:id/login-invite',
    'POST /staff/:id/login-end',
    'GET /staff/:id/credential',
    'POST /staff/:id/credential/regenerate',
    'POST /staff/:id/blacklist',
    'POST /staff/:id/unblacklist',
    'PATCH /staff/verifications/:id',
    'POST /staff/verifications/:id/verify',
    'POST /staff/verifications/:id/reject',
    'GET /staff/verifications/:id/document-url',
    'POST /me/domestic-help/links/:linkId/verifications',
  ],
  '20.2': [
    'GET /domestic-help/:id',
    'PATCH /domestic-help/:id',
    'DELETE /domestic-help/:id',
    'POST /domestic-help/:id/approve',
    'POST /domestic-help/:id/reject',
    'POST /domestic-help/:id/suspend',
    'POST /domestic-help/:id/reactivate',
    'POST /domestic-help/:id/links',
    'PATCH /domestic-help/links/:linkId',
    'POST /domestic-help/links/:linkId/end',
    'GET /domestic-help/:id/credential',
    'POST /domestic-help/:id/credential/regenerate',
    'POST /domestic-help/:id/blacklist',
    'POST /domestic-help/:id/unblacklist',
    'POST /domestic-help/:id/absences',
    'POST /domestic-help/reviews/:linkId/publish',
    'POST /domestic-help/reviews/:linkId/hide',
  ],
  '20.3': [
    'PATCH /staff/shifts/:id',
    'POST /staff/shifts/:id/cancel',
    'PATCH /staff/attendance/visits/:id',
    'POST /staff/attendance/visits/:id/void',
    'POST /staff/leave/:id/approve',
    'POST /staff/leave/:id/reject',
    'POST /staff/leave/:id/cancel',
    'POST /work/staff/leave/:id/cancel',
  ],
  '20.4': [
    'GET /me/domestic-help/links/:linkId',
    'PATCH /me/domestic-help/links/:linkId',
    'POST /me/domestic-help/links/:linkId/end',
    'GET /me/domestic-help/links/:linkId/visits',
    'GET /me/domestic-help/links/:linkId/credential',
    'POST /me/domestic-help/links/:linkId/absences',
    'DELETE /me/domestic-help/absences/:absenceId',
    'PUT /me/domestic-help/links/:linkId/review',
    'DELETE /me/domestic-help/links/:linkId/review',
  ],
};
