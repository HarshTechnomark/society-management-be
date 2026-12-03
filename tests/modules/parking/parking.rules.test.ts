import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  activationCharge,
  activeDaysIn,
  assertAllotmentDates,
  assertCharge,
  assertFineAmount,
  assertPhotos,
  assertPlace,
  assertTransferDate,
  bulkCodes,
  cacheMode,
  checkVehicleLimit,
  classifyPlate,
  defaultCharge,
  defaultIsCovered,
  docDateOk,
  drawKeyOf,
  drawRefOf,
  duplicateCodes,
  endOutcome,
  escalationDue,
  evAmount,
  evFieldProblems,
  evShare,
  findConflict,
  fineable,
  firstName,
  guestNoShowDue,
  guestOverlap,
  guestWindowOk,
  initialVehicleStatus,
  mapPairOk,
  mergeable,
  mergedPhotos,
  monthlyChargeDue,
  needsReverification,
  normaliseFastagId,
  normaliseRegNo,
  normaliseRfidUid,
  normaliseSlotCode,
  normaliseStickerNo,
  offerExpiresAt,
  offerExpiringSoon,
  offerOpen,
  overstayDue,
  overstayFee,
  preBookStartOk,
  preBookingInMatchWindow,
  priorityGroupFor,
  prorate,
  queueOrder,
  queuePosition,
  rangesOverlap,
  reminderStageDue,
  renewalReminderDue,
  renewedValidTo,
  rentalProblem,
  repeatWarningDue,
  roundHalfUpDiv,
  runLottery,
  searchFragment,
  searchOrder,
  seedTextOk,
  slotCodeExists,
  statusOnCreate,
  stickerExpired,
  stickerValidTo,
  vehicleWarnings,
  yearYYOf,
} from '../../../src/modules/parking/parking.rules';
import type { AllotmentSpan } from '../../../src/modules/parking/parking.types';

const code = (fn: () => unknown): string | null => {
  try {
    fn();
  } catch (e) {
    return (e as { code: string }).code;
  }
  return null;
};
const errs = (fn: () => unknown): unknown => {
  try {
    fn();
  } catch (e) {
    return (e as { errors?: unknown }).errors;
  }
  return null;
};
const YY = 26;

describe('BR-19-23 registration numbers (T19-01, T19-02)', () => {
  it('T19-01 normalises the spec examples', () => {
    expect(classifyPlate('mh-12 ab 1234', YY)).toEqual({ regNo: 'MH12AB1234', plateFormat: 'STANDARD' });
    expect(classifyPlate('22 BH 1234 AA', YY)).toEqual({ regNo: '22BH1234AA', plateFormat: 'BH_SERIES' });
    expect(classifyPlate('DL 1C AB 123', YY)).toEqual({ regNo: 'DL01CAB0123', plateFormat: 'STANDARD' });
    expect(classifyPlate('MH12AB12345', YY)).toBeNull();
    expect(classifyPlate('XX12AB1234', YY)).toEqual({ regNo: 'XX12AB1234', plateFormat: 'OTHER' });
    expect(classifyPlate('MH12AB0000', YY)).toBeNull();
  });
  it('section 14 rows: old Delhi plate, temporary registration, dots and hyphens', () => {
    expect(classifyPlate('DL 3C 1234', YY)).toEqual({ regNo: 'DL03C1234', plateFormat: 'STANDARD' });
    expect(classifyPlate('TR 01 2026 1234', YY)).toEqual({ regNo: 'TR0120261234', plateFormat: 'OTHER' });
    expect(classifyPlate('MH-12-AB-1234', YY)!.regNo).toBe(classifyPlate('mh12ab1234', YY)!.regNo);
    expect(classifyPlate('M.H.12.A.B.1234', YY)!.regNo).toBe('MH12AB1234');
    expect(classifyPlate('AB1', YY)).toBeNull();
    expect(classifyPlate('MH12AB1234!', YY)).toBeNull();
    expect(classifyPlate('MH12AB12345678', YY)).toBeNull(); // 14 characters
  });
  it('BR-19-23 an incomplete standard plate is refused: MH12 and MH 12 AB have no number; other text is OTHER', () => {
    // a known state code with only a district (and series) is never read as district 1 + number 2
    expect(classifyPlate('MH12', YY)).toBeNull();
    expect(classifyPlate('MH 12 AB', YY)).toBeNull();
    expect(classifyPlate('DL 3C', YY)).toBeNull();
    for (const raw of ['MH12', 'mh-12', 'MH 12 AB'])
      for (const allowOther of [true, false])
        expect(code(() => normaliseRegNo(raw, { yearYY: YY, allowOther }))).toBe('VEHICLE_NUMBER_INVALID');
    // old format without series letters: a two-digit district and a 1-4 digit number
    expect(classifyPlate('MH 12 1234', YY)).toEqual({ regNo: 'MH121234', plateFormat: 'STANDARD' });
    expect(classifyPlate('MH121', YY)).toEqual({ regNo: 'MH120001', plateFormat: 'STANDARD' });
    expect(classifyPlate('DL 3C 1234', YY)).toEqual({ regNo: 'DL03C1234', plateFormat: 'STANDARD' });
    expect(classifyPlate('MH10', YY)).toBeNull(); // number 0000
    expect(classifyPlate('ABCD', YY)).toEqual({ regNo: 'ABCD', plateFormat: 'OTHER' });
    expect(normaliseRegNo('ABCD', { yearYY: YY, allowOther: true }).plateFormat).toBe('OTHER');
    expect(code(() => normaliseRegNo('ABCD', { yearYY: YY, allowOther: false }))).toBe(
      'PLATE_FORMAT_NOT_ALLOWED',
    );
    expect(code(() => normaliseRegNo('ABC', { yearYY: YY, allowOther: true }))).toBe(
      'VEHICLE_NUMBER_INVALID',
    );
  });
  it('T19-02 BH year digits 20 and next year are not BH; OTHER when allowed, 422 when not', () => {
    expect(classifyPlate('20 BH 1234 AA', YY)!.plateFormat).toBe('OTHER');
    expect(classifyPlate('27 BH 1234 AA', YY)!.plateFormat).toBe('OTHER');
    expect(classifyPlate('21 BH 0001 A', YY)!.plateFormat).toBe('BH_SERIES');
    expect(classifyPlate('26 BH 0001 A', YY)!.plateFormat).toBe('BH_SERIES');
    expect(code(() => normaliseRegNo('27 BH 1234 AA', { yearYY: YY, allowOther: false }))).toBe(
      'PLATE_FORMAT_NOT_ALLOWED',
    );
    expect(normaliseRegNo('27 BH 1234 AA', { yearYY: YY, allowOther: true }).plateFormat).toBe('OTHER');
  });
  it('normaliseRegNo throws 422 VEHICLE_NUMBER_INVALID with the field; input length 4–16 as typed', () => {
    expect(code(() => normaliseRegNo('MH12AB12345', { yearYY: YY, allowOther: true }))).toBe(
      'VEHICLE_NUMBER_INVALID',
    );
    expect(errs(() => normaliseRegNo('abc', { yearYY: YY, allowOther: true, field: 'guestRegNo' }))).toEqual([
      { field: 'guestRegNo', message: 'Not a valid Indian registration number' },
    ]);
    expect(code(() => normaliseRegNo('M H 1 2 A B 1 2 3 4', { yearYY: YY, allowOther: true }))).toBe(
      'VEHICLE_NUMBER_INVALID',
    );
    expect(yearYYOf('2026-11-16')).toBe(26);
  });
  it('BR-19-60 search fragment 4–12 after normalisation, else 400', () => {
    expect(searchFragment(' 12-34 ')).toBe('1234');
    expect(code(() => searchFragment('123'))).toBe('VALIDATION_FAILED');
    expect(code(() => searchFragment('MH12AB1234567'))).toBe('VALIDATION_FAILED');
    const rows = [{ regNo: 'MH12AB1234' }, { regNo: '1234' }, { regNo: 'GJ01CD1234' }];
    expect(searchOrder(rows, '1234').map(r => r.regNo)).toEqual(['1234', 'GJ01CD1234', 'MH12AB1234']);
  });
});

describe('5.1 slots', () => {
  it('BR-19-1 / BR-19-2 code and covered default', () => {
    expect(normaliseSlotCode(' b1-045 ')).toBe('B1-045');
    expect(normaliseSlotCode('-B1')).toBeNull();
    expect(normaliseSlotCode('A'.repeat(21))).toBeNull(); // T19-35
    expect(defaultIsCovered('OPEN')).toBe(false);
    expect(defaultIsCovered('STILT')).toBe(true);
  });
  it('BR-19-9 range B1-001…B1-120, limits, duplicates; SLOT_CODE_EXISTS lists every code', () => {
    const codes = bulkCodes({ prefix: 'B1-', from: 1, to: 120, padding: 3 });
    expect(codes.length).toBe(120);
    expect([codes[0], codes[44], codes[119]]).toEqual(['B1-001', 'B1-045', 'B1-120']);
    expect(code(() => bulkCodes({ prefix: 'B1-', from: 1, to: 501 }))).toBe('VALIDATION_FAILED');
    expect(code(() => bulkCodes({ prefix: 'b 1', from: 1, to: 2 }))).toBe('VALIDATION_FAILED');
    expect(code(() => bulkCodes({ prefix: 'B', from: 1, to: 2, padding: 6 }))).toBe('VALIDATION_FAILED');
    expect(code(() => bulkCodes({ prefix: '-', from: 1, to: 2 }))).toBe('VALIDATION_FAILED'); // generated code breaks BR-19-1
    expect(bulkCodes({ prefix: '', from: 0, to: 0, padding: 1 })).toEqual(['0']);
    expect(duplicateCodes(['A', 'B', 'A', 'C', 'B', 'A'])).toEqual(['A', 'B']);
    const e = slotCodeExists(['B1-045', 'B1-046']);
    expect([e.status, e.code, e.errors!.map(x => x.slotCode)]).toEqual([
      409,
      'SLOT_CODE_EXISTS',
      ['B1-045', 'B1-046'],
    ]);
  });
  it('BR-19-6 EV fields and the map pair', () => {
    expect(evFieldProblems({ isEvCharging: true, evChargerType: 'AC_TYPE2', evRatedKw: '7.4' })).toEqual([]);
    expect(evFieldProblems({ isEvCharging: true }).map(p => p.field)).toEqual(['evChargerType']);
    expect(
      evFieldProblems({ isEvCharging: true, evChargerType: 'AC_TYPE2', evRatedKw: '60.1' }).map(p => p.field),
    ).toEqual(['evRatedKw']);
    expect(
      evFieldProblems({ isEvCharging: true, evChargerType: 'AC_TYPE2', evRatedKw: '0.9' }).map(p => p.field),
    ).toEqual(['evRatedKw']);
    expect(evFieldProblems({ isEvCharging: false, evRatedKw: '7.4' }).map(p => p.field)).toEqual([
      'isEvCharging',
    ]);
    expect([mapPairOk(1, 2), mapPairOk(null, null), mapPairOk(1, null)]).toEqual([true, true, false]);
  });
});

describe('5.2 allotments', () => {
  const span = (o: Partial<AllotmentSpan>): AllotmentSpan => ({
    id: 1,
    unitId: 101,
    unitLabel: 'A-1203',
    tenure: 'SOCIETY_ALLOTTED',
    parentAllotmentId: null,
    status: 'ACTIVE',
    fromDate: '2026-11-01',
    toDate: null,
    ...o,
  });
  it('T19-03 overlap: (1–30 Nov, 1 Dec–open) no; (1 Nov–open, 1–31 Dec) yes; same-day ranges yes', () => {
    expect(
      rangesOverlap(
        { fromDate: '2026-11-01', toDate: '2026-11-30' },
        { fromDate: '2026-12-01', toDate: null },
      ),
    ).toBe(false);
    expect(
      rangesOverlap(
        { fromDate: '2026-11-01', toDate: null },
        { fromDate: '2026-12-01', toDate: '2026-12-31' },
      ),
    ).toBe(true);
    expect(
      rangesOverlap(
        { fromDate: '2026-12-05', toDate: '2026-12-05' },
        { fromDate: '2026-12-05', toDate: '2026-12-05' },
      ),
    ).toBe(true);
  });
  it('BR-19-12 conflict: holder vs holder and user vs user only; guests, finals and ignored ids skipped (US-19-03)', () => {
    const existing = [
      span({ id: 9101 }),
      span({
        id: 9102,
        tenure: 'RENTED',
        parentAllotmentId: 9101,
        unitId: 102,
        fromDate: '2026-11-10',
        toDate: '2026-11-20',
      }),
    ];
    const holder = {
      fromDate: '2026-12-01',
      toDate: null,
      tenure: 'SOCIETY_ALLOTTED' as const,
      parentAllotmentId: null,
    };
    expect(findConflict(holder, existing)!.id).toBe(9101);
    expect(findConflict(holder, existing, [9101])).toBeNull();
    const rental = {
      fromDate: '2026-11-15',
      toDate: '2026-11-25',
      tenure: 'RENTED' as const,
      parentAllotmentId: 9101,
    };
    expect(findConflict(rental, existing)!.id).toBe(9102);
    expect(findConflict({ ...rental, fromDate: '2026-11-21' }, existing)).toBeNull();
    expect(findConflict(holder, [span({ toDate: '2026-11-30' })])).toBeNull();
    expect(findConflict(holder, [span({ status: 'ENDED' }), span({ tenure: 'GUEST' })])).toBeNull();
  });
  it('BR-19-11 dates and status on create; BR-19-15 end outcome; 8.9 transfer window', () => {
    expect(code(() => assertAllotmentDates({ fromDate: '2025-11-15', toDate: null }, '2026-11-16'))).toBe(
      'ALLOTMENT_DATES_INVALID',
    );
    expect(
      code(() => assertAllotmentDates({ fromDate: '2025-11-16', toDate: null }, '2026-11-16')),
    ).toBeNull();
    expect(
      code(() => assertAllotmentDates({ fromDate: '2026-12-01', toDate: '2026-11-30' }, '2026-11-16')),
    ).toBe('ALLOTMENT_DATES_INVALID');
    expect(
      code(() =>
        assertAllotmentDates({ fromDate: '2026-12-01', toDate: '2027-11-17' }, '2026-11-16', {
          capToDate: true,
        }),
      ),
    ).toBe('ALLOTMENT_DATES_INVALID');
    expect([statusOnCreate('2026-11-16', '2026-11-16'), statusOnCreate('2026-11-17', '2026-11-16')]).toEqual([
      'ACTIVE',
      'SCHEDULED',
    ]);
    expect(endOutcome('2026-11-01', '2026-11-15', '2026-11-16')).toBe('ENDED');
    expect(endOutcome('2026-11-01', '2026-11-16', '2026-11-16')).toBe('ACTIVE');
    expect(code(() => endOutcome('2026-11-01', '2026-10-31', '2026-11-16'))).toBe('ALLOTMENT_DATES_INVALID');
    expect(code(() => assertTransferDate('2026-11-17', '2026-11-01', '2026-11-16'))).toBeNull();
    expect(code(() => assertTransferDate('2026-10-16', '2026-10-01', '2026-11-16'))).toBe(
      'ALLOTMENT_DATES_INVALID',
    );
    expect(code(() => assertTransferDate('2026-11-01', '2026-11-01', '2026-11-16'))).toBe(
      'ALLOTMENT_DATES_INVALID',
    );
  });
  it('T19-12 rental problems: outside parent, child of RENTED, same flat', () => {
    const parent = {
      tenure: 'OWNED' as const,
      status: 'ACTIVE' as const,
      unitId: 101,
      slotId: 701,
      fromDate: '2026-11-01',
      toDate: '2026-12-31',
    };
    const child = { slotId: 701, unitId: 102, fromDate: '2026-11-10', toDate: '2026-11-20' };
    expect(rentalProblem(parent, child)).toBeNull();
    expect(rentalProblem(parent, { ...child, toDate: null })).toBe('RENTAL_OUTSIDE_PARENT');
    expect(rentalProblem(parent, { ...child, fromDate: '2026-10-31' })).toBe('RENTAL_OUTSIDE_PARENT');
    expect(rentalProblem({ ...parent, tenure: 'RENTED' }, child)).toBe('RENTAL_OF_RENTED');
    expect(rentalProblem(parent, { ...child, unitId: 101 })).toBe('RENTAL_SAME_UNIT');
    expect(rentalProblem({ ...parent, status: 'ENDED' }, child)).toBe('RENTAL_PARENT_INVALID');
    expect(rentalProblem(parent, { ...child, slotId: 702 })).toBe('RENTAL_PARENT_INVALID');
    expect(rentalProblem({ ...parent, toDate: null }, { ...child, toDate: null })).toBeNull();
  });
});

describe('5.3 charges (T19-04, T19-06)', () => {
  it('T19-04 proration 50000 × 15 / 30 = 25000; 50000 × 1 / 31 = 1613; 0 → 0', () => {
    expect(prorate(50000, 15, 30)).toBe(25000);
    expect(prorate(50000, 1, 31)).toBe(1613);
    expect(prorate(0, 15, 30)).toBe(0);
    expect(roundHalfUpDiv(5, 2)).toBe(3);
    expect(roundHalfUpDiv(-5, 2)).toBe(-3);
  });
  it('US-19-02 activation charge: 16 Nov with billing day 1 charges 15 of 30 days; on or before the billing day nothing', () => {
    expect(activationCharge(50000, '2026-11-16', 1)).toEqual({ month: '2026-11', amountPaise: 25000 });
    expect(activationCharge(50000, '2026-11-01', 1)).toBeNull();
    expect(activationCharge(50000, '2026-11-05', 10)).toBeNull();
    expect(activationCharge(50000, '2026-12-31', 1)).toEqual({ month: '2026-12', amountPaise: 1613 });
    expect(activationCharge(0, '2026-11-16', 1)).toEqual({ month: '2026-11', amountPaise: 0 });
  });
  it('BR-19-20 monthly run due once per month on the billing date', () => {
    const a = {
      status: 'ACTIVE' as const,
      chargeMode: 'MONTHLY_ADHOC' as const,
      lastBilledMonth: '2026-11',
      fromDate: '2026-11-16',
      toDate: null,
    };
    expect(monthlyChargeDue(a, '2026-12', '2026-12-01')).toBe(true);
    expect(monthlyChargeDue(a, '2026-11', '2026-11-01')).toBe(false);
    expect(monthlyChargeDue({ ...a, toDate: '2026-11-30' }, '2026-12', '2026-12-01')).toBe(false);
    expect(monthlyChargeDue({ ...a, chargeMode: 'BILLING_RULE' }, '2026-12', '2026-12-01')).toBe(false);
    expect(
      monthlyChargeDue({ ...a, lastBilledMonth: null, fromDate: '2026-12-02' }, '2026-12', '2026-12-01'),
    ).toBe(false);
  });
  it('BR-19-19 defaults and validation', () => {
    const s = {
      defaultChargeMode: 'MONTHLY_ADHOC' as const,
      defaultMonthlyChargeFourWheelerPaise: 50000,
      defaultMonthlyChargeTwoWheelerPaise: 20000,
    };
    expect(defaultCharge('OWNED', 'FOUR_WHEELER', s)).toEqual({
      chargeMode: 'NONE',
      monthlyChargePaise: 50000,
    });
    expect(defaultCharge('SOCIETY_ALLOTTED', 'TWO_WHEELER', s)).toEqual({
      chargeMode: 'MONTHLY_ADHOC',
      monthlyChargePaise: 20000,
    });
    expect(code(() => assertCharge('MONTHLY_ADHOC', 0))).toBe('CHARGE_INVALID');
    expect(code(() => assertCharge('NONE', 10_000_001))).toBe('VALIDATION_FAILED'); // T19-35
    expect(code(() => assertCharge('BILLING_RULE', 50000))).toBeNull();
  });
  it('T19-06 EV amount 42500 Wh × 1200 / 1000 = 51000; 1 Wh → 1; shared month by active days', () => {
    expect(evAmount(42500n, 1200)).toBe(51000);
    expect(evAmount(1, 1200)).toBe(1);
    expect(evShare(51000, 15, 30)).toBe(25500);
    expect(activeDaysIn('2026-11', { fromDate: '2026-11-16', toDate: null })).toBe(15);
    expect(activeDaysIn('2026-11', { fromDate: '2026-10-01', toDate: '2026-11-10' })).toBe(10);
    expect(activeDaysIn('2026-11', { fromDate: '2026-12-01', toDate: null })).toBe(0);
  });
});

describe('5.4 vehicles', () => {
  it('BR-19-27 status on create and re-verification', () => {
    expect(initialVehicleStatus({ byAdmin: true, requireVerification: true, plateFormat: 'STANDARD' })).toBe(
      'ACTIVE',
    );
    expect(initialVehicleStatus({ byAdmin: false, requireVerification: true, plateFormat: 'STANDARD' })).toBe(
      'PENDING_VERIFICATION',
    );
    expect(
      initialVehicleStatus({ byAdmin: false, requireVerification: false, plateFormat: 'BH_SERIES' }),
    ).toBe('ACTIVE');
    expect(initialVehicleStatus({ byAdmin: true, requireVerification: false, plateFormat: 'OTHER' })).toBe(
      'PENDING_VERIFICATION',
    );
    const base = { byResident: true, status: 'ACTIVE' as const, requireVerification: true };
    expect(needsReverification({ ...base, changed: { regNo: true } })).toBe(true);
    expect(needsReverification({ ...base, changed: { rcFileId: true } })).toBe(true);
    expect(needsReverification({ ...base, changed: {} })).toBe(false);
    expect(needsReverification({ ...base, byResident: false, changed: { regNo: true } })).toBe(false);
    expect(needsReverification({ ...base, requireVerification: false, changed: { regNo: true } })).toBe(
      false,
    );
  });
  it('BR-19-24 limit: residents never exceed; admins with a 5–200 reason are over-limit (T19-15)', () => {
    expect(checkVehicleLimit({ current: 1, limit: 2, isAdmin: false })).toEqual({ isOverLimit: false });
    expect(
      errs(() => checkVehicleLimit({ current: 2, limit: 2, isAdmin: false, overLimitReason: 'Second car' })),
    ).toEqual([{ field: 'vehicleClass', message: 'Vehicle limit reached', limit: 2, current: 2 }]);
    expect(
      code(() => checkVehicleLimit({ current: 2, limit: 2, isAdmin: true, overLimitReason: 'abc' })),
    ).toBe('VEHICLE_LIMIT_EXCEEDED');
    expect(
      checkVehicleLimit({ current: 2, limit: 2, isAdmin: true, overLimitReason: 'Old car sold next week' }),
    ).toEqual({ isOverLimit: true });
  });
  it('BR-19-28 document dates and warnings; BR-19-29 reminder stages', () => {
    expect([
      docDateOk('2021-11-16', '2026-11-16'),
      docDateOk('2021-11-15', '2026-11-16'),
      docDateOk('2036-11-17', '2026-11-16'),
    ]).toEqual([true, false, false]);
    expect(
      vehicleWarnings(
        { insuranceValidTo: '2026-11-15', pucValidTo: '2026-11-16', isOverLimit: true },
        '2026-11-16',
      ),
    ).toEqual(['INSURANCE_EXPIRED', 'OVER_LIMIT']);
    expect(reminderStageDue('2026-12-16', '2026-11-16', 0)).toBe(1);
    expect(reminderStageDue('2026-12-17', '2026-11-16', 0)).toBeNull();
    expect(reminderStageDue('2026-11-23', '2026-11-16', 1)).toBe(2);
    expect(reminderStageDue('2026-11-23', '2026-11-16', 2)).toBeNull();
    expect(reminderStageDue('2026-11-16', '2026-11-16', 0)).toBe(3);
    expect(reminderStageDue('2026-11-15', '2026-11-16', 0)).toBeNull();
    expect(reminderStageDue(null, '2026-11-16', 0)).toBeNull();
  });
});

describe('5.5 guest parking (T19-05)', () => {
  const at = (s: string) => new Date(s);
  it('T19-05 overstay fee: end 22:00 IST, grace 15, ₹50/h; out 23:20 → 10000, 22:14 → 0, 22:16 → 5000', () => {
    const base = { guestEndsAt: at('2026-11-16T16:30:00Z'), graceMinutes: 15, feePerHourPaise: 5000 };
    expect(overstayFee({ ...base, checkedOutAt: at('2026-11-16T17:50:00Z') })).toBe(10000);
    expect(overstayFee({ ...base, checkedOutAt: at('2026-11-16T16:44:00Z') })).toBe(0);
    expect(overstayFee({ ...base, checkedOutAt: at('2026-11-16T16:46:00Z') })).toBe(5000);
    expect(overstayFee({ ...base, feePerHourPaise: 0, checkedOutAt: at('2026-11-16T17:50:00Z') })).toBe(0);
  });
  it('BR-19-31 … 34 windows, overlap, pre-booking, no-show, overstay alert', () => {
    expect(guestWindowOk(at('2026-11-16T12:30:00Z'), at('2026-11-16T16:30:00Z'), 4)).toBe(true);
    expect(guestWindowOk(at('2026-11-16T12:30:00Z'), at('2026-11-16T16:31:00Z'), 4)).toBe(false);
    expect(guestWindowOk(at('2026-11-16T12:30:00Z'), at('2026-11-16T12:30:00Z'), 4)).toBe(false);
    const a = { id: 1, startsAt: at('2026-11-16T12:00:00Z'), endsAt: at('2026-11-16T14:00:00Z') };
    expect(
      guestOverlap(a, { startsAt: at('2026-11-16T14:00:00Z'), endsAt: at('2026-11-16T15:00:00Z') }),
    ).toBe(false);
    expect(
      guestOverlap(a, { startsAt: at('2026-11-16T13:59:00Z'), endsAt: at('2026-11-16T15:00:00Z') }),
    ).toBe(true);
    const now = at('2026-11-16T04:30:00Z');
    expect(preBookStartOk(at('2026-11-16T04:45:00Z'), now, 7)).toBe(true);
    expect(preBookStartOk(at('2026-11-16T04:44:00Z'), now, 7)).toBe(false);
    expect(preBookStartOk(at('2026-11-23T04:31:00Z'), now, 7)).toBe(false);
    expect(preBookingInMatchWindow(at('2026-11-16T05:30:00Z'), now)).toBe(true);
    expect(preBookingInMatchWindow(at('2026-11-16T05:31:00Z'), now)).toBe(false);
    expect(guestNoShowDue(at('2026-11-16T03:29:00Z'), now)).toBe(true);
    expect(guestNoShowDue(at('2026-11-16T03:30:00Z'), now)).toBe(false);
    expect(overstayDue(at('2026-11-16T04:14:00Z'), 15, now)).toBe(true);
    expect(overstayDue(at('2026-11-16T04:15:00Z'), 15, now)).toBe(false);
  });
});

describe('5.6 stickers', () => {
  it('BR-19-36 numbers, RFID and FASTag formats', () => {
    expect(normaliseStickerNo(' pks/2026-27/000045 ')).toBe('PKS/2026-27/000045');
    expect(normaliseStickerNo('AB')).toBeNull();
    expect(normaliseStickerNo('AB 12')).toBeNull();
    expect(normaliseRfidUid('04a2b3c4')).toBe('04A2B3C4');
    expect(normaliseRfidUid('04A2B3C')).toBeNull();
    expect(normaliseFastagId('34161FA820328E4001234567')).toBe('34161FA820328E4001234567');
    expect(normaliseFastagId('XYZ')).toBeNull();
  });
  it('BR-19-38 validity, renew, expiry and renewal reminder', () => {
    expect(stickerValidTo('2026-11-02', 12)).toBe('2027-11-01');
    expect(stickerValidTo('2026-11-02', 0)).toBeNull();
    expect(stickerValidTo('2026-01-31', 1)).toBe('2026-02-27');
    expect(renewedValidTo('2027-11-01', '2026-11-16', 12)).toBe('2028-11-01');
    expect(renewedValidTo('2026-10-01', '2026-11-16', 12)).toBe('2027-11-15');
    expect([
      stickerExpired('2026-11-15', '2026-11-16'),
      stickerExpired('2026-11-16', '2026-11-16'),
      stickerExpired(null, '2026-11-16'),
    ]).toEqual([true, false, false]);
    expect(renewalReminderDue('2026-12-16', '2026-11-16', null)).toBe(true);
    expect(renewalReminderDue('2026-12-17', '2026-11-16', null)).toBe(false);
    expect(renewalReminderDue('2026-12-16', '2026-11-16', '2026-12-16')).toBe(false);
  });
});

describe('5.7 violations', () => {
  const now = new Date('2026-11-16T04:30:00Z');
  it('BR-19-40 photos and place', () => {
    expect(code(() => assertPhotos([]))).toBe('VIOLATION_PHOTO_REQUIRED');
    expect(code(() => assertPhotos([1, 2, 3, 4, 5, 6]))).toBe('VALIDATION_FAILED');
    expect(code(() => assertPhotos([1, 1]))).toBe('VALIDATION_FAILED');
    expect(code(() => assertPhotos([1, 2]))).toBeNull();
    expect(code(() => assertPlace({}))).toBe('VIOLATION_PLACE_REQUIRED');
    expect(code(() => assertPlace({ locationText: 'ab' }))).toBe('VIOLATION_PLACE_REQUIRED');
    expect(code(() => assertPlace({ locationText: 'Gate 2 ramp' }))).toBeNull();
    expect(code(() => assertPlace({ slotId: 701 }))).toBeNull();
  });
  it('BR-19-42 merge within 30 minutes on the same plate and place (T19-23); photos capped at 5', () => {
    const ex = {
      regNo: 'MH14XY9999',
      slotId: 701,
      locationNodeId: null,
      status: 'OWNER_NOTIFIED' as const,
      createdAt: new Date(now.getTime() - 29 * 60_000),
    };
    expect(mergeable(ex, { regNo: 'MH14XY9999', slotId: 701 }, now)).toBe(true);
    expect(
      mergeable(
        { ...ex, createdAt: new Date(now.getTime() - 31 * 60_000) },
        { regNo: 'MH14XY9999', slotId: 701 },
        now,
      ),
    ).toBe(false);
    expect(mergeable(ex, { regNo: 'MH14XY9999', slotId: 702 }, now)).toBe(false);
    expect(mergeable({ ...ex, status: 'RESOLVED' }, { regNo: 'MH14XY9999', slotId: 701 }, now)).toBe(false);
    expect(mergeable(ex, { regNo: null, slotId: 701 }, now)).toBe(false);
    expect(mergedPhotos([1, 2, 3], [3, 4, 5, 6])).toEqual([1, 2, 3, 4, 5]);
  });
  it('BR-19-46 escalation, BR-19-49 warning, BR-19-50 fineable and amount (T19-35)', () => {
    const v = {
      status: 'OWNER_NOTIFIED' as const,
      createdAt: new Date(now.getTime() - 30 * 60_000),
      escalatedAt: null,
    };
    expect(escalationDue(v, 30, now)).toBe(true);
    expect(escalationDue({ ...v, escalatedAt: now }, 30, now)).toBe(false);
    expect(escalationDue({ ...v, status: 'ESCALATED' }, 30, now)).toBe(false);
    expect(escalationDue(v, 31, now)).toBe(false);
    expect([
      repeatWarningDue(3, 3, false),
      repeatWarningDue(3, 3, true),
      repeatWarningDue(2, 3, false),
    ]).toEqual([true, false, false]);
    const r = { status: 'RESOLVED' as const, isConfirmed: true, offenderUnitId: 704, ruleViolationId: null };
    expect(fineable(r)).toBe(true);
    expect(fineable({ ...r, ruleViolationId: 7710 })).toBe(false);
    expect(fineable({ ...r, status: 'DISMISSED' })).toBe(false);
    expect(fineable({ ...r, isConfirmed: false })).toBe(false);
    expect(code(() => assertFineAmount(99))).toBe('FINE_AMOUNT_INVALID');
    expect(code(() => assertFineAmount(1_000_001))).toBe('FINE_AMOUNT_INVALID');
    expect(code(() => assertFineAmount(50000))).toBeNull();
  });
});

describe('5.8 waitlist and lottery (T19-24)', () => {
  const sha = (s: string) => createHash('sha256').update(s).digest('hex');
  it('BR-19-52 / 53 priority group and FIFO queue', () => {
    expect([priorityGroupFor(false), priorityGroupFor(true)]).toEqual(['NO_SLOT', 'ADDITIONAL']);
    const rows = [
      { id: 3, priorityGroup: 'ADDITIONAL' as const, queuedAt: new Date('2026-01-01T00:00:00Z') },
      { id: 2, priorityGroup: 'NO_SLOT' as const, queuedAt: new Date('2026-02-01T00:00:00Z') },
      { id: 1, priorityGroup: 'NO_SLOT' as const, queuedAt: new Date('2026-02-01T00:00:00Z') },
      { id: 4, priorityGroup: 'NO_SLOT' as const, queuedAt: new Date('2026-01-15T00:00:00Z') },
    ];
    expect(queueOrder(rows).map(r => r.id)).toEqual([4, 1, 2, 3]);
    expect(queuePosition(rows, 3)).toBe(4);
    expect(queuePosition(rows, 99)).toBeNull();
  });
  it('BR-19-54 / 55 offer window', () => {
    const now = new Date('2026-11-16T04:30:00Z');
    const exp = offerExpiresAt(now, 7);
    expect(exp.toISOString()).toBe('2026-11-23T04:30:00.000Z');
    expect(offerOpen(exp, new Date(exp.getTime() - 1))).toBe(true);
    expect(offerOpen(exp, exp)).toBe(false);
    expect(offerOpen(null, now)).toBe(false);
    expect(offerExpiringSoon(exp, new Date(exp.getTime() - 24 * 3_600_000))).toBe(true);
    expect(offerExpiringSoon(exp, new Date(exp.getTime() - 24 * 3_600_000 - 1))).toBe(false);
  });
  it('T19-24 LOTTERY_V1 with a fixed seed and five entries: identical results, priority group first, hashes ascending', () => {
    const seed = 'Sensex close 14-Nov-2026 77,412.35';
    const entries = [
      { entryId: 4101, priorityGroup: 'ADDITIONAL' as const },
      { entryId: 4102, priorityGroup: 'NO_SLOT' as const },
      { entryId: 4105, priorityGroup: 'NO_SLOT' as const },
      { entryId: 4109, priorityGroup: 'NO_SLOT' as const },
      { entryId: 4110, priorityGroup: 'ADDITIONAL' as const },
    ];
    const a = runLottery(seed, entries, [9010, 9011, 9012]);
    const b = runLottery(seed, [...entries].reverse(), [9010, 9011, 9012]);
    expect(b).toEqual(a);
    expect(a.algorithm).toBe('LOTTERY_V1');
    expect(a.snapshotHash).toBe(sha(JSON.stringify([4101, 4102, 4105, 4109, 4110])));
    for (const e of a.entries) expect(e.drawHash).toBe(sha(`${seed}:${e.entryId}`));
    const noSlot = a.entries.filter(e => e.priorityGroup === 'NO_SLOT');
    expect(noSlot.map(e => e.rank)).toEqual([1, 2, 3]);
    expect(noSlot.map(e => e.drawHash)).toEqual([...noSlot.map(e => e.drawHash)].sort());
    expect(a.entries.map(e => e.slotId)).toEqual([9010, 9011, 9012, null, null]);
    expect(a.entries.map(e => e.rank)).toEqual([1, 2, 3, 4, 5]);
  });
  it('BR-19-56 / 57 seed text, draw key and ref', () => {
    expect(seedTextOk('Sensex close 14-Nov-2026 77,412.35')).toBe(true);
    expect(seedTextOk('1234567')).toBe(false); // T19-35
    expect(seedTextOk('bad\nseed text')).toBe(false);
    expect(drawKeyOf('PLO/2026-27/000001')).toBe('PLO-2026-27-000001');
    expect(drawRefOf('PLO-2026-27-000001')).toBe('PLO/2026-27/000001');
    expect(drawRefOf('PLO-2026-27-1')).toBeNull();
  });
});

describe('5.9 lookup and cache', () => {
  it('BR-19-59 first name; BR-19-61 delta up to 7 days back', () => {
    expect(firstName(' Riya  Shah ')).toBe('Riya');
    expect(firstName(null)).toBeNull();
    const now = new Date('2026-11-16T04:30:00Z');
    expect(cacheMode(null, now)).toBe('FULL');
    expect(cacheMode(new Date(now.getTime() - 7 * 86_400_000), now)).toBe('DELTA');
    expect(cacheMode(new Date(now.getTime() - 7 * 86_400_000 - 1), now)).toBe('FULL');
    expect(cacheMode(new Date(now.getTime() + 1000), now)).toBe('FULL');
  });
});
