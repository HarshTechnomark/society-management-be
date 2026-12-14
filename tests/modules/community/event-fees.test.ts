import { afterAll, afterEach, beforeEach, describe, expect, it } from 'vitest';
import { AuditLog, BillingNote, closeDb, EventRsvp, Invoice, sequelize } from '../../../src/models';
import { drainQueues } from '../../../src/lib/queue';
import { invoices } from '../../../src/modules/billing/billing.public';
import { setBillingPorts } from '../../../src/modules/billing/billing.ports';
import { setEventPorts } from '../../../src/modules/community/community.events.ports';
import { runEventCancelRefunds } from '../../../src/modules/community/community.events.jobs';
import { communityNotifyCalls } from '../../../src/modules/community/community.notify';
import { systemCtx } from '../../../src/types/context';
import { AppError } from '../../../src/utils/errors';
import { setSetting } from '../../helpers/resident';
import {
  act,
  createEv,
  eventWorld,
  evBody,
  idem,
  publishedEv,
  resetEvents,
  rsvp,
  type EventWorld,
} from './events.helpers';

afterAll(closeDb);
let w: EventWorld;
beforeEach(async () => {
  await resetEvents();
  w = await eventWorld();
  await setSetting(w.sid, 'community.eventChargeHeadKey', 'FESTIVAL');
  // module 12 stand-in: a credit above what is owed releases the payment first (BR-11-42), as in the module 18 tests
  setBillingPorts({
    payments: {
      onInvoiceCancelled: async (ctx, invoiceId, t) => {
        const inv = (await Invoice.findByPk(invoiceId, { transaction: t }))!;
        const paid = Number(inv.paidPaise);
        if (paid > 0) await invoices.reverseAllocation(ctx as never, invoiceId, paid, t);
      },
    },
  });
});
afterEach(() => setBillingPorts());

const perHead = { feeMode: 'PER_HEAD', feePerHeadPaise: 25_000, feeDueDate: '2026-11-07' };
const row = (eventId: number, userId: number) =>
  EventRsvp.findOne({ where: { eventId, userId } }).then(r => r!);
const sys = () => ({
  ...systemCtx('t'),
  society: { id: w.sid, name: '', status: 'ACTIVE', timezone: 'Asia/Kolkata', planKey: '' },
});
const pay = (invoiceId: number, amountPaise: number) =>
  sequelize.transaction(t => invoices.applyAllocation(sys(), invoiceId, amountPaise, t));

async function collection(status = 'PUBLISHED'): Promise<number> {
  const [id] = await sequelize.query(
    `INSERT INTO collections (societyId, title, purpose, amountMode, amountPerUnitPaise, targetPaise, dueDate, fundId, status, createdAt, updatedAt)
     VALUES (?, ?, 'Lights, sweets and the cultural evening', 'FIXED_PER_UNIT', 50000, 200000, '2026-11-30', 1, ?, NOW(3), NOW(3))`,
    { replacements: [w.sid, `Diwali fund ${status.toLowerCase()}`, status] },
  );
  return Number(id);
}

describe('PER_HEAD fees through module 11 (BR-26-34 to 36)', () => {
  it('create checks: charge head unset 422 EVENT_CHARGE_HEAD_MISSING; due date in the past or > start + 90 days 400; fee fields shown on the event', async () => {
    await setSetting(w.sid, 'community.eventChargeHeadKey', null);
    let r = await w.c('post', '/community/events', evBody(perHead), { headers: idem() });
    expect(r.status).toBe(422);
    expect(r.body.code).toBe('EVENT_CHARGE_HEAD_MISSING');
    await setSetting(w.sid, 'community.eventChargeHeadKey', 'NO_SUCH_HEAD');
    r = await w.c('post', '/community/events', evBody(perHead), { headers: idem() });
    expect(r.body.code).toBe('EVENT_CHARGE_HEAD_MISSING');
    await setSetting(w.sid, 'community.eventChargeHeadKey', 'FESTIVAL');
    for (const feeDueDate of ['2026-10-31', '2027-02-07']) {
      r = await w.c('post', '/community/events', evBody({ ...perHead, feeDueDate }), { headers: idem() });
      expect(r.status, feeDueDate).toBe(400);
    }
    r = await w.c('post', '/community/events', evBody({ ...perHead, feePerHeadPaise: 99 }), {
      headers: idem(),
    });
    expect(r.status).toBe(400);
    const d = await createEv(w.c, perHead);
    expect(d.fee).toEqual({
      mode: 'PER_HEAD',
      perHeadPaise: 25_000,
      dueDate: '2026-11-07',
      collection: null,
    });
  });

  it('T26-32 RSVP with 2 guests bills 3 heads via invoices.createAdHoc; guests are then locked; NOT_GOING cancels the unpaid invoice', async () => {
    const e = await publishedEv(w, perHead);
    const r = await rsvp(w.owner.c, e.id, { status: 'GOING', guestCount: 2 });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body.data).toMatchObject({
      status: 'GOING',
      headCount: 3,
      feeState: 'BILLED',
      feePaise: 75_000,
    });
    const rs = await row(e.id, w.owner.user.id);
    const inv = (await Invoice.findByPk(r.body.data.invoiceId))!;
    expect(inv).toMatchObject({ refType: 'event_rsvp', unitId: w.a101.id, dueDate: '2026-11-07' });
    expect(Number(inv.refId)).toBe(Number(rs.id));
    expect(Number(inv.totalPaise)).toBe(75_000);
    // integration: EventDto.myRsvp carries the per-head invoice id
    const mine = await w.owner.c('get', `/community/events/${e.id}`);
    expect(mine.body.data.myRsvp).toMatchObject({ feeState: 'BILLED', feePaise: 75_000, invoiceId: inv.id });
    expect(communityNotifyCalls.find(n => n.templateKey === 'community.rsvp_confirmed')!.data).toMatchObject({
      feePaise: 75_000,
      headCount: 3,
    });
    // BR-26-35: guests and flat cannot change while billed
    const more = await rsvp(w.owner.c, e.id, { status: 'GOING', guestCount: 1 });
    expect(more.status).toBe(409);
    expect(more.body.code).toBe('EVENT_FEE_LOCKED');
    const flat = await rsvp(w.owner.c, e.id, { status: 'GOING', guestCount: 2, unitId: w.a102.id });
    expect(flat.body.code).toBe('EVENT_FEE_LOCKED');
    // same call again: no second invoice
    await rsvp(w.owner.c, e.id, { status: 'GOING', guestCount: 2 });
    expect(await Invoice.count({ where: { refType: 'event_rsvp' } })).toBe(1);
    const out = await rsvp(w.owner.c, e.id, { status: 'NOT_GOING' });
    expect(out.body.data).toMatchObject({
      status: 'NOT_GOING',
      feeState: 'CANCELLED',
      confirmedHeadCount: 0,
    });
    expect((await Invoice.findByPk(inv.id))!.status).toBe('CANCELLED');
    expect(await AuditLog.count({ where: { action: 'community.rsvp.fee_reversed' } })).toBe(1);
    // going again bills a new invoice
    const back = await rsvp(w.owner.c, e.id, { status: 'GOING', guestCount: 0 });
    expect(back.body.data).toMatchObject({ feeState: 'BILLED', feePaise: 25_000 });
    expect(back.body.data.invoiceId).not.toBe(inv.id);
  });

  it('a paid invoice is credited 100 % when the resident says NOT_GOING (INVOICE_HAS_ALLOCATIONS never reaches the client)', async () => {
    const e = await publishedEv(w, perHead);
    const r = await rsvp(w.owner.c, e.id, { status: 'GOING' });
    await pay(r.body.data.invoiceId, 25_000);
    const out = await rsvp(w.owner.c, e.id, { status: 'NOT_GOING' });
    expect(out.status, JSON.stringify(out.body)).toBe(200);
    expect(out.body.data.feeState).toBe('CREDITED');
    expect(await BillingNote.count({ where: { invoiceId: r.body.data.invoiceId } })).toBe(1);
  });

  it('T26-34 fee fields cannot change after billing (409 EVENT_FEE_LOCKED); before billing they can', async () => {
    const e = await publishedEv(w, perHead);
    const p = await w.c('patch', `/community/events/${e.id}`, {
      version: e.version,
      feeMode: 'PER_HEAD',
      feePerHeadPaise: 30_000,
      feeDueDate: '2026-11-07',
    });
    expect(p.status, JSON.stringify(p.body)).toBe(200);
    await rsvp(w.owner.c, e.id, { status: 'GOING' });
    const r = await w.c('patch', `/community/events/${e.id}`, {
      version: p.body.data.version,
      feeMode: 'PER_HEAD',
      feePerHeadPaise: 20_000,
      feeDueDate: '2026-11-07',
    });
    expect(r.status).toBe(409);
    expect(r.body.code).toBe('EVENT_FEE_LOCKED');
    const off = await w.c('patch', `/community/events/${e.id}`, {
      version: p.body.data.version,
      feeMode: 'NONE',
    });
    expect(off.body.code).toBe('EVENT_FEE_LOCKED');
    // other fields still change
    expect(
      (
        await w.c('patch', `/community/events/${e.id}`, {
          version: p.body.data.version,
          title: 'Diwali night',
        })
      ).status,
    ).toBe(200);
  });

  it('NO_BILL_TO from module 11 is returned unchanged and nothing is saved; a promoted RSVP without a bill-to stays waitlisted', async () => {
    const e = await publishedEv(w, { ...perHead, capacity: 1, maxGuestsPerRsvp: 0 });
    setEventPorts({
      money: {
        createAdHoc: async () => {
          throw new AppError(422, 'NO_BILL_TO', 'No bill-to party for this flat');
        },
      },
    });
    const r = await rsvp(w.owner.c, e.id, { status: 'GOING' });
    expect(r.status).toBe(422);
    expect(r.body.code).toBe('NO_BILL_TO');
    expect(await EventRsvp.count({ where: { eventId: e.id } })).toBe(0);
    setEventPorts();
    await rsvp(w.owner.c, e.id, { status: 'GOING' });
    expect((await rsvp(w.tenant.c, e.id, { status: 'GOING' })).body.data.status).toBe('WAITLISTED');
    setEventPorts({
      money: {
        createAdHoc: async () => {
          throw new AppError(422, 'NO_BILL_TO', 'No bill-to party for this flat');
        },
      },
    });
    const out = await rsvp(w.owner.c, e.id, { status: 'NOT_GOING' });
    expect(out.status, JSON.stringify(out.body)).toBe(200);
    expect((await row(e.id, w.tenant.user.id)).status).toBe('WAITLISTED');
  });

  it('T26-33 cancel a billed event with one paid invoice: the job cancels the unpaid one and credits the paid one; feeCredited true', async () => {
    const e = await publishedEv(w, perHead);
    const a = await rsvp(w.owner.c, e.id, { status: 'GOING' });
    const b = await rsvp(w.family.c, e.id, { status: 'GOING', guestCount: 1 });
    await pay(a.body.data.invoiceId, 25_000);
    communityNotifyCalls.length = 0;
    const c = await act(w.c, e.id, 'cancel', { version: e.version, reason: 'Venue flooded' });
    expect(c.data.status).toBe('CANCELLED');
    expect(communityNotifyCalls.find(n => n.templateKey === 'community.event_cancelled')!.data).toMatchObject(
      { feeCredited: true },
    );
    await drainQueues();
    expect((await row(e.id, w.owner.user.id)).feeState).toBe('CREDITED');
    expect((await row(e.id, w.family.user.id)).feeState).toBe('CANCELLED');
    expect((await Invoice.findByPk(b.body.data.invoiceId))!.status).toBe('CANCELLED');
    // re-running the job changes nothing
    expect(await runEventCancelRefunds({ societyId: w.sid, eventId: e.id })).toBe(0);
    expect(await AuditLog.count({ where: { action: 'community.rsvp.fee_reversed' } })).toBe(2);
  });

  it('the refund job retries on other module 11 errors (the RSVP stays BILLED) and succeeds once module 11 answers', async () => {
    const e = await publishedEv(w, perHead);
    await rsvp(w.owner.c, e.id, { status: 'GOING' });
    let calls = 0;
    setEventPorts({
      money: {
        cancelBySource: async () => {
          calls += 1;
          throw new AppError(409, 'CREDIT_NOTE_PENDING', 'A credit note is waiting');
        },
      },
    });
    await act(w.c, e.id, 'cancel', { version: e.version, reason: 'Venue flooded' });
    await expect(runEventCancelRefunds({ societyId: w.sid, eventId: e.id })).rejects.toMatchObject({
      code: 'CREDIT_NOTE_PENDING',
    });
    expect(calls).toBeGreaterThan(0);
    expect((await row(e.id, w.owner.user.id)).feeState).toBe('BILLED');
    setEventPorts(); // the queued job's next attempt goes through
    await drainQueues();
    await runEventCancelRefunds({ societyId: w.sid, eventId: e.id });
    expect((await row(e.id, w.owner.user.id)).feeState).toBe('CANCELLED');
  });
});

describe('COLLECTION fees through module 12 (BR-26-34)', () => {
  it('needs a PUBLISHED collection of the society (422 EVENT_COLLECTION_INVALID); the event shows the collection progress; RSVPs bill nothing', async () => {
    const draft = await collection('DRAFT');
    const bad = await w.c(
      'post',
      '/community/events',
      evBody({ feeMode: 'COLLECTION', collectionId: draft }),
      { headers: idem() },
    );
    expect(bad.status).toBe(422);
    expect(bad.body.code).toBe('EVENT_COLLECTION_INVALID');
    const id = await collection();
    const e = await publishedEv(w, { feeMode: 'COLLECTION', collectionId: id });
    expect(e.fee).toEqual({
      mode: 'COLLECTION',
      perHeadPaise: null,
      dueDate: null,
      collection: {
        id,
        title: 'Diwali fund published',
        targetPaise: 200_000,
        collectedPaise: 0,
        status: 'PUBLISHED',
      },
    });
    const r = await rsvp(w.owner.c, e.id, { status: 'GOING' });
    expect(r.body.data).toMatchObject({ feeState: 'NONE', invoiceId: null });
  });
});
