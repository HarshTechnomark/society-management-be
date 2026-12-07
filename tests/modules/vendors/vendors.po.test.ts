import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import {
  AuditLog,
  LocationNode,
  PurchaseOrder,
  PurchaseOrderLine,
  closeDb,
  sequelize,
} from '../../../src/models';
import { drainQueues } from '../../../src/lib/queue';
import { advance } from '../../../src/lib/clock';
import { vendorsPortCalls } from '../../../src/modules/vendors/vendors.ports';
import { poForBilling } from '../../../src/modules/vendors/vendors.po.core';
import { autoClosePurchaseOrder } from '../../../src/modules/vendors/vendors.po.service';
import { renderPoPdf } from '../../../src/modules/vendors/vendors.po.jobs';
import { purchaseOrders } from '../../../src/modules/vendors/vendors.public';
import { placeholderFiles } from '../../../src/modules/societies/societies.ports';
import { idem } from '../../helpers/access';
import { gstinFor } from '../../helpers/society-setup';
import {
  VALID_GSTIN,
  makeAsset,
  makeBill,
  makeContract,
  makePurchaseOrder,
  makeVendor,
  resetVendors,
  sctx,
  vendorFile,
  vendorsWorld,
  type VendorsWorld,
} from '../../helpers/vendors';

afterAll(closeDb);
beforeEach(resetVendors);

const LINES = [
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
];
const body = (vendorId: number, o: Record<string, unknown> = {}) => ({
  vendorId,
  title: 'Pump seal replacement, Tower B sump',
  orderType: 'GOODS',
  ledgerAccountCode: '5320',
  lines: LINES,
  ...o,
});
let panSeq = 1000;
/** A distinct valid GSTIN (one per vendor: `uq_vendors_gstin`). */
const gst = (state = '27') => gstinFor(state, `AAPFU${++panSeq}F`);
const audits = (action: string) => AuditLog.count({ where: { action } });

async function create(w: VendorsWorld, vendorId: number, o: Record<string, unknown> = {}) {
  const r = await w.c('post', '/purchase-orders', body(vendorId, o), { headers: idem() });
  expect(r.status, JSON.stringify(r.body)).toBe(201);
  return r.body.data;
}
/** An ISSUED PO built through the factory (approval is covered by vendors.po-approval.test.ts). */
async function issued(w: VendorsWorld, o: Parameters<typeof makePurchaseOrder>[2] = {}) {
  const v = await makeVendor(w.sid, { gstin: VALID_GSTIN });
  const { po, lines } = await makePurchaseOrder(w.sid, v.id!, { status: 'ISSUED', ...o });
  return { v, po, lines };
}

describe('8.3.2 create and patch', () => {
  it('T21-03 computes every amount server side (8.3.2 example) and returns the detail with quotationSummary', async () => {
    const w = await vendorsWorld();
    const v = await makeVendor(w.sid, { gstin: VALID_GSTIN, legalName: 'Aqua Pumps and Engineers' });
    const node = await LocationNode.findOne({ where: { societyId: w.sid } });
    const d = await create(w, v.id!, {
      deliveryLocationNodeId: node?.id ?? undefined,
      quotations: [
        { vendorId: v.id, vendorName: 'Aqua Pumps and Engineers', amountPaise: 2_419_000 },
        { vendorName: 'Jal Engineering Works', amountPaise: 2_596_000 },
        { vendorName: 'Pune Pump Services', amountPaise: 2_750_000 },
      ],
      selectedQuotationNo: 1,
    });
    expect(d).toMatchObject({
      poNumber: null,
      status: 'DRAFT',
      isInterState: false,
      subtotalPaise: 2_050_000,
      cgstPaise: 184_500,
      sgstPaise: 184_500,
      igstPaise: 0,
      totalPaise: 2_419_000,
      quotationSummary: { count: 3, lowestNo: 1, selectedIsLowest: true },
      version: 1,
      warnings: [],
      vendor: { id: v.id, vendorCode: v.vendorCode, legalName: 'Aqua Pumps and Engineers', stateCode: '27' },
      societyStateCode: '27',
      pdfReady: false,
      createdBy: { id: w.adminId },
    });
    expect(
      d.lines.map((l: any) => [l.lineNo, l.taxableValuePaise, l.cgstPaise, l.sgstPaise, l.lineTotalPaise]),
    ).toEqual([
      [1, 1_800_000, 162_000, 162_000, 2_124_000],
      [2, 250_000, 22_500, 22_500, 295_000],
    ]);
    expect(d.quotations.map((q: any) => [q.no, q.isLowest, q.isSelected])).toEqual([
      [1, true, true],
      [2, false, false],
      [3, false, false],
    ]);
    expect(await audits('vendors.purchase_order.created')).toBe(1);
    expect(vendorsPortCalls.some(c => c.fn === 'reports.touch')).toBe(true);
  });

  it('BR-21-22 inter-state vendor gets IGST; unregistered vendor cannot charge GST', async () => {
    const w = await vendorsWorld();
    const ka = await makeVendor(w.sid, { gstin: gst('29') });
    const d = await create(w, ka.id!);
    expect(d).toMatchObject({
      isInterState: true,
      cgstPaise: 0,
      sgstPaise: 0,
      igstPaise: 369_000,
      totalPaise: 2_419_000,
    });
    const unreg = await makeVendor(w.sid);
    const r = await w.c('post', '/purchase-orders', body(unreg.id!), { headers: idem() });
    expect([r.status, r.body.code]).toEqual([422, 'GST_NOT_ALLOWED']);
    const zero = LINES.map(l => ({ ...l, gstRatePct: '0.0000' }));
    expect((await create(w, unreg.id!, { lines: zero })).totalPaise).toBe(2_050_000);
  });

  it('refuses inactive or blacklisted vendors, foreign contracts, bad ledger heads, assets of another society and another vendor’s quote', async () => {
    const w = await vendorsWorld();
    const v = await makeVendor(w.sid, { gstin: VALID_GSTIN });
    const post = (b: unknown) => w.c('post', '/purchase-orders', b, { headers: idem() });
    const susp = await makeVendor(w.sid, { status: 'SUSPENDED' });
    const black = await makeVendor(w.sid, { status: 'BLACKLISTED' });
    const zero = LINES.map(l => ({ ...l, gstRatePct: '0.0000' }));
    expect((await post(body(susp.id!, { lines: zero }))).body.code).toBe('VENDOR_NOT_ACTIVE');
    expect((await post(body(black.id!, { lines: zero }))).body.code).toBe('VENDOR_BLACKLISTED');
    expect((await post(body(999_999))).status).toBe(404);
    const other = await makeVendor(w.sid);
    const c = await makeContract(w.sid, other.id!);
    const draft = await makeContract(w.sid, v.id!, { status: 'DRAFT' });
    expect((await post(body(v.id!, { vendorContractId: c.id }))).body.code).toBe('CONTRACT_NOT_ACTIVE');
    expect((await post(body(v.id!, { vendorContractId: draft.id }))).body.code).toBe('CONTRACT_NOT_ACTIVE');
    const mine = await makeContract(w.sid, v.id!);
    expect((await post(body(v.id!, { vendorContractId: mine.id }))).status).toBe(201);
    const badLedger = await post(body(v.id!, { ledgerAccountCode: '4100' }));
    expect([badLedger.status, badLedger.body.code]).toEqual([422, 'INVALID_LEDGER_ACCOUNT']);
    const other2 = await vendorsWorld();
    const foreignAsset = await makeAsset(other2.sid);
    const lines = [{ ...LINES[0], assetId: foreignAsset.id }];
    expect((await post(body(v.id!, { lines }))).body.code).toBe('ASSET_NOT_FOUND');
    const mismatch = await post(
      body(v.id!, {
        quotations: [{ vendorId: other.id, vendorName: 'Other vendor', amountPaise: 100 }],
        selectedQuotationNo: 1,
      }),
    );
    expect([mismatch.status, mismatch.body.code]).toEqual([422, 'QUOTATION_VENDOR_MISMATCH']);
    const past = await post(body(v.id!, { expectedDeliveryDate: '2026-11-15' }));
    expect([past.status, past.body.code]).toEqual([400, 'VALIDATION_FAILED']);
    const amounts = await post({ ...body(v.id!), totalPaise: 5 });
    expect(amounts.status).toBe(400);
  });

  it('BR-21-23 patch replaces all lines, bumps the version, T21-39 a stale version is 409, a REJECTED PO goes back to DRAFT', async () => {
    const w = await vendorsWorld();
    const v = await makeVendor(w.sid, { gstin: VALID_GSTIN });
    const d = await create(w, v.id!);
    const p = await w.c('patch', `/purchase-orders/${d.id}`, {
      version: 1,
      lines: [LINES[1]],
      title: 'Labour only',
    });
    expect(p.status, JSON.stringify(p.body)).toBe(200);
    expect(p.body.data).toMatchObject({
      title: 'Labour only',
      version: 2,
      totalPaise: 295_000,
      warnings: [],
    });
    expect(p.body.data.lines).toHaveLength(1);
    expect(await PurchaseOrderLine.count({ where: { purchaseOrderId: d.id } })).toBe(1);
    const stale = await w.c('patch', `/purchase-orders/${d.id}`, { version: 1, title: 'Again' });
    expect([stale.status, stale.body.code]).toEqual([409, 'STALE_VERSION']);
    await PurchaseOrder.update({ status: 'REJECTED', decisionReason: 'Too costly' }, { where: { id: d.id } });
    const back = await w.c('patch', `/purchase-orders/${d.id}`, { version: 2, terms: 'Net 30' });
    expect(back.body.data).toMatchObject({
      status: 'DRAFT',
      terms: 'Net 30',
      version: 3,
      totalPaise: 295_000,
    });
    await PurchaseOrder.update({ status: 'ISSUED', poNumber: 'PO/2026-27/000009' }, { where: { id: d.id } });
    const locked = await w.c('patch', `/purchase-orders/${d.id}`, { version: 3, title: 'Nope' });
    expect([locked.status, locked.body.code]).toEqual([409, 'INVALID_STATE']);
    expect(await audits('vendors.purchase_order.updated')).toBe(2);
  });

  it('quotation files are VENDOR_DOCUMENT linked to the PO and come back as FileRefs', async () => {
    const w = await vendorsWorld();
    const v = await makeVendor(w.sid, { gstin: VALID_GSTIN });
    const fileId = vendorFile(w.sid, w.adminId, 'VENDOR_DOCUMENT', { name: 'quote.pdf' });
    const d = await create(w, v.id!, {
      quotations: [{ vendorName: 'Aqua', amountPaise: 2_419_000, fileId }],
      selectedQuotationNo: 1,
    });
    expect(d.quotations[0].file).toMatchObject({
      id: fileId,
      name: 'quote.pdf',
      contentType: 'application/pdf',
    });
    expect(d.quotations[0].file.url).toBeTruthy();
    const photo = vendorFile(w.sid, w.adminId, 'WORK_PHOTO');
    const bad = await w.c(
      'post',
      '/purchase-orders',
      body(v.id!, {
        quotations: [{ vendorName: 'Aqua', amountPaise: 1, fileId: photo }],
        selectedQuotationNo: 1,
      }),
      { headers: idem() },
    );
    expect([bad.status, bad.body.code]).toEqual([422, 'FILE_NOT_LINKABLE']);
  });
});

describe('8.3.1 list and detail, 8.3.3 delete', () => {
  it('lists with filters (status, q, vendor, awaitingBill) and sorts; another society’s PO is 404 (T21-31)', async () => {
    const w = await vendorsWorld();
    const v = await makeVendor(w.sid, { gstin: VALID_GSTIN });
    const v2 = await makeVendor(w.sid, { gstin: gst() });
    await create(w, v.id!, { title: 'Seal kit' });
    const rec = await makePurchaseOrder(w.sid, v2.id!, {
      status: 'RECEIVED',
      lines: [{ quantityMilli: 1000, ratePaise: 100_000, gstRatePct: '18.0000', receivedQtyMilli: 1000 }],
    });
    const all = await w.c('get', '/purchase-orders');
    expect(all.status).toBe(200);
    expect(all.body.data).toHaveLength(2);
    expect(all.body.pagination).toMatchObject({ total: 2, page: 1 });
    expect(all.body.data[0]).toMatchObject({
      id: rec.po.id,
      vendor: { id: v2.id },
      pdfReady: false,
      receivedValuePaise: 100_000,
    });
    const drafts = await w.c('get', '/purchase-orders', undefined, { query: { status: 'DRAFT' } });
    expect(drafts.body.data.map((x: any) => x.title)).toEqual(['Seal kit']);
    const q = await w.c('get', '/purchase-orders', undefined, { query: { q: rec.po.poNumber! } });
    expect(q.body.data.map((x: any) => x.id)).toEqual([rec.po.id]);
    const byVendor = await w.c('get', '/purchase-orders', undefined, { query: { vendorId: String(v.id) } });
    expect(byVendor.body.data).toHaveLength(1);
    const awaiting = await w.c('get', '/purchase-orders', undefined, { query: { awaitingBill: 'true' } });
    expect(awaiting.body.data.map((x: any) => x.id)).toEqual([rec.po.id]);
    const asc = await w.c('get', '/purchase-orders', undefined, {
      query: { sortBy: 'totalPaise', sortOrder: 'asc' },
    });
    expect(asc.body.data[0].id).toBe(rec.po.id);
    const other = await vendorsWorld();
    const ov = await makeVendor(other.sid, { gstin: VALID_GSTIN });
    const { po: foreign } = await makePurchaseOrder(other.sid, ov.id!, { status: 'ISSUED' });
    for (const [m, path, b] of [
      ['get', `/purchase-orders/${foreign.id}`, undefined],
      ['patch', `/purchase-orders/${foreign.id}`, { version: 1, title: 'Hijack' }],
      ['delete', `/purchase-orders/${foreign.id}`, { version: 1 }],
      ['post', `/purchase-orders/${foreign.id}/issue`, { version: 1 }],
      ['post', `/purchase-orders/${foreign.id}/close`, { version: 1, reason: 'Closing someone else’s' }],
      ['get', `/purchase-orders/${foreign.id}/pdf-url`, undefined],
      ['post', `/purchase-orders/${foreign.id}/submit`, { version: 1 }],
      ['post', `/purchase-orders/${foreign.id}/withdraw`, { version: 1, reason: 'Withdraw theirs' }],
      ['post', `/purchase-orders/${foreign.id}/cancel`, { version: 1, reason: 'Cancelling someone else’s' }],
    ] as const) {
      const r = await w.c(m, path, b, { headers: idem() });
      expect([path, r.status, r.body.code]).toEqual([path, 404, 'PURCHASE_ORDER_NOT_FOUND']);
    }
    const rcpt = await w.c(
      'post',
      `/purchase-orders/${foreign.id}/receipts`,
      { version: 1, receivedOn: '2026-11-16', lines: [{ lineId: 1, receivedQtyMilli: 1 }] },
      { headers: idem() },
    );
    expect(rcpt.body.code).toBe('PURCHASE_ORDER_NOT_FOUND');
    expect(all.body.data.some((x: any) => x.id === foreign.id)).toBe(false);
  });

  it('deletes a DRAFT (204, lines gone, audited); an ISSUED PO or one with a number is 409', async () => {
    const w = await vendorsWorld();
    const v = await makeVendor(w.sid, { gstin: VALID_GSTIN });
    const d = await create(w, v.id!);
    const del = await w.c('delete', `/purchase-orders/${d.id}`, { version: 1 });
    expect(del.status).toBe(204);
    expect(await PurchaseOrderLine.count({ where: { purchaseOrderId: d.id } })).toBe(0);
    expect(await audits('vendors.purchase_order.deleted')).toBe(1);
    const { po } = await makePurchaseOrder(w.sid, v.id!, { status: 'ISSUED' });
    const r = await w.c('delete', `/purchase-orders/${po.id}`, { version: 1 });
    expect([r.status, r.body.code]).toEqual([409, 'INVALID_STATE']);
  });

  it('permissions: the accountant creates but cannot edit; the committee member cannot see POs', async () => {
    const w = await vendorsWorld();
    const v = await makeVendor(w.sid, { gstin: VALID_GSTIN });
    const r = await w.accountant.c('post', '/purchase-orders', body(v.id!), { headers: idem() });
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    const p = await w.accountant.c('patch', `/purchase-orders/${r.body.data.id}`, {
      version: 1,
      title: 'Changed',
    });
    expect(p.status).toBe(403);
    expect((await w.owner.c('get', '/purchase-orders')).status).toBe(403);
  });
});

describe('8.3.5 issue, cancel, close and 8.3.7 PDF', () => {
  it('T21-37 issuing a DRAFT is 409; issue enqueues the PDF, pdf-url is 409 PDF_NOT_READY until the job ran', async () => {
    const w = await vendorsWorld();
    const v = await makeVendor(w.sid, { gstin: VALID_GSTIN });
    const d = await create(w, v.id!);
    const bad = await w.c('post', `/purchase-orders/${d.id}/issue`, { version: 1 });
    expect([bad.status, bad.body.code]).toEqual([409, 'INVALID_STATE']);
    const { po } = await makePurchaseOrder(w.sid, v.id!, { status: 'APPROVED' });
    const r = await w.c('post', `/purchase-orders/${po.id}/issue`, { version: 1 });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body.data).toMatchObject({
      id: po.id,
      status: 'ISSUED',
      poNumber: po.poNumber,
      version: 2,
      warnings: [],
    });
    const early = await w.c('get', `/purchase-orders/${po.id}/pdf-url`);
    expect([early.status, early.body.code]).toEqual([409, 'PDF_NOT_READY']);
    await drainQueues();
    await po.reload();
    expect(po.pdfFileId).toBeTruthy();
    expect(po.version).toBe(2);
    const file = placeholderFiles.get(Number(po.pdfFileId));
    expect(file?.purpose).toBe('VENDOR_DOCUMENT');
    expect(String(file?.content?.subarray(0, 5))).toBe('%PDF-');
    const url = await w.c('get', `/purchase-orders/${po.id}/pdf-url`);
    expect(url.status).toBe(200);
    expect(url.body.data.url).toBeTruthy();
    expect((await w.c('get', `/purchase-orders/${po.id}`)).body.data.pdfReady).toBe(true);
    expect(await renderPoPdf({ societyId: w.sid, purchaseOrderId: po.id })).toBe('skipped');
    expect(await audits('vendors.purchase_order.issued')).toBe(1);
  });

  it('BR-21-30 cancel needs step-up, no receipts and no live bill (409 PO_HAS_ACTIVITY)', async () => {
    const w = await vendorsWorld();
    const { v, po } = await issued(w);
    const withBill = await makePurchaseOrder(w.sid, v.id!, { status: 'ISSUED' });
    await makeBill(w.sid, v.id!, { purchaseOrderId: withBill.po.id, status: 'DRAFT' });
    const busy = await w.c('post', `/purchase-orders/${withBill.po.id}/cancel`, {
      version: 1,
      reason: 'Vendor cannot deliver',
    });
    expect([busy.status, busy.body.code]).toEqual([409, 'PO_HAS_ACTIVITY']);
    advance(6 * 60_000);
    const late = await w.c('post', `/purchase-orders/${po.id}/cancel`, {
      version: 1,
      reason: 'Vendor cannot deliver',
    });
    expect([late.status, late.body.code]).toEqual([401, 'REAUTH_REQUIRED']);
  });

  it('BR-21-30 cancel of an issued PO without activity keeps its number', async () => {
    const w = await vendorsWorld();
    const { po } = await issued(w);
    const r = await w.c('post', `/purchase-orders/${po.id}/cancel`, {
      version: 1,
      reason: 'Vendor cannot deliver',
    });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body.data).toEqual({ id: po.id, status: 'CANCELLED', version: 2 });
    await po.reload();
    expect(po.poNumber).toMatch(/^PO\//);
    expect(po.cancelReason).toBe('Vendor cannot deliver');
  });

  it('BR-21-31 close a partly received PO; pending bills block it', async () => {
    const w = await vendorsWorld();
    const v = await makeVendor(w.sid, { gstin: VALID_GSTIN });
    const lines = [
      { quantityMilli: 4000, ratePaise: 450_000, gstRatePct: '18.0000', receivedQtyMilli: 3000 },
    ];
    const { po } = await makePurchaseOrder(w.sid, v.id!, { status: 'PARTIALLY_RECEIVED', lines });
    const bill = await makeBill(w.sid, v.id!, { purchaseOrderId: po.id, status: 'PENDING_APPROVAL' });
    const busy = await w.c('post', `/purchase-orders/${po.id}/close`, {
      version: 1,
      reason: 'Last seal not needed',
    });
    expect([busy.status, busy.body.code]).toEqual([409, 'PO_HAS_ACTIVITY']);
    await bill.update({ status: 'APPROVED', billNo: 'VB/2026-27/000001' });
    const ok = await w.c('post', `/purchase-orders/${po.id}/close`, {
      version: 1,
      reason: 'Last seal not needed',
    });
    expect(ok.body.data).toEqual({ id: po.id, status: 'CLOSED', version: 2 });
    const again = await w.c(
      'post',
      `/purchase-orders/${po.id}/receipts`,
      {
        version: 2,
        receivedOn: '2026-11-16',
        lines: [{ lineId: 1, receivedQtyMilli: 4000 }],
      },
      { headers: idem() },
    );
    expect(again.body.code).toBe('INVALID_STATE');
  });
});

describe('8.3.6 receipts (BR-21-29)', () => {
  it('partial then full receipt; T21-16 above ordered is 422; decreasing needs a reason and cannot go below billed', async () => {
    const w = await vendorsWorld();
    const { po, lines } = await issued(w, {
      lines: [
        { quantityMilli: 4000, ratePaise: 450_000, gstRatePct: '18.0000' },
        { quantityMilli: 1000, ratePaise: 250_000, gstRatePct: '18.0000' },
      ],
    });
    const [l1, l2] = lines.map(l => l.id!);
    const post = (b: Record<string, unknown>) =>
      w.c(
        'post',
        `/purchase-orders/${po.id}/receipts`,
        { receivedOn: '2026-11-16', ...b },
        { headers: idem() },
      );
    const over = await post({ version: 1, lines: [{ lineId: l1, receivedQtyMilli: 4001 }] });
    expect([over.status, over.body.code]).toEqual([422, 'RECEIPT_EXCEEDS_ORDER']);
    const future = await post({
      version: 1,
      receivedOn: '2026-11-17',
      lines: [{ lineId: l1, receivedQtyMilli: 1 }],
    });
    expect(future.status).toBe(400);
    const part = await post({ version: 1, lines: [{ lineId: l1, receivedQtyMilli: 3000 }] });
    expect(part.status, JSON.stringify(part.body)).toBe(200);
    expect(part.body.data).toEqual({
      id: po.id,
      status: 'PARTIALLY_RECEIVED',
      receivedValuePaise: 1_350_000,
      lines: [
        { lineId: l1, receivedQtyMilli: 3000 },
        { lineId: l2, receivedQtyMilli: 0 },
      ],
      version: 2,
    });
    const full = await post({
      version: 2,
      lines: [
        { lineId: l1, receivedQtyMilli: 4000 },
        { lineId: l2, receivedQtyMilli: 1000 },
      ],
    });
    expect(full.body.data).toMatchObject({ status: 'RECEIVED', receivedValuePaise: 2_050_000, version: 3 });
    const noReason = await post({ version: 3, lines: [{ lineId: l2, receivedQtyMilli: 0 }] });
    expect(noReason.status).toBe(400);
    await PurchaseOrder.update({ billedTaxablePaise: 2_000_000 }, { where: { id: po.id } });
    const below = await post({
      version: 3,
      reason: 'Labour was not done',
      lines: [{ lineId: l2, receivedQtyMilli: 0 }],
    });
    expect([below.status, below.body.code]).toEqual([422, 'RECEIPT_BELOW_BILLED']);
    await PurchaseOrder.update({ billedTaxablePaise: 1_800_000 }, { where: { id: po.id } });
    const down = await post({
      version: 3,
      reason: 'Labour was not done',
      lines: [{ lineId: l2, receivedQtyMilli: 0 }],
    });
    expect(down.body.data).toMatchObject({ status: 'PARTIALLY_RECEIVED', receivedValuePaise: 1_800_000 });
    const foreignLine = await post({ version: 4, lines: [{ lineId: 999_999, receivedQtyMilli: 1 }] });
    expect(foreignLine.status).toBe(400);
    expect(await audits('vendors.purchase_order.received')).toBe(3);
    const detail = await w.c('get', `/purchase-orders/${po.id}`);
    expect(detail.body.data.lines.map((l: any) => l.receivedQtyMilli)).toEqual([4000, 0]);
    expect(detail.body.data.lastReceivedOn).toBe('2026-11-16');
  });

  it('a SERVICE order needs a WORK_PHOTO when quantities go up (COMPLETION_EVIDENCE_REQUIRED); the photo shows in receiptFiles', async () => {
    const w = await vendorsWorld();
    const { po, lines } = await issued(w);
    await po.update({ orderType: 'SERVICE' });
    const lineId = lines[0]!.id!;
    const post = (b: Record<string, unknown>) =>
      w.c(
        'post',
        `/purchase-orders/${po.id}/receipts`,
        { receivedOn: '2026-11-16', version: 1, ...b },
        { headers: idem() },
      );
    const none = await post({ lines: [{ lineId, receivedQtyMilli: 4000 }] });
    expect([none.status, none.body.code]).toEqual([422, 'COMPLETION_EVIDENCE_REQUIRED']);
    const doc = vendorFile(w.sid, w.adminId, 'VENDOR_DOCUMENT');
    const wrong = await post({ lines: [{ lineId, receivedQtyMilli: 4000 }], fileIds: [doc] });
    expect([wrong.status, wrong.body.code]).toEqual([422, 'FILE_NOT_LINKABLE']);
    const photo = vendorFile(w.sid, w.adminId, 'WORK_PHOTO', { name: 'done.jpg' });
    const ok = await post({ lines: [{ lineId, receivedQtyMilli: 4000 }], fileIds: [photo], note: 'Fitted' });
    expect(ok.body.data.status).toBe('RECEIVED');
    const d = await w.c('get', `/purchase-orders/${po.id}`);
    expect(d.body.data.receiptFiles).toMatchObject([
      { id: photo, name: 'done.jpg', contentType: 'image/jpeg' },
    ]);
  });

  it('feature gate: receipts need procurement.receipt_and_completion (STANDARD plan is 402 on every PO route)', async () => {
    const w = await vendorsWorld('STANDARD');
    const r = await w.c('get', '/purchase-orders');
    expect([r.status, r.body.code]).toEqual([402, 'FEATURE_NOT_IN_PLAN']);
  });
});

describe('helpers for part 21.3 and the vendor portal (8.11)', () => {
  it('poForBilling returns lines with received quantities and values; autoClosePurchaseOrder', async () => {
    const w = await vendorsWorld();
    const v = await makeVendor(w.sid, { gstin: VALID_GSTIN });
    const { po } = await makePurchaseOrder(w.sid, v.id!, {
      status: 'RECEIVED',
      lines: [{ quantityMilli: 2000, ratePaise: 100_001, gstRatePct: '18.0000', receivedQtyMilli: 2000 }],
    });
    const pb = await poForBilling(w.sid, po.id!);
    expect(pb).toMatchObject({
      id: po.id,
      vendorId: v.id,
      status: 'RECEIVED',
      receivedValuePaise: 200_002,
      lines: [
        {
          lineNo: 1,
          quantityMilli: 2000,
          receivedQtyMilli: 2000,
          receivedValuePaise: 200_002,
          ratePaise: 100_001,
        },
      ],
    });
    expect(await poForBilling(w.sid + 1000, po.id!)).toBeNull();
    const bill = await makeBill(w.sid, v.id!, {
      purchaseOrderId: po.id,
      status: 'APPROVED',
      taxableValuePaise: 200_002,
    });
    await makeBill(w.sid, v.id!, { purchaseOrderId: po.id, status: 'CANCELLED', taxableValuePaise: 5 });
    const ctx = sctx(w.society, w.adminId);
    await po.update({ billedTaxablePaise: 200_002 }); // 21.3 keeps this column (bills in PENDING_APPROVAL … PAID)
    expect(await sequelize.transaction(t => autoClosePurchaseOrder(ctx, po.id!, t))).toBe(false);
    await bill.update({ status: 'PAID', paidPaise: bill.netPayablePaise });
    expect(await sequelize.transaction(t => autoClosePurchaseOrder(ctx, po.id!, t))).toBe(true);
    await po.reload();
    expect(po.status).toBe('CLOSED');
    expect(await audits('vendors.purchase_order.closed')).toBe(1);
  });

  it('purchaseOrders.listForVendor / getForVendor: own issued POs only, 404 otherwise', async () => {
    const w = await vendorsWorld();
    const portal = w.committee.userId;
    const v = await makeVendor(w.sid, { gstin: VALID_GSTIN, portalUserId: portal, portalStatus: 'ENABLED' });
    const other = await makeVendor(w.sid, { gstin: gst() });
    const { po } = await makePurchaseOrder(w.sid, v.id!, { status: 'ISSUED' });
    await po.update({ issuedAt: new Date(), terms: 'Net 30' });
    await makePurchaseOrder(w.sid, v.id!, { status: 'APPROVED' });
    const { po: theirs } = await makePurchaseOrder(w.sid, other.id!, { status: 'ISSUED' });
    await theirs.update({ issuedAt: new Date() });
    const ctx = sctx(w.society, portal, { roleKey: 'vendor' });
    const list = await purchaseOrders.listForVendor(ctx, { page: 1, limit: 20 });
    expect(list.data.map(p => p.id)).toEqual([po.id]);
    const d = await purchaseOrders.getForVendor(ctx, po.id!);
    expect(d).toMatchObject({
      poNumber: po.poNumber,
      lines: [
        { quantity: '4', unit: 'NOS', ratePaise: 450_000, gstPercent: '18.0000', amountPaise: 2_124_000 },
      ],
      subtotalPaise: 1_800_000,
      gstPaise: 324_000,
      totalPaise: 2_124_000,
      terms: 'Net 30',
    });
    await expect(purchaseOrders.getForVendor(ctx, theirs.id!)).rejects.toMatchObject({
      code: 'PURCHASE_ORDER_NOT_FOUND',
    });
    const stranger = sctx(w.society, w.treasurer.userId);
    expect((await purchaseOrders.listForVendor(stranger, { page: 1, limit: 20 })).data).toEqual([]);
  });
});
