import { afterAll, afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  AuditLog,
  BillingNote,
  closeDb,
  CommunityEvent,
  EventRsvp,
  Invoice,
  sequelize,
  SocietyMember,
} from '../../../src/models';
import { invoices } from '../../../src/modules/billing/billing.public';
import { setBillingPorts } from '../../../src/modules/billing/billing.ports';
import { setEventPorts } from '../../../src/modules/community/community.events.ports';
import { registerCommunityBoards } from '../../../src/modules/community/community.boards.wire';
import { communityNotifyCalls } from '../../../src/modules/community/community.notify';
import { systemCtx } from '../../../src/types/context';
import { setSetting } from '../../helpers/resident';
import { eventWorld, moreResidents, publishedEv, resetEvents, rsvp, type EventWorld } from './events.helpers';

/**
 * Integration (parts B + C, module 03): ending a membership through `DELETE /members/:id` runs `communityHooks.onMemberEnded`. A billed
 * per-head RSVP is reversed (unpaid invoice cancelled, paid invoice credited) and the freed seats promote the waitlist at once.
 */
afterAll(closeDb);
let w: EventWorld;
beforeEach(async () => {
  await resetEvents();
  registerCommunityBoards();
  communityNotifyCalls.length = 0;
  w = await eventWorld();
  await setSetting(w.sid, 'community.eventChargeHeadKey', 'FESTIVAL');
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
afterEach(() => {
  setBillingPorts();
  setEventPorts();
});

const perHead = { feeMode: 'PER_HEAD', feePerHeadPaise: 25_000, feeDueDate: '2026-11-07' };
const row = (eventId: number, userId: number) =>
  EventRsvp.findOne({ where: { eventId, userId } }).then(r => r!);
const sys = () => ({
  ...systemCtx('t'),
  society: { id: w.sid, name: '', status: 'ACTIVE', timezone: 'Asia/Kolkata', planKey: '' },
});
const pay = (invoiceId: number, amountPaise: number) =>
  sequelize.transaction(t => invoices.applyAllocation(sys(), invoiceId, amountPaise, t));

/** Meena (family of A-101: the flat has a bill-to owner) leaves the society. */
async function endFamily(): Promise<void> {
  const m = (await SocietyMember.findOne({
    where: { societyId: w.sid, userId: w.family.user.id, status: 'ACTIVE' },
  }))!;
  const r = await w.c('delete', `/members/${m.id}`, {
    version: m.version,
    reason: 'Moved out of the society',
  });
  expect(r.status, JSON.stringify(r.body)).toBeLessThan(300);
  expect((await m.reload()).status).toBe('ENDED');
}

describe('member end and community events (8.24, BR-26-36, BR-26-32)', () => {
  it('T26-45 fee: an unpaid per-head invoice is cancelled; the RSVP is CANCELLED with feeState CANCELLED', async () => {
    const e = await publishedEv(w, perHead);
    const r = await rsvp(w.family.c, e.id, { status: 'GOING', guestCount: 1 });
    expect(r.body.data, JSON.stringify(r.body)).toMatchObject({ feeState: 'BILLED', feePaise: 50_000 });
    const invoiceId = r.body.data.invoiceId;
    await endFamily();
    expect(await row(e.id, w.family.user.id)).toMatchObject({ status: 'CANCELLED', feeState: 'CANCELLED' });
    expect((await Invoice.findByPk(invoiceId))!.status).toBe('CANCELLED');
    expect((await CommunityEvent.findByPk(e.id))!.confirmedHeadCount).toBe(0);
    expect(await AuditLog.count({ where: { action: 'community.rsvp.fee_reversed' } })).toBe(1);
  });

  it('T26-45 fee: a paid per-head invoice is credited 100 %; the RSVP feeState is CREDITED', async () => {
    const e = await publishedEv(w, perHead);
    const r = await rsvp(w.family.c, e.id, { status: 'GOING' });
    const invoiceId = r.body.data.invoiceId;
    await pay(invoiceId, 25_000);
    await endFamily();
    expect(await row(e.id, w.family.user.id)).toMatchObject({ status: 'CANCELLED', feeState: 'CREDITED' });
    expect(await BillingNote.count({ where: { invoiceId } })).toBe(1);
  });

  it('a module 11 failure is logged and leaves feeState BILLED; the member still ends', async () => {
    const e = await publishedEv(w, perHead);
    await rsvp(w.family.c, e.id, { status: 'GOING' });
    setEventPorts({
      money: {
        cancelBySource: async () => {
          throw new Error('ledger down');
        },
      },
    } as never);
    await endFamily();
    expect(await row(e.id, w.family.user.id)).toMatchObject({ status: 'CANCELLED', feeState: 'BILLED' });
  });

  it('BR-26-32 the seats freed by a member end promote the waitlist at once (and bill the promoted RSVP)', async () => {
    const e = await publishedEv(w, { ...perHead, capacity: 2, maxGuestsPerRsvp: 1 });
    expect((await rsvp(w.family.c, e.id, { status: 'GOING', guestCount: 1 })).body.data.status).toBe('GOING');
    const [arjun] = await moreResidents(w, 1); // owner of A-104 (billable)
    const wl = await rsvp(arjun!.c, e.id, { status: 'GOING', guestCount: 1 });
    expect(wl.body.data).toMatchObject({ status: 'WAITLISTED', waitlistPosition: 1 });
    await endFamily();
    expect(await row(e.id, w.family.user.id)).toMatchObject({ status: 'CANCELLED', feeState: 'CANCELLED' });
    expect(await row(e.id, arjun!.user.id)).toMatchObject({
      status: 'GOING',
      feeState: 'BILLED',
      feePaise: 50_000,
    });
    expect((await CommunityEvent.findByPk(e.id))!.confirmedHeadCount).toBe(2);
    expect(
      communityNotifyCalls
        .filter(n => n.templateKey === 'community.rsvp_promoted')
        .map(n => [...n.recipients]),
    ).toEqual([[arjun!.user.id]]);
  });
});
