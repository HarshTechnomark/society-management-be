import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  EmergencyBroadcast,
  PatrolRound,
  SecurityIncident,
  Society,
  SosAlert,
  User,
  closeDb,
} from '../../../src/models';
import { addMs, now } from '../../../src/lib/clock';
import { drainQueues } from '../../../src/lib/queue';
import { setKv } from '../../../src/lib/kv';
import { invalidateSociety } from '../../../src/modules/access-control/access-control.public';
import { listRoutes } from '../../../src/modules/access-control/access-control.registry';
import { startBroadcast } from '../../../src/modules/communication/communication.emergency.service';
import { createCheckpoint } from '../../../src/modules/gate/gate.patrol.service';
import { app } from '../../helpers/auth';
import { lifecycleColumns } from '../../helpers/access';
import { ceid, gateClient, gateFile, notifiedUsers, type GateWorld } from '../../helpers/gate';
import { ago, envelope, syncWorld, type Ev } from './sync.helpers';

/**
 * Module 27.6 backend audit (Safety: F11 SOS, F12 emergency banner and roll-call, F13 patrol, F14 incident). Route contract of every route the
 * screens call, the device check on the module 09 and 16 gate routes, and `SOS_*`, `INCIDENT_CREATE`, `PATROL_SCAN` through `POST /gate/sync/batch`.
 * PREMIUM society (patrol is Premium), guard on the GATE app with the paired-device cookie. Clock: 2026-11-01 10:00 IST.
 */
let w: GateWorld;
type C = Awaited<ReturnType<typeof gateClient>>;
let gate: C;
let noDevice: C;
const send = (body: unknown) => gate('post', '/gate/sync/batch', body);
const HOUR = 3_600_000;

afterAll(async () => {
  await drainQueues();
  await closeDb();
});
beforeAll(async () => {
  ({ w, gate } = await syncWorld('PREMIUM'));
  noDevice = await gateClient(w, w.guardId, 'GATE');
}, 240_000);
beforeEach(() => setKv(undefined));

const ev = (type: string, payload: Ev, o: Ev = {}): Ev => ({
  clientEventId: ceid(),
  type,
  deviceRecordedAt: ago(15),
  payload,
  ...o,
});
const idemH = (key: string) => ({ headers: { 'Idempotency-Key': key } });

type Row = [
  method: string,
  path: string,
  perm: string,
  suspended: boolean,
  idem: boolean,
  features: string[],
];
const PATROL = 'visitor.guard_patrolling_with_qr_checkpoints';
/** The 27.6 route contract (README "27.6 backend"). `features` is exact: SOS and emergency routes never check a plan. */
const CONTRACT: Row[] = [
  ['POST', '/gate/sos', 'gate.sos.create', true, false, []],
  ['GET', '/gate/sos/active', 'gate.sos.create', false, false, []],
  ['POST', '/gate/sos/:id/acknowledge', 'gate.sos.create', true, false, []],
  ['POST', '/gate/sos/:id/responder-status', 'gate.sos.create', true, false, []],
  ['POST', '/gate/sos/:id/resolve', 'gate.sos.create', true, false, []],
  [
    'GET',
    '/gate/sos/:sosId/emergency-profiles',
    'gate.sos.create',
    false,
    false,
    ['residents.emergency_profile'],
  ],
  ['GET', '/gate/emergency-broadcasts/active', 'gate.sos.create', false, false, []],
  ['GET', '/gate/emergency-broadcasts/:id/roll-call', 'gate.sos.create', false, false, []],
  ['POST', '/gate/emergency-broadcasts/:id/responses', 'gate.sos.create', true, true, []],
  ['GET', '/gate/patrol/rounds', 'gate.patrol.view', false, false, [PATROL]],
  ['POST', '/gate/patrol/rounds', 'gate.patrol.create', true, true, [PATROL]],
  ['POST', '/gate/patrol/rounds/:id/start', 'gate.patrol.create', true, false, [PATROL]],
  ['POST', '/gate/patrol/scans', 'gate.patrol.create', true, false, [PATROL]],
  ['POST', '/gate/incidents', 'gate.patrol.create', true, true, ['visitor.incident_reports']],
];

describe('27.6 route contract (permission, module 05 allow-list, Idempotency-Key, plan)', () => {
  const routes = listRoutes(app);
  it.each(CONTRACT)('%s %s', (method, path, perm, suspended, idem, features) => {
    const r = routes.find(x => x.method === method && x.path === path);
    expect(r, `${method} ${path} is mounted`).toBeDefined();
    expect(r!.kind).toBe('society');
    expect(r!.permissions).toContain(perm);
    expect([r!.allowWhenSuspended, r!.idempotent]).toEqual([suspended, idem]);
    expect([...r!.features].sort()).toEqual(features);
  });

  it('every 27.6 gate route needs the paired-device cookie (401 DEVICE_NOT_PAIRED), modules 09 and 16 included', async () => {
    for (const [m, p] of [
      ['get', '/gate/sos/active'],
      ['post', '/gate/sos'],
      ['get', '/gate/sos/1/emergency-profiles'],
      ['get', '/gate/emergency-broadcasts/active'],
      ['get', '/gate/emergency-broadcasts/1/roll-call'],
      ['post', '/gate/emergency-broadcasts/1/responses'],
      ['get', '/gate/patrol/rounds'],
      ['post', '/gate/patrol/scans'],
      ['post', '/gate/incidents'],
    ] as const) {
      const r = await noDevice(m, p, m === 'post' ? {} : undefined, idemH(ceid()));
      expect([r.status, r.body.code], `${m} ${p}`).toEqual([401, 'DEVICE_NOT_PAIRED']);
    }
  });
});

describe('F11 SOS (module 17, BR-27-51, 5.9)', () => {
  it('SOS_RAISE: APPLIED, a resend is DUPLICATE, a second offline SOS for the same flat is APPLIED with the open alert (BR-17-40)', async () => {
    const first = ev('SOS_RAISE', { category: 'MEDICAL', unitId: w.a101, note: 'Fell in the lobby' });
    const r = await send(envelope([first]));
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    const id = r.body.data.results[0].entityId;
    expect(r.body.data.results[0]).toMatchObject({ status: 'APPLIED', entityType: 'sos_alert' });
    const again = await send(envelope([first]));
    expect(again.body.data.results[0]).toMatchObject({ status: 'DUPLICATE', entityId: id });
    const other = ev('SOS_RAISE', { category: 'FIRE', unitId: w.a101 });
    const dedupe = await send(envelope([other]));
    expect(dedupe.body.data.results[0]).toMatchObject({ status: 'APPLIED', entityId: id, code: null });
    expect(await SosAlert.count({ where: { societyId: w.sid, unitId: w.a101 } })).toBe(1);
    // notifications go out after commit through module 16 (guards on duty and incident viewers: the chairman); no drainQueues here: it would
    // wait in real time for the delayed escalation job
    expect(await notifiedUsers('gate.sos_raised')).toContain(w.adminId);

    // the SOS card: raiser mobile unmasked, acknowledger id for the responder buttons, never cached
    const active = await gate('get', '/gate/sos/active');
    expect(active.status).toBe(200);
    expect(active.headers['cache-control']).toBe('no-store');
    const card = active.body.data.find((x: Ev) => x.id === id);
    const guard = (await User.findByPk(w.guardId))!;
    expect(card).toMatchObject({
      status: 'RAISED',
      category: 'MEDICAL',
      unitLabel: expect.any(String),
      raisedByName: 'Pradeep Singh',
      raisedByMobile: guard.mobile,
      raisedVia: 'GATE',
      acknowledgedByUserId: null,
      acknowledgedAt: null,
      responderStatus: null,
    });

    // emergency profiles of the SOS flat (module 09): device cookie, live SOS, never cached
    const prof = await gate('get', `/gate/sos/${id}/emergency-profiles`);
    expect(prof.status, JSON.stringify(prof.body)).toBe(200);
    expect(prof.headers['cache-control']).toBe('no-store');
    expect(prof.body.data).toMatchObject({ sosId: id, people: expect.any(Array) });

    // online acknowledge with clientEventId, the same request again (lost answer) is 200, then the same id in a batch is DUPLICATE
    const ackId = ceid();
    const ack = await gate('post', `/gate/sos/${id}/acknowledge`, { clientEventId: ackId });
    expect(ack.status, JSON.stringify(ack.body)).toBe(200);
    expect(ack.body.data.status).toBe('ACKNOWLEDGED');
    const ack2 = await gate('post', `/gate/sos/${id}/acknowledge`, { clientEventId: ackId });
    expect([ack2.status, ack2.body.data?.status]).toEqual([200, 'ACKNOWLEDGED']);
    const viaBatch = await send(envelope([ev('SOS_ACK', {}, { clientEventId: ackId, targetId: id })]));
    expect(viaBatch.body.data.results[0]).toMatchObject({ status: 'DUPLICATE', entityId: id });
    // a fresh acknowledge by anyone is still 409 SOS_ALREADY_ACKNOWLEDGED
    const late = await gate('post', `/gate/sos/${id}/acknowledge`, { clientEventId: ceid() });
    expect([late.status, late.body.code]).toEqual([409, 'SOS_ALREADY_ACKNOWLEDGED']);
    const after = (await gate('get', '/gate/sos/active')).body.data.find((x: Ev) => x.id === id);
    expect(after).toMatchObject({ acknowledgedByUserId: w.guardId, acknowledgedAt: expect.any(String) });

    const rs = await gate('post', `/gate/sos/${id}/responder-status`, { responderStatus: 'REACHED' });
    expect([rs.status, rs.body.data?.responderStatus]).toEqual([200, 'REACHED']);

    // online resolve with clientEventId; a resend answers the closed alert (200), the same id on another SOS is 409 CLIENT_EVENT_CONFLICT
    const resId = ceid();
    const res = await gate('post', `/gate/sos/${id}/resolve`, {
      outcome: 'RESOLVED',
      note: 'Taken to hospital',
      clientEventId: resId,
    });
    expect([res.status, res.body.data?.status]).toEqual([200, 'RESOLVED']);
    const res2 = await gate('post', `/gate/sos/${id}/resolve`, {
      outcome: 'RESOLVED',
      note: 'Taken to hospital',
      clientEventId: resId,
    });
    expect([res2.status, res2.body.data?.status]).toEqual([200, 'RESOLVED']);
    const otherSos = await gate('post', '/gate/sos', { category: 'OTHER', clientEventId: ceid() });
    expect(otherSos.status, JSON.stringify(otherSos.body)).toBe(201);
    const clash = await gate('post', `/gate/sos/${otherSos.body.data.id}/resolve`, {
      outcome: 'FALSE_ALARM',
      note: 'Wrong button',
      clientEventId: resId,
    });
    expect([clash.status, clash.body.code]).toEqual([409, 'CLIENT_EVENT_CONFLICT']);
    // a location SOS has no flat, so no emergency profiles: 404 SOS_NOT_FOUND (the console skips the call when unitId is null)
    const noFlat = await gate('get', `/gate/sos/${otherSos.body.data.id}/emergency-profiles`);
    expect([noFlat.status, noFlat.body.code]).toEqual([404, 'SOS_NOT_FOUND']);
    await gate('post', `/gate/sos/${otherSos.body.data.id}/resolve`, {
      outcome: 'FALSE_ALARM',
      note: 'Wrong button',
    });
    // once closed the profiles are locked (BR-09-72)
    const locked = await gate('get', `/gate/sos/${id}/emergency-profiles`);
    expect([locked.status, locked.body.code]).toEqual([403, 'EMERGENCY_PROFILE_LOCKED']);
  });

  it('an SOS raised, acknowledged and resolved during one outage: actions name it by targetClientEventId; replays are DUPLICATE', async () => {
    const raise = ev('SOS_RAISE', { category: 'SECURITY', note: 'Stranger on the terrace' });
    const ack = ev('SOS_ACK', {}, { targetClientEventId: raise.clientEventId });
    const resolve = ev(
      'SOS_RESOLVE',
      { outcome: 'FALSE_ALARM', note: 'Delivery boy lost his way' },
      { targetClientEventId: raise.clientEventId },
    );
    const r = await send(envelope([raise, ack, resolve]));
    expect(r.body.data.status, JSON.stringify(r.body)).toBe('COMPLETED');
    const [a, b, c] = r.body.data.results;
    expect([a.status, b.status, c.status]).toEqual(['APPLIED', 'APPLIED', 'APPLIED']);
    expect(b.entityId).toBe(a.entityId);
    expect(c.entityId).toBe(a.entityId);
    const row = (await SosAlert.findByPk(a.entityId))!;
    expect([row.status, row.raisedVia, row.locationNodeId]).toEqual(['FALSE_ALARM', 'GATE', w.gate1]);
    const again = await send(envelope([ack, resolve]));
    expect(again.body.data.results.map((x: Ev) => x.status)).toEqual(['DUPLICATE', 'DUPLICATE']);
  });

  it('bad SOS and incident payloads are REJECTED VALIDATION_FAILED (the batch still answers 200); unknown SOS is SOS_NOT_FOUND', async () => {
    const r = await send(
      envelope([
        ev('SOS_RAISE', { category: 'EARTHQUAKE' }),
        ev('SOS_RESOLVE', { outcome: 'RESOLVED' }, { targetId: 999_999 }),
        ev('SOS_ACK', { extra: 1 }, { targetId: 999_999 }),
        ev('INCIDENT_CREATE', { category: 'THEFT', description: 'Bicycle missing from stand' }),
        ev('SOS_ACK', {}, { targetId: 999_999 }),
        ev('SOS_RESOLVE', { outcome: 'RESOLVED', note: 'Done' }, { targetClientEventId: ceid() }),
      ]),
    );
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body.data.results.map((x: Ev) => [x.status, x.code])).toEqual([
      ['REJECTED', 'VALIDATION_FAILED'],
      ['REJECTED', 'VALIDATION_FAILED'],
      ['REJECTED', 'VALIDATION_FAILED'],
      ['REJECTED', 'VALIDATION_FAILED'],
      ['REJECTED', 'SOS_NOT_FOUND'],
      ['REJECTED', 'SOS_NOT_FOUND'],
    ]);
  });

  it('SOS works while the society is SUSPENDED (online route and batch)', async () => {
    const setStatus = async (status: 'ACTIVE' | 'SUSPENDED') => {
      await Society.update(lifecycleColumns(status) as never, { where: { id: w.sid } });
      await invalidateSociety(w.sid);
    };
    await setStatus('SUSPENDED');
    try {
      const online = await gate('post', '/gate/sos', {
        category: 'ELDER',
        unitId: w.a201,
        clientEventId: ceid(),
      });
      expect(online.status, JSON.stringify(online.body)).toBe(201);
      const r = await send(
        envelope([
          ev('SOS_RESOLVE', { outcome: 'RESOLVED', note: 'Helped up' }, { targetId: online.body.data.id }),
        ]),
      );
      expect(r.body.data.results[0]).toMatchObject({ status: 'APPLIED', entityId: online.body.data.id });
    } finally {
      await setStatus('ACTIVE');
    }
  });
});

describe('F14 incident (module 17, 5.9 offers)', () => {
  it('INCIDENT_CREATE with evidence photos: APPLIED, replay DUPLICATE; HIGH notifies after commit; 5.9 TRESPASS / OTHER offers', async () => {
    const f1 = gateFile(w.sid, w.guardId, 'SECURITY_EVIDENCE');
    const f2 = gateFile(w.sid, w.guardId, 'SECURITY_EVIDENCE');
    const inc = ev('INCIDENT_CREATE', {
      title: 'Blocked visitor was let in',
      category: 'TRESPASS',
      severity: 'HIGH',
      description: 'Offline walk-in for a blacklisted number, A-101.',
      occurredAt: ago(40),
      locationNodeId: w.gate1,
      involvedUnitIds: [w.a101],
      fileIds: [f1, f2],
    });
    const denied = ev('INCIDENT_CREATE', {
      title: 'Offline entry after resident denied',
      category: 'OTHER',
      severity: 'MEDIUM',
      description: 'A-101, visitor Rakesh Kumar entered offline; the resident had denied.',
      occurredAt: ago(30),
      locationText: 'Main gate',
    });
    const r = await send(envelope([inc, denied]));
    expect(r.body.data.status, JSON.stringify(r.body)).toBe('COMPLETED');
    const [a, b] = r.body.data.results;
    expect([a.status, a.entityType, b.status]).toEqual(['APPLIED', 'security_incident', 'APPLIED']);
    const row = (await SecurityIncident.findByPk(a.entityId))!;
    expect([row.source, row.category, row.severity, row.reportedByUserId]).toEqual([
      'GUARD',
      'TRESPASS',
      'HIGH',
      w.guardId,
    ]);
    expect(await notifiedUsers('gate.incident_reported')).toContain(w.adminId);
    const again = await send(envelope([inc]));
    expect(again.body.data.results[0]).toMatchObject({ status: 'DUPLICATE', entityId: a.entityId });

    // online route: Idempotency-Key = clientEventId; a non-evidence file is 422 FILE_NOT_LINKABLE
    const body = {
      title: 'Broken barrier arm',
      category: 'DAMAGE',
      description: 'A car hit the barrier arm at the main gate.',
      occurredAt: ago(5),
      locationNodeId: w.gate1,
      clientEventId: ceid(),
    };
    const online = await gate('post', '/gate/incidents', body, idemH(body.clientEventId));
    expect(online.status, JSON.stringify(online.body)).toBe(201);
    expect(online.body.data).toMatchObject({ severity: 'MEDIUM', source: 'GUARD', duplicate: false });
    const replay = await gate('post', '/gate/incidents', body, idemH(body.clientEventId));
    expect([replay.status, replay.body.data.id]).toEqual([201, online.body.data.id]);
    const photo = gateFile(w.sid, w.guardId, 'VISITOR_PHOTO');
    const wrong = await gate(
      'post',
      '/gate/incidents',
      { ...body, clientEventId: ceid(), fileIds: [photo] },
      idemH(ceid()),
    );
    expect([wrong.status, wrong.body.code]).toEqual([422, 'FILE_NOT_LINKABLE']);
  });
});

describe('F13 patrol (module 17, Premium, BR-27-50)', () => {
  it('rounds of the last and next 12 hours; PATROL_SCAN offline: APPLIED, DUPLICATE; a closed round is REJECTED ROUND_CLOSED', async () => {
    const cp = await createCheckpoint(w.admin, { locationNodeId: w.gate1, name: 'Water tank' } as never);
    const mk = (offsetH: number, status: 'SCHEDULED' | 'MISSED', key = 'night') =>
      PatrolRound.create({
        societyId: w.sid,
        planKey: key,
        planName: 'Night round',
        scheduledStart: addMs(now(), offsetH * HOUR),
        windowEnd: addMs(now(), offsetH * HOUR + HOUR),
        ordered: false,
        checkpointIds: [cp.id],
        expectedCount: 1,
        status,
        startedAt: null,
        startedByUserId: null,
        completedAt: null,
        closedAt: status === 'MISSED' ? now() : null,
        missedCheckpointIds: status === 'MISSED' ? [cp.id] : null,
        missedAlertSentAt: null,
        createdBy: null,
        updatedBy: null,
      } as never);
    const tooOld = await mk(-13, 'MISSED');
    const closed = await mk(-11, 'MISSED');
    const open = await mk(-0.5, 'SCHEDULED');
    const next = await mk(11, 'SCHEDULED');
    const tooFar = await mk(13, 'SCHEDULED');
    const list = await gate('get', '/gate/patrol/rounds');
    expect(list.status, JSON.stringify(list.body)).toBe(200);
    const ids = list.body.data.map((x: Ev) => x.id);
    expect(ids).toEqual(expect.arrayContaining([closed.id, open.id, next.id]));
    expect(ids).not.toContain(tooOld.id);
    expect(ids).not.toContain(tooFar.id);
    expect(list.body.data.find((x: Ev) => x.id === open.id).checkpoints[0]).toMatchObject({
      id: cp.id,
      name: 'Water tank',
      scanned: false,
    });

    const scan = (roundId: number, o: Ev = {}) =>
      ev(
        'PATROL_SCAN',
        {
          roundId,
          method: 'QR',
          token: cp.scanToken,
          scannedAt: ago(10),
          latitude: 18.52,
          longitude: 73.85,
          accuracyMeters: 12,
          observation: 'LIGHT_NOT_WORKING',
          note: 'Tube light off',
          photoFileId: gateFile(w.sid, w.guardId, 'SECURITY_EVIDENCE'),
          ...o,
        },
        { deviceRecordedAt: ago(10) },
      );
    const ok = scan(open.id);
    const late = scan(closed.id);
    const r = await send(envelope([ok, late]));
    expect(r.body.data.results.map((x: Ev) => [x.status, x.entityType, x.code])).toEqual([
      ['APPLIED', 'patrol_scan', null],
      ['REJECTED', 'patrol_scan', 'ROUND_CLOSED'],
    ]);
    expect((await PatrolRound.findByPk(open.id))!.status).toBe('COMPLETED');
    const again = await send(envelope([ok]));
    expect(again.body.data.results[0]).toMatchObject({
      status: 'DUPLICATE',
      entityId: r.body.data.results[0].entityId,
    });
    // NFC method with a tag serial that is not a checkpoint: REJECTED CHECKPOINT_TOKEN_INVALID (module 17 code)
    const nfc = await send(
      envelope([scan(next.id, { method: 'NFC', token: 'DEADBEEF', photoFileId: undefined })]),
    );
    expect(nfc.body.data.results[0]).toMatchObject({ status: 'REJECTED' });
  });
});

describe('F12 emergency banner and roll-call (module 16, BR-27-68)', () => {
  it('active list, roll-call with masked contacts, responses with Idempotency-Key = clientEventId; never cached', async () => {
    const b = await startBroadcast({ ...w.admin, permissions: new Set(['communication.emergency.create']) }, {
      type: 'FIRE',
      message: 'Fire on the 2nd floor of tower A',
      collectResponses: true,
      confirm: true,
    } as never);
    try {
      const active = await gate('get', '/gate/emergency-broadcasts/active');
      expect(active.status, JSON.stringify(active.body)).toBe(200);
      expect(active.headers['cache-control']).toBe('no-store');
      expect(active.body.data.find((x: Ev) => x.id === b.id)).toMatchObject({
        type: 'FIRE',
        isDrill: false,
        collectResponses: true,
        startedAt: expect.any(String),
      });
      const rc = await gate('get', `/gate/emergency-broadcasts/${b.id}/roll-call`);
      expect(rc.status, JSON.stringify(rc.body)).toBe(200);
      expect(rc.headers['cache-control']).toBe('no-store');
      const a101 = rc.body.data.find((x: Ev) => x.unitId === w.a101);
      expect(a101.status).toBe('NO_RESPONSE');
      for (const c of a101.contacts) expect(c.mobile).toMatch(/^\d{2}X{5}\d{3}$/);
      expect(rc.body.byFloor).toEqual(expect.any(Array));

      const key = ceid();
      const body = { status: 'SAFE', unitId: w.a101, peopleCount: 3 };
      const r1 = await gate('post', `/gate/emergency-broadcasts/${b.id}/responses`, body, idemH(key));
      expect(r1.status, JSON.stringify(r1.body)).toBe(201);
      const r2 = await gate('post', `/gate/emergency-broadcasts/${b.id}/responses`, body, idemH(key));
      expect([r2.status, r2.headers['idempotent-replay'], r2.body.data.responseId]).toEqual([
        201,
        'true',
        r1.body.data.responseId,
      ]);
      const noKey = await gate('post', `/gate/emergency-broadcasts/${b.id}/responses`, body);
      expect(noKey.status).toBe(400);
      const help = await gate(
        'post',
        `/gate/emergency-broadcasts/${b.id}/responses`,
        { status: 'NEED_HELP', unitId: w.a101 },
        idemH(ceid()),
      );
      expect([help.status, help.body.code]).toEqual([400, 'VALIDATION_FAILED']); // a guard's NEED_HELP needs a note (5+)
    } finally {
      await EmergencyBroadcast.update({ status: 'RESOLVED' } as never, { where: { id: b.id } });
    }
  });
});
