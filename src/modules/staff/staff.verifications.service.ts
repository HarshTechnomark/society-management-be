import { Op, type Transaction, type WhereOptions } from 'sequelize';
import { DomesticHelp, DomesticHelpUnit, SocietyStaff, StaffVerification } from '../../models';
import { AppError, ForbiddenError, NotFoundError, ValidationError } from '../../utils/errors';
import { pageMeta, type PageMeta } from '../../utils/pagination';
import type { Ctx } from '../../types/context';
import { entitlements } from '../subscriptions/subscriptions.public';
import {
  AUDIT,
  ENTITY,
  ERR,
  FILE_PURPOSE,
  NOTIFY,
  PERM,
  RT,
  VERIFICATION_FEATURE,
  roomAdmin,
  type PersonType,
  type RecordStatus,
  type VerificationType,
} from './staff.constants';
import { verificationDto, verificationDtos } from './staff.dto';
import { staffPorts } from './staff.ports';
import { assertVerified, blocksResidentUpload, mirrorStatus, verificationFieldErrors } from './staff.rules';
import {
  auditStaff,
  emitAfterCommit,
  lockHelp,
  linkNotFound,
  lockLink,
  lockStaff,
  lockVerification,
  membersWith,
  notifyAfterCommit,
  snapshot,
  societyIdOf,
  staffSettings,
  staffTx,
  toRecipients,
  todayOf,
  unitLabels,
  userIdOf,
  verificationNotFound,
} from './staff.shared';
import { verificationMachine } from './staff.state';
import { addDaysYmd } from './staff.time';
import type { VerificationDto } from './staff.types';
import type {
  ResidentUploadInput,
  VerificationCreateInput,
  VerificationListQuery,
  VerificationPatchInput,
  VerifyInput,
} from './staff.verifications.validation';

/**
 * Part 20.1 verification records (8.15, BR-20-45 … 50): admin register, verify / reject, document URL and the resident police upload. Every write
 * locks the person first (staff or help row), then the record; a new record replaces the current one of the same person and type, and the person's
 * `verificationStatus` mirrors the current POLICE record in the same transaction (BR-20-45).
 */
const DOC_URL_MINUTES = 5;

// ------------------------------------------------------------------ access (2.1, 2.2)
const editPerm = (p: PersonType) => (p === 'STAFF' ? PERM.staffEdit : PERM.helpEdit);
const viewPerm = (p: PersonType) => (p === 'STAFF' ? PERM.staffView : PERM.helpView);
/** `403` unless the caller holds the edit permission of the person type; then `402` unless the plan has the type's feature. */
async function assertAccess(
  ctx: Ctx,
  personType: PersonType,
  type: VerificationType,
  mode: 'read' | 'write' = 'write',
): Promise<void> {
  if (!ctx.permissions?.has(editPerm(personType)))
    throw new ForbiddenError('PERMISSION_DENIED', 'You do not have permission to do this');
  await entitlements.assertFeature(ctx, VERIFICATION_FEATURE(type) as never, mode);
}
const personIdOf = (v: StaffVerification): number =>
  Number(v.personType === 'STAFF' ? v.staffId : v.domesticHelpId);
const personCol = (p: PersonType) => (p === 'STAFF' ? 'staffId' : 'domesticHelpId');

/** The person row `FOR UPDATE` (404 STAFF_NOT_FOUND / HELP_NOT_FOUND for unknown, deleted or another society's). */
const lockPerson = (sid: number, p: PersonType, id: number, t: Transaction) =>
  p === 'STAFF' ? lockStaff(sid, id, t) : lockHelp(sid, id, t);

/** BR-20-45: the previous current record of the person and type stops being current (before the insert: unique generated key). */
async function retireCurrent(
  ctx: Ctx,
  sid: number,
  p: PersonType,
  personId: number,
  type: VerificationType,
  t: Transaction,
): Promise<StaffVerification | null> {
  const prev = await StaffVerification.findOne({
    where: {
      societyId: sid,
      personType: p,
      [personCol(p)]: personId,
      verificationType: type,
      isCurrent: true,
    },
    transaction: t,
    lock: t.LOCK.UPDATE,
  });
  if (prev)
    await prev.update(
      { isCurrent: false, version: prev.version + 1, updatedBy: userIdOf(ctx) },
      { transaction: t },
    );
  return prev;
}
/** BR-20-45 mirror: the person's `verificationStatus` follows the current POLICE record (person already locked; version untouched). */
export async function refreshMirror(
  sid: number,
  p: PersonType,
  personId: number,
  t: Transaction,
): Promise<void> {
  const police = await StaffVerification.findOne({
    where: {
      societyId: sid,
      personType: p,
      [personCol(p)]: personId,
      verificationType: 'POLICE',
      isCurrent: true,
    },
    attributes: ['status'],
    transaction: t,
  });
  const status = mirrorStatus(police ? { status: police.status as RecordStatus } : null);
  const Model = (p === 'STAFF' ? SocietyStaff : DomesticHelp) as typeof SocietyStaff;
  await Model.update(
    { verificationStatus: status },
    { where: { id: personId, societyId: sid }, transaction: t },
  );
}
const changed = (t: Transaction, sid: number, p: PersonType, personId: number) =>
  emitAfterCommit(t, roomAdmin(sid), RT.changed, { personType: p, personId });

async function linkFiles(
  ctx: Ctx,
  ids: (number | null | undefined)[],
  verificationId: number,
  t: Transaction,
): Promise<void> {
  const want = ids.filter((x): x is number => !!x);
  if (want.length)
    await staffPorts().files.link(ctx, want, ENTITY.verification, verificationId, FILE_PURPOSE.document, t);
}
const fieldErrors = (errors: { field: string; message: string }[]) => {
  if (errors.length) throw new ValidationError(errors);
};

// ------------------------------------------------------------------ list (8.15)
export async function listVerifications(
  ctx: Ctx,
  q: VerificationListQuery,
): Promise<{ data: VerificationDto[]; pagination: PageMeta }> {
  const sid = societyIdOf(ctx);
  const types = (['STAFF', 'HELP'] as const).filter(
    p => ctx.permissions?.has(viewPerm(p)) && (!q.personType || q.personType === p),
  );
  if (!types.length) return { data: [], pagination: pageMeta(q.page, q.limit, 0) };
  const and: WhereOptions[] = [{ societyId: sid, personType: { [Op.in]: types } }];
  if (q.personId && q.personType) and.push({ [personCol(q.personType)]: q.personId });
  if (q.verificationType) and.push({ verificationType: q.verificationType });
  if (q.status?.length) and.push({ status: { [Op.in]: q.status } });
  if (q.current) and.push({ isCurrent: true });
  if (q.expiringWithinDays !== undefined) {
    const today = todayOf(ctx);
    and.push({ expiresOn: { [Op.between]: [today, addDaysYmd(today, q.expiringWithinDays)] } });
  }
  const dir = (q.sortOrder ?? (q.sortBy === 'expiresOn' ? 'asc' : 'desc')).toUpperCase();
  const order: [unknown, string][] =
    q.sortBy === 'expiresOn'
      ? [
          [StaffVerification.sequelize!.literal('expiresOn IS NULL'), 'ASC'],
          ['expiresOn', dir],
          ['id', dir],
        ]
      : [
          ['createdAt', dir],
          ['id', dir],
        ];
  const { rows, count } = await StaffVerification.findAndCountAll({
    where: { [Op.and]: and },
    order: order as never,
    limit: q.limit,
    offset: (q.page - 1) * q.limit,
  });
  return { data: await verificationDtos(sid, rows), pagination: pageMeta(q.page, q.limit, count) };
}

// ------------------------------------------------------------------ create (8.15)
export async function createVerification(ctx: Ctx, b: VerificationCreateInput): Promise<VerificationDto> {
  const sid = societyIdOf(ctx);
  const today = todayOf(ctx);
  const errs = verificationFieldErrors({ ...b, today });
  if (b.status === 'SUBMITTED' && b.verifiedOn)
    errs.push({ field: 'verifiedOn', message: 'Only for a verified record' });
  fieldErrors(errs);
  await assertAccess(ctx, b.personType, b.verificationType);
  const settings = b.status === 'VERIFIED' ? await staffSettings(sid) : null;
  const row = await staffTx(async t => {
    const person = await lockPerson(sid, b.personType, b.personId, t);
    const expiresOn =
      b.status === 'VERIFIED'
        ? assertVerified({
            verificationType: b.verificationType,
            submittedOn: b.submittedOn,
            verifiedOn: b.verifiedOn,
            expiresOn: b.expiresOn,
            documentFileId: b.documentFileId,
            today,
            policeValidityMonths: settings!.policeVerificationValidityMonths,
          })
        : (b.expiresOn ?? null);
    await retireCurrent(ctx, sid, b.personType, person.id, b.verificationType, t);
    const v = await StaffVerification.create(
      {
        societyId: sid,
        personType: b.personType,
        staffId: b.personType === 'STAFF' ? person.id : null,
        domesticHelpId: b.personType === 'HELP' ? person.id : null,
        verificationType: b.verificationType,
        idDocumentType: b.idDocumentType ?? null,
        idLast4: b.idLast4 ?? null,
        title: b.title ?? null,
        status: b.status,
        policeStation: b.policeStation ?? null,
        referenceNo: b.referenceNo ?? null,
        submittedOn: b.submittedOn,
        verifiedOn: b.status === 'VERIFIED' ? b.verifiedOn! : null,
        expiresOn,
        documentFileId: b.documentFileId ?? null,
        backFileId: b.backFileId ?? null,
        rejectionReason: null,
        verifiedBy: b.status === 'VERIFIED' ? userIdOf(ctx) : null,
        submittedVia: 'ADMIN',
        isCurrent: true,
        lastReminderDays: null,
        createdBy: userIdOf(ctx),
        updatedBy: userIdOf(ctx),
        version: 1,
      },
      { transaction: t },
    );
    await linkFiles(ctx, [b.documentFileId, b.backFileId], v.id, t);
    await refreshMirror(sid, b.personType, person.id, t);
    await auditStaff(ctx, t, {
      action: AUDIT.verificationCreated,
      entityType: ENTITY.verification,
      entityId: v.id,
      entityLabel: `${person.name} ${v.verificationType}`,
      after: snapshot(v),
    });
    changed(t, sid, b.personType, person.id);
    return v;
  });
  return verificationDto(sid, row);
}

/** Loads a record of the society (no lock) to learn its person, then locks person → record with the version. */
async function lockRecord(
  ctx: Ctx,
  id: number,
  version: number,
  t: Transaction,
): Promise<{ v: StaffVerification; person: SocietyStaff | DomesticHelp }> {
  const sid = societyIdOf(ctx);
  const peek = await StaffVerification.findOne({ where: { id, societyId: sid }, transaction: t });
  if (!peek) throw verificationNotFound();
  await assertAccess(ctx, peek.personType, peek.verificationType);
  const person = await lockPerson(sid, peek.personType, personIdOf(peek), t);
  const v = await lockVerification(sid, id, t, { version });
  return { v, person };
}

// ------------------------------------------------------------------ edit (8.15)
export async function patchVerification(
  ctx: Ctx,
  id: number,
  b: VerificationPatchInput,
): Promise<VerificationDto> {
  const sid = societyIdOf(ctx);
  const today = todayOf(ctx);
  const settings = await staffSettings(sid);
  const row = await staffTx(async t => {
    const { v, person } = await lockRecord(ctx, id, b.version, t);
    verificationMachine.assert(v.status, 'EDIT');
    const before = snapshot(v);
    const m = <K extends keyof VerificationPatchInput>(k: K) =>
      (b[k] !== undefined ? b[k] : (v as unknown as Record<string, unknown>)[k]) as VerificationPatchInput[K];
    const merged = {
      verificationType: v.verificationType,
      idDocumentType: m('idDocumentType') ?? null,
      idLast4: m('idLast4') ?? null,
      title: m('title') ?? null,
      policeStation: m('policeStation') ?? null,
      submittedOn: m('submittedOn') ?? v.submittedOn,
    };
    const errs = verificationFieldErrors({ ...merged, submittedOn: b.submittedOn ?? today, today });
    if (v.status === 'SUBMITTED' && b.verifiedOn)
      errs.push({ field: 'verifiedOn', message: 'Use verify to record the verification' });
    fieldErrors(errs);
    let expiresOn = m('expiresOn') ?? null;
    if (v.status === 'VERIFIED')
      expiresOn = assertVerified({
        verificationType: v.verificationType,
        submittedOn: merged.submittedOn,
        verifiedOn: m('verifiedOn'),
        expiresOn: b.expiresOn !== undefined ? b.expiresOn : v.expiresOn,
        documentFileId: m('documentFileId'),
        today,
        policeValidityMonths: settings.policeVerificationValidityMonths,
      });
    await linkFiles(
      ctx,
      [
        b.documentFileId && b.documentFileId !== v.documentFileId ? b.documentFileId : null,
        b.backFileId && b.backFileId !== v.backFileId ? b.backFileId : null,
      ],
      v.id,
      t,
    );
    const set: Record<string, unknown> = { ...b, expiresOn };
    delete set.version;
    if (v.status === 'SUBMITTED') set.verifiedOn = null;
    if (expiresOn !== v.expiresOn) set.lastReminderDays = null;
    await v.update({ ...set, version: v.version + 1, updatedBy: userIdOf(ctx) }, { transaction: t });
    await auditStaff(ctx, t, {
      action: AUDIT.verificationUpdated,
      entityType: ENTITY.verification,
      entityId: v.id,
      entityLabel: `${person.name} ${v.verificationType}`,
      before,
      after: snapshot(v),
    });
    changed(t, sid, v.personType, person.id);
    return v;
  });
  return verificationDto(sid, row);
}

// ------------------------------------------------------------------ verify / reject (8.15, 6.7)
export async function verifyVerification(ctx: Ctx, id: number, b: VerifyInput): Promise<VerificationDto> {
  const sid = societyIdOf(ctx);
  const today = todayOf(ctx);
  const settings = await staffSettings(sid);
  const row = await staffTx(async t => {
    const { v, person } = await lockRecord(ctx, id, b.version, t);
    const to = verificationMachine.assert(v.status, 'VERIFY');
    const before = snapshot(v);
    const documentFileId = b.documentFileId ?? v.documentFileId ?? null;
    const expiresOn = assertVerified({
      verificationType: v.verificationType,
      submittedOn: v.submittedOn,
      verifiedOn: b.verifiedOn,
      expiresOn: b.expiresOn !== undefined ? b.expiresOn : v.expiresOn,
      documentFileId,
      today,
      policeValidityMonths: settings.policeVerificationValidityMonths,
    });
    if (b.documentFileId && b.documentFileId !== v.documentFileId)
      await linkFiles(ctx, [b.documentFileId], v.id, t);
    await v.update(
      {
        status: to,
        verifiedOn: b.verifiedOn,
        expiresOn,
        documentFileId,
        verifiedBy: userIdOf(ctx),
        lastReminderDays: null,
        version: v.version + 1,
        updatedBy: userIdOf(ctx),
      },
      { transaction: t },
    );
    if (v.isCurrent) await refreshMirror(sid, v.personType, person.id, t);
    await auditStaff(ctx, t, {
      action: AUDIT.verificationVerified,
      entityType: ENTITY.verification,
      entityId: v.id,
      entityLabel: `${person.name} ${v.verificationType}`,
      before,
      after: snapshot(v),
    });
    changed(t, sid, v.personType, person.id);
    return v;
  });
  return verificationDto(sid, row);
}

export async function rejectVerification(
  ctx: Ctx,
  id: number,
  b: { reason: string; version: number },
): Promise<VerificationDto> {
  const sid = societyIdOf(ctx);
  const row = await staffTx(async t => {
    const { v, person } = await lockRecord(ctx, id, b.version, t);
    const to = verificationMachine.assert(v.status, 'REJECT');
    const before = snapshot(v);
    await v.update(
      { status: to, rejectionReason: b.reason, version: v.version + 1, updatedBy: userIdOf(ctx) },
      { transaction: t },
    );
    if (v.isCurrent) await refreshMirror(sid, v.personType, person.id, t);
    await auditStaff(ctx, t, {
      action: AUDIT.verificationRejected,
      entityType: ENTITY.verification,
      entityId: v.id,
      entityLabel: `${person.name} ${v.verificationType}`,
      before,
      after: snapshot(v),
      reason: b.reason,
    });
    if (v.submittedVia === 'RESIDENT' && v.createdBy)
      notifyAfterCommit(
        t,
        NOTIFY.verificationRejected,
        toRecipients([v.createdBy]),
        { helpName: person.name, reason: b.reason, verificationId: v.id },
        { societyId: sid },
      );
    changed(t, sid, v.personType, person.id);
    return v;
  });
  return verificationDto(sid, row);
}

// ------------------------------------------------------------------ document URL (8.15, BR-20-49)
export async function verificationDocumentUrl(
  ctx: Ctx,
  id: number,
  q: { which: 'document' | 'back'; disposition?: 'inline' | 'attachment' },
): Promise<{ url: string; expiresAt: string }> {
  const sid = societyIdOf(ctx);
  const v = await StaffVerification.findOne({ where: { id, societyId: sid } });
  if (!v) throw verificationNotFound();
  await assertAccess(ctx, v.personType, v.verificationType, 'read');
  const fileId = q.which === 'back' ? v.backFileId : v.documentFileId;
  if (!fileId) throw new NotFoundError(ERR.verificationNotFound, 'This record has no such document');
  const link = await staffPorts().files.downloadUrl(fileId, DOC_URL_MINUTES, q.disposition);
  if (!link) throw new AppError(409, ERR.fileNotReady, 'The file is not ready yet. Try again shortly.');
  await auditStaff(ctx, null, {
    action: AUDIT.documentDownloaded,
    entityType: ENTITY.verification,
    entityId: v.id,
    after: { which: q.which, fileId },
  });
  return { url: link.url, expiresAt: link.expiresAt.toISOString() };
}

// ------------------------------------------------------------------ resident upload (8.15)
export async function residentUpload(
  ctx: Ctx,
  linkId: number,
  b: ResidentUploadInput,
): Promise<VerificationDto> {
  const sid = societyIdOf(ctx);
  const today = todayOf(ctx);
  fieldErrors(
    verificationFieldErrors({
      verificationType: 'POLICE',
      policeStation: b.policeStation,
      submittedOn: b.submittedOn,
      today,
    }),
  );
  const out = await staffTx(async t => {
    const peek = await DomesticHelpUnit.findOne({ where: { id: linkId, societyId: sid }, transaction: t });
    if (!peek || !(ctx.unitIds ?? []).includes(peek.unitId)) throw linkNotFound();
    const help = await lockHelp(sid, peek.domesticHelpId, t);
    const link = await lockLink(sid, linkId, t, { unitIds: ctx.unitIds ?? [] });
    if (link.status !== 'ACTIVE') throw linkNotFound();
    const current = await StaffVerification.findOne({
      where: {
        societyId: sid,
        personType: 'HELP',
        domesticHelpId: help.id,
        verificationType: 'POLICE',
        isCurrent: true,
      },
      transaction: t,
    });
    if (
      blocksResidentUpload(
        current ? { status: current.status, expiresOn: current.expiresOn ?? null } : null,
        today,
      )
    )
      throw new AppError(
        409,
        ERR.verificationAlreadyCurrent,
        'This help already has a valid police verification',
      );
    await retireCurrent(ctx, sid, 'HELP', help.id, 'POLICE', t);
    const v = await StaffVerification.create(
      {
        societyId: sid,
        personType: 'HELP',
        staffId: null,
        domesticHelpId: help.id,
        verificationType: 'POLICE',
        idDocumentType: null,
        idLast4: null,
        title: null,
        status: 'SUBMITTED',
        policeStation: b.policeStation ?? null,
        referenceNo: b.referenceNo ?? null,
        submittedOn: b.submittedOn,
        verifiedOn: null,
        expiresOn: null,
        documentFileId: b.documentFileId,
        backFileId: null,
        rejectionReason: null,
        verifiedBy: null,
        submittedVia: 'RESIDENT',
        isCurrent: true,
        lastReminderDays: null,
        createdBy: userIdOf(ctx),
        updatedBy: userIdOf(ctx),
        version: 1,
      },
      { transaction: t },
    );
    await linkFiles(ctx, [b.documentFileId], v.id, t);
    await refreshMirror(sid, 'HELP', help.id, t);
    await auditStaff(ctx, t, {
      action: AUDIT.verificationCreated,
      entityType: ENTITY.verification,
      entityId: v.id,
      entityLabel: `${help.name} POLICE`,
      after: { ...snapshot(v), via: 'RESIDENT', linkId: link.id },
    });
    const label = (await unitLabels(sid, [link.unitId], t)).get(link.unitId) ?? '';
    const admins = await membersWith(sid, PERM.helpEdit);
    notifyAfterCommit(
      t,
      NOTIFY.verificationSubmitted,
      toRecipients(admins),
      { helpName: help.name, unitLabel: label, verificationId: v.id },
      { societyId: sid },
    );
    changed(t, sid, 'HELP', help.id);
    return v;
  });
  return verificationDto(sid, out);
}
