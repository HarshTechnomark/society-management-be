import { Vendor, VendorBill } from '../../models';
import { approveBill } from './vendors.bills.lifecycle';
import { resolveBill } from './vendors.bills.rules';
import { demoSocietyId, type VendorsSeedReport } from './vendors.seed';
import { societyCtx, todayOf, vendorsTx } from './vendors.shared';
import { addDaysYmd } from './vendors.time';

/**
 * Part 21.3 seed line (7.11): one APPROVED, unpaid bill of VEN-0001 in Sky Heights, posted through the real approval body (number + journal), so
 * the module 13 expense form has a payable bill. Idempotent on the vendor invoice number.
 */
const INVOICE_NO = 'SGL/1187';

export async function seedBills(): Promise<VendorsSeedReport> {
  const report: VendorsSeedReport = { created: [], skipped: [] };
  const demo = await demoSocietyId();
  if ('skipped' in demo) return { ...report, skipped: [demo.skipped] };
  const { societyId } = demo;
  const vendor = await Vendor.findOne({ where: { societyId, vendorCode: 'VEN-0001' } });
  if (!vendor) return { ...report, skipped: ['VEN-0001 missing'] };
  if (await VendorBill.count({ where: { societyId, vendorId: vendor.id, vendorInvoiceNo: INVOICE_NO } }))
    return { ...report, skipped: [`bill ${INVOICE_NO}`] };
  const ctx = await societyCtx(societyId, 'vendors-seed');
  const today = todayOf(ctx);
  const regular = vendor.gstRegistrationType === 'REGULAR';
  const billNo = await vendorsTx(async t => {
    const r = await resolveBill(
      societyId,
      {
        vendorId: vendor.id,
        purchaseOrderId: null,
        vendorContractId: null,
        vendorInvoiceNo: INVOICE_NO,
        billDate: addDaysYmd(today, -20),
        dueDate: null,
        description: 'Quarterly lift maintenance',
        ledgerAccountCode: null,
        taxableValuePaise: 1_600_000,
        cgstPaise: regular ? 144_000 : 0,
        sgstPaise: regular ? 144_000 : 0,
        igstPaise: 0,
        roundOffPaise: 0,
        itcEligible: true,
        tdsSection: null,
        tdsOverrideReason: null,
        varianceReason: null,
      },
      { billId: null, today, t },
    );
    const bill = await VendorBill.create(
      { societyId, ...r.values, status: 'PENDING_APPROVAL', createdBy: null, updatedBy: null },
      { transaction: t },
    );
    await approveBill(
      {
        ...ctx,
        approval: {
          requestId: 0,
          decision: 'APPROVED',
          actorUserId: null,
          onBehalfOfUserId: null,
          reason: null,
        },
      },
      bill.id,
      {} as never,
      t,
    );
    return (await VendorBill.findByPk(bill.id, { transaction: t }))!.billNo;
  });
  report.created.push(`bill ${billNo} (${INVOICE_NO}, APPROVED, unpaid)`);
  return report;
}
