import { createHash } from 'node:crypto';
import type { JobData } from '../../lib/queue';
import { now } from '../../lib/clock';
import { logger } from '../../lib/logger';
import { ApprovalAction, CertificateRequest, MemberRegisterEntry, Resident, Society } from '../../models';
import type { Ctx } from '../../types/context';
import { invoices } from '../billing/billing.public';
import { daysBetween } from './documents.calc';
import {
  auditAfter,
  balanceOf,
  buildingOf,
  CERT_AUDIT,
  bump,
  enterApproval,
  ownersOf,
  rupees,
  toRequester,
  typeLabel,
  unitLabelOf,
} from './documents.certificates.core';
import { CERTIFICATE_TEMPLATES, DUES_LINE } from './documents.certificates.templates';
import { AUDIT, ENTITY, FILE_PURPOSE, JOBS, NOTIFY, PERM } from './documents.constants';
import { setJobSlot } from './documents.jobs';
import { documentsPorts } from './documents.ports';
import {
  auditDoc,
  docTx,
  notifyAfterCommit,
  societyCtx,
  todayOf,
  verifyFooter,
  verifyUrl,
} from './documents.shared';

/**
 * Part 23.2 jobs (9.1): `certificates:fee-sync` (BR-23-21, every 5 minutes per society) and `certificates:render-pdf` (BR-23-24, on demand).
 * Both re-read the row `FOR UPDATE` and exit when the state moved on, so a rerun is harmless. Share certificate PDFs (data `shareCertificateId`)
 * go to the 23.3 builder through `documentsPorts().registers.renderSharePdf`.
 */
export const PDF_ATTEMPTS = 5;

// ------------------------------------------------------------------ fee sync (BR-23-21)
async function syncOne(ctx: Ctx, id: number): Promise<void> {
  const row0 = await CertificateRequest.findByPk(id, { attributes: ['feeInvoiceId', 'societyId'] });
  if (!row0?.feeInvoiceId) return;
  const inv = await invoices.get(row0.societyId, Number(row0.feeInvoiceId));
  if (!inv) return;
  const today = todayOf(ctx);
  const paid = inv.status === 'PAID';
  const late = !paid && inv.paidPaise === 0 && inv.status !== 'CANCELLED' && today > inv.dueDate;
  const cancelled = inv.status === 'CANCELLED';
  if (!paid && !late && !cancelled) return;
  await docTx(async t => {
    const row = await CertificateRequest.findOne({
      where: { id, societyId: row0.societyId },
      transaction: t,
      lock: t.LOCK.UPDATE,
    });
    if (!row || row.status !== 'AWAITING_FEE') return;
    if (paid) {
      await row.update(
        { status: 'PENDING_APPROVAL', feePaidAt: now(), ...bump(row, null) },
        { transaction: t },
      );
      await auditDoc(ctx, t, {
        action: CERT_AUDIT.feePaid,
        entityType: ENTITY.certificateRequest,
        entityId: row.id,
        after: auditAfter(row, { feeInvoiceId: Number(row.feeInvoiceId) }),
      });
      await enterApproval(ctx, row, t);
      await toRequester(t, row, null);
      return;
    }
    // unpaid after the due date (or the invoice was cancelled elsewhere): EXPIRED, invoice cancelled by source
    await row.update({ status: 'EXPIRED', ...bump(row, null) }, { transaction: t });
    if (!cancelled)
      await invoices.cancelBySource(
        ctx,
        Number(row.feeInvoiceId),
        { refType: ENTITY.certificateRequest, refId: row.id, reason: 'Certificate fee not paid in time' },
        t,
      );
    await auditDoc(ctx, t, {
      action: AUDIT.certificateExpired,
      entityType: ENTITY.certificateRequest,
      entityId: row.id,
      after: auditAfter(row),
      reason: 'Certificate fee not paid in time',
    });
    await toRequester(t, row, NOTIFY.certificateExpired);
  });
}

export async function feeSync(societyId: number): Promise<void> {
  const ctx = await societyCtx(societyId, 'certificates-fee-sync');
  const rows = await CertificateRequest.findAll({
    where: { societyId, status: 'AWAITING_FEE' },
    attributes: ['id'],
    order: [['id', 'ASC']],
  });
  for (const r of rows)
    try {
      await syncOne(ctx, Number(r.id));
    } catch (err) {
      logger.error({ err, requestId: r.id }, 'certificate fee sync failed for a request');
    }
}

// ------------------------------------------------------------------ PDF (BR-23-24)
const ROLE_LABEL: Record<string, string> = {
  chairman: 'Chairman',
  secretary: 'Secretary',
  treasurer: 'Treasurer',
  committee_member: 'Committee member',
  society_admin: 'Society admin',
};
const merge = (text: string, vars: Record<string, unknown>) =>
  text.replace(/\{(\w+)\}/g, (_m, k: string) =>
    vars[k] === undefined || vars[k] === null ? '' : String(vars[k]),
  );
const monthsBetween = (a: string, b: string) => Math.max(1, Math.round(daysBetween(a, b) / 30.4375));

/** The PDF model (letterhead, number, title, body with merge fields, dues line, dates, approver, QR). Only `details` of the type are printed. */
export async function certificateModel(row: CertificateRequest): Promise<Record<string, unknown>> {
  const society = await Society.findByPk(row.societyId);
  const unitLabel = await unitLabelOf(row.unitId);
  const owners = await ownersOf(row.societyId, row.unitId, row.issuedOn ?? '9999-12-31');
  const holderNames = owners.map(o => o.name).join(', ');
  const requester = await Resident.findByPk(row.requesterResidentId, {
    attributes: ['name'],
    paranoid: false,
  });
  const d = (row.details ?? {}) as Record<string, unknown>;
  const address = society
    ? [society.addressLine1, society.addressLine2, society.city, society.state, society.pincode]
        .filter(Boolean)
        .join(', ')
    : '';
  const entry =
    row.certificateType === 'MEMBERSHIP'
      ? await MemberRegisterEntry.findOne({
          where: {
            societyId: row.societyId,
            unitId: row.unitId,
            residentId: row.requesterResidentId,
            status: 'ACTIVE',
          },
        })
      : null;
  const approved = row.approvalRequestId
    ? await ApprovalAction.findOne({
        where: { requestId: row.approvalRequestId, action: ['APPROVED', 'AUTO_APPROVED'] },
        order: [['id', 'DESC']],
      })
    : null;
  const vars: Record<string, unknown> = {
    holderNames: holderNames || requester?.name || '',
    societyName: society?.name ?? '',
    unitLabel,
    buyerName: d.buyerName,
    tenantName: d.tenantName,
    tenancyStartDate: d.startDate,
    tenancyMonths:
      typeof d.startDate === 'string' && typeof d.endDate === 'string'
        ? monthsBetween(d.startDate, d.endDate)
        : '',
    bankName: d.lenderName,
    applicantName: requester?.name ?? '',
    societyAddress: address,
    purposeFor: d.addressUse,
    issuedOn: row.issuedOn,
    admissionDate: entry?.admissionDate,
    registerNo: entry?.registerNo,
  };
  const tpl = CERTIFICATE_TEMPLATES[row.certificateType as keyof typeof CERTIFICATE_TEMPLATES];
  return {
    letterhead: {
      name: society?.name ?? '',
      legalName: society?.legalName ?? null,
      registrationNo: society?.registrationNo ?? null,
      address,
    },
    certificateNo: row.certificateNo,
    certificateType: row.certificateType,
    title: tpl?.title ?? typeLabel(row.certificateType),
    templateVersion: row.templateVersion,
    body: tpl ? merge(tpl.body, vars) : '',
    unitLabel,
    building: await buildingOf(row.unitId),
    holderNames: vars.holderNames,
    fields: d,
    duesLine:
      row.duesPolicy === 'MENTION'
        ? merge(DUES_LINE, { duesText: rupees(Math.max(0, Number(row.duesBalancePaise ?? 0))) })
        : null,
    issuedOn: row.issuedOn,
    validUntil: row.validUntil,
    approvedBy: approved
      ? `Approved by ${approved.actorName ?? 'the committee'}${approved.actorRoleKey ? `, ${ROLE_LABEL[approved.actorRoleKey] ?? approved.actorRoleKey}` : ''}`
      : null,
    qrUrl: verifyUrl(String(row.verifyCode ?? '')),
    footer: verifyFooter(),
  };
}

async function markFailed(ctx: Ctx, id: number, societyId: number, why: string): Promise<void> {
  await docTx(async t => {
    const row = await CertificateRequest.findOne({
      where: { id, societyId },
      transaction: t,
      lock: t.LOCK.UPDATE,
    });
    if (!row || row.pdfStatus !== 'PENDING') return;
    await row.update({ pdfStatus: 'FAILED', ...bump(row, null) }, { transaction: t });
    await auditDoc(ctx, t, {
      action: AUDIT.certificatePdfFailed,
      entityType: ENTITY.certificateRequest,
      entityId: row.id,
      entityLabel: row.certificateNo,
      after: { pdfStatus: 'FAILED' },
      reason: why,
    });
    notifyAfterCommit(
      t,
      NOTIFY.certificatePdfFailed,
      [{ permission: PERM.certificatesApprove }],
      {
        requestId: row.id,
        typeLabel: typeLabel(row.certificateType),
        unitLabel: await unitLabelOf(row.unitId),
        ...(row.certificateNo ? { certificateNo: row.certificateNo } : {}),
        link: `/documents/certificates/${row.id}`,
      },
      { societyId },
    );
  });
}

/** One certificate PDF: exits unless APPROVED with `pdfStatus = PENDING`; 5 attempts, then FAILED and staff notified. */
export async function renderCertificate(societyId: number, requestId: number): Promise<void> {
  const row = await CertificateRequest.findOne({ where: { id: requestId, societyId } });
  if (!row || row.pdfStatus !== 'PENDING' || row.status !== 'APPROVED') return;
  const ctx = await societyCtx(societyId, 'certificates-render-pdf');
  // BR-23-19: the dues check runs again just before the PDF (REQUIRE_CLEAR); new dues stop the render until regenerated
  if (row.duesPolicy === 'REQUIRE_CLEAR' && (await balanceOf(societyId, row.unitId)) > 0)
    return markFailed(ctx, row.id, societyId, 'Dues are outstanding on the flat');
  let pdf: Buffer | null = null;
  let lastErr: unknown = null;
  for (let attempt = 1; attempt <= PDF_ATTEMPTS && !pdf; attempt++)
    try {
      pdf = await documentsPorts().renderer.certificatePdf({
        societyId,
        requestId: row.id,
        model: await certificateModel(row),
      });
    } catch (err) {
      lastErr = err;
      logger.warn({ err, requestId, attempt }, 'certificate PDF attempt failed');
    }
  if (!pdf) {
    logger.error({ err: lastErr, requestId }, 'certificate PDF failed after every attempt');
    return markFailed(ctx, row.id, societyId, 'The PDF could not be generated');
  }
  const sha = createHash('sha256').update(pdf).digest('hex');
  const stored = await documentsPorts().files.storeSystemFile({
    societyId,
    purpose: FILE_PURPOSE.certificatePdf,
    name: `${(row.certificateNo ?? `certificate-${row.id}`).replace(/[^A-Za-z0-9-]+/g, '-')}.pdf`,
    content: pdf,
    contentType: 'application/pdf',
    ownerUserId: null,
  });
  await docTx(async t => {
    const r = await CertificateRequest.findOne({
      where: { id: requestId, societyId },
      transaction: t,
      lock: t.LOCK.UPDATE,
    });
    if (!r || r.pdfStatus !== 'PENDING' || r.status !== 'APPROVED') return;
    await documentsPorts().files.link(
      ctx,
      [stored.fileId],
      FILE_PURPOSE.certificatePdf,
      'certificate_request',
      r.id,
      t,
      {
        field: 'pdfFileId',
      },
    );
    await r.update(
      { pdfStatus: 'READY', pdfFileId: stored.fileId, pdfSha256: sha, status: 'ISSUED', ...bump(r, null) },
      { transaction: t },
    );
    await auditDoc(ctx, t, {
      action: AUDIT.certificateIssued,
      entityType: ENTITY.certificateRequest,
      entityId: r.id,
      entityLabel: r.certificateNo,
      after: auditAfter(r, { pdfStatus: 'READY', pdfFileId: stored.fileId, pdfSha256: sha }),
    });
    await toRequester(t, r, NOTIFY.certificateIssued);
  });
}

export async function renderPdfSlot(societyId: number, data: JobData): Promise<void> {
  if (data.shareCertificateId)
    return documentsPorts().registers.renderSharePdf(societyId, Number(data.shareCertificateId));
  const id = Number(data.requestId);
  if (Number.isInteger(id) && id > 0) await renderCertificate(societyId, id);
}

/** Idempotent. Called from `registerDocumentsJobs`. */
export function registerCertificateJobs(): void {
  setJobSlot(JOBS.feeSync, societyId => feeSync(societyId));
  setJobSlot(JOBS.renderPdf, renderPdfSlot);
}
