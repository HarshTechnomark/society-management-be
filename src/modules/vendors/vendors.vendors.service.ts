import { Op, QueryTypes, UniqueConstraintError, type Transaction, type WhereOptions } from 'sequelize';
import { Invitation, Society, Vendor, sequelize } from '../../models';
import type { KycDocument } from '../../models/vendor.model';
import { now } from '../../lib/clock';
import type { Ctx } from '../../types/context';
import {
  AppError,
  ConflictError,
  ForbiddenError,
  UnprocessableError,
  ValidationError,
} from '../../utils/errors';
import {
  assertMakerChecker,
  createInvitation,
  endMember,
  hasPermission,
  members,
  usersWithPermission,
} from '../access-control/access-control.public';
import { revokeInvitationRow } from '../access-control/access-control.invitation-rows';
import { users } from '../auth/auth.public';
import {
  accountNumberHash,
  decryptAccountNumber,
  encryptAccountNumber,
  last4,
} from '../accounts/accounts.bank.crypto';
import { staffHooks } from '../staff/staff.public';
import {
  AUDIT,
  ENTITY,
  ERR,
  LIMITS,
  NOTIFY,
  PERM,
  VENDOR_ROLE_KEY,
  WARN,
  type VendorStatus,
} from './vendors.constants';
import { isValidIfsc, normaliseTaxIds, societyStateCode } from './vendors.gstin';
import { assertTransition } from './vendors.state';
import {
  auditVendors,
  checkVersion,
  invalidState,
  lockRow,
  maskAccount,
  notifyAfterCommit,
  societyIdOf,
  todayOf,
  touchReports,
  userIdOf,
  vendorNotFound,
  vendorsSettings,
  vendorsTx,
} from './vendors.shared';
import type { Paged, Warning } from './vendors.types';
import {
  bankAudit,
  kycFileIds,
  kycFlags,
  openItems,
  relinkFiles,
  sharedVendorCode,
  vendorBlockers,
  vendorDetailDto,
  vendorListItem,
  vsnap,
} from './vendors.vendors.dto';
import type * as v from './vendors.vendors.validation';
import { addDaysYmd } from './vendors.time';

/**
 * Part 21.1: vendors (8.1), bank details (BR-21-6 … 9), KYC (BR-21-11), portal access (BR-21-13) and the two pickers of the README deviations.
 * Writes: `vendorsTx` → vendor row locked → `checkVersion` → write → audit (masked) → after-commit notify / reports touch.
 */

// ------------------------------------------------------------------ helpers
const escLike = (s: string) => s.replace(/[%_\\]/g, m => `\\${m}`);
const bump = (row: Vendor, ctx: Ctx) => {
  row.version += 1;
  row.updatedBy = userIdOf(ctx);
};
const gstinExists = (vendorId: number) =>
  new AppError(409, ERR.vendorGstinExists, 'Another vendor already has this GSTIN', [
    { field: 'gstin', message: 'Already used by another vendor', vendorId },
  ]);

/** BR-21-10: only ACTIVE vendors take new work (`422 VENDOR_BLACKLISTED` / `VENDOR_NOT_ACTIVE`). Used by contracts too. */
export function assertVendorActive(vd: Pick<Vendor, 'status'>): void {
  if (vd.status === 'BLACKLISTED')
    throw new UnprocessableError(ERR.vendorBlacklisted, 'This vendor is blacklisted', [
      { field: 'vendorId', message: 'Blacklisted' },
    ]);
  if (vd.status !== 'ACTIVE')
    throw new UnprocessableError(ERR.vendorNotActive, 'This vendor is not active', [
      { field: 'vendorId', message: 'Not active' },
    ]);
}
/**
 * BR-21-11 at PO submit and contract activation: with `vendors.kycBlockOnExpiry` on → `422 VENDOR_KYC_EXPIRED`; off → the warning to return.
 * Uses the documents (not the stored flag) so a write the same day is exact.
 */
export async function kycExpiryCheck(
  ctx: Ctx,
  vd: Pick<Vendor, 'kycDocuments' | 'vendorCode'>,
): Promise<Warning[]> {
  if (!kycFlags(vd.kycDocuments ?? [], todayOf(ctx)).kycHasExpired) return [];
  const message = `A KYC document of ${vd.vendorCode} has expired`;
  if ((await vendorsSettings(societyIdOf(ctx))).kycBlockOnExpiry)
    throw new UnprocessableError(ERR.vendorKycExpired, message, [
      { field: 'vendorId', message: 'KYC expired' },
    ]);
  return [{ code: WARN.vendorKycExpired, message }];
}

async function assertGstinFree(
  societyId: number,
  gstin: string | null,
  t: Transaction,
  exceptId?: number,
): Promise<void> {
  if (!gstin) return;
  const other = await Vendor.findOne({
    where: { societyId, gstin, ...(exceptId ? { id: { [Op.ne]: exceptId } } : {}) },
    attributes: ['id'],
    transaction: t,
  });
  if (other) throw gstinExists(other.id);
}

/** BR-21-11: links the files of a (new or replaced) KYC list and stores it with the computed flags. */
async function applyKyc(ctx: Ctx, row: Vendor, docs: KycDocument[], t: Transaction): Promise<void> {
  if (docs.length > LIMITS.kycDocsMax)
    throw new ValidationError([{ field: 'kycDocuments', message: `At most ${LIMITS.kycDocsMax} documents` }]);
  await relinkFiles(ctx, 'vendor', row.id, kycFileIds(row.kycDocuments), kycFileIds(docs), t, 'kycDocuments');
  const clean = docs.map(d => ({ docType: d.docType, fileId: d.fileId, validUntil: d.validUntil ?? null }));
  row.kycDocuments = clean;
  row.changed('kycDocuments', true);
  Object.assign(row, kycFlags(clean, todayOf(ctx)));
}

/** BR-21-13: ends portal access (pending invitation revoked, vendor membership ended) in `t`; no-op unless ENABLED. */
async function endPortal(ctx: Ctx, row: Vendor, t: Transaction): Promise<boolean> {
  if (row.portalStatus !== 'ENABLED') return false;
  const reason = 'Vendor access revoked';
  if (row.portalInvitationId) {
    const inv = await Invitation.findOne({
      where: { id: row.portalInvitationId, societyId: row.societyId },
      transaction: t,
      lock: t.LOCK.UPDATE,
    });
    if (inv?.status === 'PENDING') await revokeInvitationRow(ctx, inv, reason, t);
  }
  if (row.portalUserId) {
    const ms = (await members.listForSociety(row.societyId, { userIds: [row.portalUserId] })).filter(
      m => m.roleKey === VENDOR_ROLE_KEY && m.status !== 'ENDED',
    );
    for (const m of ms) await endMember(ctx, m.memberId, reason, t);
  }
  row.portalStatus = 'REVOKED';
  return true;
}

/** Recipients of `vendors.bank_details_changed`: Chairman, Treasurer and holders of `finance.bank.view` (section 10). */
async function bankRecipients(societyId: number): Promise<{ userId: number }[]> {
  const byRole = await members.listForSociety(societyId, {
    roleKeys: ['chairman', 'treasurer'],
    statuses: ['ACTIVE'],
  });
  const ids = new Set<number>([
    ...byRole.map(m => m.userId),
    ...(await usersWithPermission(societyId, PERM.bankView)),
  ]);
  return [...ids].map(userId => ({ userId }));
}

const loadVendor = async (societyId: number, id: number, t?: Transaction): Promise<Vendor> => {
  const row = await Vendor.findOne({ where: { id, societyId }, transaction: t });
  if (!row) throw vendorNotFound();
  return row;
};
const lockVendor = (societyId: number, id: number, t: Transaction, version?: number) =>
  lockRow(Vendor, societyId, id, t, vendorNotFound, version === undefined ? {} : { version });

// ------------------------------------------------------------------ 8.1.1 list and detail
export async function listVendors(ctx: Ctx, q: v.VendorListQuery): Promise<Paged<unknown>> {
  const sid = societyIdOf(ctx);
  const today = todayOf(ctx);
  const and: WhereOptions[] = [{ societyId: sid }];
  and.push({ status: q.status?.length ? { [Op.in]: q.status } : { [Op.ne]: 'INACTIVE' } });
  if (q.category) and.push({ primaryCategory: q.category });
  if (q.bankStatus) and.push({ bankStatus: q.bankStatus });
  if (q.portalStatus) and.push({ portalStatus: q.portalStatus });
  if (q.kycExpiring)
    and.push({
      [Op.or]: [{ kycHasExpired: true }, { kycNextExpiryOn: { [Op.lte]: addDaysYmd(today, 30) } }],
    });
  if (q.q) {
    const like = `%${escLike(q.q)}%`;
    and.push({
      [Op.or]: [
        { legalName: { [Op.like]: like } },
        { tradeName: { [Op.like]: like } },
        { vendorCode: { [Op.like]: like } },
        { gstin: { [Op.like]: like.toUpperCase() } },
      ],
    });
  }
  const sortBy = q.sortBy ?? 'legalName';
  const dir = (
    q.sortOrder ?? (sortBy === 'createdAt' || sortBy === 'ratingAvg' ? 'desc' : 'asc')
  ).toUpperCase();
  const { rows, count } = await Vendor.findAndCountAll({
    where: { [Op.and]: and },
    order: [
      [sortBy, dir],
      ['id', 'ASC'],
    ],
    limit: q.limit,
    offset: (q.page - 1) * q.limit,
  });
  return {
    data: rows.map(r => vendorListItem(r, today)),
    pagination: { page: q.page, limit: q.limit, total: count, totalPages: Math.ceil(count / q.limit) },
  };
}

export async function vendorDetail(ctx: Ctx, id: number): Promise<unknown> {
  return vendorDetailDto(await loadVendor(societyIdOf(ctx), id), todayOf(ctx));
}

// ------------------------------------------------------------------ 8.1.2 create
/** BR-21-1: `MAX(codeSeq) + 1` over every vendor of the society (deleted included), read FOR UPDATE. */
async function nextCodeSeq(societyId: number, t: Transaction): Promise<number> {
  const [r] = await sequelize.query<{ m: number | string | null }>(
    'SELECT MAX(codeSeq) AS m FROM vendors WHERE societyId = :s FOR UPDATE',
    { replacements: { s: societyId }, type: QueryTypes.SELECT, transaction: t },
  );
  return Number(r?.m ?? 0) + 1;
}
/** `VEN-` + 4 digits (more digits above 9999). */
export const vendorCodeOf = (seq: number): string => `VEN-${String(seq).padStart(4, '0')}`;

const uniqueName = (err: UniqueConstraintError) =>
  `${err.message} ${JSON.stringify(err.fields ?? {})} ${(err.parent as { sqlMessage?: string } | undefined)?.sqlMessage ?? ''}`;
const isGstinClash = (err: unknown) =>
  err instanceof UniqueConstraintError && /uq_vendors_gstin|gstinKey/.test(uniqueName(err));

export async function createVendor(ctx: Ctx, input: v.VendorCreateInput): Promise<unknown> {
  const sid = societyIdOf(ctx);
  const ids = normaliseTaxIds(input);
  for (let attempt = 0; ; attempt++) {
    try {
      return await vendorsTx(async t => {
        await assertGstinFree(sid, ids.gstin, t);
        const seq = await nextCodeSeq(sid, t);
        const row = Vendor.build({
          societyId: sid,
          codeSeq: seq,
          vendorCode: vendorCodeOf(seq),
          legalName: input.legalName,
          tradeName: input.tradeName ?? null,
          entityType: input.entityType,
          primaryCategory: input.primaryCategory,
          otherCategories: input.otherCategories.length ? input.otherCategories : null,
          gstRegistrationType: input.gstRegistrationType,
          gstin: ids.gstin,
          pan: ids.pan,
          msmeUdyamNo: input.msmeUdyamNo ?? null,
          contactName: input.contactName,
          mobile: input.mobile,
          altMobile: input.altMobile ?? null,
          email: input.email ?? null,
          addressLine1: input.addressLine1 ?? null,
          addressLine2: input.addressLine2 ?? null,
          city: input.city ?? null,
          stateCode: ids.stateCode,
          pincode: input.pincode ?? null,
          defaultTdsSection: input.defaultTdsSection,
          defaultTdsRatePct: input.defaultTdsRatePct ?? null,
          paymentTermsDays: input.paymentTermsDays,
          notes: input.notes ?? null,
          kycDocuments: [],
          createdBy: userIdOf(ctx),
          updatedBy: userIdOf(ctx),
        });
        await row.save({ transaction: t });
        if (input.kycDocuments.length) {
          await applyKyc(ctx, row, input.kycDocuments, t);
          await row.save({ transaction: t });
        }
        await auditVendors(ctx, t, {
          action: AUDIT.vendorCreated,
          entityType: ENTITY.vendor,
          entityId: row.id,
          entityLabel: row.vendorCode,
          after: vsnap(row),
        });
        touchReports(t, sid);
        return { ...(await vendorDetailDto(row, todayOf(ctx), t)), warnings: [] as Warning[] };
      });
    } catch (err) {
      if (isGstinClash(err)) {
        const other = await Vendor.findOne({
          where: { societyId: sid, gstin: ids.gstin },
          attributes: ['id'],
        });
        throw gstinExists(other?.id ?? 0);
      }
      // BR-21-1 / 14: a concurrent create took the same number; retry once with the next one
      if (attempt >= 1 || !(err instanceof UniqueConstraintError) || !/uq_vendors_code/.test(uniqueName(err)))
        throw err;
    }
  }
}

// ------------------------------------------------------------------ 8.1.3 patch
const TAX_KEYS = ['gstRegistrationType', 'gstin', 'pan', 'stateCode'] as const;
export async function patchVendor(ctx: Ctx, id: number, input: v.VendorPatchInput): Promise<unknown> {
  const sid = societyIdOf(ctx);
  try {
    return await vendorsTx(async t => {
      const row = await lockVendor(sid, id, t, input.version);
      const before = vsnap(row);
      const { version: _v, kycDocuments, ...fields } = input;
      const f = fields as Record<string, unknown>;
      // merged cross-field checks the schema cannot see on a partial body
      const mobile = fields.mobile ?? row.mobile;
      const alt = fields.altMobile !== undefined ? fields.altMobile : row.altMobile;
      if (alt && alt === mobile)
        throw new ValidationError([{ field: 'altMobile', message: 'Must differ from the mobile' }]);
      const primary = fields.primaryCategory ?? row.primaryCategory;
      const others =
        fields.otherCategories !== undefined ? fields.otherCategories : (row.otherCategories ?? []);
      if (others.includes(primary))
        throw new ValidationError([
          { field: 'otherCategories', message: 'Must not repeat the primary category' },
        ]);
      if (TAX_KEYS.some(k => fields[k] !== undefined)) {
        const gstin = fields.gstin !== undefined ? fields.gstin : row.gstin;
        const gstinChanged = fields.gstin !== undefined && fields.gstin !== row.gstin;
        const ids = normaliseTaxIds({
          gstRegistrationType: fields.gstRegistrationType ?? row.gstRegistrationType,
          gstin,
          pan: fields.pan !== undefined ? fields.pan : gstinChanged ? null : row.pan,
          stateCode: fields.stateCode !== undefined ? fields.stateCode : gstin ? null : row.stateCode,
        });
        if (ids.gstin !== row.gstin) await assertGstinFree(sid, ids.gstin, t, row.id);
        Object.assign(f, ids);
      }
      for (const [k, val] of Object.entries(f)) {
        if (val === undefined) continue;
        (row as unknown as Record<string, unknown>)[k] =
          k === 'otherCategories' && Array.isArray(val) && !val.length ? null : val;
      }
      if (kycDocuments !== undefined) await applyKyc(ctx, row, kycDocuments, t);
      const changed = (row.changed() || []) as string[];
      if (changed.length) {
        bump(row, ctx);
        await row.save({ transaction: t });
        const after = vsnap(row);
        const pick = (s: Record<string, unknown> | null) =>
          Object.fromEntries(changed.filter(k => s && k in s).map(k => [k, s![k]]));
        await auditVendors(ctx, t, {
          action: AUDIT.vendorUpdated,
          entityType: ENTITY.vendor,
          entityId: row.id,
          entityLabel: row.vendorCode,
          before: pick(before),
          after: pick(after),
        });
        touchReports(t, sid);
      }
      return { ...(await vendorDetailDto(row, todayOf(ctx), t)), warnings: [] as Warning[] };
    });
  } catch (err) {
    if (isGstinClash(err)) {
      const other = await Vendor.findOne({
        where: { societyId: sid, gstin: input.gstin ?? '', id: { [Op.ne]: id } },
        attributes: ['id'],
      });
      throw gstinExists(other?.id ?? 0);
    }
    throw err;
  }
}

// ------------------------------------------------------------------ 8.1.4 delete
export async function deleteVendor(ctx: Ctx, id: number, version: number): Promise<void> {
  const sid = societyIdOf(ctx);
  await vendorsTx(async t => {
    const row = await lockVendor(sid, id, t, version);
    if (row.portalStatus === 'ENABLED')
      throw new ConflictError(ERR.portalAccessActive, 'Revoke the vendor portal access first');
    const blockers = await vendorBlockers(sid, id, t);
    if (blockers.length)
      throw new AppError(409, ERR.vendorInUse, 'This vendor is still used by open records', blockers);
    const before = vsnap(row);
    bump(row, ctx);
    // the unique key (societyId, portalUserId) also covers deleted rows: free the login for another vendor
    row.portalUserId = null;
    await row.save({ transaction: t });
    await row.destroy({ transaction: t });
    await auditVendors(ctx, t, {
      action: AUDIT.vendorDeleted,
      entityType: ENTITY.vendor,
      entityId: row.id,
      entityLabel: row.vendorCode,
      before,
    });
    touchReports(t, sid);
  });
}

// ------------------------------------------------------------------ 8.1.5 status
export async function changeVendorStatus(ctx: Ctx, id: number, input: v.VendorStatusInput): Promise<unknown> {
  const sid = societyIdOf(ctx);
  const today = todayOf(ctx);
  return vendorsTx(async t => {
    const row = await lockVendor(sid, id, t, input.version);
    const from = row.status;
    const to: VendorStatus = input.status;
    if (from === to) throw invalidState(`The vendor is already ${to}`);
    assertTransition('vendor', from, to);
    if (to === 'BLACKLISTED' && input.blacklistedUntil && input.blacklistedUntil <= today)
      throw new ValidationError([{ field: 'blacklistedUntil', message: 'Must be after today' }]);
    const before = {
      status: row.status,
      blacklistedUntil: row.blacklistedUntil,
      portalStatus: row.portalStatus,
    };
    row.status = to;
    row.statusReason = input.reason;
    row.statusChangedAt = now();
    row.blacklistedUntil = to === 'BLACKLISTED' ? (input.blacklistedUntil ?? null) : null;
    if (to === 'BLACKLISTED' || to === 'INACTIVE') await endPortal(ctx, row, t);
    bump(row, ctx);
    await row.save({ transaction: t });
    // BR-21-10: module 20 suspends the agency's staff in this transaction
    if (to === 'SUSPENDED' || to === 'BLACKLISTED') await staffHooks.onVendorBlocked(t, sid, row.id);
    await auditVendors(ctx, t, {
      action: AUDIT.vendorStatusChanged,
      entityType: ENTITY.vendor,
      entityId: row.id,
      entityLabel: row.vendorCode,
      before,
      after: { status: row.status, blacklistedUntil: row.blacklistedUntil, portalStatus: row.portalStatus },
      reason: input.reason,
    });
    touchReports(t, sid);
    return {
      id: row.id,
      status: row.status,
      statusReason: row.statusReason,
      blacklistedUntil: row.blacklistedUntil ?? null,
      portalStatus: row.portalStatus,
      version: row.version,
      warnings: [] as Warning[],
      openItems: await openItems(sid, row.id, t),
    };
  });
}

// ------------------------------------------------------------------ 8.1.6 – 8.1.8 bank details
export async function proposeBankDetails(ctx: Ctx, id: number, input: v.BankDetailsInput): Promise<unknown> {
  const sid = societyIdOf(ctx);
  if (!isValidIfsc(input.ifsc))
    throw new AppError(400, ERR.invalidIfsc, 'IFSC is not valid', [
      { field: 'ifsc', message: 'Use the 11-character IFSC' },
    ]);
  return vendorsTx(async t => {
    const row = await lockVendor(sid, id, t, input.version);
    const hash = accountNumberHash(input.ifsc, input.accountNumber);
    if (row.bankAccountHash && row.bankAccountHash === hash)
      throw new ConflictError(ERR.bankDetailsUnchanged, 'These are already the verified bank details');
    const before = bankAudit(row);
    if (input.cancelledChequeFileId) {
      const docs = row.kycDocuments ?? [];
      if (!docs.some(d => d.fileId === input.cancelledChequeFileId))
        await applyKyc(
          ctx,
          row,
          [...docs, { docType: 'CANCELLED_CHEQUE', fileId: input.cancelledChequeFileId, validUntil: null }],
          t,
        );
    }
    Object.assign(row, {
      bankStatus: 'PENDING_VERIFICATION',
      pendingBankAccountHolder: input.accountHolder,
      pendingBankIfsc: input.ifsc,
      pendingBankAccountNumberEnc: encryptAccountNumber(sid, input.accountNumber),
      pendingBankAccountLast4: last4(input.accountNumber),
      pendingBankAccountHash: hash,
      pendingBankRequestedBy: userIdOf(ctx),
      pendingBankRequestedAt: now(),
    });
    bump(row, ctx);
    await row.save({ transaction: t });
    const shared = await sharedVendorCode(sid, row.id, hash, t);
    const warnings: Warning[] = shared
      ? [
          {
            code: WARN.bankAccountShared,
            message: `The same account is on vendor ${shared}`,
            vendorCode: shared,
          },
        ]
      : [];
    await auditVendors(ctx, t, {
      action: AUDIT.bankChanged,
      entityType: ENTITY.vendor,
      entityId: row.id,
      entityLabel: row.vendorCode,
      before,
      after: bankAudit(row),
    });
    notifyAfterCommit(
      t,
      NOTIFY.bankChanged,
      await bankRecipients(sid),
      {
        vendorName: row.tradeName || row.legalName,
        vendorCode: row.vendorCode,
        maskedAccount: maskAccount(row.pendingBankAccountLast4),
        requestedBy: ctx.user?.name ?? '',
      },
      { societyId: sid, sourceType: ENTITY.vendor, sourceId: row.id },
    );
    touchReports(t, sid);
    return {
      id: row.id,
      bankStatus: row.bankStatus,
      bankMasked: maskAccount(row.bankAccountLast4),
      pendingBank: {
        holder: input.accountHolder,
        ifsc: input.ifsc,
        masked: maskAccount(row.pendingBankAccountLast4),
      },
      warnings,
      version: row.version,
    };
  });
}

const needBankView = (ctx: Ctx) => {
  if (!hasPermission(ctx, PERM.bankView))
    throw new ForbiddenError(ERR.permissionDenied, 'You need permission to view bank details');
};

export async function verifyBankDetails(ctx: Ctx, id: number, input: v.BankVerifyInput): Promise<unknown> {
  needBankView(ctx);
  const sid = societyIdOf(ctx);
  return vendorsTx(async t => {
    const row = await Vendor.scope('withBankSecret').findOne({
      where: { id, societyId: sid },
      transaction: t,
      lock: t.LOCK.UPDATE,
    });
    if (!row) throw vendorNotFound();
    checkVersion(row, input.version);
    if (row.bankStatus !== 'PENDING_VERIFICATION' || !row.pendingBankIfsc)
      throw invalidState('There is no bank change waiting for verification');
    const maker = row.pendingBankRequestedBy;
    if (maker) assertMakerChecker(ctx, maker);
    const before = bankAudit(row);
    const approve = input.decision === 'APPROVE';
    if (approve) {
      Object.assign(row, {
        bankAccountHolder: row.pendingBankAccountHolder,
        bankIfsc: row.pendingBankIfsc,
        bankAccountNumberEnc: row.pendingBankAccountNumberEnc,
        bankAccountLast4: row.pendingBankAccountLast4,
        bankAccountHash: row.pendingBankAccountHash,
        bankVerifiedBy: userIdOf(ctx),
        bankVerifiedAt: now(),
        bankStatus: 'VERIFIED',
      });
    } else row.bankStatus = row.bankAccountHash ? 'VERIFIED' : 'NONE';
    Object.assign(row, {
      pendingBankAccountHolder: null,
      pendingBankIfsc: null,
      pendingBankAccountNumberEnc: null,
      pendingBankAccountLast4: null,
      pendingBankAccountHash: null,
      pendingBankRequestedBy: null,
      pendingBankRequestedAt: null,
    });
    bump(row, ctx);
    await row.save({ transaction: t });
    await auditVendors(ctx, t, {
      action: approve ? AUDIT.bankVerified : AUDIT.bankRejected,
      entityType: ENTITY.vendor,
      entityId: row.id,
      entityLabel: row.vendorCode,
      before,
      after: bankAudit(row),
      reason: input.reason ?? null,
    });
    if (maker)
      notifyAfterCommit(
        t,
        NOTIFY.bankDecided,
        [{ userId: maker }],
        {
          vendorName: row.tradeName || row.legalName,
          decision: approve ? 'verified' : 'rejected',
          reason: input.reason ?? '',
        },
        { societyId: sid, sourceType: ENTITY.vendor, sourceId: row.id },
      );
    touchReports(t, sid);
    return {
      id: row.id,
      bankStatus: row.bankStatus,
      bankMasked: maskAccount(row.bankAccountLast4),
      bankIfsc: row.bankIfsc ?? null,
      bankAccountHolder: row.bankAccountHolder ?? null,
      pendingBank: null,
      version: row.version,
    };
  });
}

export async function revealBankDetails(
  ctx: Ctx,
  id: number,
): Promise<{ accountNumber: string; ifsc: string; accountHolder: string }> {
  needBankView(ctx);
  const sid = societyIdOf(ctx);
  return vendorsTx(async t => {
    const row = await Vendor.scope('withBankSecret').findOne({
      where: { id, societyId: sid },
      transaction: t,
    });
    if (!row) throw vendorNotFound();
    if (!row.bankAccountNumberEnc || !row.bankIfsc)
      throw invalidState('This vendor has no verified bank details');
    const accountNumber = decryptAccountNumber(sid, row.bankAccountNumberEnc);
    await auditVendors(ctx, t, {
      action: AUDIT.bankRevealed,
      entityType: ENTITY.vendor,
      entityId: row.id,
      entityLabel: row.vendorCode,
      after: { bankMasked: maskAccount(row.bankAccountLast4) },
    });
    return { accountNumber, ifsc: row.bankIfsc, accountHolder: row.bankAccountHolder ?? '' };
  });
}

// ------------------------------------------------------------------ 8.1.9 portal
export async function invitePortal(ctx: Ctx, id: number, version: number): Promise<unknown> {
  const sid = societyIdOf(ctx);
  return vendorsTx(async t => {
    const row = await lockVendor(sid, id, t, version);
    if (row.portalStatus === 'ENABLED')
      throw new ConflictError(ERR.portalAlreadyEnabled, 'Portal access is already enabled');
    assertVendorActive(row);
    // the person's login (module 02 creates an INVITED user when new; `createInvitation` reuses it)
    const { userId } = await users.ensureInvitedUser(
      ctx,
      { mobile: row.mobile, name: row.contactName, ...(row.email ? { email: row.email } : {}) },
      t,
    );
    const other = await Vendor.findOne({
      where: { societyId: sid, portalUserId: userId, id: { [Op.ne]: row.id } },
      attributes: ['id', 'vendorCode'],
      paranoid: false,
      transaction: t,
    });
    if (other)
      throw new ConflictError(ERR.portalUserInUse, `This person is the portal user of ${other.vendorCode}`);
    const inv = await createInvitation(
      ctx,
      {
        societyId: sid,
        name: row.contactName,
        mobile: row.mobile,
        ...(row.email ? { email: row.email } : {}),
        roleKey: VENDOR_ROLE_KEY,
        locationLabel: `Vendor · ${row.vendorCode}`,
      },
      t,
    );
    row.portalUserId = userId;
    row.portalInvitationId = inv.id!;
    row.portalStatus = 'ENABLED';
    bump(row, ctx);
    await row.save({ transaction: t });
    await auditVendors(ctx, t, {
      action: AUDIT.portalInvited,
      entityType: ENTITY.vendor,
      entityId: row.id,
      entityLabel: row.vendorCode,
      after: { portalStatus: 'ENABLED', portalUserId: userId, invitationId: inv.id },
    });
    return {
      vendorId: row.id,
      invitationId: inv.id!,
      portalStatus: 'ENABLED' as const,
      version: row.version,
    };
  });
}

export async function revokePortal(
  ctx: Ctx,
  id: number,
  input: { reason: string; version: number },
): Promise<unknown> {
  const sid = societyIdOf(ctx);
  return vendorsTx(async t => {
    const row = await lockVendor(sid, id, t, input.version);
    if (row.portalStatus !== 'ENABLED') throw invalidState('Portal access is not enabled');
    await endPortal(ctx, row, t);
    bump(row, ctx);
    await row.save({ transaction: t });
    await auditVendors(ctx, t, {
      action: AUDIT.portalRevoked,
      entityType: ENTITY.vendor,
      entityId: row.id,
      entityLabel: row.vendorCode,
      before: { portalStatus: 'ENABLED' },
      after: { portalStatus: 'REVOKED' },
      reason: input.reason,
    });
    return { vendorId: row.id, portalStatus: 'REVOKED' as const, version: row.version };
  });
}

// ------------------------------------------------------------------ README deviations D1 and D2
/** D1: the vendor picker (never bank numbers, PAN, mobile or KYC data). */
export async function vendorOptions(ctx: Ctx, q: v.VendorOptionsQuery): Promise<unknown[]> {
  const and: WhereOptions[] = [{ societyId: societyIdOf(ctx) }];
  if (!q.includeInactive) and.push({ status: 'ACTIVE' });
  if (q.q) {
    const like = `%${escLike(q.q)}%`;
    and.push({
      [Op.or]: [
        { legalName: { [Op.like]: like } },
        { tradeName: { [Op.like]: like } },
        { vendorCode: { [Op.like]: like } },
      ],
    });
  }
  const rows = await Vendor.findAll({
    where: { [Op.and]: and },
    attributes: [
      'id',
      'vendorCode',
      'legalName',
      'tradeName',
      'status',
      'stateCode',
      'gstRegistrationType',
      'defaultTdsSection',
      'defaultTdsRatePct',
      'paymentTermsDays',
      'bankStatus',
    ],
    order: [
      ['legalName', 'ASC'],
      ['id', 'ASC'],
    ],
    limit: q.limit,
  });
  return rows.map(r => ({
    id: r.id,
    vendorCode: r.vendorCode,
    legalName: r.legalName,
    tradeName: r.tradeName ?? null,
    status: r.status,
    stateCode: r.stateCode,
    gstRegistrationType: r.gstRegistrationType,
    defaultTdsSection: r.defaultTdsSection,
    defaultTdsRatePct: r.defaultTdsRatePct ?? null,
    paymentTermsDays: r.paymentTermsDays,
    bankStatus: r.bankStatus,
  }));
}

/** D2: the society GST state and the client settings of the PO, bill and reading editors. */
export async function vendorsMeta(ctx: Ctx): Promise<unknown> {
  const sid = societyIdOf(ctx);
  const s = await Society.findByPk(sid, { attributes: ['gstin', 'state'] });
  const st = await vendorsSettings(sid);
  return {
    societyStateCode: s ? societyStateCode({ gstin: s.gstin, state: s.state }) : null,
    societyGstin: s?.gstin ?? null,
    settings: {
      minQuotations: st.minQuotations,
      quotationsRequiredAbovePaise: st.quotationsRequiredAbovePaise,
      billVarianceTolerancePct: st.billVarianceTolerancePct,
      billVarianceToleranceMaxPaise: st.billVarianceToleranceMaxPaise,
      workOrderSignOffRequired: st.workOrderSignOffRequired,
      readingPhotoRequired: st.readingPhotoRequired,
      highConsumptionFactor: st.highConsumptionFactor,
      kycBlockOnExpiry: st.kycBlockOnExpiry,
      gstInputClaimable: st.gstInputClaimable,
    },
  };
}
