import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Transaction } from 'sequelize';
import { closeDb, PurchaseOrder, sequelize, VendorBill } from '../../../src/models';
import { expenseReports, ReadTimeoutError } from '../../../src/modules/accounts/accounts.public';
import { accountsPorts } from '../../../src/modules/accounts/accounts.ports';
import { vendorBills, vendorReports } from '../../../src/modules/vendors/vendors.public';
import { featureOff } from '../../helpers/society-setup';
import {
  makeBill,
  makePurchaseOrder,
  makeVendor,
  resetVendors,
  vendorsWorld,
  type VendorsWorld,
} from '../../helpers/vendors';

/** Part 21.3: module 13 hand-off (BR-21-42, BR-21-43, BR-21-31 auto-close) and `vendorReports.paymentsAndTds` (T21-46). */
afterAll(closeDb);

let w: VendorsWorld;
beforeEach(async () => {
  await resetVendors();
  w = await vendorsWorld();
}, 180_000);
afterEach(() => vi.restoreAllMocks());

const tx = <T>(fn: (t: Transaction) => Promise<T>): Promise<T> => sequelize.transaction(fn);
const pay = (billId: number, expenseId: number, amountPaise: number) =>
  tx(t => vendorBills.recordPayment(w.admin, billId, { expenseId, amountPaise }, t));
const reverse = (billId: number, expenseId: number) =>
  tx(t => vendorBills.reversePayment(w.admin, billId, expenseId, t));
const failure = async (p: Promise<unknown>) => {
  try {
    await p;
  } catch (e) {
    const err = e as { status: number; code: string; errors?: { reason?: string }[] };
    return [err.status, err.code, err.errors?.[0]?.reason ?? null];
  }
  return ['OK'];
};

describe('BR-21-42 / 43 recordPayment and reversePayment', () => {
  it('T21-19: full payment → PAID, reversal → APPROVED with nothing paid', async () => {
    const v = await makeVendor(w.sid, { bankVerified: true });
    const b = await makeBill(w.sid, v.id, {
      status: 'APPROVED',
      taxableValuePaise: 1_600_000,
      cgstPaise: 144_000,
      tdsPaise: 224_000,
    });
    expect(await pay(b.id, 501, 1_664_000)).toEqual({
      status: 'PAID',
      paidPaise: 1_664_000,
      outstandingPaise: 0,
    });
    const row = (await VendorBill.findByPk(b.id))!;
    expect(row.payments).toEqual([{ expenseId: 501, amountPaise: 1_664_000, at: expect.any(String) }]);
    expect(await reverse(b.id, 501)).toEqual({
      status: 'APPROVED',
      paidPaise: 0,
      outstandingPaise: 1_664_000,
    });
    expect((await VendorBill.findByPk(b.id))!.payments).toEqual([]);
    const d = await w.c('get', `/vendor-bills/${b.id}`);
    expect(d.body.data).toMatchObject({
      status: 'APPROVED',
      paidPaise: 0,
      outstandingPaise: 1_664_000,
      payments: [],
    });
  });

  it('partial payments, reversal of one of two → PARTIALLY_PAID', async () => {
    const v = await makeVendor(w.sid, { bankVerified: true });
    const b = await makeBill(w.sid, v.id, { status: 'APPROVED', taxableValuePaise: 1_000_000, cgstPaise: 0 });
    expect((await pay(b.id, 1, 400_000)).status).toBe('PARTIALLY_PAID');
    expect(await pay(b.id, 2, 600_000)).toEqual({
      status: 'PAID',
      paidPaise: 1_000_000,
      outstandingPaise: 0,
    });
    expect(await reverse(b.id, 1)).toEqual({
      status: 'PARTIALLY_PAID',
      paidPaise: 600_000,
      outstandingPaise: 400_000,
    });
  });

  it('T21-20: refusals carry errors[0].reason', async () => {
    const v = await makeVendor(w.sid, { bankVerified: true });
    const b = await makeBill(w.sid, v.id, { status: 'APPROVED', taxableValuePaise: 1_000_000, cgstPaise: 0 });
    expect(await failure(pay(b.id, 1, 1_000_001))).toEqual([
      422,
      'VENDOR_BILL_NOT_PAYABLE',
      'PAYMENT_EXCEEDS_OUTSTANDING',
    ]);
    expect(await failure(pay(b.id, 1, 0))).toEqual([
      422,
      'VENDOR_BILL_NOT_PAYABLE',
      'PAYMENT_EXCEEDS_OUTSTANDING',
    ]);
    await pay(b.id, 1, 100);
    expect(await failure(pay(b.id, 1, 100))).toEqual([
      422,
      'VENDOR_BILL_NOT_PAYABLE',
      'PAYMENT_ALREADY_RECORDED',
    ]);
    await v.update({
      bankStatus: 'PENDING_VERIFICATION',
      pendingBankIfsc: 'HDFC0001234',
      pendingBankAccountHolder: 'Holder',
    });
    expect(await failure(pay(b.id, 2, 100))).toEqual([
      422,
      'VENDOR_BILL_NOT_PAYABLE',
      'VENDOR_BANK_NOT_VERIFIED',
    ]);
    const draft = await makeBill(w.sid, v.id, { status: 'DRAFT' });
    expect(await failure(pay(draft.id, 3, 100))).toEqual([
      422,
      'VENDOR_BILL_NOT_PAYABLE',
      'BILL_NOT_APPROVED',
    ]);
    expect(await failure(pay(99_999_999, 3, 100))).toEqual([404, 'VENDOR_BILL_NOT_FOUND', null]);
    expect(await failure(reverse(b.id, 77))).toEqual([422, 'VENDOR_BILL_PAYMENT_NOT_FOUND', null]);
    // the payment above was rolled back with its transaction: nothing changed
    expect(Number((await VendorBill.findByPk(b.id))!.paidPaise)).toBe(100);
    await featureOff(w.sid, 'procurement.payment_handoff_to_m07');
    await v.update({ bankStatus: 'NONE', pendingBankIfsc: null, pendingBankAccountHolder: null });
    expect(await failure(pay(b.id, 4, 100))).toEqual([422, 'VENDOR_BILL_NOT_PAYABLE', 'FEATURE_NOT_IN_PLAN']);
  });

  it('BR-21-42: a vendor with no verified bank details (NONE) cannot be paid, here or through module 13', async () => {
    const v = await makeVendor(w.sid);
    expect(v.bankStatus).toBe('NONE');
    const b = await makeBill(w.sid, v.id, { status: 'APPROVED', taxableValuePaise: 1_000_000, cgstPaise: 0 });
    expect(await failure(pay(b.id, 1, 100))).toEqual([
      422,
      'VENDOR_BILL_NOT_PAYABLE',
      'VENDOR_BANK_NOT_VERIFIED',
    ]);
    // the module 13 expense form is refused up front (resolveExpense reads the bill through getBill)
    expect(await failure(accountsPorts().vendors.getBill(w.sid, b.id))).toEqual([
      422,
      'VENDOR_BILL_NOT_PAYABLE',
      'VENDOR_BANK_NOT_VERIFIED',
    ]);
    expect(
      await failure(
        tx(t => accountsPorts().vendors.recordPayment(w.admin, b.id, { expenseId: 2, amountPaise: 100 }, t)),
      ),
    ).toEqual([422, 'VENDOR_BILL_NOT_PAYABLE', 'VENDOR_BANK_NOT_VERIFIED']);
    expect(Number((await VendorBill.findByPk(b.id))!.paidPaise)).toBe(0);
    await v.update({
      bankStatus: 'VERIFIED',
      bankAccountHolder: 'Holder',
      bankIfsc: 'HDFC0001234',
      bankAccountLast4: '4821',
    });
    expect(await accountsPorts().vendors.getBill(w.sid, b.id)).toEqual({
      id: b.id,
      vendorId: v.id,
      payablePaise: 1_000_000,
    });
    expect((await pay(b.id, 1, 100)).status).toBe('PARTIALLY_PAID');
  });

  it("another society cannot pay or reverse this society's bill", async () => {
    const other = await vendorsWorld();
    const ov = await makeVendor(other.sid);
    const ob = await makeBill(other.sid, ov.id, { status: 'APPROVED' });
    expect(await failure(pay(ob.id, 1, 100))).toEqual([404, 'VENDOR_BILL_NOT_FOUND', null]);
    expect(await failure(reverse(ob.id, 1))).toEqual([404, 'VENDOR_BILL_NOT_FOUND', null]);
  });

  it('BR-21-31: the last payment closes a RECEIVED PO that is fully billed; a reversal leaves it CLOSED', async () => {
    const v = await makeVendor(w.sid, { bankVerified: true });
    const { po } = await makePurchaseOrder(w.sid, v.id, {
      status: 'RECEIVED',
      lines: [{ quantityMilli: 1000, ratePaise: 1_000_000, gstRatePct: '0.0000', receivedQtyMilli: 1000 }],
    });
    const a = await makeBill(w.sid, v.id, {
      status: 'APPROVED',
      purchaseOrderId: po.id,
      taxableValuePaise: 600_000,
      cgstPaise: 0,
    });
    const b = await makeBill(w.sid, v.id, {
      status: 'APPROVED',
      purchaseOrderId: po.id,
      taxableValuePaise: 400_000,
      cgstPaise: 0,
    });
    await makeBill(w.sid, v.id, {
      status: 'CANCELLED',
      purchaseOrderId: po.id,
      taxableValuePaise: 50_000,
      cgstPaise: 0,
    });
    await po.update({ billedTaxablePaise: 1_000_000 });
    await pay(a.id, 1, 600_000);
    expect((await PurchaseOrder.findByPk(po.id))!.status).toBe('RECEIVED');
    await pay(b.id, 2, 400_000);
    const closed = (await PurchaseOrder.findByPk(po.id))!;
    expect([closed.status, closed.closeReason]).toEqual([
      'CLOSED',
      'Closed automatically: fully billed and paid',
    ]);
    await reverse(b.id, 2);
    expect((await PurchaseOrder.findByPk(po.id))!.status).toBe('CLOSED');
  });

  it('a PARTIALLY_RECEIVED PO is not closed automatically', async () => {
    const v = await makeVendor(w.sid, { bankVerified: true });
    const { po } = await makePurchaseOrder(w.sid, v.id, {
      status: 'PARTIALLY_RECEIVED',
      lines: [{ quantityMilli: 2000, ratePaise: 500_000, gstRatePct: '0.0000', receivedQtyMilli: 1000 }],
    });
    const a = await makeBill(w.sid, v.id, {
      status: 'APPROVED',
      purchaseOrderId: po.id,
      taxableValuePaise: 500_000,
      cgstPaise: 0,
    });
    await po.update({ billedTaxablePaise: 500_000 });
    await pay(a.id, 1, 500_000);
    expect((await PurchaseOrder.findByPk(po.id))!.status).toBe('PARTIALLY_RECEIVED');
  });

  it('module 13 port: registerVendors wires recordPayment / reversePayment into accounts (same transaction)', async () => {
    const v = await makeVendor(w.sid, { bankVerified: true });
    const b = await makeBill(w.sid, v.id, { status: 'APPROVED', taxableValuePaise: 1_000_000, cgstPaise: 0 });
    await tx(t =>
      accountsPorts().vendors.recordPayment(w.admin, b.id, { expenseId: 9, amountPaise: 1_000_000 }, t),
    );
    expect((await VendorBill.findByPk(b.id))!.status).toBe('PAID');
    expect(await accountsPorts().vendors.getBill(w.sid, b.id)).toBeNull();
    // a failure later in module 13's transaction rolls the payment back too
    await expect(
      tx(async t => {
        await accountsPorts().vendors.reversePayment(w.admin, b.id, 9, t);
        throw new Error('module 13 failed after the hook');
      }),
    ).rejects.toThrow('module 13 failed');
    expect((await VendorBill.findByPk(b.id))!.status).toBe('PAID');
    await tx(t => accountsPorts().vendors.reversePayment(w.admin, b.id, 9, t));
    expect((await VendorBill.findByPk(b.id))!.status).toBe('APPROVED');
  });
});

describe('T21-46 vendorReports.paymentsAndTds', () => {
  const q = (o: Record<string, unknown> = {}) => ({
    from: '2026-04-01',
    to: '2027-03-31',
    page: 1,
    limit: 50,
    sortBy: 'vendorName' as const,
    sortDir: 'asc' as const,
    ...o,
  });

  it('vendor rows exclude cancelled bills; totals add up; deposits are society level by section', async () => {
    const a = await makeVendor(w.sid, {
      legalName: 'Aqua Pumps',
      pan: 'AAPFU0939F',
      defaultTdsSection: '194C',
      bankVerified: true,
    });
    const b = await makeVendor(w.sid, { legalName: 'Bright Lifts', pan: 'AAPFU0939F' });
    const mk = async (vendorId: number, status: string, taxable: number, tds: number, paid = 0) => {
      const bill = await makeBill(w.sid, vendorId, {
        status: status as never,
        taxableValuePaise: taxable,
        cgstPaise: 0,
        tdsPaise: tds,
        paidPaise: paid,
      });
      await bill.update({ tdsSection: '194C' });
      return bill;
    };
    await mk(a.id, 'PAID', 4_000_000, 80_000, 3_920_000);
    await mk(a.id, 'APPROVED', 2_000_000, 40_000);
    await mk(a.id, 'CANCELLED', 9_000_000, 180_000);
    await mk(b.id, 'APPROVED', 1_000_000, 20_000);
    await mk(b.id, 'DRAFT', 1_000_000, 20_000);
    const spy = vi.spyOn(expenseReports, 'tdsDeposited').mockResolvedValue({
      rows: [{ tdsSection: '194C', deductedPaise: 0, depositedPaise: 100_000 }],
      total: 1,
      totals: { deductedPaise: 0, depositedPaise: 100_000 },
    });
    const r = await vendorReports.paymentsAndTds(w.sid, q(), { deadlineMs: 20_000 });
    expect(r.rows).toEqual([
      {
        vendorId: a.id,
        vendorCode: a.vendorCode,
        vendorName: 'Aqua Pumps',
        pan: 'AAPFU0939F',
        tdsSection: '194C',
        billCount: 2,
        taxableValuePaise: 6_000_000,
        billedPaise: 6_000_000,
        paidPaise: 3_920_000,
        tdsDeductedPaise: 120_000,
      },
      expect.objectContaining({
        vendorId: b.id,
        billCount: 1,
        billedPaise: 1_000_000,
        paidPaise: 0,
        tdsDeductedPaise: 20_000,
      }),
    ]);
    expect(r.total).toBe(2);
    expect(r.totals).toEqual({ billedPaise: 7_000_000, paidPaise: 3_920_000, tdsDeductedPaise: 140_000 });
    expect(r.depositsBySection).toEqual([
      { tdsSection: '194C', deductedPaise: 140_000, depositedPaise: 100_000, pendingDepositPaise: 40_000 },
    ]);
    expect(spy).toHaveBeenCalledWith(
      w.sid,
      { from: '2026-04-01', to: '2027-03-31', page: 1, limit: 100 },
      expect.any(Object),
    );
    expect(JSON.stringify(r)).not.toMatch(/bank|ifsc|account/i);

    const one = await vendorReports.paymentsAndTds(w.sid, q({ vendorId: b.id }), { deadlineMs: 20_000 });
    expect(one.rows.map(x => x.vendorId)).toEqual([b.id]);
    expect(one.depositsBySection).toEqual(r.depositsBySection);
    const sorted = await vendorReports.paymentsAndTds(
      w.sid,
      q({ sortBy: 'paidPaise', sortDir: 'desc', limit: 1, page: 2 }),
      { deadlineMs: 20_000 },
    );
    expect([sorted.total, sorted.rows.map(x => x.vendorId)]).toEqual([2, [b.id]]);
    expect(
      (await vendorReports.paymentsAndTds(w.sid, q({ tdsSection: '194J' }), { deadlineMs: 20_000 })).rows,
    ).toEqual([]);
  });

  it('range checks (400) and the read deadline (ReadTimeoutError)', async () => {
    const v = await makeVendor(w.sid);
    for (let i = 0; i < 5; i++) await makeBill(w.sid, v.id, { status: 'APPROVED' });
    await expect(
      vendorReports.paymentsAndTds(w.sid, q({ from: '2026-04-01', to: '2027-04-10' }), {
        deadlineMs: 20_000,
      }),
    ).rejects.toMatchObject({
      status: 400,
      code: 'VALIDATION_FAILED',
    });
    await expect(
      vendorReports.paymentsAndTds(w.sid, q({ to: '2026-03-01' }), { deadlineMs: 20_000 }),
    ).rejects.toMatchObject({ status: 400 });
    await expect(vendorReports.paymentsAndTds(w.sid, q(), { deadlineMs: 1 })).rejects.toBeInstanceOf(
      ReadTimeoutError,
    );
  });
});
