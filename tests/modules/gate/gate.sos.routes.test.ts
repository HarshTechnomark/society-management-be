import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AuditLog, SecurityIncident, SosAlert, closeDb } from '../../../src/models';
import { events } from '../../helpers/auth';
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
    const a = await resident('post', '/me/sos', { category: 'MEDICAL', note: 'Father fell' });
    expect(a.status, JSON.stringify(a.body)).toBe(201);
    expect(a.body.data).toMatchObject({ status: 'RAISED', category: 'MEDICAL', unitLabel: 'A-101', duplicate: false });
    sosId = a.body.data.id;
    const b = await resident2('post', '/me/sos', { category: 'FIRE' });
    expect(b.status).toBe(200);
    expect(b.body.data).toMatchObject({ id: sosId, duplicate: true });
    expect(await SosAlert.count({ where: { societyId: w.sid } })).toBe(1);
    const rt = events.filter(e => e.event === 'sos.raised');
    expect(rt.map(e => e.room).sort()).toEqual([`society:${w.sid}:admin`, `society:${w.sid}:gate`, `unit:${w.a101}`].sort());
    const gateEvt = rt.find(e => e.room.endsWith(':gate'))!;
    expect(gateEvt.payload).toMatchObject({ unitLabel: 'A-101', raisedByName: 'Riya Shah', status: 'RAISED' });
    expect(JSON.stringify(gateEvt.payload)).not.toMatch(/\d{10}/);
  });
  it('validation: unknown key, one of latitude/longitude, bad category', async () => {
    expect((await resident('post', '/me/sos', { category: 'MEDICAL', foo: 1 })).status).toBe(400);
    expect((await resident('post', '/me/sos', { category: 'MEDICAL', latitude: 19.1 })).status).toBe(400);
    expect((await resident('post', '/me/sos', { category: 'FLOOD' })).status).toBe(400);
    expect((await resident('post', '/me/sos', { category: 'MEDICAL', unitId: w.a201 })).body.code).toBe('UNIT_NOT_FOUND');
  });
  it('gate needs the paired device; active list carries the raiser mobile', async () => {
    const noDevice = await gateClient(w, w.guardId, 'GATE');
    expect((await noDevice('get', '/gate/sos/active')).body.code).toBe('DEVICE_NOT_PAIRED');
    const r = await gate('get', '/gate/sos/active');
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body.data).toHaveLength(1);
    expect(r.body.data[0]).toMatchObject({ id: sosId, unitLabel: 'A-101', buildingName: 'Tower A', floor: 1 });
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
    expect((await admin('post', `/security/sos/${sosId}/resolve`, { outcome: 'FALSE_ALARM', note: 'again' })).body.code).toBe(
      'INVALID_STATE',
    ); // T17-28
  });
  it('admin list and detail with the audit timeline; other society ids are 404', async () => {
    const list = await admin('get', '/security/sos', undefined, { query: { status: 'RESOLVED' } });
    expect(list.status, JSON.stringify(list.body)).toBe(200);
    expect(list.body.data[0]).toMatchObject({ id: sosId, raisedByName: 'Riya Shah', resolutionNote: 'Ambulance took him to hospital' });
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
    expect((await gate('post', `/gate/sos/${sosId + 100000}/acknowledge`, {})).body.code).toBe('SOS_NOT_FOUND');
    expect((await resident('post', `/me/sos/${sosId + 100000}/cancel`, {})).body.code).toBe('SOS_NOT_FOUND');
    expect((await admin('get', '/security/sos', undefined, { query: { from: '2026-01-01', to: '2027-06-01' } })).status).toBe(
      400,
    );
  });
  it('raiser cancels a RAISED alert; family member cannot cancel it (403); gate raise at a place; admin needs a place', async () => {
    const a = await resident('post', '/me/sos', { category: 'SECURITY' });
    expect(a.status).toBe(201);
    expect((await resident2('post', `/me/sos/${a.body.data.id}/cancel`, {})).status).toBe(403);
    const c = await resident('post', `/me/sos/${a.body.data.id}/cancel`, { reason: 'Pressed by mistake' });
    expect(c.body.data.status).toBe('CANCELLED');
    expect(await AuditLog.count({ where: { entityType: 'sos_alert', action: 'gate.sos_alert.cancelled' } })).toBe(1);
    const g = await gate('post', '/gate/sos', { category: 'SECURITY', clientEventId: ceid() });
    expect(g.status, JSON.stringify(g.body)).toBe(201);
    expect((await SosAlert.findByPk(g.body.data.id))!.locationNodeId).toBe(w.gate1);
    expect((await gate('post', '/gate/sos', { category: 'SECURITY' })).status).toBe(400); // clientEventId required
    expect((await admin('post', '/security/sos', { category: 'OTHER' })).status).toBe(400);
    const ad = await admin('post', '/security/sos', { category: 'OTHER', locationNodeId: w.gate2, note: 'Fight at gate 2' });
    expect(ad.status).toBe(201);
    // permissions: a resident cannot use the admin routes, a guard cannot list admin SOS
    expect((await resident('get', '/security/sos')).status).toBe(403);
  });
});
