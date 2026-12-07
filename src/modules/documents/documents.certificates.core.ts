import { Op, type Transaction } from 'sequelize';
import { now } from '../../lib/clock';
import { enqueueAfterCommit } from '../../lib/queue';
import {
  ApprovalRequest,
  AuditLog,
  Building,
  CertificateRequest,
  Invoice,
  MemberRegisterEntry,
  Resident,
  Role,
  ShareCertificate,
  SocietyMember,
  Tenancy,
  Unit,
  UnitResident,
  User,
} from '../../models';
import type { Ctx } from '../../types/context';
import { AppError, ValidationError } from '../../utils/errors';
import { request as approvalRequest } from '../approvals/approvals.public';
import { invoices, unitLedger } from '../billing/billing.public';
import { startOfLocalDay } from '../vendors/vendors.time';
import { addDays, daysBetween, newVerifyCode } from './documents.calc';
import {
  APPROVAL_TYPE,
  CERTIFICATE_TYPE_LABEL,
  DOCUMENTS_QUEUE,
  ENTITY,
  ERR,
  JOB_ID,
  JOBS,
  MEMBER_ENTRY_CERTIFICATE_TYPES,
  NOTIFY,
  OPEN_REQUEST_STATUSES,
  OWNER_ONLY_CERTIFICATE_TYPES,
  PERM,
  ROOM,
  RT,
  type CertificateType,
  type CertificateTypeConfig,
  type DuesPolicy,
  type RequesterRole,
} from './documents.constants';
import {
  emitAfterCommit,
  notifyAfterCommit,
  societyIdOf,
  todayOf,
  tzOf,
  unprocessable,
} from './documents.shared';
import type {
  CertificateRequestDetail,
  CertificateRequestItem,
  ResidentCertificateRequestDetail,
  ResidentCertificateRequestItem,
} from './documents.types';

/**
 * Part 23.2 helpers shared by the routes service, the module 14 decision seam and the jobs: eligibility (BR-23-17), dues (BR-23-19),
 * approval entry (BR-23-22), refunds (BR-23-27), views (README 3.2), notifications and realtime (section 10, 9.4).
 */

/** 23.2 addition to 9.3 (README section 3.2): the fee was paid and the request moved to approval (the timeline needs a row). */
export const CERT_AUDIT = { feePaid: 'documents.certificate_request.fee_paid' } as const;

// ------------------------------------------------------------------ small helpers
export const iso = (d: Date | string | null | undefined): string | null =>
  d ? new Date(d).toISOString() : null;
export const rupees = (paise: number): string =>
  `₹${(paise / 100).toLocaleString('en-IN', { maximumFractionDigits: 2 })}`;
export const typeLabel = (t: CertificateType): string => CERTIFICATE_TYPE_LABEL[t];
export const isOpen = (s: string): boolean => (OPEN_REQUEST_STATUSES as readonly string[]).includes(s);
/** NO_DUES is always REQUIRE_CLEAR (BR-23-17). */
export const policyOf = (type: CertificateType, cfg: CertificateTypeConfig): DuesPolicy =>
  type === 'NO_DUES' ? 'REQUIRE_CLEAR' : cfg.duesPolicy;
export const requestNotFound = (): AppError =>
  new AppError(404, ERR.notFound, 'Certificate request not found');

/** A context with the society but no user: module 14 records resident-initiated requests as the system (BR-23-22). */
export const systemOf = (ctx: Ctx): Ctx => ({
  requestId: ctx.requestId,
  ip: ctx.ip,
  userAgent: ctx.userAgent,
  society: ctx.society,
  permissions: new Set(),
  unitIds: [],
  unitLinks: [],
  actorRoleKey: 'system',
});

export async function unitLabelOf(unitId: number, t?: Transaction): Promise<string> {
  return (await Unit.findByPk(unitId, { attributes: ['label'], transaction: t }))?.label ?? `Unit ${unitId}`;
}
export async function unitLabels(ids: number[]): Promise<Map<number, string>> {
  if (!ids.length) return new Map();
  const rows = await Unit.findAll({ where: { id: [...new Set(ids)] }, attributes: ['id', 'label'] });
  return new Map(rows.map(u => [Number(u.id), u.label]));
}
export async function buildingOf(unitId: number): Promise<string | null> {
  const u = await Unit.findByPk(unitId, { attributes: ['buildingId'] });
  if (!u) return null;
  return (await Building.findByPk(u.buildingId, { attributes: ['name'] }))?.name ?? null;
}
export async function residentNames(ids: number[]): Promise<Map<number, string>> {
  if (!ids.length) return new Map();
  const rows = await Resident.findAll({
    where: { id: [...new Set(ids)] },
    attributes: ['id', 'name'],
    paranoid: false,
  });
  return new Map(rows.map(r => [Number(r.id), r.name]));
}
/** The caller's resident row in the active society (resident app). */
export async function myResident(ctx: Ctx): Promise<Resident | null> {
  if (!ctx.user) return null;
  return Resident.findOne({ where: { societyId: societyIdOf(ctx), userId: ctx.user.id } });
}

// ------------------------------------------------------------------ unit links (module 09)
const activeLinkWhere = (today: string) => ({
  fromDate: { [Op.lte]: today },
  [Op.or]: [{ toDate: null }, { toDate: { [Op.gte]: today } }],
});
export async function activeLinks(
  societyId: number,
  unitId: number,
  residentId: number,
  today: string,
  t?: Transaction,
): Promise<UnitResident[]> {
  return UnitResident.findAll({
    where: { societyId, unitId, residentId, ...activeLinkWhere(today) } as never,
    transaction: t,
  });
}
/** Active OWNER / CO_OWNER residents of a unit (primary first). */
export async function ownersOf(
  societyId: number,
  unitId: number,
  today: string,
  t?: Transaction,
): Promise<{ residentId: number; name: string; isPrimary: boolean }[]> {
  const links = await UnitResident.findAll({
    where: { societyId, unitId, relation: ['OWNER', 'CO_OWNER'], ...activeLinkWhere(today) } as never,
    order: [
      ['isPrimary', 'DESC'],
      ['id', 'ASC'],
    ],
    transaction: t,
  });
  const names = await residentNames(links.map(l => l.residentId));
  const seen = new Set<number>();
  return links
    .filter(l => !seen.has(l.residentId) && seen.add(l.residentId))
    .map(l => ({ residentId: l.residentId, name: names.get(l.residentId) ?? '', isPrimary: !!l.isPrimary }));
}
/** Unit ids where the resident is an active owner or co-owner. */
export async function ownedUnitIds(societyId: number, residentId: number, today: string): Promise<number[]> {
  const rows = await UnitResident.findAll({
    where: { societyId, residentId, relation: ['OWNER', 'CO_OWNER'], ...activeLinkWhere(today) } as never,
    attributes: ['unitId'],
  });
  return [...new Set(rows.map(r => Number(r.unitId)))];
}

// ------------------------------------------------------------------ eligibility (BR-23-17)
export type Eligibility = { ok: true; role: RequesterRole } | { ok: false; code: string; message: string };
const notAllowed = (message: string): Eligibility => ({
  ok: false,
  code: ERR.certificateNotAllowed,
  message,
});

export async function eligibility(
  societyId: number,
  unitId: number,
  residentId: number,
  type: CertificateType,
  cfg: CertificateTypeConfig,
  today: string,
  t?: Transaction,
): Promise<Eligibility> {
  const links = await activeLinks(societyId, unitId, residentId, today, t);
  let role: RequesterRole | null = null;
  if (links.some(l => l.relation === 'OWNER' || l.relation === 'CO_OWNER')) role = 'OWNER';
  else if (links.some(l => l.relation === 'TENANT')) {
    const tenantTypeOk = cfg.requesters === 'OWNER_OR_TENANT' && !OWNER_ONLY_CERTIFICATE_TYPES.includes(type);
    if (!tenantTypeOk) return notAllowed('Only an owner of the flat can request this certificate');
    const live = await Tenancy.findOne({
      where: {
        societyId,
        unitId,
        tenantResidentId: residentId,
        status: ['APPROVED', 'ACTIVE', 'EXPIRED_OVERSTAY'],
      },
      transaction: t,
    });
    if (!live) return notAllowed('The tenancy of this flat is not active');
    role = 'TENANT';
  }
  if (!role) return notAllowed('Only an owner or a tenant of the flat can request this certificate');
  if (MEMBER_ENTRY_CERTIFICATE_TYPES.includes(type)) {
    const entry = await MemberRegisterEntry.findOne({
      where: { societyId, unitId, residentId, status: 'ACTIVE' },
      transaction: t,
    });
    if (!entry)
      return {
        ok: false,
        code: ERR.memberEntryRequired,
        message: 'An active entry in the register of members is needed for this certificate',
      };
  }
  return { ok: true, role };
}

// ------------------------------------------------------------------ details rules that need today (8.5)
export function checkDetailsDates(
  type: CertificateType,
  details: Record<string, unknown>,
  today: string,
): Record<string, unknown> {
  const bad = (field: string, message: string) =>
    new ValidationError([{ field: `details.${field}`, message }]);
  if (type === 'NOC_SALE' && typeof details.expectedSaleDate === 'string' && details.expectedSaleDate < today)
    throw bad('expectedSaleDate', 'The sale date must be today or later');
  if (type === 'NOC_RENT') {
    const start = String(details.startDate);
    const end = String(details.endDate);
    const [y, m, d] = start.split('-').map(Number) as [number, number, number];
    const limitMonth = new Date(Date.UTC(y, m - 1 + 36, 1));
    const last = new Date(
      Date.UTC(limitMonth.getUTCFullYear(), limitMonth.getUTCMonth() + 1, 0),
    ).getUTCDate();
    const limit = `${limitMonth.getUTCFullYear()}-${String(limitMonth.getUTCMonth() + 1).padStart(2, '0')}-${String(Math.min(d, last)).padStart(2, '0')}`;
    if (end > limit) throw bad('endDate', 'The licence can run for at most 36 months');
  }
  if (type === 'NO_DUES') {
    const asOn = typeof details.asOnDate === 'string' ? details.asOnDate : today;
    if (asOn > today) throw bad('asOnDate', 'The date cannot be in the future');
    if (daysBetween(asOn, today) > 31) throw bad('asOnDate', 'The date can be at most 31 days old');
    return { ...details, asOnDate: asOn };
  }
  return details;
}

// ------------------------------------------------------------------ dues (BR-23-19)
export const balanceOf = (societyId: number, unitId: number, t?: Transaction): Promise<number> =>
  (unitLedger.balance as (s: number, u: number, t?: Transaction) => Promise<number>)(societyId, unitId, t);
export function assertClear(balance: number): void {
  if (balance > 0)
    throw unprocessable(
      ERR.certificateBlockedDues,
      'Dues are outstanding on this flat. Clear them before asking for this certificate.',
      'unitId',
      { balancePaise: balance },
    );
}

// ------------------------------------------------------------------ verify code (BR-23-23)
export async function uniqueVerifyCode(t: Transaction): Promise<string> {
  for (let i = 0; i < 10; i++) {
    const code = newVerifyCode();
    const clash =
      (await CertificateRequest.count({ where: { verifyCode: code }, transaction: t })) +
      (await ShareCertificate.count({ where: { verifyCode: code }, transaction: t }));
    if (!clash) return code;
  }
  throw new Error('documents: could not allocate a unique verify code');
}

// ------------------------------------------------------------------ approvals (BR-23-22)
/**
 * The person module 14 records as the maker of a certificate approval, whoever moves the request on later (an admin waiving the fee,
 * the fee-sync job): the admin who raised it (BR-23-31), or for a resident request the requester, so the maker-checker rule keeps
 * them from approving their own certificate. No account → the system.
 */
export async function requesterCtxOf(ctx: Ctx, row: CertificateRequest, t?: Transaction): Promise<Ctx> {
  const raw = row.raisedBy === 'ADMIN' ? (row.createdBy ?? row.requesterUserId) : row.requesterUserId;
  const userId = raw ? Number(raw) : null;
  if (!userId) return systemOf(ctx);
  if (ctx.user?.id === userId && ctx.membership) return ctx;
  const user = await User.findByPk(userId, {
    attributes: ['id', 'name', 'mobile', 'email', 'platformRoleId', 'status'],
    transaction: t,
  });
  if (!user) return systemOf(ctx);
  const member = await SocietyMember.findOne({
    where: { societyId: row.societyId, userId, status: 'ACTIVE' },
    include: [{ model: Role, attributes: ['key', 'scope'] }],
    transaction: t,
  });
  const role = (member as (SocietyMember & { Role?: Role }) | null)?.Role;
  return {
    ...systemOf(ctx),
    user: {
      id: userId,
      name: user.name,
      mobile: user.mobile,
      email: user.email,
      platformRoleId: user.platformRoleId,
      status: user.status,
    },
    ...(member && role
      ? {
          membership: {
            id: Number(member.id),
            roleId: Number(member.roleId),
            roleKey: role.key,
            roleScope: role.scope as NonNullable<Ctx['membership']>['roleScope'],
            status: 'ACTIVE' as const,
            requiresMfa: false,
          },
        }
      : {}),
    actorRoleKey: role?.key ?? (row.raisedBy === 'RESIDENT' ? 'resident' : 'system'),
  };
}

/**
 * Moves a row (already saved as PENDING_APPROVAL) into module 14, submitted as the requester (`requesterCtxOf`). A rule that
 * auto-approves runs the decision seam inside this call.
 */
export async function enterApproval(ctx: Ctx, row: CertificateRequest, t: Transaction): Promise<void> {
  const label = await unitLabelOf(row.unitId, t);
  const asCtx = await requesterCtxOf(ctx, row, t);
  const req = await approvalRequest(
    asCtx,
    {
      type: APPROVAL_TYPE.certificate,
      entityType: ENTITY.certificateRequest,
      entityId: row.id,
      title: `${typeLabel(row.certificateType)} · ${label}`.slice(0, 200),
      payload: {
        certificateType: row.certificateType,
        unitLabel: label,
        raisedBy: row.raisedBy,
        requesterRole: row.requesterRole,
        feePaise: Number(row.feePaise),
      },
      unitId: row.unitId,
      categoryKey: row.certificateType,
    },
    t,
  );
  await CertificateRequest.update(
    { approvalRequestId: Number(req.id) },
    { where: { id: row.id }, transaction: t },
  );
  await row.reload({ transaction: t });
  emitAfterCommit(t, ROOM.societyAdmin(row.societyId), RT.approvalsChanged, {
    type: APPROVAL_TYPE.certificate,
  });
  if (row.status === 'PENDING_APPROVAL')
    notifyAfterCommit(
      t,
      NOTIFY.certificatePendingApproval,
      [{ permission: PERM.certificatesApprove }],
      { ...(await notifyData(row)), link: `/documents/certificates/${row.id}` },
      { societyId: row.societyId },
    );
}

// ------------------------------------------------------------------ refunds (BR-23-27)
/** Unpaid fee invoice → cancelled by source; paid (in part or full) → credited 100 % to the flat's advance. Nothing when cancelled. */
export async function refundFee(
  ctx: Ctx,
  row: CertificateRequest,
  reason: string,
  t: Transaction,
): Promise<void> {
  if (!row.feeInvoiceId) return;
  const inv = await invoices.get(row.societyId, Number(row.feeInvoiceId));
  if (!inv || inv.status === 'CANCELLED') return;
  const ref = { refType: ENTITY.certificateRequest, refId: row.id, reason: reason.slice(0, 300) };
  if (inv.paidPaise > 0)
    await invoices.creditBySource(ctx, Number(row.feeInvoiceId), { ...ref, percent: '100.0000' }, t);
  else await invoices.cancelBySource(ctx, Number(row.feeInvoiceId), ref, t);
}

// ------------------------------------------------------------------ render job
export function enqueuePdf(t: Transaction, row: CertificateRequest): void {
  enqueueAfterCommit(
    t,
    DOCUMENTS_QUEUE,
    JOBS.renderPdf,
    { societyId: row.societyId, requestId: row.id },
    { jobId: `${JOB_ID.certificatePdf(row.id)}:${row.version}` },
  );
}

// ------------------------------------------------------------------ notifications and realtime (section 10, 9.4)
export async function notifyData(row: CertificateRequest): Promise<Record<string, unknown>> {
  return {
    requestId: row.id,
    typeLabel: typeLabel(row.certificateType),
    unitLabel: await unitLabelOf(row.unitId),
    ...(row.certificateNo ? { certificateNo: row.certificateNo } : {}),
  };
}
/** Requester notification (link `/me/certificates/:id`) and the `user:<id>` realtime event. */
export async function toRequester(
  t: Transaction,
  row: CertificateRequest,
  templateKey: string | null,
  extra: Record<string, unknown> = {},
): Promise<void> {
  if (!row.requesterUserId) return;
  emitAfterCommit(t, ROOM.user(Number(row.requesterUserId)), RT.certificateChanged, {
    requestId: row.id,
    status: row.status,
  });
  if (templateKey)
    notifyAfterCommit(
      t,
      templateKey,
      [Number(row.requesterUserId)],
      { ...(await notifyData(row)), ...extra, link: `/me/certificates/${row.id}` },
      { societyId: row.societyId },
    );
}
/** Change-only audit payload (no `details` text, 9.3). */
export const auditAfter = (row: CertificateRequest, extra: Record<string, unknown> = {}) => ({
  status: row.status,
  ...extra,
});
export const bump = (row: CertificateRequest, userId: number | null) => ({
  version: Number(row.version) + 1,
  updatedBy: userId,
});

// ------------------------------------------------------------------ views (README 3.2)
export interface ViewCtx {
  units: Map<number, string>;
  names: Map<number, string>;
  /** Fee invoice id → its module 11 status. */
  invoiceStatus: Map<number, string>;
}
export async function viewCtx(rows: CertificateRequest[]): Promise<ViewCtx> {
  const invoiceIds = [...new Set(rows.map(r => Number(r.feeInvoiceId)).filter(Boolean))];
  const inv = invoiceIds.length
    ? await Invoice.findAll({ where: { id: invoiceIds }, attributes: ['id', 'status'] })
    : [];
  return {
    units: await unitLabels(rows.map(r => r.unitId)),
    names: await residentNames(rows.map(r => r.requesterResidentId)),
    invoiceStatus: new Map(inv.map(i => [Number(i.id), String(i.status)])),
  };
}
export function itemOf(r: CertificateRequest, v: ViewCtx): CertificateRequestItem {
  return {
    id: Number(r.id),
    unitId: Number(r.unitId),
    unitLabel: v.units.get(Number(r.unitId)) ?? '',
    certificateType: r.certificateType,
    typeLabel: typeLabel(r.certificateType),
    status: r.status,
    requesterResidentId: Number(r.requesterResidentId),
    requesterName: v.names.get(Number(r.requesterResidentId)) ?? '',
    requesterRole: r.requesterRole,
    raisedBy: r.raisedBy,
    purposeText: r.purposeText ?? null,
    details: (r.details ?? {}) as Record<string, unknown>,
    duesPolicy: r.duesPolicy,
    duesBalancePaise:
      r.duesBalancePaise === null || r.duesBalancePaise === undefined ? null : Number(r.duesBalancePaise),
    feePaise: Number(r.feePaise),
    feeInvoiceId: r.feeInvoiceId ? Number(r.feeInvoiceId) : null,
    feeInvoiceNo: r.feeInvoiceNo ?? null,
    feeInvoiceStatus: r.feeInvoiceId ? (v.invoiceStatus.get(Number(r.feeInvoiceId)) ?? null) : null,
    feePaidAt: iso(r.feePaidAt),
    certificateNo: r.certificateNo ?? null,
    issuedOn: r.issuedOn ?? null,
    validUntil: r.validUntil ?? null,
    pdfStatus: r.pdfStatus,
    verifyCode: r.verifyCode ?? null,
    shareCertificateId: r.shareCertificateId ? Number(r.shareCertificateId) : null,
    revokedAt: iso(r.revokedAt),
    createdAt: iso(r.createdAt)!,
    version: Number(r.version),
  };
}
export function residentItemOf(r: CertificateRequest, v: ViewCtx): ResidentCertificateRequestItem {
  const { duesBalancePaise: _d, verifyCode: _v, requesterResidentId: _r, ...rest } = itemOf(r, v);
  return rest;
}
/** Status changes from the request's audit rows (no amounts of other flats, no reporter). */
export async function timelineOf(r: CertificateRequest): Promise<CertificateRequestDetail['timeline']> {
  const rows = await AuditLog.findAll({
    where: { societyId: r.societyId, entityType: ENTITY.certificateRequest, entityId: String(r.id) },
    order: [['id', 'ASC']],
  });
  return rows
    .map(a => ({ a, after: (a.after ?? {}) as Record<string, unknown> }))
    .filter(x => typeof x.after.status === 'string')
    .map(x => ({ at: iso(x.a.createdAt)!, status: String(x.after.status), note: x.a.reason ?? null }));
}
export const canDownloadRow = (r: CertificateRequest): boolean =>
  ['ISSUED', 'REVOKED'].includes(r.status) && r.pdfStatus === 'READY' && !!r.pdfFileId;

export async function detailOf(r: CertificateRequest, canCancel: boolean): Promise<CertificateRequestDetail> {
  const v = await viewCtx([r]);
  const approval = r.approvalRequestId
    ? await ApprovalRequest.findByPk(r.approvalRequestId, { attributes: ['id', 'status'] })
    : null;
  return {
    ...itemOf(r, v),
    decisionNote: r.decisionNote ?? null,
    revokeReason: r.revokeReason ?? null,
    feeWaiveReason: r.feeWaiveReason ?? null,
    cancelledAt: iso(r.cancelledAt),
    approval: approval ? { id: Number(approval.id), status: String(approval.status) } : null,
    timeline: await timelineOf(r),
    canCancel: canCancel && isOpen(r.status),
    canDownload: canDownloadRow(r),
  };
}
export async function residentDetailOf(
  r: CertificateRequest,
  canCancel: boolean,
): Promise<ResidentCertificateRequestDetail> {
  const {
    duesBalancePaise: _d,
    verifyCode: _v,
    requesterResidentId: _r,
    ...rest
  } = await detailOf(r, canCancel);
  return rest;
}

// ------------------------------------------------------------------ lists
export const createdRange = (ctx: Ctx, from?: string, to?: string) => {
  const tz = tzOf(ctx);
  const range: Record<symbol, Date> = {};
  if (from) range[Op.gte] = startOfLocalDay(from, tz);
  if (to) range[Op.lt] = startOfLocalDay(addDays(to, 1), tz);
  return Object.getOwnPropertySymbols(range).length ? { createdAt: range } : {};
};
export const pageOf = <T>(data: T[], total: number, page: number, limit: number) => ({
  data,
  pagination: { page, limit, total, totalPages: Math.ceil(total / limit) },
});
export { now, todayOf };
