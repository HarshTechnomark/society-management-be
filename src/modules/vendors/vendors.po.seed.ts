import { PurchaseOrder, PurchaseOrderLine, Vendor, sequelize } from '../../models';
import { now } from '../../lib/clock';
import { nextNumber } from '../../utils/numberSequences';
import { SERIES } from './vendors.constants';
import { computePo, interStateOf, societyGstState } from './vendors.po.core';
import { demoSocietyId, type VendorsSeedReport } from './vendors.seed';
import { todayIn } from './vendors.time';

/**
 * Part 21.2 seed (7.11, Sky Heights): one ISSUED purchase order to VEN-0002 Aqua Pumps and Engineers (pump seal replacement, the 8.3.2
 * example), numbered from the `PURCHASE_ORDER` series. Idempotent (skips when the PO exists); needs 21.1's vendors (skips without them).
 */
const TITLE = 'Pump seal replacement, Tower B sump';

export async function seedPurchaseOrders(): Promise<VendorsSeedReport> {
  const report: VendorsSeedReport = { created: [], skipped: [] };
  const s = await demoSocietyId();
  if ('skipped' in s) {
    report.skipped.push(s.skipped);
    return report;
  }
  const { societyId } = s;
  if (await PurchaseOrder.count({ where: { societyId, title: TITLE } })) {
    report.skipped.push('PO exists');
    return report;
  }
  const vendor = await Vendor.findOne({ where: { societyId, vendorCode: 'VEN-0002' } });
  if (!vendor) {
    report.skipped.push('VEN-0002 missing');
    return report;
  }
  const inter = interStateOf(vendor.stateCode, await societyGstState(societyId));
  const { lines, totals } = computePo(
    [
      {
        itemType: 'GOODS',
        description: 'Mechanical seal for 7.5 HP pump',
        hsnSac: '8484',
        uom: 'NOS',
        quantityMilli: 4000,
        ratePaise: 450_000,
        gstRatePct: '18.0000',
      },
      {
        itemType: 'SERVICE',
        description: 'Labour: seal replacement',
        hsnSac: '9987',
        uom: 'JOB',
        quantityMilli: 1000,
        ratePaise: 250_000,
        gstRatePct: '18.0000',
      },
    ],
    inter,
  );
  const poNumber = await sequelize.transaction(async t => {
    const number = await nextNumber(societyId, SERIES.purchaseOrder as never, {
      date: now(),
      transaction: t,
    });
    const po = await PurchaseOrder.create(
      {
        societyId,
        poNumber: number,
        vendorId: vendor.id!,
        title: TITLE,
        orderType: 'GOODS',
        isInterState: inter,
        ledgerAccountCode: '5320',
        terms: 'Payment within 30 days of delivery. Warranty 6 months on seals.',
        ...totals,
        quotations: [
          { vendorId: vendor.id!, vendorName: vendor.legalName, amountPaise: totals.totalPaise },
          { vendorName: 'Jal Engineering Works', amountPaise: 2_596_000 },
          { vendorName: 'Pune Pump Services', amountPaise: 2_750_000 },
        ],
        selectedQuotationNo: 1,
        status: 'ISSUED',
        orderDate: todayIn(now()),
        approvedAt: now(),
        issuedAt: now(),
        createdBy: null,
        updatedBy: null,
      },
      { transaction: t },
    );
    await PurchaseOrderLine.bulkCreate(
      lines.map(l => ({
        ...l,
        societyId,
        purchaseOrderId: po.id!,
        receivedQtyMilli: 0,
        createdBy: null,
        updatedBy: null,
      })),
      { transaction: t },
    );
    return number;
  });
  report.created.push(`${poNumber} ISSUED`);
  return report;
}
