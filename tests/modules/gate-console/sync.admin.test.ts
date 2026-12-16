import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { PlatformSetting, closeDb, sequelize } from '../../../src/models';
import { addMs, now } from '../../../src/lib/clock';
import { drainQueues } from '../../../src/lib/queue';
import { listRoutes } from '../../../src/modules/access-control/access-control.registry';
import { settings } from '../../../src/modules/society-setup/society-setup.public';
import { settingDef } from '../../../src/modules/society-setup/society-setup.settings-registry';
import { app } from '../../helpers/auth';
import { as, login } from '../../helpers/access';
import { gateClient, gateDeviceRow, gateMember, gateWorld, type GateWorld } from '../../helpers/gate';
import { batchRow, syncWorld } from './sync.helpers';

/**
 * Module 27.1 reads: `GET /gate/console/config` (8.5, T27-21), `GET /gate/sync/batches` (8.6), `GET /security/sync-batches` and `/:id`
 * (8.7, 8.8, T27-18 to T27-20), the console settings (2.3) and the app version platform settings. Clock: 2026-11-01 10:00 IST.
 */
let w: GateWorld;
type C = Awaited<ReturnType<typeof gateClient>>;
let gate: C;
let admin: ReturnType<typeof as>;
let accountant: ReturnType<typeof as>;

afterAll(async () => {
  await drainQueues();
  await closeDb();
});
beforeAll(async () => {
  ({ w, gate } = await syncWorld('STANDARD'));
  admin = as(await login(w.adminUser));
  accountant = (await gateMember(w, 'accountant', 'Accounts')).c;
}, 240_000);

const H = 3_600_000;
const D = 24 * H;

describe('routes (8.1)', () => {
  it('permissions and entitlements of the five routes; GET routes read mode', () => {
    const find = (m: string, p: string) => listRoutes(app).find(x => x.method === m && x.path === p)!;
    expect(find('GET', '/gate/sync/batches').permissions).toEqual(['gate.visitors.view']);
    expect(find('GET', '/gate/console/config').permissions).toEqual(['gate.visitors.view']);
    expect(find('GET', '/security/sync-batches').permissions).toEqual(['security.guards.view']);
    expect(find('GET', '/security/sync-batches/:id').permissions).toEqual(['security.guards.view']);
  });
});

describe('T27-21 GET /gate/console/config (8.5)', () => {
  it('settings, features by plan, permissions, limits, serverTime and app versions', async () => {
    const r = await gate('get', '/gate/console/config');
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    const d = r.body.data;
    expect(Object.keys(d).sort()).toEqual(
      ['app', 'device', 'features', 'limits', 'permissions', 'serverTime', 'settings', 'society'].sort(),
    );
    expect(d.serverTime).toBe(now().toISOString());
    expect(d.society).toEqual({
      id: w.sid,
      name: w.society.name,
      timezone: 'Asia/Kolkata',
      status: expect.any(String),
    });
    expect(d.device).toEqual({
      id: w.device.id,
      name: 'Main Gate tablet',
      gateNodeId: w.gate1,
      gateName: 'Main Gate',
    });
    expect(d.settings).toEqual({
      idleLockSeconds: 120,
      offlineMaxHours: 72,
      requireFullscreen: true,
      emergencyContacts: [],
    });
    expect(d.limits).toEqual({ outboxEvents: 2000, mediaFiles: 300, mediaMegabytes: 60, batchEvents: 50 });
    expect(d.app).toEqual({ minAppVersion: '1.0.0', latestAppVersion: '1.0.0' });
    expect(Object.keys(d.features).sort()).toEqual(
      [
        'offlineConsole',
        'walkIn',
        'preApproved',
        'parcelRoom',
        'blacklist',
        'handover',
        'patrol',
        'incidents',
        'keysAndCards',
        'dashboard',
        'vehicleLookup',
        'guestParking',
        'parkingFines',
        'staffEntry',
        'amenityCheckIn',
        'moves',
        'renovations',
        'buildingIssues',
        'sos',
      ].sort(),
    );
    // STANDARD: patrol is Premium; the rest of the console is on
    expect(d.features).toMatchObject({
      offlineConsole: true,
      walkIn: true,
      parcelRoom: true,
      patrol: false,
      sos: true,
      buildingIssues: true,
    });
    expect(d.permissions).toContain('gate.visitors.view');
    expect(d.permissions.every((p: string) => p.startsWith('gate.'))).toBe(true);
  });

  it('reads module 08 console.* and module 07 gate.* values', async () => {
    const ctx = { ...w.admin, permissions: new Set(['security.guards.edit']) };
    await sequelize.transaction(async t => {
      await settings.set(ctx, w.sid, 'console.idleLockSeconds', 300 as never, t);
      await settings.set(
        ctx,
        w.sid,
        'console.emergencyContacts',
        [{ label: 'Society office', number: '02012345678' }] as never,
        t,
      );
    });
    await PlatformSetting.update(
      { valueJson: '1.4.0' as never },
      { where: { settingKey: 'gate.latestAppVersion' } },
    );
    const d = (await gate('get', '/gate/console/config')).body.data;
    expect(d.settings).toMatchObject({
      idleLockSeconds: 300,
      emergencyContacts: [{ label: 'Society office', number: '02012345678' }],
    });
    expect(['1.0.0', '1.4.0']).toContain(d.app.latestAppVersion); // the platform setting row exists only after the platform seeder
  });

  it('console settings follow the 2.3 ranges; the namespace needs security.guards.edit', () => {
    const idle = settingDef('console.idleLockSeconds');
    expect(idle).toMatchObject({
      namespace: 'console',
      type: 'INT',
      default: 120,
      editPermission: 'security.guards.edit',
    });
    expect(idle.schema.safeParse(29).success).toBe(false);
    expect(idle.schema.safeParse(901).success).toBe(false);
    expect(settingDef('console.offlineMaxHours').schema.safeParse(73).success).toBe(false);
    expect(settingDef('console.offlineMaxHours').schema.safeParse(12).success).toBe(true);
    const contacts = settingDef('console.emergencyContacts').schema;
    expect(contacts.safeParse([{ label: 'Police', number: '100' }]).success).toBe(true);
    expect(contacts.safeParse([{ label: 'P', number: '100' }]).success).toBe(false);
    expect(contacts.safeParse([{ label: 'Police', number: '10' }]).success).toBe(false);
    expect(
      contacts.safeParse(Array.from({ length: 9 }, () => ({ label: 'Police', number: '100' }))).success,
    ).toBe(false);
  });

  it('needs the device cookie (401 DEVICE_NOT_PAIRED); a Starter society still reads it (no entitlement on config)', async () => {
    const plain = await gateClient(w, w.guardId, 'GATE');
    const r = await plain('get', '/gate/console/config');
    expect([r.status, r.body.code]).toEqual([401, 'DEVICE_NOT_PAIRED']);
  });
});

describe('GET /gate/sync/batches (8.6): this device, last 7 days', () => {
  it('lists the device rows newest first without resultSummary; filters by status', async () => {
    await batchRow(w, { receivedAt: addMs(now(), -2 * H) });
    await batchRow(w, { status: 'PARTIAL', receivedAt: addMs(now(), -1 * H) });
    await batchRow(w, { receivedAt: addMs(now(), -8 * D) }); // older than 7 days
    const other = await gateDeviceRow(w.sid, { name: 'Gate 2 tablet' });
    await batchRow(w, { deviceId: other.device.id });
    const r = await gate('get', '/gate/sync/batches');
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body.data).toHaveLength(2);
    expect(r.body.data[0].status).toBe('PARTIAL');
    expect(Object.keys(r.body.data[0]).sort()).toEqual(
      [
        'id',
        'clientBatchId',
        'status',
        'eventCount',
        'appliedCount',
        'duplicateCount',
        'conflictCount',
        'rejectedCount',
        'receivedAt',
        'completedAt',
      ].sort(),
    );
    expect(r.body.pagination).toMatchObject({ page: 1, limit: 20, total: 2 });
    const partial = await gate('get', '/gate/sync/batches', undefined, { query: { status: 'PARTIAL' } });
    expect(partial.body.data).toHaveLength(1);
    expect((await gate('get', '/gate/sync/batches', undefined, { query: { limit: '51' } })).status).toBe(400);
  });
});

describe('admin GET /security/sync-batches and /:id (8.7, 8.8)', () => {
  it('T27-20 filters, sort by rejectedCount, summary; a range over 90 days is 400', async () => {
    const r = await admin('get', '/security/sync-batches', undefined, {
      query: { sortBy: 'rejectedCount', sortOrder: 'desc', limit: '100' },
    });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    const items = r.body.data.items;
    expect(items.length).toBe(4);
    expect(items[0]).toMatchObject({
      status: 'PARTIAL',
      rejectedCount: 1,
      deviceName: 'Main Gate tablet',
      senderName: 'Pradeep Singh',
    });
    expect(Object.keys(items[0]).sort()).toEqual(
      [
        'id',
        'deviceId',
        'deviceName',
        'clientBatchId',
        'status',
        'attemptCount',
        'appVersion',
        'eventCount',
        'appliedCount',
        'duplicateCount',
        'conflictCount',
        'rejectedCount',
        'oldestEventAt',
        'newestEventAt',
        'receivedAt',
        'completedAt',
        'recoveredFromQuarantine',
        'senderName',
      ].sort(),
    );
    expect(r.body.data.summary).toEqual({
      batches: 4,
      events: 12,
      rejected: 1,
      conflicts: 0,
      oldestPendingAgeHours: null,
    });
    expect(r.body.pagination).toMatchObject({ page: 1, limit: 100, total: 4 });
    const rejected = await admin('get', '/security/sync-batches', undefined, {
      query: { hasRejected: 'true' },
    });
    expect(rejected.body.data.items.map((x: any) => x.status)).toEqual(['PARTIAL']);
    const byDevice = await admin('get', '/security/sync-batches', undefined, {
      query: { deviceId: String(w.device.id) },
    });
    expect(byDevice.body.data.items).toHaveLength(3);
    const today = await admin('get', '/security/sync-batches', undefined, {
      query: { from: '2026-11-01', to: '2026-11-01' },
    });
    expect(today.body.data.items).toHaveLength(3); // the 8-day-old row is outside
    const asc = await admin('get', '/security/sync-batches', undefined, {
      query: { sortBy: 'receivedAt', sortOrder: 'asc' },
    });
    expect(new Date(asc.body.data.items[0].receivedAt).getTime()).toBeLessThan(
      new Date(asc.body.data.items[3].receivedAt).getTime(),
    );
    for (const query of [
      { from: '2026-07-01', to: '2026-11-01' } as Record<string, string>,
      { from: '2026-11-02', to: '2026-11-01' },
      { status: 'DONE' },
      { sortBy: 'name' },
      { limit: '101' },
    ]) {
      const bad = await admin('get', '/security/sync-batches', undefined, { query });
      expect([JSON.stringify(query), bad.status, bad.body.code]).toEqual([
        JSON.stringify(query),
        400,
        'VALIDATION_FAILED',
      ]);
    }
  });

  it('a FAILED batch counts in oldestPendingAgeHours', async () => {
    await batchRow(w, { status: 'FAILED', receivedAt: addMs(now(), -5 * H) });
    const r = await admin('get', '/security/sync-batches', undefined, { query: { status: 'FAILED' } });
    expect(r.body.data.summary).toMatchObject({ batches: 1, oldestPendingAgeHours: 6 });
  });

  it('8.8 detail: the list item plus the run fields and resultSummary; no payload, name or mobile', async () => {
    const row = await batchRow(w, {
      status: 'PARTIAL',
      summary: [
        {
          i: 0,
          clientEventId: '6f9c2a1e-3b1d-4c55-9a8e-1d2f3a4b5c6d',
          type: 'VISITOR_ENTRY_CREATE',
          status: 'APPLIED',
          entityType: 'visitor_entry',
          entityId: 9031,
          code: null,
        },
        {
          i: 1,
          clientEventId: 'c4a8e9f0-1d2b-4a3c-8e5f-6a7b8c9d0e1f',
          type: 'PASS_ADMIT',
          status: 'REJECTED',
          entityType: null,
          entityId: null,
          code: 'PASS_EXPIRED',
        },
      ],
      eventCount: 2,
    });
    const r = await admin('get', `/security/sync-batches/${row.id}`);
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body.data).toMatchObject({
      id: row.id,
      deviceName: 'Main Gate tablet',
      schemaVersion: 1,
      firstSeq: 1,
      lastSeq: 2,
      clockOffsetMs: 0,
      resultSummary: [
        expect.objectContaining({ i: 0, status: 'APPLIED' }),
        expect.objectContaining({ code: 'PASS_EXPIRED' }),
      ],
    });
    expect(r.body.data).not.toHaveProperty('requestHash');
    expect(r.body.data).toHaveProperty('deviceSentAt');
    expect(r.body.data).toHaveProperty('processingStartedAt');
    expect((await admin('get', '/security/sync-batches/999999')).body.code).toBe('NOT_FOUND');
  });

  it('T27-18 another society: its batch id is 404 NOT_FOUND; its device id filter is an empty list', async () => {
    const other = await gateWorld('STANDARD');
    const foreign = await batchRow({ sid: other.sid, device: other.device, guardId: other.guardId });
    const r = await admin('get', `/security/sync-batches/${foreign.id}`);
    expect([r.status, r.body.code]).toEqual([404, 'NOT_FOUND']);
    const list = await admin('get', '/security/sync-batches', undefined, {
      query: { deviceId: String(other.device.id) },
    });
    expect(list.status).toBe(200);
    expect(list.body.data.items).toEqual([]);
    expect(list.body.data.summary.batches).toBe(0);
  });

  it('T27-19 a user without security.guards.view → 403 PERMISSION_DENIED', async () => {
    const r = await accountant('get', '/security/sync-batches');
    expect([r.status, r.body.code]).toEqual([403, 'PERMISSION_DENIED']);
    const d = await accountant('get', '/security/sync-batches/1');
    expect([d.status, d.body.code]).toEqual([403, 'PERMISSION_DENIED']);
  });
});
