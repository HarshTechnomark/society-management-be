import { Op, type Transaction } from 'sequelize';
import { DomesticHelp, DomesticHelpUnit, SocietyStaff, StaffAttendance, StaffShift } from '../../models';
import { addMinutes, now } from '../../lib/clock';
import { logger } from '../../lib/logger';
import { ConflictError, ForbiddenError, UnprocessableError } from '../../utils/errors';
import type { Ctx } from '../../types/context';
import { notify } from '../communication/communication.public';
import { entitlements } from '../subscriptions/subscriptions.public';
import {
  AUDIT,
  ENT,
  ENTITY,
  ERR,
  NOTIFY,
  PERM,
  RT,
  roomGate,
  roomUnit,
  roomUser,
  type Direction,
  type PersonType,
} from './staff.constants';
import { verifyCheckinCode } from './staff.credentials';
import { lifecycle, type RecordVisitInput } from './staff.lifecycle';
import { recordedLateVars } from './staff.notify.templates';
import { staffPorts } from './staff.ports';
import {
  assertOutAfterIn,
  autoCloseDue,
  eventTimeCheck,
  lateMinutesFor,
  matchShift,
  recordedLate,
} from './staff.rules';
import {
  auditStaff,
  emitAfterCommit,
  lockHelp,
  lockStaff,
  membersWith,
  notifyAfterCommit,
  snapshot,
  societyIdOf,
  staffLoginUserId,
  staffSettings,
  staffTx,
  toRecipients,
  touchReports,
  tzOf,
  unitResidentUserIds,
  userIdOf,
} from './staff.shared';
import { localDateOf, localTimeOf } from './staff.time';
import type { VisitEventDto } from './staff.types';

/**
 * Part 20.4 presence core: `lifecycle.recordVisit` (BR-20-24 … BR-20-31, used by gate entries, self check-in and module 17 guard duty), the
 * auto-close of a stale open visit (BR-20-34, shared with the hourly job) and self check-in (BR-20-32, 8.25 `POST /work/staff/attendance`).
 */

const iso = (d: Date | null | undefined): string | null => (d ? new Date(d).toISOString() : null);
const personCol = (t: PersonType) => (t === 'STAFF' ? 'staffId' : 'domesticHelpId');
const HUMAN_TYPE: Record<PersonType, string> = { STAFF: 'Society staff', HELP: 'Domestic help' };

type Person = SocietyStaff | DomesticHelp;

function eventDto(
  v: StaffAttendance,
  direction: Direction,
  o: { notifiedUnits: number; replayed: boolean },
): VisitEventDto {
  return {
    visitId: v.id,
    personType: v.personType,
    personId: Number(v.personType === 'STAFF' ? v.staffId : v.domesticHelpId),
    direction,
    inAt: iso(v.inAt)!,
    outAt: iso(v.outAt),
    isOfflineCapture: !!v.isOfflineCapture,
    lateMinutes: v.lateMinutes ?? null,
    notifiedUnits: o.notifiedUnits,
    replayed: o.replayed,
  };
}

/** The open visit (`outAt` null, not void) of a person, locked (the person row is already locked: BR-20-38 order). */
export async function openVisitOf(
  societyId: number,
  personType: PersonType,
  personId: number,
  t: Transaction,
): Promise<StaffAttendance | null> {
  return StaffAttendance.findOne({
    where: {
      societyId,
      recordType: 'VISIT',
      personType,
      [personCol(personType)]: personId,
      outAt: null,
      voidedAt: null,
    },
    transaction: t,
    lock: t.LOCK.UPDATE,
  });
}

/**
 * BR-20-34: closes an open visit with `outAt = inAt` (zero worked minutes), `missingExit`, `outMethod 'AUTO_CLOSE'`, audit
 * `staff.attendance.auto_closed`; after commit the gate room learns the person left and module 24's cache is touched. Caller holds the locks.
 */
export async function autoCloseVisit(ctx: Ctx, visit: StaffAttendance, t: Transaction): Promise<void> {
  const societyId = societyIdOf(ctx);
  const before = snapshot(visit);
  await visit.update(
    {
      outAt: visit.inAt,
      outMethod: 'AUTO_CLOSE',
      outRecordedBy: null,
      missingExit: true,
      version: visit.version + 1,
      updatedBy: null,
    },
    { transaction: t },
  );
  await auditStaff(ctx, t, {
    action: AUDIT.autoClosed,
    entityType: ENTITY.attendance,
    entityId: visit.id,
    before,
    after: snapshot(visit),
  });
  const personId = Number(visit.personType === 'STAFF' ? visit.staffId : visit.domesticHelpId);
  emitAfterCommit(t, roomGate(societyId), RT.insideChanged, {
    personType: visit.personType,
    personId,
    direction: 'OUT',
    at: iso(visit.inAt),
  });
  touchReports(t, societyId);
}

/** BR-20-27: writes the blocked-attempt audit in its own short transaction, alerts after commit, then refuses with `422 PERSON_BLACKLISTED`. */
async function blockedAttempt(
  ctx: Ctx,
  person: Person,
  input: RecordVisitInput,
  at: Date,
  reason: string,
): Promise<never> {
  const societyId = societyIdOf(ctx);
  await staffTx(async t2 => {
    await auditStaff(ctx, t2, {
      action: AUDIT.blockedAttempt,
      entityType: input.personType === 'STAFF' ? ENTITY.staff : ENTITY.help,
      entityId: person.id,
      entityLabel: person.name,
      after: {
        personType: input.personType,
        personId: person.id,
        direction: input.direction,
        method: input.method,
        at: at.toISOString(),
        locationNodeId: input.locationNodeId ?? null,
      },
      reason,
    });
    notifyAfterCommit(
      t2,
      NOTIFY.blacklistedEntryAttempt,
      toRecipients(await membersWith(societyId, PERM.incidentsView)),
      {
        personName: person.name,
        personType: HUMAN_TYPE[input.personType],
        reason: reason.slice(0, 300),
        time: localTimeOf(at, tzOf(ctx)),
      },
      { societyId },
    );
    emitAfterCommit(t2, roomGate(societyId), RT.blockedAttempt, {
      personType: input.personType,
      personId: person.id,
      name: person.name,
      at: at.toISOString(),
    });
  });
  throw new UnprocessableError(ERR.personBlacklisted, 'This person is blocked from entering', [
    { field: 'person', message: reason },
  ]);
}

/**
 * BR-20-24 … BR-20-31: one IN or OUT of a staff member or help inside the caller's transaction `t` (person row locked first). Returns the 8.24
 * event; a replay of the same `clientEventId`, person and direction returns the stored visit with `replayed: true` and writes nothing.
 */
export async function recordVisitCore(
  ctx: Ctx,
  input: RecordVisitInput,
  t: Transaction,
): Promise<VisitEventDto> {
  const societyId = societyIdOf(ctx);
  const tz = tzOf(ctx);
  const isStaff = input.personType === 'STAFF';
  // 1. person (404 for another society or a deleted row), locked so two gates serialise (section 14)
  const person: Person = isStaff
    ? await lockStaff(societyId, input.personId, t)
    : await lockHelp(societyId, input.personId, t);

  // 2. replay (BR-20-29)
  const prior = await StaffAttendance.findOne({
    where: {
      societyId,
      [Op.or]: [{ inClientEventId: input.clientEventId }, { outClientEventId: input.clientEventId }],
    },
    transaction: t,
  });
  if (prior) {
    const priorPersonId = Number(prior.personType === 'STAFF' ? prior.staffId : prior.domesticHelpId);
    const sameDirection =
      input.direction === 'IN'
        ? prior.inClientEventId === input.clientEventId
        : prior.outClientEventId === input.clientEventId;
    if (prior.personType === input.personType && priorPersonId === person.id && sameDirection)
      return eventDto(prior, input.direction, { notifiedUnits: 0, replayed: true });
    throw new ConflictError(
      ERR.idempotencyKeyReused,
      'This event id was already used for another person or direction',
    );
  }

  const at0 = now();
  const settings = await staffSettings(societyId);
  // 3. IN only: status, module 17 blacklist, active links, verification policy
  let activeLinks: DomesticHelpUnit[] = [];
  let overridden = false;
  if (input.direction === 'IN') {
    const eventAt = input.occurredAt ?? at0;
    if (person.status === 'BLACKLISTED')
      await blockedAttempt(ctx, person, input, eventAt, person.statusReason || 'Blacklisted');
    // an INACTIVE help is one with no non-ended link (BR-20-19), so she gets the no-flat error below, not PERSON_NOT_ALLOWED
    const inactiveHelp = !isStaff && person.status === 'INACTIVE';
    if (person.status !== 'ACTIVE' && !inactiveHelp)
      throw new UnprocessableError(ERR.personNotAllowed, 'This person is not allowed to enter now');
    const hit = await staffPorts().blacklist.check(societyId, {
      ...(person.mobile ? { mobile: person.mobile } : {}),
      personType: input.personType,
      personId: person.id,
    });
    if (hit) await blockedAttempt(ctx, person, input, eventAt, hit.reason || 'Blacklisted');
    if (!isStaff) {
      activeLinks = await DomesticHelpUnit.findAll({
        where: { societyId, domesticHelpId: person.id, status: 'ACTIVE' },
        transaction: t,
      });
      if (!activeLinks.length || inactiveHelp)
        throw new UnprocessableError(ERR.helpNoActiveUnits, 'This help has no active flat');
    }
    if (settings.entryRequiresVerification && person.verificationStatus !== 'VERIFIED') {
      if (!input.overrideReason)
        throw new UnprocessableError(ERR.verificationRequired, 'Police verification is required to enter', [
          { field: 'overrideReason', message: 'Give a reason to let this person in' },
        ]);
      overridden = true;
    }
  } else if (!isStaff) {
    activeLinks = await DomesticHelpUnit.findAll({
      where: { societyId, domesticHelpId: person.id, status: 'ACTIVE' },
      transaction: t,
    });
  }

  // 4. direction (BR-20-25)
  let open = await openVisitOf(societyId, input.personType, person.id, t);
  if (input.direction === 'IN' && open) {
    if (!autoCloseDue(open.inAt!, at0, settings.autoCloseHours))
      throw new ConflictError(ERR.alreadyInside, 'This person is already inside');
    await autoCloseVisit(ctx, open, t);
    open = null;
  }
  if (input.direction === 'OUT' && !open) throw new ConflictError(ERR.notInside, 'This person is not inside');

  // 5. time (BR-20-28, BR-20-25)
  const { at, isOfflineCapture } = eventTimeCheck(input.occurredAt ?? null, at0);
  if (input.direction === 'OUT') assertOutAfterIn(open!.inAt!, at);

  // 6. write
  let visit: StaffAttendance;
  if (input.direction === 'IN') {
    let staffShiftId: number | null = null;
    let lateMinutes: number | null = null;
    if (isStaff) {
      const shifts = await StaffShift.findAll({
        where: {
          societyId,
          staffId: person.id,
          status: 'PUBLISHED',
          startAt: { [Op.lte]: addMinutes(at, 120) },
          endAt: { [Op.gt]: at },
        },
        transaction: t,
      });
      const shift = matchShift(shifts, at);
      if (shift) {
        staffShiftId = shift.id;
        const earlier = await StaffAttendance.count({
          where: { societyId, recordType: 'VISIT', staffShiftId: shift.id, voidedAt: null },
          transaction: t,
        });
        lateMinutes = lateMinutesFor(shift.startAt, at, earlier === 0);
      }
    }
    visit = await StaffAttendance.create(
      {
        societyId,
        recordType: 'VISIT',
        personType: input.personType,
        staffId: isStaff ? person.id : null,
        domesticHelpId: isStaff ? null : person.id,
        workDate: localDateOf(at, tz),
        inAt: at,
        inMethod: input.method,
        inRecordedBy: input.recordedBy,
        inLocationNodeId: input.locationNodeId ?? null,
        inClientEventId: input.clientEventId,
        isOfflineCapture,
        staffShiftId,
        lateMinutes,
        overrideReason: overridden ? input.overrideReason!.trim() : null,
        createdBy: input.recordedBy,
        updatedBy: input.recordedBy,
      } as never,
      { transaction: t },
    );
    await auditStaff(ctx, t, {
      action: AUDIT.entryRecorded,
      entityType: ENTITY.attendance,
      entityId: visit.id,
      entityLabel: person.name,
      after: snapshot(visit),
    });
    if (overridden)
      await auditStaff(ctx, t, {
        action: AUDIT.verificationOverridden,
        entityType: ENTITY.attendance,
        entityId: visit.id,
        entityLabel: person.name,
        after: { verificationStatus: person.verificationStatus },
        reason: input.overrideReason!.trim(),
      });
  } else {
    visit = open!;
    const before = snapshot(visit);
    await visit.update(
      {
        outAt: at,
        outMethod: input.method,
        outRecordedBy: input.recordedBy,
        outLocationNodeId: input.locationNodeId ?? null,
        outClientEventId: input.clientEventId,
        isOfflineCapture: visit.isOfflineCapture || isOfflineCapture,
        version: visit.version + 1,
        updatedBy: input.recordedBy,
      },
      { transaction: t },
    );
    await auditStaff(ctx, t, {
      action: AUDIT.exitRecorded,
      entityType: ENTITY.attendance,
      entityId: visit.id,
      entityLabel: person.name,
      before,
      after: snapshot(visit),
    });
  }

  // 7. after commit: BR-20-31 unit notifications, gate room, own staff login, reports cache
  let notifiedUnits = 0;
  if (!isStaff && (await entitlements.isFeatureOn(societyId, ENT.residentVisibility as never))) {
    const entering = input.direction === 'IN';
    const targets = activeLinks.filter(l => (entering ? l.notifyOnEntry : l.notifyOnExit));
    notifiedUnits = targets.length;
    const late = entering && recordedLate(at, at0, isOfflineCapture);
    const time = localTimeOf(at, tz);
    for (const l of targets) {
      emitAfterCommit(
        t,
        roomUnit(l.unitId),
        entering ? RT.helpEntered : RT.helpExited,
        entering
          ? {
              linkId: l.id,
              domesticHelpId: person.id,
              name: person.name,
              helpType: (person as DomesticHelp).helpType,
              at: at.toISOString(),
              recordedLate: late,
            }
          : { linkId: l.id, domesticHelpId: person.id, name: person.name, at: at.toISOString() },
      );
      t.afterCommit(async () => {
        const ids = await unitResidentUserIds(societyId, l.unitId);
        await notifyNow(
          entering ? NOTIFY.helpEntered : NOTIFY.helpExited,
          ids,
          entering
            ? {
                helpName: person.name,
                helpType: helpTypeLabel((person as DomesticHelp).helpType),
                time,
                ...recordedLateVars(late),
              }
            : { helpName: person.name, time },
          societyId,
        );
      });
    }
  }
  emitAfterCommit(t, roomGate(societyId), RT.insideChanged, {
    personType: input.personType,
    personId: person.id,
    direction: input.direction,
    at: at.toISOString(),
  });
  if (isStaff) {
    const loginUser = staffLoginUserId(person as SocietyStaff);
    if (loginUser)
      emitAfterCommit(t, roomUser(loginUser), RT.attendanceRecorded, {
        visitId: visit.id,
        direction: input.direction,
        at: at.toISOString(),
      });
  }
  touchReports(t, societyId);
  return eventDto(visit, input.direction, { notifiedUnits, replayed: false });
}

/** `notify()` inside an after-commit callback; a failure is logged and never fails the write. */
async function notifyNow(
  templateKey: string,
  userIds: number[],
  data: Record<string, unknown>,
  societyId: number,
): Promise<void> {
  if (!userIds.length) return;
  try {
    await notify(templateKey, toRecipients(userIds), data, { societyId });
  } catch (err) {
    logger.error({ err, templateKey }, 'staff notify failed');
  }
}

/** `COOK` → `Cook` (notification text). */
export const helpTypeLabel = (t: string): string =>
  t
    .toLowerCase()
    .split('_')
    .map((w, i) => (i === 0 ? w.charAt(0).toUpperCase() + w.slice(1) : w))
    .join(' ');

// ------------------------------------------------------------------ 8.25 self check-in (BR-20-32, BR-20-33)
/** 8.25: the caller's staff row in this society (`userId` = caller, not deleted) or `403 NOT_A_STAFF_MEMBER`. */
export async function myStaffRow(ctx: Ctx, t?: Transaction): Promise<SocietyStaff> {
  const userId = userIdOf(ctx);
  const row = userId
    ? await SocietyStaff.findOne({
        where: { societyId: societyIdOf(ctx), userId },
        order: [['id', 'DESC']],
        transaction: t,
      })
    : null;
  if (!row) throw new ForbiddenError(ERR.notAStaffMember, 'You are not on the staff of this society');
  return row;
}

export async function selfCheckIn(
  ctx: Ctx,
  body: { clientEventId: string; direction: Direction; checkinCode: string },
): Promise<VisitEventDto> {
  const societyId = societyIdOf(ctx);
  const staff = await myStaffRow(ctx);
  const settings = await staffSettings(societyId);
  if (!settings.selfCheckInEnabled)
    throw new UnprocessableError(ERR.selfCheckinDisabled, 'Self check-in is turned off for this society');
  if (body.direction === 'IN' && staff.status !== 'ACTIVE')
    throw new UnprocessableError(ERR.staffNotActive, 'Your staff record is not active');
  const code = verifyCheckinCode(body.checkinCode, societyId, now());
  if (code === 'EXPIRED')
    throw new UnprocessableError(
      ERR.checkinCodeExpired,
      'This code has expired. Scan the code on the gate screen again',
      [{ field: 'checkinCode', message: 'Expired' }],
    );
  if (code !== 'OK')
    throw new UnprocessableError(ERR.checkinCodeInvalid, 'This is not the check-in code of this society', [
      { field: 'checkinCode', message: 'Not recognised' },
    ]);
  return staffTx(t =>
    lifecycle.recordVisit(
      ctx,
      {
        personType: 'STAFF',
        personId: staff.id,
        direction: body.direction,
        method: 'SELF_QR',
        clientEventId: body.clientEventId,
        occurredAt: null,
        locationNodeId: null,
        recordedBy: userIdOf(ctx),
      },
      t,
    ),
  );
}
