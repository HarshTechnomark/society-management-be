import type { Transaction } from 'sequelize';
import { CertificateRequest, Resident, RuleViolation, ShareCertificate, Unit } from '../../models';
import { registerType } from '../approvals/approvals.public';
import type {
  ApprovalCtx,
  ApprovalDescription,
  ApprovalRequestView,
  TypeHandlers,
} from '../approvals/approvals.types';
import { APPROVAL_TYPE, CERTIFICATE_TYPE_LABEL, DUES_POLICY_LABEL } from './documents.constants';
import { notImplemented } from './documents.shared';

/**
 * Module 14 handlers of `CERTIFICATE_REQUEST` (23.2), `SHARE_CERTIFICATE_ACTION` (23.3) and `FINE_WAIVER` (23.4) (9.2), registered by
 * `registerDocuments()`. The handler objects are fixed; each decision calls a SEAM whose body belongs to the named part and throws
 * `501 NOT_IMPLEMENTED` until then. `describe` is real so the inbox always renders (no `details` text, no reporter, no other flat's dues).
 */
type How = 'APPROVED' | 'REJECTED' | 'CHANGES_REQUESTED' | 'CANCELLED' | 'EXPIRED';
export type DecisionSeam = (
  ctx: ApprovalCtx,
  req: ApprovalRequestView,
  t: Transaction,
  how: How,
) => Promise<void>;

// ------------------------------------------------------------------ seams (the parts replace the bodies, keep the signatures)
/** 23.2 BR-23-22..24: APPROVED → number, verify code, `render-pdf`; otherwise REJECTED (fee refund / credit per BR-23-27), notify. */
export let onCertificateDecision: DecisionSeam = async () => {
  throw notImplemented('onCertificateDecision (23.2)');
};
/** 23.3 BR-23-38..40: ISSUE / DUPLICATE / CANCEL by `payload.action`; rejected → back to DRAFT (ISSUE) or unchanged. */
export let onShareDecision: DecisionSeam = async () => {
  throw notImplemented('onShareDecision (23.3)');
};
/** 23.4 BR-23-57: APPROVED → module 11 credit, `waivedPaise`, WAIVED or partly waived; otherwise unchanged, notify. */
export let onFineWaiverDecision: DecisionSeam = async () => {
  throw notImplemented('onFineWaiverDecision (23.4)');
};
/** The part sets its seam at start-up (from its own `*.lifecycle.ts`), e.g. `setDecisionSeam('certificate', fn)`. */
export function setDecisionSeam(kind: 'certificate' | 'share' | 'fineWaiver', fn: DecisionSeam): void {
  if (kind === 'certificate') onCertificateDecision = fn;
  else if (kind === 'share') onShareDecision = fn;
  else onFineWaiverDecision = fn;
}

// ------------------------------------------------------------------ describe (real)
const unitLabel = async (unitId: number): Promise<string> =>
  (await Unit.findByPk(unitId, { attributes: ['label'] }))?.label ?? `Unit ${unitId}`;
const rupees = (paise: number) => `₹${(paise / 100).toLocaleString('en-IN', { maximumFractionDigits: 2 })}`;

export async function describeCertificate(req: ApprovalRequestView): Promise<ApprovalDescription> {
  const r = await CertificateRequest.findOne({ where: { id: req.entityId, societyId: req.societyId } });
  if (!r) return { facts: [{ label: 'Certificate', value: 'Removed', kind: 'text' }], link: null };
  const name = (await Resident.findByPk(r.requesterResidentId, { attributes: ['name'], paranoid: false }))
    ?.name;
  const role = r.requesterRole === 'OWNER' ? 'owner' : 'tenant';
  const requester = name ? `${name} (${role})` : role === 'owner' ? 'Owner' : 'Tenant';
  return {
    facts: [
      { label: 'Certificate', value: CERTIFICATE_TYPE_LABEL[r.certificateType], kind: 'text' },
      { label: 'Flat', value: await unitLabel(r.unitId), kind: 'text' },
      { label: 'Requested by', value: requester, kind: 'text' },
      { label: 'Dues policy', value: DUES_POLICY_LABEL[r.duesPolicy] ?? r.duesPolicy, kind: 'text' },
      { label: 'Fee', value: rupees(Number(r.feePaise ?? 0)), kind: 'text' },
    ],
    link: `/documents/certificates/${r.id}`,
  };
}
export async function describeShare(req: ApprovalRequestView): Promise<ApprovalDescription> {
  const c = await ShareCertificate.findOne({ where: { id: req.entityId, societyId: req.societyId } });
  if (!c) return { facts: [{ label: 'Share certificate', value: 'Removed', kind: 'text' }], link: null };
  const action = typeof req.payload?.action === 'string' ? req.payload.action : 'ISSUE';
  return {
    facts: [
      { label: 'Action', value: action, kind: 'text' },
      { label: 'Flat', value: await unitLabel(c.unitId), kind: 'text' },
      { label: 'Holders', value: c.holderNames, kind: 'text' },
      { label: 'Shares', value: `${c.sharesCount} (${c.shareNoFrom}–${c.shareNoTo})`, kind: 'text' },
      { label: 'Certificate', value: c.certificateNo ?? 'Draft', kind: 'text' },
    ],
    link: `/registers/share-certificates/${c.id}`,
  };
}
export async function describeFineWaiver(req: ApprovalRequestView): Promise<ApprovalDescription> {
  const v = await RuleViolation.findOne({ where: { id: req.entityId, societyId: req.societyId } });
  if (!v) return { facts: [{ label: 'Violation', value: 'Removed', kind: 'text' }], link: null };
  const percent = req.payload?.waivePercent;
  return {
    facts: [
      { label: 'Rule', value: v.ruleKey, kind: 'text' },
      { label: 'Flat', value: await unitLabel(v.unitId), kind: 'text' },
      { label: 'Fine', value: rupees(Number(v.finePaise ?? 0)), kind: 'text' },
      { label: 'Waive', value: percent === undefined ? '—' : `${String(percent)}%`, kind: 'text' },
      { label: 'Invoice', value: v.invoiceNo ?? '—', kind: 'text' },
    ],
    link: `/rules/violations/${v.id}`,
  };
}

const handlersOf = (
  seam: () => DecisionSeam,
  describe: (req: ApprovalRequestView) => Promise<ApprovalDescription>,
): TypeHandlers => ({
  onApproved: (ctx, req, t) => seam()(ctx, req, t, 'APPROVED'),
  onRejected: (ctx, req, t) => seam()(ctx, req, t, 'REJECTED'),
  onChangesRequested: (ctx, req, t) => seam()(ctx, req, t, 'CHANGES_REQUESTED'),
  onCancelled: (ctx, req, t) => seam()(ctx, req, t, 'CANCELLED'),
  onExpired: (ctx, req, t) => seam()(ctx, req, t, 'EXPIRED'),
  describe,
});
export const certificateApprovalHandlers = handlersOf(() => onCertificateDecision, describeCertificate);
export const shareApprovalHandlers = handlersOf(() => onShareDecision, describeShare);
export const fineWaiverApprovalHandlers = handlersOf(() => onFineWaiverDecision, describeFineWaiver);

/** Idempotent (`replace: true`). */
export function registerDocumentsLifecycle(): void {
  registerType(APPROVAL_TYPE.certificate, certificateApprovalHandlers, { replace: true });
  registerType(APPROVAL_TYPE.shareAction, shareApprovalHandlers, { replace: true });
  registerType(APPROVAL_TYPE.fineWaiver, fineWaiverApprovalHandlers, { replace: true });
}
