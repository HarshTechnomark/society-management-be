import { Op, UniqueConstraintError, type Transaction } from 'sequelize';
import { DomesticHelp, DomesticHelpUnit, StaffAttendance } from '../../models';
import { addDays, now } from '../../lib/clock';
import { ConflictError, UnprocessableError, ValidationError } from '../../utils/errors';
import type { Ctx } from '../../types/context';
import { getSocietyInfo } from '../access-control/access-control.access';
import { entitlements } from '../subscriptions/subscriptions.public';
import {
  AUDIT,
  ENT,
  ENTITY,
  ERR,
  LIMITS,
  NOTIFY,
  PERM,
  RT,
  roomUnit,
  type HelpType,
} from './staff.constants';
import { absenceDtos, credentialDto, scheduleOf } from './staff.dto';
import { lifecycle, type LinkInput } from './staff.lifecycle';
import { staffPorts } from './staff.ports';
import {
  assertSchedule,
  displayNameOf,
  helpStatusOnCreate,
  isWorkDay,
  maskMobile,
  nameOk,
  normaliseMobile,
  ratingAvgText,
  reviewEligible,
  reviewStatusFor,
  reviewTextOk,
  todayStateOf,
  visitRangeOk,
} from './staff.rules';
import { recomputeRating } from './staff.reviews.service';
import { linkMachine } from './staff.state';
import {
  absenceNotFound,
  auditStaff,
  emitAfterCommit,
  helpNotFound,
  helpsOnAbsence,
  linkNotFound,
  lockAttendance,
  lockHelp,
  lockLink,
  lockUnit,
  membersWith,
  newPasscode,
  notifyAfterCommit,
  pendingChangedAfterCommit,
  residesIn,
  reviewNotFound,
  snapshot,
  societyIdOf,
  staffSettings,
  staffTx,
  todayOf,
  toRecipients,
  unitLabels,
  unitNotFound,
  userIdOf,
} from './staff.shared';
import { helpTypeLabel } from './staff.presence.service';
import { localDateOf } from './staff.time';
import type {
  AbsenceDto,
  CredentialDto,
  HelpForUnit,
  LookupResultDto,
  MeHelpLinkDetailDto,
  MeHelpLinkDto,
} from './staff.types';
import type { TodayState } from './staff.constants';

/**
 * Part 20.4 resident daily help (8.19 – 8.22, BR-20-17, 51 resident side, 55, 56) and `helps.forUnits` (8.26). Every link is limited to
 * `myUnits(ctx)` (another flat's link → `404 HELP_LINK_NOT_FOUND`); changes need a residing link to the unit (BR-20-17). Links are created and
 * ended through 20.2's `lifecycle.createLink` / `endLink`, absences through `lifecycle.createHelpAbsence`.
 */

/** The caller's units (`ctx.unitIds`, module 03). */
const myUnits = (ctx: Ctx): number[] => ctx.unitIds ?? [];
const iso = (d: Date | null | undefined): string | null => (d ? new Date(d).toISOString() : null);

// ------------------------------------------------------------------ today state (8.19, 8.26)
/** Today's state per help id, for the given links' helps (one batch). Only ACTIVE links get a live state; others are `OFF_TODAY`. */
async function todayStates(
  societyId: number,
  tz: string,
  links: readonly DomesticHelpUnit[],
  t?: Transaction,
): Promise<Map<number, { state: TodayState; lastInAt: string | null; lastOutAt: string | null }>> {
  const out = new Map<number, { state: TodayState; lastInAt: string | null; lastOutAt: string | null }>();
  const today = localDateOf(now(), tz);
  const active = links.filter(l => l.status === 'ACTIVE');
  const helpIds = [...new Set(active.map(l => l.domesticHelpId))];
  const [visits, absent] = await Promise.all([
    helpIds.length
      ? StaffAttendance.findAll({
          where: {
            societyId,
            recordType: 'VISIT',
            personType: 'HELP',
            domesticHelpId: { [Op.in]: helpIds },
            voidedAt: null,
            [Op.or]: [{ workDate: today }, { outAt: null }],
          },
          order: [['inAt', 'DESC']],
          transaction: t,
        })
      : [],
    helpsOnAbsence(societyId, helpIds, today, t),
  ]);
  for (const l of links) {
    if (l.status !== 'ACTIVE') {
      out.set(l.id, { state: 'OFF_TODAY', lastInAt: null, lastOutAt: null });
      continue;
    }
    const mine = visits.filter(v => v.domesticHelpId === l.domesticHelpId);
    const open = mine.some(v => !v.outAt);
    const todays = mine.filter(v => v.workDate === today);
    const last = mine[0];
    out.set(l.id, {
      state: todayStateOf({
        workDay: isWorkDay(l.workDaysMask, today),
        onAbsence: absent.has(l.domesticHelpId),
        open,
        visitedToday: todays.length > 0,
      }),
      lastInAt: iso(last?.inAt),
      lastOutAt: iso(last?.outAt),
    });
  }
  return out;
}

// ------------------------------------------------------------------ 8.19 DTO
/** 8.19 items for the caller's links (one batch). Mobile unmasked only for ACTIVE links (BR-20-55). */
export async function meLinkDtos(
  ctx: Ctx,
  links: readonly DomesticHelpUnit[],
  t?: Transaction,
): Promise<MeHelpLinkDto[]> {
  if (!links.length) return [];
  const societyId = societyIdOf(ctx);
  const today = todayOf(ctx);
  const helpIds = [...new Set(links.map(l => l.domesticHelpId))];
  const [helps, labels, states, settings, reviewsOn] = await Promise.all([
    DomesticHelp.findAll({ where: { societyId, id: { [Op.in]: helpIds } }, paranoid: false, transaction: t }),
    unitLabels(
      societyId,
      links.map(l => l.unitId),
      t,
    ),
    todayStates(societyId, ctx.society?.timezone || 'Asia/Kolkata', links, t),
    staffSettings(societyId),
    entitlements.isFeatureOn(societyId, ENT.reviews as never),
  ]);
  const byId = new Map(helps.map(h => [h.id, h]));
  return links.map(l => {
    const h = byId.get(l.domesticHelpId)!;
    return {
      linkId: l.id,
      unitId: l.unitId,
      unitLabel: labels.get(l.unitId) ?? '',
      status: l.status,
      help: {
        id: h.id,
        name: h.name,
        helpType: h.helpType,
        mobile: l.status === 'ACTIVE' ? (h.mobile ?? null) : maskMobile(h.mobile),
        photoFileId: h.photoFileId ?? null,
        status: h.status,
        verificationStatus: h.verificationStatus,
        ratingAvg: ratingAvgText(h.ratingAvgX100),
        ratingCount: h.ratingCount,
      },
      schedule: scheduleOf(l),
      notifyOnEntry: !!l.notifyOnEntry,
      notifyOnExit: !!l.notifyOnExit,
      absenceAlert: !!l.absenceAlert,
      absenceGraceMinutes: l.absenceGraceMinutes ?? null,
      startDate: l.startDate,
      endDate: l.endDate ?? null,
      today: states.get(l.id) ?? { state: 'OFF_TODAY', lastInAt: null, lastOutAt: null },
      myReview:
        l.reviewStatus && l.ratingStars
          ? { ratingStars: l.ratingStars, reviewText: l.reviewText ?? null, reviewStatus: l.reviewStatus }
          : null,
      canReview:
        reviewsOn &&
        reviewEligible({
          linkStatus: l.status,
          startDate: l.startDate,
          endDate: l.endDate ?? null,
          today,
          reviewMinDays: settings.reviewMinDays,
        }),
      version: l.version,
    };
  });
}
const meLinkDto = async (ctx: Ctx, l: DomesticHelpUnit, t?: Transaction) =>
  (await meLinkDtos(ctx, [l], t))[0]!;

// ------------------------------------------------------------------ access (BR-20-17)
/** A link of one of the caller's units (no lock) or `404 HELP_LINK_NOT_FOUND`. */
async function myLink(ctx: Ctx, linkId: number, t?: Transaction): Promise<DomesticHelpUnit> {
  const l = await DomesticHelpUnit.findOne({
    where: { id: linkId, societyId: societyIdOf(ctx) },
    transaction: t,
  });
  if (!l || !myUnits(ctx).includes(l.unitId)) throw linkNotFound();
  return l;
}
/** BR-20-17: the caller resides in the unit (`422 NOT_RESIDING_IN_UNIT`). */
async function assertResiding(ctx: Ctx, unitId: number): Promise<void> {
  const userId = userIdOf(ctx);
  if (!userId || !(await residesIn(societyIdOf(ctx), unitId, userId)))
    throw new UnprocessableError(
      ERR.notResidingInUnit,
      'Only people living in this flat can change its daily help',
      [{ field: 'unitId', message: 'Not residing' }],
    );
}

// ------------------------------------------------------------------ 8.19 reads
export async function listMyHelp(
  ctx: Ctx,
  q: { unitId?: number; includeEnded?: boolean },
): Promise<{ items: MeHelpLinkDto[] }> {
  if (q.unitId !== undefined && !myUnits(ctx).includes(q.unitId)) throw unitNotFound();
  const unitIds: number[] = q.unitId !== undefined ? [q.unitId] : myUnits(ctx);
  if (!unitIds.length) return { items: [] };
  const links = await DomesticHelpUnit.findAll({
    where: {
      societyId: societyIdOf(ctx),
      unitId: { [Op.in]: [...unitIds] },
      ...(q.includeEnded ? {} : { status: { [Op.in]: ['PENDING_APPROVAL', 'ACTIVE'] } }),
    },
    order: [
      ['unitId', 'ASC'],
      ['id', 'DESC'],
    ],
  });
  return { items: await meLinkDtos(ctx, links) };
}

export async function myHelpDetail(ctx: Ctx, linkId: number): Promise<MeHelpLinkDetailDto> {
  const societyId = societyIdOf(ctx);
  const l = await myLink(ctx, linkId);
  const today = todayOf(ctx);
  const [base, reviews, absences] = await Promise.all([
    meLinkDto(ctx, l),
    DomesticHelpUnit.findAll({
      where: {
        societyId,
        domesticHelpId: l.domesticHelpId,
        reviewStatus: 'PUBLISHED',
        reviewedAt: { [Op.gte]: addDays(now(), -LIMITS.ratingWindowDays) },
      },
      attributes: ['ratingStars', 'reviewText', 'reviewedAt'],
      order: [['reviewedAt', 'DESC']],
      limit: 50,
    }),
    StaffAttendance.findAll({
      where: {
        societyId,
        recordType: 'LEAVE',
        personType: 'HELP',
        domesticHelpId: l.domesticHelpId,
        leaveStatus: 'APPROVED',
        leaveTo: { [Op.gte]: today },
      },
      order: [['leaveFrom', 'ASC']],
    }),
  ]);
  return {
    ...base,
    reviews: reviews.map(r => ({
      ratingStars: r.ratingStars!,
      reviewText: r.reviewText ?? null,
      reviewedAt: iso(r.reviewedAt),
    })),
    absences: absenceDtos(absences, userIdOf(ctx)),
  };
}

// ------------------------------------------------------------------ 8.20 lookup
export async function lookupHelp(ctx: Ctx, rawMobile: string): Promise<LookupResultDto> {
  const societyId = societyIdOf(ctx);
  const mobile = normaliseMobile(rawMobile);
  if (!mobile) throw new ValidationError([{ field: 'mobile', message: 'Enter a 10-digit mobile number' }]);
  const rows = await DomesticHelp.findAll({ where: { societyId, mobile }, order: [['id', 'DESC']] });
  const help = rows.find(r => r.status !== 'REJECTED') ?? rows[0] ?? null;
  await auditStaff(ctx, null, {
    action: AUDIT.helpLookedUp,
    entityType: ENTITY.help,
    entityId: help?.id ?? 0,
    after: { mobile: maskMobile(mobile), found: !!help },
  });
  if (!help) return { found: false };
  let reason: 'NOT_AVAILABLE' | 'ALREADY_LINKED' | undefined;
  if (['SUSPENDED', 'BLACKLISTED', 'REJECTED'].includes(help.status)) reason = 'NOT_AVAILABLE';
  else if (
    myUnits(ctx).length &&
    (await DomesticHelpUnit.count({
      where: {
        societyId,
        domesticHelpId: help.id,
        unitId: { [Op.in]: [...myUnits(ctx)] },
        status: { [Op.in]: ['PENDING_APPROVAL', 'ACTIVE'] },
      },
    }))
  )
    reason = 'ALREADY_LINKED';
  return {
    found: true,
    helpId: help.id,
    displayName: displayNameOf(help.name),
    helpType: help.helpType,
    photoFileId: help.photoFileId ?? null,
    verificationStatus: help.verificationStatus,
    ratingAvg: ratingAvgText(help.ratingAvgX100),
    ratingCount: help.ratingCount,
    canAdd: !reason,
    ...(reason ? { reason } : {}),
  };
}

// ------------------------------------------------------------------ 8.21 add
export interface MeAddInput extends Partial<Omit<LinkInput, 'unitId'>> {
  unitId: number;
  slot1From: string;
  slot1To: string;
  domesticHelpId?: number;
  newHelp?: { name: string; mobile?: string | null; helpType: HelpType; photoFileId?: number | null };
}
export async function addMyHelp(
  ctx: Ctx,
  body: MeAddInput,
): Promise<MeHelpLinkDto & { pendingApproval: boolean }> {
  const societyId = societyIdOf(ctx);
  const userId = userIdOf(ctx)!;
  if ((body.domesticHelpId === undefined) === (body.newHelp === undefined))
    throw new ValidationError([
      { field: 'domesticHelpId', message: 'Send either domesticHelpId or newHelp' },
    ]);
  if (!myUnits(ctx).includes(body.unitId)) throw unitNotFound();
  const link: LinkInput = {
    unitId: body.unitId,
    workDaysMask: body.workDaysMask ?? 127,
    slot1From: body.slot1From,
    slot1To: body.slot1To,
    slot2From: body.slot2From ?? null,
    slot2To: body.slot2To ?? null,
    notifyOnEntry: body.notifyOnEntry ?? true,
    notifyOnExit: body.notifyOnExit ?? false,
    absenceAlert: body.absenceAlert ?? true,
    absenceGraceMinutes: body.absenceGraceMinutes ?? null,
  };
  assertSchedule(link);
  try {
    return await staffTx(async t => {
      const unit = await lockUnit(societyId, body.unitId, t);
      await assertResiding(ctx, body.unitId);
      let help: DomesticHelp;
      if (body.newHelp) {
        const n = body.newHelp;
        const name = n.name.trim();
        if (!nameOk(name))
          throw new ValidationError([{ field: 'newHelp.name', message: 'Enter a valid name' }]);
        const mobile = n.mobile ? normaliseMobile(n.mobile) : null;
        if (n.mobile && !mobile)
          throw new ValidationError([{ field: 'newHelp.mobile', message: 'Enter a 10-digit mobile number' }]);
        if (
          mobile &&
          (await DomesticHelp.count({
            where: { societyId, mobile, status: { [Op.ne]: 'REJECTED' } },
            transaction: t,
          }))
        )
          throw mobileExists();
        const settings = await staffSettings(societyId);
        const cred = await newPasscode(t, societyId, 'HELP');
        help = await DomesticHelp.create(
          {
            societyId,
            name,
            mobile,
            helpType: n.helpType,
            photoFileId: n.photoFileId ?? null,
            status: helpStatusOnCreate({
              addedVia: 'RESIDENT',
              hasLinks: true,
              requiresApproval: settings.helpRequiresApproval,
            }),
            addedVia: 'RESIDENT',
            passcodeLookup: cred.passcodeLookup,
            passcodeEnc: cred.passcodeEnc,
            createdBy: userId,
            updatedBy: userId,
          } as never,
          { transaction: t },
        );
        if (n.photoFileId)
          await staffPorts().files.link(ctx, [n.photoFileId], 'domestic_help', help.id, 'USER_PHOTO', t);
        await auditStaff(ctx, t, {
          action: AUDIT.helpCreated,
          entityType: ENTITY.help,
          entityId: help.id,
          entityLabel: help.name,
          after: snapshot(help),
        });
        // the row was just inserted in `t`; lock it as BR-20-16 requires before counting links
        help = await lockHelp(societyId, help.id, t);
      } else {
        help = await lockHelp(societyId, body.domesticHelpId!, t);
      }
      const row = await lifecycle.createLink(
        ctx,
        help.id,
        link,
        { addedVia: 'RESIDENT', addedByUserId: userId },
        t,
      );
      const pendingApproval = row.status === 'PENDING_APPROVAL';
      if (pendingApproval) {
        notifyAfterCommit(
          t,
          NOTIFY.helpPendingApproval,
          toRecipients(await membersWith(societyId, PERM.helpApprove)),
          {
            helpName: help.name,
            helpType: helpTypeLabel(help.helpType),
            unitLabel: unit.label,
          },
          { societyId },
        );
        pendingChangedAfterCommit(t, societyId);
      }
      return { ...(await meLinkDto(ctx, row, t)), pendingApproval };
    });
  } catch (err) {
    if (err instanceof UniqueConstraintError && JSON.stringify(err.fields ?? {}).includes('mobile'))
      throw mobileExists();
    throw err;
  }
}
const mobileExists = () =>
  new ConflictError(
    ERR.helpMobileExists,
    'A help with this mobile is already registered. Use "Find by mobile" to add her.',
  );

// ------------------------------------------------------------------ 8.22 changes
export type MePatchInput = Partial<Omit<LinkInput, 'unitId'>> & { version: number };
export async function patchMyLink(ctx: Ctx, linkId: number, body: MePatchInput): Promise<MeHelpLinkDto> {
  const societyId = societyIdOf(ctx);
  return staffTx(async t => {
    const l = await lockLink(societyId, linkId, t, { unitIds: myUnits(ctx), version: body.version });
    await assertResiding(ctx, l.unitId);
    linkMachine.assert(l.status, 'EDIT');
    const before = snapshot(l);
    const has = (k: keyof MePatchInput) => body[k] !== undefined;
    const schedule = {
      workDaysMask: body.workDaysMask ?? l.workDaysMask,
      slot1From: body.slot1From ?? scheduleOf(l).slot1From,
      slot1To: body.slot1To ?? scheduleOf(l).slot1To,
      slot2From: has('slot2From') ? (body.slot2From ?? null) : scheduleOf(l).slot2From,
      slot2To: has('slot2To') ? (body.slot2To ?? null) : scheduleOf(l).slot2To,
    };
    assertSchedule(schedule);
    await l.update(
      {
        ...schedule,
        ...(has('notifyOnEntry') ? { notifyOnEntry: !!body.notifyOnEntry } : {}),
        ...(has('notifyOnExit') ? { notifyOnExit: !!body.notifyOnExit } : {}),
        ...(has('absenceAlert') ? { absenceAlert: !!body.absenceAlert } : {}),
        ...(has('absenceGraceMinutes') ? { absenceGraceMinutes: body.absenceGraceMinutes ?? null } : {}),
        version: l.version + 1,
        updatedBy: userIdOf(ctx),
      } as never,
      { transaction: t },
    );
    await auditStaff(ctx, t, {
      action: AUDIT.linkUpdated,
      entityType: ENTITY.link,
      entityId: l.id,
      before,
      after: snapshot(l),
    });
    emitAfterCommit(t, roomUnit(l.unitId), RT.helpChanged, { linkId: l.id });
    return meLinkDto(ctx, l, t);
  });
}

export async function endMyLink(ctx: Ctx, linkId: number, version: number): Promise<MeHelpLinkDto> {
  const societyId = societyIdOf(ctx);
  return staffTx(async t => {
    const peek = await myLink(ctx, linkId, t);
    await lockHelp(societyId, peek.domesticHelpId, t);
    const l = await lockLink(societyId, linkId, t, { unitIds: myUnits(ctx), version });
    await assertResiding(ctx, l.unitId);
    linkMachine.assert(l.status, 'END');
    const ended = await lifecycle.endLink(
      ctx,
      l.id,
      { endReason: 'REMOVED_BY_RESIDENT', endedByUserId: userIdOf(ctx), notifyOthers: true },
      t,
    );
    return meLinkDto(ctx, ended, t);
  });
}

export async function myLinkVisits(
  ctx: Ctx,
  linkId: number,
  q: { fromDate: string; toDate: string },
): Promise<{
  items: { inAt: string; outAt: string | null; missingExit: boolean; isOfflineCapture: boolean }[];
}> {
  const l = await myLink(ctx, linkId);
  if (
    !visitRangeOk({ ...q, today: todayOf(ctx), endDate: l.status === 'ENDED' ? (l.endDate ?? null) : null })
  )
    throw new UnprocessableError(ERR.visitRangeInvalid, 'Choose up to 31 days within the last 90 days', [
      { field: 'fromDate', message: 'Out of range' },
    ]);
  // BR-20-56: ACTIVE links, or ENDED ones up to `endDate`; pending or rejected links have no log
  if (l.status !== 'ACTIVE' && l.status !== 'ENDED') return { items: [] };
  const rows = await StaffAttendance.findAll({
    where: {
      societyId: societyIdOf(ctx),
      recordType: 'VISIT',
      personType: 'HELP',
      domesticHelpId: l.domesticHelpId,
      voidedAt: null,
      workDate: { [Op.between]: [q.fromDate, q.toDate] },
    },
    attributes: ['inAt', 'outAt', 'missingExit', 'isOfflineCapture'],
    order: [['inAt', 'DESC']],
  });
  return {
    items: rows.map(r => ({
      inAt: iso(r.inAt)!,
      outAt: iso(r.outAt),
      missingExit: !!r.missingExit,
      isOfflineCapture: !!r.isOfflineCapture,
    })),
  };
}

/** BR-20-23: only for an ACTIVE link of the caller's unit (else `409 INVALID_STATE`); audited. */
export async function myLinkCredential(ctx: Ctx, linkId: number): Promise<CredentialDto> {
  const societyId = societyIdOf(ctx);
  const l = await myLink(ctx, linkId);
  if (l.status !== 'ACTIVE')
    throw new ConflictError(ERR.invalidState, 'The card is shown only for an active help');
  const help = await DomesticHelp.findOne({ where: { id: l.domesticHelpId, societyId } });
  if (!help) throw helpNotFound();
  const dto = credentialDto(societyId, 'HELP', help);
  await auditStaff(ctx, null, {
    action: AUDIT.helpCredentialViewed,
    entityType: ENTITY.help,
    entityId: help.id,
    entityLabel: help.name,
    after: { linkId: l.id, qrVersion: help.qrVersion },
  });
  return dto;
}

export async function addMyAbsence(
  ctx: Ctx,
  linkId: number,
  body: { fromDate: string; toDate: string; reason?: string | null },
): Promise<AbsenceDto> {
  const societyId = societyIdOf(ctx);
  return staffTx(async t => {
    const peek = await myLink(ctx, linkId, t);
    await lockHelp(societyId, peek.domesticHelpId, t);
    const l = await lockLink(societyId, linkId, t, { unitIds: myUnits(ctx) });
    await assertResiding(ctx, l.unitId);
    if (l.status !== 'ACTIVE')
      throw new ConflictError(ERR.invalidState, 'Absence can be added only for an active help');
    const row = await lifecycle.createHelpAbsence(
      ctx,
      l.domesticHelpId,
      {
        fromDate: body.fromDate,
        toDate: body.toDate,
        reason: body.reason?.trim() || null,
        reportedForUnitId: l.unitId,
        requestedVia: 'RESIDENT',
      },
      t,
    );
    return absenceDtos([row], userIdOf(ctx))[0]!;
  });
}

export async function cancelMyAbsence(ctx: Ctx, absenceId: number): Promise<void> {
  const societyId = societyIdOf(ctx);
  const userId = userIdOf(ctx);
  await staffTx(async t => {
    const peek = await StaffAttendance.findOne({
      where: { id: absenceId, societyId, recordType: 'LEAVE', leaveType: 'HELP_ABSENCE' },
      transaction: t,
    });
    if (!peek || !userId || peek.requestedBy !== userId) throw absenceNotFound();
    await lockHelp(societyId, Number(peek.domesticHelpId), t).catch(() => undefined);
    const row = await lockAttendance(societyId, absenceId, t, { recordType: 'LEAVE' }).catch(() => {
      throw absenceNotFound();
    });
    if (row.leaveStatus !== 'APPROVED' || row.leaveTo! < todayOf(ctx))
      throw new ConflictError(ERR.invalidState, 'This absence can no longer be cancelled');
    const before = snapshot(row);
    await row.update(
      { leaveStatus: 'CANCELLED', version: row.version + 1, updatedBy: userId },
      { transaction: t },
    );
    await auditStaff(ctx, t, {
      action: AUDIT.absenceCancelled,
      entityType: ENTITY.attendance,
      entityId: row.id,
      before,
      after: snapshot(row),
    });
  });
}

// ------------------------------------------------------------------ reviews (BR-20-51, BR-20-52, resident side)
export async function putMyReview(
  ctx: Ctx,
  linkId: number,
  body: { ratingStars: number; reviewText?: string | null },
): Promise<{ linkId: number; ratingStars: number; reviewText: string | null; reviewStatus: string }> {
  const societyId = societyIdOf(ctx);
  const text = body.reviewText?.trim() || null;
  if (!reviewTextOk(text))
    throw new UnprocessableError(
      ERR.reviewTextInvalid,
      'Remove phone numbers, links and email addresses from the review',
      [{ field: 'reviewText', message: 'Not allowed' }],
    );
  return staffTx(async t => {
    const peek = await myLink(ctx, linkId, t);
    const help = await lockHelp(societyId, peek.domesticHelpId, t);
    const l = await lockLink(societyId, linkId, t, { unitIds: myUnits(ctx) });
    await assertResiding(ctx, l.unitId);
    const settings = await staffSettings(societyId);
    if (
      !reviewEligible({
        linkStatus: l.status,
        startDate: l.startDate,
        endDate: l.endDate ?? null,
        today: todayOf(ctx),
        reviewMinDays: settings.reviewMinDays,
      })
    )
      throw new UnprocessableError(
        ERR.reviewNotEligible,
        'You can review this help after she has worked for you a while',
      );
    const before = snapshot(l);
    const reviewStatus = reviewStatusFor(settings.reviewModeration, text);
    await l.update(
      {
        ratingStars: body.ratingStars,
        reviewText: text,
        reviewStatus,
        reviewedByUserId: userIdOf(ctx),
        reviewedAt: now(),
        reviewModeratedBy: null,
        reviewModeratedAt: null,
        reviewModerationNote: null,
        version: l.version + 1,
        updatedBy: userIdOf(ctx),
      } as never,
      { transaction: t },
    );
    await recomputeRating(t, help.id);
    await auditStaff(ctx, t, {
      action: AUDIT.reviewSubmitted,
      entityType: ENTITY.link,
      entityId: l.id,
      entityLabel: help.name,
      before,
      after: snapshot(l),
    });
    if (reviewStatus === 'PENDING')
      notifyAfterCommit(
        t,
        NOTIFY.reviewPendingModeration,
        toRecipients(await membersWith(societyId, PERM.helpApprove)),
        { helpName: help.name },
        { societyId },
      );
    return { linkId: l.id, ratingStars: body.ratingStars, reviewText: text, reviewStatus };
  });
}

export async function deleteMyReview(ctx: Ctx, linkId: number): Promise<void> {
  const societyId = societyIdOf(ctx);
  await staffTx(async t => {
    const peek = await myLink(ctx, linkId, t);
    const help = await lockHelp(societyId, peek.domesticHelpId, t);
    const l = await lockLink(societyId, linkId, t, { unitIds: myUnits(ctx) });
    await assertResiding(ctx, l.unitId);
    if (!l.reviewStatus) throw reviewNotFound();
    const before = snapshot(l);
    await l.update(
      {
        ratingStars: null,
        reviewText: null,
        reviewStatus: null,
        reviewedByUserId: null,
        reviewedAt: null,
        reviewModeratedBy: null,
        reviewModeratedAt: null,
        reviewModerationNote: null,
        version: l.version + 1,
        updatedBy: userIdOf(ctx),
      } as never,
      { transaction: t },
    );
    await recomputeRating(t, help.id);
    await auditStaff(ctx, t, {
      action: AUDIT.reviewDeleted,
      entityType: ENTITY.link,
      entityId: l.id,
      entityLabel: help.name,
      before,
      after: snapshot(l),
    });
  });
}

// ------------------------------------------------------------------ 8.26 module 25 home card
export async function helpsForUnits(societyId: number, unitIds: number[]): Promise<HelpForUnit[]> {
  if (!unitIds.length) return [];
  const links = await DomesticHelpUnit.findAll({
    where: { societyId, unitId: { [Op.in]: [...new Set(unitIds)] }, status: 'ACTIVE' },
    order: [
      ['unitId', 'ASC'],
      ['id', 'ASC'],
    ],
  });
  if (!links.length) return [];
  const tz = (await getSocietyInfo(societyId))?.timezone || 'Asia/Kolkata';
  const [helps, states] = await Promise.all([
    DomesticHelp.findAll({
      where: { societyId, id: { [Op.in]: [...new Set(links.map(l => l.domesticHelpId))] } },
      attributes: ['id', 'name', 'helpType'],
    }),
    todayStates(societyId, tz, links),
  ]);
  const byId = new Map(helps.map(h => [h.id, h]));
  return links
    .filter(l => byId.has(l.domesticHelpId))
    .map(l => ({
      linkId: l.id,
      unitId: l.unitId,
      name: byId.get(l.domesticHelpId)!.name,
      helpType: byId.get(l.domesticHelpId)!.helpType,
      todayState: states.get(l.id)!.state,
    }));
}
