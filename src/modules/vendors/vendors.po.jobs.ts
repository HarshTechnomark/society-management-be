import { ApprovalAction, LocationNode, PurchaseOrder, Society, Vendor } from '../../models';
import { logger } from '../../lib/logger';
import { registerProcessor, type JobData } from '../../lib/queue';
import { FILE_PURPOSE, JOBS, VENDORS_QUEUE } from './vendors.constants';
import { n, poLines, vendorName } from './vendors.po.core';
import type { PoPdfModel } from './vendors.po.pdf';
import { vendorsPorts } from './vendors.ports';

/**
 * Part 21.2 job `vendors:render-po-pdf` (9.1): on issue, render the PO PDF, store it as `VENDOR_DOCUMENT` and set `pdfFileId`. Skips when the
 * PDF exists (idempotent; `jobId = po-pdf:<id>`). No feature check (9.1: `JOB_FEATURE` null). The PDF is drawn by `vendors.po.pdf.ts` through
 * the `renderer` port's `purchaseOrderPdf` (its default is the real drawing, set in `vendors.ports.ts`; tests may replace it).
 */

const join = (...parts: (string | null | undefined)[]) => parts.filter(Boolean).join(', ');

/** The data printed on the PO (8.3.7), from stored rows. */
export async function poPdfModel(societyId: number, purchaseOrderId: number): Promise<PoPdfModel | null> {
  const po = await PurchaseOrder.findOne({ where: { id: purchaseOrderId, societyId } });
  if (!po || !po.poNumber) return null;
  const [society, vendor, lines, location] = await Promise.all([
    Society.findByPk(societyId),
    Vendor.findOne({ where: { id: po.vendorId, societyId }, paranoid: false }),
    poLines(societyId, purchaseOrderId),
    po.deliveryLocationNodeId
      ? LocationNode.findOne({ where: { id: po.deliveryLocationNodeId, societyId }, attributes: ['name'] })
      : null,
  ]);
  const approvers = po.approvalRequestId
    ? await ApprovalAction.findAll({
        where: { societyId, requestId: po.approvalRequestId, action: ['APPROVED', 'AUTO_APPROVED'] },
        attributes: ['action', 'actorName'],
        order: [['id', 'ASC']],
      })
    : [];
  return {
    society: {
      name: society?.name ?? '',
      address: join(
        society?.addressLine1,
        society?.addressLine2,
        society?.city,
        society?.state,
        society?.pincode,
      ),
      gstin: society?.gstin ?? null,
    },
    poNumber: po.poNumber,
    orderDate: po.orderDate ?? '',
    title: po.title,
    orderType: po.orderType,
    expectedDeliveryDate: po.expectedDeliveryDate ?? null,
    deliveryLocation: location?.name ?? null,
    vendor: {
      vendorCode: vendor?.vendorCode ?? '',
      name: vendor ? vendorName(vendor) : '',
      address: join(vendor?.addressLine1, vendor?.addressLine2, vendor?.city, vendor?.pincode),
      gstin: vendor?.gstin ?? null,
      pan: vendor?.pan ?? null,
    },
    isInterState: !!po.isInterState,
    lines: lines.map(l => ({
      lineNo: n(l.lineNo),
      description: l.description,
      hsnSac: l.hsnSac ?? null,
      uom: l.uom,
      quantityMilli: n(l.quantityMilli),
      ratePaise: n(l.ratePaise),
      gstRatePct: String(l.gstRatePct),
      taxableValuePaise: n(l.taxableValuePaise),
      taxPaise: n(l.cgstPaise) + n(l.sgstPaise) + n(l.igstPaise),
      lineTotalPaise: n(l.lineTotalPaise),
    })),
    subtotalPaise: n(po.subtotalPaise),
    cgstPaise: n(po.cgstPaise),
    sgstPaise: n(po.sgstPaise),
    igstPaise: n(po.igstPaise),
    totalPaise: n(po.totalPaise),
    terms: po.terms ?? null,
    approvers: [
      ...new Set(approvers.map(a => (a.action === 'AUTO_APPROVED' ? 'Auto-approved' : (a.actorName ?? '')))),
    ].filter(Boolean),
  };
}

/** The processor (exported for tests). Returns what it did. */
export async function renderPoPdf(data: JobData): Promise<'rendered' | 'skipped'> {
  const societyId = Number(data.societyId);
  const purchaseOrderId = Number(data.purchaseOrderId);
  const po = await PurchaseOrder.findOne({ where: { id: purchaseOrderId, societyId } });
  if (!po || po.pdfFileId || !po.poNumber) return 'skipped';
  const model = await poPdfModel(societyId, purchaseOrderId);
  if (!model) return 'skipped';
  const ports = vendorsPorts();
  const content = await ports.renderer.purchaseOrderPdf({
    societyId,
    purchaseOrderId,
    model: model as unknown as Record<string, unknown>,
  });
  const { fileId } = await ports.files.storeSystemFile({
    societyId,
    purpose: FILE_PURPOSE.vendorDocument,
    name: `${po.poNumber.replace(/\//g, '-')}.pdf`,
    content,
    contentType: 'application/pdf',
    ownerUserId: po.issuedBy ? n(po.issuedBy) : null,
  });
  // a system column: no version bump (the office may be editing receipts meanwhile)
  const [count] = await PurchaseOrder.update(
    { pdfFileId: fileId },
    { where: { id: purchaseOrderId, societyId, pdfFileId: null } as never, silent: true },
  );
  if (!count) logger.info({ purchaseOrderId }, 'vendors render-po-pdf: PDF already set by another run');
  return 'rendered';
}

/** One line in `registerVendorsJobs()`. */
export function registerPoJobs(): void {
  registerProcessor(VENDORS_QUEUE, JOBS.renderPoPdf, renderPoPdf);
}
