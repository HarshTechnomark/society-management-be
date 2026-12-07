import { Op, type Transaction } from 'sequelize';
import { ConflictError, ValidationError } from '../../utils/errors';
import { PurchaseOrder, Society, Vendor, VendorBill, VendorContract } from '../../models';
import { ledgerAccounts } from '../accounts/accounts.public';
import {
  BILL_COUNTED,
  DEFAULT_LEDGER,
  ERR,
  FIXED_ASSET_LEDGERS,
  LEDGER_BY_CATEGORY,
  LIMITS,
  PO_BILLABLE,
  type MatchStatus,
  type TdsSection,
} from './vendors.constants';
import { societyStateCode } from './vendors.gstin';
import { poForBilling } from './vendors.po.core';
import { billTotal, gstSplitProblem, matchBill } from './vendors.money';
import {
  contractNotFound,
  purchaseOrderNotFound,
  selectRows,
  unprocessable,
  vendorNotFound,
  vendorsSettings,
} from './vendors.shared';
import { financialYearOf, suggestTds, type TdsSuggestion } from './vendors.tds';
import { addDaysYmd } from './vendors.time';

/**
 * Part 21.3: the pure-ish rules of a vendor bill (BR-21-32 … 37) that create, patch and submit share. Reads only; the caller holds the locks
 * (PO before bill). The PO match takes the received value from part 21.2's `poForBilling` (Σ line `receivedValuePaise`, BR-21-29).
 */

/** The values of a bill after defaults and checks (what create / patch / submit write). */
export interface BillValues {
  vendorId: number;
  purchaseOrderId: number | null;
  vendorContractId: number | null;
  vendorInvoiceNo: string;
  billDate: string;
  financialYear: string;
  dueDate: string;
  description: string | null;
  ledgerAccountCode: string;
  isInterState: boolean;
  taxableValuePaise: number;
  cgstPaise: number;
  sgstPaise: number;
  igstPaise: number;
  roundOffPaise: number;
  totalPaise: number;
  itcEligible: boolean;
  tdsSection: TdsSection;
  tdsRatePct: string;
  tdsSuggestedPaise: number;
  tdsPaise: number;
  tdsOverrideReason: string | null;
  netPayablePaise: number;
  matchStatus: MatchStatus;
  billableTaxablePaise: number | null;
  varianceReason: string | null;
}
/** What the client asked for, merged over the stored bill on PATCH. `tdsPaise` undefined = follow the suggestion. */
export interface BillDraft {
  vendorId: number;
  purchaseOrderId: number | null;
  vendorContractId: number | null;
  vendorInvoiceNo: string;
  billDate: string;
  dueDate: string | null;
  description: string | null;
  ledgerAccountCode: string | null;
  taxableValuePaise: number;
  cgstPaise: number;
  sgstPaise: number;
  igstPaise: number;
  roundOffPaise: number;
  /** Client total (BR-21-34 check) or undefined. */
  totalPaise?: number;
  itcEligible: boolean;
  tdsSection: TdsSection | null;
  tdsPaise?: number;
  tdsOverrideReason: string | null;
  varianceReason: string | null;
}
export interface Resolved {
  values: BillValues;
  vendor: Vendor;
  po: PurchaseOrder | null;
  tds: TdsSuggestion;
  variancePaise: number;
  tolerancePaise: number;
}

const n = (v: unknown): number => Number(v ?? 0);

/** Σ taxable of the PO's bills that count (PENDING_APPROVAL … PAID), except `excludeBillId`. */
export async function poBilledTaxable(
  societyId: number,
  purchaseOrderId: number,
  excludeBillId: number | null,
  t?: Transaction,
): Promise<number> {
  const rows = await selectRows<{ s: string | null }>(
    `SELECT SUM(taxableValuePaise) AS s FROM vendor_bills
      WHERE societyId = :societyId AND purchaseOrderId = :purchaseOrderId AND status IN (:statuses) AND id <> :exclude`,
    { societyId, purchaseOrderId, statuses: BILL_COUNTED, exclude: excludeBillId ?? 0 },
    t,
  );
  return n(rows[0]?.s);
}
/** BR-21-41 / 44: keeps `purchase_orders.billedTaxablePaise` equal to Σ taxable of its counted bills (no version bump: a derived figure). */
export async function refreshPoBilled(
  societyId: number,
  purchaseOrderId: number | null,
  t: Transaction,
): Promise<void> {
  if (!purchaseOrderId) return;
  const billed = await poBilledTaxable(societyId, purchaseOrderId, null, t);
  await PurchaseOrder.update(
    { billedTaxablePaise: billed },
    { where: { id: purchaseOrderId, societyId }, transaction: t },
  );
}

/** BR-21-37 prior taxable and TDS of the vendor's other counted bills of the FY and section. */
export async function tdsPrior(
  societyId: number,
  vendorId: number,
  financialYear: string,
  section: TdsSection,
  excludeBillId: number | null,
  t?: Transaction,
): Promise<{ priorTaxablePaise: number; priorTdsPaise: number }> {
  if (section === 'NONE') return { priorTaxablePaise: 0, priorTdsPaise: 0 };
  const rows = await selectRows<{ tx: string | null; tds: string | null }>(
    `SELECT SUM(taxableValuePaise) AS tx, SUM(tdsPaise) AS tds FROM vendor_bills
      WHERE societyId = :societyId AND vendorId = :vendorId AND financialYear = :fy AND tdsSection = :section
        AND status IN (:statuses) AND id <> :exclude`,
    { societyId, vendorId, fy: financialYear, section, statuses: BILL_COUNTED, exclude: excludeBillId ?? 0 },
    t,
  );
  return { priorTaxablePaise: n(rows[0]?.tx), priorTdsPaise: n(rows[0]?.tds) };
}
/** 8.4.2 and BR-21-37 for one vendor. */
export async function suggestFor(
  societyId: number,
  vendor: Vendor,
  i: { section: TdsSection | null; billDate: string; taxablePaise: number; excludeBillId: number | null },
  t?: Transaction,
): Promise<TdsSuggestion> {
  const section = i.section ?? vendor.defaultTdsSection ?? 'NONE';
  const prior = await tdsPrior(
    societyId,
    vendor.id,
    financialYearOf(i.billDate),
    section,
    i.excludeBillId,
    t,
  );
  return suggestTds({
    section,
    pan: vendor.pan ?? null,
    overrideRatePct: vendor.defaultTdsRatePct ?? null,
    billDate: i.billDate,
    taxablePaise: i.taxablePaise,
    ...prior,
  });
}

/** BR-21-35: an expense leaf (`5…`) or a fixed-asset leaf that exists in module 13. */
async function checkLedger(societyId: number, code: string): Promise<void> {
  const shapeOk = code.startsWith('5') || (FIXED_ASSET_LEDGERS as readonly string[]).includes(code);
  if (!shapeOk || !(await ledgerAccounts.exists(societyId, code)))
    throw unprocessable(
      ERR.invalidLedgerAccount,
      'Choose an expense or fixed-asset ledger head',
      'ledgerAccountCode',
    );
}

/**
 * BR-21-32 … 37 for one bill (create, patch, submit). `billId` is the bill being edited (excluded from the PO and TDS sums). `today` is the society
 * local date. Throws the section 8.4.3 errors; the variance reason and TDS reason at submit are checked by the caller (`submitChecks`).
 */
export async function resolveBill(
  societyId: number,
  d: BillDraft,
  o: { billId: number | null; today: string; t: Transaction; poLocked?: PurchaseOrder | null },
): Promise<Resolved> {
  const { t } = o;
  const vendor = await Vendor.findOne({ where: { id: d.vendorId, societyId }, transaction: t });
  if (!vendor) throw vendorNotFound();
  if (vendor.status === 'BLACKLISTED')
    throw unprocessable(ERR.vendorBlacklisted, 'This vendor is blacklisted', 'vendorId');

  // BR-21-32 dates
  if (d.billDate > o.today || d.billDate < addDaysYmd(o.today, -LIMITS.billDateBackDays))
    throw unprocessable(
      ERR.dateOutOfRange,
      'The bill date must be within the last 365 days and not in the future',
      'billDate',
    );
  const dueDate = d.dueDate ?? addDaysYmd(d.billDate, n(vendor.paymentTermsDays));
  if (dueDate < d.billDate)
    throw new ValidationError([{ field: 'dueDate', message: 'Must be on or after the bill date' }]);

  // contract (8.4.3): the vendor's, ACTIVE or EXPIRED within 90 days
  if (d.vendorContractId) {
    const c = await VendorContract.findOne({ where: { id: d.vendorContractId, societyId }, transaction: t });
    if (!c) throw contractNotFound();
    const usable = c.status === 'ACTIVE' || (c.status === 'EXPIRED' && c.endDate >= addDaysYmd(o.today, -90));
    if (c.vendorId !== vendor.id || !usable)
      throw unprocessable(
        ERR.contractNotActive,
        'Choose an active contract of this vendor',
        'vendorContractId',
      );
  }

  // BR-21-36 PO
  let po: PurchaseOrder | null = null;
  if (d.purchaseOrderId) {
    po =
      o.poLocked && o.poLocked.id === d.purchaseOrderId
        ? o.poLocked
        : await PurchaseOrder.findOne({ where: { id: d.purchaseOrderId, societyId }, transaction: t });
    if (!po) throw purchaseOrderNotFound();
    if (po.vendorId !== vendor.id)
      throw unprocessable(
        ERR.poVendorMismatch,
        'The purchase order belongs to another vendor',
        'purchaseOrderId',
      );
    if (!(PO_BILLABLE as readonly string[]).includes(po.status))
      throw unprocessable(
        ERR.poNotBillable,
        'This purchase order cannot be billed in its current status',
        'purchaseOrderId',
      );
  }

  // BR-21-34 GST split and total
  const society = await Society.findByPk(societyId, { attributes: ['gstin', 'state'], transaction: t });
  const own = societyStateCode({ gstin: society?.gstin ?? null, state: society?.state ?? null });
  const isInterState = !!own && vendor.stateCode !== own;
  const problem = gstSplitProblem(d, isInterState, vendor.gstRegistrationType === 'REGULAR');
  if (problem === 'NOT_ALLOWED')
    throw unprocessable(ERR.gstNotAllowed, 'This vendor cannot charge GST', 'cgstPaise');
  if (problem === 'SPLIT')
    throw unprocessable(
      ERR.gstSplitInvalid,
      isInterState
        ? 'An inter-state bill carries IGST only'
        : 'An intra-state bill carries equal CGST and SGST and no IGST',
      isInterState ? 'igstPaise' : 'cgstPaise',
    );
  const totalPaise = billTotal(d);
  if (d.totalPaise !== undefined && d.totalPaise !== totalPaise)
    throw unprocessable(ERR.billTotalMismatch, `The total should be ${totalPaise} paise`, 'totalPaise');

  // BR-21-35 ledger head
  const ledgerAccountCode =
    d.ledgerAccountCode ??
    po?.ledgerAccountCode ??
    LEDGER_BY_CATEGORY[vendor.primaryCategory] ??
    DEFAULT_LEDGER;
  await checkLedger(societyId, ledgerAccountCode);

  // BR-21-37 TDS
  const tds = await suggestFor(
    societyId,
    vendor,
    {
      section: d.tdsSection,
      billDate: d.billDate,
      taxablePaise: d.taxableValuePaise,
      excludeBillId: o.billId,
    },
    t,
  );
  const tdsPaise = d.tdsPaise ?? tds.suggestedTdsPaise;
  if (tdsPaise < 0 || tdsPaise > d.taxableValuePaise)
    throw unprocessable(ERR.tdsInvalid, 'TDS must be between 0 and the taxable value', 'tdsPaise');
  const overridden = tdsPaise !== tds.suggestedTdsPaise;
  if (overridden && !d.tdsOverrideReason)
    throw unprocessable(
      ERR.tdsReasonRequired,
      'Give a reason for changing the suggested TDS',
      'tdsOverrideReason',
    );

  // BR-21-36 match
  let matchStatus: MatchStatus = 'NOT_APPLICABLE';
  let billableTaxablePaise: number | null = null;
  let variancePaise = 0;
  let tolerancePaise = 0;
  if (po) {
    // BR-21-36 received value: 21.2's reader (per line roundHalfUp(receivedQtyMilli × ratePaise, 1000), BR-21-29)
    const forBilling = await poForBilling(societyId, po.id, { t });
    const received = (forBilling?.lines ?? []).reduce((a, l) => a + l.receivedValuePaise, 0);
    billableTaxablePaise = received - (await poBilledTaxable(societyId, po.id, o.billId, t));
    const st = await vendorsSettings(societyId);
    const m = matchBill(
      d.taxableValuePaise,
      billableTaxablePaise,
      st.billVarianceTolerancePct,
      st.billVarianceToleranceMaxPaise,
    );
    matchStatus = m.matchStatus;
    variancePaise = m.variancePaise;
    tolerancePaise = m.tolerancePaise;
  }

  return {
    vendor,
    po,
    tds,
    variancePaise,
    tolerancePaise,
    values: {
      vendorId: vendor.id,
      purchaseOrderId: po?.id ?? null,
      vendorContractId: d.vendorContractId,
      vendorInvoiceNo: d.vendorInvoiceNo,
      billDate: d.billDate,
      financialYear: financialYearOf(d.billDate),
      dueDate,
      description: d.description,
      ledgerAccountCode,
      isInterState,
      taxableValuePaise: d.taxableValuePaise,
      cgstPaise: d.cgstPaise,
      sgstPaise: d.sgstPaise,
      igstPaise: d.igstPaise,
      roundOffPaise: d.roundOffPaise,
      totalPaise,
      itcEligible: d.itcEligible,
      tdsSection: tds.section,
      tdsRatePct: tds.ratePct,
      tdsSuggestedPaise: tds.suggestedTdsPaise,
      tdsPaise,
      tdsOverrideReason: overridden ? d.tdsOverrideReason : null,
      netPayablePaise: totalPaise - tdsPaise,
      matchStatus,
      billableTaxablePaise,
      varianceReason: d.varianceReason,
    },
  };
}

/** BR-21-33: unique per society, vendor and FY among non-cancelled bills. */
export async function assertInvoiceUnique(
  societyId: number,
  v: { vendorId: number; financialYear: string; vendorInvoiceNo: string },
  billId: number | null,
  t: Transaction,
): Promise<void> {
  const dup = await VendorBill.count({
    where: {
      societyId,
      vendorId: v.vendorId,
      financialYear: v.financialYear,
      vendorInvoiceNo: v.vendorInvoiceNo,
      status: { [Op.ne]: 'CANCELLED' },
      ...(billId ? { id: { [Op.ne]: billId } } : {}),
    },
    transaction: t,
  });
  if (dup) throw duplicateInvoice();
}
export const duplicateInvoice = (): ConflictError =>
  new ConflictError(
    ERR.duplicateVendorInvoice,
    'This vendor invoice number is already entered for this financial year',
  );
