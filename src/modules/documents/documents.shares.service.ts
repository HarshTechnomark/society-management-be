import { Op, type Transaction, type WhereOptions } from 'sequelize';
import type { z } from 'zod';
import { logger } from '../../lib/logger';
import { MemberRegisterEntry, ShareCertificate, Society, Unit } from '../../models';
import type { Ctx } from '../../types/context';
import { ConflictError, ValidationError } from '../../utils/errors';
import { nextNumber } from '../../utils/numberSequences';
import {
  cancel as cancelApproval,
  lockOpenForEntity,
  request as requestApproval,
} from '../approvals/approvals.public';
import type { ApprovalCtx, ApprovalRequestView } from '../approvals/approvals.types';
import { units } from '../society-setup/society-setup.public';
import { entitlements } from '../subscriptions/subscriptions.public';
import { financialYearOf, isVerifyCode, maskHolderName } from './documents.calc';
import {
  APPROVAL_TYPE,
  AUDIT,
  ENT,
  ENTITY,
  ERR,
  FILE_PURPOSE,
  ROOM,
  RT,
  SERIES,
  type ShareAction,
  type ShareHolder,
} from './documents.constants';
import { documentsPorts } from './documents.ports';
import {
  activeEntriesOf,
  bump,
  digitalShares,
  enqueueSharePdf,
  holderNamesOf,
  holderOrder,
  liveCertificateOf,
  lockSociety,
  mapUnique,
  nextShareFrom,
  sha256,
  shareDetailOf,
  shareNotFound,
  shareViews,
  uniqueShareVerifyCode,
  unitLabelOf,
  ymdOf,
} from './documents.registers.core';
import {
  auditDoc,
  conflict,
  diff,
  docTx,
  documentsSettings,
  emitAfterCommit,
  invalidState,
  lockRow,
  societyCtx,
  societyIdOf,
  snapshot,
  todayOf,
  unprocessable,
  userIdOf,
  verifyUrl,
  fileGone,
} from './documents.shared';
import type * as s from './documents.registers.validation';
import type { ShareCertificateBrief } from './documents.public';
import type {
  DownloadUrl,
  Page,
  ShareCertificateDetail,
  ShareCertificateView,
  VerifyResult,
} from './documents.types';

/**
 * Part 23.3 share certificates service (BR-23-37..42): the share register, drafts, module 14 actions (ISSUE, DUPLICATE, CANCEL) and their
 * decision seam, the SHARE_DUPLICATE seam of 23.2, public verification of SHARE codes, the PDF builder and `currentForUnit`.
 */
type I<T extends z.ZodTypeAny> = z.infer<T>;
const bad = (field: string, message: string) => new ValidationError([{ field, message }]);
const PDF_ATTEMPTS = 5;

// ------------------------------------------------------------------ reads
/** `GET /share-certificates` (the share register). */
export async function listShares(ctx: Ctx, q: I<typeof s.shareList>): Promise<Page<ShareCertificateView>> {
  const societyId = societyIdOf(ctx);
  const where: Record<string | symbol, unknown> = { societyId };
  if (q.status) where.status = q.status;
  if (q.unitId) where.unitId = q.unitId;
  if (q.certificateType) where.certificateType = q.certificateType;
  if (q.q) {
    const like = `%${q.q.replace(/[%_\\]/g, m => `\\${m}`)}%`;
    const unitIds = (
      await Unit.findAll({
        where: { societyId, label: { [Op.like]: like } },
        attributes: ['id'],
        paranoid: false,
      })
    ).map(u => Number(u.id));
    where[Op.or] = [
      { holderNames: { [Op.like]: like } },
      { certificateNo: { [Op.like]: like } },
      { unitId: unitIds.length ? unitIds : [0] },
    ];
  }
  const sortBy = q.sortBy ?? 'shareNoFrom';
  const { rows, count } = await ShareCertificate.findAndCountAll({
    where: where as WhereOptions,
    order: [
      [sortBy, (q.sortOrder ?? 'asc').toUpperCase()],
      ['id', 'ASC'],
    ],
    limit: q.limit,
    offset: (q.page - 1) * q.limit,
  });
  return {
    data: await shareViews(rows),
    pagination: { page: q.page, limit: q.limit, total: count, totalPages: Math.ceil(count / q.limit) },
  };
}
/** `GET /share-certificates/:id` */
export async function shareDetail(ctx: Ctx, id: number): Promise<ShareCertificateDetail> {
  const c = await ShareCertificate.findOne({ where: { id, societyId: societyIdOf(ctx) } });
  if (!c) throw shareNotFound();
  return shareDetailOf(c);
}
/** BR-23-42 (module 09): the unit's ISSUED certificate or null (drafts and pending certificates give null). */
export async function currentForUnit(
  societyId: number,
  unitId: number,
): Promise<ShareCertificateBrief | null> {
  const c = await ShareCertificate.findOne({
    where: { societyId, unitId, status: 'ISSUED' },
    order: [['id', 'DESC']],
  });
  if (!c || !c.certificateNo) return null;
  return {
    id: Number(c.id),
    certificateNo: c.certificateNo,
    certificateType: c.certificateType,
    holderNames: c.holderNames,
    sharesCount: c.sharesCount,
    shareNoFrom: c.shareNoFrom,
    shareNoTo: c.shareNoTo,
    issueDate: ymdOf(c.issueDate)!,
  };
}

// ------------------------------------------------------------------ holders
/** Holders snapshot: the given register entries (ACTIVE ORDINARY / JOINT of the unit) or all of them; ORDINARY first; 1–6. */
async function holdersFor(
  societyId: number,
  unitId: number,
  ids: number[] | undefined,
  t: Transaction,
): Promise<ShareHolder[]> {
  const active = (await activeEntriesOf(societyId, unitId, t, false)).filter(
    e => e.memberClass !== 'NOMINAL',
  );
  let pick = active;
  if (ids) {
    const byId = new Map(active.map(e => [Number(e.id), e]));
    const missing = ids.filter(i => !byId.has(i));
    if (missing.length) throw bad('holders', 'Holders must be active ordinary or joint members of this flat');
    pick = ids.map(i => byId.get(i)!);
  }
  pick = [...pick].sort(holderOrder).slice(0, 6);
  if (!pick.length)
    throw unprocessable(ERR.memberEntryRequired, 'The flat has no active ordinary member', 'unitId');
  return pick.map(e => ({
    registerEntryId: Number(e.id),
    residentId: Number(e.residentId),
    name: e.memberName,
    memberClass: e.memberClass,
  }));
}
const holderFields = (h: ShareHolder[]) => ({
  holdersJson: h,
  holderNames: holderNamesOf(h.map(x => x.name)),
});

// ------------------------------------------------------------------ create and edit drafts (BR-23-37)
/** `POST /share-certificates` (Idem): a DRAFT with numbers allocated under the society lock. */
export async function createShare(ctx: Ctx, input: I<typeof s.shareCreate>): Promise<ShareCertificateDetail> {
  const societyId = societyIdOf(ctx);
  if (input.issueDate && input.issueDate > todayOf(ctx))
    throw bad('issueDate', 'The issue date cannot be in the future');
  const cfg = await documentsSettings(societyId);
  const c = await docTx(async t => {
    await units.lockActive(societyId, input.unitId, t);
    const active = await activeEntriesOf(societyId, input.unitId, t);
    if (!active.some(e => e.memberClass === 'ORDINARY'))
      throw unprocessable(ERR.memberEntryRequired, 'The flat has no active ordinary member', 'unitId');
    if (await liveCertificateOf(societyId, input.unitId, t))
      throw conflict(ERR.shareCertificateExists, 'This flat already has a share certificate');
    const holders = await holdersFor(societyId, input.unitId, input.holders, t);
    const sharesCount = input.sharesCount ?? cfg.sharesPerUnit;
    const faceValuePaise = input.faceValuePaise ?? cfg.shareFaceValuePaise;
    const total = sharesCount * faceValuePaise;
    const paidUp = input.paidUpPaise ?? total;
    if (paidUp > total) throw bad('paidUpPaise', 'Paid-up value cannot exceed the total value');
    await lockSociety(societyId, t);
    const from = await nextShareFrom(societyId, t);
    const row = await mapUnique(() =>
      ShareCertificate.create(
        {
          societyId,
          unitId: input.unitId,
          certificateType: 'ORIGINAL',
          status: 'DRAFT',
          ...holderFields(holders),
          sharesCount,
          shareNoFrom: from,
          shareNoTo: from + sharesCount - 1,
          faceValuePaise,
          totalValuePaise: total,
          paidUpPaise: paidUp,
          issueDate: input.issueDate ?? null,
          createdBy: userIdOf(ctx),
          updatedBy: userIdOf(ctx),
        } as never,
        { transaction: t },
      ),
    );
    await auditDoc(ctx, t, {
      action: AUDIT.shareCreated,
      entityType: ENTITY.shareCertificate,
      entityId: row.id,
      after: {
        unitId: input.unitId,
        certificateType: 'ORIGINAL',
        holders: holders.map(h => h.registerEntryId),
        sharesCount,
        shareNoFrom: from,
        shareNoTo: from + sharesCount - 1,
        faceValuePaise,
        paidUpPaise: paidUp,
      },
    });
    return row;
  });
  return shareDetailOf(c);
}

/** `PATCH /share-certificates/:id` (DRAFT only). A larger count on a range that is not the last one moves it to the end (no overlap). */
export async function patchShare(
  ctx: Ctx,
  id: number,
  input: I<typeof s.sharePatch>,
): Promise<ShareCertificateDetail> {
  const societyId = societyIdOf(ctx);
  if (input.issueDate && input.issueDate > todayOf(ctx))
    throw bad('issueDate', 'The issue date cannot be in the future');
  const c = await docTx(async t => {
    const head = await ShareCertificate.findOne({
      where: { id, societyId },
      attributes: ['unitId'],
      transaction: t,
    });
    if (!head) throw shareNotFound();
    await Unit.findOne({ where: { id: head.unitId, societyId }, transaction: t, lock: t.LOCK.UPDATE });
    const row = await lockRow(ShareCertificate, societyId, id, t, shareNotFound, { version: input.version });
    if (row.status !== 'DRAFT') throw invalidState('Only a draft can be edited');
    const before = snapshot(row);
    const next: Record<string, unknown> = {};
    if (input.holders)
      Object.assign(next, holderFields(await holdersFor(societyId, row.unitId, input.holders, t)));
    let count = row.sharesCount;
    if (input.sharesCount !== undefined && input.sharesCount !== row.sharesCount) {
      if (row.certificateType !== 'ORIGINAL')
        throw invalidState(
          'A duplicate or transfer certificate keeps the shares of the certificate it replaces',
        );
      count = input.sharesCount;
      await lockSociety(societyId, t);
      const max = Number(
        (await ShareCertificate.max('shareNoTo', { where: { societyId }, transaction: t })) ?? 0,
      );
      const from = count > row.sharesCount && row.shareNoTo !== max ? max + 1 : row.shareNoFrom;
      Object.assign(next, {
        sharesCount: count,
        shareNoFrom: from,
        shareNoTo: from + count - 1,
        totalValuePaise: count * Number(row.faceValuePaise),
      });
    }
    const total = count * Number(row.faceValuePaise);
    const paidWasFull = Number(row.paidUpPaise) === Number(row.totalValuePaise);
    const paidUp = input.paidUpPaise ?? (paidWasFull ? total : Number(row.paidUpPaise));
    if (paidUp > total) throw bad('paidUpPaise', 'Paid-up value cannot exceed the total value');
    next.paidUpPaise = paidUp;
    if (input.issueDate !== undefined) next.issueDate = input.issueDate;
    await row.update({ ...next, ...bump(row, ctx) } as never, { transaction: t });
    const d = diff(before, snapshot(row));
    if ('holdersJson' in d.after) {
      d.before.holdersJson = ((d.before.holdersJson as ShareHolder[]) ?? []).map(h => h.registerEntryId);
      d.after.holdersJson = ((d.after.holdersJson as ShareHolder[]) ?? []).map(h => h.registerEntryId);
    }
    await auditDoc(ctx, t, {
      action: AUDIT.shareUpdated,
      entityType: ENTITY.shareCertificate,
      entityId: row.id,
      before: d.before,
      after: d.after,
    });
    return row;
  });
  return shareDetailOf(c);
}

// ------------------------------------------------------------------ module 14 actions (BR-23-38..40)
/**
 * Raises the SHARE_CERTIFICATE_ACTION request. An open request answers `409 APPROVAL_ALREADY_PENDING`, unless it waits for changes (it is
 * then cancelled and replaced). A rule that auto-approves runs the decision seam inside this call; `approvalRequestId` is kept only while
 * the request is open.
 */
async function raiseApproval(
  ctx: Ctx,
  c: ShareCertificate,
  action: ShareAction,
  extra: Record<string, unknown>,
  t: Transaction,
): Promise<void> {
  const societyId = Number(c.societyId);
  const open = await lockOpenForEntity(societyId, APPROVAL_TYPE.shareAction, Number(c.id), t);
  if (open) {
    if (open.status !== 'CHANGES_REQUESTED')
      throw new ConflictError(
        ERR.approvalAlreadyPending,
        'This certificate already has an open approval request',
      );
    await cancelApproval(ctx, Number(open.id), 'Replaced by a new request', t);
  }
  const unitLabel = await unitLabelOf(Number(c.unitId));
  const req = await requestApproval(
    ctx,
    {
      type: APPROVAL_TYPE.shareAction,
      entityType: ENTITY.shareCertificate,
      entityId: Number(c.id),
      title: `${action === 'ISSUE' ? 'Issue' : action === 'DUPLICATE' ? 'Duplicate' : 'Cancel'} share certificate · ${unitLabel}`,
      payload: { action, ...extra },
      unitId: Number(c.unitId),
    },
    t,
  );
  await c.reload({ transaction: t });
  if (req.status === 'PENDING' || req.status === 'CHANGES_REQUESTED')
    await c.update({ approvalRequestId: Number(req.id) } as never, { transaction: t });
  emitAfterCommit(t, ROOM.societyAdmin(societyId), RT.approvalsChanged, { type: APPROVAL_TYPE.shareAction });
}

/** DRAFT → PENDING_APPROVAL and the request (holders must still be active members). */
async function submitRow(ctx: Ctx, c: ShareCertificate, action: 'ISSUE' | 'DUPLICATE', t: Transaction) {
  const ids = (c.holdersJson ?? []).map(h => Number(h.registerEntryId));
  const live = await MemberRegisterEntry.count({
    where: { id: ids, societyId: c.societyId, unitId: c.unitId, status: 'ACTIVE' },
    transaction: t,
  });
  if (live !== ids.length)
    throw unprocessable(
      ERR.memberEntryRequired,
      'A holder is no longer an active member; update the holders first',
      'holders',
    );
  await c.update({ status: 'PENDING_APPROVAL', decisionNote: null, ...bump(c, ctx) } as never, {
    transaction: t,
  });
  await auditDoc(ctx, t, {
    action: AUDIT.shareSubmitted,
    entityType: ENTITY.shareCertificate,
    entityId: c.id,
    after: { status: 'PENDING_APPROVAL', action },
  });
  await raiseApproval(ctx, c, action, {}, t);
}

/** `POST /share-certificates/:id/submit` */
export async function submitShare(ctx: Ctx, id: number, version: number): Promise<ShareCertificateDetail> {
  const societyId = societyIdOf(ctx);
  const c = await docTx(async t => {
    const row = await lockRow(ShareCertificate, societyId, id, t, shareNotFound, { version });
    if (row.status !== 'DRAFT') throw invalidState('Only a draft can be submitted');
    await submitRow(ctx, row, row.certificateType === 'DUPLICATE' ? 'DUPLICATE' : 'ISSUE', t);
    return row;
  });
  return shareDetailOf(c);
}

/** `POST /share-certificates/:id/discard` (DRAFT → CANCELLED, no approval). */
export async function discardShare(ctx: Ctx, id: number, version: number): Promise<ShareCertificateDetail> {
  const societyId = societyIdOf(ctx);
  const c = await docTx(async t => {
    const row = await lockRow(ShareCertificate, societyId, id, t, shareNotFound, { version });
    if (row.status !== 'DRAFT') throw invalidState('Only a draft can be discarded');
    const open = await lockOpenForEntity(societyId, APPROVAL_TYPE.shareAction, id, t);
    if (open) await cancelApproval(ctx, Number(open.id), 'Draft discarded', t);
    await row.update(
      {
        status: 'CANCELLED',
        cancelledOn: todayOf(ctx),
        cancelReason: 'Draft discarded',
        approvalRequestId: null,
        ...bump(row, ctx),
      } as never,
      { transaction: t },
    );
    await auditDoc(ctx, t, {
      action: AUDIT.shareDiscarded,
      entityType: ENTITY.shareCertificate,
      entityId: row.id,
      after: { status: 'CANCELLED' },
    });
    return row;
  });
  return shareDetailOf(c);
}

/** A DUPLICATE draft of an ISSUED certificate (same holders, shares and numbers). */
async function createDuplicateRow(
  ctx: Ctx,
  original: ShareCertificate,
  reason: string,
  indemnityFileId: number | null,
  t: Transaction,
): Promise<ShareCertificate> {
  const pending = await ShareCertificate.count({
    where: {
      societyId: original.societyId,
      duplicateOfId: original.id,
      certificateType: 'DUPLICATE',
      status: ['DRAFT', 'PENDING_APPROVAL'],
    },
    transaction: t,
  });
  if (pending)
    throw conflict(ERR.duplicateAlreadyPending, 'A duplicate of this certificate is already pending');
  const dup = await mapUnique(() =>
    ShareCertificate.create(
      {
        societyId: original.societyId,
        unitId: original.unitId,
        certificateType: 'DUPLICATE',
        status: 'DRAFT',
        holdersJson: original.holdersJson,
        holderNames: original.holderNames,
        sharesCount: original.sharesCount,
        shareNoFrom: original.shareNoFrom,
        shareNoTo: original.shareNoTo,
        faceValuePaise: original.faceValuePaise,
        totalValuePaise: original.totalValuePaise,
        paidUpPaise: original.paidUpPaise,
        duplicateOfId: original.id,
        duplicateReason: reason,
        indemnityFileId,
        createdBy: userIdOf(ctx),
        updatedBy: userIdOf(ctx),
      } as never,
      { transaction: t },
    ),
  );
  await auditDoc(ctx, t, {
    action: AUDIT.shareCreated,
    entityType: ENTITY.shareCertificate,
    entityId: dup.id,
    after: {
      certificateType: 'DUPLICATE',
      duplicateOfId: Number(original.id),
      duplicateReason: reason,
      indemnityFileId,
    },
  });
  return dup;
}

/** `POST /share-certificates/:id/duplicate` (Idem): a DUPLICATE draft submitted at once (action DUPLICATE). Returns the duplicate. */
export async function duplicateShare(
  ctx: Ctx,
  id: number,
  input: I<typeof s.shareDuplicate>,
): Promise<ShareCertificateDetail> {
  const societyId = societyIdOf(ctx);
  if (input.reason === 'LOST' && !input.indemnityFileId)
    throw unprocessable(
      ERR.indemnityRequired,
      'An indemnity bond is needed to replace a lost certificate',
      'indemnityFileId',
    );
  const dup = await docTx(async t => {
    const original = await lockRow(ShareCertificate, societyId, id, t, shareNotFound);
    if (original.status !== 'ISSUED') throw invalidState('Only an issued certificate can be duplicated');
    if (original.approvalRequestId)
      throw new ConflictError(
        ERR.approvalAlreadyPending,
        'This certificate already has an open approval request',
      );
    const row = await createDuplicateRow(ctx, original, input.reason, input.indemnityFileId ?? null, t);
    if (input.indemnityFileId)
      await documentsPorts().files.link(
        ctx,
        [input.indemnityFileId],
        FILE_PURPOSE.document,
        'share_certificate',
        Number(row.id),
        t,
        { field: 'indemnityFileId' },
      );
    await submitRow(ctx, row, 'DUPLICATE', t);
    return row;
  });
  return shareDetailOf(dup);
}

/** `POST /share-certificates/:id/cancel`: ISSUED only, through module 14 (action CANCEL). */
export async function cancelShare(
  ctx: Ctx,
  id: number,
  input: I<typeof s.shareCancel>,
): Promise<ShareCertificateDetail> {
  const societyId = societyIdOf(ctx);
  const c = await docTx(async t => {
    const row = await lockRow(ShareCertificate, societyId, id, t, shareNotFound, { version: input.version });
    if (row.status !== 'ISSUED')
      throw invalidState('Only an issued certificate can be cancelled; discard a draft');
    await row.update({ ...bump(row, ctx) } as never, { transaction: t });
    await auditDoc(ctx, t, {
      action: AUDIT.shareSubmitted,
      entityType: ENTITY.shareCertificate,
      entityId: row.id,
      after: { action: 'CANCEL' },
      reason: input.reason,
    });
    await raiseApproval(ctx, row, 'CANCEL', { reason: input.reason }, t);
    return row;
  });
  return shareDetailOf(c);
}

// ------------------------------------------------------------------ issue (approval transaction)
/** BR-23-38: number, issue date, verify code, register entries, PDF (Premium). The row is locked by the caller. */
async function issueRow(ctx: Ctx, c: ShareCertificate, t: Transaction, extra: Record<string, unknown> = {}) {
  const societyId = Number(c.societyId);
  const today = todayOf(ctx);
  const set = ymdOf(c.issueDate);
  const issueDate = set && set <= today && financialYearOf(set) === financialYearOf(today) ? set : today;
  const certificateNo = await nextNumber(societyId, SERIES.shareCertificate as never, { transaction: t });
  const verifyCode = await uniqueShareVerifyCode(t);
  const pdf = await digitalShares(societyId);
  await mapUnique(() =>
    c.update(
      {
        status: 'ISSUED',
        certificateNo,
        issueDate,
        verifyCode,
        approvalRequestId: null,
        pdfStatus: pdf ? 'PENDING' : 'NOT_APPLICABLE',
        ...extra,
        ...bump(c, ctx),
      } as never,
      { transaction: t },
    ),
  );
  const holderIds = (c.holdersJson ?? []).map(h => Number(h.registerEntryId));
  const entries = await MemberRegisterEntry.findAll({
    where: {
      societyId,
      unitId: c.unitId,
      status: 'ACTIVE',
      [Op.or]: [
        { id: holderIds },
        ...(c.duplicateOfId ? [{ shareCertificateId: c.duplicateOfId }] : []),
        ...(c.previousCertificateId ? [{ shareCertificateId: c.previousCertificateId }] : []),
      ],
    } as never,
    order: [['id', 'ASC']],
    transaction: t,
    lock: t.LOCK.UPDATE,
  });
  for (const e of entries)
    await e.update(
      {
        shareCertificateId: c.id,
        ...(e.memberClass === 'ORDINARY'
          ? {
              sharesHeld: c.sharesCount,
              shareNoFrom: c.shareNoFrom,
              shareNoTo: c.shareNoTo,
              amountPaidPaise: c.paidUpPaise,
            }
          : {}),
        ...bump(e, ctx),
      } as never,
      { transaction: t },
    );
  await auditDoc(ctx, t, {
    action: AUDIT.shareIssued,
    entityType: ENTITY.shareCertificate,
    entityId: c.id,
    entityLabel: certificateNo,
    after: {
      certificateNo,
      issueDate,
      status: 'ISSUED',
      registerEntryIds: entries.map(e => Number(e.id)),
      pdfStatus: pdf ? 'PENDING' : 'NOT_APPLICABLE',
      ...extra,
    },
  });
  if (pdf) enqueueSharePdf(t, c);
}
/** BR-23-39: the original becomes SUPERSEDED first, then the duplicate is issued (with "DUPLICATE" endorsement). */
async function issueDuplicate(ctx: Ctx, dup: ShareCertificate, t: Transaction): Promise<void> {
  const original = await lockRow(
    ShareCertificate,
    Number(dup.societyId),
    Number(dup.duplicateOfId),
    t,
    shareNotFound,
  );
  if (original.status !== 'ISSUED') throw invalidState('The original certificate is no longer issued');
  const today = todayOf(ctx);
  await original.update(
    { status: 'SUPERSEDED', supersededById: dup.id, supersededOn: today, ...bump(original, ctx) } as never,
    { transaction: t },
  );
  await auditDoc(ctx, t, {
    action: AUDIT.shareDuplicated,
    entityType: ENTITY.shareCertificate,
    entityId: original.id,
    entityLabel: original.certificateNo,
    after: { status: 'SUPERSEDED', supersededById: Number(dup.id), supersededOn: today },
  });
  await issueRow(ctx, dup, t, {
    endorsementText:
      `Duplicate of certificate ${original.certificateNo} (${(dup.duplicateReason ?? 'replacement').toLowerCase()})`.slice(
        0,
        500,
      ),
  });
}

/** Module 14 decision seam of SHARE_CERTIFICATE_ACTION (BR-23-38..40); runs in the approval transaction. */
export async function onShareDecision(
  ctx: ApprovalCtx,
  req: ApprovalRequestView,
  t: Transaction,
  how: 'APPROVED' | 'REJECTED' | 'CHANGES_REQUESTED' | 'CANCELLED' | 'EXPIRED',
): Promise<void> {
  const c = await ShareCertificate.findOne({
    where: { id: req.entityId, societyId: req.societyId },
    transaction: t,
    lock: t.LOCK.UPDATE,
  });
  if (!c) return;
  if (c.approvalRequestId && Number(c.approvalRequestId) !== Number(req.id)) return; // an older request
  const payload = (req.payload ?? ctx.approval?.payload ?? {}) as { action?: ShareAction; reason?: string };
  const action: ShareAction = payload.action ?? 'ISSUE';
  if (how === 'APPROVED') {
    if (action === 'CANCEL') {
      if (c.status !== 'ISSUED') return;
      const reason = String(payload.reason ?? 'Cancelled').slice(0, 300);
      await c.update(
        {
          status: 'CANCELLED',
          cancelledOn: todayOf(ctx),
          cancelReason: reason,
          approvalRequestId: null,
          ...bump(c, ctx),
        } as never,
        { transaction: t },
      );
      await auditDoc(ctx, t, {
        action: AUDIT.shareCancelled,
        entityType: ENTITY.shareCertificate,
        entityId: c.id,
        entityLabel: c.certificateNo,
        after: { status: 'CANCELLED', approvalRequestId: Number(req.id) },
        reason,
      });
      return;
    }
    if (c.status !== 'PENDING_APPROVAL') return;
    if (c.certificateType === 'DUPLICATE') return issueDuplicate(ctx, c, t);
    return issueRow(ctx, c, t);
  }
  const note =
    (
      ctx.approval?.reason ??
      req.decisionReason ??
      (how === 'EXPIRED' ? 'The approval expired' : null)
    )?.slice(0, 500) ?? null;
  if (action === 'CANCEL') {
    if (c.status !== 'ISSUED') return;
    await c.update({ approvalRequestId: null, decisionNote: note, ...bump(c, ctx) } as never, {
      transaction: t,
    });
  } else {
    if (c.status !== 'PENDING_APPROVAL') return;
    await c.update(
      { status: 'DRAFT', approvalRequestId: null, decisionNote: note, ...bump(c, ctx) } as never,
      { transaction: t },
    );
  }
  await auditDoc(ctx, t, {
    action: AUDIT.shareUpdated,
    entityType: ENTITY.shareCertificate,
    entityId: c.id,
    after: { status: c.status, decision: how, action, approvalRequestId: Number(req.id) },
    reason: note,
  });
}

// ------------------------------------------------------------------ seams for 23.2 (README section 6)
/** 23.2 SHARE_DUPLICATE request approved (BR-23-29, BR-23-39): a duplicate created and issued at once in `t` (the request was the approval). */
export async function duplicateFromRequest(
  ctx: Ctx,
  input: {
    requestId: number;
    unitId: number;
    shareCertificateId: number | null;
    reason: string;
    indemnityFileId: number | null;
  },
  t: Transaction,
): Promise<{ shareCertificateId: number }> {
  const societyId = societyIdOf(ctx);
  if (input.reason === 'LOST' && !input.indemnityFileId)
    throw unprocessable(
      ERR.indemnityRequired,
      'An indemnity bond is needed to replace a lost certificate',
      'indemnityFileId',
    );
  const target =
    input.shareCertificateId ??
    (
      await ShareCertificate.findOne({
        where: { societyId, unitId: input.unitId, status: 'ISSUED' },
        attributes: ['id'],
        transaction: t,
      })
    )?.id;
  if (!target)
    throw unprocessable(
      ERR.memberEntryRequired,
      'The flat has no issued share certificate',
      'shareCertificateId',
    );
  const original = await lockRow(ShareCertificate, societyId, Number(target), t, shareNotFound);
  if (Number(original.unitId) !== input.unitId || original.status !== 'ISSUED')
    throw invalidState('The share certificate of this flat is not issued');
  if (original.approvalRequestId)
    throw new ConflictError(
      ERR.approvalAlreadyPending,
      'This certificate already has an open approval request',
    );
  const dup = await createDuplicateRow(ctx, original, input.reason, input.indemnityFileId, t);
  // the file stays linked to the certificate request (23.2); the duplicate only names it
  await dup.update({ status: 'PENDING_APPROVAL' } as never, { transaction: t });
  await issueDuplicate(ctx, dup, t);
  return { shareCertificateId: Number(dup.id) };
}

/** BR-23-25 SHARE codes: null when unknown, never issued, or the society's plan lacks QR verification / digital certificates. */
export async function verifyShare(code: string): Promise<VerifyResult | null> {
  if (!isVerifyCode(code)) return null;
  const c = await ShareCertificate.findOne({
    where: { verifyCode: code, status: ['ISSUED', 'CANCELLED', 'SUPERSEDED', 'TRANSFERRED'] },
  });
  if (!c || !c.certificateNo) return null;
  const society = await Society.findByPk(c.societyId);
  if (!society || society.purgedAt) return null;
  const on = async (key: string) => entitlements.isFeatureOn(Number(c.societyId), key as never);
  if (!(await on(ENT.qrVerification)) || !(await on(ENT.digitalShareCertificates))) return null;
  return {
    kind: 'SHARE',
    societyName: society.name,
    certificateNo: c.certificateNo,
    shareCount: c.sharesCount,
    unitLabel: await unitLabelOf(Number(c.unitId)),
    holderNameMasked: (c.holdersJson ?? []).map(h => maskHolderName(h.name)).join(' and '),
    issuedOn: ymdOf(c.issueDate)!,
    status: c.status === 'ISSUED' ? 'VALID' : (c.status as 'CANCELLED' | 'SUPERSEDED' | 'TRANSFERRED'),
    pdfSha256: c.pdfSha256 ?? null,
  };
}

/** The PDF model (no addresses, no nominee data). */
async function pdfModel(c: ShareCertificate): Promise<Record<string, unknown>> {
  const society = await Society.findByPk(c.societyId);
  const cfg = await documentsSettings(Number(c.societyId));
  const original = c.duplicateOfId
    ? await ShareCertificate.findByPk(c.duplicateOfId, { attributes: ['certificateNo'] })
    : null;
  return {
    societyName: society?.name ?? '',
    registrationNo: (society as unknown as { registrationNo?: string })?.registrationNo ?? null,
    formLabel: cfg.formLabelShares,
    certificateNo: c.certificateNo,
    certificateType: c.certificateType,
    duplicate: c.certificateType === 'DUPLICATE',
    originalCertificateNo: original?.certificateNo ?? null,
    unitLabel: await unitLabelOf(Number(c.unitId)),
    holders: (c.holdersJson ?? []).map(h => ({ name: h.name, memberClass: h.memberClass })),
    holderNames: c.holderNames,
    sharesCount: c.sharesCount,
    shareNoFrom: c.shareNoFrom,
    shareNoTo: c.shareNoTo,
    faceValuePaise: Number(c.faceValuePaise),
    totalValuePaise: Number(c.totalValuePaise),
    paidUpPaise: Number(c.paidUpPaise),
    issueDate: ymdOf(c.issueDate),
    endorsementText: c.endorsementText ?? null,
    verifyUrl: c.verifyCode ? verifyUrl(c.verifyCode) : null,
  };
}
/** BR-23-38 PDF builder (23.2's `certificates:render-pdf` job, data `shareCertificateId`): exits unless ISSUED with `pdfStatus = PENDING`. */
export async function renderSharePdf(societyId: number, shareCertificateId: number): Promise<void> {
  const row = await ShareCertificate.findOne({ where: { id: shareCertificateId, societyId } });
  if (!row || row.status !== 'ISSUED' || row.pdfStatus !== 'PENDING') return;
  const ctx = await societyCtx(societyId, 'share-certificate-pdf');
  let pdf: Buffer | null = null;
  for (let attempt = 1; attempt <= PDF_ATTEMPTS && !pdf; attempt++)
    try {
      pdf = await documentsPorts().renderer.shareCertificatePdf({
        societyId,
        shareCertificateId,
        model: await pdfModel(row),
      });
    } catch (err) {
      logger.warn({ err, shareCertificateId, attempt }, 'share certificate PDF attempt failed');
    }
  const stored = pdf
    ? await documentsPorts().files.storeSystemFile({
        societyId,
        purpose: FILE_PURPOSE.certificatePdf,
        name: `${(row.certificateNo ?? `share-${row.id}`).replace(/[^A-Za-z0-9-]+/g, '-')}.pdf`,
        content: pdf,
        contentType: 'application/pdf',
        ownerUserId: null,
      })
    : null;
  await docTx(async t => {
    const c = await ShareCertificate.findOne({
      where: { id: shareCertificateId, societyId },
      transaction: t,
      lock: t.LOCK.UPDATE,
    });
    if (!c || c.status !== 'ISSUED' || c.pdfStatus !== 'PENDING') return;
    if (!pdf || !stored) {
      await c.update({ pdfStatus: 'FAILED', version: c.version + 1 } as never, { transaction: t });
      await auditDoc(ctx, t, {
        action: AUDIT.shareUpdated,
        entityType: ENTITY.shareCertificate,
        entityId: c.id,
        after: { pdfStatus: 'FAILED' },
        reason: 'The PDF could not be generated',
      });
      return;
    }
    const sha = sha256(pdf);
    await c.update(
      { pdfStatus: 'READY', pdfFileId: stored.fileId, pdfSha256: sha, version: c.version + 1 } as never,
      { transaction: t },
    );
    await auditDoc(ctx, t, {
      action: AUDIT.shareUpdated,
      entityType: ENTITY.shareCertificate,
      entityId: c.id,
      entityLabel: c.certificateNo,
      after: { pdfStatus: 'READY', pdfFileId: stored.fileId, pdfSha256: sha },
    });
  });
}

// ------------------------------------------------------------------ downloads (BR-23-38)
async function downloadOf(c: ShareCertificate): Promise<DownloadUrl> {
  if (c.pdfStatus === 'PENDING')
    throw new ConflictError(ERR.fileNotReady, 'The certificate PDF is being prepared. Try again shortly.');
  if (c.pdfStatus !== 'READY' || !c.pdfFileId) throw invalidState('This certificate has no PDF');
  const link = await documentsPorts().files.downloadUrl(Number(c.pdfFileId), {
    ttlMinutes: 5,
    disposition: 'attachment',
  });
  if (!link) throw fileGone();
  return {
    url: link.url,
    expiresAt: link.expiresAt.toISOString(),
    fileName: `${(c.certificateNo ?? `share-${c.id}`).replace(/[^A-Za-z0-9-]+/g, '-')}.pdf`,
  };
}
/** `GET /share-certificates/:id/download-url` */
export async function shareDownloadUrl(ctx: Ctx, id: number): Promise<DownloadUrl> {
  const c = await ShareCertificate.findOne({ where: { id, societyId: societyIdOf(ctx) } });
  if (!c) throw shareNotFound();
  return downloadOf(c);
}
/** `GET /me/membership/share-certificates/:id/download-url`: holders through an active OWNER / CO_OWNER link to the flat. */
export async function myShareDownloadUrl(ctx: Ctx, id: number): Promise<DownloadUrl> {
  const owned = (ctx.unitLinks ?? []).filter(l => l.relation === 'OWNER').map(l => l.unitId);
  const c = await ShareCertificate.findOne({ where: { id, societyId: societyIdOf(ctx) } });
  if (!c || !owned.includes(Number(c.unitId)) || c.status !== 'ISSUED') throw shareNotFound();
  return downloadOf(c);
}
