import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AuditLog, GuardDevice, GuardShift, Session, closeDb } from '../../../src/models';
import { advance, now } from '../../../src/lib/clock';
import { call, cookiesFrom, type Cookies } from '../../helpers/auth';
import { as, idem, login, makeSociety, memberUser, resetLogins } from '../../helpers/access';
import { gateDeviceRow, gateWorld, notifiedUsers, resetGate, type GateWorld } from '../../helpers/gate';
import { hashPin } from '../../../src/modules/gate/gate.crypto';
import { gatePortCalls } from '../../../src/modules/gate/gate.ports';
import { runDeviceOfflineCheck, runShiftWatch } from '../../../src/modules/gate/gate.patrol.jobs';

/** Part 17.1 shifts over HTTP (8.4, 8.13.3; BR-17-5 to 12; T17-17 to T17-20, T17-32). One Premium world for the file. */
afterAll(closeDb);
let w: GateWorld;
let admin: ReturnType<typeof as>;
let otp: Cookies;
let guard2: Awaited<ReturnType<typeof memberUser>>;
let rosterId = 0;
const MIN = 60_000;
const iso = (ms: number) => new Date(now().getTime() + ms).toISOString();
const gate = (path: string, body: unknown, cookies: Cookies, method: 'post' | 'get' = 'post') =>
  call(method, path, method === 'get' ? undefined : body, { app: 'GATE', cookies });
const CHECK = {
  gateKeys: true,
  keyRegisterChecked: true,
  cctvWorking: false,
  torchCharged: true,
  barrierWorking: true,
  tabletOnCharger: true,
};
const shiftRow = (o: Partial<GuardShift>) =>
  GuardShift.create({
    societyId: w.sid,
    guardUserId: guard2.id,
    gateNodeId: w.gate1,
    plannedStart: null,
    plannedEnd: null,
    status: 'SCHEDULED',
    startedAt: null,
    startDeviceId: null,
    sessionId: null,
    endedAt: null,
    endReason: null,
    handoverNote: null,
    handoverChecklist: null,
    handoverSnapshot: null,
    handoverToUserId: null,
    handoverAcknowledgedAt: null,
    handoverAcknowledgedBy: null,
    cancelReason: null,
    createdBy: null,
    updatedBy: null,
    ...o,
  } as never);

beforeAll(async () => {
  await resetGate();
  w = await gateWorld('PREMIUM');
  admin = as(await login(w.adminUser));
  otp = await login(w.guardUser, { app: 'GATE' });
  guard2 = await memberUser(w.society, 'guard', { name: 'Mukesh Kumar' });
}, 120_000);

describe('17.1 roster (8.13.3, BR-17-10)', () => {
  it('bulk create returns the shifts; overlap 409 with the item index; times and guard checks 422', async () => {
    const r = await admin(
      'post',
      '/security/guard-shifts',
      {
        shifts: [
          {
            guardUserId: w.guardId,
            gateNodeId: w.gate1,
            plannedStart: iso(30 * MIN),
            plannedEnd: iso(12 * 60 * MIN),
          },
          { guardUserId: guard2.id, plannedStart: iso(13 * 60 * MIN), plannedEnd: iso(20 * 60 * MIN) },
        ],
      },
      { headers: idem() },
    );
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    expect(r.body.data).toHaveLength(2);
    expect(r.body.data[0]).toMatchObject({
      guardUserId: w.guardId,
      guardName: 'Pradeep Singh',
      gate: { id: w.gate1, name: 'Main Gate' },
      status: 'SCHEDULED',
      version: 1,
    });
    rosterId = r.body.data[0].id;
    expect(await AuditLog.count({ where: { action: 'gate.guard_shift.created' } })).toBe(2);

    const overlap = await admin(
      'post',
      '/security/guard-shifts',
      {
        shifts: [{ guardUserId: w.guardId, plannedStart: iso(2 * 60 * MIN), plannedEnd: iso(4 * 60 * MIN) }],
      },
      { headers: idem() },
    );
    expect([overlap.status, overlap.body.code]).toEqual([409, 'SHIFT_OVERLAP']);
    expect(overlap.body.errors[0].field).toBe('shifts.0');
    const inBatch = await admin(
      'post',
      '/security/guard-shifts',
      {
        shifts: [
          {
            guardUserId: guard2.id,
            plannedStart: iso(2 * 24 * 60 * MIN),
            plannedEnd: iso(2 * 24 * 60 * MIN + 8 * 60 * MIN),
          },
          {
            guardUserId: guard2.id,
            plannedStart: iso(2 * 24 * 60 * MIN + 60 * MIN),
            plannedEnd: iso(2 * 24 * 60 * MIN + 9 * 60 * MIN),
          },
        ],
      },
      { headers: idem() },
    );
    expect([inBatch.status, inBatch.body.code, inBatch.body.errors[0].field]).toEqual([
      409,
      'SHIFT_OVERLAP',
      'shifts.1',
    ]);
    expect(await GuardShift.count({ where: { societyId: w.sid } })).toBe(2); // all or nothing
    const long = await admin(
      'post',
      '/security/guard-shifts',
      {
        shifts: [
          {
            guardUserId: guard2.id,
            plannedStart: iso(3 * 24 * 60 * MIN),
            plannedEnd: iso(3 * 24 * 60 * MIN + 17 * 60 * MIN),
          },
        ],
      },
      { headers: idem() },
    );
    expect([long.status, long.body.code]).toEqual([422, 'SHIFT_TIMES_INVALID']);
    const far = await admin(
      'post',
      '/security/guard-shifts',
      {
        shifts: [
          {
            guardUserId: guard2.id,
            plannedStart: iso(61 * 24 * 60 * MIN),
            plannedEnd: iso(61 * 24 * 60 * MIN + 60 * MIN),
          },
        ],
      },
      { headers: idem() },
    );
    expect(far.body.code).toBe('SHIFT_TIMES_INVALID');
    const notGuard = await admin(
      'post',
      '/security/guard-shifts',
      {
        shifts: [
          {
            guardUserId: w.adminId,
            plannedStart: iso(5 * 24 * 60 * MIN),
            plannedEnd: iso(5 * 24 * 60 * MIN + 60 * MIN),
          },
        ],
      },
      { headers: idem() },
    );
    expect([notGuard.status, notGuard.body.code, notGuard.body.errors[0].field]).toEqual([
      422,
      'GUARD_NOT_ELIGIBLE',
      'shifts.0.guardUserId',
    ]);
  });
});

describe('17.1 PIN and shift login (8.4.1 to 8.4.3)', () => {
  let pinCookies: Cookies = {};
  let device2Token = '';

  it('8.4.2 set PIN: weak 422, mismatch 400, 2580 ok; tiles show the PIN and the roster', async () => {
    const dev = { ...otp, sa_gate_device: w.deviceToken };
    const weak = await gate('/gate/shift/pin', { pin: '1234', confirmPin: '1234' }, dev);
    expect([weak.status, weak.body.code]).toEqual([422, 'PIN_TOO_WEAK']);
    const mismatch = await gate('/gate/shift/pin', { pin: '2580', confirmPin: '2581' }, dev);
    expect(mismatch.status).toBe(400);
    const ok = await gate('/gate/shift/pin', { pin: '2580', confirmPin: '2580' }, dev);
    expect(ok.status, JSON.stringify(ok.body)).toBe(200);
    expect(ok.body.data).toMatchObject({ deviceId: w.device.id, userId: w.guardId });
    const a = await AuditLog.findOne({ where: { action: 'gate.guard_device.pin_set' } });
    expect(JSON.stringify(a)).not.toContain('2580');
    expect(JSON.stringify(a!.after)).not.toMatch(/argon/);

    const none = await call('get', '/gate/shift/guards', undefined, { app: 'GATE' });
    expect([none.status, none.body.code]).toEqual([401, 'DEVICE_NOT_PAIRED']);
    const tiles = await call('get', '/gate/shift/guards', undefined, {
      app: 'GATE',
      cookies: { sa_gate_device: w.deviceToken },
    });
    expect(tiles.status, JSON.stringify(tiles.body)).toBe(200);
    expect(tiles.body.data[0]).toMatchObject({
      userId: w.guardId,
      name: 'Pradeep Singh',
      hasPin: true,
      pinLocked: false,
      rosteredNow: true,
    });
    expect(tiles.body.data.find((t: { userId: number }) => t.userId === guard2.id)).toMatchObject({
      hasPin: false,
      rosteredNow: false,
    });
  });

  it('T17-17 five wrong PINs in parallel lock the PIN; the correct PIN is refused until 15 minutes pass', async () => {
    const dev = { sa_gate_device: w.deviceToken };
    const wrong = await Promise.all(
      Array.from({ length: 5 }, () => gate('/gate/shift/login', { userId: w.guardId, pin: '1357' }, dev)),
    );
    const codes = wrong.map(r => `${r.status} ${r.body.code}`).sort();
    expect(codes).toEqual([
      '401 PIN_INVALID',
      '401 PIN_INVALID',
      '401 PIN_INVALID',
      '401 PIN_INVALID',
      '429 PIN_LOCKED',
    ]);
    expect(
      wrong
        .map(r => r.body.errors?.[0]?.attemptsLeft)
        .filter(Boolean)
        .sort(),
    ).toEqual([1, 2, 3, 4]);
    const locked = await gate('/gate/shift/login', { userId: w.guardId, pin: '2580' }, dev);
    expect([locked.status, locked.body.code]).toEqual([429, 'PIN_LOCKED']);
    expect(locked.body.errors[0].lockedUntil).toBeTruthy();
    expect(await AuditLog.count({ where: { action: 'gate.guard_device.pin_locked' } })).toBe(1);

    const noPin = await gate('/gate/shift/login', { userId: guard2.id, pin: '2580' }, dev);
    expect([noPin.status, noPin.body.code]).toEqual([409, 'PIN_NOT_SET']);
    const notGuard = await gate('/gate/shift/login', { userId: w.adminId, pin: '2580' }, dev);
    expect([notGuard.status, notGuard.body.code]).toEqual([403, 'NOT_A_GUARD']);
    const badGate = await gate(
      '/gate/shift/login',
      { userId: w.guardId, pin: '2580', gateNodeId: 999999 },
      dev,
    );
    expect(badGate.status).toBe(429); // still locked: the PIN is checked first

    advance(16 * MIN);
    const okLogin = await gate('/gate/shift/login', { userId: w.guardId, pin: '2580' }, dev);
    expect(okLogin.status, JSON.stringify(okLogin.body)).toBe(200);
    expect(okLogin.body.data.shift).toMatchObject({
      id: rosterId,
      status: 'ON_DUTY',
      gate: { id: w.gate1, name: 'Main Gate' },
    });
    expect(okLogin.body.data.me).toEqual({ id: w.guardId, name: 'Pradeep Singh' });
    pinCookies = { ...cookiesFrom(okLogin), sa_gate_device: w.deviceToken };
    expect(pinCookies.sa_access).toBeTruthy();
    const shift = await GuardShift.findByPk(rosterId);
    expect(shift).toMatchObject({ startDeviceId: w.device.id, status: 'ON_DUTY' });
    const session = await Session.findByPk(shift!.sessionId!);
    expect(session).toMatchObject({
      clientApp: 'GATE',
      amr: ['PIN'],
      mfaVerified: false,
      activeSocietyId: w.sid,
    });
    expect(
      gatePortCalls.some(
        c => c.fn === 'staff.recordGuardDuty' && (c.input as { direction: string }).direction === 'IN',
      ),
    ).toBe(true);
    const pins = (await GuardDevice.findByPk(w.device.id))!.guardPins;
    expect(pins[0]).toMatchObject({ failedCount: 0, lockedUntil: null });

    // a PIN session cannot set a PIN (BR-17-6)
    const pinSet = await gate('/gate/shift/pin', { pin: '2468', confirmPin: '2468' }, pinCookies);
    expect([pinSet.status, pinSet.body.code]).toEqual([403, 'PIN_SETUP_NEEDS_OTP']);
  });

  it('T17-19 on duty elsewhere: 409 without takeOver; takeOver ends the old shift (TAKEOVER) and revokes its sessions', async () => {
    const d2 = await gateDeviceRow(w.sid, {
      name: 'Gate 2 tablet',
      gateNodeId: w.gate2,
      pins: [{ userId: w.guardId, pinHash: await hashPin('2580') }],
    });
    device2Token = d2.token;
    const dev = { sa_gate_device: d2.token };
    const busy = await gate('/gate/shift/login', { userId: w.guardId, pin: '2580' }, dev);
    expect([busy.status, busy.body.code]).toEqual([409, 'GUARD_ON_DUTY_ELSEWHERE']);
    const take = await gate('/gate/shift/login', { userId: w.guardId, pin: '2580', takeOver: true }, dev);
    expect(take.status, JSON.stringify(take.body)).toBe(200);
    expect(take.body.data.shift).toMatchObject({
      status: 'ON_DUTY',
      gate: { id: w.gate2 },
      plannedStart: null,
    });
    expect(await GuardShift.findByPk(rosterId)).toMatchObject({ status: 'ENDED', endReason: 'TAKEOVER' });
    const old = await gate(
      '/gate/devices/heartbeat',
      { appVersion: '1.0.0', pendingQueueSize: 0 },
      pinCookies,
    );
    expect(old.status).toBe(401);
    pinCookies = { ...cookiesFrom(take), sa_gate_device: d2.token };
    const hb = await gate(
      '/gate/devices/heartbeat',
      { appVersion: '1.0.0', pendingQueueSize: 0 },
      pinCookies,
    );
    expect(hb.status, JSON.stringify(hb.body)).toBe(200);
  });

  it('8.4.4 end with handover, 8.4.5 acknowledge by the incoming guard', async () => {
    const missing = await gate('/gate/shift/end', { checklist: { gateKeys: true } }, pinCookies);
    expect([missing.status, missing.body.code]).toEqual([422, 'HANDOVER_CHECKLIST_INCOMPLETE']);
    const unknownKey = await gate('/gate/shift/end', { checklist: { ...CHECK, coffee: true } }, pinCookies);
    expect(unknownKey.status).toBe(400);
    const self = await gate('/gate/shift/end', { checklist: CHECK, handoverToUserId: w.guardId }, pinCookies);
    expect([self.status, self.body.code]).toEqual([422, 'GUARD_NOT_ELIGIBLE']);
    const adminTo = await gate(
      '/gate/shift/end',
      { checklist: CHECK, handoverToUserId: w.adminId },
      pinCookies,
    );
    expect(adminTo.body.code).toBe('GUARD_NOT_ELIGIBLE');
    const end = await gate(
      '/gate/shift/end',
      { checklist: CHECK, note: 'Barrier slow', handoverToUserId: guard2.id },
      pinCookies,
    );
    expect(end.status, JSON.stringify(end.body)).toBe(200);
    expect(end.body.data.handoverSnapshot).toEqual({
      insideCount: 0,
      waitingCount: 0,
      deliveriesAtGate: 0,
      openIncidents: 0,
      keysOut: 0,
    });
    const ended = await GuardShift.findByPk(end.body.data.shiftId);
    expect(ended).toMatchObject({
      status: 'ENDED',
      endReason: 'HANDOVER',
      handoverToUserId: guard2.id,
      handoverNote: 'Barrier slow',
    });
    expect(ended!.handoverChecklist).toMatchObject({ cctvWorking: false });
    const again = await gate('/gate/shift/end', { checklist: CHECK }, pinCookies);
    expect([again.status, again.body.code]).toEqual([404, 'SHIFT_NOT_FOUND']);

    const g2 = { ...(await login(guard2, { app: 'GATE' })), sa_gate_device: device2Token };
    // the TAKEOVER-ended shift has no handover target and guard2 is not on duty at its gate
    const notMine = await gate(`/gate/shift/handovers/${rosterId}/acknowledge`, {}, g2);
    expect([notMine.status, notMine.body.code]).toEqual([403, 'PERMISSION_DENIED']);
    const ack = await gate(`/gate/shift/handovers/${ended!.id}/acknowledge`, { note: 'Noted' }, g2);
    expect(ack.status, JSON.stringify(ack.body)).toBe(200);
    expect(ack.body.data).toMatchObject({ handoverAcknowledgedByName: 'Mukesh Kumar' });
    const twice = await gate(`/gate/shift/handovers/${ended!.id}/acknowledge`, {}, g2);
    expect([twice.status, twice.body.code]).toEqual([409, 'INVALID_STATE']);
    const unknown = await gate('/gate/shift/handovers/999999/acknowledge', {}, g2);
    expect([unknown.status, unknown.body.code]).toEqual([404, 'SHIFT_NOT_FOUND']);
  });
});

describe('17.1 admin shift actions, jobs and isolation', () => {
  // the PIN lock test moved the clock past the access token lifetime: sign the admin in again
  beforeAll(async () => {
    resetLogins();
    admin = as(await login(w.adminUser));
  });
  it('list, move with a stale version, cancel, force end (sessions revoked)', async () => {
    const list = await admin('get', '/security/guard-shifts', undefined, {
      query: { from: iso(-24 * 60 * MIN), to: iso(24 * 60 * MIN) },
    });
    expect(list.status, JSON.stringify(list.body)).toBe(200);
    expect(list.body.pagination.total).toBeGreaterThanOrEqual(3);
    const wide = await admin('get', '/security/guard-shifts', undefined, {
      query: { from: iso(-40 * 24 * 60 * MIN), to: iso(0) },
    });
    expect(wide.status).toBe(400);

    const sched = (await GuardShift.findOne({
      where: { societyId: w.sid, guardUserId: guard2.id, status: 'SCHEDULED' },
    }))!;
    const stale = await admin('patch', `/security/guard-shifts/${sched.id}`, {
      gateNodeId: w.gate2,
      version: 9,
    });
    expect([stale.status, stale.body.code]).toEqual([409, 'STALE_VERSION']);
    const moved = await admin('patch', `/security/guard-shifts/${sched.id}`, {
      gateNodeId: w.gate2,
      version: sched.version,
    });
    expect(moved.status, JSON.stringify(moved.body)).toBe(200);
    expect(moved.body.data.gate).toEqual({ id: w.gate2, name: 'Gate 2' });
    const cancel = await admin('post', `/security/guard-shifts/${sched.id}/cancel`, {
      reason: 'Leave',
      version: moved.body.data.version,
    });
    expect(cancel.body.data).toMatchObject({ status: 'CANCELLED', cancelReason: 'Leave' });
    const cancel2 = await admin('post', `/security/guard-shifts/${sched.id}/cancel`, {
      reason: 'Leave',
      version: cancel.body.data.version,
    });
    expect([cancel2.status, cancel2.body.code]).toEqual([409, 'INVALID_STATE']);

    const onDuty = await shiftRow({ status: 'ON_DUTY', startedAt: now(), startDeviceId: w.device.id });
    const end = await admin('post', `/security/guard-shifts/${onDuty.id}/end`, {
      reason: 'Left early',
      version: 1,
    });
    expect(end.status, JSON.stringify(end.body)).toBe(200);
    expect(end.body.data).toMatchObject({ status: 'ENDED', endReason: 'ADMIN' });
  });

  it('BR-17-12 shift-watch: TIMEOUT after 14 hours, MISSED 60 minutes after the planned start (gate.shift_missed)', async () => {
    const long = await shiftRow({
      status: 'ON_DUTY',
      startedAt: new Date(now().getTime() - 15 * 60 * MIN),
      startDeviceId: w.device.id,
    });
    const late = await shiftRow({
      status: 'SCHEDULED',
      plannedStart: new Date(now().getTime() - 90 * MIN),
      plannedEnd: new Date(now().getTime() + 6 * 60 * MIN),
    });
    const r = await runShiftWatch();
    expect(r).toEqual({ timedOut: 1, missed: 1 });
    expect(await GuardShift.findByPk(long.id)).toMatchObject({
      status: 'ENDED',
      endReason: 'TIMEOUT',
      handoverSnapshot: null,
    });
    expect(await GuardShift.findByPk(late.id)).toMatchObject({ status: 'MISSED' });
    expect(await notifiedUsers('gate.shift_missed')).toContain(w.adminId);
    expect(await runShiftWatch()).toEqual({ timedOut: 0, missed: 0 });
  });

  it('device-offline-check alerts once for an ACTIVE device with a guard on duty and no heartbeat for 15 minutes', async () => {
    const d = await gateDeviceRow(w.sid, { name: 'Silent tablet' });
    await GuardDevice.update(
      { lastSeenAt: new Date(now().getTime() - 20 * MIN) },
      { where: { id: d.device.id } },
    );
    await shiftRow({ status: 'ON_DUTY', startedAt: now(), startDeviceId: d.device.id });
    expect(await runDeviceOfflineCheck()).toBe(1);
    expect((await GuardDevice.findByPk(d.device.id))!.offlineAlertedAt).not.toBeNull();
    expect(await notifiedUsers('gate.device_offline')).toContain(w.adminId);
    expect(await runDeviceOfflineCheck()).toBe(0);
    // a heartbeat clears the alert for the next outage
    const hb = await gate(
      '/gate/devices/heartbeat',
      { appVersion: '1.0.0', pendingQueueSize: 0 },
      {
        ...(await login(guard2, { app: 'GATE' })),
        sa_gate_device: d.token,
      },
    );
    expect(hb.status).toBe(200);
    expect((await GuardDevice.findByPk(d.device.id))!.offlineAlertedAt).toBeNull();
  });

  it('T17-32 another society shift id is 404 SHIFT_NOT_FOUND on every :id route', async () => {
    const other = await makeSociety('Other Shift CHS');
    const s = await GuardShift.create({
      societyId: other.id!,
      guardUserId: guard2.id,
      gateNodeId: null,
      plannedStart: new Date(now().getTime() + 60 * MIN),
      plannedEnd: new Date(now().getTime() + 5 * 60 * MIN),
      startedAt: null,
      startDeviceId: null,
      sessionId: null,
      endedAt: null,
      endReason: null,
      handoverNote: null,
      handoverChecklist: null,
      handoverSnapshot: null,
      handoverToUserId: null,
      handoverAcknowledgedAt: null,
      handoverAcknowledgedBy: null,
      cancelReason: null,
      createdBy: null,
      updatedBy: null,
    });
    for (const [m, p, b] of [
      ['patch', '', { gateNodeId: null, version: 1 }],
      ['post', '/cancel', { reason: 'Nope', version: 1 }],
      ['post', '/end', { reason: 'Nope', version: 1 }],
    ] as const) {
      const r = await admin(m, `/security/guard-shifts/${s.id}${p}`, b);
      expect([r.status, r.body.code], p).toEqual([404, 'SHIFT_NOT_FOUND']);
    }
    const g2 = { ...(await login(guard2, { app: 'GATE' })), sa_gate_device: w.deviceToken };
    const ack = await gate(`/gate/shift/handovers/${s.id}/acknowledge`, {}, g2);
    expect([ack.status, ack.body.code]).toEqual([404, 'SHIFT_NOT_FOUND']);
  });
});
