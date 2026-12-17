import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { GuardDevice, VisitorEntry, closeDb } from '../../../src/models';
import { addMs, now } from '../../../src/lib/clock';
import { drainQueues } from '../../../src/lib/queue';
import { hashPin } from '../../../src/modules/gate/gate.crypto';
import { call, cookiesFrom, type Cookies } from '../../helpers/auth';
import { as, login, memberUser } from '../../helpers/access';
import { gateClient, gateDeviceRow, gateMember, gateWorld, type GateWorld } from '../../helpers/gate';
import { batchRow, envelope, exitOf, syncWorld, walkIn } from './sync.helpers';

/**
 * Module 27.7 and 27.8 backend (README section 11): Gate Logbook reader (F21, BR-17-27, BR-27-67), Shift Handover summary and
 * acknowledgement (F22, US-27-13, module 17 8.4.3 to 8.4.5), Sync health device banner data (11.3, D25), console settings edited by the
 * admin Security screen (2.3) and read back by the console config (8.5, BR-27-66). Clock: 2026-11-01 10:00 IST.
 */
let w: GateWorld;
type C = Awaited<ReturnType<typeof gateClient>>;
let gate: C;
let admin: ReturnType<typeof as>;
const H = 3_600_000;
const D = 24 * H;
const CHECK = {
  gateKeys: true,
  keyRegisterChecked: true,
  cctvWorking: false,
  torchCharged: true,
  barrierWorking: true,
  tabletOnCharger: true,
};

afterAll(async () => {
  await drainQueues();
  await closeDb();
});
beforeAll(async () => {
  ({ w, gate } = await syncWorld('STANDARD'));
  admin = as(await login(w.adminUser));
}, 240_000);

describe('F21 Gate Logbook: GET /gate/visitors/entries (module 17, BR-17-27)', () => {
  it('every status of the last 7 days with paging; masked mobiles; `from` older than 7 days is 422', async () => {
    const a = walkIn(w);
    const b = walkIn(w);
    const c = walkIn(w);
    const sent = await gate(
      'post',
      '/gate/sync/batch',
      envelope([a, b, c, exitOf({ targetClientEventId: a.clientEventId as string })]),
    );
    expect(sent.status, JSON.stringify(sent.body)).toBe(200);
    expect(sent.body.data.results.map((r: { status: string }) => r.status)).toEqual([
      'APPLIED',
      'APPLIED',
      'APPLIED',
      'APPLIED',
    ]);
    const old = sent.body.data.results[2].entityId as number;
    await VisitorEntry.update({ createdAt: addMs(now(), -8 * D) }, { where: { id: old } });

    const all = 'WAITING,APPROVED,DENIED,TIMED_OUT,CANCELLED,INSIDE,EXITED,AUTO_EXITED';
    const p1 = await gate('get', '/gate/visitors/entries', undefined, { query: { status: all, limit: '1' } });
    expect(p1.status, JSON.stringify(p1.body)).toBe(200);
    expect(p1.body.pagination).toMatchObject({ page: 1, limit: 1, total: 2, totalPages: 2 });
    const p2 = await gate('get', '/gate/visitors/entries', undefined, {
      query: { status: all, limit: '1', page: '2' },
    });
    const ids = [...p1.body.data, ...p2.body.data].map((e: { id: number }) => e.id);
    expect(ids).not.toContain(old); // older than 7 days
    expect(ids).toHaveLength(2);
    const statuses = [...p1.body.data, ...p2.body.data].map((e: { status: string }) => e.status).sort();
    expect(statuses).toEqual(['EXITED', 'INSIDE']);
    const text = JSON.stringify([...p1.body.data, ...p2.body.data]);
    expect(text).toMatch(/98X{5}\d{3}/); // BR-17-59 / BR-27-67 masked
    expect(text).not.toMatch(/"mobile":"\d{10}"/);
    expect(text).not.toMatch(/98123\d{5}/);

    // the default filter is the open statuses only (Inside Now); the logbook must send the full list
    const open = await gate('get', '/gate/visitors/entries');
    expect(open.body.data.map((e: { status: string }) => e.status)).toEqual(['INSIDE']);

    const tooOld = await gate('get', '/gate/visitors/entries', undefined, {
      query: { status: all, from: addMs(now(), -8 * D).toISOString() },
    });
    expect([tooOld.status, tooOld.body.code]).toEqual([422, 'BUSINESS_RULE_FAILED']);
    const sixDays = await gate('get', '/gate/visitors/entries', undefined, {
      query: { status: all, from: addMs(now(), -6 * D).toISOString(), to: now().toISOString() },
    });
    expect(sixDays.status).toBe(200);
    expect(sixDays.body.pagination.total).toBe(2);
  });
});

describe('F22 Shift Handover (module 17 8.4.3 to 8.4.5)', () => {
  it('end with the six keys, note and handoverToUserId; the incoming guard sees the summary at login and acknowledges it', async () => {
    const guard2 = await memberUser(w.society, 'guard', { name: 'Mukesh Kumar' });
    const { token } = await gateDeviceRow(w.sid, {
      name: 'Handover tablet',
      gateNodeId: w.gate1,
      pins: [
        { userId: w.guardId, pinHash: await hashPin('2580') },
        { userId: guard2.id, pinHash: await hashPin('2580') },
      ],
    });
    const dev: Cookies = { sa_gate_device: token };
    const post = (path: string, body: unknown, cookies: Cookies) =>
      call('post', path, body, { app: 'GATE', cookies });

    const in1 = await post('/gate/shift/login', { userId: w.guardId, pin: '2580', language: 'hi' }, dev);
    expect(in1.status, JSON.stringify(in1.body)).toBe(200);
    const s1 = { ...cookiesFrom(in1), ...dev };

    const missing = await post('/gate/shift/end', { checklist: { gateKeys: true } }, s1);
    expect([missing.status, missing.body.code]).toEqual([422, 'HANDOVER_CHECKLIST_INCOMPLETE']);
    const end = await post(
      '/gate/shift/end',
      { checklist: CHECK, note: 'Barrier motor slow', handoverToUserId: guard2.id },
      s1,
    );
    expect(end.status, JSON.stringify(end.body)).toBe(200);
    expect(Object.keys(end.body.data).sort()).toEqual(['endedAt', 'handoverSnapshot', 'shiftId']);

    const in2 = await post('/gate/shift/login', { userId: guard2.id, pin: '2580' }, dev);
    expect(in2.status, JSON.stringify(in2.body)).toBe(200);
    expect(in2.body.data.pendingHandover).toEqual({
      fromShiftId: end.body.data.shiftId,
      fromGuard: 'Pradeep Singh',
      endedAt: end.body.data.endedAt,
      handoverNote: 'Barrier motor slow',
      handoverChecklist: CHECK,
      handoverSnapshot: end.body.data.handoverSnapshot,
      handedToMe: true,
    });
    const s2 = { ...cookiesFrom(in2), ...dev };
    const ack = await post(
      `/gate/shift/handovers/${end.body.data.shiftId}/acknowledge`,
      { note: 'Seen' },
      s2,
    );
    expect(ack.status, JSON.stringify(ack.body)).toBe(200);
    expect(ack.body.data).toMatchObject({
      id: end.body.data.shiftId,
      handoverAcknowledgedAt: expect.any(String),
      handoverAcknowledgedByName: 'Mukesh Kumar',
      handoverNote: 'Barrier motor slow',
    });
    const twice = await post(`/gate/shift/handovers/${end.body.data.shiftId}/acknowledge`, {}, s2);
    expect([twice.status, twice.body.code]).toEqual([409, 'INVALID_STATE']);

    // once acknowledged, the next login of the same guard has no pending handover
    const out2 = await post('/gate/shift/end', { checklist: CHECK }, s2);
    expect(out2.status).toBe(200);
    const again = await post('/gate/shift/login', { userId: guard2.id, pin: '2580' }, dev);
    expect(again.status).toBe(200);
    expect(again.body.data.pendingHandover).toBeNull();
    // guard 1 logs in: guard 2's LOGOUT end (no target) is open to any guard at the same gate
    const back = await post('/gate/shift/login', { userId: w.guardId, pin: '2580', takeOver: true }, dev);
    expect(back.status, JSON.stringify(back.body)).toBe(200);
    expect(back.body.data.pendingHandover).toMatchObject({ fromGuard: 'Mukesh Kumar', handedToMe: false });
  });
});

describe('11.3 Security › Sync health: device banner data (D25)', () => {
  it('`data.devices`: every ACTIVE device with lastSyncedAt and notSynced (> 24 hours); filters do not apply', async () => {
    const other = await gateWorld('STANDARD');
    await batchRow({ sid: other.sid, device: other.device, guardId: other.guardId });
    await GuardDevice.update(
      { pairedAt: addMs(now(), -30 * D), lastSeenAt: addMs(now(), -3 * H), pendingQueueSize: 0 },
      { where: { id: w.device.id } },
    );
    const fresh = await batchRow(w, { receivedAt: addMs(now(), -2 * H) });
    await batchRow(w, { status: 'FAILED', receivedAt: addMs(now(), -1 * H) }); // a FAILED batch is not a sync
    const stuck = (await gateDeviceRow(w.sid, { name: 'Stuck tablet' })).device;
    await GuardDevice.update(
      { pairedAt: addMs(now(), -10 * D), lastSeenAt: addMs(now(), -1 * H), pendingQueueSize: 7 },
      { where: { id: stuck.id } },
    );
    await batchRow(w, { deviceId: stuck.id, receivedAt: addMs(now(), -26 * H) });
    const quiet = (await gateDeviceRow(w.sid, { name: 'Quiet tablet' })).device;
    await GuardDevice.update(
      { pairedAt: addMs(now(), -10 * D), lastSeenAt: addMs(now(), -30 * H), pendingQueueSize: 0 },
      { where: { id: quiet.id } },
    );
    const newPhone = (await gateDeviceRow(w.sid, { name: 'New phone' })).device;
    await GuardDevice.update({ pairedAt: addMs(now(), -2 * H) }, { where: { id: newPhone.id } });
    const gone = (await gateDeviceRow(w.sid, { name: 'Old tablet', status: 'REVOKED' })).device;

    const r = await admin('get', '/security/sync-batches', undefined, {
      query: { deviceId: String(newPhone.id), status: 'FAILED' },
    });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(Object.keys(r.body.data).sort()).toEqual(['devices', 'items', 'summary']);
    expect(r.body.data.items).toEqual([]);
    const byId = new Map(r.body.data.devices.map((d: { deviceId: number }) => [d.deviceId, d]));
    expect(byId.has(gone.id)).toBe(false);
    expect(byId.has(other.device.id)).toBe(false);
    // the newest COMPLETED / PARTIAL batch (the logbook test above also sent one on this device); the newer FAILED one does not count
    const main = byId.get(w.device.id) as Record<string, unknown>;
    expect(main).toEqual({
      deviceId: w.device.id,
      deviceName: 'Main Gate tablet',
      appVersion: null,
      lastSeenAt: addMs(now(), -3 * H).toISOString(),
      pendingQueueSize: 0,
      lastBatchAt: expect.any(String),
      lastSyncedAt: main.lastBatchAt,
      notSynced: false,
    });
    expect(new Date(main.lastBatchAt as string).getTime()).toBeGreaterThanOrEqual(fresh.receivedAt.getTime());
    expect(main.lastBatchAt).not.toBe(addMs(now(), -1 * H).toISOString());
    expect(byId.get(stuck.id)).toMatchObject({
      pendingQueueSize: 7,
      lastBatchAt: addMs(now(), -26 * H).toISOString(),
      lastSyncedAt: addMs(now(), -26 * H).toISOString(),
      notSynced: true,
    });
    expect(byId.get(quiet.id)).toMatchObject({
      lastBatchAt: null,
      lastSyncedAt: addMs(now(), -30 * H).toISOString(),
      notSynced: true,
    });
    expect(byId.get(newPhone.id)).toMatchObject({ lastSyncedAt: null, notSynced: false });
  });

  it('8.8 detail drawer: per-event results only, no personal data', async () => {
    const ev = walkIn(w);
    const sent = await gate('post', '/gate/sync/batch', envelope([ev]));
    expect(sent.status).toBe(200);
    const r = await admin('get', `/security/sync-batches/${sent.body.data.batchId}`);
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(Object.keys(r.body.data.resultSummary[0]).sort()).toEqual(
      ['clientEventId', 'code', 'entityId', 'entityType', 'i', 'status', 'type'].sort(),
    );
    const text = JSON.stringify(r.body.data);
    const payload = ev.payload as { name: string; mobile: string };
    expect(text).not.toContain(payload.name);
    expect(text).not.toContain(payload.mobile);
    expect(text).not.toContain('payload');
  });
});

describe('27.8 console settings: admin Security screen → GET /gate/console/config (2.3, 8.5, BR-27-66)', () => {
  it('a security supervisor reads and saves console.* through /society/settings; the console config returns them', async () => {
    const sup = (await gateMember(w, 'security_supervisor', 'Supervisor')).c;
    const list = await sup('get', '/society/settings', undefined, { query: { namespace: 'console' } });
    expect(list.status, JSON.stringify(list.body)).toBe(200);
    const items = list.body.data.items as { key: string; version: number; canEdit: boolean }[];
    expect(items.map(i => i.key).sort()).toEqual(
      [
        'console.emergencyContacts',
        'console.idleLockSeconds',
        'console.offlineMaxHours',
        'console.requireFullscreen',
      ].sort(),
    );
    expect(items.every(i => i.canEdit)).toBe(true);
    const v = (k: string) => items.find(i => i.key === k)!.version;
    const contacts = [
      { label: 'Society office', number: '02012345678' },
      { label: 'Police station', number: '100' },
    ];
    const save = await sup('patch', '/society/settings', {
      changes: [
        { key: 'console.idleLockSeconds', value: 300, version: v('console.idleLockSeconds') },
        { key: 'console.offlineMaxHours', value: 24, version: v('console.offlineMaxHours') },
        { key: 'console.requireFullscreen', value: false, version: v('console.requireFullscreen') },
        { key: 'console.emergencyContacts', value: contacts, version: v('console.emergencyContacts') },
      ],
    });
    expect(save.status, JSON.stringify(save.body)).toBe(200);

    const bad = await sup('patch', '/society/settings', {
      changes: [{ key: 'console.offlineMaxHours', value: 96, version: v('console.offlineMaxHours') + 1 }],
    });
    expect([bad.status, bad.body.code]).toEqual([400, 'SETTING_VALUE_INVALID']);
    const stale = await sup('patch', '/society/settings', {
      changes: [{ key: 'console.idleLockSeconds', value: 200, version: v('console.idleLockSeconds') }],
    });
    expect([stale.status, stale.body.code]).toEqual([409, 'STALE_VERSION']);

    // a guard (gate.* only) cannot write them
    const guardAdmin = await gateClient(w, w.guardId, 'GATE', { device: true });
    const denied = await guardAdmin('patch', '/society/settings', {
      changes: [{ key: 'console.idleLockSeconds', value: 60, version: 1 }],
    });
    expect([denied.status, denied.body.code]).toEqual([403, 'PERMISSION_DENIED']);

    const cfg = await gate('get', '/gate/console/config');
    expect(cfg.status, JSON.stringify(cfg.body)).toBe(200);
    expect(cfg.body.data.settings).toEqual({
      idleLockSeconds: 300,
      offlineMaxHours: 24,
      requireFullscreen: false,
      emergencyContacts: contacts,
    });
    expect(cfg.body.data.app).toEqual({
      minAppVersion: expect.stringMatching(/^\d+\.\d+\.\d+$/),
      latestAppVersion: expect.stringMatching(/^\d+\.\d+\.\d+$/),
    });
  });
});
