import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Booking, Society, closeDb } from '../../../src/models';
import { flushAcl } from '../../../src/modules/access-control/access-control.cache';
import { as, idem, lifecycleColumns, login, memberUser } from '../../helpers/access';
import { residentUser } from '../../helpers/residents';
import { resetAmenities } from '../../helpers/amenities';
import {
  addAmenity,
  adminClient,
  bookingRow,
  bookingWorld,
  ist,
  ownerClient,
  type Client,
} from '../../helpers/amenities-booking';

/** Part 18.2 routes: T18-26 (booking ids), T18-27, T18-28, T18-29 (quote), T18-30, T18-31, T18-32, T18-33. */
afterAll(closeDb);
let w: Awaited<ReturnType<typeof bookingWorld>>;
let starter: Awaited<ReturnType<typeof bookingWorld>>;
let admin: Client;
let o0: Client;
let o1: Client;
beforeAll(async () => {
  await resetAmenities();
  w = await bookingWorld('PREMIUM');
  starter = await bookingWorld('STARTER');
  admin = await adminClient(w);
  o0 = await ownerClient(w, 0);
  o1 = await ownerClient(w, 1);
}, 300_000);

const court = (amenityId: number, unitId: number, startTime = '07:00') => ({
  amenityId,
  unitId,
  date: '2026-11-12',
  startTime,
  endTime: `${String(Number(startTime.slice(0, 2)) + 1).padStart(2, '0')}:00`,
  headcount: 2,
});

describe('validation, idempotency and plans', () => {
  it('T18-30 strict bodies list the field; T18-32 idempotent create; T18-29 Starter is 402', async () => {
    ist('2026-11-10', '10:00');
    const c = await addAmenity(w, 'court', { rules: { maxBookingsPerUnitPerWeek: null } });
    const u = w.units[0]!.id;
    const bad = async (body: Record<string, unknown>, field: string) => {
      const r = await o0('post', '/me/bookings', body, { headers: idem() });
      expect(r.status, JSON.stringify(r.body)).toBe(400);
      expect(r.body.code).toBe('VALIDATION_FAILED');
      expect(r.body.errors.map((e: any) => e.field)).toContain(field);
    };
    await bad({ ...court(c.id, u), startTime: '25:00' }, 'startTime');
    await bad({ ...court(c.id, u), headcount: 0 }, 'headcount');
    await bad({ ...court(c.id, u), nights: 31 }, 'nights');
    await bad({ ...court(c.id, u), feePaise: 1 }, 'feePaise');
    await bad({ ...court(c.id, u), status: 'CONFIRMED' }, 'status');

    const key = idem();
    const one = await o0('post', '/me/bookings', court(c.id, u), { headers: key });
    expect(one.status, JSON.stringify(one.body)).toBe(201);
    expect(one.body.message).toBe('Booking confirmed');
    expect(one.body.data).toMatchObject({ checkout: null, paymentError: null });
    expect(Object.keys(one.body.data.booking).sort()).toEqual(
      [
        'id',
        'bookingNo',
        'status',
        'holdReason',
        'holdExpiresAt',
        'amenityId',
        'amenityName',
        'bookedFor',
        'unitId',
        'unitLabel',
        'localDate',
        'slotLabel',
        'startAt',
        'endAt',
        'headcount',
        'feePaise',
        'chargeTotalPaise',
        'depositPaise',
        'depositStatus',
        'damageStatus',
        'version',
      ].sort(),
    );
    const again = await o0('post', '/me/bookings', court(c.id, u), { headers: key });
    expect(again.status).toBe(201);
    expect(again.body.data.booking.id).toBe(one.body.data.booking.id);
    expect(await Booking.count({ where: { amenityId: c.id } })).toBe(1);
    const reused = await o0('post', '/me/bookings', court(c.id, u, '09:00'), { headers: key });
    expect(reused.body.code).toBe('IDEMPOTENCY_KEY_REUSED');
    // details of a taken slot (README error contract)
    const taken = await o1('post', '/me/bookings', court(c.id, w.units[1]!.id), { headers: idem() });
    expect(taken.status).toBe(409);
    expect(taken.body.code).toBe('BOOKING_SLOT_TAKEN');
    expect(taken.body.errors[0]).toMatchObject({ waitlistAllowed: true });
    // quote over HTTP reports it as a problem
    const q = await o1('post', '/me/bookings/quote', court(c.id, w.units[1]!.id));
    expect(q.status).toBe(200);
    expect(q.body.data.available).toBe(false);
    expect(q.body.data.problems[0].code).toBe('BOOKING_SLOT_TAKEN');
    // another flat's unit is 404
    const other = await o0('post', '/me/bookings/quote', court(c.id, w.units[1]!.id));
    expect(other.body.code).toBe('UNIT_NOT_FOUND');

    const sc = await adminClient(starter);
    const s = await sc('post', '/bookings/quote', { ...court(1, starter.units[0]!.id), bookedFor: 'UNIT' });
    expect(s.status).toBe(402);
    expect(s.body.code).toBe('FEATURE_NOT_IN_PLAN');
  });
});

describe('isolation and permissions', () => {
  it('T18-26 / T18-27 another society or flat is 404 on pay, accept-offer and cancel', async () => {
    ist('2026-11-10', '10:00');
    const c = await addAmenity(w, 'court', { rules: { maxBookingsPerUnitPerWeek: null } });
    const b = (await o0('post', '/me/bookings', court(c.id, w.units[0]!.id, '10:00'), { headers: idem() }))
      .body.data.booking;
    for (const p of ['pay', 'accept-offer', 'cancel']) {
      const r = await o1('post', `/me/bookings/${b.id}/${p}`, p === 'pay' ? {} : { version: b.version }, {
        headers: idem(),
      });
      expect(r.status, p).toBe(404);
      expect(r.body.code).toBe('BOOKING_NOT_FOUND');
    }
    const sc = await adminClient(starter);
    // a Starter admin is stopped by the plan; a PREMIUM admin of another society gets 404
    const other = await bookingWorld('PREMIUM');
    const oc = await adminClient(other);
    const r = await oc(
      'post',
      `/bookings/${b.id}/cancel`,
      { reason: 'Not ours at all', version: b.version },
      { headers: idem() },
    );
    expect(r.status).toBe(404);
    expect(r.body.code).toBe('BOOKING_NOT_FOUND');
    expect(
      (await sc('post', `/bookings/${b.id}/cancel`, { reason: 'Not ours', version: 1 }, { headers: idem() }))
        .status,
    ).toBe(402);
    // the own admin cancels it; a completed booking cannot be cancelled (T18-31)
    const ok = await admin(
      'post',
      `/bookings/${b.id}/cancel`,
      { reason: 'Court repairs', version: b.version },
      { headers: idem() },
    );
    expect(ok.status, JSON.stringify(ok.body)).toBe(200);
    expect(ok.body).toMatchObject({
      message: 'Booking cancelled',
      data: { status: 'CANCELLED', refundPct: '100.0000' },
    });
    const done = (await o0('post', '/me/bookings', court(c.id, w.units[0]!.id, '11:00'), { headers: idem() }))
      .body.data.booking;
    await Booking.update({ status: 'COMPLETED' } as never, { where: { id: done.id } });
    const cc = await admin(
      'post',
      `/bookings/${done.id}/cancel`,
      { reason: 'Too late now', version: done.version },
      { headers: idem() },
    );
    expect(cc.body.code).toBe('INVALID_STATE');
  });

  it('T18-28 accountant cannot cancel; a family member with a household DENY cannot book', async () => {
    ist('2026-11-10', '10:00');
    const c = await addAmenity(w, 'court', { rules: { maxBookingsPerUnitPerWeek: null } });
    const b = (await o0('post', '/me/bookings', court(c.id, w.units[0]!.id, '12:00'), { headers: idem() }))
      .body.data.booking;
    const acc = await memberUser(w.society, 'accountant', { name: 'Accountant' });
    const ac = as(await login(acc));
    const r = await ac(
      'post',
      `/bookings/${b.id}/cancel`,
      { reason: 'Trying to cancel', version: b.version },
      { headers: idem() },
    );
    expect(r.status).toBe(403);
    expect(r.body.code).toBe('PERMISSION_DENIED');

    const kid = await residentUser(w.society, w.units[0]!.id, {
      relation: 'FAMILY',
      name: 'Kabir',
      householdOf: 'OWNER',
    });
    const okBefore = await kid.c('post', '/me/bookings/quote', court(c.id, w.units[0]!.id, '13:00'));
    expect(okBefore.status, JSON.stringify(okBefore.body)).toBe(200);
    const deny = await o0('patch', `/me/household/${kid.resident.memberId}/grants`, {
      unitId: w.units[0]!.id,
      allow: [],
      deny: ['resident.amenities.create'],
    });
    expect(deny.status, JSON.stringify(deny.body)).toBe(200);
    await flushAcl();
    const refused = await kid.c('post', '/me/bookings', court(c.id, w.units[0]!.id, '13:00'), {
      headers: idem(),
    });
    expect(refused.status).toBe(403);
    expect(refused.body.code).toBe('PERMISSION_DENIED');
  });
});

describe('society state (T18-33, BR-18-46)', () => {
  it('suspended: create is 423, paying a HELD booking still works', async () => {
    ist('2026-11-10', '10:00');
    const hall = await addAmenity(w, 'hall', { rules: { requiresApproval: false } });
    const held = await o1(
      'post',
      '/me/bookings',
      {
        amenityId: hall.id,
        unitId: w.units[1]!.id,
        date: '2026-11-14',
        startTime: '17:00',
        endTime: '21:00',
        headcount: 40,
      },
      { headers: idem() },
    );
    expect(held.status, JSON.stringify(held.body)).toBe(201);
    expect(held.body.data.booking.status).toBe('HELD');
    await Society.update(lifecycleColumns('SUSPENDED') as never, { where: { id: w.sid } });
    await flushAcl();
    try {
      const c = await addAmenity(w, 'court', { rules: { maxBookingsPerUnitPerWeek: null } });
      const no = await o0('post', '/me/bookings', court(c.id, w.units[0]!.id), { headers: idem() });
      expect(no.status).toBe(423);
      expect(no.body.code).toBe('SOCIETY_SUSPENDED');
      const pay = await o1('post', `/me/bookings/${held.body.data.booking.id}/pay`, {}, { headers: idem() });
      expect(pay.status, JSON.stringify(pay.body)).toBe(200);
      expect(pay.body.data.checkout.orderId).toBe(
        (await bookingRow(held.body.data.booking.id)).paymentOrderId,
      );
    } finally {
      await Society.update(lifecycleColumns('ACTIVE') as never, { where: { id: w.sid } });
      await flushAcl();
    }
  });
});
