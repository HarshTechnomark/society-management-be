import { Op, type Transaction } from 'sequelize';
import { registerQueue } from '../../lib/queue';
import { Asset, Society, UtilityMeter, Vendor, VendorBill } from '../../models';
import type { Ctx, SystemCtx } from '../../types/context';
import { setAccountsPorts } from '../accounts/accounts.public';
import { registerType } from '../approvals/approvals.public';
import { setHelpdeskPorts } from '../helpdesk/helpdesk.ports';
import { units } from '../society-setup/society-setup.public';
import { setStaffPorts } from '../staff/staff.ports';
import { meterSources, setBillingPorts } from '../billing/billing.public';
import { APPROVAL_TYPE, BILLABLE_METER_TYPES, UNIT_GUARD_REASON, VENDORS_QUEUE } from './vendors.constants';
import { assertVendorBankPayable, recordBillPayment, reverseBillPayment } from './vendors.bills.lifecycle';
import { paymentsAndTds } from './vendors.bills.report';
import * as readings from './vendors.readings.service';
import * as work from './vendors.work.service';
import { registerVendorsExports } from './vendors.exports';
import { registerVendorsJobs } from './vendors.jobs';
import { purchaseOrderApprovalHandlers, vendorBillApprovalHandlers } from './vendors.lifecycle';
import { registerVendorsTemplates } from './vendors.notify.templates';
import { assertVendorsPortsReady } from './vendors.ports';
import { registerVendorsPurge } from './vendors.purge';
import { maskAccount } from './vendors.shared';
import * as poService from './vendors.po.service';
import { now } from '../../lib/clock';
import { todayIn } from './vendors.time';
import { assetsSummary } from './vendors.assets.service';
import { cancelWorkOrderForTicket, createWorkOrderFromTicket } from './vendors.workorders.service';
import type {
  AssetsDashboard,
  AssetSummary,
  AssignableVendor,
  BillPaymentResult,
  Paged,
  PayableBill,
  PortalVendor,
  TicketWorkOrderInput,
  VendorPaymentsTdsQuery,
  VendorPaymentsTdsResult,
  VendorPoDetail,
  VendorPoListItem,
  VendorSummary,
} from './vendors.types';

/**
 * Service API of module 21 for other modules (8.10) and for the work app (8.11). Signatures are FIXED. Readers marked REAL are the foundation's;
 * every other body belongs to the part named on it and throws `501 NOT_IMPLEMENTED` until that part replaces it (keep the signature).
 */
const nameOf = (v: { tradeName: string | null; legalName: string }) => v.tradeName ?? v.legalName;
const PAYABLE = ['APPROVED', 'PARTIALLY_PAID'];

// ------------------------------------------------------------------ vendors (modules 13, 15, 20, 24, 28, 30)
export const vendors = {
  /** REAL. Any status, not deleted. */
  async get(societyId: number, vendorId: number): Promise<VendorSummary | null> {
    const v = await Vendor.findOne({ where: { id: vendorId, societyId } });
    return v
      ? {
          id: v.id,
          name: nameOf(v),
          vendorCode: v.vendorCode,
          legalName: v.legalName,
          status: v.status,
          bankStatus: v.bankStatus,
          bankMasked: maskAccount(v.bankAccountLast4),
        }
      : null;
  },
  /** REAL. Any status is returned; the caller checks ACTIVE. */
  async getAssignable(societyId: number, vendorId: number): Promise<AssignableVendor | null> {
    const v = await Vendor.findOne({ where: { id: vendorId, societyId } });
    return v ? { id: v.id, name: nameOf(v), status: v.status, portalUserId: v.portalUserId ?? null } : null;
  },
  /** REAL. `[]` or `[vendorId]` (the user is that vendor's ENABLED portal user). */
  async vendorIdsForUser(societyId: number, userId: number): Promise<number[]> {
    const rows = await Vendor.findAll({
      where: { societyId, portalUserId: userId, portalStatus: 'ENABLED' },
      attributes: ['id'],
    });
    return rows.map(r => r.id);
  },
  /** REAL. The vendor whose ENABLED portal user is `userId`. */
  async forUser(societyId: number, userId: number): Promise<PortalVendor | null> {
    const v = await Vendor.findOne({ where: { societyId, portalUserId: userId, portalStatus: 'ENABLED' } });
    return v ? { id: v.id, vendorCode: v.vendorCode, legalName: v.legalName, status: v.status } : null;
  },
};

// ------------------------------------------------------------------ vendor bills (module 13)
export const vendorBills = {
  /** 21.3, BR-21-42 (module 13's transaction). */
  async recordPayment(
    ctx: Ctx,
    vendorBillId: number,
    input: { expenseId: number; amountPaise: number },
    t: Transaction,
  ): Promise<BillPaymentResult> {
    return recordBillPayment(ctx, vendorBillId, input, t);
  },
  /** 21.3, BR-21-43. */
  async reversePayment(
    ctx: Ctx,
    vendorBillId: number,
    expenseId: number,
    t: Transaction,
  ): Promise<BillPaymentResult> {
    return reverseBillPayment(ctx, vendorBillId, expenseId, t);
  },
  /** REAL. APPROVED or PARTIALLY_PAID bills with something outstanding (expense form picker). */
  async getPayable(societyId: number, vendorBillId: number): Promise<PayableBill | null> {
    const b = await VendorBill.findOne({
      where: { id: vendorBillId, societyId, status: { [Op.in]: PAYABLE } },
    });
    if (!b || !b.billNo) return null;
    const outstandingPaise = Number(b.netPayablePaise) - Number(b.paidPaise);
    return outstandingPaise > 0
      ? { id: b.id, vendorId: b.vendorId, billNo: b.billNo, outstandingPaise, status: b.status }
      : null;
  },
};

// ------------------------------------------------------------------ module 24 report reader
export const vendorReports = {
  /** 21.3 (report `finance.vendor_payments_tds`). */
  async paymentsAndTds(
    societyId: number,
    q: VendorPaymentsTdsQuery,
    opts: { deadlineMs: number; replica?: boolean },
  ): Promise<VendorPaymentsTdsResult> {
    return paymentsAndTds(societyId, q, opts);
  },
};

// ------------------------------------------------------------------ assets (modules 15, 24, 28, 30)
export const assets = {
  /** REAL. Live (not deleted) asset of the society. */
  async get(societyId: number, assetId: number): Promise<AssetSummary | null> {
    const a = await Asset.findOne({ where: { id: assetId, societyId } });
    return a
      ? {
          id: a.id,
          assetCode: a.assetCode,
          name: a.name,
          status: a.status,
          locationNodeId: a.locationNodeId ?? null,
        }
      : null;
  },
  /** 21.4 (module 24 dashboard). */
  async summary(societyId: number): Promise<AssetsDashboard> {
    const s = await Society.findByPk(societyId, { attributes: ['timezone'] });
    return assetsSummary(
      societyId,
      todayIn(now(), (s as { timezone?: string } | null)?.timezone || undefined),
    );
  },
  /** 21.5 (8.11; only assets with an open work order assigned to the caller). */
  getByQrTokenForWorker: work.getByQrTokenForWorker,
};

// ------------------------------------------------------------------ work orders (module 15, module 28)
export const workOrders = {
  /** 21.4 (module 15 BR-15-36). */
  async createFromTicket(
    ctx: Ctx,
    input: TicketWorkOrderInput,
    t: Transaction,
  ): Promise<{ workOrderId: number; workOrderNo: string }> {
    return createWorkOrderFromTicket(ctx, input, t);
  },
  /** 21.4 (non-terminal → CANCELLED; terminal → no-op; no callback to module 15). */
  async cancelForTicket(
    ctx: Ctx | SystemCtx,
    workOrderId: number,
    reason: string,
    t: Transaction,
  ): Promise<void> {
    return cancelWorkOrderForTicket(ctx, workOrderId, reason, t);
  },
  /** 21.5 (8.11, `vendors.work.service.ts`). */
  listForWorker: work.listForWorker,
  getForWorker: work.getForWorker,
  workerAction: work.workerAction,
  workerAccept: work.workerAccept,
  workerDecline: work.workerDecline,
  workerLog: work.workerLog,
  onChecklistCompleted: work.onChecklistCompleted,
};

// ------------------------------------------------------------------ purchase orders for the vendor portal (module 28)
export const purchaseOrders = {
  /** 21.2 (ISSUED and later, own vendor only). */
  listForVendor(ctx: Ctx, f: { page: number; limit: number }): Promise<Paged<VendorPoListItem>> {
    return poService.listPurchaseOrdersForVendor(ctx, f);
  },
  getForVendor(ctx: Ctx, id: number): Promise<VendorPoDetail> {
    return poService.getPurchaseOrderForVendor(ctx, id);
  },
};

// ------------------------------------------------------------------ meter readings (module 11)
export const utilityReadings = {
  /** 21.5, BR-21-69 (read only). */
  forBilling: readings.forBilling,
  /** 21.5, BR-21-68. */
  markBilled: readings.markBilled,
  /** 21.5 (8.11; staff only; wraps 8.9.2 with source MANUAL). */
  recordForWorker: readings.recordForWorker,
};

/** BR-21-72: a unit with an ACTIVE UNIT meter cannot be archived (REAL). */
export async function unitHasActiveMeter(
  societyId: number,
  unitId: number,
  t: Transaction,
): Promise<string | null> {
  const n = await UtilityMeter.count({
    where: { societyId, unitId, scope: 'UNIT', status: 'ACTIVE' },
    transaction: t,
  });
  return n ? UNIT_GUARD_REASON : null;
}

/**
 * Start-up hook (after `registerSocieties()`, `registerSocietySetup()`, `registerCommunication()`, `registerAccounts()`, `registerApprovals()`,
 * `registerHelpdesk()` and `registerStaff()`; done in `server.ts`, `worker.ts` and `npm run seed`). Idempotent.
 *
 * Ports of other modules are wired ONLY with REAL functions. A part wires the rest when it fills them, with one line in its slot below:
 * 21.3 accounts `recordPayment` / `reversePayment`; 21.4 helpdesk `workOrders.createFromTicket` / `cancel`; 21.5 billing
 * `meterSources.register('WATER' | 'ELECTRICITY' | 'GAS', …)` and `setBillingPorts({ meters: { markBilled } })`. Until then those modules keep
 * their own placeholders, so nothing that works today starts answering 501.
 */
export function registerVendors(): void {
  assertVendorsPortsReady();
  registerVendorsTemplates();
  registerVendorsExports();
  registerVendorsPurge();
  registerType(APPROVAL_TYPE.purchaseOrder, purchaseOrderApprovalHandlers, { replace: true });
  registerType(APPROVAL_TYPE.bill, vendorBillApprovalHandlers, { replace: true });
  units.registerUnitGuard({
    module: 'vendors',
    check: (societyId, unitId, _action, t) => unitHasActiveMeter(societyId, unitId, t),
  });
  setStaffPorts({
    vendors: { get: async (societyId, vendorId) => vendors.get(societyId, vendorId) },
  });
  setHelpdeskPorts({
    vendors: {
      // module 15 BR-15-35 wants ACTIVE vendors only
      getAssignable: async (societyId, vendorId) => {
        const v = await vendors.getAssignable(societyId, vendorId);
        return v && v.status === 'ACTIVE' ? { id: v.id, name: v.name } : null;
      },
      vendorIdsForUser: (societyId, userId) => vendors.vendorIdsForUser(societyId, userId),
      // module 15 8.21: the ticket assign picker
      listAssignable: async (societyId, o) => {
        const q = o?.q?.trim();
        const like = q ? { [Op.like]: `%${q.replace(/[\\%_]/g, c => `\\${c}`)}%` } : null;
        const rows = await Vendor.findAll({
          where: {
            societyId,
            status: 'ACTIVE',
            ...(like ? { [Op.or]: [{ legalName: like }, { tradeName: like }, { vendorCode: like }] } : {}),
          },
          order: [['legalName', 'ASC']],
          limit: 50,
        });
        return rows.map(v => ({ vendorId: v.id, name: nameOf(v), category: v.primaryCategory }));
      },
    },
  });
  setAccountsPorts({
    vendors: {
      exists: async (societyId, vendorId) => !!(await vendors.get(societyId, vendorId)),
      getBill: async (societyId, vendorBillId) => {
        const b = await vendorBills.getPayable(societyId, vendorBillId);
        if (!b) return null;
        // refuse the expense up front, not only when it posts (BR-21-42)
        assertVendorBankPayable(await Vendor.findByPk(b.vendorId, { attributes: ['bankStatus'] }));
        return { id: b.id, vendorId: b.vendorId, payablePaise: b.outstandingPaise };
      },
    },
  });
  // ---- part slots (one line each, see above)
  // 21.3: module 13 posts / reverses VENDOR_BILL expenses through these (BR-21-42, BR-21-43)
  setAccountsPorts({
    vendors: {
      recordPayment: async (ctx, vendorBillId, input, t) =>
        void (await vendorBills.recordPayment(ctx, vendorBillId, input, t)),
      reversePayment: async (ctx, vendorBillId, expenseId, t) =>
        void (await vendorBills.reversePayment(ctx, vendorBillId, expenseId, t)),
    },
  });
  // 21.4: module 15 sends no due date (createWorkOrderFromTicket defaults it by priority)
  setHelpdeskPorts({
    workOrders: {
      createFromTicket: (ctx, input, t) =>
        createWorkOrderFromTicket(
          ctx,
          {
            ...input,
            priority: input.priority as TicketWorkOrderInput['priority'],
            assetId: input.assetId ?? undefined,
          },
          t,
        ),
      cancel: (ctx, workOrderId, reason, t) => cancelWorkOrderForTicket(ctx, workOrderId, reason, t),
    },
  });
  // 21.5: module 11 meter sources (BR-21-61) and markBilled (BR-21-68)
  for (const type of BILLABLE_METER_TYPES) meterSources.register(type, readings.billingMeterSource(type));
  setBillingPorts({
    meters: { markBilled: async (ctx, ids, ref, t) => void (await readings.markBilled(ctx, ids, ref, t)) },
  });
  registerQueue(
    VENDORS_QUEUE,
    'Vendors: PM work orders, contract and KYC reminders, overdue jobs, PO PDF, QR sheets',
    5,
  );
  registerVendorsJobs();
}
