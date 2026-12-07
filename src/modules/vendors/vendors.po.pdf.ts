import { formatRupees } from '../../lib/money';
import { amountInWords } from '../platform-billing/platform-billing.pdf';
import { PAGE_H, PAGE_W, PdfDoc } from '../platform-billing/platform-billing.pdf-writer';

/**
 * Part 21.2: the PO PDF (8.3.7): society name and GSTIN, PO number and date, vendor and GSTIN, lines with HSN/SAC, GST split, totals in words,
 * terms and approver names from module 14. Same dependency-free writer as the module 06 / 11 PDFs (A4, Helvetica). Rendered once on issue.
 */
export interface PoPdfModel {
  society: { name: string; address: string; gstin: string | null };
  poNumber: string;
  orderDate: string;
  title: string;
  orderType: string;
  expectedDeliveryDate: string | null;
  deliveryLocation: string | null;
  vendor: { vendorCode: string; name: string; address: string; gstin: string | null; pan: string | null };
  isInterState: boolean;
  lines: {
    lineNo: number;
    description: string;
    hsnSac: string | null;
    uom: string;
    quantityMilli: number;
    ratePaise: number;
    gstRatePct: string;
    taxableValuePaise: number;
    taxPaise: number;
    lineTotalPaise: number;
  }[];
  subtotalPaise: number;
  cgstPaise: number;
  sgstPaise: number;
  igstPaise: number;
  totalPaise: number;
  terms: string | null;
  approvers: string[];
}

const rs = (p: number) => formatRupees(p);
const qty = (milli: number) => (milli / 1000).toFixed(3).replace(/\.?0+$/, '');
const pct = (r: string) => `${Number(r).toString()}%`;

/** Splits text into lines of at most `max` characters on spaces (terms block). */
function wrap(text: string, max: number): string[] {
  const out: string[] = [];
  for (const para of text.split(/\r?\n/)) {
    let line = '';
    for (const word of para.split(/\s+/)) {
      if ((line + ' ' + word).trim().length > max) {
        if (line) out.push(line);
        line = word;
      } else line = (line + ' ' + word).trim();
    }
    out.push(line);
  }
  return out;
}

export function renderPurchaseOrderPdf(m: PoPdfModel): Buffer {
  const d = new PdfDoc();
  const L = 40;
  const R = PAGE_W - 40;
  let y = 52;
  d.text(L, y, m.society.name, { size: 15, bold: true, maxWidth: 330 });
  d.text(R, y, 'PURCHASE ORDER', { size: 14, bold: true, align: 'right' });
  y += 16;
  d.text(L, y, m.society.address, { size: 8.5, maxWidth: 330 });
  d.text(R, y, `No: ${m.poNumber}`, { size: 10, bold: true, align: 'right' });
  y += 12;
  if (m.society.gstin) d.text(L, y, `GSTIN: ${m.society.gstin}`, { size: 8.5 });
  d.text(R, y, `Date: ${m.orderDate}`, { size: 9, align: 'right' });
  y += 12;
  if (m.expectedDeliveryDate)
    d.text(R, y, `Delivery by: ${m.expectedDeliveryDate}`, { size: 9, align: 'right' });
  y += 10;
  d.line(L, y, R, y, 1);
  y += 16;
  d.text(L, y, 'Vendor', { size: 8.5, bold: true });
  d.text(320, y, 'Order', { size: 8.5, bold: true });
  y += 13;
  d.text(L, y, `${m.vendor.name} (${m.vendor.vendorCode})`, { size: 10.5, bold: true, maxWidth: 270 });
  d.text(320, y, m.title, { size: 10, bold: true, maxWidth: R - 320 });
  y += 12;
  d.text(L, y, m.vendor.address, { size: 8.5, maxWidth: 270 });
  d.text(320, y, `Type: ${m.orderType.toLowerCase()}`, { size: 9 });
  y += 12;
  if (m.vendor.gstin) d.text(L, y, `GSTIN: ${m.vendor.gstin}`, { size: 8.5 });
  else if (m.vendor.pan) d.text(L, y, `PAN: ${m.vendor.pan}`, { size: 8.5 });
  if (m.deliveryLocation) d.text(320, y, `Deliver to: ${m.deliveryLocation}`, { size: 9, maxWidth: R - 320 });
  y += 12;
  d.text(L, y, m.isInterState ? 'Inter-state supply (IGST)' : 'Intra-state supply (CGST + SGST)', {
    size: 8.5,
  });
  y += 20;

  const col = { no: L + 2, desc: L + 20, hsn: 260, qty: 330, rate: 395, gst: 430, tax: 490, total: R };
  const header = (): void => {
    d.rect(L, y - 11, R - L, 16, 0.92);
    d.text(col.no, y, '#', { size: 8, bold: true });
    d.text(col.desc, y, 'Description', { size: 8, bold: true });
    d.text(col.hsn, y, 'HSN/SAC', { size: 8, bold: true });
    d.text(col.qty, y, 'Qty', { size: 8, bold: true, align: 'right' });
    d.text(col.rate, y, 'Rate', { size: 8, bold: true, align: 'right' });
    d.text(col.gst, y, 'GST', { size: 8, bold: true, align: 'right' });
    d.text(col.tax, y, 'Taxable', { size: 8, bold: true, align: 'right' });
    d.text(col.total, y, 'Amount', { size: 8, bold: true, align: 'right' });
    y += 16;
  };
  header();
  for (const l of m.lines) {
    if (y > PAGE_H - 230) {
      d.addPage();
      y = 60;
      header();
    }
    d.text(col.no, y, String(l.lineNo), { size: 8.5 });
    d.text(col.desc, y, l.description, { size: 8.5, maxWidth: col.hsn - col.desc - 6 });
    d.text(col.hsn, y, l.hsnSac ?? '', { size: 8.5 });
    d.text(col.qty, y, `${qty(l.quantityMilli)} ${l.uom}`, { size: 8.5, align: 'right' });
    d.text(col.rate, y, rs(l.ratePaise), { size: 8.5, align: 'right' });
    d.text(col.gst, y, pct(l.gstRatePct), { size: 8.5, align: 'right' });
    d.text(col.tax, y, rs(l.taxableValuePaise), { size: 8.5, align: 'right' });
    d.text(col.total, y, rs(l.lineTotalPaise), { size: 8.5, align: 'right' });
    y += 14;
  }
  d.line(L, y - 4, R, y - 4);
  y += 10;
  const sum = (label: string, paise: number, bold = false) => {
    d.text(R - 110, y, label, { size: bold ? 10 : 9, bold, align: 'right' });
    d.text(R, y, rs(paise), { size: bold ? 10 : 9, bold, align: 'right' });
    y += bold ? 16 : 13;
  };
  sum('Taxable value', m.subtotalPaise);
  if (m.isInterState) sum('IGST', m.igstPaise);
  else {
    sum('CGST', m.cgstPaise);
    sum('SGST', m.sgstPaise);
  }
  sum('Order total', m.totalPaise, true);
  d.text(L, y, `Amount in words: ${amountInWords(m.totalPaise)}`, { size: 9, maxWidth: R - L });
  y += 20;
  if (m.terms) {
    d.text(L, y, 'Terms', { size: 9, bold: true });
    y += 12;
    for (const line of wrap(m.terms, 110).slice(0, 20)) {
      if (y > PAGE_H - 80) {
        d.addPage();
        y = 60;
      }
      d.text(L, y, line, { size: 8.5, maxWidth: R - L });
      y += 11;
    }
    y += 8;
  }
  if (y > PAGE_H - 80) {
    d.addPage();
    y = 60;
  }
  d.text(L, y, 'Approved by', { size: 9, bold: true });
  y += 12;
  d.text(L, y, m.approvers.length ? m.approvers.join(', ') : 'Approved under the society approval rules', {
    size: 9,
    maxWidth: R - L,
  });
  d.text(R, PAGE_H - 40, 'Computer-generated purchase order', { size: 7.5, align: 'right' });
  return d.build(`Purchase order ${m.poNumber}`);
}
