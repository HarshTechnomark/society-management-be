import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { ApprovalRequest, AuditLog, PurchaseOrder, closeDb } from '../../../src/models';
import { idem } from '../../helpers/access';
import { autoApproveType, decideOver, requestOf } from '../../helpers/approvals-decide';
import { setSetting } from '../../helpers/committee';
import { gstinFor } from '../../helpers/society-setup';
import {
  makeContract,
  makeVendor,
  resetVendors,
  vendorsWorld,
  type VendorsWorld,
} from '../../helpers/vendors';
import { purchaseOrderApprovalHandlers } from '../../../src/modules/vendors/vendors.lifecycle';
import { requestView } from '../../../src/modules/approvals/approvals.engine';

afterAll(closeDb);
beforeEach(resetVendors);

let panSeq = 2000;
const gst = (state = '27') => gstinFor(state, `AAPFU${++panSeq}F`);
const line = (ratePaise: number) => ({
  itemType: 'GOODS',
  description: 'Mechanical seal',
  hsnSac: '8484',
  uom: 'NOS',
  quantityMilli: 1000,
  ratePaise,
  gstRatePct: '18.0000',
});
const quotes = (...amounts: number[]) =>
  amounts.map((amountPaise, i) => ({ vendorName: `Quote ${i + 1}`, amountPaise }));
/** Module 14 decision over HTTP by a signed-in member. */
const decide = (
  c: unknown,
  ...rest: Parameters<typeof decideOver> extends [unknown, ...infer R] ? R : never
) => decideOver(c as Parameters<typeof decideOver>[0], ...rest);
const audits = (action: string) => AuditLog.count({ where: { action } });

/** A DRAFT PO through the API: 2,419,000 total by default (8.3.2 example), 3 quotes with the lowest selected. */
async function draft(w: VendorsWorld, o: Record<string, unknown> = {}) {
  const v =
    (o.vendor as { id: number } | undefined) ??
    (await makeVendor(w.sid, { gstin: gst(), legalName: 'Aqua Pumps' }));
  const { vendor: _v, ...rest } = o;
  const r = await w.c(
    'post',
    '/purchase-orders',
    {
      vendorId: v.id,
      title: 'Pump seal replacement',
      orderType: 'GOODS',
      lines: [
        { ...line(450_000), quantityMilli: 4000 },
        { ...line(250_000), itemType: 'SERVICE', uom: 'JOB', description: 'Labour' },
      ],
      quotations: quotes(2_419_000, 2_596_000, 2_750_000),
      selectedQuotationNo: 1,
      ...rest,
    },
    { headers: idem() },
  );
  expect(r.status, JSON.stringify(r.body)).toBe(201);
  return { id: r.body.data.id as number, vendorId: v.id, total: r.body.data.totalPaise as number };
}
const submit = (w: VendorsWorld, id: number, version: number) =>
  w.c('post', `/purchase-orders/${id}/submit`, { version }, { headers: idem() });

describe('8.3.4 submit and module 14 decisions (BR-21-24 … BR-21-27)', () => {
  it('T21-13 submit 2,419,000 with 3 quotes → PENDING_APPROVAL; the treasurer approves → PO/2026-27/000001 dated today', async () => {
    const w = await vendorsWorld();
    const { id, total } = await draft(w);
    expect(total).toBe(2_419_000);
    const s = await submit(w, id, 1);
    expect(s.status, JSON.stringify(s.body)).toBe(200);
    expect(s.body.data).toMatchObject({ id, status: 'PENDING_APPROVAL', poNumber: null, warnings: [] });
    const req = await requestOf('PURCHASE_ORDER', id);
    expect(req).toMatchObject({ entityType: 'purchase_order', amountPaise: 2_419_000, status: 'PENDING' });
    expect(req!.title).toBe('Aqua Pumps · Pump seal replacement');
    expect(req!.payload).toMatchObject({ lineCount: 2, quotationCount: 3, isLowestSelected: true });
    expect(s.body.data.approvalRequestId).toBe(Number(req!.id));
    const edit = await w.c('patch', `/purchase-orders/${id}`, { version: 2, title: 'Too late' });
    expect([edit.status, edit.body.code]).toEqual([409, 'INVALID_STATE']);
    const d = await decide(w.treasurer.c, Number(req!.id));
    expect(d.status, JSON.stringify(d.body)).toBe(200);
    const po = (await PurchaseOrder.findByPk(id))!;
    expect(po).toMatchObject({ status: 'APPROVED', poNumber: 'PO/2026-27/000001', orderDate: '2026-11-16' });
    expect(po.approvedAt).toBeTruthy();
    expect(await audits('vendors.purchase_order.submitted')).toBe(1);
    expect(await audits('vendors.purchase_order.approved')).toBe(1);
    const detail = await w.c('get', `/purchase-orders/${id}`);
    expect(detail.body.data.approval).toMatchObject({ status: 'APPROVED' });
    const issue = await w.c('post', `/purchase-orders/${id}/issue`, { version: detail.body.data.version });
    expect(issue.body.data).toMatchObject({ status: 'ISSUED', poNumber: 'PO/2026-27/000001' });
  });

  it('T21-14 3,000,000 with 2 quotations and no justification → 422 QUOTATIONS_REQUIRED; a justification lets it through', async () => {
    const w = await vendorsWorld();
    const { id } = await draft(w, {
      lines: [line(2_542_373)],
      quotations: quotes(3_000_000, 3_100_000),
    });
    const r = await submit(w, id, 1);
    expect([r.status, r.body.code]).toEqual([422, 'QUOTATIONS_REQUIRED']);
    const p = await w.c('patch', `/purchase-orders/${id}`, {
      version: 1,
      quotationJustification: 'Only two vendors service this pump model',
    });
    expect(p.status).toBe(200);
    expect((await submit(w, id, 2)).body.data.status).toBe('PENDING_APPROVAL');
    const facts = (
      await purchaseOrderApprovalHandlers.describe(requestView((await requestOf('PURCHASE_ORDER', id))!))
    ).facts;
    expect(facts.find(f => f.label === 'Quotations')?.value).toBe(
      '2, below minimum, lowest selected: Only two vendors service this pump model',
    );
  });

  it('BR-21-24 a selected quote that is not the lowest needs a justification; below the threshold quotes are optional', async () => {
    const w = await vendorsWorld();
    const { id } = await draft(w, {
      quotations: quotes(2_419_000, 2_000_000, 2_750_000),
      selectedQuotationNo: 1,
    });
    const r = await submit(w, id, 1);
    expect([r.status, r.body.code]).toEqual([422, 'QUOTATION_JUSTIFICATION_REQUIRED']);
    const small = await draft(w, { quotations: [], selectedQuotationNo: null, lines: [line(10_000)] });
    expect((await submit(w, small.id, 1)).body.data.status).toBe('PENDING_APPROVAL');
  });

  it('BR-21-25 vendor must be ACTIVE, the contract ACTIVE; BR-21-11 an expired KYC warns, or blocks with vendors.kycBlockOnExpiry', async () => {
    const w = await vendorsWorld();
    const vendor = await makeVendor(w.sid, { gstin: gst() });
    const c = await makeContract(w.sid, vendor.id!);
    const { id } = await draft(w, { vendor, vendorContractId: c.id });
    await c.update({ status: 'EXPIRED' });
    expect((await submit(w, id, 1)).body.code).toBe('CONTRACT_NOT_ACTIVE');
    await c.update({ status: 'ACTIVE' });
    await vendor.update({ status: 'SUSPENDED' });
    expect((await submit(w, id, 1)).body.code).toBe('VENDOR_NOT_ACTIVE');
    await vendor.update({
      status: 'ACTIVE',
      kycDocuments: [{ docType: 'PAN_CARD', fileId: 1, validUntil: '2026-10-01' }] as never,
    });
    await setSetting(w.sid, 'vendors.kycBlockOnExpiry', true);
    const blocked = await submit(w, id, 1);
    expect([blocked.status, blocked.body.code]).toEqual([422, 'VENDOR_KYC_EXPIRED']);
    await setSetting(w.sid, 'vendors.kycBlockOnExpiry', false);
    const warned = await submit(w, id, 1);
    expect(warned.status, JSON.stringify(warned.body)).toBe(200);
    expect(warned.body.data.warnings).toEqual([expect.objectContaining({ code: 'VENDOR_KYC_EXPIRED' })]);
  });

  it('reject → REJECTED with the reason; editing moves it to DRAFT and a fresh submit makes a new request', async () => {
    const w = await vendorsWorld();
    const { id } = await draft(w);
    await submit(w, id, 1);
    const req = (await requestOf('PURCHASE_ORDER', id))!;
    const d = await decide(w.treasurer.c, Number(req.id), 'reject', 'Get a cheaper quote');
    expect(d.status, JSON.stringify(d.body)).toBe(200);
    let po = (await PurchaseOrder.findByPk(id))!;
    expect(po).toMatchObject({ status: 'REJECTED', decisionReason: 'Get a cheaper quote', poNumber: null });
    expect(await audits('vendors.purchase_order.rejected')).toBe(1);
    const p = await w.c('patch', `/purchase-orders/${id}`, {
      version: po.version,
      title: 'Pump seal, cheaper',
    });
    expect(p.body.data.status).toBe('DRAFT');
    const again = await submit(w, id, p.body.data.version);
    expect(again.body.data.status).toBe('PENDING_APPROVAL');
    expect(again.body.data.approvalRequestId).not.toBe(Number(req.id));
    po = (await PurchaseOrder.findByPk(id))!;
    expect(po.status).toBe('PENDING_APPROVAL');
  });

  it('changes requested → CHANGES_REQUESTED; edit and resubmit the same request (BR-21-25); a deleted draft never had a number', async () => {
    const w = await vendorsWorld();
    const { id } = await draft(w);
    await submit(w, id, 1);
    const req = (await requestOf('PURCHASE_ORDER', id))!;
    await decide(w.treasurer.c, Number(req.id), 'request-changes', 'Add the delivery date');
    let po = (await PurchaseOrder.findByPk(id))!;
    expect(po).toMatchObject({ status: 'CHANGES_REQUESTED', decisionReason: 'Add the delivery date' });
    const p = await w.c('patch', `/purchase-orders/${id}`, {
      version: po.version,
      expectedDeliveryDate: '2026-11-30',
    });
    expect(p.body.data.status).toBe('CHANGES_REQUESTED');
    const other = await w.treasurer.c(
      'post',
      `/purchase-orders/${id}/submit`,
      { version: p.body.data.version },
      { headers: idem() },
    );
    expect([other.status, other.body.code]).toEqual([403, 'NOT_THE_REQUESTER']);
    const re = await submit(w, id, p.body.data.version);
    expect(re.status, JSON.stringify(re.body)).toBe(200);
    expect(re.body.data).toMatchObject({ status: 'PENDING_APPROVAL', approvalRequestId: Number(req.id) });
    await req.reload();
    expect([req.status, Number(req.round)]).toEqual(['PENDING', 2]);
    await decide(w.treasurer.c, Number(req.id));
    po = (await PurchaseOrder.findByPk(id))!;
    expect(po.status).toBe('APPROVED');
    expect(await audits('vendors.purchase_order.changes_requested')).toBe(1);
  });

  it('BR-21-27 withdraw cancels the module 14 request and returns the PO to DRAFT; the requester cancelling in module 14 does the same', async () => {
    const w = await vendorsWorld();
    const { id } = await draft(w);
    await submit(w, id, 1);
    const bad = await w.c('post', `/purchase-orders/${id}/withdraw`, { version: 2, reason: 'no' });
    expect(bad.status).toBe(400);
    const r = await w.c('post', `/purchase-orders/${id}/withdraw`, {
      version: 2,
      reason: 'Wrong vendor chosen',
    });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body.data).toEqual({ id, status: 'DRAFT', version: 3 });
    const req = (await requestOf('PURCHASE_ORDER', id))!;
    expect(req.status).toBe('CANCELLED');
    expect(await audits('vendors.purchase_order.withdrawn')).toBe(1);
    const s2 = await submit(w, id, 3);
    const req2 = (await requestOf('PURCHASE_ORDER', id))!;
    const cancel = await w.c(
      'post',
      `/approvals/${req2.id}/cancel`,
      { version: Number(req2.version), reason: 'Not needed now' },
      { headers: idem() },
    );
    expect(cancel.status, JSON.stringify(cancel.body)).toBe(200);
    const po = (await PurchaseOrder.findByPk(id))!;
    expect([s2.body.data.status, po.status]).toEqual(['PENDING_APPROVAL', 'DRAFT']);
  });

  it('module 14 auto-approval: submit answers APPROVED with the PO number in the same transaction', async () => {
    const w = await vendorsWorld();
    await autoApproveType('PURCHASE_ORDER', w.sid);
    const { id } = await draft(w);
    const s = await submit(w, id, 1);
    expect(s.status, JSON.stringify(s.body)).toBe(200);
    expect(s.body.data).toMatchObject({ status: 'APPROVED', poNumber: 'PO/2026-27/000001' });
    const second = await draft(w);
    expect((await submit(w, second.id, 1)).body.data.poNumber).toBe('PO/2026-27/000002');
  });

  it('T21-33 the accountant cannot approve through module 14; T21-37 submit of an APPROVED PO is 409', async () => {
    const w = await vendorsWorld();
    const { id } = await draft(w);
    await submit(w, id, 1);
    const req = (await requestOf('PURCHASE_ORDER', id))!;
    const r = await decide(w.accountant.c, Number(req.id));
    expect(r.status).toBe(403);
    await decide(w.secretary.c, Number(req.id));
    const po = (await PurchaseOrder.findByPk(id))!;
    expect(po.status).toBe('APPROVED');
    const again = await submit(w, id, po.version);
    expect([again.status, again.body.code]).toEqual([409, 'INVALID_STATE']);
    expect(await ApprovalRequest.count({ where: { entityId: id, type: 'PURCHASE_ORDER' } })).toBe(1);
  });

  it('8.12 describe facts: vendor, total, lines, quotations, delivery and the link', async () => {
    const w = await vendorsWorld();
    const { id } = await draft(w, { expectedDeliveryDate: '2026-12-01' });
    await submit(w, id, 1);
    const view = requestView((await requestOf('PURCHASE_ORDER', id))!);
    const d = await purchaseOrderApprovalHandlers.describe(view);
    expect(d.link).toBe(`/vendors/purchase-orders/${id}`);
    expect(d.facts).toEqual([
      { label: 'Vendor', value: 'Aqua Pumps', kind: 'text' },
      { label: 'PO total', value: '2419000', kind: 'money' },
      { label: 'Lines', value: '2 lines', kind: 'text' },
      { label: 'Quotations', value: '3, lowest selected', kind: 'text' },
      { label: 'Delivery', value: '2026-12-01', kind: 'date' },
    ]);
  });
});
