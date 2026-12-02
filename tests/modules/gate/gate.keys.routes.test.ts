import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AuditLog, Deposit, KeyRegisterEntry, closeDb, sequelize } from '../../../src/models';
import { drainQueues } from '../../../src/lib/queue';
import { registerDepositHooks } from '../../../src/modules/accounts/accounts.periods.jobs';
import { gateEvents, keyDepositHooks } from '../../../src/modules/gate/gate.public';
import { idem } from '../../helpers/access';
import { ensureSystemUser } from '../../helpers/approvals-decide';
import { ceid, gateClient, gateMember, gateWorld, resetGate, type GateWorld } from '../../helpers/gate';

/**
 * Part 17.4 key register (8.14.3, 6.9; BR-17-55, BR-17-56): T17-31, office and gate issue/return, `overdue`, deposits through module 13, the
 * offline events `KEY_ISSUE` / `KEY_RETURN` (BR-17-57), permissions, the plan gate and T17-32 for key ids (another society's id is
 * `404 KEY_ENTRY_NOT_FOUND`). Clock: 2026-11-01 10:00 IST.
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

const in2h = '2026-11-01T06:30:00.000Z';
const vendor = (o: Record<string, unknown> = {}) => ({
  keyLabel: 'Terrace door',
  keyTag: 't-12',
  issuedToType: 'VENDOR',
  issuedToName: 'Sharma Plumbing',
  issuedToMobile: '9876543210',
  purpose: 'Water tank cleaning',
  dueBackAt: in2h,
  ...o,
});

describe('issue (8.14.3, BR-17-56)', () => {
  let gateId: number;
  it('gate issue: 201 OUT with the gate name and a masked mobile; replay is 200 duplicate; T17-31 second issue of T-12 is 409', async () => {
    const id = ceid();
    const r = await gate('post', '/gate/keys/issue', vendor({ clientEventId: id }), { headers: idem() });
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    expect(r.body.data).toMatchObject({
      keyTag: 'T-12',
      status: 'OUT',
      dueBackAt: in2h,
      depositId: null,
      overdue: false,
      issuedGateName: 'Main Gate',
      issuedByName: 'Pradeep Singh',
      issuedToMobile: '98XXXXX210',
      duplicate: false,
    });
    gateId = r.body.data.id;
    const again = await gate('post', '/gate/keys/issue', vendor({ clientEventId: id }), { headers: idem() });
    expect([again.status, again.body.data.id, again.body.data.duplicate]).toEqual([200, gateId, true]);
    const second = await admin('post', '/security/key-register', vendor({ issuedToName: 'Another Vendor' }), {
      headers: idem(),
    });
    expect([second.status, second.body.code]).toEqual([409, 'KEY_ALREADY_OUT']);
    const conflict = await gate(
      'post',
      '/gate/keys/issue',
      vendor({ clientEventId: id, issuedToName: 'Somebody Else' }),
      {
        headers: idem(),
      },
    );
    expect([conflict.status, conflict.body.code]).toEqual([409, 'CLIENT_EVENT_CONFLICT']);
    expect(await AuditLog.count({ where: { action: 'gate.key_register_entry.issued' } })).toBe(1);
  });
  it('validation and rules: mobile for a vendor, unit for a resident, clientEventId at the gate, DUE_BACK_INVALID, DEPOSIT_UNIT_REQUIRED', async () => {
    const post = (b: Record<string, unknown>) =>
      admin('post', '/security/key-register', b, { headers: idem() });
    expect((await post(vendor({ keyTag: 'K-1', issuedToMobile: undefined }))).status).toBe(400);
    expect(
      (await post(vendor({ keyTag: 'K-1', issuedToType: 'RESIDENT', issuedToMobile: undefined }))).status,
    ).toBe(400);
    expect((await post(vendor({ keyTag: 'K-1', issuedToMobile: '5812345678' }))).status).toBe(400);
    expect((await post(vendor({ keyTag: 'K 1' }))).status).toBe(400);
    expect((await post(vendor({ keyTag: 'K-1', extra: true }))).status).toBe(400);
    expect(
      (await gate('post', '/gate/keys/issue', vendor({ keyTag: 'K-1' }), { headers: idem() })).status,
    ).toBe(400);
    const soon = await post(vendor({ keyTag: 'K-1', dueBackAt: '2026-11-01T04:40:00.000Z' }));
    expect([soon.status, soon.body.code]).toEqual([422, 'DUE_BACK_INVALID']);
    const far = await post(vendor({ keyTag: 'K-1', dueBackAt: '2026-12-05T04:30:00.000Z' }));
    expect([far.status, far.body.code]).toEqual([422, 'DUE_BACK_INVALID']);
    const dep = await post(vendor({ keyTag: 'K-1', depositPaise: 50000 }));
    expect([dep.status, dep.body.code]).toEqual([422, 'DEPOSIT_UNIT_REQUIRED']);
    const unit = await post(vendor({ keyTag: 'K-1', issuedToType: 'RESIDENT', unitId: 999999 }));
    expect([unit.status, unit.body.code]).toEqual([404, 'UNIT_NOT_FOUND']);
    expect((await post(vendor({ keyTag: 'K-1', locationNodeId: 999999 }))).status).toBe(422);
    expect((await post(vendor({ keyTag: 'K-1', issuedToUserId: 999999 }))).status).toBe(422);
    expect(await KeyRegisterEntry.count({ where: { societyId: w.sid } })).toBe(1);
  });
  it('gate return: RETURNED, replay of the same clientEventId is a duplicate; a second return is INVALID_STATE', async () => {
    const id = ceid();
    const r = await gate('post', `/gate/keys/${gateId}/return`, {
      note: 'Back in good shape',
      clientEventId: id,
    });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body.data).toMatchObject({
      status: 'RETURNED',
      receivedByName: 'Pradeep Singh',
      duplicate: false,
    });
    const dup = await gate('post', `/gate/keys/${gateId}/return`, { clientEventId: id });
    expect([dup.status, dup.body.data.duplicate]).toEqual([200, true]);
    expect((await gate('post', `/gate/keys/${gateId}/return`, {})).body.code).toBe('INVALID_STATE');
    // the tag is free again
    expect((await admin('post', '/security/key-register', vendor(), { headers: idem() })).status).toBe(201);
  });
});

describe('deposits, lost, overdue, lists', () => {
  let depId: number;
  it('a resident key with a deposit: AWAITING → HELD (callback) → returned with a deduction above the deposit is 422, then REFUND_REQUESTED', async () => {
    const r = await admin(
      'post',
      '/security/key-register',
      vendor({
        keyTag: 'CLUB-1',
        keyLabel: 'Clubhouse',
        issuedToType: 'RESIDENT',
        issuedToName: 'Riya Shah',
        issuedToMobile: undefined,
        issuedToUserId: w.residentId,
        unitId: w.a101,
        depositPaise: 20000,
      }),
      { headers: idem() },
    );
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    expect(r.body.data).toMatchObject({ depositStatus: 'AWAITING', unitLabel: 'A-101' });
    depId = r.body.data.id;
    const d = (await Deposit.findByPk(r.body.data.depositId))!;
    expect([d.kind, d.refType, Number(d.amountPaise)]).toEqual(['KEY', 'key_register_entry', 20000]);
    await Deposit.update({ status: 'HELD', receivedPaise: 20000 } as never, { where: { id: d.id } });
    await sequelize.transaction(t =>
      keyDepositHooks.onDepositPaid(
        w.admin,
        { refType: 'key_register_entry', refId: depId, depositId: d.id! },
        t,
      ),
    );
    const k = (await KeyRegisterEntry.findByPk(depId))!;
    expect([k.status, k.depositStatus]).toEqual(['OUT', 'HELD']);
    expect((await admin('post', `/security/key-register/${depId}/return`, { note: 'ok' })).status).toBe(400); // version required
    const over = await admin('post', `/security/key-register/${depId}/return`, {
      deductionPaise: 30000,
      version: k.version,
    });
    expect([over.status, over.body.code]).toEqual([422, 'DEDUCTION_EXCEEDS_DEPOSIT']);
    expect(
      (await admin('post', `/security/key-register/${depId}/return`, { version: k.version - 1 })).body.code,
    ).toBe('STALE_VERSION');
    const ok = await admin('post', `/security/key-register/${depId}/return`, {
      deductionPaise: 5000,
      version: k.version,
    });
    expect(ok.status, JSON.stringify(ok.body)).toBe(200);
    expect(ok.body.data).toMatchObject({ status: 'RETURNED', depositStatus: 'REFUND_REQUESTED' });
    await sequelize.transaction(t =>
      keyDepositHooks.onDepositRefunded(
        w.admin,
        { refType: 'key_register_entry', refId: depId, depositId: d.id!, refundedPaise: 15000 },
        t,
      ),
    );
    expect((await KeyRegisterEntry.findByPk(depId))!.depositRefundedPaise).toBe(15000);
  });
  it('report-lost forfeits the deposit; lost on a returned key is INVALID_STATE', async () => {
    const r = await admin(
      'post',
      '/security/key-register',
      vendor({
        keyTag: 'GYM-1',
        issuedToType: 'RESIDENT',
        issuedToMobile: undefined,
        unitId: w.a101,
        depositPaise: 10000,
      }),
      { headers: idem() },
    );
    const id = r.body.data.id as number;
    await Deposit.update({ status: 'HELD', receivedPaise: 10000 } as never, {
      where: { id: r.body.data.depositId },
    });
    await sequelize.transaction(t =>
      keyDepositHooks.onDepositPaid(
        w.admin,
        { refType: 'key_register_entry', refId: id, depositId: r.body.data.depositId },
        t,
      ),
    );
    const v = (await KeyRegisterEntry.findByPk(id))!.version;
    expect(
      (await admin('post', `/security/key-register/${id}/report-lost`, { note: 'abc', version: v })).status,
    ).toBe(400);
    const lost = await admin('post', `/security/key-register/${id}/report-lost`, {
      note: 'Lost by the resident',
      version: v,
    });
    expect(lost.status, JSON.stringify(lost.body)).toBe(200);
    expect(lost.body.data).toMatchObject({
      status: 'LOST',
      depositStatus: 'FORFEITED',
      lostNote: 'Lost by the resident',
    });
    expect((await Deposit.findByPk(r.body.data.depositId))!.status).toBe('FORFEITED');
    expect(
      (
        await admin('post', `/security/key-register/${depId}/report-lost`, {
          note: 'Lost by the resident',
          version: 99,
        })
      ).body.code,
    ).toMatch(/INVALID_STATE|STALE_VERSION/);
  });
  it('lists: default OUT, overdue boolean after dueBackAt, overdueOnly, unmasked mobiles in the office list; gate list masked', async () => {
    // T-12 is past its due time (sessions would expire if the clock moved, so the row moves instead)
    await KeyRegisterEntry.update(
      { issuedAt: new Date('2026-11-01T02:00:00Z'), dueBackAt: new Date('2026-11-01T04:00:00Z') },
      { where: { societyId: w.sid, keyTag: 'T-12', status: 'OUT' } },
    );
    const out = await admin('get', '/security/key-register');
    expect(out.status, JSON.stringify(out.body)).toBe(200);
    expect(out.body.data.map((k: { keyTag: string }) => k.keyTag)).toEqual(['T-12']);
    expect(out.body.data[0]).toMatchObject({ overdue: true, issuedToMobile: '9876543210' });
    const all = await admin('get', '/security/key-register', undefined, {
      query: { status: 'ALL', sortBy: 'dueBackAt', sortOrder: 'asc' },
    });
    expect(all.body.pagination.total).toBe(4);
    expect(all.body.data.filter((k: { overdue: boolean }) => k.overdue)).toHaveLength(1);
    expect(
      (
        await admin('get', '/security/key-register', undefined, {
          query: { overdueOnly: 'true', status: 'ALL' },
        })
      ).body.data,
    ).toHaveLength(1);
    expect(
      (await admin('get', '/security/key-register', undefined, { query: { q: 'club', status: 'ALL' } })).body
        .data,
    ).toHaveLength(1);
    expect(
      (
        await admin('get', '/security/key-register', undefined, {
          query: { from: '2026-01-01', to: '2027-06-01' },
        })
      ).status,
    ).toBe(400);
    const g = await gate('get', '/gate/keys');
    expect(g.status, JSON.stringify(g.body)).toBe(200);
    expect(g.body.data[0]).toMatchObject({ keyTag: 'T-12', overdue: true, issuedToMobile: '98XXXXX210' });
  });
});

describe('offline events, isolation, permissions, plan', () => {
  it('KEY_ISSUE then KEY_RETURN through gateEvents.apply (targetClientEventId); second apply is DUPLICATE (T17-35)', async () => {
    const issueEv = {
      clientEventId: ceid(),
      type: 'KEY_ISSUE' as const,
      deviceRecordedAt: '2026-11-01T04:20:00.000Z',
      payload: vendor({ keyTag: 'lift-room', keyLabel: 'Lift room' }),
    };
    const a = await sequelize.transaction(t => gateEvents.apply(w.guard, issueEv, t, w.site));
    expect(a, JSON.stringify(a)).toMatchObject({ status: 'APPLIED', entityType: 'key_register_entry' });
    expect((await sequelize.transaction(t => gateEvents.apply(w.guard, issueEv, t, w.site))).status).toBe(
      'DUPLICATE',
    );
    const k = (await KeyRegisterEntry.findByPk(a.entityId!))!;
    expect([k.keyTag, k.issuedAt.toISOString(), k.issuedGateNodeId]).toEqual([
      'LIFT-ROOM',
      '2026-11-01T04:20:00.000Z',
      w.gate1,
    ]);
    const retEv = {
      clientEventId: ceid(),
      type: 'KEY_RETURN' as const,
      deviceRecordedAt: '2026-11-01T04:25:00.000Z',
      targetClientEventId: issueEv.clientEventId,
      payload: { note: 'Returned offline' },
    };
    expect((await sequelize.transaction(t => gateEvents.apply(w.guard, retEv, t, w.site))).status).toBe(
      'APPLIED',
    );
    expect((await sequelize.transaction(t => gateEvents.apply(w.guard, retEv, t, w.site))).status).toBe(
      'DUPLICATE',
    );
    expect((await KeyRegisterEntry.findByPk(a.entityId!))!.status).toBe('RETURNED');
    // BR-17-57: the same clientEventId naming another key (by targetClientEventId) or carrying another note is CLIENT_EVENT_CONFLICT
    const issue2 = {
      ...issueEv,
      clientEventId: ceid(),
      payload: vendor({ keyTag: 'pump-room', keyLabel: 'Pump room' }),
    };
    const b = await sequelize.transaction(t => gateEvents.apply(w.guard, issue2, t, w.site));
    expect(b.status).toBe('APPLIED');
    const other = await sequelize.transaction(t =>
      gateEvents.apply(w.guard, { ...retEv, targetClientEventId: issue2.clientEventId }, t, w.site),
    );
    expect(other).toMatchObject({ status: 'REJECTED', code: 'CLIENT_EVENT_CONFLICT' });
    expect((await KeyRegisterEntry.findByPk(b.entityId!))!.status).toBe('OUT');
    const changed = await sequelize.transaction(t =>
      gateEvents.apply(w.guard, { ...retEv, payload: { note: 'Another note' } }, t, w.site),
    );
    expect(changed).toMatchObject({ status: 'REJECTED', code: 'CLIENT_EVENT_CONFLICT' });
    const missing = await sequelize.transaction(t =>
      gateEvents.apply(
        w.guard,
        { ...retEv, clientEventId: ceid(), targetClientEventId: undefined, targetId: 999999 },
        t,
        w.site,
      ),
    );
    expect(missing).toMatchObject({ status: 'REJECTED', code: 'KEY_ENTRY_NOT_FOUND' });
  });
  it('T17-32: another society id is 404 KEY_ENTRY_NOT_FOUND; 403 for the accountant and for the guard on office routes; no device is 401', async () => {
    const other = 999999;
    expect((await admin('post', `/security/key-register/${other}/return`, { version: 1 })).body.code).toBe(
      'KEY_ENTRY_NOT_FOUND',
    );
    expect(
      (
        await admin('post', `/security/key-register/${other}/report-lost`, {
          note: 'Lost somewhere',
          version: 1,
        })
      ).body.code,
    ).toBe('KEY_ENTRY_NOT_FOUND');
    expect((await gate('post', `/gate/keys/${other}/return`, {})).body.code).toBe('KEY_ENTRY_NOT_FOUND');
    expect((await accountant('get', '/security/key-register')).status).toBe(403);
    expect((await gate('get', '/security/key-register')).status).toBe(403);
    expect((await admin('get', '/gate/keys')).status).not.toBe(200);
    const noDevice = await gateClient(w, w.guardId, 'GATE');
    expect((await noDevice('get', '/gate/keys')).body.code).toBe('DEVICE_NOT_PAIRED');
  });
  it('Starter: 402 FEATURE_NOT_IN_PLAN on the key routes', async () => {
    await resetGate();
    const s = await gateWorld('STARTER');
    const chair = (await gateMember(s, 'chairman', 'Chair S')).c;
    const g = await gateClient(s, s.guardId, 'GATE', { device: true });
    expect((await chair('get', '/security/key-register')).body.code).toBe('FEATURE_NOT_IN_PLAN');
    expect(
      (await g('post', '/gate/keys/issue', vendor({ clientEventId: ceid() }), { headers: idem() })).body.code,
    ).toBe('FEATURE_NOT_IN_PLAN');
  }, 240_000);
});
