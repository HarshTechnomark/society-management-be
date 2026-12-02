import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  AccessCard,
  ApprovalRequest,
  AuditLog,
  Deposit,
  Invoice,
  closeDb,
  sequelize,
} from '../../../src/models';
import { drainQueues } from '../../../src/lib/queue';
import { registerDepositHooks } from '../../../src/modules/accounts/accounts.periods.jobs';
import { accessCardDepositHooks } from '../../../src/modules/gate/gate.public';
import { events } from '../../helpers/auth';
import { idem } from '../../helpers/access';
import { ensureSystemUser } from '../../helpers/approvals-decide';
import { gateClient, gateMember, gateWorld, resetGate, type GateWorld } from '../../helpers/gate';

/**
 * Part 17.4 access cards (8.14.1, 8.14.2, 6.9; BR-17-53 to 55): T17-29, T17-30, every 8.14 error code, the gate lookup, permissions, the plan gate
 * and T17-32 for card ids (another society's id answers `404 ACCESS_CARD_NOT_FOUND`). Module 13 deposits and module 11 invoices are the real ones;
 * the payment and the payout are simulated by marking the deposit HELD and calling the owner callbacks as module 13 does.
 */
let w: GateWorld;
type C = Awaited<ReturnType<typeof gateClient>>;
let admin: C;
let accountant: C;
let gate: C;

afterAll(async () => {
  await drainQueues();
  await closeDb();
});
beforeAll(async () => {
  await resetGate();
  w = await gateWorld('STANDARD');
  registerDepositHooks();
  await ensureSystemUser();
  admin = (await gateMember(w, 'chairman', 'Chair Two')).c;
  accountant = (await gateMember(w, 'accountant', 'Accounts')).c;
  gate = await gateClient(w, w.guardId, 'GATE', { device: true });
}, 240_000);

const issue = (body: Record<string, unknown>) =>
  admin('post', '/security/access-cards', body, { headers: idem() });
/** Module 13 saw the payment: the deposit is HELD and the owner callback runs (as `applySync` does). */
async function pay(cardId: number) {
  const c = (await AccessCard.findByPk(cardId))!;
  await Deposit.update({ status: 'HELD', receivedPaise: Number(c.depositPaise) } as never, {
    where: { id: c.depositId! },
  });
  await sequelize.transaction(t =>
    accessCardDepositHooks.onDepositPaid(
      w.admin,
      { refType: 'access_card', refId: cardId, depositId: c.depositId! },
      t,
    ),
  );
  return (await AccessCard.findByPk(cardId))!;
}

describe('issue (8.14.1)', () => {
  it('a staff card without a deposit is ISSUED at once with zones [{ id, name }]; numbers are upper-cased', async () => {
    events.length = 0;
    const r = await issue({
      cardNumber: 'ac-0001',
      rfidUid: '04a1b2c3',
      holderType: 'STAFF',
      holderName: 'Ramesh Kumar',
      zoneNodeIds: [w.gate1, w.gate2],
    });
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    expect(r.body.data).toMatchObject({
      cardNumber: 'AC-0001',
      rfidUid: '04A1B2C3',
      status: 'ISSUED',
      depositPaise: 0,
      depositId: null,
      paymentOrderId: null,
      depositStatus: 'NONE',
      zones: [
        { id: w.gate1, name: 'Main Gate' },
        { id: w.gate2, name: 'Gate 2' },
      ],
    });
    expect(
      await AuditLog.count({
        where: { action: 'gate.access_card.issued', entityId: String(r.body.data.id) },
      }),
    ).toBe(1);
    const rt = events.filter(e => e.event === 'gate.access_card.changed');
    expect(rt.map(e => e.room)).toEqual([`society:${w.sid}:gate`]);
  });
  it('BR-17-53: an open card number or RFID is 409; validation and the 422/404 rules', async () => {
    const dupNo = await issue({ cardNumber: 'AC-0001', holderType: 'STAFF', holderName: 'Someone Else' });
    expect([dupNo.status, dupNo.body.code]).toEqual([409, 'CARD_NUMBER_IN_USE']);
    const dupRf = await issue({
      cardNumber: 'AC-0002',
      rfidUid: '04A1B2C3',
      holderType: 'STAFF',
      holderName: 'Someone Else',
    });
    expect([dupRf.status, dupRf.body.code]).toEqual([409, 'RFID_IN_USE']);
    expect((await issue({ cardNumber: 'A', holderType: 'STAFF', holderName: 'Xy' })).status).toBe(400);
    expect(
      (await issue({ cardNumber: 'AC-0003', rfidUid: 'XYZ12345', holderType: 'STAFF', holderName: 'Xy' }))
        .status,
    ).toBe(400);
    expect((await issue({ cardNumber: 'AC-0003', holderType: 'RESIDENT', holderName: 'Xy' })).status).toBe(
      400,
    ); // unitId required
    expect(
      (await issue({ cardNumber: 'AC-0003', holderType: 'STAFF', holderName: 'Xy', depositPaise: 50 }))
        .status,
    ).toBe(400);
    expect(
      (await issue({ cardNumber: 'AC-0003', holderType: 'STAFF', holderName: 'Xy', foo: 1 })).status,
    ).toBe(400);
    expect(
      (
        await issue({
          cardNumber: 'AC-0003',
          holderType: 'STAFF',
          holderName: 'Xy',
          validUntil: '2020-01-01',
        })
      ).status,
    ).toBe(400);
    const dep = await issue({
      cardNumber: 'AC-0003',
      holderType: 'STAFF',
      holderName: 'Xy',
      depositPaise: 50000,
    });
    expect([dep.status, dep.body.code]).toEqual([422, 'DEPOSIT_UNIT_REQUIRED']);
    const unit = await issue({
      cardNumber: 'AC-0003',
      holderType: 'RESIDENT',
      holderName: 'Xy',
      unitId: 999999,
    });
    expect([unit.status, unit.body.code]).toEqual([404, 'UNIT_NOT_FOUND']);
    const zone = await issue({
      cardNumber: 'AC-0003',
      holderType: 'STAFF',
      holderName: 'Xy',
      zoneNodeIds: [999999],
    });
    expect([zone.status, zone.body.code]).toEqual([422, 'LOCATION_INVALID']);
    const repl = await issue({
      cardNumber: 'AC-0003',
      holderType: 'STAFF',
      holderName: 'Xy',
      replacesCardId: 999999,
    });
    expect([repl.status, repl.body.code]).toEqual([422, 'REPLACED_CARD_INVALID']);
    const user = await issue({
      cardNumber: 'AC-0003',
      holderType: 'STAFF',
      holderName: 'Xy',
      holderUserId: 999999,
    });
    expect(user.status).toBe(422);
    expect(await AccessCard.count({ where: { societyId: w.sid } })).toBe(1);
  });
});

describe('deposits (BR-17-54, BR-17-55)', () => {
  it('T17-29: deposit 50000 → paid → returned with deduction 10000: refund request 40000, then REFUNDED 40000', async () => {
    const r = await issue({
      cardNumber: 'AC-0101',
      holderType: 'RESIDENT',
      holderName: 'Riya Shah',
      holderUserId: w.residentId,
      unitId: w.a101,
      depositPaise: 50000,
    });
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    expect(r.body.data).toMatchObject({
      status: 'PENDING_DEPOSIT',
      depositStatus: 'AWAITING',
      unitLabel: 'A-101',
    });
    const id = r.body.data.id as number;
    const dep = (await Deposit.findByPk(r.body.data.depositId))!;
    expect([dep.kind, dep.refType, Number(dep.refId), Number(dep.amountPaise), dep.status]).toEqual([
      'ACCESS_CARD',
      'access_card',
      id,
      50000,
      'AWAITING_PAYMENT',
    ]);
    // a pending card cannot be blocked
    expect(
      (await admin('post', `/security/access-cards/${id}/block`, { reason: 'Testing block', version: 1 }))
        .body.code,
    ).toBe('INVALID_STATE');
    let c = await pay(id);
    expect([c.status, c.depositStatus]).toEqual(['ISSUED', 'HELD']);
    const v = c.version;
    c = await pay(id); // the callback is idempotent
    expect([c.status, c.version]).toEqual(['ISSUED', v]);
    const over = await admin('post', `/security/access-cards/${id}/return`, {
      deductionPaise: 60000,
      reason: 'Card damaged badly',
      version: v,
    });
    expect([over.status, over.body.code]).toEqual([422, 'DEDUCTION_EXCEEDS_DEPOSIT']);
    const ret = await admin('post', `/security/access-cards/${id}/return`, {
      deductionPaise: 10000,
      reason: 'Card damaged at the corner',
      version: v,
    });
    expect(ret.status, JSON.stringify(ret.body)).toBe(200);
    expect(ret.body.data).toMatchObject({ status: 'RETURNED', depositStatus: 'REFUND_REQUESTED' });
    const d2 = (await Deposit.findByPk(dep.id))!;
    expect(Number(d2.deductedPaise)).toBe(10000);
    const req = (await ApprovalRequest.findOne({
      where: { entityType: 'deposit', entityId: String(dep.id) } as never,
    }))!;
    expect([req.type, Number(req.amountPaise)]).toEqual(['DEPOSIT_REFUND', 40000]);
    await sequelize.transaction(t =>
      accessCardDepositHooks.onDepositRefunded(
        w.admin,
        { refType: 'access_card', refId: id, depositId: dep.id!, refundedPaise: 40000 },
        t,
      ),
    );
    const done = await admin('get', `/security/access-cards/${id}`);
    expect(done.body.data).toMatchObject({
      status: 'RETURNED',
      depositStatus: 'REFUNDED',
      depositRefundedPaise: 40000,
    });
  });
  it('T17-30: lost with a replacement fee 20000: deposit FORFEITED, ACCESS_CARD_FEE invoice; the replacement card links it', async () => {
    const r = await issue({
      cardNumber: 'AC-0102',
      holderType: 'RESIDENT',
      holderName: 'Riya Shah',
      unitId: w.a101,
      depositPaise: 50000,
    });
    const id = r.body.data.id as number;
    const c = await pay(id);
    const lost = await admin('post', `/security/access-cards/${id}/report-lost`, {
      note: 'Lost in the market',
      chargeReplacementFee: true,
      replacementFeePaise: 20000,
      version: c.version,
    });
    expect(lost.status, JSON.stringify(lost.body)).toBe(200);
    expect(lost.body.data).toMatchObject({
      status: 'LOST',
      depositStatus: 'FORFEITED',
      replacementFeePaise: 20000,
    });
    expect((await Deposit.findByPk(c.depositId!))!.status).toBe('FORFEITED');
    const inv = (await Invoice.findByPk(lost.body.data.replacementInvoiceId))!;
    expect(Number(inv.totalPaise)).toBe(20000);
    const repl = await issue({
      cardNumber: 'AC-0103',
      holderType: 'RESIDENT',
      holderName: 'Riya Shah',
      unitId: w.a101,
      depositPaise: 0,
      replacesCardId: id,
    });
    expect(repl.status, JSON.stringify(repl.body)).toBe(201);
    expect(repl.body.data).toMatchObject({ status: 'ISSUED', replacesCardId: id });
    // the lost card's number is free again (BR-17-53 counts open cards only)
    expect(
      (await issue({ cardNumber: 'AC-0102', holderType: 'STAFF', holderName: 'New Holder' })).status,
    ).toBe(201);
  });
  it('section 14: a card returned with its deposit still unpaid → deposit cancelled, depositStatus NONE; cancel of a pending card', async () => {
    const a = await issue({
      cardNumber: 'AC-0201',
      holderType: 'RESIDENT',
      holderName: 'Riya Shah',
      unitId: w.a101,
      depositPaise: 50000,
    });
    // RETURN is only for ISSUED/BLOCKED (6.9): the pending card is cancelled instead
    expect(
      (
        await admin('post', `/security/access-cards/${a.body.data.id}/return`, {
          reason: 'Not needed now',
          version: 1,
        })
      ).body.code,
    ).toBe('INVALID_STATE');
    const cancel = await admin('post', `/security/access-cards/${a.body.data.id}/cancel`, {
      reason: 'Issued by mistake',
      version: 1,
    });
    expect(cancel.status, JSON.stringify(cancel.body)).toBe(200);
    expect(cancel.body.data).toMatchObject({ status: 'CANCELLED', depositStatus: 'NONE' });
    expect((await Deposit.findByPk(a.body.data.depositId))!.status).toBe('CANCELLED');
    // ISSUED card whose deposit is still AWAITING (issued with no deposit row is the usual case; force one here)
    const b = await issue({
      cardNumber: 'AC-0202',
      holderType: 'RESIDENT',
      holderName: 'Riya Shah',
      unitId: w.a101,
      depositPaise: 50000,
    });
    await AccessCard.update({ status: 'ISSUED' }, { where: { id: b.body.data.id } });
    const ret = await admin('post', `/security/access-cards/${b.body.data.id}/return`, {
      reason: 'Moved out early',
      version: 1,
    });
    expect(ret.body.data).toMatchObject({ status: 'RETURNED', depositStatus: 'NONE' });
    expect((await Deposit.findByPk(b.body.data.depositId))!.status).toBe('CANCELLED');
    // cancel of an ISSUED card is INVALID_STATE
    const s = await issue({ cardNumber: 'AC-0203', holderType: 'STAFF', holderName: 'Staff Person' });
    expect(
      (
        await admin('post', `/security/access-cards/${s.body.data.id}/cancel`, {
          reason: 'Issued by mistake',
          version: 1,
        })
      ).body.code,
    ).toBe('INVALID_STATE');
  });
});

describe('block, unblock, reads, gate lookup', () => {
  let id: number;
  it('block / unblock with the version check (STALE_VERSION, INVALID_STATE)', async () => {
    id = (await AccessCard.findOne({ where: { societyId: w.sid, cardNumber: 'AC-0001' } }))!.id!;
    const b = await admin('post', `/security/access-cards/${id}/block`, {
      reason: 'Reported misuse',
      version: 1,
    });
    expect(b.status, JSON.stringify(b.body)).toBe(200);
    expect(b.body.data).toMatchObject({ status: 'BLOCKED', blockReason: 'Reported misuse', version: 2 });
    expect(
      (await admin('post', `/security/access-cards/${id}/block`, { reason: 'Reported misuse', version: 1 }))
        .body.code,
    ).toBe('STALE_VERSION');
    expect(
      (await admin('post', `/security/access-cards/${id}/block`, { reason: 'Reported misuse', version: 2 }))
        .body.code,
    ).toBe('INVALID_STATE');
    expect(
      (await admin('post', `/security/access-cards/${id}/block`, { reason: 'abc', version: 2 })).status,
    ).toBe(400);
    const lk = await gate('get', '/gate/access-cards/lookup', undefined, { query: { rfidUid: '04a1b2c3' } });
    expect(lk.status, JSON.stringify(lk.body)).toBe(200);
    expect(lk.body.data).toMatchObject({
      cardNumber: 'AC-0001',
      status: 'BLOCKED',
      holderName: 'Ramesh Kumar',
    });
    expect(lk.body.data.zones).toEqual([
      { id: w.gate1, name: 'Main Gate' },
      { id: w.gate2, name: 'Gate 2' },
    ]);
    const u = await admin('post', `/security/access-cards/${id}/unblock`, { version: 2 });
    expect(u.body.data).toMatchObject({ status: 'ISSUED', blockReason: null, version: 3 });
    expect(await AuditLog.count({ where: { entityType: 'access_card', entityId: String(id) } })).toBe(3);
  });
  it('list filters and detail; gate lookup of a closed card is 404; lookup needs the device and exactly one key', async () => {
    const all = await admin('get', '/security/access-cards', undefined, {
      query: { status: 'ISSUED', sortBy: 'cardNumber', sortOrder: 'asc' },
    });
    expect(all.status, JSON.stringify(all.body)).toBe(200);
    expect(all.body.data.map((c: { cardNumber: string }) => c.cardNumber)).toEqual([
      'AC-0001',
      'AC-0102',
      'AC-0103',
      'AC-0203',
    ]);
    expect(all.body.pagination.total).toBe(4);
    const q = await admin('get', '/security/access-cards', undefined, { query: { q: 'ramesh' } });
    expect(q.body.data.map((c: { id: number }) => c.id)).toEqual([id]);
    const unit = await admin('get', '/security/access-cards', undefined, {
      query: { unitId: String(w.a101), status: 'LOST' },
    });
    expect(unit.body.data.map((c: { cardNumber: string }) => c.cardNumber)).toEqual(['AC-0102']);
    expect(
      (await admin('get', '/security/access-cards', undefined, { query: { status: 'GONE' } })).status,
    ).toBe(400);
    const lost = await gate('get', '/gate/access-cards/lookup', undefined, {
      query: { cardNumber: 'AC-0101' },
    });
    expect([lost.status, lost.body.code]).toEqual([404, 'ACCESS_CARD_NOT_FOUND']);
    expect(
      (
        await gate('get', '/gate/access-cards/lookup', undefined, {
          query: { cardNumber: 'AC-0001', rfidUid: '04A1B2C3' },
        })
      ).status,
    ).toBe(400);
    expect((await gate('get', '/gate/access-cards/lookup')).status).toBe(400);
    const noDevice = await gateClient(w, w.guardId, 'GATE');
    expect(
      (await noDevice('get', '/gate/access-cards/lookup', undefined, { query: { cardNumber: 'AC-0001' } }))
        .body.code,
    ).toBe('DEVICE_NOT_PAIRED');
  });
  it('T17-32 isolation and permissions: another society id is 404; accountant and guard are 403 on the office routes', async () => {
    const other = id + 100000;
    expect((await admin('get', `/security/access-cards/${other}`)).body.code).toBe('ACCESS_CARD_NOT_FOUND');
    const bodies: Record<string, Record<string, unknown>> = {
      block: { reason: 'Some reason', version: 1 },
      unblock: { version: 1 },
      return: { reason: 'Some reason', version: 1 },
      'report-lost': { note: 'Some note', version: 1 },
      cancel: { reason: 'Some reason', version: 1 },
    };
    for (const [a, body] of Object.entries(bodies)) {
      const r = await admin('post', `/security/access-cards/${other}/${a}`, body);
      expect([r.status, r.body.code], a).toEqual([404, 'ACCESS_CARD_NOT_FOUND']);
    }
    expect((await accountant('get', '/security/access-cards')).status).toBe(403);
    expect((await accountant('post', '/security/access-cards', {}, { headers: idem() })).status).toBe(403);
    expect((await gate('get', '/security/access-cards')).status).toBe(403);
    expect(
      (
        await admin('post', '/security/access-cards', {
          cardNumber: 'AC-0999',
          holderType: 'STAFF',
          holderName: 'No Key',
        })
      ).status,
    ).toBe(400); // Idempotency-Key required
  });
});

describe('plan gate', () => {
  it('Starter: 402 FEATURE_NOT_IN_PLAN on the card routes', async () => {
    await resetGate();
    const s = await gateWorld('STARTER');
    const chair = (await gateMember(s, 'chairman', 'Chair S')).c;
    const g = await gateClient(s, s.guardId, 'GATE', { device: true });
    const a = await chair(
      'post',
      '/security/access-cards',
      { cardNumber: 'AC-1', holderType: 'STAFF', holderName: 'Xy' },
      { headers: idem() },
    );
    expect([a.status, a.body.code]).toEqual([402, 'FEATURE_NOT_IN_PLAN']);
    expect((await chair('get', '/security/access-cards')).body.code).toBe('FEATURE_NOT_IN_PLAN');
    expect(
      (await g('get', '/gate/access-cards/lookup', undefined, { query: { cardNumber: 'AC-1' } })).body.code,
    ).toBe('FEATURE_NOT_IN_PLAN');
  }, 240_000);
});
