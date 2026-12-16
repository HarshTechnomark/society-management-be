import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  AuditLog,
  GuardDevice,
  OfflineSyncBatch,
  Permission,
  Role,
  RolePermission,
  Society,
  VisitorEntry,
  closeDb,
} from '../../../src/models';
import { addMs, now } from '../../../src/lib/clock';
import { drainQueues } from '../../../src/lib/queue';
import { setKv } from '../../../src/lib/kv';
import { flushAcl } from '../../../src/modules/access-control/access-control.cache';
import { invalidateSociety } from '../../../src/modules/access-control/access-control.public';
import { listRoutes } from '../../../src/modules/access-control/access-control.registry';
import { requestHash } from '../../../src/modules/gate-console/gate-console.batch.service';
import { app, events } from '../../helpers/auth';
import { lifecycleColumns, memberUser } from '../../helpers/access';
import { ceid, gateClient, gcount, notifiedUsers, type GateWorld } from '../../helpers/gate';
import { ago, batchRow, bid, envelope, exitOf, parcel, syncWorld, walkIn, type Ev } from './sync.helpers';

/**
 * Module 27.1 `POST /gate/sync/batch` (spec 27 section 8.3, BR-27-35 to BR-27-41): T27-01 to T27-17 and T27-45, server side. A STANDARD
 * society (patrol is Premium), the guard signed in on the GATE app with the paired-device cookie. Clock: 2026-11-01 10:00 IST.
 */
let w: GateWorld;
type C = Awaited<ReturnType<typeof gateClient>>;
let gate: C;
const send = (body: unknown, c: C = gate) => c('post', '/gate/sync/batch', body);
const audits = (action: string) => AuditLog.count({ where: { action } });

afterAll(async () => {
  await drainQueues();
  await closeDb();
});
beforeAll(async () => {
  ({ w, gate } = await syncWorld('STANDARD'));
}, 240_000);
beforeEach(() => {
  setKv(undefined); // the 30-a-minute device limit runs on the frozen clock
  events.length = 0;
});

describe('route (8.1)', () => {
  it('permission gate.visitors.view, open while SUSPENDED, no Idempotency-Key (clientBatchId plays that role)', () => {
    const r = listRoutes(app).find(x => x.method === 'POST' && x.path === '/gate/sync/batch');
    expect(r).toMatchObject({
      kind: 'society',
      permissions: ['gate.visitors.view'],
      allowWhenSuspended: true,
      idempotent: false,
    });
  });
});

describe('T27-01, T27-02, T27-03 a valid batch, its repeat and a changed body', () => {
  let body: ReturnType<typeof envelope>;
  it('T27-01 3 events → 200 COMPLETED, three APPLIED, one batch row, one audit row, realtime after commit; T27-14 exit of a create in the same batch', async () => {
    const a = walkIn(w);
    body = envelope([a, walkIn(w), exitOf({ targetClientEventId: a.clientEventId as string })]);
    const r = await send(body);
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body.message).toBe('Batch processed');
    const d = r.body.data;
    expect(d).toMatchObject({
      clientBatchId: body.clientBatchId,
      status: 'COMPLETED',
      duplicate: false,
      attemptCount: 1,
      counts: { applied: 3, duplicate: 0, conflict: 0, rejected: 0 },
    });
    expect(Object.keys(d).sort()).toEqual(
      [
        'attemptCount',
        'batchId',
        'clientBatchId',
        'counts',
        'duplicate',
        'results',
        'serverTime',
        'status',
      ].sort(),
    );
    expect(d.results).toHaveLength(3);
    expect(d.results[0]).toEqual({
      i: 0,
      clientEventId: a.clientEventId,
      status: 'APPLIED',
      entityType: 'visitor_entry',
      entityId: expect.any(Number),
      code: null,
      message: null,
    });
    expect(d.results[2]).toMatchObject({ status: 'APPLIED', entityId: d.results[0].entityId });
    expect((await VisitorEntry.findByPk(d.results[0].entityId))!.status).toBe('EXITED');
    expect(await OfflineSyncBatch.count({ where: { societyId: w.sid } })).toBe(1);
    const row = (await OfflineSyncBatch.findByPk(d.batchId))!;
    expect(row).toMatchObject({
      deviceId: w.device.id,
      status: 'COMPLETED',
      eventCount: 3,
      appliedCount: 3,
      firstSeq: 101,
      lastSeq: 103,
      appVersion: '1.4.0',
      clockOffsetMs: -4200,
      createdBy: w.guardId,
      requestHash: requestHash(body.events as never),
    });
    expect(row.completedAt).not.toBeNull();
    expect(row.resultSummary![2]).toEqual({
      i: 2,
      clientEventId: body.events[2]!.clientEventId,
      type: 'VISITOR_ENTRY_EXIT',
      status: 'APPLIED',
      entityType: 'visitor_entry',
      entityId: d.results[0].entityId,
      code: null,
    });
    expect(await audits('gate.sync_batch.received')).toBe(1);
    const log = (await AuditLog.findOne({ where: { action: 'gate.sync_batch.received' } }))!;
    expect(log).toMatchObject({
      entityType: 'offline_sync_batch',
      entityId: String(d.batchId),
      actorUserId: w.guardId,
    });
    expect(log.after).toMatchObject({
      status: 'COMPLETED',
      attemptCount: 1,
      appliedCount: 3,
      rejectedCount: 0,
    });
    const rt = events.filter(e => e.event === 'gate.sync.completed');
    expect(rt).toEqual([
      {
        room: `society:${w.sid}:admin`,
        event: 'gate.sync.completed',
        payload: {
          batchId: d.batchId,
          deviceId: w.device.id,
          status: 'COMPLETED',
          eventCount: 3,
          rejectedCount: 0,
          conflictCount: 0,
        },
      },
    ]);
    // 13.3: the row holds no personal data (no names or mobiles from the payloads)
    const text = JSON.stringify(row.toJSON());
    for (const s of ['Rakesh', 'Riya', '98123', 'Kumar']) expect(text).not.toContain(s);
  });

  it('T27-02 the same batch again → duplicate: true with the stored results, nothing applied twice, no audit row', async () => {
    const entries = await gcount('visitor_entries', w.sid);
    const r = await send(body);
    expect(r.status).toBe(200);
    expect(r.body.data).toMatchObject({
      status: 'COMPLETED',
      duplicate: true,
      attemptCount: 1,
      counts: { applied: 3, duplicate: 0, conflict: 0, rejected: 0 },
    });
    expect(r.body.data.results.map((x: any) => x.status)).toEqual(['APPLIED', 'APPLIED', 'APPLIED']);
    expect(r.body.data.results[0].message).toBeNull();
    expect(await gcount('visitor_entries', w.sid)).toBe(entries);
    expect(await OfflineSyncBatch.count({ where: { societyId: w.sid } })).toBe(1);
    expect(await audits('gate.sync_batch.received')).toBe(1);
    // the envelope fields outside the hash may change on a retry
    const retry = await send({
      ...body,
      deviceSentAt: now().toISOString(),
      clockOffsetMs: 0,
      appVersion: '1.4.1',
    });
    expect(retry.body.data.duplicate).toBe(true);
  });

  it('T27-03 the same clientBatchId with a changed payload → 409 BATCH_PAYLOAD_MISMATCH', async () => {
    const changed = structuredClone(body);
    (changed.events[0]!.payload as Record<string, unknown>).name = 'Someone Else';
    const r = await send(changed);
    expect([r.status, r.body.code]).toEqual([409, 'BATCH_PAYLOAD_MISMATCH']);
  });
});

describe('T27-04, T27-10 in progress, concurrency and stale re-runs (BR-27-35)', () => {
  it('a PROCESSING batch younger than 60 s → 409 BATCH_IN_PROGRESS; from 60 s it runs again with attemptCount + 1', async () => {
    const body = envelope([walkIn(w)]);
    await batchRow(w, {
      status: 'PROCESSING',
      clientBatchId: body.clientBatchId,
      requestHash: requestHash(body.events as never),
      eventCount: 1,
      processingStartedAt: addMs(now(), -59_000),
    });
    const busy = await send(body);
    expect([busy.status, busy.body.code]).toEqual([409, 'BATCH_IN_PROGRESS']);
    await OfflineSyncBatch.update(
      { processingStartedAt: addMs(now(), -61_000) },
      { where: { clientBatchId: body.clientBatchId } },
    );
    const r = await send(body);
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body.data).toMatchObject({ status: 'COMPLETED', duplicate: false, attemptCount: 2 });
    expect(
      (await OfflineSyncBatch.findOne({ where: { clientBatchId: body.clientBatchId } }))!.updatedBy,
    ).toBe(w.guardId);
  });

  it('T27-04 the same batch from two requests at once → one 200, one 409 BATCH_IN_PROGRESS', async () => {
    const body = envelope(Array.from({ length: 6 }, () => walkIn(w)));
    const [a, b] = await Promise.all([send(body), send(body)]);
    expect([a.status, b.status].sort()).toEqual([200, 409]);
    expect([a, b].find(x => x.status === 409)!.body.code).toBe('BATCH_IN_PROGRESS');
    expect(await OfflineSyncBatch.count({ where: { clientBatchId: body.clientBatchId } })).toBe(1);
  });
});

describe('T27-08, T27-09, T27-14 rejected items (BR-27-36, BR-27-39, BR-27-41)', () => {
  it('T27-08 one rejected item → PARTIAL, the others applied, rejectedCount 1, gate.sync_rejected after commit; T27-14 its exit is TARGET_REJECTED', async () => {
    const bad = walkIn(w, {}, { unitIds: [987654] });
    const body = envelope([
      walkIn(w),
      bad,
      exitOf({ targetClientEventId: bad.clientEventId as string }),
      parcel(w),
    ]);
    const r = await send(body);
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    const d = r.body.data;
    expect(d).toMatchObject({
      status: 'PARTIAL',
      counts: { applied: 2, duplicate: 0, conflict: 0, rejected: 2 },
    });
    expect(d.results.map((x: any) => x.status)).toEqual(['APPLIED', 'REJECTED', 'REJECTED', 'APPLIED']);
    expect(d.results[1]).toMatchObject({ entityId: null, code: expect.stringMatching(/^[A-Z_]+$/) });
    expect(d.results[1].code).not.toBe('TARGET_REJECTED');
    expect(d.results[2]).toMatchObject({ code: 'TARGET_REJECTED', message: expect.any(String) });
    expect(d.results[3]).toMatchObject({ entityType: 'delivery', entityId: expect.any(Number) });
    const row = (await OfflineSyncBatch.findByPk(d.batchId))!;
    expect(row).toMatchObject({ status: 'PARTIAL', rejectedCount: 2, appliedCount: 2 });
    expect(await notifiedUsers('gate.sync_rejected')).toContain(w.adminId);
    expect(await notifiedUsers('gate.sync_rejected')).not.toContain(w.guardId);
    // a later batch acting on the rejected create is TARGET_REJECTED too (BR-27-23)
    const later = await send(envelope([exitOf({ targetClientEventId: bad.clientEventId as string })]));
    expect(later.body.data.results[0]).toMatchObject({ status: 'REJECTED', code: 'TARGET_REJECTED' });
    expect(later.body.data.status).toBe('FAILED');
  });

  it('T27-09 all items rejected → FAILED; the same batch again runs again with attemptCount 2', async () => {
    const body = envelope([walkIn(w, {}, { unitIds: [987655] }), walkIn(w, {}, { unitIds: [987656] })]);
    const r = await send(body);
    expect(r.body.data).toMatchObject({ status: 'FAILED', attemptCount: 1, counts: { rejected: 2 } });
    const again = await send(body);
    expect(again.body.data).toMatchObject({ status: 'FAILED', attemptCount: 2, duplicate: false });
    const row = (await OfflineSyncBatch.findOne({ where: { clientBatchId: body.clientBatchId } }))!;
    expect(row).toMatchObject({ status: 'FAILED', attemptCount: 2, rejectedCount: 2 });
    expect(
      await AuditLog.count({ where: { action: 'gate.sync_batch.received', entityId: String(row.id) } }),
    ).toBe(2);
  });

  it('an event older than 72 hours is REJECTED OFFLINE_EVENT_TOO_OLD (module 17 code returned unchanged)', async () => {
    const r = await send(envelope([walkIn(w, { deviceRecordedAt: ago(73 * 60) })]));
    expect(r.body.data.results[0]).toMatchObject({ status: 'REJECTED', code: 'OFFLINE_EVENT_TOO_OLD' });
  });
});

describe('T27-11, T27-12 entitlement and permission per item (8.9)', () => {
  it('T27-11 PATROL_SCAN on a STANDARD plan → REJECTED FEATURE_NOT_IN_PLAN; the others still run', async () => {
    const scan = {
      clientEventId: ceid(),
      type: 'PATROL_SCAN',
      deviceRecordedAt: ago(5),
      payload: { roundId: 1, scanToken: 'x'.repeat(32) },
    };
    const r = await send(envelope([scan, parcel(w)]));
    expect(r.body.data.results[0]).toMatchObject({ status: 'REJECTED', code: 'FEATURE_NOT_IN_PLAN' });
    expect(r.body.data.results[1].status).toBe('APPLIED');
    expect(r.body.data.status).toBe('PARTIAL');
  });

  it('T27-12 a guard without gate.deliveries.create → DELIVERY_RECEIVE REJECTED PERMISSION_DENIED', async () => {
    const perm = (await Permission.findOne({ where: { key: 'gate.deliveries.create' } }))!;
    const role = (await Role.findOne({ where: { societyId: w.sid, key: 'guard' } }))!;
    await RolePermission.destroy({ where: { roleId: role.id!, permissionId: perm.id! } });
    await flushAcl();
    try {
      const r = await send(envelope([parcel(w), walkIn(w)]));
      expect(r.body.data.results[0]).toMatchObject({ status: 'REJECTED', code: 'PERMISSION_DENIED' });
      expect(r.body.data.results[1].status).toBe('APPLIED');
    } finally {
      await RolePermission.create({ societyId: w.sid, roleId: role.id!, permissionId: perm.id! } as never);
      await flushAcl();
    }
  });
});

describe('T27-13 relief attribution (BR-27-37)', () => {
  it('a colleague with a PIN on this device → APPLIED as that guard with relayedBy; one without a PIN or not a guard → ACTOR_NOT_ALLOWED', async () => {
    const relief = await memberUser(w.society, 'guard', { name: 'Relief Guard' });
    const noPin = await memberUser(w.society, 'guard', { name: 'Other Guard' });
    const device = (await GuardDevice.findByPk(w.device.id))!;
    device.guardPins = [
      ...device.guardPins,
      { userId: relief.id, pinHash: 'x', setAt: now().toISOString(), failedCount: 0, lockedUntil: null },
      { userId: w.adminId, pinHash: 'x', setAt: now().toISOString(), failedCount: 0, lockedUntil: null },
    ] as never;
    device.changed('guardPins', true);
    await device.save();
    const ok = walkIn(w, { recordedByUserId: relief.id });
    const r = await send(
      envelope([
        ok,
        walkIn(w, { recordedByUserId: noPin.id }),
        walkIn(w, { recordedByUserId: w.adminId }), // has a PIN entry but is not a guard
        walkIn(w, { recordedByUserId: w.guardId }), // the session user: no relief
      ]),
    );
    expect(r.body.data.results.map((x: any) => [x.status, x.code])).toEqual([
      ['APPLIED', null],
      ['REJECTED', 'ACTOR_NOT_ALLOWED'],
      ['REJECTED', 'ACTOR_NOT_ALLOWED'],
      ['APPLIED', null],
    ]);
    const entry = (await VisitorEntry.findByPk(r.body.data.results[0].entityId))!;
    expect(entry.createdBy).toBe(relief.id);
    const log = (await AuditLog.findOne({
      where: { entityType: 'visitor_entry', entityId: String(entry.id), actorUserId: relief.id },
    }))!;
    expect(log.after).toMatchObject({ relayedBy: w.guardId });
    // the batch row and its audit stay with the session user
    expect((await OfflineSyncBatch.findByPk(r.body.data.batchId))!.createdBy).toBe(w.guardId);
  });
});

describe('D19 photo rule for batch items (BR-17-24, BR-27-54)', () => {
  it('a Guest walk-in recorded 30 s ago without a photo → APPLIED through the batch; the online route still answers 422 PHOTO_REQUIRED', async () => {
    const quick = walkIn(w, { deviceRecordedAt: ago(0.5) }, { visitorType: 'GUEST' });
    const r = await send(envelope([quick]));
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body.data.results[0]).toMatchObject({
      status: 'APPLIED',
      entityType: 'visitor_entry',
      code: null,
    });
    const entry = (await VisitorEntry.findByPk(r.body.data.results[0].entityId))!;
    expect(entry.photoFileId).toBeNull();
    // only the photo rule changes: the stored flag still follows the 2-minute age rule
    expect(entry.offlineCaptured).toBe(false);

    const { clientEventId: _c, type: _t, deviceRecordedAt: _d, payload } = walkIn(w) as Ev & { payload: Ev };
    const online = await gate(
      'post',
      '/gate/visitors/entries',
      { ...payload, clientEventId: ceid(), deviceRecordedAt: ago(0.5) },
      { headers: { 'Idempotency-Key': ceid() } },
    );
    expect(online.status, JSON.stringify(online.body)).toBe(422);
    expect(online.body.code).toBe('PHOTO_REQUIRED');
  });
});

describe('dev upload rules for the gate purposes (module 01 section 8, until the module 01 file service exists)', () => {
  const up = (type: string, body: Buffer, purpose: string) =>
    gate(
      'post',
      `/dev/files?societyId=${w.sid}&ownerUserId=${w.guardId}&name=photo&purpose=${purpose}`,
      body,
      {
        headers: { 'Content-Type': type },
      },
    );
  it('VISITOR_PHOTO: JPEG or WebP up to 2 MB; SECURITY_EVIDENCE: JPEG, PNG or WebP up to 5 MB; the photo links through the batch', async () => {
    const jpeg = await up('image/jpeg', Buffer.from('\xff\xd8\xff'), 'VISITOR_PHOTO');
    expect(jpeg.status, JSON.stringify(jpeg.body)).toBe(201);
    expect((await up('image/webp', Buffer.from('RIFFxxxxWEBP'), 'VISITOR_PHOTO')).status).toBe(201);
    const png = await up('image/png', Buffer.from('png'), 'VISITOR_PHOTO');
    expect([png.status, png.body.code]).toEqual([400, 'FILE_TYPE_NOT_ALLOWED']);
    const big = await up('image/jpeg', Buffer.alloc(2 * 1024 * 1024 + 1), 'VISITOR_PHOTO');
    expect([big.status, big.body.code]).toEqual([400, 'FILE_TOO_LARGE']);
    expect((await up('image/png', Buffer.from('png'), 'SECURITY_EVIDENCE')).status).toBe(201);
    const gif = await up('image/gif', Buffer.from('GIF'), 'SECURITY_EVIDENCE');
    expect([gif.status, gif.body.code]).toEqual([400, 'FILE_TYPE_NOT_ALLOWED']);
    const huge = await up('image/png', Buffer.alloc(5 * 1024 * 1024 + 1), 'SECURITY_EVIDENCE');
    expect([huge.status, huge.body.code]).toEqual([400, 'FILE_TOO_LARGE']);

    const fileId = jpeg.body.data.fileId as number;
    const r = await send(envelope([walkIn(w, { deviceRecordedAt: ago(0.5) }, { photoFileId: fileId })]));
    expect(r.body.data.results[0], JSON.stringify(r.body)).toMatchObject({ status: 'APPLIED' });
    expect((await VisitorEntry.findByPk(r.body.data.results[0].entityId))!.photoFileId).toBe(fileId);
  });
});

describe('T27-05, T27-06, T27-07 envelope validation (BR-27-38): no batch row', () => {
  it('0 or 51 events, a body over 512 KB, a payload over 16 KB, unknown keys → 400 VALIDATION_FAILED', async () => {
    const before = await OfflineSyncBatch.count();
    const big = 'x'.repeat(15_000);
    const cases = [
      envelope([]),
      envelope(Array.from({ length: 51 }, () => walkIn(w))),
      envelope(Array.from({ length: 40 }, () => walkIn(w, {}, { purpose: big }))),
      envelope([walkIn(w, {}, { purpose: 'y'.repeat(17_000) })]),
      { ...envelope([walkIn(w)]), extra: 1 },
      envelope([{ ...walkIn(w), extra: 1 }]),
      envelope([walkIn(w)], { schemaVersion: 2 }),
      envelope([walkIn(w)], { appVersion: '1.4' }),
      envelope([walkIn(w)], { deviceSentAt: '2026-11-01T04:30:00Z' }), // no milliseconds
      envelope([walkIn(w)], { clockOffsetMs: 86_400_001 }),
    ];
    for (const [k, body] of cases.entries()) {
      const r = await send(body);
      expect([k, r.status, r.body.code]).toEqual([k, 400, 'VALIDATION_FAILED']);
    }
    expect(await OfflineSyncBatch.count()).toBe(before);
  });

  it('T27-06 non-increasing seq → 422 BATCH_ORDER_INVALID; duplicate clientEventId and uppercase UUIDs → 400', async () => {
    const before = await OfflineSyncBatch.count();
    const order = await send(envelope([walkIn(w, { seq: 5 }), walkIn(w, { seq: 5 })]));
    expect([order.status, order.body.code]).toEqual([422, 'BATCH_ORDER_INVALID']);
    const down = await send(envelope([walkIn(w, { seq: 9 }), walkIn(w, { seq: 3 })]));
    expect(down.body.code).toBe('BATCH_ORDER_INVALID');
    const a = walkIn(w);
    const dup = await send(envelope([a, { ...walkIn(w), clientEventId: a.clientEventId }]));
    expect([dup.status, dup.body.code]).toEqual([400, 'VALIDATION_FAILED']);
    const upper = await send(
      envelope([walkIn(w)], { clientBatchId: bid().toUpperCase().replace(/1/g, 'A') }),
    );
    expect(upper.status).toBe(400);
    const upperEvent = await send(
      envelope([walkIn(w, { clientEventId: 'AAAAAAAA-0000-4000-8000-000000000001' })]),
    );
    expect(upperEvent.status).toBe(400);
    expect(await OfflineSyncBatch.count()).toBe(before);
  });

  it('T27-07 deviceRecordedAt 10 minutes in the future, deviceSentAt in the future, an unknown event type → 400', async () => {
    const future = addMs(now(), 10 * 60_000).toISOString();
    expect((await send(envelope([walkIn(w, { deviceRecordedAt: future })]))).status).toBe(400);
    expect((await send(envelope([walkIn(w)], { deviceSentAt: future }))).status).toBe(400);
    expect((await send(envelope([walkIn(w, { type: 'STAFF_ENTRY' })]))).status).toBe(400);
    // 4 minutes ahead is accepted (5-minute rule)
    const soon = addMs(now(), 4 * 60_000).toISOString();
    expect((await send(envelope([walkIn(w, { deviceRecordedAt: soon })]))).status).toBe(200);
  });
});

describe('clock offset notification (section 10)', () => {
  it('clockOffsetMs above 10 minutes → gate.device_clock_wrong to security.guards.edit holders', async () => {
    const r = await send(envelope([parcel(w)], { clockOffsetMs: 40 * 60_000 }));
    expect(r.status).toBe(200);
    expect(await notifiedUsers('gate.device_clock_wrong')).toContain(w.adminId);
  });
});

describe('T27-16, T27-17, T27-45 device, society state and rate limit', () => {
  it('T27-16 no device cookie → 401 DEVICE_NOT_PAIRED; a revoked device → 401 DEVICE_REVOKED', async () => {
    const plain = await gateClient(w, w.guardId, 'GATE');
    const r = await send(envelope([parcel(w)]), plain);
    expect([r.status, r.body.code]).toEqual([401, 'DEVICE_NOT_PAIRED']);
    await GuardDevice.update({ status: 'REVOKED', revokedAt: now() }, { where: { id: w.device.id } });
    try {
      const revoked = await send(envelope([parcel(w)]));
      expect([revoked.status, revoked.body.code]).toEqual([401, 'DEVICE_REVOKED']);
    } finally {
      await GuardDevice.update({ status: 'ACTIVE', revokedAt: null }, { where: { id: w.device.id } });
    }
  });

  it('T27-17 a SUSPENDED society is processed normally; T27-16 a CLOSED one is 423 SOCIETY_CLOSED with no row', async () => {
    const setStatus = async (status: 'ACTIVE' | 'SUSPENDED' | 'CLOSED') => {
      await Society.update(lifecycleColumns(status) as never, { where: { id: w.sid } });
      await invalidateSociety(w.sid);
    };
    await setStatus('SUSPENDED');
    try {
      const r = await send(envelope([walkIn(w)]));
      expect(r.status, JSON.stringify(r.body)).toBe(200);
      expect(r.body.data.status).toBe('COMPLETED');
      await setStatus('CLOSED');
      const before = await OfflineSyncBatch.count();
      const closed = await send(envelope([walkIn(w)]));
      expect([closed.status, closed.body.code]).toEqual([423, 'SOCIETY_CLOSED']);
      expect(await OfflineSyncBatch.count()).toBe(before);
    } finally {
      await setStatus('ACTIVE');
    }
  });

  it('T27-45 the 31st batch call in a minute from one device → 429 RATE_LIMITED', async () => {
    for (let i = 0; i < 30; i += 1) expect((await send({})).status).toBe(400);
    const r = await send({});
    expect([r.status, r.body.code]).toEqual([429, 'RATE_LIMITED']);
  });
});

describe('T27-15 plan', () => {
  it('a Starter society → 402 FEATURE_NOT_IN_PLAN', async () => {
    const { w: s, gate: g } = await syncWorld('STARTER');
    const r = await send(envelope([walkIn(s)]), g);
    expect([r.status, r.body.code]).toEqual([402, 'FEATURE_NOT_IN_PLAN']);
    expect(await OfflineSyncBatch.count()).toBe(0);
  });
});
