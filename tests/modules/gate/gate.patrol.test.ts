import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  AuditLog,
  PatrolCheckpoint,
  PatrolRound,
  PatrolScan,
  SecurityIncident,
  closeDb,
  sequelize,
} from '../../../src/models';
import { advance, now } from '../../../src/lib/clock';
import { call, type Cookies } from '../../helpers/auth';
import { as, idem, login, makeSociety, resetLogins } from '../../helpers/access';
import { ceid, gateFile, gateWorld, notifiedUsers, resetGate, type GateWorld } from '../../helpers/gate';
import { applyGateEvent } from '../../../src/modules/gate/gate.events';
import { runPatrolClose, runPatrolSchedule } from '../../../src/modules/gate/gate.patrol.jobs';

/**
 * Part 17.1 patrol over HTTP (8.6; BR-17-46 to 50; T17-21, T17-22, T17-23, T17-32, T17-34). One Premium world for the file; the clock starts at
 * 2026-11-01 10:00 IST. Plan `day-round` (ordered) starts at 10:30 and 14:00 with a 30-minute window over the first 8 checkpoints.
 */
afterAll(closeDb);
let w: GateWorld;
let admin: ReturnType<typeof as>;
let guard: Cookies;
const MIN = 60_000;
const cps: { id: number; scanToken: string; version: number; name: string }[] = [];
let planVersion = 0;
let round1 = 0;
let round2 = 0;
const LAT = 18.5204;
const LNG = 73.8567;

/** New sign-ins after a clock jump (access tokens are short-lived). */
async function signIn(fresh = true) {
  if (fresh) resetLogins(); // the first sign-in reuses gateWorld's cached admin login (a second TOTP in the same step is refused)
  admin = as(await login(w.adminUser));
  guard = { ...(await login(w.guardUser, { app: 'GATE' })), sa_gate_device: w.deviceToken };
}
const gate = (method: 'get' | 'post', path: string, body?: unknown, headers?: Record<string, string>) =>
  call(method, path, method === 'get' ? undefined : body, { app: 'GATE', cookies: guard, headers });
const scan = (roundId: number, cp: number, extra: Record<string, unknown> = {}) =>
  gate('post', '/gate/patrol/scans', {
    clientEventId: ceid(),
    roundId,
    method: 'QR',
    token: cps[cp]!.scanToken,
    scannedAt: now().toISOString(),
    ...extra,
  });

beforeAll(async () => {
  await resetGate();
  w = await gateWorld('PREMIUM');
  await signIn(false);
}, 120_000);

describe('17.1 checkpoints and plans (8.6.2, 8.6.3, BR-17-46)', () => {
  it('create returns qrUrl; name and NFC clashes 409; bad location 422; list, stale PATCH, rotate token', async () => {
    for (let i = 0; i < 10; i++) {
      const r = await admin(
        'post',
        '/security/patrol-checkpoints',
        {
          locationNodeId: i % 2 ? w.gate2 : w.gate1,
          name: `Checkpoint ${i + 1}`,
          sortOrder: i,
          ...(i === 0 ? { latitude: LAT, longitude: LNG, radiusMeters: 50 } : {}),
          ...(i === 6 ? { nfcUid: 'a1b2c3d4' } : {}),
        },
        { headers: idem() },
      );
      expect(r.status, JSON.stringify(r.body)).toBe(201);
      cps.push(r.body.data);
    }
    expect(cps[0]).toMatchObject({
      latitude: LAT,
      longitude: LNG,
      radiusMeters: 50,
      status: 'ACTIVE',
      locationName: 'Main Gate',
      qrUrl: `https://gate.societyapp.in/cp/${cps[0]!.scanToken}`,
    });
    expect(cps[0]!.scanToken).toMatch(/^[A-Za-z0-9]{16}$/);
    expect(cps[6]).toMatchObject({ nfcUid: 'A1B2C3D4' });

    const dupName = await admin(
      'post',
      '/security/patrol-checkpoints',
      { locationNodeId: w.gate1, name: 'Checkpoint 1' },
      { headers: idem() },
    );
    expect([dupName.status, dupName.body.code]).toEqual([409, 'CHECKPOINT_NAME_TAKEN']);
    const dupNfc = await admin(
      'post',
      '/security/patrol-checkpoints',
      { locationNodeId: w.gate1, name: 'Other', nfcUid: 'A1B2C3D4' },
      { headers: idem() },
    );
    expect([dupNfc.status, dupNfc.body.code]).toEqual([409, 'NFC_TAG_IN_USE']);
    const badNode = await admin(
      'post',
      '/security/patrol-checkpoints',
      { locationNodeId: 999999, name: 'Nowhere' },
      { headers: idem() },
    );
    expect([badNode.status, badNode.body.code]).toEqual([422, 'LOCATION_INVALID']);
    const oneCoord = await admin(
      'post',
      '/security/patrol-checkpoints',
      { locationNodeId: w.gate1, name: 'Half', latitude: LAT },
      { headers: idem() },
    );
    expect(oneCoord.status).toBe(400);

    const list = await admin('get', '/security/patrol-checkpoints', undefined, {
      query: { q: 'Checkpoint 1' },
    });
    expect(list.status).toBe(200);
    expect(list.body.data.map((c: { name: string }) => c.name).sort()).toEqual([
      'Checkpoint 1',
      'Checkpoint 10',
    ]);
    expect(list.body.pagination.total).toBe(2);

    const stale = await admin('patch', `/security/patrol-checkpoints/${cps[1]!.id}`, {
      instructions: 'Check the lock',
      version: 9,
    });
    expect([stale.status, stale.body.code]).toEqual([409, 'STALE_VERSION']);
    const edit = await admin('patch', `/security/patrol-checkpoints/${cps[1]!.id}`, {
      instructions: 'Check the lock',
      version: cps[1]!.version,
    });
    expect(edit.status, JSON.stringify(edit.body)).toBe(200);
    expect(edit.body.data).toMatchObject({ instructions: 'Check the lock', version: 2 });
    const clash = await admin('patch', `/security/patrol-checkpoints/${cps[1]!.id}`, {
      name: 'Checkpoint 3',
      version: 2,
    });
    expect([clash.status, clash.body.code]).toEqual([409, 'CHECKPOINT_NAME_TAKEN']);
    const rot = await admin('post', `/security/patrol-checkpoints/${cps[1]!.id}/rotate-token`, {
      version: 2,
    });
    expect(rot.status).toBe(200);
    expect(rot.body.data.scanToken).not.toBe(cps[1]!.scanToken);
    expect(rot.body.data.tokenRotatedAt).toBeTruthy();
    expect(rot.body.data.qrUrl).toContain(rot.body.data.scanToken);
    cps[1] = rot.body.data;
    expect(await AuditLog.count({ where: { action: 'gate.patrol_checkpoint.created' } })).toBe(10);
    expect(await AuditLog.count({ where: { action: 'gate.patrol_checkpoint.token_rotated' } })).toBe(1);
  });

  it('plans: window overlap 422, inactive checkpoint 422, reserved key 400, save, stale 409; archive in use 409', async () => {
    const empty = await admin('get', '/security/patrol-plans');
    expect(empty.body.data).toEqual({ plans: [], version: 0 });
    const plan = {
      key: 'day-round',
      name: 'Day round',
      startTimes: ['10:30', '14:00'],
      windowMinutes: 30,
      checkpointIds: cps.slice(0, 8).map(c => c.id),
      ordered: true,
    };
    const overlap = await admin('put', '/security/patrol-plans', {
      plans: [{ ...plan, startTimes: ['10:30', '11:00'], windowMinutes: 40 }],
      version: 0,
    });
    expect([overlap.status, overlap.body.code]).toEqual([422, 'PATROL_WINDOW_OVERLAP']);
    const inactive = await admin('put', '/security/patrol-plans', {
      plans: [{ ...plan, checkpointIds: [cps[0]!.id, 999999] }],
      version: 0,
    });
    expect([inactive.status, inactive.body.code]).toEqual([422, 'CHECKPOINT_NOT_ACTIVE']);
    const reserved = await admin('put', '/security/patrol-plans', {
      plans: [{ ...plan, key: 'adhoc' }],
      version: 0,
    });
    expect(reserved.status).toBe(400);
    const saved = await admin('put', '/security/patrol-plans', { plans: [plan], version: 0 });
    expect(saved.status, JSON.stringify(saved.body)).toBe(200);
    expect(saved.body.data.plans[0]).toMatchObject({ key: 'day-round', ordered: true, active: true });
    planVersion = saved.body.data.version;
    expect(planVersion).toBeGreaterThan(0);
    const stale = await admin('put', '/security/patrol-plans', { plans: [], version: 0 });
    expect([stale.status, stale.body.code]).toEqual([409, 'STALE_VERSION']);
    expect((await admin('get', '/security/patrol-plans')).body.data.version).toBe(planVersion);
    expect(await AuditLog.count({ where: { action: 'gate.patrol_plan.updated' } })).toBe(1);

    const inUse = await admin('post', `/security/patrol-checkpoints/${cps[0]!.id}/archive`, {
      version: cps[0]!.version,
    });
    expect([inUse.status, inUse.body.code]).toEqual([409, 'CHECKPOINT_IN_USE']);
    const arch = await admin('post', `/security/patrol-checkpoints/${cps[9]!.id}/archive`, {
      version: cps[9]!.version,
    });
    expect(arch.status).toBe(200);
    expect(arch.body.data).toMatchObject({ status: 'ARCHIVED' });
    const again = await admin('post', `/security/patrol-checkpoints/${cps[9]!.id}/archive`, {
      version: arch.body.data.version,
    });
    expect([again.status, again.body.code]).toEqual([409, 'INVALID_STATE']);
    // the name of an archived checkpoint is free again
    const reuse = await admin(
      'post',
      '/security/patrol-checkpoints',
      { locationNodeId: w.gate1, name: 'Checkpoint 10' },
      { headers: idem() },
    );
    expect(reuse.status).toBe(201);
  });

  it('BR-17-47 patrol-schedule creates the rounds of the next 24 hours once', async () => {
    expect(await runPatrolSchedule()).toBe(2); // 10:30 and 14:00 today (tomorrow 10:30 is more than 24 hours ahead)
    expect(await runPatrolSchedule()).toBe(0);
    const rows = await PatrolRound.findAll({
      where: { societyId: w.sid },
      order: [['scheduledStart', 'ASC']],
    });
    expect(rows.map(r => [r.planKey, r.status, r.expectedCount, r.ordered])).toEqual([
      ['day-round', 'SCHEDULED', 8, true],
      ['day-round', 'SCHEDULED', 8, true],
    ]);
    round1 = rows[0]!.id;
    round2 = rows[1]!.id;
  });
});

describe('17.1 gate patrol (8.6.1, BR-17-48 to 50)', () => {
  it('gate list, start before the window 409, start in the window', async () => {
    const list = await gate('get', '/gate/patrol/rounds');
    expect(list.status, JSON.stringify(list.body)).toBe(200);
    expect(list.body.data).toHaveLength(2);
    expect(list.body.data[0].checkpoints).toHaveLength(8);
    expect(list.body.data[0].checkpoints[1]).toMatchObject({
      id: cps[1]!.id,
      name: 'Checkpoint 2',
      sortOrder: 1,
      scanned: false,
      valid: false,
    });
    const early = await gate('post', `/gate/patrol/rounds/${round1}/start`, {});
    expect([early.status, early.body.code]).toEqual([409, 'ROUND_CLOSED']);
    advance(35 * MIN); // 10:35 IST
    await signIn();
    const start = await gate('post', `/gate/patrol/rounds/${round1}/start`, { clientEventId: ceid() });
    expect(start.status, JSON.stringify(start.body)).toBe(200);
    expect(start.body.data).toMatchObject({ status: 'IN_PROGRESS', startedByName: 'Pradeep Singh' });
    expect(await AuditLog.count({ where: { action: 'gate.patrol_round.started' } })).toBe(1);
    const twice = await gate('post', `/gate/patrol/rounds/${round1}/start`, {});
    expect(twice.status).toBe(409);
  });

  it('T17-22 scans: 120 m away is stored invalid TOO_FAR; not in round 422; unknown or archived token 422; duplicates; incident; photo', async () => {
    const far = await scan(round1, 0, { latitude: LAT + 0.00108, longitude: LNG, accuracyMeters: 10 });
    expect(far.status, JSON.stringify(far.body)).toBe(201);
    expect(far.body.data.scan).toMatchObject({
      checkpointId: cps[0]!.id,
      isValid: false,
      invalidReason: 'TOO_FAR',
    });
    expect(far.body.data.scan.distanceMeters).toBeGreaterThanOrEqual(115);
    expect(far.body.data.scan.distanceMeters).toBeLessThanOrEqual(125);
    expect(far.body.data.round).toMatchObject({ status: 'IN_PROGRESS', validScanCount: 0, expectedCount: 8 });

    const firstEvent = ceid();
    const s1 = await scan(round1, 1, { clientEventId: firstEvent });
    expect(s1.status).toBe(201);
    expect(s1.body.data.scan).toMatchObject({ isValid: true, outOfOrder: true }); // checkpoint 1 has no valid scan (ordered plan)
    const dup = await scan(round1, 1);
    expect(dup.status).toBe(200);
    expect(dup.body.data).toMatchObject({ duplicate: true, scan: { id: s1.body.data.scan.id } });
    const replay = await scan(round1, 1, { clientEventId: firstEvent });
    expect([replay.status, replay.body.data?.scan.id]).toEqual([200, s1.body.data.scan.id]);
    const conflict = await scan(round1, 1, { clientEventId: firstEvent, observation: 'DOOR_OPEN' });
    expect([conflict.status, conflict.body.code]).toEqual([409, 'CLIENT_EVENT_CONFLICT']);

    // device clock 10 minutes slow: the receive time is used (inside the window, so still valid)
    const skew = await scan(round1, 2, { scannedAt: new Date(now().getTime() - 10 * MIN).toISOString() });
    expect(skew.body.data.scan).toMatchObject({ isValid: true, invalidReason: null });
    const leak = await scan(round1, 3, {
      observation: 'WATER_LEAK',
      note: 'Pipe dripping',
      createIncident: true,
    });
    expect(leak.status, JSON.stringify(leak.body)).toBe(201);
    expect(leak.body.data.incidentId).toBeTruthy();
    expect(await SecurityIncident.findByPk(leak.body.data.incidentId)).toMatchObject({
      source: 'PATROL',
      severity: 'MEDIUM',
      locationNodeId: w.gate2,
    });
    const photo = await scan(round1, 4, { photoFileId: gateFile(w.sid, w.guardId, 'SECURITY_EVIDENCE') });
    expect(photo.status, JSON.stringify(photo.body)).toBe(201);
    const nfc = await gate('post', '/gate/patrol/scans', {
      clientEventId: ceid(),
      roundId: round1,
      method: 'NFC',
      token: 'a1b2c3d4',
      scannedAt: now().toISOString(),
    });
    expect(nfc.status, JSON.stringify(nfc.body)).toBe(201);
    expect(nfc.body.data.scan.checkpointId).toBe(cps[6]!.id);
    const s5 = await scan(round1, 5);
    expect(s5.body.data.round).toMatchObject({ status: 'IN_PROGRESS', validScanCount: 6, expectedCount: 8 });

    const notIn = await scan(round1, 8);
    expect([notIn.status, notIn.body.code]).toEqual([422, 'CHECKPOINT_NOT_IN_ROUND']);
    const archived = await scan(round1, 9);
    expect([archived.status, archived.body.code]).toEqual([422, 'CHECKPOINT_TOKEN_INVALID']);
    const unknown = await gate('post', '/gate/patrol/scans', {
      clientEventId: ceid(),
      roundId: round1,
      method: 'QR',
      token: 'ZZZZZZZZZZZZZZZZ',
      scannedAt: now().toISOString(),
    });
    expect([unknown.status, unknown.body.code]).toEqual([422, 'CHECKPOINT_TOKEN_INVALID']);
    const noRound = await scan(999999, 7);
    expect([noRound.status, noRound.body.code]).toEqual([404, 'ROUND_NOT_FOUND']);
    expect((await scan(round1, 7, { observation: 'OTHER' })).status).toBe(400); // note required
    expect((await scan(round1, 7, { createIncident: true })).status).toBe(400); // ALL_OK cannot create an incident
    expect((await scan(round1, 7, { latitude: LAT })).status).toBe(400); // both or neither
    expect(
      (await scan(round1, 7, { scannedAt: new Date(now().getTime() + 6 * MIN).toISOString() })).status,
    ).toBe(400);
    expect(await PatrolScan.count({ where: { roundId: round1 } })).toBe(7);
    expect(await AuditLog.count({ where: { action: 'gate.patrol_scan.recorded' } })).toBe(7);
  });

  it('T17-21 the window closes with 6 of 8 valid scans: PARTIAL, 2 missed ids, gate.patrol_round_missed; later scans 409', async () => {
    advance(30 * MIN); // 11:05 IST, the 10:30 window ended at 11:00
    await signIn();
    expect(await runPatrolClose()).toBe(1);
    const r = await PatrolRound.findByPk(round1);
    expect(r).toMatchObject({ status: 'PARTIAL', validScanCount: 6, scannedCount: 7 });
    expect(r!.missedCheckpointIds!.sort()).toEqual([cps[0]!.id, cps[7]!.id].sort());
    expect(r!.closedAt).not.toBeNull();
    expect(await notifiedUsers('gate.patrol_round_missed')).toContain(w.adminId);
    expect(await AuditLog.count({ where: { action: 'gate.patrol_round.closed' } })).toBe(1);
    expect(await runPatrolClose()).toBe(0);
    const late = await scan(round1, 7);
    expect([late.status, late.body.code]).toEqual([409, 'ROUND_CLOSED']);
    const restart = await gate('post', `/gate/patrol/rounds/${round1}/start`, {});
    expect([restart.status, restart.body.code]).toEqual([409, 'ROUND_CLOSED']);
  });

  it('8.6.4 admin rounds: data.items with data.compliance; detail with scans; 404; range over 31 days 400', async () => {
    const list = await admin('get', '/security/patrol-rounds');
    expect(list.status, JSON.stringify(list.body)).toBe(200);
    expect(list.body.data.items.map((x: { id: number }) => x.id)).toEqual([round2, round1]);
    expect(list.body.data.compliance).toEqual({
      rounds: 1,
      completed: 0,
      partial: 1,
      missed: 0,
      scanPct: 75,
    });
    expect(list.body.pagination.total).toBe(2);
    const partial = await admin('get', '/security/patrol-rounds', undefined, {
      query: { status: 'PARTIAL' },
    });
    expect(partial.body.data.items).toHaveLength(1);
    const wide = await admin('get', '/security/patrol-rounds', undefined, {
      query: { from: '2026-09-01T00:00:00Z', to: '2026-11-01T00:00:00Z' },
    });
    expect(wide.status).toBe(400);

    const d = await admin('get', `/security/patrol-rounds/${round1}`);
    expect(d.status, JSON.stringify(d.body)).toBe(200);
    expect(d.body.data).toMatchObject({ id: round1, status: 'PARTIAL', planName: 'Day round' });
    expect(d.body.data.scans).toHaveLength(7);
    expect(d.body.data.scans[0]).toMatchObject({
      checkpointName: 'Checkpoint 1',
      guardName: 'Pradeep Singh',
      isValid: false,
      invalidReason: 'TOO_FAR',
    });
    expect(
      d.body.data.scans.find((s: { checkpointId: number }) => s.checkpointId === cps[4]!.id).photoUrl,
    ).toBeTruthy();
    expect(
      d.body.data.scans.find((s: { checkpointId: number }) => s.checkpointId === cps[3]!.id),
    ).toMatchObject({
      observation: 'WATER_LEAK',
      note: 'Pipe dripping',
    });
    const none = await admin('get', '/security/patrol-rounds/999999');
    expect([none.status, none.body.code]).toEqual([404, 'ROUND_NOT_FOUND']);
  });

  it('ad hoc round: 201 IN_PROGRESS over the chosen checkpoints, completes when all are scanned; inactive id 422', async () => {
    const bad = await gate(
      'post',
      '/gate/patrol/rounds',
      { clientEventId: ceid(), checkpointIds: [cps[9]!.id] },
      idem(),
    );
    expect([bad.status, bad.body.code]).toEqual([422, 'CHECKPOINT_NOT_ACTIVE']);
    const r = await gate(
      'post',
      '/gate/patrol/rounds',
      { clientEventId: ceid(), checkpointIds: [cps[8]!.id, cps[6]!.id] },
      idem(),
    );
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    expect(r.body.data).toMatchObject({ planKey: 'adhoc', status: 'IN_PROGRESS', expectedCount: 2 });
    expect(new Date(r.body.data.windowEnd).getTime() - new Date(r.body.data.scheduledStart).getTime()).toBe(
      60 * MIN,
    );
    expect(r.body.data.checkpoints.map((c: { id: number }) => c.id)).toEqual([cps[8]!.id, cps[6]!.id]);
    await scan(r.body.data.id, 8);
    const last = await gate('post', '/gate/patrol/scans', {
      clientEventId: ceid(),
      roundId: r.body.data.id,
      method: 'NFC',
      token: 'A1B2C3D4',
      scannedAt: now().toISOString(),
    });
    expect(last.body.data.round).toMatchObject({ status: 'COMPLETED', validScanCount: 2 });
    expect((await PatrolRound.findByPk(r.body.data.id))!.completedAt).not.toBeNull();
    const all = await gate('post', '/gate/patrol/rounds', { clientEventId: ceid() }, idem());
    expect(all.status, JSON.stringify(all.body)).toBe(201);
    expect(all.body.data.expectedCount).toBe(10); // every active checkpoint by sortOrder (9 of the first set and the new "Checkpoint 10")
  });

  it('T17-34 a guard calling the admin patrol routes gets 403; T17-32 another society ids are 404 on every :id route', async () => {
    const g = as(guard, 'GATE');
    expect((await g('get', '/security/patrol-checkpoints')).status).toBe(403);
    expect((await g('get', '/security/patrol-rounds')).status).toBe(403);

    const other = await makeSociety('Other Patrol CHS');
    const cp = await PatrolCheckpoint.create({
      societyId: other.id!,
      locationNodeId: w.gate1,
      name: 'Foreign',
      scanToken: 'FOREIGNTOKEN0001',
      nfcUid: null,
      latitude: null,
      longitude: null,
      instructions: null,
      sortOrder: 0,
      archivedAt: null,
      tokenRotatedAt: null,
      createdBy: null,
      updatedBy: null,
    } as never);
    const rd = await PatrolRound.create({
      societyId: other.id!,
      planKey: 'adhoc',
      planName: 'Foreign round',
      scheduledStart: now(),
      windowEnd: new Date(now().getTime() + 60 * MIN),
      ordered: false,
      checkpointIds: [cp.id],
      expectedCount: 1,
      startedAt: null,
      startedByUserId: null,
      completedAt: null,
      closedAt: null,
      missedCheckpointIds: null,
      missedAlertSentAt: null,
      createdBy: null,
      updatedBy: null,
    } as never);
    for (const [m, p, b] of [
      ['patch', '', { name: 'Hijack', version: 1 }],
      ['post', '/archive', { version: 1 }],
      ['post', '/rotate-token', { version: 1 }],
    ] as const) {
      const r = await admin(m, `/security/patrol-checkpoints/${cp.id}${p}`, b);
      expect([r.status, r.body.code], p).toEqual([404, 'CHECKPOINT_NOT_FOUND']);
    }
    const ra = await admin('get', `/security/patrol-rounds/${rd.id}`);
    expect([ra.status, ra.body.code]).toEqual([404, 'ROUND_NOT_FOUND']);
    const rs = await gate('post', `/gate/patrol/rounds/${rd.id}/start`, {});
    expect([rs.status, rs.body.code]).toEqual([404, 'ROUND_NOT_FOUND']);
    const sc = await gate('post', '/gate/patrol/scans', {
      clientEventId: ceid(),
      roundId: rd.id,
      method: 'QR',
      token: 'FOREIGNTOKEN0001',
      scannedAt: now().toISOString(),
    });
    expect([sc.status, sc.body.code]).toEqual([404, 'ROUND_NOT_FOUND']);
    // a foreign checkpoint token in an own round is unknown
    const own = await scan(round2, 0, { token: 'FOREIGNTOKEN0001' });
    expect([own.status, own.body.code]).toEqual([422, 'CHECKPOINT_TOKEN_INVALID']);
    // the admin list never shows the other society's round
    const list = await admin('get', '/security/patrol-rounds');
    expect(list.body.data.items.some((x: { id: number }) => x.id === rd.id)).toBe(false);
  });

  it('8.12.3 PATROL_SCAN offline event: APPLIED then DUPLICATE; a round with no valid scan closes MISSED', async () => {
    advance(3 * 60 * MIN); // 14:05 IST, inside the 14:00 window
    const recorded = new Date(now().getTime() - 2 * MIN).toISOString();
    const event = {
      clientEventId: ceid(),
      type: 'PATROL_SCAN' as const,
      deviceRecordedAt: recorded,
      payload: { roundId: round2, method: 'QR', token: cps[2]!.scanToken, scannedAt: recorded },
    };
    const a = await sequelize.transaction(t => applyGateEvent(w.guard, w.site, event, t));
    expect(a).toMatchObject({ status: 'APPLIED', entityType: 'patrol_scan' });
    const b = await sequelize.transaction(t => applyGateEvent(w.guard, w.site, event, t));
    expect(b).toMatchObject({ status: 'DUPLICATE', entityId: a.entityId });
    const bad = await sequelize.transaction(t =>
      applyGateEvent(
        w.guard,
        w.site,
        { ...event, clientEventId: ceid(), payload: { ...event.payload, method: 'XX' } },
        t,
      ),
    );
    expect(bad).toMatchObject({ status: 'REJECTED', code: 'VALIDATION_FAILED' });
    expect(await PatrolRound.findByPk(round2)).toMatchObject({ status: 'IN_PROGRESS', validScanCount: 1 });
    expect(
      (await PatrolScan.findOne({ where: { clientEventId: event.clientEventId } }))!.scannedAt.toISOString(),
    ).toBe(recorded);

    // tomorrow's rounds, then the 10:30 one closes with no scan at all
    expect(await runPatrolSchedule()).toBe(2);
    advance(21 * 60 * MIN); // 11:05 IST the next day
    // the 14:00 round (PARTIAL), tomorrow's 10:30 round (MISSED), the open ad hoc round and the other society's ad hoc round
    expect(await runPatrolClose()).toBe(4);
    expect(await PatrolRound.findByPk(round2)).toMatchObject({ status: 'PARTIAL' });
    const missed = await PatrolRound.findOne({
      where: { societyId: w.sid, planKey: 'day-round', status: 'MISSED' },
    });
    expect(missed!.missedCheckpointIds).toHaveLength(8);
  });
});

describe('17.1 patrol plan gate (T17-23)', () => {
  it('patrol routes on Standard are 402 FEATURE_NOT_IN_PLAN', async () => {
    await resetGate();
    resetLogins();
    const s = await gateWorld('STANDARD');
    const a = as(await login(s.adminUser));
    const g = { ...(await login(s.guardUser, { app: 'GATE' })), sa_gate_device: s.deviceToken };
    const cp = await a(
      'post',
      '/security/patrol-checkpoints',
      { locationNodeId: s.gate1, name: 'Gate' },
      { headers: idem() },
    );
    expect([cp.status, cp.body.code]).toEqual([402, 'FEATURE_NOT_IN_PLAN']);
    const plans = await a('put', '/security/patrol-plans', { plans: [], version: 0 });
    expect([plans.status, plans.body.code]).toEqual([402, 'FEATURE_NOT_IN_PLAN']);
    const rounds = await call('get', '/gate/patrol/rounds', undefined, { app: 'GATE', cookies: g });
    expect([rounds.status, rounds.body.code]).toEqual([402, 'FEATURE_NOT_IN_PLAN']);
    const sc = await call('post', '/gate/patrol/scans', {}, { app: 'GATE', cookies: g });
    expect([sc.status, sc.body.code]).toEqual([402, 'FEATURE_NOT_IN_PLAN']);
  });
});
