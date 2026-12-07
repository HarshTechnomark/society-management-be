import type { Transaction } from 'sequelize';
import { now } from '../../lib/clock';
import { CertificateRequest } from '../../models';
import type { ApprovalCtx, ApprovalRequestView } from '../approvals/approvals.types';
import { nextNumber } from '../../utils/numberSequences';
import { addDays } from './documents.calc';
import {
  assertClear,
  auditAfter,
  balanceOf,
  bump,
  enqueuePdf,
  refundFee,
  requestNotFound,
  toRequester,
  uniqueVerifyCode,
} from './documents.certificates.core';
import { AUDIT, CERTIFICATE_TEMPLATE_VERSION, ENTITY, NOTIFY, SERIES } from './documents.constants';
import { setDecisionSeam } from './documents.lifecycle';
import { documentsPorts } from './documents.ports';
import { auditDoc, documentsSettings, invalidState, todayOf, userIdOf } from './documents.shared';

/**
 * Part 23.2 module 14 decisions of `CERTIFICATE_REQUEST` (BR-23-22, 23, 27, 29), run inside the approval transaction. APPROVED: dues re-check
 * (REQUIRE_CLEAR fails the approval with 422 and the request stays pending), number from `CERTIFICATE`, verify code, validity, then the PDF
 * job after commit; SHARE_DUPLICATE runs the 23.3 duplicate flow and is ISSUED at once. REJECTED / EXPIRED → REJECTED, CANCELLED → CANCELLED,
 * both with the fee refund. A request no longer pending (cancelled by its requester first) is left alone.
 */
type How = 'APPROVED' | 'REJECTED' | 'CHANGES_REQUESTED' | 'CANCELLED' | 'EXPIRED';

async function approve(ctx: ApprovalCtx, row: CertificateRequest, t: Transaction): Promise<void> {
  if (row.status !== 'PENDING_APPROVAL') throw invalidState('This request is not waiting for approval');
  const actor = userIdOf(ctx);
  if (row.duesPolicy !== 'IGNORE') {
    const balance = await balanceOf(row.societyId, row.unitId, t);
    if (row.duesPolicy === 'REQUIRE_CLEAR') assertClear(balance);
    await row.update({ duesBalancePaise: balance }, { transaction: t });
  }
  const today = todayOf(ctx);
  if (row.certificateType === 'SHARE_DUPLICATE') {
    const d = (row.details ?? {}) as Record<string, unknown>;
    const out = await documentsPorts().registers.duplicateFromRequest(
      ctx,
      {
        requestId: row.id,
        unitId: row.unitId,
        shareCertificateId: d.shareCertificateId ? Number(d.shareCertificateId) : null,
        reason: String(d.reason ?? 'LOST'),
        indemnityFileId: d.indemnityFileId ? Number(d.indemnityFileId) : null,
      },
      t,
    );
    await row.update(
      { status: 'ISSUED', shareCertificateId: out.shareCertificateId, ...bump(row, actor) },
      { transaction: t },
    );
    await auditDoc(ctx, t, {
      action: AUDIT.certificateApproved,
      entityType: ENTITY.certificateRequest,
      entityId: row.id,
      after: auditAfter(row, {
        shareCertificateId: out.shareCertificateId,
        approvalRequestId: ctx.approval.requestId,
      }),
    });
    await auditDoc(ctx, t, {
      action: AUDIT.certificateIssued,
      entityType: ENTITY.certificateRequest,
      entityId: row.id,
      after: auditAfter(row, { shareCertificateId: out.shareCertificateId }),
    });
    await toRequester(t, row, NOTIFY.certificateIssued);
    return;
  }
  const cfg = (await documentsSettings(row.societyId)).certificatesConfig[row.certificateType];
  const certificateNo = await nextNumber(row.societyId, SERIES.certificate as never, { transaction: t });
  const verifyCode = await uniqueVerifyCode(t);
  const validityDays = cfg?.validityDays ?? null;
  await row.update(
    {
      status: 'APPROVED',
      certificateNo,
      verifyCode,
      issuedOn: today,
      validUntil: validityDays ? addDays(today, validityDays - 1) : null,
      templateVersion: CERTIFICATE_TEMPLATE_VERSION,
      pdfStatus: 'PENDING',
      ...bump(row, actor),
    },
    { transaction: t },
  );
  await auditDoc(ctx, t, {
    action: AUDIT.certificateApproved,
    entityType: ENTITY.certificateRequest,
    entityId: row.id,
    entityLabel: certificateNo,
    after: auditAfter(row, {
      certificateNo,
      issuedOn: row.issuedOn,
      validUntil: row.validUntil,
      approvalRequestId: ctx.approval.requestId,
    }),
  });
  await toRequester(t, row, null);
  enqueuePdf(t, row);
}

async function close(
  ctx: ApprovalCtx,
  row: CertificateRequest,
  req: ApprovalRequestView,
  t: Transaction,
  how: 'REJECTED' | 'CANCELLED' | 'EXPIRED',
): Promise<void> {
  if (row.status !== 'PENDING_APPROVAL' && row.status !== 'AWAITING_FEE') return;
  const note =
    ctx.approval?.reason ?? req.decisionReason ?? (how === 'EXPIRED' ? 'The approval expired' : null);
  const status = how === 'CANCELLED' ? 'CANCELLED' : 'REJECTED';
  await row.update(
    {
      status,
      ...(status === 'CANCELLED' ? { cancelledAt: now() } : {}),
      ...(status === 'REJECTED' ? { decisionNote: note ? note.slice(0, 500) : null } : {}),
      ...bump(row, userIdOf(ctx)),
    },
    { transaction: t },
  );
  await refundFee(ctx, row, note ?? (status === 'CANCELLED' ? 'Approval cancelled' : 'Request rejected'), t);
  await auditDoc(ctx, t, {
    action: status === 'CANCELLED' ? AUDIT.certificateCancelled : AUDIT.certificateRejected,
    entityType: ENTITY.certificateRequest,
    entityId: row.id,
    after: auditAfter(row, { approvalRequestId: req.id }),
    reason: note,
  });
  await toRequester(
    t,
    row,
    status === 'REJECTED' ? NOTIFY.certificateRejected : null,
    note && status === 'REJECTED'
      ? {
          reason: note
            .slice(0, 300)
            .trim()
            .replace(/[.!?]?$/, m => m || '.'),
        }
      : {},
  );
}

export async function onCertificateDecision(
  ctx: ApprovalCtx,
  req: ApprovalRequestView,
  t: Transaction,
  how: How,
): Promise<void> {
  if (how === 'CHANGES_REQUESTED') return; // the type allows no changes (2.3)
  const row = await CertificateRequest.findOne({
    where: { id: req.entityId, societyId: req.societyId },
    transaction: t,
    lock: t.LOCK.UPDATE,
  });
  if (!row) throw requestNotFound();
  if (how === 'APPROVED') return approve(ctx, row, t);
  return close(ctx, row, req, t, how);
}

/** Idempotent: sets the `certificate` decision seam of `documents.lifecycle.ts`. */
export function registerCertificateLifecycle(): void {
  setDecisionSeam('certificate', onCertificateDecision);
}
