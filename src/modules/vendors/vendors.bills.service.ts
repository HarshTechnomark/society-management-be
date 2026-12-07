import { Op, UniqueConstraintError, type Transaction, type WhereOptions } from 'sequelize';
import { now } from '../../lib/clock';
import { JournalEntry, PurchaseOrder, User, Vendor, VendorBill, VendorContract } from '../../models';
import type { Ctx } from '../../types/context';
import { ConflictError } from '../../utils/errors';
import { accounts, journal } from '../accounts/accounts.public';
import {
  cancel as cancelApproval,
  lockOpenForEntity,
  publicStatus,
  request,
  resubmit,
} from '../approvals/approvals.public';
import {
  APPROVAL_TYPE,
  AUDIT,
  BILL_EDITABLE,
  ENTITY,
  ERR,
  FILE_PURPOSE,
  LIMITS,
  NOTIFY,
  RT,
  VARIANCE_CATEGORY,
  roomAdmin,
  type BillStatus,
} from './vendors.constants';
import {
  assertInvoiceUnique,
  duplicateInvoice,
  refreshPoBilled,
  resolveBill,
  suggestFor,
  type BillDraft,
  type Resolved,
} from './vendors.bills.rules';
import { vendorsPorts } from './vendors.ports';
import {
  auditVendors,
  billNotFound,
  checkVersion,
  emitAfterCommit,
  invalidState,
  notifyAfterCommit,
  snapshot,
  societyIdOf,
  todayOf,
  touchReports,
  unprocessable,
  userIdOf,
  vendorNotFound,
  vendorsTx,
} from './vendors.shared';
import type { Paged } from './vendors.types';
import type * as v from './vendors.bills.validation';

/**
 * Part 21.3: vendor bills (8.4). Lock order (BR-21-74): module 14 open request → purchase order → bill. Response shapes: README 3.4.
 */
const n = (x: unknown): number => Number(x ?? 0);
const nn = (x: unknown): number | null => (x === null || x === undefined ? null : Number(x));
const iso = (d: Date | string | null | undefined): string | null => (d ? new Date(d).toISOString() : null);
export const vendorRef = (vd: Vendor | null | undefined) =>
  vd
    ? { id: vd.id, vendorCode: vd.vendorCode, legalName: vd.legalName, tradeName: vd.tradeName ?? null }
    : null;
export const vendorName = (vd: { tradeName?: string | null; legalName: string }): string =>
  vd.tradeName ?? vd.legalName;

// ------------------------------------------------------------------ views
const INCLUDE = [
  { model: Vendor, as: 'vendor', paranoid: false },
  { model: PurchaseOrder, as: 'purchaseOrder', attributes: ['id', 'poNumber'] },
];
type BillWithRefs = VendorBill & {
  vendor?: Vendor;
  purchaseOrder?: PurchaseOrder | null;
  contract?: VendorContract | null;
};

function listItem(b: BillWithRefs) {
  return {
    id: b.id,
    billNo: b.billNo ?? null,
    vendor: vendorRef(b.vendor),
    vendorInvoiceNo: b.vendorInvoiceNo,
    billDate: b.billDate,
    dueDate: b.dueDate,
    status: b.status,
    matchStatus: b.matchStatus,
    totalPaise: n(b.totalPaise),
    netPayablePaise: n(b.netPayablePaise),
    paidPaise: n(b.paidPaise),
    outstandingPaise: n(b.netPayablePaise) - n(b.paidPaise),
    purchaseOrder: b.purchaseOrder
      ? { id: b.purchaseOrder.id, poNumber: b.purchaseOrder.poNumber ?? null }
      : null,
  };
}
async function userRef(id: number | null | undefined) {
  if (!id) return null;
  const u = await User.findByPk(id, { attributes: ['id', 'name'] });
  return u ? { id: Number(u.id), name: u.name ?? '' } : null;
}
async function fileRefs(billId: number) {
  const files = vendorsPorts().files;
  const meta = await files.meta(files.list('vendor_bill', billId));
  return Promise.all(
    meta.map(async f => {
      const link = f.status === 'CLEAN' ? await files.downloadUrl(f.id, 15, 'inline') : null;
      return {
        id: f.id,
        name: f.name,
        contentType: f.contentType,
        url: link?.url ?? null,
        expiresAt: iso(link?.expiresAt),
      };
    }),
  );
}
/** Every column (generated ones computed), the refs, payments, files, approval, journal and the TDS breakdown (README 3.4). */
export async function billView(societyId: number, id: number, t?: Transaction) {
  const b = (await VendorBill.findOne({
    where: { id, societyId },
    include: [...INCLUDE, { model: VendorContract, as: 'contract', attributes: ['id', 'title', 'status'] }],
    transaction: t,
  })) as BillWithRefs | null;
  if (!b) throw billNotFound();
  const plain = snapshot(b) as Record<string, unknown>;
  delete plain.vendor;
  delete plain.purchaseOrder;
  delete plain.contract;
  const prior =
    b.vendor && b.tdsSection !== 'NONE'
      ? await suggestFor(
          societyId,
          b.vendor,
          {
            section: b.tdsSection,
            billDate: b.billDate,
            taxablePaise: n(b.taxableValuePaise),
            excludeBillId: b.id,
          },
          t,
        )
      : null;
  const je = b.journalEntryId
    ? await JournalEntry.findByPk(b.journalEntryId, { attributes: ['voucherNo'], transaction: t })
    : null;
  return {
    ...plain,
    ...listItem(b),
    taxableValuePaise: n(b.taxableValuePaise),
    cgstPaise: n(b.cgstPaise),
    sgstPaise: n(b.sgstPaise),
    igstPaise: n(b.igstPaise),
    roundOffPaise: n(b.roundOffPaise),
    claimedGstPaise: n(b.claimedGstPaise),
    tdsSuggestedPaise: n(b.tdsSuggestedPaise),
    tdsPaise: n(b.tdsPaise),
    tdsRatePct: String(b.tdsRatePct),
    billableTaxablePaise: nn(b.billableTaxablePaise),
    contract: b.contract ? { id: b.contract.id, title: b.contract.title, status: b.contract.status } : null,
    payments: (b.payments ?? []).map(p => ({
      expenseId: n(p.expenseId),
      amountPaise: n(p.amountPaise),
      at: p.at,
    })),
    files: await fileRefs(b.id),
    approval: await publicStatus(societyId, APPROVAL_TYPE.bill, b.id),
    journal: je?.voucherNo ? { voucherNo: je.voucherNo } : null,
    tdsBreakdown: {
      section: b.tdsSection,
      ratePct: String(b.tdsRatePct),
      priorTaxablePaise: prior?.priorTaxablePaise ?? 0,
      priorTdsPaise: prior?.priorTdsPaise ?? 0,
      thresholdCrossed: prior?.thresholdCrossed ?? 'NONE',
    },
    createdBy: await userRef(b.createdBy),
    version: b.version,
  };
}

// ------------------------------------------------------------------ 8.4.1
const SORT: Record<string, string> = {
  billDate: 'billDate',
  dueDate: 'dueDate',
  totalPaise: 'totalPaise',
  createdAt: 'createdAt',
};
export async function listBills(ctx: Ctx, q: v.BillListQuery): Promise<Paged<unknown>> {
  const societyId = societyIdOf(ctx);
  const where: Record<string | symbol, unknown> = { societyId };
  if (q.status?.length) where.status = { [Op.in]: q.status };
  if (q.vendorId) where.vendorId = q.vendorId;
  if (q.purchaseOrderId) where.purchaseOrderId = q.purchaseOrderId;
  if (q.matchStatus) where.matchStatus = q.matchStatus;
  if (q.financialYear) where.financialYear = q.financialYear;
  const and: unknown[] = [];
  if (q.dueBefore)
    and.push({ dueDate: { [Op.lte]: q.dueBefore }, status: { [Op.in]: ['APPROVED', 'PARTIALLY_PAID'] } });
  if (q.q)
    and.push({
      [Op.or]: [
        { billNo: { [Op.like]: `%${q.q}%` } },
        { vendorInvoiceNo: { [Op.like]: `%${q.q.toUpperCase()}%` } },
      ],
    });
  if (and.length) where[Op.and] = and;
  const dir = (q.sortOrder ?? 'desc').toUpperCase();
  const { rows, count } = await VendorBill.findAndCountAll({
    where: where as WhereOptions,
    include: INCLUDE,
    order: [
      [SORT[q.sortBy ?? 'billDate']!, dir],
      ['id', dir],
    ],
    limit: q.limit,
    offset: (q.page - 1) * q.limit,
    distinct: true,
  });
  return {
    data: rows.map(r => listItem(r as BillWithRefs)),
    pagination: { page: q.page, limit: q.limit, total: count, totalPages: Math.ceil(count / q.limit) },
  };
}
export async function billDetail(ctx: Ctx, id: number): Promise<unknown> {
  return billView(societyIdOf(ctx), id);
}

// ------------------------------------------------------------------ 8.4.2
export async function previewTds(ctx: Ctx, q: v.TdsPreviewQuery): Promise<unknown> {
  const societyId = societyIdOf(ctx);
  const vendor = await Vendor.findOne({ where: { id: q.vendorId, societyId } });
  if (!vendor) throw vendorNotFound();
  const s = await suggestFor(societyId, vendor, {
    section: q.tdsSection ?? null,
    billDate: q.billDate,
    taxablePaise: q.taxableValuePaise,
    excludeBillId: q.excludeBillId ?? null,
  });
  return {
    section: s.section,
    ratePct: s.ratePct,
    priorTaxablePaise: s.priorTaxablePaise,
    priorTdsPaise: s.priorTdsPaise,
    thresholdCrossed: s.thresholdCrossed,
    suggestedTdsPaise: s.suggestedTdsPaise,
  };
}

// ------------------------------------------------------------------ helpers of the writes
/** BR-21-74: the open module 14 request first, then the PO(s) (the bill's, and a new one on PATCH, by id), then the bill. */
export async function lockBill(
  ctx: Ctx,
  id: number,
  t: Transaction,
  o: { version?: number; extraPoId?: number | null } = {},
) {
  const societyId = societyIdOf(ctx);
  await lockOpenForEntity(societyId, APPROVAL_TYPE.bill, id, t);
  const peek = await VendorBill.findOne({
    where: { id, societyId },
    attributes: ['purchaseOrderId'],
    transaction: t,
  });
  if (!peek) throw billNotFound();
  const poIds = [
    ...new Set([nn(peek.purchaseOrderId), o.extraPoId ?? null].filter((x): x is number => !!x)),
  ].sort((a, b) => a - b);
  const pos: PurchaseOrder[] = [];
  for (const poId of poIds) {
    const po = await PurchaseOrder.findOne({
      where: { id: poId, societyId },
      transaction: t,
      lock: t.LOCK.UPDATE,
    });
    if (po) pos.push(po);
  }
  const bill = await VendorBill.findOne({ where: { id, societyId }, transaction: t, lock: t.LOCK.UPDATE });
  if (!bill) throw billNotFound();
  if (o.version !== undefined) checkVersion(bill, o.version);
  return { bill, pos };
}
const draftOf = (b: VendorBill): BillDraft => ({
  vendorId: b.vendorId,
  purchaseOrderId: nn(b.purchaseOrderId),
  vendorContractId: nn(b.vendorContractId),
  vendorInvoiceNo: b.vendorInvoiceNo,
  billDate: b.billDate,
  dueDate: b.dueDate,
  description: b.description ?? null,
  ledgerAccountCode: b.ledgerAccountCode,
  taxableValuePaise: n(b.taxableValuePaise),
  cgstPaise: n(b.cgstPaise),
  sgstPaise: n(b.sgstPaise),
  igstPaise: n(b.igstPaise),
  roundOffPaise: n(b.roundOffPaise),
  itcEligible: !!b.itcEligible,
  tdsSection: b.tdsSection,
  // an earlier override stays; otherwise the bill follows the (new) suggestion
  tdsPaise: b.tdsOverrideReason ? n(b.tdsPaise) : undefined,
  tdsOverrideReason: b.tdsOverrideReason ?? null,
  varianceReason: b.varianceReason ?? null,
});
export function afterBillWrite(
  t: Transaction,
  societyId: number,
  b: { id: number; status: BillStatus },
): void {
  emitAfterCommit(t, roomAdmin(societyId), RT.billChanged, { id: b.id, status: b.status });
  touchReports(t, societyId);
}
const asUnique = (err: unknown): never => {
  if (err instanceof UniqueConstraintError) throw duplicateInvoice();
  throw err;
};
async function linkFiles(
  ctx: Ctx,
  billId: number,
  fileIds: number[] | undefined,
  t: Transaction,
): Promise<void> {
  if (fileIds === undefined) return;
  const files = vendorsPorts().files;
  const current = files.list('vendor_bill', billId);
  const drop = current.filter(f => !fileIds.includes(f));
  const add = fileIds.filter(f => !current.includes(f));
  if (add.length) await files.link(ctx, add, 'vendor_bill', billId, FILE_PURPOSE.vendorInvoice, t);
  if (drop.length) await files.unlink('vendor_bill', billId, drop);
}
const writeResponse = async (societyId: number, id: number, r: Resolved) => ({
  ...(await billView(societyId, id)),
  match: r.po
    ? {
        billableTaxablePaise: r.values.billableTaxablePaise,
        variancePaise: r.variancePaise,
        tolerancePaise: r.tolerancePaise,
      }
    : null,
  warnings: [],
});

// ------------------------------------------------------------------ 8.4.3
export async function createBill(ctx: Ctx, input: v.BillCreateInput): Promise<unknown> {
  const societyId = societyIdOf(ctx);
  const userId = userIdOf(ctx);
  const { id, r } = await vendorsTx(async t => {
    const poLocked = input.purchaseOrderId
      ? await PurchaseOrder.findOne({
          where: { id: input.purchaseOrderId, societyId },
          transaction: t,
          lock: t.LOCK.UPDATE,
        })
      : null;
    const r = await resolveBill(
      societyId,
      {
        vendorId: input.vendorId,
        purchaseOrderId: input.purchaseOrderId ?? null,
        vendorContractId: input.vendorContractId ?? null,
        vendorInvoiceNo: input.vendorInvoiceNo,
        billDate: input.billDate,
        dueDate: input.dueDate ?? null,
        description: input.description ?? null,
        ledgerAccountCode: input.ledgerAccountCode ?? null,
        taxableValuePaise: input.taxableValuePaise,
        cgstPaise: input.cgstPaise,
        sgstPaise: input.sgstPaise,
        igstPaise: input.igstPaise,
        roundOffPaise: input.roundOffPaise,
        totalPaise: input.totalPaise,
        itcEligible: input.itcEligible,
        tdsSection: input.tdsSection ?? null,
        tdsPaise: input.tdsPaise,
        tdsOverrideReason: input.tdsOverrideReason ?? null,
        varianceReason: input.varianceReason ?? null,
      },
      { billId: null, today: todayOf(ctx), t, poLocked },
    );
    await assertInvoiceUnique(societyId, r.values, null, t);
    const bill = await VendorBill.create(
      { societyId, ...r.values, status: 'DRAFT', createdBy: userId, updatedBy: userId },
      { transaction: t },
    ).catch(asUnique);
    await linkFiles(ctx, bill.id, input.fileIds, t);
    await auditVendors(ctx, t, {
      action: AUDIT.billCreated,
      entityType: ENTITY.bill,
      entityId: bill.id,
      entityLabel: bill.vendorInvoiceNo,
      after: snapshot(bill),
    });
    afterBillWrite(t, societyId, bill);
    return { id: bill.id, r };
  });
  return writeResponse(societyId, id, r);
}

export async function patchBill(ctx: Ctx, id: number, input: v.BillPatchInput): Promise<unknown> {
  const societyId = societyIdOf(ctx);
  const userId = userIdOf(ctx);
  const r = await vendorsTx(async t => {
    const { bill, pos } = await lockBill(ctx, id, t, {
      version: input.version,
      extraPoId: input.purchaseOrderId ?? null,
    });
    if (!(BILL_EDITABLE as readonly string[]).includes(bill.status))
      throw invalidState('This bill can no longer be edited');
    const before = snapshot(bill);
    const base = draftOf(bill);
    const has = (k: keyof v.BillPatchInput) => Object.prototype.hasOwnProperty.call(input, k);
    const draft: BillDraft = {
      ...base,
      purchaseOrderId: has('purchaseOrderId') ? (input.purchaseOrderId ?? null) : base.purchaseOrderId,
      vendorContractId: has('vendorContractId') ? (input.vendorContractId ?? null) : base.vendorContractId,
      vendorInvoiceNo: input.vendorInvoiceNo ?? base.vendorInvoiceNo,
      billDate: input.billDate ?? base.billDate,
      // a new bill date moves the default due date too, unless one is sent
      dueDate: has('dueDate')
        ? (input.dueDate ?? null)
        : input.billDate && input.billDate !== base.billDate
          ? null
          : base.dueDate,
      description: has('description') ? (input.description ?? null) : base.description,
      ledgerAccountCode: has('ledgerAccountCode')
        ? (input.ledgerAccountCode ?? null)
        : base.ledgerAccountCode,
      taxableValuePaise: input.taxableValuePaise ?? base.taxableValuePaise,
      cgstPaise: input.cgstPaise ?? base.cgstPaise,
      sgstPaise: input.sgstPaise ?? base.sgstPaise,
      igstPaise: input.igstPaise ?? base.igstPaise,
      roundOffPaise: input.roundOffPaise ?? base.roundOffPaise,
      totalPaise: input.totalPaise,
      itcEligible: input.itcEligible ?? base.itcEligible,
      tdsSection: input.tdsSection ?? base.tdsSection,
      tdsPaise: has('tdsPaise') ? input.tdsPaise : base.tdsPaise,
      tdsOverrideReason: has('tdsOverrideReason')
        ? (input.tdsOverrideReason ?? null)
        : base.tdsOverrideReason,
      varianceReason: has('varianceReason') ? (input.varianceReason ?? null) : base.varianceReason,
    };
    const poLocked = pos.find(p => p.id === draft.purchaseOrderId) ?? null;
    const r = await resolveBill(societyId, draft, { billId: bill.id, today: todayOf(ctx), t, poLocked });
    await assertInvoiceUnique(societyId, r.values, bill.id, t);
    const oldPo = nn(bill.purchaseOrderId);
    await bill
      .update(
        {
          ...r.values,
          // BR-21-39: editing a REJECTED bill moves it to DRAFT
          status: bill.status === 'REJECTED' ? 'DRAFT' : bill.status,
          version: bill.version + 1,
          updatedBy: userId,
        },
        { transaction: t },
      )
      .catch(asUnique);
    await linkFiles(ctx, bill.id, input.fileIds, t);
    // a CHANGES_REQUESTED bill counts on its PO: keep both POs right when the PO or the taxable value changes
    await refreshPoBilled(societyId, oldPo, t);
    if (oldPo !== r.values.purchaseOrderId) await refreshPoBilled(societyId, r.values.purchaseOrderId, t);
    await auditVendors(ctx, t, {
      action: AUDIT.billUpdated,
      entityType: ENTITY.bill,
      entityId: bill.id,
      entityLabel: bill.vendorInvoiceNo,
      before,
      after: snapshot(bill),
    });
    afterBillWrite(t, societyId, bill);
    return r;
  });
  return writeResponse(societyId, id, r);
}

// ------------------------------------------------------------------ 8.4.4
export async function deleteBill(ctx: Ctx, id: number, version: number): Promise<void> {
  const societyId = societyIdOf(ctx);
  await vendorsTx(async t => {
    const { bill } = await lockBill(ctx, id, t, { version });
    if (!['DRAFT', 'REJECTED'].includes(bill.status) || bill.billNo)
      throw invalidState('Only a draft or rejected bill can be deleted');
    const before = snapshot(bill);
    await bill.destroy({ transaction: t });
    await auditVendors(ctx, t, {
      action: AUDIT.billDeleted,
      entityType: ENTITY.bill,
      entityId: id,
      entityLabel: bill.vendorInvoiceNo,
      before,
    });
    t.afterCommit(() => vendorsPorts().files.unlink('vendor_bill', id));
    touchReports(t, societyId);
  });
}

// ------------------------------------------------------------------ 8.4.5
export async function submitBill(ctx: Ctx, id: number, version: number): Promise<unknown> {
  const societyId = societyIdOf(ctx);
  const userId = userIdOf(ctx);
  await vendorsTx(async t => {
    const { bill, pos } = await lockBill(ctx, id, t, { version });
    if (!['DRAFT', 'CHANGES_REQUESTED'].includes(bill.status))
      throw invalidState('Only a draft bill or one sent back for changes can be submitted');
    const fromStatus = bill.status;
    const before = snapshot(bill);
    // BR-21-40: every rule again, with the TDS the bill carries (a suggestion that moved since the edit needs a reason: TDS_REASON_REQUIRED)
    const draft = { ...draftOf(bill), tdsPaise: n(bill.tdsPaise) };
    const r = await resolveBill(societyId, draft, {
      billId: bill.id,
      today: todayOf(ctx),
      t,
      poLocked: pos[0] ?? null,
    });
    if (vendorsPorts().files.list('vendor_bill', bill.id).length < LIMITS.billFilesMin)
      throw unprocessable(ERR.billCopyRequired, 'Attach a copy of the bill', 'fileIds');
    if (r.values.matchStatus === 'VARIANCE' && !r.values.varianceReason)
      throw unprocessable(
        ERR.billVarianceReasonRequired,
        'Explain why the bill differs from the received value',
        'varianceReason',
      );
    if (await accounts.isDateLocked(societyId, r.values.billDate, t))
      throw new ConflictError(ERR.periodLocked, 'The books are locked for the bill date');
    await bill.update(
      {
        ...r.values,
        status: 'PENDING_APPROVAL',
        decisionReason: null,
        version: bill.version + 1,
        updatedBy: userId,
      },
      { transaction: t },
    );
    await refreshPoBilled(societyId, r.values.purchaseOrderId, t);
    await auditVendors(ctx, t, {
      action: AUDIT.billSubmitted,
      entityType: ENTITY.bill,
      entityId: bill.id,
      entityLabel: bill.vendorInvoiceNo,
      before,
      after: snapshot(bill),
    });
    const title = `${vendorName(r.vendor)} · ${bill.vendorInvoiceNo}`;
    const payload = {
      vendorId: bill.vendorId,
      purchaseOrderId: r.values.purchaseOrderId,
      matchStatus: r.values.matchStatus,
      tdsPaise: r.values.tdsPaise,
      netPayablePaise: r.values.netPayablePaise,
    };
    const categoryKey = r.values.matchStatus === 'VARIANCE' ? VARIANCE_CATEGORY : undefined;
    if (fromStatus === 'CHANGES_REQUESTED' && bill.approvalRequestId)
      await resubmit(
        ctx,
        n(bill.approvalRequestId),
        { title, amountPaise: r.values.totalPaise, payload, ...(categoryKey ? { categoryKey } : {}) },
        t,
      );
    else {
      // set the id first: an auto-approval runs `onApproved` inside `request`
      const req = await request(
        ctx,
        {
          type: APPROVAL_TYPE.bill,
          entityType: ENTITY.bill,
          entityId: bill.id,
          title,
          amountPaise: r.values.totalPaise,
          categoryKey,
          payload,
        },
        t,
      );
      await VendorBill.update(
        { approvalRequestId: req.id },
        { where: { id: bill.id, societyId }, transaction: t },
      );
    }
    const fresh = (await VendorBill.findByPk(bill.id, { transaction: t, attributes: ['id', 'status'] }))!;
    afterBillWrite(t, societyId, fresh);
  });
  const b = (await VendorBill.findOne({ where: { id, societyId } }))!;
  return {
    id: b.id,
    status: b.status,
    billNo: b.billNo ?? null,
    matchStatus: b.matchStatus,
    approvalRequestId: nn(b.approvalRequestId),
    version: b.version,
    warnings: [],
  };
}

// ------------------------------------------------------------------ 8.4.6
/** Moves a pending bill back to DRAFT (withdraw, module 14 `onCancelled`). Idempotent. */
export async function backToDraft(
  ctx: Ctx,
  bill: VendorBill,
  action: string,
  reason: string | null,
  t: Transaction,
): Promise<void> {
  if (!['PENDING_APPROVAL', 'CHANGES_REQUESTED'].includes(bill.status)) return;
  const before = snapshot(bill);
  await bill.update(
    { status: 'DRAFT', approvalRequestId: null, version: bill.version + 1, updatedBy: userIdOf(ctx) },
    { transaction: t },
  );
  await refreshPoBilled(bill.societyId, nn(bill.purchaseOrderId), t);
  await auditVendors(ctx, t, {
    action,
    entityType: ENTITY.bill,
    entityId: bill.id,
    entityLabel: bill.vendorInvoiceNo,
    before,
    after: snapshot(bill),
    reason,
  });
  afterBillWrite(t, bill.societyId, bill);
}

export async function withdrawBill(
  ctx: Ctx,
  id: number,
  input: { reason: string; version: number },
): Promise<unknown> {
  return vendorsTx(async t => {
    const { bill } = await lockBill(ctx, id, t, { version: input.version });
    if (!['PENDING_APPROVAL', 'CHANGES_REQUESTED'].includes(bill.status))
      throw invalidState('Only a bill waiting for approval can be withdrawn');
    const open = await lockOpenForEntity(bill.societyId, APPROVAL_TYPE.bill, bill.id, t);
    if (open) await cancelApproval(ctx, n(open.id), input.reason, t);
    // module 14 may already have called `onCancelled`; finish the move if it has not
    await bill.reload({ transaction: t });
    await backToDraft(ctx, bill, AUDIT.billWithdrawn, input.reason, t);
    return { id: bill.id, status: bill.status, version: bill.version };
  });
}

export async function cancelBill(
  ctx: Ctx,
  id: number,
  input: { reason: string; version: number },
): Promise<unknown> {
  const societyId = societyIdOf(ctx);
  const userId = userIdOf(ctx);
  return vendorsTx(async t => {
    const { bill } = await lockBill(ctx, id, t, { version: input.version });
    if (
      ['PARTIALLY_PAID', 'PAID'].includes(bill.status) ||
      (bill.status === 'APPROVED' && n(bill.paidPaise) > 0)
    )
      throw new ConflictError(
        ERR.billHasPayments,
        'A bill with payments cannot be cancelled; reverse the payments first',
      );
    if (bill.status !== 'APPROVED') throw invalidState('Only an approved bill can be cancelled');
    if (bill.createdBy && bill.createdBy === userId)
      throw new ConflictError(ERR.makerChecker, 'The person who entered the bill cannot cancel it');
    const before = snapshot(bill);
    const rev = await journal.reverse(ctx, { refType: ENTITY.bill, refId: bill.id, reason: input.reason }, t);
    await bill.update(
      {
        status: 'CANCELLED',
        cancelledAt: now(),
        cancelledBy: userId,
        cancelReason: input.reason,
        version: bill.version + 1,
        updatedBy: userId,
      },
      { transaction: t },
    );
    await refreshPoBilled(societyId, nn(bill.purchaseOrderId), t);
    await auditVendors(ctx, t, {
      action: AUDIT.billCancelled,
      entityType: ENTITY.bill,
      entityId: bill.id,
      entityLabel: bill.vendorInvoiceNo,
      before,
      after: snapshot(bill),
      reason: input.reason,
    });
    if (bill.createdBy) {
      const vd = await Vendor.findByPk(bill.vendorId, {
        paranoid: false,
        attributes: ['legalName', 'tradeName'],
        transaction: t,
      });
      notifyAfterCommit(
        t,
        NOTIFY.billCancelled,
        [{ userId: bill.createdBy }],
        { vendorName: vd ? vendorName(vd) : '', vendorInvoiceNo: bill.vendorInvoiceNo, reason: input.reason },
        ctx,
      );
    }
    afterBillWrite(t, societyId, bill);
    return {
      id: bill.id,
      status: 'CANCELLED' as const,
      reversalVoucherNo: rev.voucherNo,
      version: bill.version,
    };
  });
}
