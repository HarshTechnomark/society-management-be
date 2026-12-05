import { Op, UniqueConstraintError, type Transaction } from 'sequelize';
import { DomesticHelp, DomesticHelpUnit, StaffAttendance } from '../../models';
import { AppError, ConflictError, UnprocessableError } from '../../utils/errors';
import type { Ctx } from '../../types/context';
import {
  AUDIT,
  ENTITY,
  ERR,
  LIMITS,
  NOTIFY,
  OPEN_LINK_STATUSES,
  RT,
  roomUnit,
  type AddedVia,
  type EndReason,
} from './staff.constants';
import type { LinkInput } from './staff.lifecycle';
import {
  assertHelpAbsence,
  assertLinkLimits,
  assertSchedule,
  leaveDaysOf,
  linkStatusFor,
} from './staff.rules';
import {
  auditStaff,
  emitAfterCommit,
  helpNotFound,
  linkCounts,
  linkNotFound,
  lockHelp,
  lockUnit,
  notifyAfterCommit,
  snapshot,
  societyIdOf,
  staffSettings,
  toRecipients,
  todayOf,
  unitLabels,
  unitResidentUserIds,
  userIdOf,
} from './staff.shared';
import { helpMachine, invalidState, linkMachine } from './staff.state';

/**
 * Part 20.2 bodies of the lifecycle seams (`lifecycle.createLink`, `endLink`, `createHelpAbsence`): BR-20-15 … 20, BR-20-37. Every function runs
 * inside the caller's transaction, locks the help before its links (BR-20-16 / BR-20-38), audits in `t` and queues notifications and realtime
 * after commit. Used by the admin routes (20.2), the resident routes (20.4) and the reconcile job.
 */

/** BR-20-18: `absenceGraceMinutes` null (use the setting) or 10–240. */
function assertGrace(grace: number | null | undefined): void {
  if (grace === null || grace === undefined) return;
  if (!Number.isInteger(grace) || grace < LIMITS.graceMin || grace > LIMITS.graceMax)
    throw new UnprocessableError(ERR.scheduleInvalid, 'The days or time slots are not valid', [
      { field: 'absenceGraceMinutes', message: `Use ${LIMITS.graceMin} to ${LIMITS.graceMax} minutes` },
    ]);
}

/** `HH:mm` → `HH:mm:ss` for TIME columns (null stays null). */
const timeCol = (v: string | null | undefined): string | null =>
  v ? (v.length === 5 ? `${v}:00` : v) : null;

export async function createLinkCore(
  ctx: Ctx,
  helpId: number,
  input: LinkInput,
  o: { addedVia: AddedVia; addedByUserId: number },
  t: Transaction,
): Promise<DomesticHelpUnit> {
  const societyId = societyIdOf(ctx);
  const help = await lockHelp(societyId, helpId, t);
  const schedule = {
    workDaysMask: input.workDaysMask ?? 127,
    slot1From: input.slot1From,
    slot1To: input.slot1To,
    slot2From: input.slot2From ?? null,
    slot2To: input.slot2To ?? null,
  };
  assertSchedule(schedule);
  assertGrace(input.absenceGraceMinutes);
  const { linkStatus, helpStatus } = linkStatusFor(help.status);
  await lockUnit(societyId, input.unitId, t);
  const [settings, counts] = await Promise.all([
    staffSettings(societyId),
    linkCounts(societyId, help.id, input.unitId, t),
  ]);
  assertLinkLimits({ ...counts, helpMaxUnits: settings.helpMaxUnits, unitMaxHelps: settings.unitMaxHelps });
  const userId = userIdOf(ctx);
  let link: DomesticHelpUnit;
  try {
    link = await DomesticHelpUnit.create(
      {
        societyId,
        domesticHelpId: help.id,
        unitId: input.unitId,
        status: linkStatus,
        workDaysMask: schedule.workDaysMask,
        slot1From: timeCol(schedule.slot1From)!,
        slot1To: timeCol(schedule.slot1To)!,
        slot2From: timeCol(schedule.slot2From),
        slot2To: timeCol(schedule.slot2To),
        notifyOnEntry: input.notifyOnEntry ?? true,
        notifyOnExit: input.notifyOnExit ?? false,
        absenceAlert: input.absenceAlert ?? true,
        absenceGraceMinutes: input.absenceGraceMinutes ?? null,
        startDate: todayOf(ctx),
        addedVia: o.addedVia,
        addedByUserId: o.addedByUserId,
        createdBy: userId,
        updatedBy: userId,
      },
      { transaction: t },
    );
  } catch (err) {
    if (err instanceof UniqueConstraintError)
      throw new ConflictError(ERR.helpAlreadyLinked, 'This help is already linked to this flat');
    throw err;
  }
  if (helpStatus !== help.status) {
    // BR-20-15: an INACTIVE help becomes ACTIVE with a new link
    helpMachine.assert(help.status, 'NEW_LINK');
    await help.update(
      { status: helpStatus, version: help.version + 1, updatedBy: userId },
      { transaction: t },
    );
  }
  await auditStaff(ctx, t, {
    action: AUDIT.linkCreated,
    entityType: ENTITY.link,
    entityId: link.id,
    entityLabel: help.name,
    after: snapshot(link),
  });
  emitAfterCommit(t, roomUnit(link.unitId), RT.helpChanged, { linkId: link.id });
  return link;
}

export async function endLinkCore(
  ctx: Ctx,
  linkId: number,
  o: { endReason: EndReason; endedByUserId: number | null; notifyOthers: boolean; note?: string | null },
  t: Transaction,
): Promise<DomesticHelpUnit> {
  const societyId = societyIdOf(ctx);
  const peek = await DomesticHelpUnit.findOne({
    where: { id: linkId, societyId },
    attributes: ['id', 'domesticHelpId'],
    transaction: t,
  });
  if (!peek) throw linkNotFound();
  // lock order: the help, then its link (BR-20-16)
  const help = await DomesticHelp.findOne({
    where: { id: peek.domesticHelpId, societyId },
    paranoid: false,
    transaction: t,
    lock: t.LOCK.UPDATE,
  });
  if (!help) throw helpNotFound();
  const link = await DomesticHelpUnit.findOne({
    where: { id: linkId, societyId },
    transaction: t,
    lock: t.LOCK.UPDATE,
  });
  if (!link) throw linkNotFound();
  const before = snapshot(link);
  const status = linkMachine.assert(link.status, 'END');
  await link.update(
    {
      status,
      endDate: todayOf(ctx),
      endReason: o.endReason,
      endedByUserId: o.endedByUserId,
      updatedBy: userIdOf(ctx),
      version: link.version + 1,
    },
    { transaction: t },
  );
  await auditStaff(ctx, t, {
    action: AUDIT.linkEnded,
    entityType: ENTITY.link,
    entityId: link.id,
    entityLabel: help.name,
    before,
    after: snapshot(link),
    reason: o.note ? `${o.endReason}: ${o.note}` : o.endReason,
  });
  // BR-20-19: the last non-ended link of an ACTIVE help ends → INACTIVE
  if (help.status === 'ACTIVE' && !help.deletedAt) {
    const open = await DomesticHelpUnit.count({
      where: { societyId, domesticHelpId: help.id, status: { [Op.in]: [...OPEN_LINK_STATUSES] } },
      transaction: t,
    });
    if (!open) {
      const hb = snapshot(help);
      await help.update(
        {
          status: helpMachine.assert(help.status, 'LAST_LINK_ENDED'),
          version: help.version + 1,
          updatedBy: userIdOf(ctx),
        },
        { transaction: t },
      );
      await auditStaff(ctx, t, {
        action: AUDIT.helpInactivated,
        entityType: ENTITY.help,
        entityId: help.id,
        entityLabel: help.name,
        before: hb,
        after: snapshot(help),
      });
    }
  }
  emitAfterCommit(t, roomUnit(link.unitId), RT.helpChanged, { linkId: link.id });
  if (o.notifyOthers) {
    const [residentIds, labels] = await Promise.all([
      unitResidentUserIds(societyId, link.unitId),
      unitLabels(societyId, [link.unitId], t),
    ]);
    notifyAfterCommit(
      t,
      NOTIFY.helpLinkEnded,
      toRecipients(residentIds.filter(id => id !== o.endedByUserId)),
      { helpName: help.name, unitLabel: labels.get(link.unitId) ?? '' },
      { societyId },
    );
  }
  return link;
}

export async function createHelpAbsenceCore(
  ctx: Ctx,
  helpId: number,
  input: {
    fromDate: string;
    toDate: string;
    reason?: string | null;
    reportedForUnitId: number | null;
    requestedVia: 'ADMIN' | 'RESIDENT';
  },
  t: Transaction,
): Promise<StaffAttendance> {
  const societyId = societyIdOf(ctx);
  const help = await lockHelp(societyId, helpId, t);
  if (help.status === 'REJECTED') throw invalidState('domestic help', help.status, 'ABSENCE');
  assertHelpAbsence({ fromDate: input.fromDate, toDate: input.toDate, today: todayOf(ctx) });
  const overlap = await StaffAttendance.findOne({
    where: {
      societyId,
      recordType: 'LEAVE',
      personType: 'HELP',
      domesticHelpId: help.id,
      leaveStatus: 'APPROVED',
      leaveFrom: { [Op.lte]: input.toDate },
      leaveTo: { [Op.gte]: input.fromDate },
    },
    attributes: ['id'],
    transaction: t,
  });
  if (overlap)
    throw new AppError(409, ERR.leaveOverlap, 'An absence is already recorded for these dates', [
      { field: 'fromDate', message: 'Overlaps another absence', absenceId: overlap.id },
    ]);
  const userId = userIdOf(ctx);
  const row = await StaffAttendance.create(
    {
      societyId,
      recordType: 'LEAVE',
      personType: 'HELP',
      staffId: null,
      domesticHelpId: help.id,
      leaveType: 'HELP_ABSENCE',
      leaveFrom: input.fromDate,
      leaveTo: input.toDate,
      isHalfDay: false,
      leaveDays: leaveDaysOf(input.fromDate, input.toDate, false),
      leaveStatus: 'APPROVED',
      leaveReason: input.reason?.trim() || null,
      requestedBy: userId,
      requestedVia: input.requestedVia,
      reportedForUnitId: input.reportedForUnitId,
      createdBy: userId,
      updatedBy: userId,
    } as never,
    { transaction: t },
  );
  await auditStaff(ctx, t, {
    action: AUDIT.absenceCreated,
    entityType: ENTITY.attendance,
    entityId: row.id,
    entityLabel: help.name,
    after: snapshot(row),
  });
  // BR-20-37: residing residents of the OTHER ACTIVE linked units, never naming the reporting unit
  const links = await DomesticHelpUnit.findAll({
    where: { societyId, domesticHelpId: help.id, status: 'ACTIVE' },
    attributes: ['unitId'],
    transaction: t,
  });
  const unitIds = [...new Set(links.map(l => l.unitId))].filter(u => u !== input.reportedForUnitId);
  const userIds = (await Promise.all(unitIds.map(u => unitResidentUserIds(societyId, u)))).flat();
  notifyAfterCommit(
    t,
    NOTIFY.helpAbsenceIntimated,
    toRecipients(userIds.filter(id => id !== userId)),
    { helpName: help.name, fromDate: input.fromDate, toDate: input.toDate },
    { societyId },
  );
  return row;
}
