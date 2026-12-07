import type { Transaction } from 'sequelize';
import type { ApprovalCtx, ApprovalRequestView } from '../approvals/approvals.types';
import { invoices } from '../billing/billing.public';
import { AUDIT, ENTITY, NOTIFY } from './documents.constants';
import { setDecisionSeam } from './documents.lifecycle';
import { auditDoc, userIdOf } from './documents.shared';
import { bumpV, lockViolation, rupeesText, toFlat } from './documents.violations.core';

/**
 * Part 23.4 module 14 decisions of `FINE_WAIVER` (BR-23-57, BR-23-58), run inside the approval transaction.
 * APPROVED: module 11 credit note for the percent (a paid invoice goes to the flat's advance), `waivedPaise` / `waivedPercent` grow, WAIVED at
 * 100 % (else FINED); an appeal waiver also sets `appealOutcome ALLOWED`. REJECTED / CANCELLED / EXPIRED: an appeal returns to FINED with
 * `appealOutcome REJECTED`; a plain waiver leaves the violation unchanged.
 */
type How = 'APPROVED' | 'REJECTED' | 'CHANGES_REQUESTED' | 'CANCELLED' | 'EXPIRED';

const hundredths = (p: unknown): number => Math.round(Number(p) * 100);

export async function onFineWaiver(
  ctx: ApprovalCtx,
  req: ApprovalRequestView,
  t: Transaction,
  how: How,
): Promise<void> {
  if (how === 'CHANGES_REQUESTED') return;
  const row = await lockViolation(req.societyId, Number(req.entityId), t);
  const actor = userIdOf(ctx);
  const fromAppeal = row.status === 'APPEAL_PENDING';
  if (how !== 'APPROVED') {
    if (!fromAppeal) return;
    await row.update(
      { status: 'FINED', appealOutcome: 'REJECTED', ...bumpV(row, actor) },
      { transaction: t },
    );
    await auditDoc(ctx, t, {
      action: AUDIT.violationAppealDecided,
      entityType: ENTITY.violation,
      entityId: Number(row.id),
      before: { status: 'APPEAL_PENDING' },
      after: { status: 'FINED', appealOutcome: 'REJECTED', approval: how },
    });
    await toFlat(t, row, NOTIFY.appealDecided, { outcome: 'REJECTED' });
    return;
  }
  if (!['FINED', 'APPEAL_PENDING'].includes(row.status) || !row.invoiceId) return;
  const percent = hundredths(req.payload?.waivePercent);
  const reason = String(req.payload?.reason ?? 'Fine waiver approved').slice(0, 300);
  const credit = await invoices.creditBySource(
    ctx,
    Number(row.invoiceId),
    {
      refType: ENTITY.violation,
      refId: Number(row.id),
      percent: (percent / 100).toFixed(4),
      reason: reason.length >= 5 ? reason : 'Fine waiver approved',
    },
    t,
  );
  const waivedPercent = Math.min(hundredths(row.waivedPercent) + percent, 10_000);
  const waivedPaise = Math.min(Number(row.waivedPaise) + Number(credit.totalPaise), Number(row.finePaise));
  const status = waivedPercent >= 10_000 ? 'WAIVED' : 'FINED';
  const before = {
    status: row.status,
    waivedPaise: Number(row.waivedPaise),
    waivedPercent: row.waivedPercent,
  };
  await row.update(
    {
      status,
      waivedPaise,
      waivedPercent: (waivedPercent / 100).toFixed(4),
      ...(fromAppeal ? { appealOutcome: 'ALLOWED' as const } : {}),
      ...bumpV(row, actor),
    },
    { transaction: t },
  );
  await auditDoc(ctx, t, {
    action: AUDIT.violationWaived,
    entityType: ENTITY.violation,
    entityId: Number(row.id),
    before,
    after: {
      status,
      waivedPaise,
      waivedPercent: (waivedPercent / 100).toFixed(2),
      creditNoteId: credit.noteId,
      ...(fromAppeal ? { appealOutcome: 'ALLOWED' } : {}),
    },
  });
  await toFlat(t, row, NOTIFY.fineWaived, { fineText: rupeesText(Number(credit.totalPaise)) });
  if (fromAppeal) await toFlat(t, row, NOTIFY.appealDecided, { outcome: 'ALLOWED' });
}

/** Called by `registerDocuments()` (idempotent). */
export function registerViolationsLifecycle(): void {
  setDecisionSeam('fineWaiver', onFineWaiver);
}
