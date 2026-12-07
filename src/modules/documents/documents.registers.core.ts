import { createHash } from 'node:crypto';
import { Op, UniqueConstraintError, type Transaction } from 'sequelize';
import { enqueueAfterCommit } from '../../lib/queue';
import {
  Building,
  CertificateRequest,
  MemberRegisterEntry,
  Nomination,
  Resident,
  ShareCertificate,
  Society,
  Unit,
  UnitResident,
} from '../../models';
import type { AppError } from '../../utils/errors';
import type { Ctx } from '../../types/context';
import { entitlements } from '../subscriptions/subscriptions.public';
import { maskMobile, newVerifyCode } from './documents.calc';
import {
  AUDIT,
  DOCUMENTS_QUEUE,
  ENT,
  ENTITY,
  ERR,
  JOB_ID,
  JOBS,
  PERM,
  type MemberClass,
  type ShareAction,
} from './documents.constants';
import { auditDoc, conflict, notFound, selectRows, userIdOf } from './documents.shared';
import type {
  MemberEntryView,
  NominationSetView,
  ShareCertificateDetail,
  ShareCertificateView,
} from './documents.types';

/**
 * Part 23.3 helpers shared by the register, share certificate, nomination, transfer and job code: 404 factories, locks and number allocation
 * (BR-23-32, BR-23-37, lock order unit → society → our rows), view builders of README 3.3, nomination settlement (BR-23-34, BR-23-44) and
 * the share certificate PDF job hand-off (BR-23-38).
 */
export const entryNotFound = notFound('Register entry');
export const shareNotFound = notFound('Share certificate');
export const exportNotFound = notFound('Register export');

export const iso = (d: Date | string | null | undefined): string | null =>
  d ? (d instanceof Date ? d : new Date(d)).toISOString() : null;
export const num = (v: unknown): number => Number(v ?? 0);
/** `version + 1` and `updatedBy` for every write (README section 3: every write bumps `version`). */
export const bump = (row: { version: number }, ctx: Ctx): { version: number; updatedBy: number | null } => ({
  version: Number(row.version) + 1,
  updatedBy: userIdOf(ctx),
});
/** `2026-12-07` (society local) of a date column. */
export const ymdOf = (v: unknown): string | null => (v ? String(v).slice(0, 10) : null);

// ------------------------------------------------------------------ locks and numbers (BR-23-32, BR-23-37, BR-23-75)
/** The `societies` row `FOR UPDATE` (only to allocate a register serial or share numbers; after the unit row). */
export async function lockSociety(societyId: number, t: Transaction): Promise<void> {
  await Society.findOne({
    where: { id: societyId },
    attributes: ['id'],
    transaction: t,
    lock: t.LOCK.UPDATE,
  });
}
/** `COALESCE(MAX(registerNo), 0) + 1` under the society lock. */
export async function nextRegisterNo(societyId: number, t: Transaction): Promise<number> {
  const max = await MemberRegisterEntry.max('registerNo', { where: { societyId }, transaction: t });
  return num(max) + 1;
}
/** `COALESCE(MAX(shareNoTo), 0) + 1` over the society's share certificates, under the society lock. */
export async function nextShareFrom(societyId: number, t: Transaction): Promise<number> {
  const max = await ShareCertificate.max('shareNoTo', { where: { societyId }, transaction: t });
  return num(max) + 1;
}
/** 16-character code unique over certificate requests and share certificates (BR-23-23). */
export async function uniqueShareVerifyCode(t: Transaction): Promise<string> {
  for (let i = 0; i < 10; i++) {
    const code = newVerifyCode();
    const clash =
      (await ShareCertificate.count({ where: { verifyCode: code }, transaction: t })) +
      (await CertificateRequest.count({ where: { verifyCode: code }, transaction: t }));
    if (!clash) return code;
  }
  throw new Error('documents: could not allocate a unique verify code');
}

/** Unique-key races mapped to the module's 409 codes (the guards are checked first; the keys are the last line). */
export function uniqueToConflict(err: unknown): AppError | null {
  if (!(err instanceof UniqueConstraintError)) return null;
  const msg = String((err as { parent?: { sqlMessage?: string } }).parent?.sqlMessage ?? err.message);
  if (msg.includes('uq_mre_one_ordinary'))
    return conflict(ERR.ordinaryMemberExists, 'This flat already has an active ordinary member');
  if (msg.includes('uq_mre_active_member'))
    return conflict(ERR.memberAlreadyActive, 'This resident is already an active member of this flat');
  if (msg.includes('uq_mre_no')) return conflict('REGISTER_NO_TAKEN', 'This register number is taken');
  if (msg.includes('uq_sc_live_unit'))
    return conflict(ERR.shareCertificateExists, 'This flat already has a share certificate');
  if (msg.includes('uq_sc_pending_dup'))
    return conflict(ERR.duplicateAlreadyPending, 'A duplicate of this certificate is already pending');
  return null;
}
export async function mapUnique<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (err) {
    throw uniqueToConflict(err) ?? err;
  }
}

// ------------------------------------------------------------------ units, residents, addresses
export async function unitLabels(ids: number[]): Promise<Map<number, string>> {
  const uniq = [...new Set(ids)];
  if (!uniq.length) return new Map();
  const rows = await Unit.findAll({ where: { id: uniq }, attributes: ['id', 'label'], paranoid: false });
  return new Map(rows.map(u => [Number(u.id), u.label]));
}
export async function unitLabelOf(unitId: number): Promise<string> {
  return (await unitLabels([unitId])).get(unitId) ?? `Unit ${unitId}`;
}
/** Default address snapshot (8.6): "Flat A-101, Tower A, Sky Heights CHS, Baner Road, Pune" (≤ 300). */
export async function defaultAddress(societyId: number, unitId: number, t?: Transaction): Promise<string> {
  const unit = await Unit.findOne({ where: { id: unitId, societyId }, transaction: t, paranoid: false });
  const building = unit
    ? await Building.findOne({ where: { id: unit.buildingId }, transaction: t, paranoid: false })
    : null;
  const s = await Society.findByPk(societyId, { transaction: t });
  const parts = [
    unit ? `Flat ${unit.label}` : null,
    building?.name ?? null,
    s?.name ?? null,
    s?.addressLine1 ?? null,
    s?.city ?? null,
  ].filter((p): p is string => !!p && !!p.trim());
  const out = parts.join(', ').slice(0, 300);
  return out.length >= 5 ? out : `Flat ${unitId}`.padEnd(5, ' ');
}
/** The resident of this society (soft-deleted residents are not admitted). */
export async function residentOf(
  societyId: number,
  residentId: number,
  t?: Transaction,
): Promise<Resident | null> {
  return Resident.findOne({ where: { id: residentId, societyId }, transaction: t });
}
/** BR-23-32: ORDINARY / JOINT need an OWNER or CO_OWNER link on `date`, NOMINAL a TENANT link. */
export async function hasMemberLink(
  societyId: number,
  unitId: number,
  residentId: number,
  memberClass: MemberClass,
  date: string,
  t?: Transaction,
): Promise<boolean> {
  const relation = memberClass === 'NOMINAL' ? ['TENANT'] : ['OWNER', 'CO_OWNER'];
  const n = await UnitResident.count({
    where: {
      societyId,
      unitId,
      residentId,
      relation: { [Op.in]: relation },
      fromDate: { [Op.lte]: date },
      [Op.or]: [{ toDate: null }, { toDate: { [Op.gte]: date } }],
    } as never,
    transaction: t,
  });
  return n > 0;
}
/** "A", "A and B", "A, B and C" (7.5 `holderNames`, ≤ 400). */
export function holderNamesOf(names: string[]): string {
  const n = names.filter(Boolean);
  const s = n.length <= 1 ? (n[0] ?? '') : `${n.slice(0, -1).join(', ')} and ${n[n.length - 1]}`;
  return s.slice(0, 400);
}
/** ORDINARY first, then by register number. */
export const holderOrder = (a: MemberRegisterEntry, b: MemberRegisterEntry): number =>
  (a.memberClass === 'ORDINARY' ? 0 : 1) - (b.memberClass === 'ORDINARY' ? 0 : 1) ||
  a.registerNo - b.registerNo;

// ------------------------------------------------------------------ nominations settlement (BR-23-34, BR-23-44)
/** ACTIVE nominee rows of an entry become REVOKED (reason) or EFFECTED (`on`). Returns the set number touched, or null. */
export async function settleNominations(
  ctx: Ctx,
  entry: MemberRegisterEntry,
  mode: 'REVOKE' | 'EFFECT',
  on: string,
  reason: string,
  t: Transaction,
): Promise<number | null> {
  const rows = await Nomination.findAll({
    where: { societyId: entry.societyId, memberEntryId: entry.id, status: 'ACTIVE' },
    order: [['id', 'ASC']],
    transaction: t,
    lock: t.LOCK.UPDATE,
  });
  if (!rows.length) return null;
  const setNo = rows[0]!.setNo;
  for (const r of rows)
    await r.update(
      mode === 'REVOKE'
        ? { status: 'REVOKED', revokedOn: on, revokeReason: reason, updatedBy: userIdOf(ctx) }
        : { status: 'EFFECTED', effectedOn: on, updatedBy: userIdOf(ctx) },
      { transaction: t },
    );
  await auditDoc(ctx, t, {
    action: mode === 'REVOKE' ? AUDIT.nominationRevoked : AUDIT.nominationEffected,
    entityType: ENTITY.nomination,
    entityId: rows[0]!.id,
    after: {
      memberEntryId: entry.id,
      setNo,
      nominees: rows.length,
      status: mode === 'REVOKE' ? 'REVOKED' : 'EFFECTED',
    },
    reason: mode === 'REVOKE' ? reason : null,
  });
  return setNo;
}

// ------------------------------------------------------------------ views (README 3.3)
export async function nomineeNamesOf(entryIds: number[]): Promise<Map<number, string[]>> {
  const out = new Map<number, string[]>();
  if (!entryIds.length) return out;
  const rows = await Nomination.findAll({
    where: { memberEntryId: entryIds, status: 'ACTIVE' },
    attributes: ['memberEntryId', 'nomineeName', 'seqNo'],
    order: [['seqNo', 'ASC']],
  });
  for (const r of rows) out.set(r.memberEntryId, [...(out.get(r.memberEntryId) ?? []), r.nomineeName]);
  return out;
}
export async function entryViews(rows: MemberRegisterEntry[]): Promise<MemberEntryView[]> {
  const labels = await unitLabels(rows.map(r => r.unitId));
  const certIds = [...new Set(rows.map(r => r.shareCertificateId).filter((v): v is number => !!v))];
  const certs = certIds.length
    ? new Map(
        (
          await ShareCertificate.findAll({
            where: { id: certIds },
            attributes: ['id', 'certificateNo', 'status'],
          })
        ).map(c => [Number(c.id), c]),
      )
    : new Map<number, ShareCertificate>();
  const nominees = await nomineeNamesOf(rows.map(r => Number(r.id)));
  return rows.map(r => {
    const c = r.shareCertificateId ? certs.get(Number(r.shareCertificateId)) : undefined;
    return {
      id: Number(r.id),
      registerNo: r.registerNo,
      unitId: Number(r.unitId),
      unitLabel: labels.get(Number(r.unitId)) ?? `Unit ${r.unitId}`,
      residentId: Number(r.residentId),
      memberName: r.memberName,
      fatherOrSpouseName: r.fatherOrSpouseName ?? null,
      address: r.address,
      occupation: r.occupation ?? null,
      memberClass: r.memberClass,
      admissionDate: ymdOf(r.admissionDate)!,
      entryDate: ymdOf(r.entryDate)!,
      admissionResolutionNo: r.admissionResolutionNo ?? null,
      entranceFeePaise: num(r.entranceFeePaise),
      sharesHeld: num(r.sharesHeld),
      shareNoFrom: r.shareNoFrom ?? null,
      shareNoTo: r.shareNoTo ?? null,
      amountPaidPaise: num(r.amountPaidPaise),
      shareCertificate: c
        ? { id: Number(c.id), certificateNo: c.certificateNo ?? null, status: c.status }
        : null,
      status: r.status,
      ceasedOn: ymdOf(r.ceasedOn),
      cessationReason: r.cessationReason ?? null,
      sourceType: r.sourceType,
      ownershipTransferId: r.ownershipTransferId ? Number(r.ownershipTransferId) : null,
      notes: r.notes ?? null,
      nomineeNames: nominees.get(Number(r.id)) ?? [],
      createdAt: iso(r.createdAt)!,
      version: Number(r.version),
    };
  });
}
export const entryView = async (r: MemberRegisterEntry): Promise<MemberEntryView> =>
  (await entryViews([r]))[0]!;

/** BR-23-45: nominee mobiles are masked unless the viewer has `residents.contacts.view`. */
export const canSeeContacts = (ctx: Ctx): boolean => !!ctx.permissions?.has(PERM.contactsView);
/** Nomination sets of an entry, newest first (README 3.3). */
export async function nominationSetsOf(
  entryId: number,
  unmask: boolean,
  t?: Transaction,
): Promise<NominationSetView[]> {
  const rows = await Nomination.findAll({
    where: { memberEntryId: entryId },
    order: [
      ['setNo', 'DESC'],
      ['seqNo', 'ASC'],
    ],
    transaction: t,
  });
  const sets = new Map<number, Nomination[]>();
  for (const r of rows) sets.set(r.setNo, [...(sets.get(r.setNo) ?? []), r]);
  return [...sets.values()].map(set => {
    const f = set[0]!;
    return {
      setNo: f.setNo,
      status: f.status,
      nominationDate: ymdOf(f.nominationDate)!,
      witnessName: f.witnessName ?? null,
      formFileId: f.formFileId ? Number(f.formFileId) : null,
      revokedOn: ymdOf(f.revokedOn),
      revokeReason: f.revokeReason ?? null,
      effectedOn: ymdOf(f.effectedOn),
      nominees: set.map(n => ({
        id: Number(n.id),
        seqNo: n.seqNo,
        nomineeName: n.nomineeName,
        relationship: n.relationship,
        nomineeDateOfBirth: ymdOf(n.nomineeDateOfBirth),
        nomineeAddress: n.nomineeAddress,
        nomineeMobile: unmask ? (n.nomineeMobile ?? null) : maskMobile(n.nomineeMobile),
        sharePercent: Number(n.sharePercent).toFixed(2),
        guardianName: n.guardianName ?? null,
      })),
    };
  });
}

/** `pendingAction` (README 3.3): set while a module 14 request of the certificate is open. */
export function pendingActionOf(c: ShareCertificate): ShareAction | null {
  if (!c.approvalRequestId) return null;
  if (c.status === 'PENDING_APPROVAL') return c.certificateType === 'DUPLICATE' ? 'DUPLICATE' : 'ISSUE';
  if (c.status === 'ISSUED') return 'CANCEL';
  return null;
}
export async function shareViews(rows: ShareCertificate[]): Promise<ShareCertificateView[]> {
  const labels = await unitLabels(rows.map(r => r.unitId));
  return rows.map(c => ({
    id: Number(c.id),
    unitId: Number(c.unitId),
    unitLabel: labels.get(Number(c.unitId)) ?? `Unit ${c.unitId}`,
    certificateType: c.certificateType,
    certificateNo: c.certificateNo ?? null,
    status: c.status,
    holders: (c.holdersJson ?? []).map(h => ({
      registerEntryId: Number(h.registerEntryId),
      residentId: Number(h.residentId),
      name: h.name,
      memberClass: h.memberClass,
    })),
    holderNames: c.holderNames,
    sharesCount: c.sharesCount,
    shareNoFrom: c.shareNoFrom,
    shareNoTo: c.shareNoTo,
    faceValuePaise: num(c.faceValuePaise),
    totalValuePaise: num(c.totalValuePaise),
    paidUpPaise: num(c.paidUpPaise),
    issueDate: ymdOf(c.issueDate),
    pendingAction: pendingActionOf(c),
    pdfStatus: c.pdfStatus,
    createdAt: iso(c.createdAt)!,
    version: Number(c.version),
  }));
}
export async function shareDetailOf(c: ShareCertificate, t?: Transaction): Promise<ShareCertificateDetail> {
  const [view] = await shareViews([c]);
  const refIds = [c.duplicateOfId, c.previousCertificateId, c.supersededById].filter((v): v is number => !!v);
  const refs = refIds.length
    ? new Map(
        (
          await ShareCertificate.findAll({
            where: { id: refIds },
            attributes: ['id', 'certificateNo'],
            transaction: t,
          })
        ).map(r => [Number(r.id), { id: Number(r.id), certificateNo: r.certificateNo ?? null }]),
      )
    : new Map<number, { id: number; certificateNo: string | null }>();
  const ref = (id: number | null | undefined) => (id ? (refs.get(Number(id)) ?? null) : null);
  return {
    ...view!,
    duplicateOf: ref(c.duplicateOfId),
    previousCertificate: ref(c.previousCertificateId),
    supersededBy: ref(c.supersededById),
    duplicateReason: c.duplicateReason ?? null,
    indemnityFileId: c.indemnityFileId ? Number(c.indemnityFileId) : null,
    supersededOn: ymdOf(c.supersededOn),
    transferredOn: ymdOf(c.transferredOn),
    endorsementText: c.endorsementText ?? null,
    cancelledOn: ymdOf(c.cancelledOn),
    cancelReason: c.cancelReason ?? null,
    approvalRequestId: c.approvalRequestId ? Number(c.approvalRequestId) : null,
    decisionNote: c.decisionNote ?? null,
    verifyCode: c.verifyCode ?? null,
    ownershipTransferId: c.ownershipTransferId ? Number(c.ownershipTransferId) : null,
  };
}

// ------------------------------------------------------------------ share certificate PDF (BR-23-38)
/** PDF and QR only with `documents.digital_share_certificates` (else `NOT_APPLICABLE`, pre-printed stationery). */
export const digitalShares = (societyId: number): Promise<boolean> =>
  entitlements.isFeatureOn(societyId, ENT.digitalShareCertificates as never);
/** After commit: `certificates:render-pdf` with `shareCertificateId` (23.2's processor hands it to `registers.renderSharePdf`). */
export function enqueueSharePdf(t: Transaction, c: ShareCertificate): void {
  enqueueAfterCommit(
    t,
    DOCUMENTS_QUEUE,
    JOBS.renderPdf,
    { societyId: Number(c.societyId), shareCertificateId: Number(c.id) },
    { jobId: `${JOB_ID.sharePdf(Number(c.id))}:${c.version}` },
  );
}
export const sha256 = (b: Buffer): string => createHash('sha256').update(b).digest('hex');

/** Raw counts of the unit's ACTIVE entries by class (cease, transfer). */
export async function activeEntriesOf(
  societyId: number,
  unitId: number,
  t: Transaction,
  lock = true,
): Promise<MemberRegisterEntry[]> {
  return MemberRegisterEntry.findAll({
    where: { societyId, unitId, status: 'ACTIVE' },
    order: [['id', 'ASC']],
    transaction: t,
    ...(lock ? { lock: t.LOCK.UPDATE } : {}),
  });
}
/** The unit's live non-duplicate certificate (DRAFT, PENDING_APPROVAL or ISSUED; `uq_sc_live_unit`). */
export async function liveCertificateOf(
  societyId: number,
  unitId: number,
  t?: Transaction,
): Promise<ShareCertificate | null> {
  const rows = await ShareCertificate.findAll({
    where: { societyId, unitId, status: ['DRAFT', 'PENDING_APPROVAL', 'ISSUED'] },
    order: [['id', 'ASC']],
    transaction: t,
    ...(t ? { lock: t.LOCK.UPDATE } : {}),
  });
  return rows.find(c => !(c.certificateType === 'DUPLICATE' && c.status !== 'ISSUED')) ?? null;
}
export { selectRows };
