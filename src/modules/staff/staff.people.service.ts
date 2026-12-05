import { Op, UniqueConstraintError, literal, type Transaction, type WhereOptions } from 'sequelize';
import { SocietyStaff, StaffAttendance, StaffShift, StaffVerification, User } from '../../models';
import { now } from '../../lib/clock';
import { AppError, ForbiddenError, ValidationError } from '../../utils/errors';
import { pageMeta, type PageMeta } from '../../utils/pagination';
import type { Ctx } from '../../types/context';
import { entitlements } from '../subscriptions/subscriptions.public';
import {
  AUDIT,
  ENT,
  ENTITY,
  ERR,
  FILE_PURPOSE,
  LIMITS,
  PERM,
  RT,
  roomAdmin,
  roomGate,
  type EmployerType,
  type ExitReason,
} from './staff.constants';
import { credentialDto, currentVerifications, shiftDtos, staffDto, staffItemDtos } from './staff.dto';
import { lifecycle } from './staff.lifecycle';
import { staffPorts } from './staff.ports';
import {
  assertDefaultShift,
  assertEmployer,
  assertExitDate,
  assertLoginRole,
  defaultShiftNameOf,
  dobOk,
  joiningDateOk,
} from './staff.rules';
import {
  auditStaff,
  emitAfterCommit,
  lockStaff,
  newPasscode,
  snapshot,
  societyIdOf,
  staffNotFound,
  staffSettings,
  staffTx,
  todayOf,
  touchReports,
  userIdOf,
} from './staff.shared';
import { staffMachine } from './staff.state';
import type {
  BlacklistResultDto,
  CredentialDto,
  LoginInviteDto,
  StaffDetailDto,
  StaffDto,
  StaffExitDto,
  StaffItemDto,
  SummaryRowDto,
} from './staff.types';
import type { StaffCreateInput, StaffListQuery, StaffPatchInput } from './staff.people.validation';

/**
 * Part 20.1 society staff (8.2 – 8.8): register, profile, state actions (6.1), exit (BR-20-8), login (BR-20-10 … 12), credentials (BR-20-21 … 23)
 * and blacklist (BR-20-53). Every write runs in `staffTx`, locks the staff row first (BR-20-38 order: staff → shifts → attendance), checks the
 * `version`, audits in the transaction and emits `staff.changed` after commit.
 */

// ------------------------------------------------------------------ errors
const mobileExists = (staffId: number) =>
  new AppError(409, ERR.staffMobileExists, 'A staff member with this mobile already exists', [
    { field: 'mobile', message: 'Already used by another staff member', staffId },
  ]);
const codeExists = () =>
  new AppError(409, ERR.employeeCodeExists, 'This employee code is already used', [
    { field: 'employeeCode', message: 'Already used' },
  ]);
const hasLogin = (staffId: number) =>
  new AppError(409, ERR.staffHasLogin, 'This person already has a login', [
    { field: 'staffId', message: 'Already has a login', staffId },
  ]);
const invitationPending = () =>
  new AppError(409, ERR.staffInvitationPending, 'A login invitation is pending. Revoke it in Team first.');
const noLogin = () => new AppError(409, ERR.noStaffLogin, 'This staff member has no login');
const personBlacklisted = (reason: string) =>
  new AppError(422, ERR.personBlacklisted, 'This person is on the gate blacklist', [
    { field: 'person', message: reason },
  ]);

// ------------------------------------------------------------------ helpers
const changedAfterCommit = (t: Transaction, societyId: number, staffId: number, gate = false) => {
  const payload = { personType: 'STAFF', personId: staffId };
  emitAfterCommit(t, roomAdmin(societyId), RT.changed, payload);
  if (gate) emitAfterCommit(t, roomGate(societyId), RT.changed, payload);
};
const bump = (row: SocietyStaff, ctx: Ctx) => {
  row.version += 1;
  row.updatedBy = userIdOf(ctx);
};

/** BR-20-3 / BR-20-4 under the transaction (the unique keys also guard a race; see `mapUnique`). */
async function assertUnique(
  societyId: number,
  v: { mobile: string; employeeCode: string | null },
  t: Transaction,
  exceptId?: number,
): Promise<void> {
  const not = exceptId ? { id: { [Op.ne]: exceptId } } : {};
  const clash = await SocietyStaff.findOne({
    where: { societyId, mobile: v.mobile, status: { [Op.ne]: 'EXITED' }, ...not },
    attributes: ['id'],
    transaction: t,
  });
  if (clash) throw mobileExists(clash.id);
  if (v.employeeCode) {
    const code = await SocietyStaff.findOne({
      where: { societyId, employeeCode: v.employeeCode, ...not },
      attributes: ['id'],
      transaction: t,
    });
    if (code) throw codeExists();
  }
}
/** A race past `assertUnique` hits a unique key; answer the same codes. */
async function mapUnique<T>(societyId: number, mobile: string, fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (err) {
    if (!(err instanceof UniqueConstraintError)) throw err;
    const msg = `${err.message} ${JSON.stringify(err.fields ?? {})} ${(err.parent as { sqlMessage?: string })?.sqlMessage ?? ''}`;
    if (/uq_society_staff_code/.test(msg)) throw codeExists();
    if (/uq_society_staff_user/.test(msg)) throw hasLogin(0);
    const other = await SocietyStaff.findOne({
      where: { societyId, mobile, status: { [Op.ne]: 'EXITED' } },
      attributes: ['id'],
    });
    throw mobileExists(other?.id ?? 0);
  }
}

/** 8.3 date rules that are `400 VALIDATION_FAILED`. */
function assertProfile(
  v: {
    mobile: string;
    dateOfBirth?: string | null;
    joiningDate: string;
    defaultShiftStart?: string | null;
    defaultShiftEnd?: string | null;
    emergencyContactMobile?: string | null;
    employerType: EmployerType;
    agencyStaffRef?: string | null;
  },
  today: string,
): void {
  const errors: { field: string; message: string }[] = [];
  if (v.dateOfBirth && !dobOk(v.dateOfBirth, today))
    errors.push({ field: 'dateOfBirth', message: 'Between 1940-01-01 and 18 years ago' });
  if (!joiningDateOk(v.joiningDate, today))
    errors.push({ field: 'joiningDate', message: 'At most 30 days ahead' });
  if (v.emergencyContactMobile && v.emergencyContactMobile === v.mobile)
    errors.push({ field: 'emergencyContactMobile', message: 'Use a different number' });
  if (v.agencyStaffRef && v.employerType !== 'AGENCY')
    errors.push({ field: 'agencyStaffRef', message: 'Only for agency staff' });
  if (errors.length) throw new ValidationError(errors);
  assertDefaultShift(v.defaultShiftStart, v.defaultShiftEnd);
}

/** BR-20-5 (with the 402 of `staff.agency_staff` first). */
async function assertEmployerOf(
  ctx: Ctx,
  societyId: number,
  employerType: EmployerType,
  vendorId: number | null | undefined,
): Promise<void> {
  if (employerType === 'AGENCY') await entitlements.assertFeature(ctx, ENT.agencyStaff as never);
  const vendor =
    employerType === 'AGENCY' && vendorId ? await staffPorts().vendors.get(societyId, vendorId) : null;
  assertEmployer(employerType, vendorId, vendor);
}

const loadStaff = async (societyId: number, id: number, t?: Transaction): Promise<SocietyStaff> => {
  const row = await SocietyStaff.findOne({ where: { id, societyId }, transaction: t });
  if (!row) throw staffNotFound();
  return row;
};

// ------------------------------------------------------------------ list (8.2)
export async function listStaff(
  ctx: Ctx,
  q: StaffListQuery,
): Promise<{ data: StaffItemDto[]; pagination: PageMeta }> {
  const sid = societyIdOf(ctx);
  const and: WhereOptions[] = [{ societyId: sid }];
  and.push({ status: q.status?.length ? { [Op.in]: q.status } : { [Op.ne]: 'EXITED' } });
  if (q.category?.length) and.push({ category: { [Op.in]: q.category } });
  if (q.employerType) and.push({ employerType: q.employerType });
  if (q.vendorId) and.push({ vendorId: q.vendorId });
  if (q.verificationStatus) and.push({ verificationStatus: q.verificationStatus });
  if (q.hasLogin !== undefined) and.push({ loginRoleKey: q.hasLogin ? { [Op.ne]: null } : null });
  if (q.q) {
    const like = `${q.q.replace(/[%_\\]/g, m => `\\${m}`)}%`;
    const or: WhereOptions[] = [{ name: { [Op.like]: like } }, { employeeCode: { [Op.like]: like } }];
    if (/^\d{4}$/.test(q.q)) or.push({ mobile: { [Op.like]: `%${q.q}` } });
    and.push({ [Op.or]: or });
  }
  const dir = (q.sortOrder ?? (q.sortBy === 'name' ? 'asc' : 'desc')).toUpperCase();
  const { rows, count } = await SocietyStaff.findAndCountAll({
    where: { [Op.and]: and },
    order: [
      [q.sortBy, dir],
      ['id', dir],
    ],
    limit: q.limit,
    offset: (q.page - 1) * q.limit,
  });
  return { data: await staffItemDtos(sid, rows), pagination: pageMeta(q.page, q.limit, count) };
}

// ------------------------------------------------------------------ create (8.3)
export async function createStaff(ctx: Ctx, b: StaffCreateInput): Promise<StaffDto> {
  const sid = societyIdOf(ctx);
  const today = todayOf(ctx);
  const employerType = b.employerType ?? 'SOCIETY';
  assertProfile({ ...b, employerType }, today);
  await assertEmployerOf(ctx, sid, employerType, b.vendorId);
  const row = await mapUnique(sid, b.mobile, () =>
    staffTx(async t => {
      await assertUnique(sid, { mobile: b.mobile, employeeCode: b.employeeCode ?? null }, t);
      const pass = await newPasscode(t, sid, 'STAFF');
      const s = await SocietyStaff.create(
        {
          societyId: sid,
          employeeCode: b.employeeCode ?? null,
          name: b.name,
          mobile: b.mobile,
          gender: b.gender ?? null,
          dateOfBirth: b.dateOfBirth ?? null,
          photoFileId: b.photoFileId ?? null,
          category: b.category,
          designation: b.designation ?? null,
          employerType,
          vendorId: employerType === 'AGENCY' ? (b.vendorId ?? null) : null,
          agencyStaffRef: b.agencyStaffRef ?? null,
          joiningDate: b.joiningDate,
          status: 'ACTIVE',
          defaultShiftName: defaultShiftNameOf(b.defaultShiftName, b.defaultShiftStart),
          defaultShiftStart: b.defaultShiftStart ?? null,
          defaultShiftEnd: b.defaultShiftEnd ?? null,
          weeklyOffMask: b.weeklyOffMask ?? 1,
          verificationStatus: 'NOT_SUBMITTED',
          passcodeLookup: pass.passcodeLookup,
          passcodeEnc: pass.passcodeEnc,
          qrVersion: 1,
          emergencyContactName: b.emergencyContactName ?? null,
          emergencyContactMobile: b.emergencyContactMobile ?? null,
          address: b.address || null,
          notes: b.notes || null,
          createdBy: userIdOf(ctx),
          updatedBy: userIdOf(ctx),
          version: 1,
        },
        { transaction: t },
      );
      if (b.photoFileId)
        await staffPorts().files.link(ctx, [b.photoFileId], ENTITY.staff, s.id, FILE_PURPOSE.photo, t);
      await auditStaff(ctx, t, {
        action: AUDIT.staffCreated,
        entityType: ENTITY.staff,
        entityId: s.id,
        entityLabel: s.name,
        after: snapshot(s),
      });
      changedAfterCommit(t, sid, s.id);
      return s;
    }),
  );
  return staffDto(sid, row);
}

// ------------------------------------------------------------------ detail (8.4)
export async function staffDetail(
  ctx: Ctx,
  id: number,
  o: { reveal?: boolean } = {},
): Promise<StaffDetailDto> {
  const sid = societyIdOf(ctx);
  if (o.reveal && !ctx.permissions?.has(PERM.contactsView))
    throw new ForbiddenError('PERMISSION_DENIED', 'You cannot see contact numbers');
  const row = await loadStaff(sid, id);
  if (o.reveal)
    await auditStaff(ctx, null, {
      action: AUDIT.staffContactsRevealed,
      entityType: ENTITY.staff,
      entityId: row.id,
      entityLabel: row.name,
    });
  const settings = await staffSettings(sid);
  const shifts = await StaffShift.findAll({
    where: {
      societyId: sid,
      staffId: row.id,
      status: { [Op.in]: ['DRAFT', 'PUBLISHED', 'ON_LEAVE'] },
      endAt: { [Op.gt]: now() },
    },
    order: [
      ['startAt', 'ASC'],
      ['id', 'ASC'],
    ],
    limit: LIMITS.upcomingShifts,
  });
  const [dto, current, upcoming, thisMonth] = await Promise.all([
    staffDto(sid, row, { reveal: o.reveal }),
    currentVerifications(sid, 'STAFF', row.id),
    shiftDtos(sid, shifts, settings.lateGraceMinutes),
    monthRow(sid, todayOf(ctx).slice(0, 7), row.id, settings.lateGraceMinutes),
  ]);
  return {
    ...dto,
    exitDate: row.exitDate ?? null,
    exitReason: row.exitReason ?? null,
    statusReason: row.statusReason ?? null,
    blacklisted: row.status === 'BLACKLISTED',
    currentVerifications: current,
    upcomingShifts: upcoming,
    thisMonth,
  };
}
/** The 8.17 summary row of this month (20.3's `lifecycle.monthSummary`); null when the staff member has no row. */
async function monthRow(
  societyId: number,
  month: string,
  staffId: number,
  lateGraceMinutes: number,
): Promise<SummaryRowDto | null> {
  const rows = await lifecycle.monthSummary(societyId, month, { staffIds: [staffId], lateGraceMinutes });
  return rows.find(r => r.staffId === staffId) ?? null;
}

// ------------------------------------------------------------------ edit (8.4)
export async function patchStaff(ctx: Ctx, id: number, b: StaffPatchInput): Promise<StaffDto> {
  const sid = societyIdOf(ctx);
  const today = todayOf(ctx);
  const row = await mapUnique(sid, b.mobile ?? '', () =>
    staffTx(async t => {
      const s = await lockStaff(sid, id, t, { version: b.version });
      staffMachine.assert(s.status, 'EDIT');
      const before = snapshot(s);
      const pick = <K extends keyof StaffCreateInput>(k: K) =>
        (b[k] !== undefined ? b[k] : (s as unknown as Record<string, unknown>)[k]) as StaffCreateInput[K];
      const employerType = pick('employerType') ?? 'SOCIETY';
      const vendorId = employerType === 'AGENCY' ? pick('vendorId') : null;
      const merged = {
        mobile: pick('mobile'),
        dateOfBirth: pick('dateOfBirth'),
        joiningDate: pick('joiningDate'),
        defaultShiftStart: pick('defaultShiftStart'),
        defaultShiftEnd: pick('defaultShiftEnd'),
        emergencyContactMobile: pick('emergencyContactMobile'),
        employerType,
        agencyStaffRef: employerType === 'AGENCY' ? pick('agencyStaffRef') : null,
      };
      assertProfile(
        {
          ...merged,
          // date rules apply only to the dates being changed
          dateOfBirth: b.dateOfBirth,
          joiningDate: b.joiningDate ?? today,
          agencyStaffRef: b.agencyStaffRef,
        },
        today,
      );
      if (b.employerType !== undefined || b.vendorId !== undefined)
        await assertEmployerOf(
          ctx,
          sid,
          employerType,
          employerType === 'AGENCY' ? vendorId : (b.vendorId ?? null),
        );
      if (b.mobile !== undefined || b.employeeCode !== undefined)
        await assertUnique(
          sid,
          {
            mobile: merged.mobile,
            employeeCode: b.employeeCode !== undefined ? (b.employeeCode ?? null) : null,
          },
          t,
          s.id,
        );
      if (b.photoFileId && b.photoFileId !== s.photoFileId)
        await staffPorts().files.link(ctx, [b.photoFileId], ENTITY.staff, s.id, FILE_PURPOSE.photo, t);
      const set: Record<string, unknown> = {};
      for (const k of Object.keys(b) as (keyof StaffPatchInput)[]) {
        if (k === 'version') continue;
        const v = b[k];
        set[k] = typeof v === 'string' && ['address', 'notes'].includes(k) ? v || null : v;
      }
      if (employerType === 'SOCIETY') {
        set.vendorId = null;
        set.agencyStaffRef = null;
      }
      set.employerType = employerType;
      if (b.defaultShiftName !== undefined || b.defaultShiftStart !== undefined)
        set.defaultShiftName = defaultShiftNameOf(
          merged.defaultShiftStart ? pick('defaultShiftName') : null,
          merged.defaultShiftStart,
        );
      s.set(set as never);
      bump(s, ctx);
      await s.save({ transaction: t });
      await auditStaff(ctx, t, {
        action: AUDIT.staffUpdated,
        entityType: ENTITY.staff,
        entityId: s.id,
        entityLabel: s.name,
        before,
        after: snapshot(s),
      });
      changedAfterCommit(t, sid, s.id, b.name !== undefined || b.mobile !== undefined);
      return s;
    }),
  );
  return staffDto(sid, row);
}

// ------------------------------------------------------------------ delete (8.4, BR-20-9)
export async function deleteStaff(
  ctx: Ctx,
  id: number,
  b: { reason: string; version: number },
): Promise<void> {
  const sid = societyIdOf(ctx);
  await staffTx(async t => {
    const s = await lockStaff(sid, id, t, { version: b.version });
    const login = s.userId
      ? (await staffPorts().memberships.loginStatus(sid, [s.userId], t)).get(s.userId)
      : undefined;
    if (s.loginRoleKey || login) throw hasLogin(s.id);
    const [att, ver] = await Promise.all([
      StaffAttendance.count({ where: { societyId: sid, staffId: s.id }, transaction: t }),
      StaffVerification.count({ where: { societyId: sid, staffId: s.id }, transaction: t }),
    ]);
    if (att || ver)
      throw new AppError(
        409,
        ERR.personHasRecords,
        'This person has attendance or verification records. Record an exit instead.',
      );
    const before = snapshot(s);
    bump(s, ctx);
    await s.save({ transaction: t });
    await s.destroy({ transaction: t });
    await auditStaff(ctx, t, {
      action: AUDIT.staffDeleted,
      entityType: ENTITY.staff,
      entityId: s.id,
      entityLabel: s.name,
      before,
      reason: b.reason,
    });
    changedAfterCommit(t, sid, s.id, true);
  });
}

// ------------------------------------------------------------------ suspend / reactivate (8.5)
export async function suspendStaff(
  ctx: Ctx,
  id: number,
  b: { reason: string; version: number },
): Promise<StaffDto> {
  const sid = societyIdOf(ctx);
  const row = await staffTx(async t => {
    const s = await lockStaff(sid, id, t, { version: b.version });
    const before = snapshot(s);
    s.status = staffMachine.assert(s.status, 'SUSPEND');
    s.statusReason = b.reason;
    bump(s, ctx);
    await s.save({ transaction: t });
    await auditStaff(ctx, t, {
      action: AUDIT.staffSuspended,
      entityType: ENTITY.staff,
      entityId: s.id,
      entityLabel: s.name,
      before,
      after: snapshot(s),
      reason: b.reason,
    });
    changedAfterCommit(t, sid, s.id, true);
    return s;
  });
  return staffDto(sid, row);
}

export async function reactivateStaff(ctx: Ctx, id: number, b: { version: number }): Promise<StaffDto> {
  const sid = societyIdOf(ctx);
  const row = await staffTx(async t => {
    const s = await lockStaff(sid, id, t, { version: b.version });
    const before = snapshot(s);
    const to = staffMachine.assert(s.status, 'REACTIVATE');
    if (s.employerType === 'AGENCY') {
      const vendor = s.vendorId ? await staffPorts().vendors.get(sid, s.vendorId) : null;
      if (!vendor || vendor.status !== 'ACTIVE')
        throw new AppError(422, ERR.vendorNotActive, 'The agency of this person is not active', [
          { field: 'vendorId', message: 'The vendor is not active' },
        ]);
    }
    const hit = await staffPorts().blacklist.check(sid, {
      mobile: s.mobile,
      personType: 'STAFF',
      personId: s.id,
    });
    if (hit) throw personBlacklisted(hit.reason);
    s.status = to;
    s.statusReason = null;
    bump(s, ctx);
    await s.save({ transaction: t });
    await auditStaff(ctx, t, {
      action: AUDIT.staffReactivated,
      entityType: ENTITY.staff,
      entityId: s.id,
      entityLabel: s.name,
      before,
      after: snapshot(s),
    });
    changedAfterCommit(t, sid, s.id, true);
    return s;
  });
  return staffDto(sid, row);
}

// ------------------------------------------------------------------ exit (8.5, BR-20-8)
export async function exitStaff(
  ctx: Ctx,
  id: number,
  b: { exitDate: string; exitReason: ExitReason; reason: string; version: number },
): Promise<StaffExitDto> {
  const sid = societyIdOf(ctx);
  const today = todayOf(ctx);
  const out = await staffTx(async t => {
    const s = await lockStaff(sid, id, t, { version: b.version });
    const before = snapshot(s);
    const to = staffMachine.assert(s.status, 'EXIT');
    assertExitDate(b.exitDate, s.joiningDate, today);
    // BR-20-11: the login first (a pending invitation blocks the whole exit)
    let loginEnded = false;
    if (s.userId) {
      const login = (await staffPorts().memberships.loginStatus(sid, [s.userId], t)).get(s.userId);
      if (login?.status === 'INVITED') throw invitationPending();
      if (login?.memberId) {
        await staffPorts().memberships.end(ctx, login.memberId, b.reason, t);
        loginEnded = true;
      }
    }
    const at = now();
    const actor = userIdOf(ctx);
    // shifts after the exit date → CANCELLED (STAFF_EXITED)
    const shifts = await StaffShift.findAll({
      where: {
        societyId: sid,
        staffId: s.id,
        status: { [Op.in]: ['DRAFT', 'PUBLISHED'] },
        dutyDate: { [Op.gt]: b.exitDate },
      },
      transaction: t,
      lock: t.LOCK.UPDATE,
    });
    if (shifts.length)
      await StaffShift.update(
        {
          status: 'CANCELLED',
          cancelReason: 'STAFF_EXITED',
          updatedBy: actor,
          version: literal('version + 1') as never,
        },
        { where: { id: { [Op.in]: shifts.map(x => x.id) } }, transaction: t },
      );
    for (const sh of shifts)
      await auditStaff(ctx, t, {
        action: AUDIT.shiftCancelled,
        entityType: ENTITY.shift,
        entityId: sh.id,
        entityLabel: `${s.name} ${sh.dutyDate}`,
        before: { status: sh.status },
        after: { status: 'CANCELLED', cancelReason: 'STAFF_EXITED' },
      });
    // PENDING leave → CANCELLED
    const leave = await StaffAttendance.findAll({
      where: { societyId: sid, staffId: s.id, recordType: 'LEAVE', leaveStatus: 'PENDING' },
      transaction: t,
      lock: t.LOCK.UPDATE,
    });
    if (leave.length)
      await StaffAttendance.update(
        {
          leaveStatus: 'CANCELLED',
          decidedBy: actor,
          decidedAt: at,
          decisionNote: 'Staff exited',
          updatedBy: actor,
          version: literal('version + 1') as never,
        },
        { where: { id: { [Op.in]: leave.map(x => x.id) } }, transaction: t },
      );
    for (const l of leave)
      await auditStaff(ctx, t, {
        action: AUDIT.leaveCancelled,
        entityType: ENTITY.attendance,
        entityId: l.id,
        entityLabel: s.name,
        before: { leaveStatus: 'PENDING' },
        after: { leaveStatus: 'CANCELLED' },
        reason: 'STAFF_EXITED',
      });
    // an open visit is closed now (AUTO_CLOSE)
    const open = await StaffAttendance.findOne({
      where: { societyId: sid, staffId: s.id, recordType: 'VISIT', outAt: null, voidedAt: null },
      transaction: t,
      lock: t.LOCK.UPDATE,
    });
    if (open) {
      await open.update(
        {
          outAt: at,
          outMethod: 'AUTO_CLOSE',
          outRecordedBy: actor,
          updatedBy: actor,
          version: open.version + 1,
        },
        { transaction: t },
      );
      await auditStaff(ctx, t, {
        action: AUDIT.autoClosed,
        entityType: ENTITY.attendance,
        entityId: open.id,
        entityLabel: s.name,
        after: { outAt: at.toISOString(), outMethod: 'AUTO_CLOSE' },
        reason: 'STAFF_EXITED',
      });
    }
    s.status = to;
    s.exitDate = b.exitDate;
    s.exitReason = b.exitReason;
    s.statusReason = b.reason;
    s.loginRoleKey = null;
    bump(s, ctx);
    await s.save({ transaction: t });
    await auditStaff(ctx, t, {
      action: AUDIT.staffExited,
      entityType: ENTITY.staff,
      entityId: s.id,
      entityLabel: s.name,
      before,
      after: {
        ...snapshot(s),
        cancelledShifts: shifts.length,
        cancelledLeave: leave.length,
        closedVisit: !!open,
        loginEnded,
      },
      reason: b.reason,
    });
    if (open || shifts.length || leave.length) touchReports(t, sid);
    changedAfterCommit(t, sid, s.id, true);
    return {
      s,
      counts: {
        cancelledShifts: shifts.length,
        cancelledLeave: leave.length,
        closedVisit: !!open,
        loginEnded,
      },
    };
  });
  return { ...(await staffDto(sid, out.s)), ...out.counts };
}

// ------------------------------------------------------------------ login (8.6, BR-20-10 … 12)
export async function inviteLogin(
  ctx: Ctx,
  id: number,
  b: { roleKey: 'guard' | 'maintenance_staff'; email?: string; version: number },
): Promise<LoginInviteDto> {
  const sid = societyIdOf(ctx);
  return staffTx(async t => {
    const s = await lockStaff(sid, id, t, { version: b.version });
    staffMachine.assert(s.status, 'INVITE');
    assertLoginRole(s.category, b.roleKey);
    if (s.userId) {
      const login = (await staffPorts().memberships.loginStatus(sid, [s.userId], t)).get(s.userId);
      if (login?.status === 'INVITED') throw invitationPending();
      if (login) throw hasLogin(s.id);
    }
    // BR-20-12: the invited mobile may already be another staff member's login
    const user = await User.findOne({ where: { mobile: s.mobile }, attributes: ['id'], transaction: t });
    if (user) {
      const other = await SocietyStaff.findOne({
        where: { societyId: sid, userId: user.id, status: { [Op.ne]: 'EXITED' }, id: { [Op.ne]: s.id } },
        attributes: ['id'],
        transaction: t,
      });
      if (other) throw hasLogin(other.id);
    }
    const inv = await staffPorts().memberships.invite(
      ctx,
      {
        societyId: sid,
        name: s.name,
        mobile: s.mobile,
        ...(b.email ? { email: b.email } : {}),
        roleKey: b.roleKey,
      },
      t,
    );
    const before = snapshot(s);
    s.userId = inv.invitedUserId;
    s.invitationId = inv.id;
    s.loginRoleKey = b.roleKey;
    bump(s, ctx);
    await mapUnique(sid, s.mobile, () => s.save({ transaction: t }));
    await auditStaff(ctx, t, {
      action: AUDIT.staffLoginInvited,
      entityType: ENTITY.staff,
      entityId: s.id,
      entityLabel: s.name,
      before,
      after: { userId: s.userId, invitationId: s.invitationId, loginRoleKey: s.loginRoleKey },
    });
    changedAfterCommit(t, sid, s.id);
    return {
      staffId: s.id,
      userId: inv.invitedUserId,
      invitation: { id: inv.id, status: 'PENDING', expiresAt: new Date(inv.expiresAt).toISOString() },
      loginRoleKey: b.roleKey,
    };
  });
}

export async function endLogin(
  ctx: Ctx,
  id: number,
  b: { reason: string; version: number },
): Promise<{ staffId: number; loginRoleKey: null }> {
  const sid = societyIdOf(ctx);
  return staffTx(async t => {
    const s = await lockStaff(sid, id, t, { version: b.version });
    if (!s.userId) throw noLogin();
    const login = (await staffPorts().memberships.loginStatus(sid, [s.userId], t)).get(s.userId);
    if (login?.status === 'INVITED') throw invitationPending();
    if (!login?.memberId) throw noLogin();
    await staffPorts().memberships.end(ctx, login.memberId, b.reason, t);
    const before = snapshot(s);
    s.loginRoleKey = null;
    bump(s, ctx);
    await s.save({ transaction: t });
    await auditStaff(ctx, t, {
      action: AUDIT.staffLoginEnded,
      entityType: ENTITY.staff,
      entityId: s.id,
      entityLabel: s.name,
      before,
      after: { loginRoleKey: null },
      reason: b.reason,
    });
    changedAfterCommit(t, sid, s.id);
    return { staffId: s.id, loginRoleKey: null };
  });
}

// ------------------------------------------------------------------ credentials (8.7, BR-20-21 … 23)
export async function staffCredential(ctx: Ctx, id: number): Promise<CredentialDto> {
  const sid = societyIdOf(ctx);
  const s = await loadStaff(sid, id);
  staffMachine.assert(s.status, 'CREDENTIAL');
  await auditStaff(ctx, null, {
    action: AUDIT.staffCredentialViewed,
    entityType: ENTITY.staff,
    entityId: s.id,
    entityLabel: s.name,
  });
  return credentialDto(sid, 'STAFF', s);
}

export async function regenerateStaffCredential(
  ctx: Ctx,
  id: number,
  b: { passcode: boolean; qr: boolean; version: number },
): Promise<CredentialDto> {
  const sid = societyIdOf(ctx);
  const s = await staffTx(async t => {
    const row = await lockStaff(sid, id, t, { version: b.version });
    staffMachine.assert(row.status, 'CREDENTIAL');
    const beforeQr = row.qrVersion;
    if (b.passcode) {
      const p = await newPasscode(t, sid, 'STAFF');
      row.passcodeLookup = p.passcodeLookup;
      row.passcodeEnc = p.passcodeEnc;
    }
    if (b.qr) row.qrVersion += 1;
    bump(row, ctx);
    await row.save({ transaction: t });
    await auditStaff(ctx, t, {
      action: AUDIT.staffCredentialRegenerated,
      entityType: ENTITY.staff,
      entityId: row.id,
      entityLabel: row.name,
      before: { qrVersion: beforeQr },
      after: { passcode: b.passcode, qr: b.qr, qrVersion: row.qrVersion },
    });
    changedAfterCommit(t, sid, row.id, true);
    return row;
  });
  return credentialDto(sid, 'STAFF', s);
}

// ------------------------------------------------------------------ blacklist (8.8, BR-20-53)
export async function blacklistStaff(
  ctx: Ctx,
  id: number,
  b: { reason: string; version: number },
): Promise<BlacklistResultDto> {
  const sid = societyIdOf(ctx);
  return staffTx(async t => {
    const s = await lockStaff(sid, id, t, { version: b.version });
    if (s.status === 'BLACKLISTED')
      throw new AppError(409, ERR.alreadyBlacklisted, 'This person is already blacklisted');
    const before = snapshot(s);
    const to = staffMachine.assert(s.status, 'BLACKLIST');
    const { entryId } = await staffPorts().blacklist.add(
      ctx,
      { personType: 'STAFF', personId: s.id, name: s.name, mobile: s.mobile, reason: b.reason },
      t,
    );
    s.status = to;
    s.statusReason = b.reason;
    s.blacklistEntryId = entryId;
    bump(s, ctx);
    await s.save({ transaction: t });
    await auditStaff(ctx, t, {
      action: AUDIT.staffBlacklisted,
      entityType: ENTITY.staff,
      entityId: s.id,
      entityLabel: s.name,
      before,
      after: snapshot(s),
      reason: b.reason,
    });
    changedAfterCommit(t, sid, s.id, true);
    return { id: s.id, status: s.status, blacklistEntryId: entryId };
  });
}

export async function unblacklistStaff(
  ctx: Ctx,
  id: number,
  b: { reason: string; version: number },
): Promise<BlacklistResultDto> {
  const sid = societyIdOf(ctx);
  return staffTx(async t => {
    const s = await lockStaff(sid, id, t, { version: b.version });
    if (s.status === 'EXITED') staffMachine.assert(s.status, 'UNBLACKLIST');
    if (s.status !== 'BLACKLISTED')
      throw new AppError(409, ERR.notBlacklisted, 'This person is not blacklisted');
    const before = snapshot(s);
    if (s.blacklistEntryId) await staffPorts().blacklist.lift(ctx, s.blacklistEntryId, b.reason, t);
    s.status = staffMachine.assert(s.status, 'UNBLACKLIST');
    s.statusReason = b.reason;
    s.blacklistEntryId = null;
    bump(s, ctx);
    await s.save({ transaction: t });
    await auditStaff(ctx, t, {
      action: AUDIT.staffUnblacklisted,
      entityType: ENTITY.staff,
      entityId: s.id,
      entityLabel: s.name,
      before,
      after: snapshot(s),
      reason: b.reason,
    });
    changedAfterCommit(t, sid, s.id, true);
    return { id: s.id, status: s.status, blacklistEntryId: null };
  });
}
