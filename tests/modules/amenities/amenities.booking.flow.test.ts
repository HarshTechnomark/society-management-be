import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  AmenityBlackout,
  ApprovalRequest,
  AuditLog,
  Booking,
  ChargeHead,
  Deposit,
  EntitlementOverride,
  Invoice,
  Notification,
  PaymentOrder,
  Society,
  closeDb,
  sequelize,
} from '../../../src/models';
import { drainQueues } from '../../../src/lib/queue';
import { advanceBalance } from '../../../src/modules/payments/payments.advances';
import { settleCapture } from '../../../src/modules/payments/payments.settle';
import { decide } from '../../../src/modules/approvals/approvals.public';
import { syncDeposit } from '../../../src/modules/accounts/accounts.deposits.service';
import { invoices } from '../../../src/modules/billing/billing.public';
import { setBillingPorts } from '../../../src/modules/billing/billing.ports';
import { registerDepositHooks } from '../../../src/modules/accounts/accounts.periods.jobs';
import { ensureSystemUser } from '../../helpers/approvals-decide';
import { ensureSeeded } from '../../../src/modules/billing/billing.heads.service';
import { PERM } from '../../../src/modules/amenities/amenities.constants';
import {
  acceptOffer,
  cancelAsAdmin,
  cancelMine,
  createBooking,
  payBooking,
  quoteBooking,
} from '../../../src/modules/amenities/amenities.booking.service';
import { bookingOrderHook, bookingDepositHooks } from '../../../src/modules/amenities/amenities.hooks';
import {
  runBlackoutCancel,
  runExpireHolds,
  runPromoteWaitlist,
  runRevalidateBookers,
  runSettleDeposits,
} from '../../../src/modules/amenities/amenities.booking.jobs';
import { lifecycle } from '../../../src/modules/amenities/amenities.lifecycle';
import { setAmenityPorts } from '../../../src/modules/amenities/amenities.ports';
import { UnprocessableError } from '../../../src/utils/errors';
import { actx, resetAmenities } from '../../helpers/amenities';
import {
  addAmenity,
  bookingRow,
  bookingWorld,
  ist,
  payInvoice,
  setAmenitySetting,
} from '../../helpers/amenities-booking';
import { systemCtx } from '../../../src/types/context';
import { invalidate as invalidateEntitlements } from '../../../src/modules/subscriptions/entitlements.service';
import { featureOff } from '../../helpers/society-setup';

afterAll(closeDb);
let w: Awaited<ReturnType<typeof bookingWorld>>;
beforeAll(async () => {
  await resetAmenities();
  registerDepositHooks(); // module 13 approval type DEPOSIT_REFUND (raised by the settlement job)
  w = await bookingWorld();
  await ensureSystemUser(); // jobs raise module 14 requests as the system user
  // T18-11 money as in the spec: GST on (module 11 adds 18 % on AMENITY_BOOKING)
  await Society.update({ gstin: '27AAAAS1234A1Z5' } as never, { where: { id: w.sid } });
  await setAmenitySetting(w.sid, 'billing.applyGst', true);
  await ensureSeeded(w.sid);
  await ChargeHead.update({ sacCode: '999652' } as never, { where: { societyId: w.sid, sacCode: null } });
}, 240_000);

const code = async (p: Promise<unknown>): Promise<string | undefined> => {
  try {
    await p;
  } catch (e) {
    return (e as { code?: string }).code;
  }
  return 'NO_ERROR';
};
const owner = (i: number) => w.owners[i]!.ctx;
const unit = (i: number) => w.units[i]!.id;
const hallSlot = { date: '2026-11-14', startTime: '17:00', endTime: '21:00', headcount: 40 };
const sys = () => ({ ...systemCtx('t'), society: owner(0).society });
/** Module 16 delivery rows (any status, skipped included) of `amenities.booking_cancelled` for a booking. */
const cancelChannels = async (bookingId: number): Promise<string[]> =>
  (
    await Notification.findAll({
      where: { sourceType: 'booking', sourceId: bookingId, templateKey: 'amenities.booking_cancelled' },
    })
  ).map(n => n.channel);

describe('8.8 quote and 8.9 create with money (T18-01 numbers, T18-11, T18-12, T18-14, T18-15)', () => {
  it('quote matches 8.8 and creates nothing', async () => {
    ist('2026-11-10', '10:00');
    const hall = await addAmenity(w, 'hall');
    const q = await quoteBooking(
      owner(0),
      { amenityId: hall.id, unitId: unit(0), ...hallSlot, purpose: 'Party' },
      'RESIDENT',
    );
    expect(q).toMatchObject({
      available: true,
      localDate: '2026-11-14',
      slotLabel: '17:00–21:00',
      startAt: '2026-11-14T11:30:00.000Z',
      endAt: '2026-11-14T15:30:00.000Z',
      rateType: 'MEMBER',
      ratePaise: 150000,
      baseFeePaise: 600000,
      surchargePaise: 120000,
      feePaise: 720000,
      gstEstimatePaise: 129600,
      depositPaise: 500000,
      estimatedTotalPaise: 1349600,
      paymentMode: 'PAY_NOW',
      requiresApproval: true,
      limits: { month: { limit: 2, used: 0 }, week: null, active: null },
      cancelCutoffMinutes: 360,
      termsText: 'No loud music after 22:00.',
      problems: [],
    });
    expect(await Booking.count({ where: { amenityId: hall.id } })).toBe(0);
    // a rule failure is a problem, not an error (8.8)
    const bad = await quoteBooking(
      owner(0),
      {
        amenityId: hall.id,
        unitId: unit(0),
        date: '2026-11-14',
        startTime: '17:00',
        endTime: '18:00',
        headcount: 100,
      },
      'RESIDENT',
    );
    expect(bad.available).toBe(false);
    expect(bad.problems.map(p => p.code)).toEqual(['BOOKING_DURATION_INVALID', 'BOOKING_HEADCOUNT_INVALID']);
  });

  it('T18-11 PAY_NOW with deposit: HELD, fee invoice 849600, deposit invoice 500000, one order booking:<id> of 1349600; pay repeats it', async () => {
    ist('2026-11-10', '10:00');
    const hall = await addAmenity(w, 'hall', { rules: { requiresApproval: false } });
    const r = await createBooking(owner(0), { amenityId: hall.id, unitId: unit(0), ...hallSlot }, 'RESIDENT');
    expect(r.message).toBe('Booking held. Complete payment within 15 minutes.');
    const { booking, checkout, paymentError } = r.data;
    expect(paymentError).toBeNull();
    expect(booking).toMatchObject({
      status: 'HELD',
      holdReason: 'PAYMENT',
      holdExpiresAt: '2026-11-10T04:45:00.000Z',
      feePaise: 720000,
      chargeTotalPaise: 849600,
      depositPaise: 500000,
      depositStatus: 'AWAITING_PAYMENT',
      unitLabel: 'A-101',
    });
    expect(booking.bookingNo).toMatch(/^BKG\/2026-27\/\d{6}$/);
    const b = await bookingRow(booking.id);
    expect(Number((await Invoice.findByPk(b.chargeInvoiceId!))!.totalPaise)).toBe(849600);
    expect(Number((await Invoice.findByPk(b.depositInvoiceId!))!.totalPaise)).toBe(500000);
    const order = (await PaymentOrder.findByPk(b.paymentOrderId!))!;
    expect(order.dedupeKey).toBe(`booking:${b.id}`);
    expect(order.refType).toBe('booking');
    expect(checkout).toMatchObject({ orderId: order.id, gateway: expect.any(Object) });
    expect(Number(order.basePaise)).toBe(1349600);
    expect(
      await AuditLog.count({ where: { entityId: b.id, action: 'amenities.booking.checkout_started' } }),
    ).toBe(1);
    // pay (8.12) repeats the same invoices and order
    const again = await payBooking(owner(0), b.id);
    expect(again.data.checkout?.orderId).toBe(order.id);
    expect(await Invoice.count({ where: { refType: 'booking', refId: b.id } })).toBe(1);
    expect(
      await AuditLog.count({ where: { entityId: b.id, action: 'amenities.booking.checkout_started' } }),
    ).toBe(1);
    // another flat cannot pay it (8.11)
    expect(await code(payBooking(owner(1), b.id))).toBe('BOOKING_NOT_FOUND');

    // T18-12 module 12 capture: onPaid confirms, token set, notification after commit
    const sent = (key: string) =>
      Notification.count({ where: { sourceType: 'booking', sourceId: b.id, templateKey: key } });
    await sequelize.transaction(async t => {
      await bookingOrderHook.onPaid(sys(), order, {} as never, t);
      expect(await sent('amenities.booking_confirmed')).toBe(0); // nothing is sent inside the transaction
    });
    expect(await sent('amenities.booking_confirmed')).toBeGreaterThanOrEqual(1);
    const paid = await bookingRow(b.id);
    expect(paid.status).toBe('CONFIRMED');
    expect(paid.checkInToken).toMatch(/^[A-Z2-7]{32}$/);
    expect(paid.paidAt).not.toBeNull();
    expect(await AuditLog.count({ where: { entityId: b.id, action: 'amenities.booking.confirmed' } })).toBe(
      1,
    );
    const audit = (await AuditLog.findOne({
      where: { entityId: b.id, action: 'amenities.booking.confirmed' },
    }))!;
    expect(JSON.stringify(audit.get({ plain: true }))).not.toContain(paid.checkInToken!);
    // a repeated hook changes nothing
    await sequelize.transaction(t => bookingOrderHook.onPaid(sys(), order, {} as never, t));
    expect((await bookingRow(b.id)).version).toBe(paid.version);
  });

  it('BR-18-28 paying from the Pay list confirms on the next read; T18-13 an unpaid hold with a dead order expires with credit and deposit cancel', async () => {
    ist('2026-11-10', '10:00');
    const hall = await addAmenity(w, 'hall', { rules: { requiresApproval: false } });
    const a = (
      await createBooking(owner(1), { amenityId: hall.id, unitId: unit(1), ...hallSlot }, 'RESIDENT')
    ).data.booking;
    const ra = await bookingRow(a.id);
    await payInvoice(w.sid, ra.chargeInvoiceId!);
    await payInvoice(w.sid, ra.depositInvoiceId!);
    const synced = await sequelize.transaction(t => lifecycle.syncPayment(owner(1), a.id, t));
    expect(synced.status).toBe('CONFIRMED');

    const hall2 = await addAmenity(w, 'hall', { rules: { requiresApproval: false } });
    const x = (
      await createBooking(owner(2), { amenityId: hall2.id, unitId: unit(2), ...hallSlot }, 'RESIDENT')
    ).data.booking;
    const rx = await bookingRow(x.id);
    // inside the hold nothing happens
    ist('2026-11-10', '10:10');
    await runExpireHolds();
    expect((await bookingRow(x.id)).status).toBe('HELD');
    // past the hold with a live order: wait (module 12 expires it)
    ist('2026-11-10', '10:20');
    await runExpireHolds();
    expect((await bookingRow(x.id)).status).toBe('HELD');
    await PaymentOrder.update({ status: 'EXPIRED' } as never, { where: { id: rx.paymentOrderId! } });
    await runExpireHolds();
    const ex = await bookingRow(x.id);
    expect(ex.status).toBe('EXPIRED');
    expect(ex.expiredAt).not.toBeNull();
    expect(Number(ex.creditedPaise)).toBe(849600);
    expect(Number((await Invoice.findByPk(rx.chargeInvoiceId!))!.creditedPaise)).toBe(849600);
    expect(ex.depositStatus).toBe('CANCELLED');
    expect((await Deposit.findByPk(rx.depositId!))!.status).toBe('CANCELLED');

    // T18-14 a late capture leaves it EXPIRED and audits late_payment
    // through module 12's real capture (settleCapture runs the order hook in its transaction)
    const order = (await PaymentOrder.findByPk(rx.paymentOrderId!))!;
    const advanceBefore = await advanceBalance(w.sid, unit(2));
    const settled = await sequelize.transaction(t =>
      settleCapture(
        Number(order.gatewayAccountId),
        {
          id: `pay_late_${order.id}`,
          status: 'captured',
          amountPaise: Number(order.grossAmountPaise),
          method: 'upi',
          orderId: order.gatewayOrderId!,
        },
        t,
      ),
    );
    expect(settled.outcome).toBe('SETTLED');
    expect((await bookingRow(x.id)).status).toBe('EXPIRED');
    // the fee and deposit invoices were credited/cancelled, so the whole payment lands in the flat advance (module 12)
    expect(await advanceBalance(w.sid, unit(2))).toBe(advanceBefore + Number(order.basePaise));
    expect(
      await AuditLog.count({ where: { entityId: x.id, action: 'amenities.booking.late_payment' } }),
    ).toBe(1);
  });

  it('T18-15 CHARGE_TO_UNIT confirms at once with an AMENITY_BOOKING invoice due today + 7', async () => {
    ist('2026-11-10', '10:00');
    const hall = await addAmenity(w, 'hall', {
      rules: { requiresApproval: false, paymentMode: 'CHARGE_TO_UNIT', depositPaise: 0 },
    });
    const r = await createBooking(owner(0), { amenityId: hall.id, unitId: unit(0), ...hallSlot }, 'RESIDENT');
    expect(r.message).toBe('Booking confirmed');
    expect(r.data.checkout).toBeNull();
    const b = await bookingRow(r.data.booking.id);
    expect(b.status).toBe('CONFIRMED');
    expect(b.checkInToken).toMatch(/^[A-Z2-7]{32}$/);
    const inv = (await invoices.get(w.sid, b.chargeInvoiceId!))!;
    expect(inv.dueDate).toBe('2026-11-17');
    expect(inv.lines.some(l => l.headKey === 'AMENITY_BOOKING')).toBe(true);
    expect(Number(b.chargeTotalPaise)).toBe(inv.totalPaise);
  });

  it('a module 12 error leaves the booking HELD with paymentError (BR-18-27)', async () => {
    ist('2026-11-10', '10:00');
    const hall = await addAmenity(w, 'hall', { rules: { requiresApproval: false } });
    setAmenityPorts({
      money: {
        createOrder: async () => {
          throw new UnprocessableError(
            'GATEWAY_NOT_CONFIGURED',
            'Online payment is not set up for this society',
          );
        },
      },
    });
    try {
      const r = await createBooking(
        owner(1),
        { amenityId: hall.id, unitId: unit(1), ...hallSlot },
        'RESIDENT',
      );
      expect(r.data.booking.status).toBe('HELD');
      expect(r.data.checkout).toBeNull();
      expect(r.data.paymentError).toEqual({
        code: 'GATEWAY_NOT_CONFIGURED',
        message: 'Online payment is not available. Contact the office.',
      });
    } finally {
      setAmenityPorts();
    }
  });
});

describe('approval (T18-16) and admin bookings', () => {
  it('PENDING_APPROVAL → approved by the facility manager → HELD 24 h → paid → CONFIRMED; reject frees the slot', async () => {
    ist('2026-11-10', '10:00');
    const hall = await addAmenity(w, 'hall');
    expect(
      await code(createBooking(owner(0), { amenityId: hall.id, unitId: unit(0), ...hallSlot }, 'RESIDENT')),
    ).toBe('VALIDATION_FAILED'); // purpose needed
    const r = await createBooking(
      owner(0),
      { amenityId: hall.id, unitId: unit(0), ...hallSlot, purpose: 'Diwali get-together' },
      'RESIDENT',
    );
    expect(r.message).toBe('Sent for approval');
    expect(r.data.booking.status).toBe('PENDING_APPROVAL');
    const b = await bookingRow(r.data.booking.id);
    const req = (await ApprovalRequest.findByPk(b.approvalRequestId!))!;
    expect(req).toMatchObject({ type: 'BOOKING', entityType: 'booking', categoryKey: `AMENITY_${hall.id}` });
    expect(Number(req.amountPaise)).toBe(720000);
    // the slot is blocked while pending
    expect(
      await code(
        createBooking(
          owner(1),
          { amenityId: hall.id, unitId: unit(1), ...hallSlot, purpose: 'Party' },
          'RESIDENT',
        ),
      ),
    ).toBe('BOOKING_SLOT_TAKEN');
    const fm = actx(w.society, w.facilityManagerId, {
      roleKey: 'facility_manager',
      permissions: [PERM.bookingsApprove],
    });
    await decide(fm, req.id!, 'APPROVE', { version: Number(req.version) });
    const held = await bookingRow(b.id);
    expect(held.status).toBe('HELD');
    expect(held.holdReason).toBe('PAYMENT');
    expect(held.holdExpiresAt!.toISOString()).toBe('2026-11-11T04:30:00.000Z');
    expect(held.decidedByUserId).toBe(w.facilityManagerId);
    expect(held.chargeInvoiceId).toBeNull(); // created when the resident opens Pay
    const pay = await payBooking(owner(0), b.id);
    expect(pay.data.checkout).not.toBeNull();
    const row = await bookingRow(b.id);
    const order = (await PaymentOrder.findByPk(row.paymentOrderId!))!;
    await sequelize.transaction(t => bookingOrderHook.onPaid(sys(), order, {} as never, t));
    expect((await bookingRow(b.id)).status).toBe('CONFIRMED');

    // reject path
    const hall2 = await addAmenity(w, 'hall');
    const p = (
      await createBooking(
        owner(1),
        { amenityId: hall2.id, unitId: unit(1), ...hallSlot, purpose: 'Birthday' },
        'RESIDENT',
      )
    ).data.booking;
    const req2 = (await ApprovalRequest.findOne({ where: { type: 'BOOKING', entityId: p.id } }))!;
    await decide(fm, req2.id!, 'REJECT', { version: Number(req2.version), reason: 'Hall is being painted' });
    const rej = await bookingRow(p.id);
    expect(rej.status).toBe('REJECTED');
    expect(rej.decisionNote).toBe('Hall is being painted');
    const again = await createBooking(
      owner(2),
      { amenityId: hall2.id, unitId: unit(2), ...hallSlot, purpose: 'Get-together' },
      'RESIDENT',
    );
    expect(again.data.booking.status).toBe('PENDING_APPROVAL');
    // a resident cancel withdraws the open request (BR-18-32)
    const c = await cancelMine(owner(2), again.data.booking.id, { version: again.data.booking.version });
    expect(c).toMatchObject({ status: 'CANCELLED', refundPct: '100.0000' });
    expect(
      (await ApprovalRequest.findOne({ where: { type: 'BOOKING', entityId: again.data.booking.id } }))!
        .status,
    ).toBe('CANCELLED');
  });

  it('admin bookings: flat booking charged to the flat with the deposit raised; society event free; override needs approve (BR-18-26, BR-18-33)', async () => {
    ist('2026-11-10', '10:00');
    const hall = await addAmenity(w, 'hall');
    const admin = actx(w.society, w.adminId, { permissions: [PERM.bookingsCreate] });
    const r = await createBooking(
      admin,
      { amenityId: hall.id, unitId: unit(2), bookedFor: 'UNIT', ...hallSlot },
      'ADMIN',
    );
    const b = await bookingRow(r.data.booking.id);
    expect(b).toMatchObject({
      status: 'CONFIRMED',
      paymentMode: 'CHARGE_TO_UNIT',
      isAdminBooking: true,
      bookerRelation: 'STAFF',
      depositStatus: 'AWAITING_PAYMENT',
    });
    expect(b.chargeInvoiceId).not.toBeNull();
    expect(b.depositId).not.toBeNull();
    const ev = await createBooking(
      admin,
      {
        amenityId: hall.id,
        bookedFor: 'SOCIETY',
        date: '2026-11-15',
        startTime: '17:00',
        endTime: '21:00',
        headcount: 80,
      },
      'ADMIN',
    );
    expect((await bookingRow(ev.data.booking.id)).toJSON()).toMatchObject({
      status: 'CONFIRMED',
      bookedFor: 'SOCIETY',
      unitId: null,
      feePaise: 0,
      depositPaise: 0,
      paymentMode: 'NONE',
    });
    // override: notice skipped (1 hour ahead), needs amenities.bookings.approve
    const soon = {
      amenityId: hall.id,
      unitId: unit(2),
      bookedFor: 'UNIT' as const,
      date: '2026-11-10',
      startTime: '11:00',
      endTime: '13:00',
      headcount: 10,
    };
    expect(await code(createBooking(admin, soon, 'ADMIN'))).toBe('BOOKING_NOTICE_TOO_SHORT');
    expect(
      await code(
        createBooking(admin, { ...soon, overrideRules: true, overrideReason: 'Committee meeting' }, 'ADMIN'),
      ),
    ).toBe('PERMISSION_DENIED');
    const approver = actx(w.society, w.adminId, { permissions: [PERM.bookingsCreate, PERM.bookingsApprove] });
    const o = await createBooking(
      approver,
      { ...soon, overrideRules: true, overrideReason: 'Committee meeting' },
      'ADMIN',
    );
    expect((await bookingRow(o.data.booking.id)).rulesOverridden).toBe(true);
    // an inactive amenity is 422 for the admin, 404 for residents
    const off = await addAmenity(w, 'court', { status: 'INACTIVE' });
    const courtSlot = { date: '2026-11-12', startTime: '07:00', endTime: '08:00', headcount: 2 };
    expect(
      await code(
        createBooking(
          admin,
          { amenityId: off.id, unitId: unit(0), bookedFor: 'UNIT', ...courtSlot },
          'ADMIN',
        ),
      ),
    ).toBe('AMENITY_INACTIVE');
    expect(
      await code(createBooking(owner(0), { amenityId: off.id, unitId: unit(0), ...courtSlot }, 'RESIDENT')),
    ).toBe('AMENITY_NOT_FOUND');
  });
});

describe('cancellation (T18-17, T18-18, BR-18-33) and deposits (BR-18-40, BR-18-41)', () => {
  it('cancel at 30 h on a paid booking: 50 %, credit 424800; the settlement job raises the deposit refund', async () => {
    ist('2026-11-10', '10:00');
    // module 12 stand-in: a credit above what is owed releases the payment to the flat's advance (BR-11-42)
    setBillingPorts({
      payments: {
        onInvoiceCancelled: async (ctx, invoiceId, t) => {
          const inv = (await Invoice.findByPk(invoiceId, { transaction: t }))!;
          const paid = Number(inv.paidPaise);
          if (paid > 0) await invoices.reverseAllocation(ctx as never, invoiceId, paid, t);
        },
      },
    });
    const hall = await addAmenity(w, 'hall', { rules: { requiresApproval: false } });
    const r = await createBooking(owner(0), { amenityId: hall.id, unitId: unit(0), ...hallSlot }, 'RESIDENT');
    const b0 = await bookingRow(r.data.booking.id);
    await payInvoice(w.sid, b0.chargeInvoiceId!);
    await payInvoice(w.sid, b0.depositInvoiceId!);
    await sequelize.transaction(t => lifecycle.syncPayment(owner(0), b0.id, t));
    await syncDeposit(w.sid, b0.depositId!); // module 13 sees the payment → onDepositPaid
    let b = await bookingRow(b0.id);
    expect(b.status).toBe('CONFIRMED');
    expect(b.depositStatus).toBe('HELD');
    // BR-18-41 the callback is idempotent
    await sequelize.transaction(t =>
      bookingDepositHooks.onDepositPaid(
        sys(),
        { refType: 'booking', refId: b.id, depositId: b.depositId! },
        t,
      ),
    );
    expect((await bookingRow(b.id)).version).toBe(b.version);

    // T18-18 inside the cut-off (6 h)
    ist('2026-11-14', '12:00');
    expect(await code(cancelMine(owner(0), b.id, { version: b.version }))).toBe(
      'BOOKING_CANCEL_WINDOW_CLOSED',
    );
    // stale version
    ist('2026-11-13', '11:00');
    expect(await code(cancelMine(owner(0), b.id, { version: b.version - 1 }))).toBe('STALE_VERSION');
    const c = await cancelMine(owner(0), b.id, { version: b.version, reason: 'Plans changed' });
    // section 10: a resident cancellation sends no WhatsApp (in-app and push only)
    expect(await cancelChannels(b.id)).not.toContain('WHATSAPP');
    expect(await cancelChannels(b.id)).toContain('PUSH');
    expect(c).toMatchObject({
      status: 'CANCELLED',
      refundPct: '50.0000',
      creditedPaise: 424800,
      depositStatus: 'HELD',
      depositNote: 'Deposit refund will be raised by the settlement job',
    });
    b = await bookingRow(b.id);
    expect(b).toMatchObject({
      cancelSource: 'RESIDENT',
      checkInToken: null,
      cancelledByUserId: w.owners[0]!.userId,
    });
    // T18-31 a cancelled booking cannot be cancelled again
    expect(await code(cancelMine(owner(0), b.id, { version: b.version }))).toBe('INVALID_STATE');

    const s = await runSettleDeposits();
    expect(s.settled).toBeGreaterThanOrEqual(1);
    b = await bookingRow(b.id);
    expect(b.depositStatus).toBe('SETTLING');
    expect(await ApprovalRequest.count({ where: { type: 'DEPOSIT_REFUND', entityId: b.depositId! } })).toBe(
      1,
    );
    expect(b.depositSettleRequestedAt).not.toBeNull();
    // a second run changes nothing
    await runSettleDeposits();
    expect((await bookingRow(b.id)).version).toBe(b.version);
    // module 13 refunds: REFUNDED with the amount (BR-18-41)
    await sequelize.transaction(t =>
      bookingDepositHooks.onDepositRefunded(
        sys(),
        { refType: 'booking', refId: b.id, depositId: b.depositId!, refundedPaise: 500000 },
        t,
      ),
    );
    expect((await bookingRow(b.id)).toJSON()).toMatchObject({
      depositStatus: 'REFUNDED',
      depositRefundedPaise: 500000,
    });
  });

  it('admin cancel refunds 100 % (or the policy on request) and needs a reason', async () => {
    ist('2026-11-10', '10:00');
    const hall = await addAmenity(w, 'hall', {
      rules: { requiresApproval: false, paymentMode: 'CHARGE_TO_UNIT', depositPaise: 0 },
    });
    const admin = actx(w.society, w.adminId, { permissions: [PERM.bookingsEdit] });
    const one = (
      await createBooking(owner(1), { amenityId: hall.id, unitId: unit(1), ...hallSlot }, 'RESIDENT')
    ).data.booking;
    ist('2026-11-13', '11:00');
    const full = await cancelAsAdmin(admin, one.id, {
      reason: 'Hall unavailable',
      refundMode: 'FULL',
      version: one.version,
    });
    expect(full.refundPct).toBe('100.0000');
    // section 10: an admin cancellation keeps WhatsApp
    expect(await cancelChannels(one.id)).toContain('WHATSAPP');
    expect((await bookingRow(one.id)).cancelSource).toBe('ADMIN');
    ist('2026-11-10', '10:00');
    const two = (
      await createBooking(
        owner(1),
        { amenityId: hall.id, unitId: unit(1), ...hallSlot, date: '2026-11-21' },
        'RESIDENT',
      )
    ).data.booking;
    ist('2026-11-20', '11:00');
    const pol = await cancelAsAdmin(admin, two.id, {
      reason: 'On the resident request',
      refundMode: 'POLICY',
      version: two.version,
    });
    expect(pol.refundPct).toBe('50.0000');
  });
});

describe('waitlist (T18-25, BR-18-42 … 44, T18-31)', () => {
  it('BR-18-35 / BR-18-44: two waitlisted; cancel frees the slot → first offered; offer expires → second offered and accepts', async () => {
    ist('2026-11-10', '10:00');
    const court = await addAmenity(w, 'court', { rules: { maxBookingsPerUnitPerWeek: null } });
    const slot = {
      amenityId: court.id,
      date: '2026-11-12',
      startTime: '18:00',
      endTime: '19:00',
      headcount: 2,
    };
    const held = (await createBooking(owner(0), { ...slot, unitId: unit(0) }, 'RESIDENT')).data.booking;
    expect(held.status).toBe('CONFIRMED');
    expect(await code(createBooking(owner(1), { ...slot, unitId: unit(1) }, 'RESIDENT'))).toBe(
      'BOOKING_SLOT_TAKEN',
    );
    const w1 = await createBooking(owner(1), { ...slot, unitId: unit(1), joinWaitlist: true }, 'RESIDENT');
    expect(w1.message).toBe('Added to the waitlist');
    expect(w1.data.booking.status).toBe('WAITLISTED');
    ist('2026-11-10', '10:01');
    const w2 = (await createBooking(owner(2), { ...slot, unitId: unit(2), joinWaitlist: true }, 'RESIDENT'))
      .data.booking;
    // a free slot with joinWaitlist books normally and says so
    const free = await createBooking(
      owner(2),
      { ...slot, startTime: '19:00', endTime: '20:00', unitId: unit(2), joinWaitlist: true },
      'RESIDENT',
    );
    expect(free.data.booking.status).toBe('CONFIRMED');
    expect(free.message).toMatch(/^The slot is free/);
    // waitlist off → WAITLIST_DISABLED
    const plain = await addAmenity(w, 'court', {
      rules: { maxBookingsPerUnitPerWeek: null, waitlistEnabled: false },
    });
    expect(
      await code(
        createBooking(
          owner(1),
          { ...slot, amenityId: plain.id, unitId: unit(1), joinWaitlist: true },
          'RESIDENT',
        ),
      ),
    ).toBe('WAITLIST_DISABLED');

    await cancelMine(owner(0), held.id, { version: held.version });
    await drainQueues(); // promote-waitlist job (jobId wl:<amenity>:<bucket>, 2 s)
    const o1 = await bookingRow(w1.data.booking.id);
    expect(o1.status).toBe('HELD');
    expect(o1.holdReason).toBe('OFFER');
    expect(o1.holdExpiresAt!.toISOString()).toBe('2026-11-10T06:31:00.000Z'); // now + 120 min
    expect((await bookingRow(w2.id)).status).toBe('WAITLISTED');
    expect(await AuditLog.count({ where: { entityId: o1.id, action: 'amenities.booking.offer_made' } })).toBe(
      1,
    );

    // the offer expires in the sweep → the next one is offered (T18-31: accepting the expired offer is BOOKING_HOLD_EXPIRED)
    ist('2026-11-10', '12:32');
    expect(await code(acceptOffer(owner(1), o1.id, { version: o1.version }))).toBe('BOOKING_HOLD_EXPIRED');
    await runExpireHolds();
    expect((await bookingRow(o1.id)).status).toBe('EXPIRED');
    await drainQueues();
    const o2 = await bookingRow(w2.id);
    expect(o2.status).toBe('HELD');
    expect(o2.holdReason).toBe('OFFER');
    expect(await code(acceptOffer(owner(1), o2.id, { version: o2.version }))).toBe('BOOKING_NOT_FOUND');
    const acc = await acceptOffer(owner(2), o2.id, { version: o2.version });
    expect(acc.data.booking.status).toBe('CONFIRMED');
    expect(
      await AuditLog.count({ where: { entityId: o2.id, action: 'amenities.booking.offer_accepted' } }),
    ).toBe(1);
    // nothing left to promote
    expect(await runPromoteWaitlist(w.sid, court.id)).toEqual({ offered: [], expired: [] });
  });

  it('BR-18-43 promotion re-checks dues, but only with the plan key amenities.dues_based_restriction (BR-18-31)', async () => {
    ist('2026-11-10', '10:00');
    await setAmenitySetting(w.sid, 'amenities.duesBlockEnabled', true);
    await setAmenitySetting(w.sid, 'amenities.duesBlockAbovePaise', 500000);
    const slot = { date: '2026-11-12', startTime: '18:00', endTime: '19:00', headcount: 2 };
    /** A booked slot with one waitlisted flat; the booking is cancelled once the flat owes more than the threshold. */
    const setUp = async () => {
      setAmenityPorts({ money: { ledgerBalance: async () => 0 } }); // no dues while booking and joining
      const court = await addAmenity(w, 'court', { rules: { maxBookingsPerUnitPerWeek: null } });
      const held = (
        await createBooking(owner(0), { ...slot, amenityId: court.id, unitId: unit(0) }, 'RESIDENT')
      ).data.booking;
      const wl = (
        await createBooking(
          owner(1),
          { ...slot, amenityId: court.id, unitId: unit(1), joinWaitlist: true },
          'RESIDENT',
        )
      ).data.booking;
      expect(wl.status).toBe('WAITLISTED');
      return { court, held, wl };
    };
    try {
      // with the key: the waitlisted flat now owes 14,200 → EXPIRED "Dues pending"
      const a = await setUp();
      setAmenityPorts({ money: { ledgerBalance: async () => 1420000 } });
      await cancelMine(owner(0), a.held.id, { version: a.held.version });
      await drainQueues();
      const ea = await bookingRow(a.wl.id);
      expect(ea.status).toBe('EXPIRED');
      expect(
        await AuditLog.count({ where: { entityId: ea.id, action: 'amenities.booking.offer_made' } }),
      ).toBe(0);
      // without the key (plan downgrade): the dues block does not apply → offered
      const b = await setUp();
      setAmenityPorts({ money: { ledgerBalance: async () => 1420000 } });
      await featureOff(w.sid, 'amenities.dues_based_restriction');
      await cancelMine(owner(0), b.held.id, { version: b.held.version });
      await drainQueues();
      expect((await bookingRow(b.wl.id)).toJSON()).toMatchObject({ status: 'HELD', holdReason: 'OFFER' });
    } finally {
      setAmenityPorts();
      await EntitlementOverride.update({ revokedAt: new Date() } as never, {
        where: { societyId: w.sid, entitlementKey: 'amenities.dues_based_restriction' },
      });
      await invalidateEntitlements(w.sid);
      await setAmenitySetting(w.sid, 'amenities.duesBlockEnabled', false);
    }
  });
});

describe('dues block (T18-19) and closures (BR-18-13, blackout-cancel of T18-20)', () => {
  it('balance above the threshold refuses; a dues-exempt amenity books', async () => {
    ist('2026-11-10', '10:00');
    await setAmenitySetting(w.sid, 'amenities.duesBlockEnabled', true);
    await setAmenitySetting(w.sid, 'amenities.duesBlockAbovePaise', 500000);
    const gym = await addAmenity(w, 'gym', { rules: { maxBookingsPerUnitPerWeek: null } });
    const court = await addAmenity(w, 'court', { rules: { maxBookingsPerUnitPerWeek: null } });
    setAmenityPorts({ money: { ledgerBalance: async () => 1420000 } });
    try {
      const err = await createBooking(
        owner(1),
        {
          amenityId: court.id,
          unitId: unit(1),
          date: '2026-11-12',
          startTime: '07:00',
          endTime: '08:00',
          headcount: 2,
        },
        'RESIDENT',
      ).catch(e => e);
      expect(err.code).toBe('BOOKING_DUES_PENDING');
      expect(err.errors[0]).toMatchObject({
        field: 'balancePaise',
        message: '1420000',
        balancePaise: 1420000,
      });
      const ok = await createBooking(
        owner(1),
        {
          amenityId: gym.id,
          unitId: unit(1),
          date: '2026-11-12',
          startTime: '07:00',
          endTime: '08:00',
          headcount: 1,
        },
        'RESIDENT',
      );
      expect(ok.data.booking.status).toBe('CONFIRMED');
    } finally {
      setAmenityPorts();
      await setAmenitySetting(w.sid, 'amenities.duesBlockEnabled', false);
    }
  });

  it('blackout-cancel cancels the 3 overlapping bookings at 100 % (source BLACKOUT); new bookings are blacked out', async () => {
    ist('2026-11-10', '10:00');
    const court = await addAmenity(w, 'court', { rules: { maxBookingsPerUnitPerWeek: null } });
    const ids: number[] = [];
    for (const [i, h] of [
      [0, '07'],
      [1, '08'],
      [2, '09'],
    ] as const)
      ids.push(
        (
          await createBooking(
            owner(i),
            {
              amenityId: court.id,
              unitId: unit(i),
              date: '2026-11-13',
              startTime: `${h}:00`,
              endTime: `${Number(h) + 1}`.padStart(2, '0') + ':00',
              headcount: 2,
            },
            'RESIDENT',
          )
        ).data.booking.id,
      );
    const bo = await AmenityBlackout.create({
      societyId: w.sid,
      amenityId: court.id,
      kind: 'MAINTENANCE',
      title: 'Floor polishing',
      startAt: new Date('2026-11-13T01:30:00Z'),
      endAt: new Date('2026-11-13T05:30:00Z'),
      cancelExisting: true,
      createdBy: w.adminId,
      updatedBy: null,
    } as never);
    expect(await runBlackoutCancel(w.sid, bo.id)).toEqual({ cancelled: 3 });
    // section 10: blackout cancellations keep WhatsApp
    for (const id of ids) expect(await cancelChannels(id)).toContain('WHATSAPP');
    for (const id of ids)
      expect((await bookingRow(id)).toJSON()).toMatchObject({
        status: 'CANCELLED',
        cancelSource: 'BLACKOUT',
        refundPct: '100.0000',
        blackoutId: bo.id,
        cancelReason: 'Floor polishing',
      });
    expect((await AmenityBlackout.findByPk(bo.id))!.cancelledCount).toBe(3);
    // a repeat run skips them
    expect(await runBlackoutCancel(w.sid, bo.id)).toEqual({ cancelled: 0 });
    const err = await createBooking(
      owner(0),
      {
        amenityId: court.id,
        unitId: unit(0),
        date: '2026-11-13',
        startTime: '08:00',
        endTime: '09:00',
        headcount: 2,
      },
      'RESIDENT',
    ).catch(e => e);
    expect(err.code).toBe('BOOKING_BLACKED_OUT');
    expect(err.errors[0]).toMatchObject({ reason: 'BLACKOUT', title: 'Floor polishing' });
  });

  it('revalidate-bookers cancels a future booking whose booker left and whose flat has no eligible resident', async () => {
    ist('2026-11-10', '10:00');
    const room = await addAmenity(w, 'guest', {
      rules: { paymentMode: 'NONE', pricingModel: 'FREE', memberRatePaise: 0, depositPaise: 0 },
    });
    const b = (
      await createBooking(
        owner(2),
        { amenityId: room.id, unitId: unit(2), date: '2026-11-20', nights: 2, headcount: 2 },
        'RESIDENT',
      )
    ).data.booking;
    expect(b.status).toBe('CONFIRMED');
    // still linked: nothing happens
    expect((await runRevalidateBookers(w.sid)).cancelled).toBe(0);
    // the booker is now someone without a link to A-201, and the amenity only takes tenants (A-201 has none)
    await Booking.update({ bookedByUserId: w.tenantA102.userId } as never, { where: { id: b.id } });
    await sequelize.query(
      `UPDATE amenity_rules SET eligibleRelations = '["TENANT"]' WHERE amenityId = ${room.id}`,
    );
    expect((await runRevalidateBookers(w.sid)).cancelled).toBeGreaterThanOrEqual(1);
    expect((await bookingRow(b.id)).toJSON()).toMatchObject({
      status: 'CANCELLED',
      cancelSource: 'SYSTEM',
      cancelReason: 'BOOKER_LEFT_UNIT',
      refundPct: '100.0000',
    });
  });
});
