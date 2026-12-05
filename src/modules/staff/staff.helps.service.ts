import { Op, UniqueConstraintError, type Transaction, type WhereOptions } from 'sequelize';
import { DomesticHelp, DomesticHelpUnit, StaffAttendance, StaffVerification } from '../../models';
import { now } from '../../lib/clock';
import { AppError, ConflictError, ForbiddenError, UnprocessableError } from '../../utils/errors';
import { pageMeta, type PageMeta } from '../../utils/pagination';
import type { Ctx } from '../../types/context';
import { assertMakerChecker } from '../access-control/access-control.policies';
import { entitlements } from '../subscriptions/subscriptions.public';
import {
  AUDIT,
  ENT,
  ENTITY,
  ERR,
  FILE_PURPOSE,
  LIMITS,
  NOTIFY,
  OPEN_LINK_STATUSES,
  PERM,
  RT,
  roomGate,
  roomUnit,
  type EndReason,
  type HelpStatus,
} from './staff.constants';
import {
  absenceDtos,
  credentialDto,
  currentVerifications,
  helpItemDtos,
  linkDto,
  linkDtos,
} from './staff.dto';
import { endLinkCore } from './staff.helps.core';
import { lifecycle, type LinkInput } from './staff.lifecycle';
import { staffPorts } from './staff.ports';
import { assertSchedule, maskMobile } from './staff.rules';
import {
  auditStaff,
  emitAfterCommit,
  helpNotFound,
  linkNotFound,
  lockHelp,
  lockLink,
  newPasscode,
  notifyAfterCommit,
  pendingChangedAfterCommit,
  snapshot,
  societyIdOf,
  staffTx,
  toRecipients,
  todayOf,
  unitResidentUserIds,
  userIdOf,
} from './staff.shared';
import { helpMachine, invalidState, linkMachine } from './staff.state';
import { hhmm } from './staff.time';
import type {
  AbsenceDto,
  BlacklistResultDto,
  CredentialDto,
  HelpDetailDto,
  HelpItemDto,
  LinkDto,
} from './staff.types';

/**
 * Part 20.2 admin domestic help (8.9 – 8.13, 8.7 / 8.8 help side): register, detail, create with links, edit, delete, approve / reject, suspend /
 * reactivate, blacklist / unblacklist (module 17), links, credentials and absences. Every write runs in `staffTx`, locks the help before its links,
 * checks `version`, audits in the transaction and sends notifications / realtime after commit.
 */

const iso = (d: Date | null | undefined): string | null => (d ? new Date(d).toISOString() : null);
const timeCol = (v: string | null | undefined): string | null =>
  v ? (v.length === 5 ? `${v}:00` : v) : null;

// ------------------------------------------------------------------ reads (8.9)
export interface HelpListQuery {
  page: number;
  limit: number;
  q?: string;
  status?: HelpStatus[];
  helpType?: string[];
  unitId?: number;
  verificationStatus?: string;
  sortBy: 'name' | 'createdAt' | 'ratingAvg';
  sortOrder?: 'asc' | 'desc';
}

export async function listHelps(
  ctx: Ctx,
  q: HelpListQuery,
): Promise<{ data: HelpItemDto[]; pagination: PageMeta }> {
  const societyId = societyIdOf(ctx);
  const where: Record<string | symbol, unknown> = {
    societyId,
    status: q.status?.length ? { [Op.in]: q.status } : { [Op.ne]: 'REJECTED' },
  };
  if (q.helpType?.length) where.helpType = { [Op.in]: q.helpType };
  if (q.verificationStatus) where.verificationStatus = q.verificationStatus;
  if (q.q) {
    const term = q.q.replace(/[%_\\]/g, m => `\\${m}`);
    where[Op.or] = /^\d{2,4}$/.test(q.q)
      ? [{ mobile: { [Op.like]: `%${term}` } }]
      : [{ name: { [Op.like]: `${term}%` } }];
  }
  if (q.unitId) {
    const links = await DomesticHelpUnit.findAll({
      where: { societyId, unitId: q.unitId, status: { [Op.in]: [...OPEN_LINK_STATUSES] } },
      attributes: ['domesticHelpId'],
    });
    where.id = { [Op.in]: [...new Set(links.map(l => l.domesticHelpId))] };
  }
  const dir = (q.sortOrder ?? (q.sortBy === 'name' ? 'asc' : 'desc')).toUpperCase();
  const col = q.sortBy === 'ratingAvg' ? 'ratingAvgX100' : q.sortBy;
  const { rows, count } = await DomesticHelp.findAndCountAll({
    where: where as WhereOptions,
    order: [
      [col, dir],
      ['id', dir],
    ],
    limit: q.limit,
    offset: (q.page - 1) * q.limit,
  });
  return { data: await helpItemDtos(societyId, rows), pagination: pageMeta(q.page, q.limit, count) };
}

/** 8.9 detail (also the answer of create, PATCH and the state actions). `reveal` unmasks phones (BR-20-55; the caller checked the permission). */
export async function helpDetailOf(
  ctx: Ctx,
  help: DomesticHelp,
  o: { reveal?: boolean; t?: Transaction } = {},
): Promise<HelpDetailDto> {
  const societyId = societyIdOf(ctx);
  const t = o.t;
  const today = todayOf(ctx);
  const [item] = await helpItemDtos(societyId, [help], { reveal: o.reveal, t });
  const [links, verifs, visits, absences, reviewsOn] = await Promise.all([
    DomesticHelpUnit.findAll({
      where: { societyId, domesticHelpId: help.id },
      order: [['id', 'DESC']],
      transaction: t,
    }),
    currentVerifications(societyId, 'HELP', help.id, t),
    StaffAttendance.findAll({
      where: { societyId, recordType: 'VISIT', personType: 'HELP', domesticHelpId: help.id, voidedAt: null },
      order: [
        ['inAt', 'DESC'],
        ['id', 'DESC'],
      ],
      limit: LIMITS.recentVisits,
      transaction: t,
    }),
    StaffAttendance.findAll({
      where: {
        societyId,
        recordType: 'LEAVE',
        personType: 'HELP',
        domesticHelpId: help.id,
        leaveStatus: 'APPROVED',
        leaveTo: { [Op.gte]: today },
      },
      order: [['leaveFrom', 'ASC']],
      transaction: t,
    }),
    entitlements.isFeatureOn(societyId, ENT.reviews as never),
  ]);
  const linkRows = await linkDtos(societyId, links, t);
  const label = new Map(linkRows.map(l => [l.linkId, l.unitLabel]));
  return {
    ...item!,
    gender: help.gender ?? null,
    emergencyContactName: help.emergencyContactName ?? null,
    emergencyContactMobile: o.reveal
      ? (help.emergencyContactMobile ?? null)
      : maskMobile(help.emergencyContactMobile),
    address: help.address ?? null,
    statusReason: help.statusReason ?? null,
    addedVia: help.addedVia,
    approvedAt: iso(help.approvedAt),
    createdAt: iso(help.createdAt)!,
    links: linkRows,
    currentVerifications: verifs,
    recentVisits: visits.map(v => ({
      id: v.id,
      workDate: v.workDate!,
      inAt: iso(v.inAt)!,
      outAt: iso(v.outAt),
      missingExit: !!v.missingExit,
      isOfflineCapture: !!v.isOfflineCapture,
    })),
    upcomingAbsences: absenceDtos(absences),
    reviews: reviewsOn
      ? links
          .filter(l => l.reviewStatus && l.ratingStars)
          .map(l => ({
            linkId: l.id,
            unitLabel: label.get(l.id) ?? '',
            ratingStars: l.ratingStars!,
            reviewText: l.reviewText ?? null,
            reviewStatus: l.reviewStatus!,
            reviewedAt: iso(l.reviewedAt),
          }))
      : [],
  };
}

export async function helpDetail(ctx: Ctx, id: number, o: { reveal?: boolean } = {}): Promise<HelpDetailDto> {
  const societyId = societyIdOf(ctx);
  const help = await DomesticHelp.findOne({ where: { id, societyId } });
  if (!help) throw helpNotFound();
  if (o.reveal) {
    if (!ctx.permissions?.has(PERM.contactsView)) throw new ForbiddenError();
    await auditStaff(ctx, null, {
      action: AUDIT.helpContactsRevealed,
      entityType: ENTITY.help,
      entityId: help.id,
      entityLabel: help.name,
    });
  }
  return helpDetailOf(ctx, help, { reveal: !!o.reveal });
}

// ------------------------------------------------------------------ create and edit (8.10, 8.12)
const mobileExists = (helpId: number): AppError =>
  new AppError(409, ERR.helpMobileExists, 'A help with this mobile number already exists', [
    { field: 'mobile', message: 'Already registered', helpId },
  ]);

/** BR-20-3: unique among the society's help that are not REJECTED and not deleted. */
async function assertMobileFree(
  societyId: number,
  mobile: string | null | undefined,
  t: Transaction,
  exceptId?: number,
): Promise<void> {
  if (!mobile) return;
  const other = await DomesticHelp.findOne({
    where: {
      societyId,
      mobile,
      status: { [Op.ne]: 'REJECTED' },
      ...(exceptId ? { id: { [Op.ne]: exceptId } } : {}),
    },
    attributes: ['id'],
    transaction: t,
  });
  if (other) throw mobileExists(other.id);
}
function assertEmergencyMobile(
  mobile: string | null | undefined,
  emergency: string | null | undefined,
): void {
  if (mobile && emergency && mobile === emergency)
    throw new AppError(400, ERR.validationFailed, 'Validation failed', [
      { field: 'emergencyContactMobile', message: 'Use a different number from the help' },
    ]);
}
async function uniqueGuard<T>(societyId: number, mobile: string | null | undefined, fn: () => Promise<T>) {
  try {
    return await fn();
  } catch (err) {
    if (
      err instanceof UniqueConstraintError &&
      mobile &&
      JSON.stringify(err.fields ?? {}).includes('mobile')
    ) {
      const other = await DomesticHelp.findOne({ where: { societyId, mobile }, attributes: ['id'] });
      throw mobileExists(other?.id ?? 0);
    }
    throw err;
  }
}

export interface HelpCreateInput {
  name: string;
  mobile?: string | null;
  gender?: DomesticHelp['gender'];
  helpType: DomesticHelp['helpType'];
  photoFileId?: number | null;
  emergencyContactName?: string | null;
  emergencyContactMobile?: string | null;
  address?: string | null;
  links?: LinkInput[];
}

export async function createHelp(ctx: Ctx, body: HelpCreateInput): Promise<HelpDetailDto> {
  const societyId = societyIdOf(ctx);
  const userId = userIdOf(ctx);
  assertEmergencyMobile(body.mobile, body.emergencyContactMobile);
  for (const l of body.links ?? []) assertSchedule({ ...l, workDaysMask: l.workDaysMask ?? 127 });
  const help = await uniqueGuard(societyId, body.mobile, () =>
    staffTx(async t => {
      await assertMobileFree(societyId, body.mobile, t);
      const sealed = await newPasscode(t, societyId, 'HELP');
      const hasLinks = !!body.links?.length;
      const row = await DomesticHelp.create(
        {
          societyId,
          name: body.name.trim(),
          mobile: body.mobile ?? null,
          gender: body.gender ?? null,
          helpType: body.helpType,
          photoFileId: body.photoFileId ?? null,
          status: hasLinks ? 'ACTIVE' : 'INACTIVE',
          addedVia: 'ADMIN',
          passcodeLookup: sealed.passcodeLookup,
          passcodeEnc: sealed.passcodeEnc,
          emergencyContactName: body.emergencyContactName ?? null,
          emergencyContactMobile: body.emergencyContactMobile ?? null,
          address: body.address ?? null,
          createdBy: userId,
          updatedBy: userId,
        },
        { transaction: t },
      );
      if (row.photoFileId)
        await staffPorts().files.link(ctx, [row.photoFileId], 'domestic_help', row.id, FILE_PURPOSE.photo, t);
      await auditStaff(ctx, t, {
        action: AUDIT.helpCreated,
        entityType: ENTITY.help,
        entityId: row.id,
        entityLabel: row.name,
        after: snapshot(row),
      });
      for (const l of body.links ?? [])
        await lifecycle.createLink(ctx, row.id, l, { addedVia: 'ADMIN', addedByUserId: userId! }, t);
      emitAfterCommit(t, roomGate(societyId), RT.changed, { personType: 'HELP', personId: row.id });
      return row;
    }),
  );
  await help.reload();
  return helpDetailOf(ctx, help);
}

export async function patchHelp(
  ctx: Ctx,
  id: number,
  body: Partial<Omit<HelpCreateInput, 'links'>> & { version: number },
): Promise<HelpDetailDto> {
  const societyId = societyIdOf(ctx);
  const help = await uniqueGuard(societyId, body.mobile, () =>
    staffTx(async t => {
      const row = await lockHelp(societyId, id, t, { version: body.version });
      helpMachine.assert(row.status, 'EDIT');
      const before = snapshot(row);
      const patch: Record<string, unknown> = {};
      for (const k of [
        'name',
        'mobile',
        'gender',
        'helpType',
        'photoFileId',
        'emergencyContactName',
        'emergencyContactMobile',
        'address',
      ] as const)
        if (body[k] !== undefined)
          patch[k] = typeof body[k] === 'string' ? (body[k] as string).trim() : body[k];
      const nextMobile = (patch.mobile !== undefined ? patch.mobile : row.mobile) as string | null;
      const nextEmergency = (
        patch.emergencyContactMobile !== undefined ? patch.emergencyContactMobile : row.emergencyContactMobile
      ) as string | null;
      assertEmergencyMobile(nextMobile, nextEmergency);
      if (patch.mobile !== undefined && patch.mobile !== row.mobile)
        await assertMobileFree(societyId, nextMobile, t, row.id);
      if (patch.photoFileId && patch.photoFileId !== row.photoFileId)
        await staffPorts().files.link(
          ctx,
          [patch.photoFileId as number],
          'domestic_help',
          row.id,
          FILE_PURPOSE.photo,
          t,
        );
      await row.update({ ...patch, version: row.version + 1, updatedBy: userIdOf(ctx) }, { transaction: t });
      await auditStaff(ctx, t, {
        action: AUDIT.helpUpdated,
        entityType: ENTITY.help,
        entityId: row.id,
        entityLabel: row.name,
        before,
        after: snapshot(row),
      });
      emitAfterCommit(t, roomGate(societyId), RT.changed, { personType: 'HELP', personId: row.id });
      return row;
    }),
  );
  return helpDetailOf(ctx, help);
}

/** BR-20-9: soft delete without attendance or verification rows; non-ended links end with `HELP_DELETED`. */
export async function deleteHelp(
  ctx: Ctx,
  id: number,
  body: { reason: string; version: number },
): Promise<void> {
  const societyId = societyIdOf(ctx);
  await staffTx(async t => {
    const help = await lockHelp(societyId, id, t, { version: body.version });
    const [visits, verifs] = await Promise.all([
      StaffAttendance.count({
        where: { societyId, personType: 'HELP', domesticHelpId: help.id },
        transaction: t,
      }),
      StaffVerification.count({
        where: { societyId, personType: 'HELP', domesticHelpId: help.id },
        transaction: t,
      }),
    ]);
    if (visits || verifs)
      throw new ConflictError(
        ERR.personHasRecords,
        'This help has visits or verification records. End the links instead.',
      );
    const before = snapshot(help);
    const open = await DomesticHelpUnit.findAll({
      where: { societyId, domesticHelpId: help.id, status: { [Op.in]: [...OPEN_LINK_STATUSES] } },
      attributes: ['id'],
      transaction: t,
    });
    for (const l of open)
      await endLinkCore(
        ctx,
        l.id,
        { endReason: 'HELP_DELETED', endedByUserId: userIdOf(ctx), notifyOthers: true },
        t,
      );
    await help.reload({ transaction: t });
    await help.update({ version: help.version + 1, updatedBy: userIdOf(ctx) }, { transaction: t });
    await help.destroy({ transaction: t });
    await auditStaff(ctx, t, {
      action: AUDIT.helpDeleted,
      entityType: ENTITY.help,
      entityId: help.id,
      entityLabel: help.name,
      before,
      reason: body.reason,
    });
    emitAfterCommit(t, roomGate(societyId), RT.changed, { personType: 'HELP', personId: help.id });
    if (before?.status === 'PENDING_APPROVAL') pendingChangedAfterCommit(t, societyId);
  });
}

// ------------------------------------------------------------------ state actions (8.12)
async function stateAction(
  ctx: Ctx,
  id: number,
  version: number,
  fn: (help: DomesticHelp, t: Transaction) => Promise<{ action: string; reason?: string | null }>,
): Promise<HelpDetailDto> {
  const societyId = societyIdOf(ctx);
  const help = await staffTx(async t => {
    const row = await lockHelp(societyId, id, t, { version });
    const before = snapshot(row);
    const { action, reason } = await fn(row, t);
    await auditStaff(ctx, t, {
      action,
      entityType: ENTITY.help,
      entityId: row.id,
      entityLabel: row.name,
      before,
      after: snapshot(row),
      reason: reason ?? null,
    });
    emitAfterCommit(t, roomGate(societyId), RT.changed, { personType: 'HELP', personId: row.id });
    return row;
  });
  return helpDetailOf(ctx, help);
}

/** Adders to tell about approval / rejection: the help's creator when a resident added it, and the residents who added its pending links. */
function adders(help: DomesticHelp, links: DomesticHelpUnit[]): number[] {
  const ids = links.filter(l => l.addedVia === 'RESIDENT').map(l => l.addedByUserId);
  if (help.addedVia === 'RESIDENT' && help.createdBy) ids.push(help.createdBy);
  return ids;
}

export function approveHelp(ctx: Ctx, id: number, body: { version: number }): Promise<HelpDetailDto> {
  const societyId = societyIdOf(ctx);
  return stateAction(ctx, id, body.version, async (help, t) => {
    const status = helpMachine.assert(help.status, 'APPROVE');
    if (help.createdBy) assertMakerChecker(ctx, help.createdBy);
    const links = await DomesticHelpUnit.findAll({
      where: { societyId, domesticHelpId: help.id, status: 'PENDING_APPROVAL' },
      order: [['id', 'ASC']],
      transaction: t,
      lock: t.LOCK.UPDATE,
    });
    for (const l of links) {
      await l.update(
        {
          status: linkMachine.assert(l.status, 'APPROVE'),
          version: l.version + 1,
          updatedBy: userIdOf(ctx),
        },
        { transaction: t },
      );
      emitAfterCommit(t, roomUnit(l.unitId), RT.helpChanged, { linkId: l.id });
    }
    await help.update(
      {
        status,
        statusReason: null,
        approvedBy: userIdOf(ctx),
        approvedAt: now(),
        version: help.version + 1,
        updatedBy: userIdOf(ctx),
      },
      { transaction: t },
    );
    notifyAfterCommit(
      t,
      NOTIFY.helpApproved,
      toRecipients(adders(help, links)),
      { helpName: help.name },
      { societyId },
    );
    pendingChangedAfterCommit(t, societyId);
    return { action: AUDIT.helpApproved };
  });
}

export function rejectHelp(
  ctx: Ctx,
  id: number,
  body: { reason: string; version: number },
): Promise<HelpDetailDto> {
  const societyId = societyIdOf(ctx);
  return stateAction(ctx, id, body.version, async (help, t) => {
    const status = helpMachine.assert(help.status, 'REJECT');
    const links = await DomesticHelpUnit.findAll({
      where: { societyId, domesticHelpId: help.id, status: 'PENDING_APPROVAL' },
      order: [['id', 'ASC']],
      transaction: t,
      lock: t.LOCK.UPDATE,
    });
    const today = todayOf(ctx);
    for (const l of links) {
      await l.update(
        {
          status: linkMachine.assert(l.status, 'REJECT'),
          endReason: 'HELP_REJECTED',
          endDate: today,
          endedByUserId: userIdOf(ctx),
          version: l.version + 1,
          updatedBy: userIdOf(ctx),
        },
        { transaction: t },
      );
      emitAfterCommit(t, roomUnit(l.unitId), RT.helpChanged, { linkId: l.id });
    }
    await help.update(
      { status, statusReason: body.reason, version: help.version + 1, updatedBy: userIdOf(ctx) },
      { transaction: t },
    );
    notifyAfterCommit(
      t,
      NOTIFY.helpRejected,
      toRecipients(adders(help, links)),
      {
        helpName: help.name,
        reason: body.reason,
      },
      { societyId },
    );
    pendingChangedAfterCommit(t, societyId);
    return { action: AUDIT.helpRejected, reason: body.reason };
  });
}

export function suspendHelp(
  ctx: Ctx,
  id: number,
  body: { reason: string; version: number },
): Promise<HelpDetailDto> {
  return stateAction(ctx, id, body.version, async (help, t) => {
    const status = helpMachine.assert(help.status, 'SUSPEND');
    await help.update(
      { status, statusReason: body.reason, version: help.version + 1, updatedBy: userIdOf(ctx) },
      { transaction: t },
    );
    return { action: AUDIT.helpSuspended, reason: body.reason };
  });
}

/** 6.2: SUSPENDED → ACTIVE with non-ended links, else INACTIVE; refused while module 17 lists the person (`422 PERSON_BLACKLISTED`). */
export function reactivateHelp(ctx: Ctx, id: number, body: { version: number }): Promise<HelpDetailDto> {
  const societyId = societyIdOf(ctx);
  return stateAction(ctx, id, body.version, async (help, t) => {
    helpMachine.assert(help.status, 'REACTIVATE');
    const listed = await staffPorts().blacklist.check(societyId, {
      ...(help.mobile ? { mobile: help.mobile } : {}),
      personType: 'HELP',
      personId: help.id,
    });
    if (listed)
      throw new UnprocessableError(ERR.personBlacklisted, 'This person is on the gate blacklist', [
        { field: 'person', message: listed.reason },
      ]);
    const open = await DomesticHelpUnit.count({
      where: { societyId, domesticHelpId: help.id, status: { [Op.in]: [...OPEN_LINK_STATUSES] } },
      transaction: t,
    });
    await help.update(
      {
        status: open ? 'ACTIVE' : 'INACTIVE',
        statusReason: null,
        version: help.version + 1,
        updatedBy: userIdOf(ctx),
      },
      { transaction: t },
    );
    return { action: AUDIT.helpReactivated };
  });
}

// ------------------------------------------------------------------ blacklist (8.8, BR-20-53)
export async function blacklistHelp(
  ctx: Ctx,
  id: number,
  body: { reason: string; version: number },
): Promise<BlacklistResultDto> {
  const societyId = societyIdOf(ctx);
  return staffTx(async t => {
    const help = await lockHelp(societyId, id, t, { version: body.version });
    if (help.status === 'BLACKLISTED')
      throw new ConflictError(ERR.alreadyBlacklisted, 'This help is already blacklisted');
    const status = helpMachine.assert(help.status, 'BLACKLIST');
    const before = snapshot(help);
    // a help without a mobile cannot get a module 17 entry (README deviation): blacklisted locally only
    const entry = help.mobile
      ? await staffPorts().blacklist.add(
          ctx,
          {
            personType: 'HELP',
            personId: help.id,
            name: help.name,
            mobile: help.mobile,
            reason: body.reason,
          },
          t,
        )
      : null;
    await help.update(
      {
        status,
        statusReason: body.reason,
        blacklistEntryId: entry?.entryId ?? null,
        version: help.version + 1,
        updatedBy: userIdOf(ctx),
      },
      { transaction: t },
    );
    await auditStaff(ctx, t, {
      action: AUDIT.helpBlacklisted,
      entityType: ENTITY.help,
      entityId: help.id,
      entityLabel: help.name,
      before,
      after: snapshot(help),
      reason: body.reason,
    });
    const links = await DomesticHelpUnit.findAll({
      where: { societyId, domesticHelpId: help.id, status: 'ACTIVE' },
      attributes: ['id', 'unitId'],
      transaction: t,
    });
    const residents = (await Promise.all(links.map(l => unitResidentUserIds(societyId, l.unitId)))).flat();
    for (const l of links) emitAfterCommit(t, roomUnit(l.unitId), RT.helpChanged, { linkId: l.id });
    emitAfterCommit(t, roomGate(societyId), RT.changed, { personType: 'HELP', personId: help.id });
    notifyAfterCommit(t, NOTIFY.helpBlocked, toRecipients(residents), { helpName: help.name }, { societyId });
    return { id: help.id, status: help.status, blacklistEntryId: help.blacklistEntryId ?? null };
  });
}

export async function unblacklistHelp(
  ctx: Ctx,
  id: number,
  body: { reason: string; version: number },
): Promise<BlacklistResultDto> {
  const societyId = societyIdOf(ctx);
  return staffTx(async t => {
    const help = await lockHelp(societyId, id, t, { version: body.version });
    if (help.status === 'REJECTED') throw invalidState('domestic help', help.status, 'UNBLACKLIST');
    if (help.status !== 'BLACKLISTED')
      throw new ConflictError(ERR.notBlacklisted, 'This help is not blacklisted');
    const status = helpMachine.assert(help.status, 'UNBLACKLIST');
    const before = snapshot(help);
    if (help.blacklistEntryId) await staffPorts().blacklist.lift(ctx, help.blacklistEntryId, body.reason, t);
    await help.update(
      {
        status,
        statusReason: body.reason,
        blacklistEntryId: null,
        version: help.version + 1,
        updatedBy: userIdOf(ctx),
      },
      { transaction: t },
    );
    await auditStaff(ctx, t, {
      action: AUDIT.helpUnblacklisted,
      entityType: ENTITY.help,
      entityId: help.id,
      entityLabel: help.name,
      before,
      after: snapshot(help),
      reason: body.reason,
    });
    emitAfterCommit(t, roomGate(societyId), RT.changed, { personType: 'HELP', personId: help.id });
    return { id: help.id, status: help.status, blacklistEntryId: null };
  });
}

// ------------------------------------------------------------------ credentials (8.7)
export async function helpCredential(ctx: Ctx, id: number): Promise<CredentialDto> {
  const societyId = societyIdOf(ctx);
  const help = await DomesticHelp.findOne({ where: { id, societyId } });
  if (!help) throw helpNotFound();
  helpMachine.assert(help.status, 'CREDENTIAL');
  await auditStaff(ctx, null, {
    action: AUDIT.helpCredentialViewed,
    entityType: ENTITY.help,
    entityId: help.id,
    entityLabel: help.name,
  });
  return credentialDto(societyId, 'HELP', help);
}

export async function regenerateHelpCredential(
  ctx: Ctx,
  id: number,
  body: { passcode: boolean; qr: boolean; version: number },
): Promise<CredentialDto> {
  const societyId = societyIdOf(ctx);
  return staffTx(async t => {
    const help = await lockHelp(societyId, id, t, { version: body.version });
    helpMachine.assert(help.status, 'CREDENTIAL');
    const patch: Record<string, unknown> = { version: help.version + 1, updatedBy: userIdOf(ctx) };
    if (body.passcode) {
      const sealed = await newPasscode(t, societyId, 'HELP');
      patch.passcodeLookup = sealed.passcodeLookup;
      patch.passcodeEnc = sealed.passcodeEnc;
    }
    if (body.qr) patch.qrVersion = help.qrVersion + 1;
    await help.update(patch, { transaction: t });
    await auditStaff(ctx, t, {
      action: AUDIT.helpCredentialRegenerated,
      entityType: ENTITY.help,
      entityId: help.id,
      entityLabel: help.name,
      after: { passcode: body.passcode, qr: body.qr, qrVersion: help.qrVersion },
    });
    const links = await DomesticHelpUnit.findAll({
      where: { societyId, domesticHelpId: help.id, status: 'ACTIVE' },
      attributes: ['unitId'],
      transaction: t,
    });
    const residents = (await Promise.all(links.map(l => unitResidentUserIds(societyId, l.unitId)))).flat();
    notifyAfterCommit(
      t,
      NOTIFY.helpCredentialChanged,
      toRecipients(residents),
      { helpName: help.name },
      { societyId },
    );
    emitAfterCommit(t, roomGate(societyId), RT.changed, { personType: 'HELP', personId: help.id });
    return credentialDto(societyId, 'HELP', help);
  });
}

// ------------------------------------------------------------------ links (8.11)
export async function createHelpLink(ctx: Ctx, helpId: number, body: LinkInput): Promise<LinkDto> {
  const societyId = societyIdOf(ctx);
  const userId = userIdOf(ctx)!;
  const link = await staffTx(async t => {
    await lockHelp(societyId, helpId, t);
    return lifecycle.createLink(ctx, helpId, body, { addedVia: 'ADMIN', addedByUserId: userId }, t);
  });
  return linkDto(societyId, link);
}

export async function patchHelpLink(
  ctx: Ctx,
  linkId: number,
  body: Partial<Omit<LinkInput, 'unitId'>> & { version: number },
): Promise<LinkDto> {
  const societyId = societyIdOf(ctx);
  const link = await staffTx(async t => {
    const row = await lockLink(societyId, linkId, t, { version: body.version });
    linkMachine.assert(row.status, 'EDIT');
    const schedule = {
      workDaysMask: body.workDaysMask ?? row.workDaysMask,
      slot1From: body.slot1From ?? hhmm(row.slot1From)!,
      slot1To: body.slot1To ?? hhmm(row.slot1To)!,
      slot2From: body.slot2From !== undefined ? body.slot2From : hhmm(row.slot2From),
      slot2To: body.slot2To !== undefined ? body.slot2To : hhmm(row.slot2To),
    };
    assertSchedule(schedule);
    const before = snapshot(row);
    await row.update(
      {
        workDaysMask: schedule.workDaysMask,
        slot1From: timeCol(schedule.slot1From)!,
        slot1To: timeCol(schedule.slot1To)!,
        slot2From: timeCol(schedule.slot2From),
        slot2To: timeCol(schedule.slot2To),
        ...(body.notifyOnEntry !== undefined ? { notifyOnEntry: body.notifyOnEntry } : {}),
        ...(body.notifyOnExit !== undefined ? { notifyOnExit: body.notifyOnExit } : {}),
        ...(body.absenceAlert !== undefined ? { absenceAlert: body.absenceAlert } : {}),
        ...(body.absenceGraceMinutes !== undefined ? { absenceGraceMinutes: body.absenceGraceMinutes } : {}),
        version: row.version + 1,
        updatedBy: userIdOf(ctx),
      },
      { transaction: t },
    );
    await auditStaff(ctx, t, {
      action: AUDIT.linkUpdated,
      entityType: ENTITY.link,
      entityId: row.id,
      before,
      after: snapshot(row),
    });
    emitAfterCommit(t, roomUnit(row.unitId), RT.helpChanged, { linkId: row.id });
    return row;
  });
  return linkDto(societyId, link);
}

/** 8.11 end: `REMOVED_BY_ADMIN`, BR-20-19; the unit's residents get `staff.help_link_ended`. */
export async function endHelpLink(
  ctx: Ctx,
  linkId: number,
  body: { reason: string; version: number },
  endReason: EndReason = 'REMOVED_BY_ADMIN',
): Promise<LinkDto> {
  const societyId = societyIdOf(ctx);
  const link = await staffTx(async t => {
    const peek = await DomesticHelpUnit.findOne({
      where: { id: linkId, societyId },
      attributes: ['id', 'domesticHelpId'],
      transaction: t,
    });
    if (!peek) throw linkNotFound();
    await DomesticHelp.findOne({
      where: { id: peek.domesticHelpId, societyId },
      paranoid: false,
      transaction: t,
      lock: t.LOCK.UPDATE,
    });
    await lockLink(societyId, linkId, t, { version: body.version });
    return endLinkCore(
      ctx,
      linkId,
      { endReason, endedByUserId: userIdOf(ctx), notifyOthers: true, note: body.reason },
      t,
    );
  });
  return linkDto(societyId, link);
}

// ------------------------------------------------------------------ absences (8.13)
export async function createAdminAbsence(
  ctx: Ctx,
  helpId: number,
  body: { fromDate: string; toDate: string; reason?: string | null },
): Promise<AbsenceDto> {
  const row = await staffTx(t =>
    lifecycle.createHelpAbsence(ctx, helpId, { ...body, reportedForUnitId: null, requestedVia: 'ADMIN' }, t),
  );
  return absenceDtos([row])[0]!;
}
