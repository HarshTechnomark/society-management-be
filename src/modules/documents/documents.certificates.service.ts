import { Op, UniqueConstraintError, type Transaction, type WhereOptions } from 'sequelize';
import type { z } from 'zod';
import { now } from '../../lib/clock';
import { logger } from '../../lib/logger';
import { CertificateRequest, Resident, ShareCertificate, Society, Unit } from '../../models';
import type { Ctx } from '../../types/context';
import { AppError } from '../../utils/errors';
import { lockOpenForEntity, cancel as approvalCancel } from '../approvals/approvals.public';
import { invoices } from '../billing/billing.public';
import { units } from '../society-setup/society-setup.public';
import { entitlements } from '../subscriptions/subscriptions.public';
import { todayIn } from '../vendors/vendors.time';
import { addDays, dayLabel, isVerifyCode, maskHolderName } from './documents.calc';
import {
  APPROVAL_TYPE,
  AUDIT,
  CERTIFICATE_TEMPLATE_VERSION,
  CERTIFICATE_TYPES,
  CHARGE_HEAD,
  ENT,
  ENTITY,
  ERR,
  FILE_PURPOSE,
  LIMITS,
  NOTIFY,
  PERM,
  type CertificateType,
  type RaisedBy,
} from './documents.constants';
import {
  activeLinks,
  assertClear,
  auditAfter,
  balanceOf,
  bump,
  checkDetailsDates,
  createdRange,
  detailOf,
  eligibility,
  enqueuePdf,
  enterApproval,
  isOpen,
  itemOf,
  myResident,
  ownedUnitIds,
  ownersOf,
  pageOf,
  policyOf,
  refundFee,
  requestNotFound,
  residentDetailOf,
  residentItemOf,
  rupees,
  toRequester,
  typeLabel,
  unitLabelOf,
  unitLabels,
  viewCtx,
} from './documents.certificates.core';
import { documentsPorts } from './documents.ports';
import {
  auditDoc,
  certificateNotFound,
  conflict,
  docTx,
  documentsSettings,
  fileGone,
  invalidState,
  lengthOf,
  societyIdOf,
  stale,
  todayOf,
  unprocessable,
  userIdOf,
} from './documents.shared';
import type * as s from './documents.certificates.validation';
import type {
  BulkCertificateResult,
  CertificateRequestDetail,
  CertificateRequestItem,
  CertificateTypeView,
  DownloadUrl,
  Page,
  ResidentCertificateRequestDetail,
  ResidentCertificateRequestItem,
  ResidentCertificateType,
  VerifyResult,
} from './documents.types';

/**
 * Part 23.2 certificate desk service (BR-23-17..31). Response shapes: README 3.2. `verifyCertificate` is public (no ctx): CERTIFICATE codes
 * here, SHARE codes through `documentsPorts().registers.verifyShare`. The module 14 decisions live in `documents.certificates.lifecycle.ts`,
 * the fee sync and PDF jobs in `documents.certificates.jobs.ts`.
 */
type I<T extends z.ZodTypeAny> = z.infer<T>;

// ------------------------------------------------------------------ types
/** `GET /certificate-types` */
export async function certificateTypes(ctx: Ctx): Promise<CertificateTypeView[]> {
  const cfg = (await documentsSettings(societyIdOf(ctx))).certificatesConfig;
  return CERTIFICATE_TYPES.map(type => ({
    certificateType: type,
    label: typeLabel(type),
    enabled: !!cfg[type].enabled,
    feePaise: Number(cfg[type].feePaise),
    duesPolicy: policyOf(type, cfg[type]),
    requesters: cfg[type].requesters,
    validityDays: cfg[type].validityDays ?? null,
    templateVersion: CERTIFICATE_TEMPLATE_VERSION,
    needsRegisters: type === 'MEMBERSHIP' || type === 'SHARE_DUPLICATE',
  }));
}

/** `GET /me/certificate-types`: enabled types the caller may request on at least one unit (D15 `blocksOnDues`). */
export async function myCertificateTypes(ctx: Ctx): Promise<ResidentCertificateType[]> {
  const societyId = societyIdOf(ctx);
  const me = await myResident(ctx);
  const unitIds = [...new Set(ctx.unitIds ?? [])];
  if (!me || !unitIds.length) return [];
  const cfg = (await documentsSettings(societyId)).certificatesConfig;
  const labels = await unitLabels(unitIds);
  const today = todayOf(ctx);
  const registersOn = await entitlements.isFeatureOn(societyId, ENT.statutoryRegisters as never, 'read');
  const out: ResidentCertificateType[] = [];
  for (const type of CERTIFICATE_TYPES) {
    const c = cfg[type];
    if (!c.enabled) continue;
    if (type === 'SHARE_DUPLICATE' && !registersOn) continue;
    const perUnit = [];
    for (const unitId of unitIds) {
      const e = await eligibility(societyId, unitId, me.id!, type, c, today);
      // the same checks as `createCore` after eligibility: one open request per flat and type (BR-23-28), dues (BR-23-19)
      let reasonCode: string | null = e.ok ? null : e.code;
      if (!reasonCode && (await openCount(societyId, unitId, type))) reasonCode = ERR.certificateRequestOpen;
      if (!reasonCode && policyOf(type, c) === 'REQUIRE_CLEAR' && (await balanceOf(societyId, unitId)) > 0)
        reasonCode = ERR.certificateBlockedDues;
      perUnit.push({ unitId, unitLabel: labels.get(unitId) ?? '', allowed: !reasonCode, reasonCode });
    }
    // a type the caller could ask for once an open request closes or the dues are paid stays listed (with the reason)
    if (!perUnit.some(u => u.allowed || TEMPORARY_REASONS.includes(u.reasonCode ?? ''))) continue;
    out.push({
      certificateType: type,
      label: typeLabel(type),
      feePaise: Number(c.feePaise),
      validityDays: c.validityDays ?? null,
      blocksOnDues: policyOf(type, c) === 'REQUIRE_CLEAR',
      units: perUnit,
    });
  }
  return out;
}

const TEMPORARY_REASONS: readonly string[] = [ERR.certificateRequestOpen, ERR.certificateBlockedDues];

// ------------------------------------------------------------------ create (BR-23-17..22, 28, 29, 31)
interface CreateInput {
  unitId: number;
  certificateType: CertificateType;
  details: Record<string, unknown>;
  purposeText?: string | null;
  requesterResidentId: number;
  raisedBy: RaisedBy;
}
/** Open requests (`AWAITING_FEE`, `PENDING_APPROVAL`) of one flat and type (BR-23-28). */
const openCount = (societyId: number, unitId: number, certificateType: CertificateType, t?: Transaction) =>
  CertificateRequest.count({
    where: { societyId, unitId, certificateType, status: ['AWAITING_FEE', 'PENDING_APPROVAL'] },
    transaction: t,
  });
const openConflict = () =>
  conflict(ERR.certificateRequestOpen, 'A request for this certificate is already open for this flat');

/** One request in `t` (the unit row is locked first, BR-23-75). Returns the saved row. */
export async function createCore(ctx: Ctx, input: CreateInput, t: Transaction): Promise<CertificateRequest> {
  const societyId = societyIdOf(ctx);
  const st = await documentsSettings(societyId);
  const cfg = st.certificatesConfig[input.certificateType];
  if (!cfg?.enabled)
    throw unprocessable(
      ERR.certificateTypeDisabled,
      'This certificate is not offered by the society',
      'certificateType',
    );
  const unit = await units.lockActive(societyId, input.unitId, t);
  const today = todayOf(ctx);
  const resident = await Resident.findOne({
    where: { id: input.requesterResidentId, societyId, status: 'ACTIVE' },
    transaction: t,
  });
  const notAllowed = (msg: string) =>
    unprocessable(
      ERR.certificateNotAllowed,
      msg,
      input.raisedBy === 'ADMIN' ? 'requesterResidentId' : 'unitId',
    );
  if (!resident) throw notAllowed('The requester is not an active resident of this flat');
  if (!(await activeLinks(societyId, unit.id, resident.id!, today, t)).length)
    throw notAllowed('The requester is not an active resident of this flat');
  const el = await eligibility(societyId, unit.id, resident.id!, input.certificateType, cfg, today, t);
  if (!el.ok) throw unprocessable(el.code, el.message, 'certificateType');
  let details = checkDetailsDates(input.certificateType, { ...input.details }, today);

  // SHARE_DUPLICATE (BR-23-29): statutory registers in the plan, the unit's ISSUED certificate, an indemnity for LOST
  if (input.certificateType === 'SHARE_DUPLICATE') {
    if (!(await entitlements.isFeatureOn(societyId, ENT.statutoryRegisters as never)))
      throw new AppError(
        402,
        ERR.featureNotInPlan,
        'Statutory registers are not in the plan of this society',
      );
    const certId = details.shareCertificateId as number | undefined;
    const cert = await ShareCertificate.findOne({
      where: { societyId, unitId: unit.id, status: 'ISSUED', ...(certId ? { id: certId } : {}) },
      order: [['id', 'DESC']],
      transaction: t,
    });
    if (!cert)
      throw unprocessable(
        ERR.certificateNotAllowed,
        'This flat has no issued share certificate to duplicate',
        'details.shareCertificateId',
      );
    if (details.reason === 'LOST' && !details.indemnityFileId)
      throw unprocessable(
        ERR.indemnityRequired,
        'An indemnity bond is needed to replace a lost certificate',
        'details.indemnityFileId',
      );
    details = { ...details, shareCertificateId: Number(cert.id) };
  }

  // one open request per unit and type (BR-23-28; `uq_cr_open` backs it)
  if (await openCount(societyId, unit.id, input.certificateType, t)) throw openConflict();

  // dues (BR-23-19)
  const policy = policyOf(input.certificateType, cfg);
  let balance: number | null = null;
  if (policy !== 'IGNORE') {
    balance = await balanceOf(societyId, unit.id, t);
    if (policy === 'REQUIRE_CLEAR') assertClear(balance);
  }

  const fee = Number(cfg.feePaise) || 0;
  let row: CertificateRequest;
  try {
    row = await CertificateRequest.create(
      {
        societyId,
        unitId: unit.id,
        certificateType: input.certificateType,
        requesterResidentId: resident.id!,
        requesterUserId: resident.userId ?? null,
        requesterRole: el.role,
        raisedBy: input.raisedBy,
        purposeText: input.purposeText ?? null,
        details,
        status: fee > 0 ? 'AWAITING_FEE' : 'PENDING_APPROVAL',
        duesPolicy: policy,
        duesBalancePaise: balance,
        feePaise: fee,
        createdBy: userIdOf(ctx),
        updatedBy: userIdOf(ctx),
      },
      { transaction: t },
    );
  } catch (err) {
    if (err instanceof UniqueConstraintError) throw openConflict();
    throw err;
  }
  if (details.indemnityFileId)
    await documentsPorts().files.link(
      ctx,
      [Number(details.indemnityFileId)],
      FILE_PURPOSE.document,
      'certificate_request',
      row.id,
      t,
      {
        field: 'details.indemnityFileId',
        ...(input.raisedBy === 'RESIDENT' ? { uploadedBy: userIdOf(ctx) } : {}),
      },
    );
  let dueDate: string | null = null;
  if (fee > 0) {
    dueDate = addDays(today, st.feePayWithinDays);
    const inv = await invoices.createAdHoc(
      ctx,
      {
        unitId: unit.id,
        chargeHeadKey: CHARGE_HEAD.certificateFee,
        amountPaise: fee,
        refType: ENTITY.certificateRequest,
        refId: row.id,
        dueDate,
      },
      t,
    );
    await row.update({ feeInvoiceId: inv.invoiceId, feeInvoiceNo: inv.invoiceNo }, { transaction: t });
  }
  await auditDoc(ctx, t, {
    action: AUDIT.certificateCreated,
    entityType: ENTITY.certificateRequest,
    entityId: row.id,
    entityLabel: `${typeLabel(row.certificateType)} · ${unit.label}`,
    after: auditAfter(row, {
      certificateType: row.certificateType,
      unitId: row.unitId,
      raisedBy: row.raisedBy,
      requesterRole: row.requesterRole,
      feePaise: fee,
      feeInvoiceId: row.feeInvoiceId ?? null,
      detailsLength: JSON.stringify(details).length,
      purposeLength: lengthOf(row.purposeText),
    }),
  });
  if (row.status === 'PENDING_APPROVAL') await enterApproval(ctx, row, t);
  await toRequester(
    t,
    row,
    row.status === 'AWAITING_FEE' ? NOTIFY.certificateFeeDue : null,
    row.status === 'AWAITING_FEE'
      ? { feeText: rupees(fee), ...(dueDate ? { dueDate: dayLabel(dueDate) } : {}) }
      : {},
  );
  return row;
}

/** `POST /certificate-requests` (BR-23-31) */
export async function createRequest(
  ctx: Ctx,
  body: I<typeof s.adminRequestCreate>,
): Promise<CertificateRequestDetail> {
  const row = await docTx(t =>
    createCore(
      ctx,
      {
        unitId: body.unitId,
        certificateType: body.certificateType,
        details: body.details as Record<string, unknown>,
        purposeText: body.purposeText ?? null,
        requesterResidentId: body.requesterResidentId as number,
        raisedBy: 'ADMIN',
      },
      t,
    ),
  );
  return requestDetail(ctx, row.id);
}

/** `POST /me/certificate-requests` */
export async function createMyRequest(
  ctx: Ctx,
  body: I<typeof s.residentRequestCreate>,
): Promise<ResidentCertificateRequestDetail> {
  if (!(ctx.unitIds ?? []).includes(body.unitId)) throw new AppError(404, ERR.notFound, 'Unit not found');
  const me = await myResident(ctx);
  if (!me)
    throw unprocessable(
      ERR.certificateNotAllowed,
      'Only a resident of the flat can request this certificate',
      'unitId',
    );
  const row = await docTx(t =>
    createCore(
      ctx,
      {
        unitId: body.unitId,
        certificateType: body.certificateType,
        details: body.details as Record<string, unknown>,
        purposeText: body.purposeText ?? null,
        requesterResidentId: me.id!,
        raisedBy: 'RESIDENT',
      },
      t,
    ),
  );
  return myRequestDetail(ctx, row.id);
}

/** `POST /certificate-requests/bulk` (Premium): each unit in its own transaction; the requester is the unit's primary owner. */
export async function bulkCreate(ctx: Ctx, body: I<typeof s.bulkCreate>): Promise<BulkCertificateResult> {
  const societyId = societyIdOf(ctx);
  const today = todayOf(ctx);
  const out: BulkCertificateResult = { created: [], failed: [] };
  for (const unitId of [...new Set(body.unitIds as number[])]) {
    try {
      const unit = await Unit.findOne({
        where: { id: unitId, societyId, status: 'ACTIVE' },
        attributes: ['id'],
      });
      if (!unit) throw new AppError(404, ERR.notFound, 'Unit not found');
      const owner = (await ownersOf(societyId, unitId, today))[0];
      if (!owner) throw unprocessable(ERR.certificateNotAllowed, 'The flat has no active owner', 'unitId');
      const row = await docTx(t =>
        createCore(
          ctx,
          {
            unitId,
            certificateType: body.certificateType,
            details: body.certificateType === 'ADDRESS_PROOF' ? { addressUse: 'Address proof' } : {},
            purposeText: body.purposeText ?? null,
            requesterResidentId: owner.residentId,
            raisedBy: 'ADMIN',
          },
          t,
        ),
      );
      out.created.push({ unitId, id: Number(row.id) });
    } catch (err) {
      if (err instanceof AppError) out.failed.push({ unitId, code: err.code, message: err.message });
      else {
        logger.error({ err, unitId }, 'bulk certificate request failed');
        out.failed.push({ unitId, code: 'INTERNAL_ERROR', message: 'Something went wrong for this flat' });
      }
    }
  }
  return out;
}

// ------------------------------------------------------------------ reads
const SORT = { createdAt: 'createdAt', issuedOn: 'issuedOn', certificateNo: 'certificateNo' } as const;

/** `GET /certificate-requests` */
export async function listRequests(
  ctx: Ctx,
  q: I<typeof s.requestList>,
): Promise<Page<CertificateRequestItem>> {
  const societyId = societyIdOf(ctx);
  const where: Record<string, unknown> = { societyId, ...createdRange(ctx, q.from, q.to) };
  if (q.status?.length) where.status = q.status;
  if (q.certificateType) where.certificateType = q.certificateType;
  let unitIds: number[] | null = q.unitId ? [q.unitId] : null;
  if (q.q) {
    const hits = await Unit.findAll({
      where: { societyId, label: { [Op.like]: `%${q.q.replace(/[%_\\]/g, '\\$&')}%` } },
      attributes: ['id'],
    });
    const ids = hits.map(u => Number(u.id));
    unitIds = unitIds ? unitIds.filter(x => ids.includes(x)) : ids;
  }
  if (unitIds) where.unitId = unitIds;
  const dir = (q.sortOrder ?? 'desc').toUpperCase();
  const { rows, count } = await CertificateRequest.findAndCountAll({
    where: where as WhereOptions,
    order: [
      [SORT[(q.sortBy ?? 'createdAt') as keyof typeof SORT], dir],
      ['id', dir],
    ],
    limit: q.limit,
    offset: (q.page - 1) * q.limit,
  });
  const v = await viewCtx(rows);
  return pageOf(
    rows.map(r => itemOf(r, v)),
    count,
    q.page,
    q.limit,
  );
}

const findReq = async (ctx: Ctx, id: number) => {
  const row = await CertificateRequest.findOne({ where: { id, societyId: societyIdOf(ctx) } });
  if (!row) throw requestNotFound();
  return row;
};

/** `GET /certificate-requests/:id` */
export async function requestDetail(ctx: Ctx, id: number): Promise<CertificateRequestDetail> {
  const row = await findReq(ctx, id);
  return detailOf(row, !!ctx.permissions?.has(PERM.certificatesCreate));
}

interface Scope {
  residentId: number;
  owned: number[];
}
/** Resident visibility (8.5, BR-23-30): the requester always; owners see every request of their flats; tenants only theirs. Else 404. */
async function residentScope(ctx: Ctx): Promise<Scope | null> {
  const me = await myResident(ctx);
  if (!me) return null;
  const owned = (await ownedUnitIds(societyIdOf(ctx), me.id!, todayOf(ctx))).filter(u =>
    (ctx.unitIds ?? []).includes(u),
  );
  return { residentId: me.id!, owned };
}
const visibleTo = (row: CertificateRequest, scope: Scope | null): scope is Scope =>
  !!scope && (row.requesterResidentId === scope.residentId || scope.owned.includes(Number(row.unitId)));
async function findMine(ctx: Ctx, id: number): Promise<{ row: CertificateRequest; scope: Scope }> {
  const row = await CertificateRequest.findOne({ where: { id, societyId: societyIdOf(ctx) } });
  const scope = await residentScope(ctx);
  if (!row || !visibleTo(row, scope)) throw requestNotFound();
  return { row, scope };
}

/** `GET /me/certificate-requests` */
export async function myRequests(
  ctx: Ctx,
  q: I<typeof s.myRequestList>,
): Promise<Page<ResidentCertificateRequestItem>> {
  const scope = await residentScope(ctx);
  if (!scope) return pageOf([], 0, q.page, q.limit);
  const where: Record<string | symbol, unknown> = {
    societyId: societyIdOf(ctx),
    [Op.or]: [
      { requesterResidentId: scope.residentId },
      ...(scope.owned.length ? [{ unitId: scope.owned }] : []),
    ],
  };
  if (q.status?.length) where.status = q.status;
  if (q.unitId) where.unitId = q.unitId;
  const { rows, count } = await CertificateRequest.findAndCountAll({
    where: where as WhereOptions,
    order: [
      ['createdAt', 'DESC'],
      ['id', 'DESC'],
    ],
    limit: q.limit,
    offset: (q.page - 1) * q.limit,
  });
  const v = await viewCtx(rows);
  return pageOf(
    rows.map(r => residentItemOf(r, v)),
    count,
    q.page,
    q.limit,
  );
}

/** `GET /me/certificate-requests/:id` */
export async function myRequestDetail(ctx: Ctx, id: number): Promise<ResidentCertificateRequestDetail> {
  const { row, scope } = await findMine(ctx, id);
  return residentDetailOf(row, row.requesterResidentId === scope.residentId);
}

// ------------------------------------------------------------------ cancel (BR-23-27)
async function cancelCore(ctx: Ctx, id: number, input: I<typeof s.requestCancel>): Promise<void> {
  const societyId = societyIdOf(ctx);
  await docTx(async t => {
    // module 14 order: the approval row first, then ours (a decision locks in the same order, so the first commit wins)
    const open = await lockOpenForEntity(societyId, APPROVAL_TYPE.certificate, id, t);
    const row = await CertificateRequest.findOne({
      where: { id, societyId },
      transaction: t,
      lock: t.LOCK.UPDATE,
    });
    if (!row) throw requestNotFound();
    if (input.version !== undefined && Number(row.version) !== input.version) throw stale();
    if (!isOpen(row.status))
      throw invalidState('Only a request waiting for the fee or for approval can be cancelled');
    const reason = input.reason?.trim() || 'Cancelled by the requester';
    await row.update(
      { status: 'CANCELLED', cancelledAt: now(), ...bump(row, userIdOf(ctx)) },
      { transaction: t },
    );
    await refundFee(ctx, row, reason, t);
    if (open) await approvalCancel(ctx, Number(open.id), reason, t);
    await auditDoc(ctx, t, {
      action: AUDIT.certificateCancelled,
      entityType: ENTITY.certificateRequest,
      entityId: row.id,
      after: auditAfter(row),
      reason,
    });
    await toRequester(t, row, null);
  });
}

/** `POST /certificate-requests/:id/cancel` */
export async function cancelRequest(
  ctx: Ctx,
  id: number,
  input: I<typeof s.requestCancel>,
): Promise<CertificateRequestDetail> {
  await findReq(ctx, id);
  await cancelCore(ctx, id, input);
  return requestDetail(ctx, id);
}

/** `POST /me/certificate-requests/:id/cancel`: the requester only. */
export async function cancelMyRequest(
  ctx: Ctx,
  id: number,
  input: I<typeof s.requestCancel>,
): Promise<ResidentCertificateRequestDetail> {
  const { row, scope } = await findMine(ctx, id);
  if (row.requesterResidentId !== scope.residentId)
    throw new AppError(403, 'NOT_REQUESTER', 'Only the person who asked for this certificate can cancel it');
  await cancelCore(ctx, id, input);
  return myRequestDetail(ctx, id);
}

// ------------------------------------------------------------------ waive fee (BR-23-21)
/** `POST /certificate-requests/:id/waive-fee` */
export async function waiveFee(ctx: Ctx, id: number, reason: string): Promise<CertificateRequestDetail> {
  const societyId = societyIdOf(ctx);
  await docTx(async t => {
    const row = await CertificateRequest.findOne({
      where: { id, societyId },
      transaction: t,
      lock: t.LOCK.UPDATE,
    });
    if (!row) throw requestNotFound();
    if (row.status !== 'AWAITING_FEE')
      throw invalidState('Only a request waiting for its fee can have the fee waived');
    // maker-checker (BR-23-22): the requester cannot wave their own request through to approval
    if (row.requesterUserId && Number(row.requesterUserId) === userIdOf(ctx))
      throw conflict(ERR.makerChecker, 'Someone else has to approve this.');
    if (row.feeInvoiceId) {
      const inv = await invoices.get(societyId, Number(row.feeInvoiceId));
      if (inv && inv.status === 'PAID')
        throw conflict(
          ERR.certificateFeePaid,
          'The fee is already paid. The request goes for approval within a few minutes.',
        );
      if (inv && (inv.paidPaise > 0 || inv.status === 'PARTIALLY_PAID'))
        throw conflict(ERR.certificateFeePaid, 'Part of the fee is already paid, so it cannot be waived.');
      if (inv && inv.status !== 'CANCELLED')
        await invoices.cancelBySource(
          ctx,
          Number(row.feeInvoiceId),
          {
            refType: ENTITY.certificateRequest,
            refId: row.id,
            reason: `Fee waived: ${reason}`.slice(0, 300),
          },
          t,
        );
    }
    await row.update(
      {
        status: 'PENDING_APPROVAL',
        feeWaivedBy: userIdOf(ctx),
        feeWaiveReason: reason,
        ...bump(row, userIdOf(ctx)),
      },
      { transaction: t },
    );
    await auditDoc(ctx, t, {
      action: AUDIT.certificateFeeWaived,
      entityType: ENTITY.certificateRequest,
      entityId: row.id,
      after: auditAfter(row, { feeWaivedBy: userIdOf(ctx) }),
      reason,
    });
    await enterApproval(ctx, row, t);
    await toRequester(t, row, null);
  });
  return requestDetail(ctx, id);
}

// ------------------------------------------------------------------ revoke (BR-23-26)
/** `POST /certificate-requests/:id/revoke` */
export async function revokeRequest(ctx: Ctx, id: number, reason: string): Promise<CertificateRequestDetail> {
  const societyId = societyIdOf(ctx);
  await docTx(async t => {
    const row = await CertificateRequest.findOne({
      where: { id, societyId },
      transaction: t,
      lock: t.LOCK.UPDATE,
    });
    if (!row) throw requestNotFound();
    if (row.status !== 'ISSUED') throw invalidState('Only an issued certificate can be revoked');
    await row.update(
      {
        status: 'REVOKED',
        revokedAt: now(),
        revokedBy: userIdOf(ctx),
        revokeReason: reason,
        ...bump(row, userIdOf(ctx)),
      },
      { transaction: t },
    );
    await auditDoc(ctx, t, {
      action: AUDIT.certificateRevoked,
      entityType: ENTITY.certificateRequest,
      entityId: row.id,
      entityLabel: row.certificateNo,
      after: auditAfter(row, { revokedBy: userIdOf(ctx) }),
      reason,
    });
    await toRequester(t, row, NOTIFY.certificateRevoked, { reason });
  });
  return requestDetail(ctx, id);
}

// ------------------------------------------------------------------ regenerate (BR-23-24)
/** `POST /certificate-requests/:id/regenerate-pdf`: only `pdfStatus = FAILED`; the number never changes. */
export async function regeneratePdf(ctx: Ctx, id: number): Promise<{ id: number; pdfStatus: 'PENDING' }> {
  const societyId = societyIdOf(ctx);
  await docTx(async t => {
    const row = await CertificateRequest.findOne({
      where: { id, societyId },
      transaction: t,
      lock: t.LOCK.UPDATE,
    });
    if (!row) throw requestNotFound();
    if (row.pdfStatus !== 'FAILED')
      throw invalidState('Only a certificate whose PDF failed can be regenerated');
    await row.update({ pdfStatus: 'PENDING', ...bump(row, userIdOf(ctx)) }, { transaction: t });
    await auditDoc(ctx, t, {
      action: AUDIT.certificatePdfRegenerated,
      entityType: ENTITY.certificateRequest,
      entityId: row.id,
      entityLabel: row.certificateNo,
      after: { pdfStatus: 'PENDING' },
    });
    enqueuePdf(t, row);
  });
  return { id, pdfStatus: 'PENDING' };
}

// ------------------------------------------------------------------ download (BR-23-30)
async function downloadOf(
  ctx: Ctx,
  row: CertificateRequest,
  viewerClass: 'STAFF' | 'RESIDENT',
): Promise<DownloadUrl> {
  if (!['ISSUED', 'REVOKED'].includes(row.status)) throw invalidState('The certificate is not issued yet');
  const notReady = () =>
    conflict(ERR.fileNotReady, 'The certificate PDF is not ready yet. Try again shortly.');
  if (row.pdfStatus !== 'READY' || !row.pdfFileId) throw notReady();
  const link = await documentsPorts().files.downloadUrl(Number(row.pdfFileId), {
    ttlMinutes: LIMITS.downloadUrlMinutes,
    disposition: 'attachment',
  });
  if (!link) throw fileGone();
  await docTx(t =>
    auditDoc(ctx, t, {
      action: AUDIT.certificateDownloaded,
      entityType: ENTITY.certificateRequest,
      entityId: row.id,
      entityLabel: row.certificateNo,
      after: { viewerClass, pdfFileId: Number(row.pdfFileId) },
    }),
  );
  return {
    url: link.url,
    expiresAt: link.expiresAt.toISOString(),
    fileName: `${(row.certificateNo ?? `certificate-${row.id}`).replace(/[^A-Za-z0-9-]+/g, '-')}.pdf`,
  };
}
/** `GET /certificate-requests/:id/download-url` */
export async function requestDownloadUrl(ctx: Ctx, id: number): Promise<DownloadUrl> {
  return downloadOf(ctx, await findReq(ctx, id), 'STAFF');
}
/** `GET /me/certificate-requests/:id/download-url`: the requester and the owners of the flat (tenants only their own). */
export async function myRequestDownloadUrl(ctx: Ctx, id: number): Promise<DownloadUrl> {
  const { row } = await findMine(ctx, id);
  return downloadOf(ctx, row, 'RESIDENT');
}

// ------------------------------------------------------------------ public verification (BR-23-25, D18)
/** `GET /public/certificates/:code/verify`: unknown, malformed or not-yet-issued codes give the same 404. */
export async function verifyCertificate(code: string): Promise<VerifyResult> {
  if (!isVerifyCode(code)) throw certificateNotFound();
  const row = await CertificateRequest.findOne({
    where: { verifyCode: code, status: ['ISSUED', 'REVOKED'] },
  });
  if (!row) {
    let share: VerifyResult | null = null;
    try {
      share = await documentsPorts().registers.verifyShare(code);
    } catch (err) {
      if (!(err instanceof AppError && err.code === ERR.notImplemented)) throw err;
      logger.warn('documents: registers.verifyShare is not wired yet (23.3)');
    }
    if (!share) throw certificateNotFound();
    return share;
  }
  const society = await Society.findByPk(row.societyId);
  if (!society || society.purgedAt) throw certificateNotFound();
  await entitlements.assertFeature(
    {
      requestId: 'certificate-verify',
      ip: '',
      userAgent: '',
      society: { id: row.societyId, name: society.name, status: society.status, timezone: '', planKey: '' },
    },
    ENT.qrVerification as never,
    'read',
  );
  const tz = society.timezone || 'Asia/Kolkata';
  const today = todayIn(now(), tz);
  const status: 'VALID' | 'REVOKED' | 'EXPIRED' =
    row.status === 'REVOKED' ? 'REVOKED' : row.validUntil && row.validUntil < today ? 'EXPIRED' : 'VALID';
  const holder = await Resident.findByPk(row.requesterResidentId, { attributes: ['name'], paranoid: false });
  return {
    kind: 'CERTIFICATE',
    societyName: society.name,
    certificateNo: row.certificateNo!,
    certificateType: row.certificateType,
    typeLabel: typeLabel(row.certificateType),
    unitLabel: await unitLabelOf(row.unitId),
    holderNameMasked: maskHolderName(holder?.name ?? ''),
    issuedOn: row.issuedOn!,
    validUntil: row.validUntil ?? null,
    status,
    revokedOn: row.revokedAt ? todayIn(new Date(row.revokedAt), tz) : null,
    pdfSha256: row.pdfSha256 ?? null,
  };
}
