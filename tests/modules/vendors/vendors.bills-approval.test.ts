import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { QueryTypes } from 'sequelize';
import {
  ApprovalRequest,
  closeDb,
  JournalEntry,
  PurchaseOrder,
  sequelize,
  Society,
  VendorBill,
} from '../../../src/models';
import { seedBills } from '../../../src/modules/vendors/vendors.bills.seed';
import { setNow } from '../../../src/lib/clock';
import { vendorsPortCalls } from '../../../src/modules/vendors/vendors.ports';
import { idem } from '../../helpers/access';
import { approve, autoApproveType, decideOver, reject, requestChanges } from '../../helpers/approvals-decide';
import { setSetting } from '../../helpers/billing-runs';
import {
  makeBill,
  makePurchaseOrder,
  makeVendor,
  resetVendors,
  VALID_GSTIN,
  vendorFile,
  vendorsWorld,
  type VendorsWorld,
} from '../../helpers/vendors';

/** Part 21.3: submit (BR-21-40), module 14 decisions and posting (BR-21-41), withdraw, cancel (BR-21-44), cache hook (T21-47). */
afterAll(closeDb);

let w: VendorsWorld;
beforeEach(async () => {
  await resetVendors();
  w = await vendorsWorld();
}, 180_000);

const lift = () =>
  makeVendor(w.sid, { gstin: VALID_GSTIN, primaryCategory: 'LIFT', defaultTdsSection: '194C' });
/** Spec 8.4.3 bill with a prior 9,600,000 of 194C this FY: TDS 224,000, net 1,664,000. */
async function specBill(c = w.c, o: Record<string, unknown> = {}) {
  const v = await lift();
  const prior = await makeBill(w.sid, v.id, {
    status: 'PAID',
    taxableValuePaise: 9_600_000,
    cgstPaise: 0,
    billDate: '2026-09-01',
    paidPaise: 9_600_000,
  });
  await prior.update({ tdsSection: '194C' });
  const res = await c(
    'post',
    '/vendor-bills',
    {
      vendorId: v.id,
      vendorInvoiceNo: 'SGL/1187',
      billDate: '2026-10-12',
      taxableValuePaise: 1_600_000,
      cgstPaise: 144_000,
      sgstPaise: 144_000,
      fileIds: [vendorFile(w.sid, w.adminId, 'VENDOR_INVOICE')],
      ...o,
    },
    { headers: idem() },
  );
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  return { v, id: res.body.data.id as number };
}
const submit = (id: number, version: number, c = w.c) =>
  c('post', `/vendor-bills/${id}/submit`, { version }, { headers: idem() });
async function journalLines(billId: number) {
  return sequelize.query<{ code: string; debitPaise: string; creditPaise: string }>(
    `SELECT a.code, l.debitPaise, l.creditPaise FROM journal_entries e JOIN journal_lines l ON l.journalEntryId = e.id
       JOIN ledger_accounts a ON a.id = l.ledgerAccountId
      WHERE e.refType = 'vendor_bill' AND e.refId = :id AND e.reversalOfId IS NULL ORDER BY l.lineNo`,
    { replacements: { id: String(billId) }, type: QueryTypes.SELECT },
  );
}
const asNum = (rows: { code: string; debitPaise: string; creditPaise: string }[]) =>
  rows.map(r => [r.code, Number(r.debitPaise), Number(r.creditPaise)]);

describe('8.4.5 submit and module 14 decisions', () => {
  it('T21-18: submit → PENDING_APPROVAL; approval posts the journal and numbers the bill', async () => {
    const { v, id } = await specBill();
    const s = await submit(id, 1);
    expect(s.status, JSON.stringify(s.body)).toBe(200);
    expect(s.body.data).toMatchObject({
      id,
      status: 'PENDING_APPROVAL',
      billNo: null,
      matchStatus: 'NOT_APPLICABLE',
      warnings: [],
    });
    const req = (await ApprovalRequest.findByPk(s.body.data.approvalRequestId))!;
    expect(req).toMatchObject({
      type: 'VENDOR_BILL',
      entityType: 'vendor_bill',
      entityId: id,
      title: `${v.legalName} · SGL/1187`,
    });
    expect(Number(req.amountPaise)).toBe(1_888_000);
    expect(req.payload).toMatchObject({
      vendorId: v.id,
      matchStatus: 'NOT_APPLICABLE',
      tdsPaise: 224_000,
      netPayablePaise: 1_664_000,
    });
    const again = await w.c('patch', `/vendor-bills/${id}`, { description: 'x', version: 2 });
    expect([again.status, again.body.code]).toEqual([409, 'INVALID_STATE']);

    const d = await decideOver(w.treasurer.c as never, req.id);
    expect(d.status, JSON.stringify(d.body)).toBe(200);
    const b = (await VendorBill.findByPk(id))!;
    expect(b.status).toBe('APPROVED');
    expect(b.billNo).toMatch(/^VB\/2026-27\/\d{6}$/);
    expect(b.postedOn).toBe('2026-10-12');
    expect(Number(b.claimedGstPaise)).toBe(0);
    expect(asNum(await journalLines(id))).toEqual([
      ['5330', 1_888_000, 0],
      ['2110', 0, 1_664_000],
      ['2140', 0, 224_000],
    ]);
    const detail = await w.c('get', `/vendor-bills/${id}`);
    expect(detail.body.data).toMatchObject({
      status: 'APPROVED',
      billNo: b.billNo,
      journal: { voucherNo: expect.any(String) },
    });
    expect(detail.body.data.approval).toMatchObject({ status: 'APPROVED' });
  });

  it('BR-21-41 with finance.gstInputClaimable: GST goes to 1410; a period locked after submit posts today', async () => {
    await setSetting(w.sid, 'finance.gstInputClaimable', true);
    const { id } = await specBill();
    const s = await submit(id, 1);
    await sequelize.query('UPDATE society_balances SET booksLockedThrough = ? WHERE societyId = ?', {
      replacements: ['2026-10-31', w.sid],
    });
    await approve(s.body.data.approvalRequestId);
    const b = (await VendorBill.findByPk(id))!;
    expect([b.status, b.postedOn, Number(b.claimedGstPaise)]).toEqual(['APPROVED', '2026-11-16', 288_000]);
    expect(asNum(await journalLines(id))).toEqual([
      ['5330', 1_600_000, 0],
      ['1410', 288_000, 0],
      ['2110', 0, 1_664_000],
      ['2140', 0, 224_000],
    ]);
  });

  it('BR-21-40 guards: bill copy, locked period, blacklisted vendor, variance reason (VARIANCE category), stale version', async () => {
    const v = await makeVendor(w.sid);
    const { po } = await makePurchaseOrder(w.sid, v.id, {
      status: 'RECEIVED',
      lines: [{ quantityMilli: 1000, ratePaise: 2_050_000, gstRatePct: '0.0000', receivedQtyMilli: 1000 }],
    });
    const c = await w.c(
      'post',
      '/vendor-bills',
      {
        vendorId: v.id,
        purchaseOrderId: po.id,
        vendorInvoiceNo: 'V/1',
        billDate: '2026-11-10',
        taxableValuePaise: 2_100_000,
      },
      { headers: idem() },
    );
    const id = c.body.data.id;
    expect((await submit(id, 9)).body.code).toBe('STALE_VERSION');
    const noCopy = await submit(id, 1);
    expect([noCopy.status, noCopy.body.code]).toEqual([422, 'BILL_COPY_REQUIRED']);
    await w.c('patch', `/vendor-bills/${id}`, {
      fileIds: [vendorFile(w.sid, w.adminId, 'VENDOR_INVOICE')],
      version: 1,
    });
    const noReason = await submit(id, 2);
    expect([noReason.status, noReason.body.code]).toEqual([422, 'BILL_VARIANCE_REASON_REQUIRED']);
    await w.c('patch', `/vendor-bills/${id}`, { varianceReason: 'Extra labour agreed on site', version: 2 });
    await sequelize.query('UPDATE society_balances SET booksLockedThrough = ? WHERE societyId = ?', {
      replacements: ['2026-11-10', w.sid],
    });
    const locked = await submit(id, 3);
    expect([locked.status, locked.body.code]).toEqual([409, 'PERIOD_LOCKED']);
    await sequelize.query('UPDATE society_balances SET booksLockedThrough = NULL WHERE societyId = ?', {
      replacements: [w.sid],
    });
    await v.update({ status: 'BLACKLISTED' });
    expect((await submit(id, 3)).body.code).toBe('VENDOR_BLACKLISTED');
    await v.update({ status: 'SUSPENDED' });
    const ok = await submit(id, 3);
    expect(ok.status, JSON.stringify(ok.body)).toBe(200);
    expect(ok.body.data).toMatchObject({ status: 'PENDING_APPROVAL', matchStatus: 'VARIANCE' });
    const req = (await ApprovalRequest.findByPk(ok.body.data.approvalRequestId))!;
    expect(req.categoryKey).toBe('VARIANCE');
    // PO billed amount counts the pending bill (BR-21-41)
    expect(Number((await PurchaseOrder.findByPk(po.id))!.billedTaxablePaise)).toBe(2_100_000);
  });

  it('edge case: two bills on one PO, the second is matched against what the pending first one leaves', async () => {
    const v = await makeVendor(w.sid);
    const { po } = await makePurchaseOrder(w.sid, v.id, {
      status: 'RECEIVED',
      lines: [{ quantityMilli: 2000, ratePaise: 1_000_000, gstRatePct: '0.0000', receivedQtyMilli: 2000 }],
    });
    const mk = async (no: string) => {
      const r = await w.c(
        'post',
        '/vendor-bills',
        {
          vendorId: v.id,
          purchaseOrderId: po.id,
          vendorInvoiceNo: no,
          billDate: '2026-11-10',
          taxableValuePaise: 1_500_000,
          fileIds: [vendorFile(w.sid, w.adminId, 'VENDOR_INVOICE')],
        },
        { headers: idem() },
      );
      return r.body.data;
    };
    const a = await mk('A/1');
    const b = await mk('B/1');
    expect([a.matchStatus, b.matchStatus]).toEqual(['MATCHED', 'MATCHED']);
    expect((await submit(a.id, 1)).body.data.status).toBe('PENDING_APPROVAL');
    const second = await submit(b.id, 1);
    expect([second.status, second.body.code]).toEqual([422, 'BILL_VARIANCE_REASON_REQUIRED']);
    expect((await VendorBill.findByPk(b.id))!.status).toBe('DRAFT');
  });

  it('reject → REJECTED (PO billed released), edit → DRAFT; changes requested → resubmit by the requester only', async () => {
    const v = await makeVendor(w.sid);
    const { po } = await makePurchaseOrder(w.sid, v.id, {
      status: 'RECEIVED',
      lines: [{ quantityMilli: 1000, ratePaise: 500_000, gstRatePct: '0.0000', receivedQtyMilli: 1000 }],
    });
    const c = await w.c(
      'post',
      '/vendor-bills',
      {
        vendorId: v.id,
        purchaseOrderId: po.id,
        vendorInvoiceNo: 'R/1',
        billDate: '2026-11-10',
        taxableValuePaise: 500_000,
        fileIds: [vendorFile(w.sid, w.adminId, 'VENDOR_INVOICE')],
      },
      { headers: idem() },
    );
    const id = c.body.data.id;
    const s = await submit(id, 1);
    await reject(s.body.data.approvalRequestId, 'Rate is wrong on this bill');
    let b = (await VendorBill.findByPk(id))!;
    expect([b.status, b.decisionReason]).toEqual(['REJECTED', 'Rate is wrong on this bill']);
    expect(Number((await PurchaseOrder.findByPk(po.id))!.billedTaxablePaise)).toBe(0);
    const ed = await w.c('patch', `/vendor-bills/${id}`, { taxableValuePaise: 490_000, version: b.version });
    expect(ed.body.data).toMatchObject({ status: 'DRAFT' });

    const s2 = await submit(id, ed.body.data.version);
    expect(s2.body.data.approvalRequestId).not.toBe(s.body.data.approvalRequestId);
    await requestChanges(s2.body.data.approvalRequestId, null, 'Attach the signed job card');
    b = (await VendorBill.findByPk(id))!;
    expect([b.status, b.decisionReason]).toEqual(['CHANGES_REQUESTED', 'Attach the signed job card']);
    expect(Number((await PurchaseOrder.findByPk(po.id))!.billedTaxablePaise)).toBe(490_000);
    const other = await submit(id, b.version, w.treasurer.c);
    expect([other.status, other.body.code]).toEqual([403, 'NOT_THE_REQUESTER']);
    const re = await submit(id, b.version);
    expect(re.status, JSON.stringify(re.body)).toBe(200);
    expect(re.body.data).toMatchObject({
      status: 'PENDING_APPROVAL',
      approvalRequestId: s2.body.data.approvalRequestId,
    });
    expect((await ApprovalRequest.findByPk(s2.body.data.approvalRequestId))!.round).toBe(2);
  });

  it('auto-approval: the submit answers APPROVED with the bill number', async () => {
    await autoApproveType('VENDOR_BILL', w.sid);
    const { id } = await specBill();
    const s = await submit(id, 1);
    expect(s.status, JSON.stringify(s.body)).toBe(200);
    expect(s.body.data).toMatchObject({ status: 'APPROVED', billNo: expect.stringMatching(/^VB\//) });
  });
});

describe('8.4.6 withdraw and cancel', () => {
  it('withdraw: PENDING → DRAFT and the module 14 request is cancelled; DRAFT is 409', async () => {
    const { id } = await specBill();
    const s = await submit(id, 1);
    const wd = await w.c('post', `/vendor-bills/${id}/withdraw`, { reason: 'Wrong invoice', version: 2 });
    expect(wd.status, JSON.stringify(wd.body)).toBe(200);
    expect(wd.body.data).toEqual({ id, status: 'DRAFT', version: 3 });
    expect((await ApprovalRequest.findByPk(s.body.data.approvalRequestId))!.status).toBe('CANCELLED');
    const again = await w.c('post', `/vendor-bills/${id}/withdraw`, { reason: 'Wrong invoice', version: 3 });
    expect([again.status, again.body.code]).toEqual([409, 'INVALID_STATE']);
    expect((await submit(id, 3)).body.data.status).toBe('PENDING_APPROVAL');
  });

  it('BR-21-44 cancel: maker-checker, journal reversed, PO billed released, number kept, creator notified; invoice number reusable', async () => {
    const v = await makeVendor(w.sid);
    const { po } = await makePurchaseOrder(w.sid, v.id, {
      status: 'RECEIVED',
      lines: [{ quantityMilli: 1000, ratePaise: 500_000, gstRatePct: '0.0000', receivedQtyMilli: 1000 }],
    });
    const c = await w.c(
      'post',
      '/vendor-bills',
      {
        vendorId: v.id,
        purchaseOrderId: po.id,
        vendorInvoiceNo: 'K/1',
        billDate: '2026-11-10',
        taxableValuePaise: 500_000,
        fileIds: [vendorFile(w.sid, w.adminId, 'VENDOR_INVOICE')],
      },
      { headers: idem() },
    );
    const id = c.body.data.id;
    const draftCancel = await w.treasurer.c(
      'post',
      `/vendor-bills/${id}/cancel`,
      { reason: 'Entered by mistake', version: 1 },
      { headers: idem() },
    );
    expect([draftCancel.status, draftCancel.body.code]).toEqual([409, 'INVALID_STATE']);
    const s = await submit(id, 1);
    await approve(s.body.data.approvalRequestId);
    const b = (await VendorBill.findByPk(id))!;
    expect(Number((await PurchaseOrder.findByPk(po.id))!.billedTaxablePaise)).toBe(500_000);
    const maker = await w.c(
      'post',
      `/vendor-bills/${id}/cancel`,
      { reason: 'Entered by mistake', version: b.version },
      { headers: idem() },
    );
    expect([maker.status, maker.body.code]).toEqual([409, 'MAKER_CHECKER_VIOLATION']);
    const short = await w.treasurer.c(
      'post',
      `/vendor-bills/${id}/cancel`,
      { reason: 'short', version: b.version },
      { headers: idem() },
    );
    expect(short.status).toBe(400);
    const ok = await w.treasurer.c(
      'post',
      `/vendor-bills/${id}/cancel`,
      { reason: 'Entered by mistake', version: b.version },
      { headers: idem() },
    );
    expect(ok.status, JSON.stringify(ok.body)).toBe(200);
    expect(ok.body.data).toEqual({
      id,
      status: 'CANCELLED',
      reversalVoucherNo: expect.any(String),
      version: b.version + 1,
    });
    const after = (await VendorBill.findByPk(id))!;
    expect([after.status, after.billNo, after.cancelledBy, after.cancelReason]).toEqual([
      'CANCELLED',
      b.billNo,
      w.treasurer.userId,
      'Entered by mistake',
    ]);
    expect(
      await JournalEntry.count({ where: { societyId: w.sid, refType: 'vendor_bill', refId: String(id) } }),
    ).toBe(2);
    expect(Number((await PurchaseOrder.findByPk(po.id))!.billedTaxablePaise)).toBe(0);
    const reuse = await w.c(
      'post',
      '/vendor-bills',
      { vendorId: v.id, vendorInvoiceNo: 'K/1', billDate: '2026-11-10', taxableValuePaise: 500_000 },
      { headers: idem() },
    );
    expect(reuse.status, JSON.stringify(reuse.body)).toBe(201);
  });

  it('T21-22: cancel a bill with payments is 409 BILL_HAS_PAYMENTS', async () => {
    const v = await makeVendor(w.sid);
    const paid = await makeBill(w.sid, v.id, { status: 'PARTIALLY_PAID', paidPaise: 1000 });
    const r = await w.treasurer.c(
      'post',
      `/vendor-bills/${paid.id}/cancel`,
      { reason: 'Entered by mistake', version: 1 },
      { headers: idem() },
    );
    expect([r.status, r.body.code]).toEqual([409, 'BILL_HAS_PAYMENTS']);
  });
});

describe('T21-47 cache hook', () => {
  it('reportsCache.touch after commit of a bill write only, not when the write rolls back', async () => {
    const v = await makeVendor(w.sid);
    const touches = () =>
      vendorsPortCalls.filter(
        c => c.fn === 'reports.touch' && (c.input as { societyId: number }).societyId === w.sid,
      ).length;
    const before = touches();
    const ok = await w.c(
      'post',
      '/vendor-bills',
      { vendorId: v.id, vendorInvoiceNo: 'T/1', billDate: '2026-11-10', taxableValuePaise: 100 },
      { headers: idem() },
    );
    expect(ok.status).toBe(201);
    expect(touches()).toBe(before + 1);
    const dup = await w.c(
      'post',
      '/vendor-bills',
      { vendorId: v.id, vendorInvoiceNo: 'T/1', billDate: '2026-11-10', taxableValuePaise: 100 },
      { headers: idem() },
    );
    expect(dup.status).toBe(409);
    expect(touches()).toBe(before + 1);
    setNow('2026-11-16T04:30:00Z');
  });
});

describe('7.11 seed line of 21.3', () => {
  it('one APPROVED, unpaid bill of VEN-0001 with its journal; a second run skips', async () => {
    expect((await seedBills()).skipped.length).toBe(1);
    await Society.update({ slug: 'sky-heights' }, { where: { id: w.sid } });
    expect((await seedBills()).skipped).toEqual(['VEN-0001 missing']);
    const v = await lift();
    expect(v.vendorCode).toBe('VEN-0001');
    const r = await seedBills();
    expect(r.created).toEqual([
      expect.stringMatching(/^bill VB\/2026-27\/\d{6} \(SGL\/1187, APPROVED, unpaid\)$/),
    ]);
    const b = (await VendorBill.findOne({ where: { societyId: w.sid, vendorId: v.id } }))!;
    expect([b.status, Number(b.paidPaise), Number(b.totalPaise), Number(b.netPayablePaise)]).toEqual([
      'APPROVED',
      0,
      1_888_000,
      1_888_000,
    ]);
    expect(asNum(await journalLines(b.id))).toEqual([
      ['5330', 1_888_000, 0],
      ['2110', 0, 1_888_000],
    ]);
    expect((await seedBills()).skipped).toEqual(['bill SGL/1187']);
  });
});
