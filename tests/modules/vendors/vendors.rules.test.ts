import { describe, expect, it } from 'vitest';
import {
  gstinCheckChar,
  isValidGstin,
  isValidIfsc,
  normaliseTaxIds,
  societyStateCode,
} from '../../../src/modules/vendors/vendors.gstin';
import {
  billJournalLines,
  billTotal,
  bookValue,
  gstSplitProblem,
  matchBill,
  poLineAmounts,
  poTotals,
} from '../../../src/modules/vendors/vendors.money';
import { financialYearOf, suggestTds, tdsRate } from '../../../src/modules/vendors/vendors.tds';
import { nextDue, occurrencesFrom, recurrenceValid } from '../../../src/modules/vendors/vendors.recurrence';
import {
  averageOfLast3,
  consumption,
  readingFlag,
} from '../../../src/modules/vendors/vendors.readings.rules';

const code = (fn: () => unknown): string | null => {
  try {
    fn();
  } catch (e) {
    return (e as { code?: string }).code ?? (e as Error).message;
  }
  return null;
};

describe('BR-21-2 … 4, 6, 22 GSTIN, PAN, IFSC, state', () => {
  it('T21-01 the spec test vector is valid and its check character is computed', () => {
    expect(isValidGstin('27AAPFU0939F1ZV')).toBe(true);
    expect(gstinCheckChar('27AAPFU0939F1Z')).toBe('V');
    expect(isValidGstin('27AAPFU0939F1ZW')).toBe(false); // wrong check character
    expect(isValidGstin('99AAPFU0939F1ZV')).toBe(false); // state 99
  });
  it('normalises: PAN from GSTIN, state from GSTIN, and the 400 codes', () => {
    expect(normaliseTaxIds({ gstRegistrationType: 'REGULAR', gstin: ' 27aapfu0939f1zv ' })).toEqual({
      gstin: '27AAPFU0939F1ZV',
      pan: 'AAPFU0939F',
      stateCode: '27',
    });
    expect(code(() => normaliseTaxIds({ gstRegistrationType: 'REGULAR', gstin: '27AAPFU0939F1ZW' }))).toBe(
      'INVALID_GSTIN',
    );
    expect(
      code(() => normaliseTaxIds({ gstRegistrationType: 'UNREGISTERED', pan: 'ABC', stateCode: '27' })),
    ).toBe('INVALID_PAN');
    expect(
      code(() =>
        normaliseTaxIds({ gstRegistrationType: 'REGULAR', gstin: '27AAPFU0939F1ZV', pan: 'BQRPK7788D' }),
      ),
    ).toBe('GSTIN_PAN_MISMATCH');
    expect(
      code(() => normaliseTaxIds({ gstRegistrationType: 'UNREGISTERED', gstin: '27AAPFU0939F1ZV' })),
    ).toBe('VALIDATION_FAILED');
    expect(code(() => normaliseTaxIds({ gstRegistrationType: 'COMPOSITION', stateCode: '27' }))).toBe(
      'VALIDATION_FAILED',
    );
    expect(
      code(() =>
        normaliseTaxIds({ gstRegistrationType: 'REGULAR', gstin: '27AAPFU0939F1ZV', stateCode: '29' }),
      ),
    ).toBe('VALIDATION_FAILED');
    expect(code(() => normaliseTaxIds({ gstRegistrationType: 'UNREGISTERED' }))).toBe('VALIDATION_FAILED');
    expect(
      normaliseTaxIds({ gstRegistrationType: 'UNREGISTERED', pan: 'bqrpk7788d', stateCode: '27' }).pan,
    ).toBe('BQRPK7788D');
  });
  it('IFSC and the society state code', () => {
    expect(isValidIfsc('HDFC0001234')).toBe(true);
    expect(isValidIfsc('HDFC1001234')).toBe(false);
    expect(societyStateCode({ gstin: '27AAPFU0939F1ZV', state: 'Karnataka' })).toBe('27');
    expect(societyStateCode({ gstin: null, state: 'Tamil Nadu' })).toBe('33');
    expect(societyStateCode({ gstin: null, state: 'Nowhere' })).toBeNull();
  });
});

describe('BR-21-21, 34, 36, 41, 49 money', () => {
  it('T21-02 PO lines of 8.3.2 (intra-state) and IGST', () => {
    const l1 = poLineAmounts(4000, 450_000, '18.0000', false);
    const l2 = poLineAmounts(1000, 250_000, '18.0000', false);
    expect(l1).toEqual({
      taxableValuePaise: 1_800_000,
      cgstPaise: 162_000,
      sgstPaise: 162_000,
      igstPaise: 0,
      lineTotalPaise: 2_124_000,
    });
    expect(l2.lineTotalPaise).toBe(295_000);
    expect(poTotals([l1, l2])).toEqual({
      subtotalPaise: 2_050_000,
      cgstPaise: 184_500,
      sgstPaise: 184_500,
      igstPaise: 0,
      totalPaise: 2_419_000,
    });
    expect(poLineAmounts(4000, 450_000, '18.0000', true)).toMatchObject({ cgstPaise: 0, igstPaise: 324_000 });
    expect(poLineAmounts(3, 333, '5.0000', false).taxableValuePaise).toBe(1); // 0.999 rounds half up
  });
  it('GST split, total, match and journal of 8.4.3', () => {
    expect(gstSplitProblem({ cgstPaise: 144_000, sgstPaise: 144_000, igstPaise: 0 }, false, true)).toBeNull();
    expect(gstSplitProblem({ cgstPaise: 144_000, sgstPaise: 1, igstPaise: 0 }, false, true)).toBe('SPLIT');
    expect(gstSplitProblem({ cgstPaise: 0, sgstPaise: 0, igstPaise: 5 }, false, true)).toBe('SPLIT');
    expect(gstSplitProblem({ cgstPaise: 5, sgstPaise: 5, igstPaise: 0 }, true, true)).toBe('SPLIT');
    expect(gstSplitProblem({ cgstPaise: 5, sgstPaise: 5, igstPaise: 0 }, false, false)).toBe('NOT_ALLOWED');
    expect(
      billTotal({
        taxableValuePaise: 1_600_000,
        cgstPaise: 144_000,
        sgstPaise: 144_000,
        igstPaise: 0,
        roundOffPaise: 0,
      }),
    ).toBe(1_888_000);
    // tolerance = min(2 % of 1,350,000 = 27,000, 50,000)
    expect(matchBill(1_377_000, 1_350_000, '2.0000', 50_000)).toEqual({
      matchStatus: 'MATCHED',
      variancePaise: 27_000,
      tolerancePaise: 27_000,
    });
    expect(matchBill(1_377_001, 1_350_000, '2.0000', 50_000).matchStatus).toBe('VARIANCE');
    expect(matchBill(10_000_000, 9_000_000, '2.0000', 50_000).tolerancePaise).toBe(50_000);
    const off = billJournalLines({
      ledgerAccountCode: '5330',
      totalPaise: 1_888_000,
      claimedGstPaise: 0,
      netPayablePaise: 1_664_000,
      tdsPaise: 224_000,
    });
    expect(off.map(l => [l.accountCode, l.debitPaise, l.creditPaise])).toEqual([
      ['5330', 1_888_000, 0],
      ['VENDOR_PAYABLE', 0, 1_664_000],
      ['TDS_PAYABLE', 0, 224_000],
    ]);
    const on = billJournalLines({
      ledgerAccountCode: '5330',
      totalPaise: 1_888_000,
      claimedGstPaise: 288_000,
      netPayablePaise: 1_664_000,
      tdsPaise: 224_000,
    });
    expect(on.reduce((a, l) => a + l.debitPaise - l.creditPaise, 0)).toBe(0);
    expect(on[0]!.debitPaise).toBe(1_600_000);
  });
  it('T21-09 book value SLM and WDV', () => {
    const base = { costPaise: 1_000_000, salvagePaise: 100_000, usefulLifeYears: 10, wdvRatePct: '15.0000' };
    expect(bookValue({ ...base, method: 'SLM', daysSincePurchase: 365 })).toBe(910_000);
    expect(bookValue({ ...base, method: 'SLM', daysSincePurchase: 365 * 20 })).toBe(100_000);
    expect(bookValue({ ...base, method: 'WDV', daysSincePurchase: 365 })).toBe(850_000);
    expect(bookValue({ ...base, method: 'NONE', daysSincePurchase: 365 })).toBeNull();
    expect(bookValue({ ...base, method: 'SLM', daysSincePurchase: null })).toBeNull();
  });
});

describe('BR-21-37 TDS', () => {
  const base = {
    section: '194C' as const,
    pan: 'AABCS1234F',
    overrideRatePct: null,
    billDate: '2026-10-12',
    priorTdsPaise: 0,
  };
  it('T21-03 the 8.4.3 example crosses the aggregate threshold', () => {
    expect(suggestTds({ ...base, taxablePaise: 1_600_000, priorTaxablePaise: 9_600_000 })).toEqual({
      section: '194C',
      ratePct: '2.0000',
      priorTaxablePaise: 9_600_000,
      priorTdsPaise: 0,
      thresholdCrossed: 'AGGREGATE',
      suggestedTdsPaise: 224_000,
    });
  });
  it('single threshold, nothing below, 194J, rates', () => {
    expect(suggestTds({ ...base, taxablePaise: 3_000_001, priorTaxablePaise: 0 })).toMatchObject({
      thresholdCrossed: 'SINGLE',
      suggestedTdsPaise: 60_000,
    });
    expect(suggestTds({ ...base, taxablePaise: 3_000_000, priorTaxablePaise: 0 }).suggestedTdsPaise).toBe(0);
    expect(
      suggestTds({ ...base, section: '194J', taxablePaise: 4_000_000, priorTaxablePaise: 2_000_000 }),
    ).toMatchObject({
      ratePct: '10.0000',
      suggestedTdsPaise: 600_000,
    });
    expect(
      suggestTds({ ...base, section: 'NONE', taxablePaise: 9_000_000, priorTaxablePaise: 9_000_000 })
        .suggestedTdsPaise,
    ).toBe(0);
    expect(tdsRate('194C', 'BQRPK7788D', null, '2026-10-12')).toBe('1.0000'); // individual (4th char P)
    expect(tdsRate('194C', null, null, '2026-10-12')).toBe('20.0000');
    expect(tdsRate('194C', 'BQRPK7788D', '0.5000', '2026-10-12')).toBe('0.5000');
    // prior TDS is subtracted and never goes below zero; whole rupees
    expect(
      suggestTds({ ...base, taxablePaise: 1_000_000, priorTaxablePaise: 9_600_000, priorTdsPaise: 500_000 })
        .suggestedTdsPaise,
    ).toBe(0);
    expect(
      suggestTds({ ...base, taxablePaise: 3_012_345, priorTaxablePaise: 0 }).suggestedTdsPaise % 100,
    ).toBe(0);
    expect(financialYearOf('2026-10-12')).toBe('2026-27');
    expect(financialYearOf('2027-03-31')).toBe('2026-27');
    expect(financialYearOf('2027-04-01')).toBe('2027-28');
  });
});

describe('BR-21-53 recurrence', () => {
  it('T21-05 monthly on day 31 clamps; weekly; daily; end date', () => {
    const m = { frequency: 'MONTHLY' as const, intervalCount: 1, dayOfMonth: 31, startDate: '2026-01-10' };
    expect(occurrencesFrom(m, '2026-01-01', 4)).toEqual([
      '2026-01-31',
      '2026-02-28',
      '2026-03-31',
      '2026-04-30',
    ]);
    const q = { frequency: 'QUARTERLY' as const, intervalCount: 1, dayOfMonth: 5, startDate: '2026-04-10' };
    expect(occurrencesFrom(q, '2026-01-01', 2)).toEqual(['2026-07-05', '2026-10-05']);
    const w = { frequency: 'WEEKLY' as const, intervalCount: 2, weekday: 1, startDate: '2026-11-18' };
    expect(occurrencesFrom(w, '2026-11-01', 2)).toEqual(['2026-11-23', '2026-12-07']);
    const d = {
      frequency: 'DAILY' as const,
      intervalCount: 3,
      startDate: '2026-11-01',
      endDate: '2026-11-07',
    };
    expect(occurrencesFrom(d, '2026-11-01', 5)).toEqual(['2026-11-01', '2026-11-04', '2026-11-07']);
    expect(nextDue({ ...m }, '2026-11-16')).toBe('2026-11-30');
    expect(nextDue(d, '2026-11-08')).toBeNull();
  });
  it('invalid combinations', () => {
    expect(recurrenceValid({ frequency: 'WEEKLY', startDate: '2026-11-01' })).toBe(false);
    expect(recurrenceValid({ frequency: 'MONTHLY', startDate: '2026-11-01', dayOfMonth: 5 })).toBe(true);
    expect(recurrenceValid({ frequency: 'DAILY', startDate: '2026-11-01', weekday: 3 })).toBe(false);
    expect(
      recurrenceValid({ frequency: 'YEARLY', startDate: '2026-11-01', dayOfMonth: 5, intervalCount: 13 }),
    ).toBe(false);
  });
});

describe('BR-21-64, 65 readings', () => {
  it('T21-06 consumption with multiplier, decrease, reset', () => {
    expect(
      consumption({
        readingType: 'NORMAL',
        readingMilli: 1_252_960,
        previousMilli: 1_234_560,
        multiplier: '1.0000',
      }),
    ).toEqual({
      ok: true,
      consumptionMilli: 18_400,
    });
    expect(
      consumption({ readingType: 'NORMAL', readingMilli: 2000, previousMilli: 1000, multiplier: '2.5000' }),
    ).toEqual({ ok: true, consumptionMilli: 2500 });
    expect(
      consumption({ readingType: 'ESTIMATED', readingMilli: 999, previousMilli: 1000, multiplier: '1.0000' }),
    ).toEqual({
      ok: false,
      code: 'READING_DECREASED',
    });
    expect(
      consumption({
        readingType: 'RESET',
        readingMilli: 5,
        previousMilli: 1000,
        multiplier: '1.0000',
        resetConsumptionMilli: 700,
      }),
    ).toEqual({
      ok: true,
      consumptionMilli: 700,
    });
  });
  it('T21-07 HIGH and ZERO flags', () => {
    const hist = [10_000, 12_000, 14_000]; // average 12,000
    expect(
      readingFlag({
        consumptionMilli: 36_001,
        scope: 'UNIT',
        approvedConsumptions: hist,
        highFactor: '3.0000',
      }),
    ).toBe('HIGH');
    expect(
      readingFlag({
        consumptionMilli: 36_000,
        scope: 'UNIT',
        approvedConsumptions: hist,
        highFactor: '3.0000',
      }),
    ).toBe('NONE');
    expect(
      readingFlag({
        consumptionMilli: 99_999,
        scope: 'UNIT',
        approvedConsumptions: hist.slice(1),
        highFactor: '3.0000',
      }),
    ).toBe('NONE');
    expect(
      readingFlag({ consumptionMilli: 0, scope: 'UNIT', approvedConsumptions: [], highFactor: '3.0000' }),
    ).toBe('ZERO');
    expect(
      readingFlag({ consumptionMilli: 0, scope: 'COMMON', approvedConsumptions: [], highFactor: '3.0000' }),
    ).toBe('NONE');
    expect(averageOfLast3([1, 2, 3, 4])).toBe(3);
    expect(averageOfLast3([1, 2])).toBeNull();
  });
});
