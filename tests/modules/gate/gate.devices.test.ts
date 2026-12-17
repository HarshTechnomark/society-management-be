import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AuditLog, GuardDevice, Society, closeDb } from '../../../src/models';
import { advance, setNow } from '../../../src/lib/clock';
import { call, cookiesFrom, type Cookies } from '../../helpers/auth';
import { as, idem, login, makeSociety } from '../../helpers/access';
import { gateDeviceRow, gateWorld, resetGate, type GateWorld } from '../../helpers/gate';
import { gatePortCalls } from '../../../src/modules/gate/gate.ports';
import { flushAcl } from '../../../src/modules/access-control/access-control.cache';
import { suspend } from '../../helpers/committee';

/** Part 17.1 devices over HTTP (8.3, 8.13; T17-14, T17-15, T17-16, T17-32, T17-34). One Premium world (limit.guard_devices = 6) for the file. */
afterAll(closeDb);
let w: GateWorld;
let admin: ReturnType<typeof as>;
let guardCookies: Cookies;
const START = '2026-11-01T04:30:00Z';
const gate = (path: string, body: unknown, cookies: Cookies, method: 'post' | 'get' = 'post') =>
  call(method, path, method === 'get' ? undefined : body, { app: 'GATE', cookies });

beforeAll(async () => {
  await resetGate();
  w = await gateWorld('PREMIUM');
  admin = as(await login(w.adminUser));
  guardCookies = await login(w.guardUser, { app: 'GATE' });
}, 120_000);

describe('17.1 guard devices', () => {
  let deviceId = 0;
  let version = 0;
  let code = '';

  it('8.13.1 create: PENDING_PAIRING with a pairing code, pairUrl and usage; name clash 409; bad gate 422; audit', async () => {
    const r = await admin(
      'post',
      '/security/guard-devices',
      { name: 'Gate 2 tablet', deviceType: 'TABLET', gateNodeId: w.gate2 },
      { headers: idem() },
    );
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    expect(r.body.data).toMatchObject({
      name: 'Gate 2 tablet',
      status: 'PENDING_PAIRING',
      gate: { id: w.gate2, name: 'Gate 2' },
      usage: { used: 1, limit: 6 },
    });
    expect(r.body.data.pairingCode).toMatch(/^[A-HJ-NP-Z2-9]{4}-[A-HJ-NP-Z2-9]{4}$/);
    expect(r.body.data.pairUrl).toMatch(/\/pair$/);
    deviceId = r.body.data.id;
    version = r.body.data.version;
    code = r.body.data.pairingCode;
    const row = await GuardDevice.findByPk(deviceId);
    expect(row!.pairingCodeHash).toHaveLength(64);
    expect(JSON.stringify(row!.toJSON())).not.toContain(code.replace('-', ''));
    const a = await AuditLog.findOne({
      where: { action: 'gate.guard_device.created', entityId: String(deviceId) },
    });
    expect(JSON.stringify(a!.after)).not.toContain(code.replace('-', ''));

    const dup = await admin(
      'post',
      '/security/guard-devices',
      { name: 'Gate 2 tablet' },
      { headers: idem() },
    );
    expect(dup.body.code).toBe('DEVICE_NAME_TAKEN');
    const bad = await admin(
      'post',
      '/security/guard-devices',
      { name: 'Roving', gateNodeId: 999999 },
      { headers: idem() },
    );
    expect([bad.status, bad.body.code]).toEqual([422, 'GATE_INVALID']);
    const val = await admin('post', '/security/guard-devices', { name: 'X' }, { headers: idem() });
    expect(val.status).toBe(400);
  });

  it('T17-15 pair: expired code 400, valid code 200 with the cookie, reused code 400; pairing again replaces the token', async () => {
    await GuardDevice.update(
      { pairingCodeExpiresAt: new Date(Date.parse(START) - 60_000) },
      { where: { id: deviceId } },
    );
    const expired = await call('post', '/gate/devices/pair', { pairingCode: code }, { app: 'GATE' });
    expect([expired.status, expired.body.code]).toEqual([400, 'PAIRING_CODE_EXPIRED']);

    const fresh = await admin('post', `/security/guard-devices/${deviceId}/pairing-code`, { version });
    expect(fresh.status, JSON.stringify(fresh.body)).toBe(200);
    version = fresh.body.data.version;
    code = fresh.body.data.pairingCode;
    const pair = await call(
      'post',
      '/gate/devices/pair',
      { pairingCode: code.toLowerCase().replace('-', '') },
      { app: 'GATE' },
    );
    expect(pair.status, JSON.stringify(pair.body)).toBe(200);
    expect(pair.body.data).toMatchObject({
      deviceId,
      name: 'Gate 2 tablet',
      society: { id: w.sid, timezone: 'Asia/Kolkata' },
      gate: { id: w.gate2, name: 'Gate 2' },
    });
    expect(pair.body.data.passPublicKey).toBeTruthy();
    const setCookie = (pair.headers['set-cookie'] as unknown as string[]).find(c =>
      c.startsWith('sa_gate_device='),
    )!;
    expect(setCookie).toMatch(/HttpOnly/i);
    expect(setCookie).toMatch(/SameSite=Strict/i);
    expect(setCookie).toMatch(/Path=\/api\/v1\/gate/);
    const token = cookiesFrom(pair).sa_gate_device!;
    const row = await GuardDevice.findByPk(deviceId);
    expect(row).toMatchObject({ status: 'ACTIVE', pairingCodeHash: null });
    expect(row!.deviceTokenHash).not.toContain(token);

    const reuse = await call('post', '/gate/devices/pair', { pairingCode: code }, { app: 'GATE' });
    expect([reuse.status, reuse.body.code]).toEqual([400, 'PAIRING_CODE_INVALID']);
    const junk = await call('post', '/gate/devices/pair', { pairingCode: 'IIII-0000' }, { app: 'GATE' });
    expect(junk.status).toBe(400);

    // heartbeat with the new cookie and a GATE session (8.3.2); no audit
    const hb = await gate(
      '/gate/devices/heartbeat',
      { appVersion: '1.4.2', pendingQueueSize: 3 },
      { ...guardCookies, sa_gate_device: token },
    );
    expect(hb.status, JSON.stringify(hb.body)).toBe(200);
    expect(hb.body.data).toMatchObject({ serverTime: new Date(START).toISOString() });
    expect(typeof hb.body.data.settingsVersion).toBe('number');
    expect(cookiesFrom(hb).sa_gate_device).toBe(token);
    expect(await GuardDevice.findByPk(deviceId)).toMatchObject({ appVersion: '1.4.2', pendingQueueSize: 3 });

    // re-pairing an ACTIVE device (after a new code) replaces its token: the old browser stops working
    version = (await GuardDevice.findByPk(deviceId))!.version;
    const again = await admin('post', `/security/guard-devices/${deviceId}/pairing-code`, { version });
    version = again.body.data.version;
    const pair2 = await call(
      'post',
      '/gate/devices/pair',
      { pairingCode: again.body.data.pairingCode },
      { app: 'GATE' },
    );
    expect(pair2.status).toBe(200);
    version = (await GuardDevice.findByPk(deviceId))!.version;
    const old = await gate(
      '/gate/devices/heartbeat',
      { appVersion: '1.4.2', pendingQueueSize: 0 },
      {
        ...guardCookies,
        sa_gate_device: token,
      },
    );
    expect([old.status, old.body.code]).toEqual([401, 'DEVICE_NOT_PAIRED']);
  });

  it('B10 heartbeat works while the society is SUSPENDED; admin device writes stay blocked (423)', async () => {
    await suspend(w.sid);
    try {
      const hb = await gate(
        '/gate/devices/heartbeat',
        { appVersion: '1.4.3', pendingQueueSize: 1 },
        { ...guardCookies, sa_gate_device: w.deviceToken },
      );
      expect(hb.status, JSON.stringify(hb.body)).toBe(200);
      expect(hb.body.data.serverTime).toBeTruthy();
      const blocked = await admin(
        'post',
        '/security/guard-devices',
        { name: 'Suspended tablet', deviceType: 'TABLET' },
        { headers: idem() },
      );
      expect([blocked.status, blocked.body.code]).toEqual([423, 'SOCIETY_SUSPENDED']);
    } finally {
      await Society.update({ status: 'ACTIVE', suspendedAt: null, suspensionCause: null } as never, {
        where: { id: w.sid },
      });
      await flushAcl();
    }
  });

  it('T17-16 device middleware: no cookie and another society device are DEVICE_NOT_PAIRED; a revoked device is DEVICE_REVOKED', async () => {
    const none = await gate(
      '/gate/devices/heartbeat',
      { appVersion: '1.0.0', pendingQueueSize: 0 },
      guardCookies,
    );
    expect([none.status, none.body.code]).toEqual([401, 'DEVICE_NOT_PAIRED']);
    const other = await makeSociety('Other Gate CHS');
    const foreign = await gateDeviceRow(other.id!);
    const f = await gate(
      '/gate/devices/heartbeat',
      { appVersion: '1.0.0', pendingQueueSize: 0 },
      {
        ...guardCookies,
        sa_gate_device: foreign.token,
      },
    );
    expect([f.status, f.body.code]).toEqual([401, 'DEVICE_NOT_PAIRED']);
    // T17-32: another society's device id is 404 on every admin :id route
    for (const [m, p, b] of [
      ['patch', '', { name: 'Hijack', version: 1 }],
      ['post', '/pairing-code', { version: 1 }],
      ['post', '/reset-pin', { userId: w.guardId, version: 1 }],
      ['post', '/revoke', { reason: 'not mine', version: 1 }],
    ] as const) {
      const r = await admin(m, `/security/guard-devices/${foreign.device.id}${p}`, b);
      expect([r.status, r.body.code], p).toEqual([404, 'DEVICE_NOT_FOUND']);
    }

    // revoke the world's device (step-up) → DEVICE_REVOKED at the gate, limit released
    const dev = await GuardDevice.findByPk(w.device.id);
    advance(6 * 60_000);
    const stale = await admin('post', `/security/guard-devices/${dev!.id}/revoke`, {
      reason: 'Tablet stolen',
      version: dev!.version,
    });
    expect([stale.status, stale.body.code]).toEqual([401, 'REAUTH_REQUIRED']);
    setNow(START);
    const rv = await admin('post', `/security/guard-devices/${dev!.id}/revoke`, {
      reason: 'Tablet stolen',
      version: dev!.version,
    });
    expect(rv.status, JSON.stringify(rv.body)).toBe(200);
    expect(rv.body.data).toMatchObject({ status: 'REVOKED', revokeReason: 'Tablet stolen' });
    const r = await gate(
      '/gate/devices/heartbeat',
      { appVersion: '1.0.0', pendingQueueSize: 0 },
      {
        ...guardCookies,
        sa_gate_device: w.deviceToken,
      },
    );
    expect([r.status, r.body.code]).toEqual([401, 'DEVICE_REVOKED']);
    expect(gatePortCalls.some(c => c.fn === 'gateConsole.onDeviceRevoked')).toBe(true);
    const twice = await admin('post', `/security/guard-devices/${dev!.id}/revoke`, {
      reason: 'Tablet stolen',
      version: rv.body.data.version,
    });
    expect([twice.status, twice.body.code]).toEqual([409, 'INVALID_STATE']);
    const re = await admin('post', `/security/guard-devices/${dev!.id}/pairing-code`, {
      version: rv.body.data.version,
    });
    expect([re.status, re.body.code]).toEqual([409, 'INVALID_STATE']);
  });

  it('8.13.2 list, rename with a stale version, reset PIN of a guard without one', async () => {
    const list = await admin('get', '/security/guard-devices');
    expect(list.status).toBe(200);
    const mine = list.body.data.find((d: { id: number }) => d.id === deviceId);
    expect(mine).toMatchObject({
      gate: { id: w.gate2, name: 'Gate 2' },
      status: 'ACTIVE',
      enrolledGuards: [],
    });
    expect(JSON.stringify(list.body.data)).not.toMatch(/pinHash|deviceTokenHash|pairingCodeHash/);
    expect(list.body.pagination.total).toBe(list.body.data.length);
    const filtered = await admin('get', '/security/guard-devices', undefined, {
      query: { status: 'REVOKED' },
    });
    expect(filtered.body.data.map((d: { id: number }) => d.id)).toEqual([w.device.id]);

    const staleV = await admin('patch', `/security/guard-devices/${deviceId}`, {
      name: 'Renamed',
      version: 1,
    });
    expect([staleV.status, staleV.body.code]).toEqual([409, 'STALE_VERSION']);
    const ren = await admin('patch', `/security/guard-devices/${deviceId}`, {
      name: 'Gate 2 phone',
      gateNodeId: null,
      version,
    });
    expect(ren.status, JSON.stringify(ren.body)).toBe(200);
    expect(ren.body.data).toMatchObject({ name: 'Gate 2 phone', gate: null });
    version = ren.body.data.version;
    const nopin = await admin('post', `/security/guard-devices/${deviceId}/reset-pin`, {
      userId: w.guardId,
      version,
    });
    expect([nopin.status, nopin.body.code]).toEqual([404, 'GUARD_PIN_NOT_FOUND']);
  });

  it('T17-34 a guard calling the admin device routes gets 403', async () => {
    const g = as(guardCookies, 'GATE');
    expect((await g('get', '/security/guard-devices')).status).toBe(403);
  });

  it('T17-14 limit.guard_devices: 20 parallel creates with one free slot, exactly one succeeds; then 402 USAGE_LIMIT_EXCEEDED', async () => {
    // used: Gate 2 phone (1); the world's device was created without the counter and its revoke released 1 → reconcile by creating up to 5 used
    const used = async () =>
      (await admin('post', '/security/guard-devices', { name: `Fill ${Math.random()}` }, { headers: idem() }))
        .status;
    let n = 0;
    while ((await used()) === 201) n += 1;
    expect(n).toBeGreaterThan(0);
    // free exactly one slot by revoking one pending device
    const list = await admin('get', '/security/guard-devices', undefined, {
      query: { status: 'PENDING_PAIRING' },
    });
    const victim = list.body.data[0];
    expect(
      (
        await admin('post', `/security/guard-devices/${victim.id}/revoke`, {
          reason: 'Free a slot',
          version: victim.version,
        })
      ).status,
    ).toBe(200);
    const results = await Promise.all(
      Array.from({ length: 20 }, (_, i) =>
        admin('post', '/security/guard-devices', { name: `Parallel ${i}` }, { headers: idem() }),
      ),
    );
    const codes = results.map(r => r.status);
    expect(codes.filter(c => c === 201)).toHaveLength(1);
    expect(results.filter(r => r.status === 402).every(r => r.body.code === 'USAGE_LIMIT_EXCEEDED')).toBe(
      true,
    );
    expect(codes.filter(c => c === 402)).toHaveLength(19);
  });
});
