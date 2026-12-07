import { describe, expect, it } from 'vitest';
import * as vv from '../../../src/modules/vendors/vendors.vendors.validation';
import * as pv from '../../../src/modules/vendors/vendors.po.validation';
import * as bv from '../../../src/modules/vendors/vendors.bills.validation';
import * as av from '../../../src/modules/vendors/vendors.assets.validation';
import * as mv from '../../../src/modules/vendors/vendors.meters.validation';

const ok = (s: { safeParse(v: unknown): { success: boolean } }, v: unknown) => s.safeParse(v).success;
const paths = (
  s: { safeParse(v: unknown): { success: boolean; error?: { issues: { path: PropertyKey[] }[] } } },
  v: unknown,
) => (s.safeParse(v).error?.issues ?? []).map(i => i.path.join('.'));

const vendor = {
  legalName: 'Shree Ganesh Lift Services Pvt Ltd',
  entityType: 'PRIVATE_LIMITED',
  primaryCategory: 'LIFT',
  gstRegistrationType: 'REGULAR',
  gstin: '27aapfu0939f1zv',
  contactName: 'Suresh',
  mobile: '9820012345',
};

describe('strict DTOs of section 8', () => {
  it('vendor create: defaults, uppercase, strict, refinements', () => {
    const r = vv.vendorCreate.parse(vendor);
    expect(r).toMatchObject({
      gstin: '27AAPFU0939F1ZV',
      paymentTermsDays: 30,
      defaultTdsSection: 'NONE',
      defaultTdsRatePct: null,
      kycDocuments: [],
    });
    expect(ok(vv.vendorCreate, { ...vendor, bankAccount: '1' })).toBe(false); // strict
    expect(paths(vv.vendorCreate, { ...vendor, altMobile: '9820012345' })).toContain('altMobile');
    expect(paths(vv.vendorCreate, { ...vendor, otherCategories: ['LIFT'] })).toContain('otherCategories');
    expect(paths(vv.vendorCreate, { ...vendor, mobile: '5820012345' })).toContain('mobile');
    expect(paths(vv.vendorCreate, { ...vendor, defaultTdsRatePct: '31.0000' })).toContain(
      'defaultTdsRatePct',
    );
    expect(ok(vv.vendorPatch, { version: 1, defaultTdsRatePct: null })).toBe(true);
    expect(paths(vv.vendorPatch, { legalName: 'X Y' })).toContain('version');
  });
  it('bank details and verify', () => {
    const b = {
      accountHolder: 'SG Lifts',
      ifsc: 'hdfc0001234',
      accountNumber: '50100234564821',
      confirmAccountNumber: '50100234564821',
      version: 1,
    };
    expect(vv.bankDetails.parse(b).ifsc).toBe('HDFC0001234');
    expect(paths(vv.bankDetails, { ...b, confirmAccountNumber: '1' })).toContain('confirmAccountNumber');
    expect(paths(vv.bankVerify, { decision: 'REJECT', version: 1 })).toContain('reason');
    expect(ok(vv.bankVerify, { decision: 'APPROVE', version: 1 })).toBe(true);
    expect(
      paths(vv.vendorStatus, {
        status: 'SUSPENDED',
        reason: 'Quality issues seen',
        blacklistedUntil: '2027-01-01',
        version: 1,
      }),
    ).toContain('blacklistedUntil');
  });
  it('contracts', () => {
    const c = {
      vendorId: 1,
      title: 'Lift AMC',
      contractType: 'AMC',
      startDate: '2026-04-01',
      endDate: '2027-03-31',
      valuePaise: 6_400_000,
      billingCycle: 'QUARTERLY',
    };
    expect(vv.contractCreate.parse(c)).toMatchObject({ gstIncluded: false, assetIds: [], fileIds: [] });
    expect(paths(vv.contractCreate, { ...c, installmentPaise: 7_000_000 })).toContain('installmentPaise');
    expect(paths(vv.contractCreate, { ...c, slaResponseHours: 8, slaResolutionHours: 4 })).toContain(
      'slaResolutionHours',
    );
    expect(paths(vv.contractCreate, { ...c, reminderDays: [30, 30] })).toContain('reminderDays');
    expect(paths(vv.contractCreate, { ...c, startDate: '2026-02-30' })).toContain('startDate');
  });
  it('purchase orders: lines, quotations, receipts', () => {
    const line = {
      itemType: 'GOODS',
      description: 'Mechanical seal',
      uom: 'NOS',
      quantityMilli: 4000,
      ratePaise: 450_000,
      gstRatePct: '18.0000',
    };
    const po = { vendorId: 32, title: 'Pump seal replacement', orderType: 'GOODS', lines: [line] };
    expect(ok(pv.poCreate, po)).toBe(true);
    expect(paths(pv.poCreate, { ...po, lines: [] })).toContain('lines');
    expect(paths(pv.poCreate, { ...po, lines: [{ ...line, gstRatePct: '15.0000' }] })).toContain(
      'lines.0.gstRatePct',
    );
    expect(ok(pv.poCreate, { ...po, totalPaise: 1 })).toBe(false); // clients never send amounts
    const quotes = [{ vendorName: 'Aqua Pumps', amountPaise: 2_419_000 }];
    expect(paths(pv.poCreate, { ...po, quotations: quotes })).toContain('selectedQuotationNo');
    expect(paths(pv.poCreate, { ...po, quotations: quotes, selectedQuotationNo: 2 })).toContain(
      'selectedQuotationNo',
    );
    expect(ok(pv.poCreate, { ...po, quotations: quotes, selectedQuotationNo: 1 })).toBe(true);
    expect(
      paths(pv.poReceipt, {
        receivedOn: '2026-11-10',
        lines: [
          { lineId: 1, receivedQtyMilli: 1 },
          { lineId: 1, receivedQtyMilli: 2 },
        ],
        version: 1,
      }),
    ).toContain('lines');
    expect(paths(pv.poList, { from: '2026-01-01', to: '2027-02-01' })).toContain('to');
  });
  it('bills and TDS preview', () => {
    const b = {
      vendorId: 31,
      vendorInvoiceNo: 'sgl/1187',
      billDate: '2026-10-12',
      taxableValuePaise: 1_600_000,
      cgstPaise: 144_000,
      sgstPaise: 144_000,
    };
    expect(bv.billCreate.parse(b)).toMatchObject({
      vendorInvoiceNo: 'SGL/1187',
      igstPaise: 0,
      roundOffPaise: 0,
      itcEligible: true,
    });
    expect(paths(bv.billCreate, { ...b, vendorInvoiceNo: 'A#1' })).toContain('vendorInvoiceNo');
    expect(paths(bv.billCreate, { ...b, dueDate: '2026-10-01' })).toContain('dueDate');
    expect(paths(bv.billCreate, { ...b, roundOffPaise: 100 })).toContain('roundOffPaise');
    expect(
      bv.tdsPreview.parse({ vendorId: '31', taxableValuePaise: '1600000', billDate: '2026-10-12' }),
    ).toMatchObject({ vendorId: 31 });
  });
  it('assets, schedules, work orders', () => {
    expect(av.assetCreate.parse({ category: 'LIFT', name: 'Lift 2' })).toMatchObject({
      depreciationMethod: 'NONE',
      statutoryType: 'NONE',
      specs: [],
    });
    expect(paths(av.assetCreate, { category: 'LIFT', name: 'Lift 2', depreciationMethod: 'SLM' })).toContain(
      'usefulLifeYears',
    );
    expect(
      paths(av.assetCreate, { category: 'LIFT', name: 'Lift 2', statutoryType: 'LIFT_LICENCE' }),
    ).toContain('statutoryValidUntil');
    expect(paths(av.assetStatus, { status: 'RETIRED', reason: 'old', version: 1 })).toContain('reason');
    expect(paths(av.qrTags, { assetIds: [], layout: 'A4_24' })).toContain('assetIds');
    expect(
      av.scheduleCreate.parse({ title: 'Lift service', triggerType: 'CALENDAR', startDate: '2026-11-01' }),
    ).toMatchObject({
      intervalCount: 1,
      leadDays: 3,
      graceDays: 7,
      priority: 'P3',
      assigneeType: 'UNASSIGNED',
    });
    expect(paths(av.scheduleStatus, { status: 'PAUSED', version: 1 })).toContain('reason');
    expect(
      av.workOrderCreate.parse({ title: 'Leak', workType: 'CORRECTIVE', dueAt: '2026-11-20T12:30:00+05:30' })
        .dueAt,
    ).toBeInstanceOf(Date);
    expect(paths(av.workOrderStatus, { action: 'HOLD', version: 1 })).toContain('holdReason');
    expect(paths(av.workOrderVerify, { decision: 'REOPEN', signOffNote: 'short', version: 1 })).toContain(
      'signOffNote',
    );
  });
  it('meters and readings', () => {
    expect(
      mv.meterCreate.parse({ meterCode: 'wm-a101', meterType: 'WATER', scope: 'UNIT', unitId: 4 }),
    ).toMatchObject({ meterCode: 'WM-A101', multiplier: '1.0000' });
    expect(paths(mv.meterCreate, { meterCode: 'WM-1', meterType: 'WATER', scope: 'UNIT' })).toContain(
      'unitId',
    );
    expect(
      paths(mv.meterCreate, { meterCode: 'WM-1', meterType: 'WATER', scope: 'COMMON', unitId: 4 }),
    ).toContain('unitId');
    expect(mv.meterList.parse({ assetId: '7' }).assetId).toBe(7);
    expect(
      paths(mv.readingCreate, {
        readings: [{ meterId: 1, readingDate: '2026-11-01', readingMilli: 5, readingType: 'RESET' }],
      }),
    ).toEqual(expect.arrayContaining(['readings.0.consumptionMilli', 'readings.0.resetReason']));
    expect(
      paths(mv.readingApprove, { readingIds: [1], filter: { from: '2026-11-01', to: '2026-11-30' } }),
    ).toContain('readingIds');
    expect(paths(mv.readingApprove, {})).toContain('readingIds');
    expect(mv.meReadings.parse({ unitId: '3' })).toEqual({ unitId: 3, meterType: 'WATER', months: 6 });
  });
});
