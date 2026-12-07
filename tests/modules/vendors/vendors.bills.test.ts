import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { closeDb, PurchaseOrder, VendorBill } from '../../../src/models';
import { idem } from '../../helpers/access';
import {
  makeBill,
  makeContract,
  makePurchaseOrder,
  makeVendor,
  resetVendors,
  VALID_GSTIN,
  vendorFile,
  vendorsWorld,
  type VendorsWorld,
} from '../../helpers/vendors';

/** Part 21.3: vendor bill CRUD, three-way match (BR-21-36), TDS suggestion (BR-21-37), validation, isolation, idempotency. */
afterAll(closeDb);

let w: VendorsWorld;
beforeEach(async () => {
  await resetVendors();
  w = await vendorsWorld();
}, 180_000);

const body = (vendorId: number, o: Record<string, unknown> = {}) => ({
  vendorId,
  vendorInvoiceNo: 'sgl/1187',
  billDate: '2026-10-12',
  taxableValuePaise: 1_600_000,
  ...o,
});
const post = (b: Record<string, unknown>, c = w.c) => c('post', '/vendor-bills', b, { headers: idem() });
/** A REGULAR (GST registered, company PAN) lift vendor in state 27, like the spec example. */
const liftVendor = (o: Parameters<typeof makeVendor>[1] = {}) =>
  makeVendor(w.sid, { gstin: VALID_GSTIN, primaryCategory: 'LIFT', defaultTdsSection: '194C', ...o });

describe('8.4.3 create', () => {
  it('spec example: GST split, aggregate 194C TDS with prior bills, net payable, default due date and ledger head', async () => {
    const v = await liftVendor();
    const prior = await makeBill(w.sid, v.id, {
      status: 'APPROVED',
      taxableValuePaise: 9_600_000,
      cgstPaise: 0,
      billDate: '2026-09-01',
    });
    await prior.update({ tdsSection: '194C' });
    const res = await post(
      body(v.id, { cgstPaise: 144_000, sgstPaise: 144_000, tdsSection: '194C', totalPaise: 1_888_000 }),
    );
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    expect(res.body.message).toBe('Bill saved as draft');
    expect(res.body.data).toMatchObject({
      billNo: null,
      status: 'DRAFT',
      financialYear: '2026-27',
      dueDate: '2026-11-11',
      vendorInvoiceNo: 'SGL/1187',
      ledgerAccountCode: '5330',
      taxableValuePaise: 1_600_000,
      cgstPaise: 144_000,
      sgstPaise: 144_000,
      igstPaise: 0,
      roundOffPaise: 0,
      totalPaise: 1_888_000,
      tdsSection: '194C',
      tdsRatePct: '2.0000',
      tdsSuggestedPaise: 224_000,
      tdsPaise: 224_000,
      netPayablePaise: 1_664_000,
      paidPaise: 0,
      outstandingPaise: 1_664_000,
      matchStatus: 'NOT_APPLICABLE',
      purchaseOrder: null,
      vendor: { id: v.id, vendorCode: v.vendorCode, legalName: v.legalName, tradeName: null },
      tdsBreakdown: {
        section: '194C',
        ratePct: '2.0000',
        priorTaxablePaise: 9_600_000,
        priorTdsPaise: 0,
        thresholdCrossed: 'AGGREGATE',
      },
      createdBy: { id: w.adminId },
      payments: [],
      files: [],
      journal: null,
      approval: null,
      version: 1,
      warnings: [],
    });
    expect(res.body.data).not.toHaveProperty('vendorInvoiceNoKey');
  });

  it('8.4.2 tds-preview gives the same suggestion; unknown vendor is 404; a single 194C bill above 30,000 rupees (T21-05)', async () => {
    const v = await liftVendor();
    const p = await w.c('get', '/vendor-bills/tds-preview', undefined, {
      query: { vendorId: String(v.id), taxableValuePaise: '3000100', billDate: '2026-11-10' },
    });
    expect(p.status, JSON.stringify(p.body)).toBe(200);
    expect(p.body.data).toEqual({
      section: '194C',
      ratePct: '2.0000',
      priorTaxablePaise: 0,
      priorTdsPaise: 0,
      thresholdCrossed: 'SINGLE',
      suggestedTdsPaise: 60_000,
    });
    const j = await w.c('get', '/vendor-bills/tds-preview', undefined, {
      query: {
        vendorId: String(v.id),
        taxableValuePaise: '1500000',
        billDate: '2026-11-10',
        tdsSection: '194J',
      },
    });
    expect(j.body.data).toMatchObject({
      section: '194J',
      ratePct: '10.0000',
      thresholdCrossed: 'NONE',
      suggestedTdsPaise: 0,
    });
    const nf = await w.c('get', '/vendor-bills/tds-preview', undefined, {
      query: { vendorId: '99999999', taxableValuePaise: '100', billDate: '2026-11-10' },
    });
    expect([nf.status, nf.body.code]).toEqual([404, 'VENDOR_NOT_FOUND']);
  });

  it('no PAN means 20 % TDS; a TDS different from the suggestion needs a reason; TDS above taxable is refused', async () => {
    const v = await makeVendor(w.sid, { pan: null, defaultTdsSection: '194C' });
    const noReason = await post(body(v.id, { taxableValuePaise: 4_000_000, tdsPaise: 1000 }));
    expect([noReason.status, noReason.body.code]).toEqual([422, 'TDS_REASON_REQUIRED']);
    const tooMuch = await post(
      body(v.id, {
        taxableValuePaise: 4_000_000,
        tdsPaise: 4_000_001,
        tdsOverrideReason: 'Lower deduction certificate',
      }),
    );
    expect([tooMuch.status, tooMuch.body.code]).toEqual([422, 'TDS_INVALID']);
    const ok = await post(body(v.id, { taxableValuePaise: 4_000_000 }));
    expect(ok.body.data).toMatchObject({
      tdsRatePct: '20.0000',
      tdsSuggestedPaise: 800_000,
      tdsPaise: 800_000,
      tdsOverrideReason: null,
    });
    const over = await post(
      body(v.id, {
        vendorInvoiceNo: 'X-2',
        taxableValuePaise: 4_000_000,
        tdsPaise: 0,
        tdsOverrideReason: 'Lower deduction certificate',
      }),
    );
    expect(over.status, JSON.stringify(over.body)).toBe(201);
    expect(over.body.data).toMatchObject({
      tdsSuggestedPaise: 800_000,
      tdsPaise: 0,
      tdsOverrideReason: 'Lower deduction certificate',
    });
  });

  it('BR-21-34: GST not allowed for an unregistered vendor, split by state, total must match', async () => {
    const unreg = await makeVendor(w.sid);
    const gst = await post(body(unreg.id, { cgstPaise: 10, sgstPaise: 10 }));
    expect([gst.status, gst.body.code]).toEqual([422, 'GST_NOT_ALLOWED']);
    const v = await liftVendor();
    const uneven = await post(body(v.id, { cgstPaise: 144_000, sgstPaise: 100_000 }));
    expect([uneven.status, uneven.body.code]).toEqual([422, 'GST_SPLIT_INVALID']);
    const igstLocal = await post(body(v.id, { igstPaise: 288_000 }));
    expect([igstLocal.status, igstLocal.body.code]).toEqual([422, 'GST_SPLIT_INVALID']);
    const total = await post(body(v.id, { cgstPaise: 144_000, sgstPaise: 144_000, totalPaise: 1_888_001 }));
    expect([total.status, total.body.code]).toEqual([422, 'BILL_TOTAL_MISMATCH']);
    // a vendor of another state charges IGST only
    const ka = await makeVendor(w.sid, { gstin: '29AAPFU0939F1ZV', stateCode: '29', pan: 'AAPFU0939F' });
    const inter = await post(body(ka.id, { igstPaise: 288_000, roundOffPaise: -5 }));
    expect(inter.status, JSON.stringify(inter.body)).toBe(201);
    expect(inter.body.data).toMatchObject({ isInterState: true, totalPaise: 1_887_995 });
  });

  it('BR-21-32 / 33 / 35: dates, duplicate invoice per vendor and FY, ledger head, blacklisted vendor, contract', async () => {
    const v = await makeVendor(w.sid);
    const future = await post(body(v.id, { billDate: '2026-11-17' }));
    expect([future.status, future.body.code]).toEqual([422, 'DATE_OUT_OF_RANGE']);
    const old = await post(body(v.id, { billDate: '2025-11-15' }));
    expect([old.status, old.body.code]).toEqual([422, 'DATE_OUT_OF_RANGE']);
    const ledger = await post(body(v.id, { ledgerAccountCode: '4100' }));
    expect([ledger.status, ledger.body.code]).toEqual([422, 'INVALID_LEDGER_ACCOUNT']);
    const missing = await post(body(v.id, { ledgerAccountCode: '5999' }));
    expect([missing.status, missing.body.code]).toEqual([422, 'INVALID_LEDGER_ACCOUNT']);
    const first = await post(body(v.id));
    expect(first.status, JSON.stringify(first.body)).toBe(201);
    expect(first.body.data.ledgerAccountCode).toBe('5320');
    const dup = await post(body(v.id, { vendorInvoiceNo: ' SGL/1187 ' }));
    expect([dup.status, dup.body.code]).toEqual([409, 'DUPLICATE_VENDOR_INVOICE']);
    // another vendor, or the next FY, may reuse the number; a cancelled bill frees it
    const other = await makeVendor(w.sid);
    expect((await post(body(other.id))).status).toBe(201);
    await VendorBill.update(
      { status: 'CANCELLED', billNo: 'VB/2026-27/000999' },
      { where: { id: first.body.data.id } },
    );
    expect((await post(body(v.id))).status).toBe(201);

    const black = await makeVendor(w.sid, { status: 'BLACKLISTED' });
    const bl = await post(body(black.id));
    expect([bl.status, bl.body.code]).toEqual([422, 'VENDOR_BLACKLISTED']);
    const nf = await post(body(99_999_999));
    expect([nf.status, nf.body.code]).toEqual([404, 'VENDOR_NOT_FOUND']);
    const noContract = await post(body(v.id, { vendorInvoiceNo: 'C-1', vendorContractId: 99_999_999 }));
    expect([noContract.status, noContract.body.code]).toEqual([404, 'CONTRACT_NOT_FOUND']);
    const othersContract = await makeContract(w.sid, other.id);
    const wrong = await post(body(v.id, { vendorInvoiceNo: 'C-2', vendorContractId: othersContract.id }));
    expect([wrong.status, wrong.body.code]).toEqual([422, 'CONTRACT_NOT_ACTIVE']);
    const own = await makeContract(w.sid, v.id);
    const okC = await post(body(v.id, { vendorInvoiceNo: 'C-3', vendorContractId: own.id }));
    expect(okC.status).toBe(201);
    expect(okC.body.data.contract).toMatchObject({ id: own.id, status: 'ACTIVE' });
  });

  it('fileIds link VENDOR_INVOICE files (FileRef with a signed url); other purposes are refused', async () => {
    const v = await makeVendor(w.sid);
    const f = vendorFile(w.sid, w.adminId, 'VENDOR_INVOICE');
    const res = await post(body(v.id, { fileIds: [f] }));
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    expect(res.body.data.files).toEqual([
      {
        id: f,
        name: 'file.pdf',
        contentType: 'application/pdf',
        url: expect.any(String),
        expiresAt: expect.any(String),
      },
    ]);
    const wrong = vendorFile(w.sid, w.adminId, 'WORK_PHOTO');
    const bad = await post(body(v.id, { vendorInvoiceNo: 'F-2', fileIds: [wrong] }));
    expect([bad.status, bad.body.code]).toEqual([422, 'FILE_NOT_LINKABLE']);
  });

  it('T21-38 idempotency: same key and body replays one bill; same key with another body is 409', async () => {
    const v = await makeVendor(w.sid);
    const h = idem();
    const a = await w.c('post', '/vendor-bills', body(v.id), { headers: h });
    const b = await w.c('post', '/vendor-bills', body(v.id), { headers: h });
    expect(a.status).toBe(201);
    expect(b.body.data.id).toBe(a.body.data.id);
    expect(await VendorBill.count({ where: { societyId: w.sid } })).toBe(1);
    const c = await w.c('post', '/vendor-bills', body(v.id, { taxableValuePaise: 5 }), { headers: h });
    expect([c.status, c.body.code]).toEqual([409, 'IDEMPOTENCY_KEY_REUSED']);
    const none = await w.c('post', '/vendor-bills', body(v.id, { vendorInvoiceNo: 'N-1' }));
    expect(none.status).toBe(400);
  });
});

describe('BR-21-36 three-way match against received PO lines', () => {
  const po = async (
    vendorId: number,
    status: 'RECEIVED' | 'ISSUED' | 'DRAFT' | 'CLOSED' = 'RECEIVED',
    receivedQtyMilli = 1000,
  ) =>
    (
      await makePurchaseOrder(w.sid, vendorId, {
        status,
        lines: [{ quantityMilli: 1000, ratePaise: 2_050_000, gstRatePct: '0.0000', receivedQtyMilli }],
      })
    ).po;

  it('T21-17: taxable 2,100,000 vs billable 2,050,000 (tolerance 41,000) is VARIANCE; within tolerance is MATCHED', async () => {
    const v = await makeVendor(w.sid);
    const p = await po(v.id);
    const varRes = await post(body(v.id, { purchaseOrderId: p.id, taxableValuePaise: 2_100_000 }));
    expect(varRes.status, JSON.stringify(varRes.body)).toBe(201);
    expect(varRes.body.data).toMatchObject({
      matchStatus: 'VARIANCE',
      billableTaxablePaise: 2_050_000,
      purchaseOrder: { id: p.id, poNumber: p.poNumber },
      match: { billableTaxablePaise: 2_050_000, variancePaise: 50_000, tolerancePaise: 41_000 },
    });
    const okRes = await w.c('patch', `/vendor-bills/${varRes.body.data.id}`, {
      taxableValuePaise: 2_091_000,
      version: 1,
    });
    expect(okRes.status, JSON.stringify(okRes.body)).toBe(200);
    expect(okRes.body.data).toMatchObject({
      matchStatus: 'MATCHED',
      version: 2,
      match: { variancePaise: 41_000 },
    });
  });

  it("billable = received value from the lines minus the taxable of the PO's other counted bills", async () => {
    const v = await makeVendor(w.sid);
    const p = await po(v.id, 'RECEIVED', 500); // received 1,025,000
    await makeBill(w.sid, v.id, {
      status: 'PENDING_APPROVAL',
      purchaseOrderId: p.id,
      taxableValuePaise: 600_000,
      cgstPaise: 0,
    });
    await makeBill(w.sid, v.id, {
      status: 'REJECTED',
      purchaseOrderId: p.id,
      taxableValuePaise: 900_000,
      cgstPaise: 0,
    });
    await makeBill(w.sid, v.id, {
      status: 'DRAFT',
      purchaseOrderId: p.id,
      taxableValuePaise: 900_000,
      cgstPaise: 0,
    });
    const res = await post(body(v.id, { purchaseOrderId: p.id, taxableValuePaise: 425_000 }));
    expect(res.body.data).toMatchObject({ matchStatus: 'MATCHED', billableTaxablePaise: 425_000 });
    const none = await post(body(v.id, { vendorInvoiceNo: 'NOPO', taxableValuePaise: 1 }));
    expect(none.body.data).toMatchObject({ matchStatus: 'NOT_APPLICABLE', billableTaxablePaise: null });
  });

  it('PO of another vendor, PO not billable, unknown PO; the PO ledger head is the default', async () => {
    const v = await makeVendor(w.sid);
    const other = await makeVendor(w.sid);
    const theirs = await po(other.id);
    const mm = await post(body(v.id, { purchaseOrderId: theirs.id }));
    expect([mm.status, mm.body.code]).toEqual([422, 'PO_VENDOR_MISMATCH']);
    const draft = await po(v.id, 'DRAFT', 0);
    const nb = await post(body(v.id, { purchaseOrderId: draft.id }));
    expect([nb.status, nb.body.code]).toEqual([422, 'PO_NOT_BILLABLE']);
    const closed = await po(v.id, 'CLOSED');
    expect((await post(body(v.id, { purchaseOrderId: closed.id }))).body.code).toBe('PO_NOT_BILLABLE');
    const nf = await post(body(v.id, { purchaseOrderId: 99_999_999 }));
    expect([nf.status, nf.body.code]).toEqual([404, 'PURCHASE_ORDER_NOT_FOUND']);
    const issued = await po(v.id, 'ISSUED', 0);
    await PurchaseOrder.update({ ledgerAccountCode: '5340' }, { where: { id: issued.id } });
    const res = await post(
      body(v.id, { purchaseOrderId: issued.id, varianceReason: 'Advance bill before delivery' }),
    );
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    expect(res.body.data).toMatchObject({
      ledgerAccountCode: '5340',
      matchStatus: 'VARIANCE',
      billableTaxablePaise: 0,
    });
  });
});

describe('8.4.3 patch, 8.4.4 delete, 8.4.1 list and detail', () => {
  it('patch: version, editable states, REJECTED becomes DRAFT, TDS follows the new suggestion', async () => {
    const v = await makeVendor(w.sid, { pan: 'AAPFU0939F', defaultTdsSection: '194C' });
    const c = await post(body(v.id, { taxableValuePaise: 1_000_000 }));
    const id = c.body.data.id;
    expect(c.body.data.tdsPaise).toBe(0);
    const stale = await w.c('patch', `/vendor-bills/${id}`, { description: 'x', version: 9 });
    expect([stale.status, stale.body.code]).toEqual([409, 'STALE_VERSION']);
    const up = await w.c('patch', `/vendor-bills/${id}`, {
      taxableValuePaise: 3_500_000,
      dueDate: '2026-12-31',
      version: 1,
    });
    expect(up.status, JSON.stringify(up.body)).toBe(200);
    expect(up.body.data).toMatchObject({
      tdsSuggestedPaise: 70_000,
      tdsPaise: 70_000,
      dueDate: '2026-12-31',
      version: 2,
      warnings: [],
    });
    await VendorBill.update({ status: 'REJECTED', decisionReason: 'Wrong amount' }, { where: { id } });
    const back = await w.c('patch', `/vendor-bills/${id}`, { description: 'Fixed', version: 2 });
    expect(back.body.data).toMatchObject({ status: 'DRAFT', description: 'Fixed', version: 3 });
    await VendorBill.update({ status: 'APPROVED', billNo: 'VB/2026-27/000001' }, { where: { id } });
    const locked = await w.c('patch', `/vendor-bills/${id}`, { description: 'Again', version: 3 });
    expect([locked.status, locked.body.code]).toEqual([409, 'INVALID_STATE']);
  });

  it('delete: DRAFT or REJECTED without a number; approved bills stay', async () => {
    const v = await makeVendor(w.sid);
    const c = await post(body(v.id));
    const del = await w.c('delete', `/vendor-bills/${c.body.data.id}`, { version: 1 });
    expect(del.status).toBe(204);
    expect((await w.c('get', `/vendor-bills/${c.body.data.id}`)).status).toBe(404);
    const appr = await makeBill(w.sid, v.id, { status: 'APPROVED' });
    const no = await w.c('delete', `/vendor-bills/${appr.id}`, { version: 1 });
    expect([no.status, no.body.code]).toEqual([409, 'INVALID_STATE']);
  });

  it('list: filters, search, dueBefore, sorting and pagination; detail shapes', async () => {
    const v = await makeVendor(w.sid);
    const other = await makeVendor(w.sid);
    const a = await makeBill(w.sid, v.id, {
      status: 'APPROVED',
      vendorInvoiceNo: 'AAA/1',
      billDate: '2026-11-01',
    });
    await makeBill(w.sid, v.id, { status: 'DRAFT', vendorInvoiceNo: 'BBB/2', billDate: '2026-11-05' });
    await makeBill(w.sid, other.id, {
      status: 'PAID',
      vendorInvoiceNo: 'CCC/3',
      billDate: '2026-11-03',
      paidPaise: 1_888_000,
    });
    const all = await w.c('get', '/vendor-bills');
    expect(all.status).toBe(200);
    expect(all.body.data.map((b: any) => b.vendorInvoiceNo)).toEqual(['BBB/2', 'CCC/3', 'AAA/1']);
    expect(all.body.pagination).toMatchObject({ page: 1, total: 3 });
    expect(all.body.data[2]).toEqual({
      id: a.id,
      billNo: a.billNo,
      vendor: { id: v.id, vendorCode: v.vendorCode, legalName: v.legalName, tradeName: null },
      vendorInvoiceNo: 'AAA/1',
      billDate: '2026-11-01',
      dueDate: '2026-12-10',
      status: 'APPROVED',
      matchStatus: 'NOT_APPLICABLE',
      totalPaise: 1_888_000,
      netPayablePaise: 1_888_000,
      paidPaise: 0,
      outstandingPaise: 1_888_000,
      purchaseOrder: null,
    });
    const q = (query: Record<string, string | number>) =>
      w.c('get', '/vendor-bills', undefined, {
        query: Object.fromEntries(Object.entries(query).map(([k, x]) => [k, String(x)])),
      });
    expect((await q({ vendorId: other.id })).body.data.map((b: any) => b.vendorInvoiceNo)).toEqual(['CCC/3']);
    expect((await q({ status: 'APPROVED,PAID' })).body.data).toHaveLength(2);
    expect((await q({ q: 'bbb' })).body.data.map((b: any) => b.vendorInvoiceNo)).toEqual(['BBB/2']);
    expect((await q({ dueBefore: '2026-12-31' })).body.data.map((b: any) => b.vendorInvoiceNo)).toEqual([
      'AAA/1',
    ]);
    expect(
      (await q({ sortBy: 'billDate', sortOrder: 'asc', limit: 1, page: 2 })).body.data.map(
        (b: any) => b.vendorInvoiceNo,
      ),
    ).toEqual(['CCC/3']);
    expect((await q({ financialYear: '2025-26' })).body.data).toEqual([]);
    const bad = await q({ status: 'NOPE' });
    expect(bad.status).toBe(400);
  });

  it("T21-31 isolation: another society's bill is 404 VENDOR_BILL_NOT_FOUND on every id route", async () => {
    const other = await vendorsWorld();
    const ov = await makeVendor(other.sid);
    const ob = await makeBill(other.sid, ov.id, { status: 'APPROVED' });
    const calls: [string, string, unknown][] = [
      ['get', `/vendor-bills/${ob.id}`, undefined],
      ['patch', `/vendor-bills/${ob.id}`, { description: 'x', version: 1 }],
      ['delete', `/vendor-bills/${ob.id}`, { version: 1 }],
      ['post', `/vendor-bills/${ob.id}/submit`, { version: 1 }],
      ['post', `/vendor-bills/${ob.id}/withdraw`, { reason: 'Not needed', version: 1 }],
    ];
    for (const [m, p, b] of calls) {
      const r = await w.c(m as never, p, b, { headers: idem() });
      expect([m, p, r.status, r.body.code]).toEqual([m, p, 404, 'VENDOR_BILL_NOT_FOUND']);
    }
    const cancel = await w.treasurer.c(
      'post',
      `/vendor-bills/${ob.id}/cancel`,
      { reason: 'Entered twice by mistake', version: 1 },
      { headers: idem() },
    );
    expect([cancel.status, cancel.body.code]).toEqual([404, 'VENDOR_BILL_NOT_FOUND']);
    const vendorOfB = await post(body(ov.id));
    expect([vendorOfB.status, vendorOfB.body.code]).toEqual([404, 'VENDOR_NOT_FOUND']);
    expect((await w.c('get', '/vendor-bills')).body.data).toEqual([]);
  });

  it('permissions: resident 403; facility manager cannot cancel (T21-33); accountant records bills', async () => {
    const v = await makeVendor(w.sid);
    expect((await w.owner.c('get', '/vendor-bills')).status).toBe(403);
    const acc = await post(body(v.id), w.accountant.c);
    expect(acc.status, JSON.stringify(acc.body)).toBe(201);
    const appr = await makeBill(w.sid, v.id, { status: 'APPROVED' });
    const fm = await w.facilityManager.c(
      'post',
      `/vendor-bills/${appr.id}/cancel`,
      { reason: 'Entered twice by mistake', version: 1 },
      { headers: idem() },
    );
    expect([fm.status, fm.body.code]).toEqual([403, 'PERMISSION_DENIED']);
  });
});
