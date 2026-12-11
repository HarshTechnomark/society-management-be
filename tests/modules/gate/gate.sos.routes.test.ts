import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  AuditLog,
  EmergencyBroadcast,
  InboxItem,
  SecurityIncident,
  Society,
  SosAlert,
  closeDb,
} from '../../../src/models';
import { invalidateSociety } from '../../../src/modules/access-control/access-control.public';
import { idem, lifecycleColumns, makeSociety, memberUser } from '../../helpers/access';
import { app, events } from '../../helpers/auth';
import { listRoutes } from '../../../src/modules/access-control/access-control.registry';
import { ceid, gateClient, gateMember, gateWorld, resetGate, type GateWorld } from '../../helpers/gate';

/** Part 17.4 SOS routes (8.8; T17-24, T17-26 to T17-28, T17-32 for SOS ids). */
let w: GateWorld;
type C = Awaited<ReturnType<typeof gateClient>>;
let resident: C;
let resident2: C;
let gate: C;
let admin: C;

// the delayed `sos-escalate` jobs (60 s) are left to the worker teardown: draining them would outlast the hook timeout
afterAll(closeDb);
beforeAll(async () => {
  await resetGate();
  w = await gateWorld('STARTER');
  resident = await gateClient(w, w.residentId, 'RESIDENT');
  resident2 = await gateClient(w, w.resident2Id, 'RESIDENT');
  gate = await gateClient(w, w.guardId, 'GATE', { device: true });
  admin = (await gateMember(w, 'chairman', 'Chair Two')).c;
}, 180_000);

describe('raise, duplicate, reads', () => {
  let sosId: number;
  it('resident SOS on Starter: 201, then a second press for the flat is 200 duplicate (BR-17-38, BR-17-40)', async () => {
    events.length = 0;
    const a = await resident(
      'post',
      '/me/sos',
      { category: 'MEDICAL', note: 'Father fell' },
      { headers: idem() },
    );
    expect(a.status, JSON.stringify(a.body)).toBe(201);
    expect(a.body.data).toMatchObject({
      status: 'RAISED',
      category: 'MEDICAL',
      unitLabel: 'A-101',
      duplicate: false,
    });
    sosId = a.body.data.id;
    const b = await resident2('post', '/me/sos', { category: 'FIRE' }, { headers: idem() });
    expect(b.status).toBe(200);
    expect(b.body.data).toMatchObject({ id: sosId, duplicate: true });
    expect(await SosAlert.count({ where: { societyId: w.sid } })).toBe(1);
    const rt = events.filter(e => e.event === 'sos.raised');
    expect(rt.map(e => e.room).sort()).toEqual(
      [`society:${w.sid}:admin`, `society:${w.sid}:gate`, `unit:${w.a101}`].sort(),
    );
    const gateEvt = rt.find(e => e.room.endsWith(':gate'))!;
    expect(gateEvt.payload).toMatchObject({
      unitLabel: 'A-101',
      raisedByName: 'Riya Shah',
      status: 'RAISED',
    });
    expect(JSON.stringify(gateEvt.payload)).not.toMatch(/\d{10}/);
  });
  it('validation: unknown key, one of latitude/longitude, bad category', async () => {
    expect(
      (await resident('post', '/me/sos', { category: 'MEDICAL', foo: 1 }, { headers: idem() })).status,
    ).toBe(400);
    expect(
      (await resident('post', '/me/sos', { category: 'MEDICAL', latitude: 19.1 }, { headers: idem() }))
        .status,
    ).toBe(400);
    expect((await resident('post', '/me/sos', { category: 'FLOOD' }, { headers: idem() })).status).toBe(400);
    expect(
      (await resident('post', '/me/sos', { category: 'MEDICAL', unitId: w.a201 }, { headers: idem() })).body
        .code,
    ).toBe('UNIT_NOT_FOUND');
  });
  it('gate needs the paired device; active list carries the raiser mobile', async () => {
    const noDevice = await gateClient(w, w.guardId, 'GATE');
    expect((await noDevice('get', '/gate/sos/active')).body.code).toBe('DEVICE_NOT_PAIRED');
    const r = await gate('get', '/gate/sos/active');
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body.data).toHaveLength(1);
    expect(r.body.data[0]).toMatchObject({
      id: sosId,
      unitLabel: 'A-101',
      buildingName: 'Tower A',
      floor: 1,
    });
    expect(r.body.data[0].raisedByMobile).toMatch(/^[6-9]\d{9}$/);
    const mine = await resident('get', '/me/sos');
    expect(mine.body.data.map((x: { id: number }) => x.id)).toEqual([sosId]);
    expect(mine.body.pagination.total).toBe(1);
  });
  it('acknowledge: first wins (T17-26), responder status by the responder, resolve with a linked incident (BR-17-44)', async () => {
    const ack = await gate('post', `/gate/sos/${sosId}/acknowledge`, { clientEventId: ceid() });
    expect(ack.status, JSON.stringify(ack.body)).toBe(200);
    expect(ack.body.data).toMatchObject({ status: 'ACKNOWLEDGED', acknowledgedByName: 'Pradeep Singh' });
    const again = await admin('post', `/security/sos/${sosId}/acknowledge`, {});
    expect(again.status).toBe(409);
    expect(again.body.code).toBe('SOS_ALREADY_ACKNOWLEDGED');
    expect(
      (await gate('post', `/gate/sos/${sosId}/responder-status`, { responderStatus: 'ON_THE_WAY' })).body.data
        .responderStatus,
    ).toBe('ON_THE_WAY');
    expect((await resident('post', `/me/sos/${sosId}/cancel`, {})).body.code).toBe('INVALID_STATE');
    const res = await admin('post', `/security/sos/${sosId}/resolve`, {
      outcome: 'RESOLVED',
      note: 'Ambulance took him to hospital',
      createIncident: true,
    });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.data.status).toBe('RESOLVED');
    const inc = await SecurityIncident.findByPk(res.body.data.incidentId);
    expect(inc).toMatchObject({ source: 'SOS', sosAlertId: sosId, category: 'MEDICAL' });
    expect(inc!.title).toBe('SOS Medical at A-101'); // the label, never the code
    const items = await InboxItem.findAll({ where: { templateKey: 'gate.sos_raised' } });
    expect(items.length).toBeGreaterThan(0);
    for (const i of items) expect(i.title).not.toMatch(/MEDICAL/);
    expect(items.some(i => i.title === 'SOS Medical at A-101')).toBe(true);
    expect(
      (await admin('post', `/security/sos/${sosId}/resolve`, { outcome: 'FALSE_ALARM', note: 'again' })).body
        .code,
    ).toBe('INVALID_STATE'); // T17-28
  });
  it('admin list and detail with the audit timeline; other society ids are 404', async () => {
    const list = await admin('get', '/security/sos', undefined, { query: { status: 'RESOLVED' } });
    expect(list.status, JSON.stringify(list.body)).toBe(200);
    expect(list.body.data[0]).toMatchObject({
      id: sosId,
      raisedByName: 'Riya Shah',
      resolutionNote: 'Ambulance took him to hospital',
    });
    const d = await admin('get', `/security/sos/${sosId}`);
    expect(d.body.data.timeline.map((x: { label: string }) => x.label)).toEqual([
      'SOS raised',
      'Acknowledged',
      'Responder on the way',
      'Resolved',
    ]);
    expect(d.body.data.timeline[1]).toMatchObject({ byName: 'Pradeep Singh' });
    // T17-32: an id of another society
    expect((await admin('get', `/security/sos/${sosId + 100000}`)).body.code).toBe('SOS_NOT_FOUND');
    expect((await gate('post', `/gate/sos/${sosId + 100000}/acknowledge`, {})).body.code).toBe(
      'SOS_NOT_FOUND',
    );
    expect((await resident('post', `/me/sos/${sosId + 100000}/cancel`, {})).body.code).toBe('SOS_NOT_FOUND');
    expect(
      (await admin('get', '/security/sos', undefined, { query: { from: '2026-01-01', to: '2027-06-01' } }))
        .status,
    ).toBe(400);
  });
  it('raiser cancels a RAISED alert; family member cannot cancel it (403); gate raise at a place; admin needs a place', async () => {
    const a = await resident('post', '/me/sos', { category: 'SECURITY' }, { headers: idem() });
    expect(a.status).toBe(201);
    expect((await resident2('post', `/me/sos/${a.body.data.id}/cancel`, {})).status).toBe(403);
    const c = await resident('post', `/me/sos/${a.body.data.id}/cancel`, { reason: 'Pressed by mistake' });
    expect(c.body.data.status).toBe('CANCELLED');
    expect(
      await AuditLog.count({ where: { entityType: 'sos_alert', action: 'gate.sos_alert.cancelled' } }),
    ).toBe(1);
    const g = await gate('post', '/gate/sos', { category: 'SECURITY', clientEventId: ceid() });
    expect(g.status, JSON.stringify(g.body)).toBe(201);
    expect((await SosAlert.findByPk(g.body.data.id))!.locationNodeId).toBe(w.gate1);
    expect((await gate('post', '/gate/sos', { category: 'SECURITY' })).status).toBe(400); // clientEventId required
    expect((await admin('post', '/security/sos', { category: 'OTHER' })).status).toBe(400);
    const ad = await admin('post', '/security/sos', {
      category: 'OTHER',
      locationNodeId: w.gate2,
      note: 'Fight at gate 2',
    });
    expect(ad.status).toBe(201);
    // permissions: a resident cannot use the admin routes, a guard cannot list admin SOS
    expect((await resident('get', '/security/sos')).status).toBe(403);
  });
});

const setStatus = async (status: 'ACTIVE' | 'SUSPENDED' | 'CLOSED') => {
  await Society.update(lifecycleColumns(status) as never, { where: { id: w.sid } });
  await invalidateSociety(w.sid);
};

describe('FIRE handoff, responders, plan and society state', () => {
  let fireId: number;
  it('a FIRE SOS hands off to module 16 emergency.startFromSos after commit (one broadcast linked to the alert)', async () => {
    const r = await resident(
      'post',
      '/me/sos',
      { category: 'FIRE', note: 'Smoke in the kitchen' },
      { headers: idem() },
    );
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    fireId = r.body.data.id;
    const b = await EmergencyBroadcast.findAll({ where: { societyId: w.sid, sosAlertId: fireId } });
    expect(b).toHaveLength(1);
    expect(b[0]).toMatchObject({ type: 'FIRE', status: 'ACTIVE', startedBy: w.residentId });
    // a second press is the same alert: no second broadcast
    expect(
      (await resident2('post', '/me/sos', { category: 'FIRE' }, { headers: idem() })).body.data,
    ).toMatchObject({
      id: fireId,
      duplicate: true,
    });
    expect(await EmergencyBroadcast.count({ where: { societyId: w.sid, sosAlertId: fireId } })).toBe(1);
  });
  it('admin startBroadcast hands off a non-FIRE SOS as an OTHER broadcast', async () => {
    const r = await admin('post', '/security/sos', {
      category: 'SECURITY',
      locationNodeId: w.gate2,
      startBroadcast: true,
    });
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    expect(await EmergencyBroadcast.findOne({ where: { sosAlertId: r.body.data.id } })).toMatchObject({
      type: 'OTHER',
    });
  });
  it('responder status only by the acknowledging guard (403 for another guard), REACHED cannot go back (409)', async () => {
    const other = await memberUser(w.society, 'guard', { name: 'Second Guard' });
    const g2 = await gateClient(w, other.id!, 'GATE', { device: true });
    expect((await gate('post', `/gate/sos/${fireId}/acknowledge`, {})).status).toBe(200);
    const denied = await g2('post', `/gate/sos/${fireId}/responder-status`, {
      responderStatus: 'ON_THE_WAY',
    });
    expect(denied.status).toBe(403);
    expect(denied.body.code).toBe('PERMISSION_DENIED');
    expect(
      (await gate('post', `/gate/sos/${fireId}/responder-status`, { responderStatus: 'REACHED' })).status,
    ).toBe(200);
    expect(
      (await gate('post', `/gate/sos/${fireId}/responder-status`, { responderStatus: 'ON_THE_WAY' })).body
        .code,
    ).toBe('INVALID_STATE');
    // the unit room gets the short 9.3 payload, without any mobile
    const unitEvt = events.filter(e => e.room === `unit:${w.a101}` && e.event === 'sos.updated').pop()!;
    expect(Object.keys(unitEvt.payload as object).sort()).toEqual(
      ['acknowledgedByName', 'category', 'escalationLevel', 'responderStatus', 'sosId', 'status'].sort(),
    );
  });
  it('SOS needs no plan feature (Starter) while incidents do (402 FEATURE_NOT_IN_PLAN)', async () => {
    const r = await admin('get', '/security/incidents');
    expect(r.status).toBe(402);
    expect(r.body.code).toBe('FEATURE_NOT_IN_PLAN');
  });
  it('SUSPENDED: acknowledge, resolve and raise still work (T17-24, section 14); CLOSED: 423 SOCIETY_CLOSED (T17-25)', async () => {
    await setStatus('SUSPENDED');
    try {
      const res = await gate('post', `/gate/sos/${fireId}/resolve`, {
        outcome: 'FALSE_ALARM',
        note: 'Burnt toast only',
      });
      expect(res.status, JSON.stringify(res.body)).toBe(200);
      expect(res.body.data.status).toBe('FALSE_ALARM');
      const raised = await resident('post', '/me/sos', { category: 'ELDER' }, { headers: idem() });
      expect(raised.status, JSON.stringify(raised.body)).toBe(201);
      expect((await admin('post', `/security/sos/${raised.body.data.id}/acknowledge`, {})).status).toBe(200);
      await setStatus('CLOSED');
      const closed = await resident('post', `/me/sos/${raised.body.data.id}/cancel`, {});
      expect(closed.status).toBe(423);
      expect(closed.body.code).toBe('SOCIETY_CLOSED');
      expect((await gate('post', '/gate/sos', { category: 'OTHER', clientEventId: ceid() })).body.code).toBe(
        'SOCIETY_CLOSED',
      );
    } finally {
      await setStatus('ACTIVE');
    }
  });
});

describe('module 25: GET /me/sos/:id and Idempotency-Key on POST /me/sos', () => {
  const blank = {
    note: null,
    latitude: null,
    longitude: null,
    lastEscalatedAt: null,
    acknowledgedByUserId: null,
    acknowledgedAt: null,
    responderStatus: null,
    responderUpdatedAt: null,
    resolvedByUserId: null,
    resolvedAt: null,
    resolutionNote: null,
    incidentId: null,
    clientEventId: null,
    createdBy: null,
    updatedBy: null,
  };
  it('the same Idempotency-Key replays the first answer (one alert); the key with another body is 409; no key still raises (200 duplicate here, never 400)', async () => {
    await SosAlert.update({ status: 'CANCELLED' } as never, {
      where: { societyId: w.sid, status: ['RAISED', 'ACKNOWLEDGED'] },
    });
    const headers = idem();
    const body = { category: 'MEDICAL', note: 'Idem test' };
    const a = await resident('post', '/me/sos', body, { headers });
    expect(a.status, JSON.stringify(a.body)).toBe(201);
    const before = await SosAlert.count({ where: { societyId: w.sid } });
    const b = await resident('post', '/me/sos', body, { headers });
    expect(b.status).toBe(201);
    expect(b.headers['idempotent-replay']).toBe('true');
    expect(b.body.data).toMatchObject({ id: a.body.data.id, duplicate: false });
    expect(await SosAlert.count({ where: { societyId: w.sid } })).toBe(before);
    const reused = await resident('post', '/me/sos', { category: 'FIRE' }, { headers });
    expect(reused.status).toBe(409);
    expect(reused.body.code).toBe('IDEMPOTENCY_KEY_REUSED');
    // an SOS is never refused for a missing header: without a key the open-SOS dedupe answers (BR-17-40)
    const noKey = await resident('post', '/me/sos', body);
    expect(noKey.status, JSON.stringify(noKey.body)).toBe(200);
    expect(noKey.body.data).toMatchObject({ id: a.body.data.id, duplicate: true });
    expect(noKey.headers['idempotent-replay']).toBeUndefined();
    // the key is optional, so the registry does not mark the route idempotent (key required)
    const route = listRoutes(app).find(x => x.method === 'POST' && x.path === '/me/sos');
    expect(route).toMatchObject({ idempotent: false, allowWhenSuspended: true });
    // a new key for the same open flat alert still answers the 200 duplicate (BR-17-40)
    const dup = await resident('post', '/me/sos', body, { headers: idem() });
    expect(dup.status).toBe(200);
    expect(dup.body.data).toMatchObject({ id: a.body.data.id, duplicate: true });
  });
  it('one alert of my flat has the GET /me/sos item keys; another flat or society is 404 SOS_NOT_FOUND', async () => {
    const mine = await resident('get', '/me/sos');
    const item = mine.body.data[0];
    const one = await resident('get', `/me/sos/${item.id}`);
    expect(one.status, JSON.stringify(one.body)).toBe(200);
    expect(one.body.data).toEqual(item);
    expect((await resident2('get', `/me/sos/${item.id}`)).status).toBe(200); // family member of the same flat
    const otherFlat = await SosAlert.create({
      ...blank,
      societyId: w.sid,
      raisedByUserId: w.guardId,
      raisedVia: 'ADMIN',
      unitId: w.a201,
      locationNodeId: null,
      category: 'OTHER',
    } as never);
    const nf = await resident('get', `/me/sos/${otherFlat.id}`);
    expect(nf.status).toBe(404);
    expect(nf.body.code).toBe('SOS_NOT_FOUND');
    // T17-32: an alert of another society
    const other = await makeSociety('Other SOS CHS');
    const foreign = await SosAlert.create({
      ...blank,
      societyId: other.id!,
      raisedByUserId: w.residentId,
      raisedVia: 'RESIDENT_APP',
      unitId: null,
      locationNodeId: w.gate1,
      category: 'OTHER',
    } as never);
    const nf2 = await resident('get', `/me/sos/${foreign.id}`);
    expect(nf2.status).toBe(404);
    expect(nf2.body.code).toBe('SOS_NOT_FOUND');
    expect((await resident('get', '/me/sos/abc')).status).toBe(400);
    expect((await admin('get', `/me/sos/${item.id}`)).status).toBe(403);
  });
});
