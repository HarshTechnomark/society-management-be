import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AuditLog, SecurityIncident, SosAlert, closeDb } from '../../../src/models';
import { clearInbox, listInbox } from '../../../src/lib/inbox';
import { now } from '../../../src/lib/clock';
import { gateReports, ReadTimeoutError } from '../../../src/modules/gate/gate.public';
import { events } from '../../helpers/auth';
import { idem, makeSociety } from '../../helpers/access';
import {
  ceid,
  gateClient,
  gateFile,
  gateMember,
  gateWorld,
  resetGate,
  type GateWorld,
} from '../../helpers/gate';

/** Part 17.4 incidents (8.9, 6.8, BR-17-51; T17-32 for incident ids, T17-41 reader). */
let w: GateWorld;
type C = Awaited<ReturnType<typeof gateClient>>;
let gate: C;
let admin: C;
let adminId: number;
let viewer: C;
let supervisorId: number;
let treasurerId: number;

afterAll(closeDb);
beforeAll(async () => {
  await resetGate();
  w = await gateWorld('STANDARD');
  gate = await gateClient(w, w.guardId, 'GATE', { device: true });
  const chair = await gateMember(w, 'chairman', 'Chair Two');
  admin = chair.c;
  adminId = chair.user.id!;
  const treasurer = await gateMember(w, 'treasurer', 'Tara Treasurer');
  viewer = treasurer.c;
  treasurerId = treasurer.user.id!;
  supervisorId = (await gateMember(w, 'security_supervisor', 'Sam Supervisor')).user.id!;
}, 180_000);

const ago = (min: number) => new Date(now().getTime() - min * 60_000).toISOString();
const body = (over: Record<string, unknown> = {}) => ({
  title: 'Broken lock at the store room',
  category: 'DAMAGE',
  description: 'The padlock of the store room was found cut this morning.',
  occurredAt: ago(60),
  locationText: 'Store room behind tower A',
  ...over,
});
const post = (c: C, path: string, b: Record<string, unknown>) => c('post', path, b, { headers: idem() });

describe('create (8.9)', () => {
  let gateIncidentId: number;
  it('guard reports from the gate: 201 GUARD source, realtime on the admin room; same clientEventId is a replay (200)', async () => {
    events.length = 0;
    const cev = ceid();
    const r = await post(gate, '/gate/incidents', body({ clientEventId: cev, involvedUnitIds: [w.a101] }));
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    expect(r.body.data).toMatchObject({
      status: 'OPEN',
      source: 'GUARD',
      severity: 'MEDIUM',
      reportedByName: 'Pradeep Singh',
      involvedUnits: [{ id: w.a101, label: 'A-101' }],
      locationName: null,
      assignedToName: null,
      files: [],
      duplicate: false,
      version: 1,
    });
    gateIncidentId = r.body.data.id;
    const rt = events.filter(e => e.event === 'gate.incident.created');
    expect(rt.map(e => e.room)).toEqual([`society:${w.sid}:admin`]);
    const again = await post(
      gate,
      '/gate/incidents',
      body({ clientEventId: cev, involvedUnitIds: [w.a101] }),
    );
    expect(again.status).toBe(200);
    expect(again.body.data).toMatchObject({ id: gateIncidentId, duplicate: true });
    expect(await SecurityIncident.count({ where: { societyId: w.sid } })).toBe(1);
    expect((await post(gate, '/gate/incidents', body())).status).toBe(400); // clientEventId required at the gate
  });
  it('admin create with a node, evidence and HIGH severity notifies security.incidents.edit holders (BR-17-51)', async () => {
    await clearInbox();
    const f1 = gateFile(w.sid, adminId, 'SECURITY_EVIDENCE');
    const r = await post(admin, '/security/incidents', {
      ...body({ title: 'Stranger climbing the wall', category: 'TRESPASS', severity: 'HIGH' }),
      locationText: undefined,
      locationNodeId: w.gate2,
      fileIds: [f1],
    });
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    expect(r.body.data).toMatchObject({
      source: 'ADMIN',
      severity: 'HIGH',
      locationName: 'Gate 2',
      reportedByName: 'Chair Two',
    });
    expect(r.body.data.files).toEqual([{ fileId: f1, url: `/api/v1/dev/files/${f1}`, name: `g${f1}.jpg` }]);
    expect((await listInbox()).some(m => m.templateKey === 'gate.incident_reported')).toBe(true);
    await clearInbox();
    expect((await post(admin, '/security/incidents', body({ severity: 'LOW' }))).status).toBe(201);
    expect((await listInbox()).some(m => m.templateKey === 'gate.incident_reported')).toBe(false);
  });
  it('validation and business errors', async () => {
    const code = async (b: Record<string, unknown>) =>
      (await post(admin, '/security/incidents', b)).body.code;
    expect(await code(body({ title: 'Hey' }))).toBe('VALIDATION_FAILED');
    expect(await code(body({ category: 'ALIENS' }))).toBe('VALIDATION_FAILED');
    expect(await code(body({ locationText: undefined }))).toBe('VALIDATION_FAILED');
    expect(await code(body({ extra: 1 }))).toBe('VALIDATION_FAILED');
    expect(await code(body({ involvedUnitIds: Array.from({ length: 11 }, (_, i) => i + 1) }))).toBe(
      'VALIDATION_FAILED',
    );
    expect(await code(body({ occurredAt: ago(-30) }))).toBe('BUSINESS_RULE_FAILED'); // 30 minutes ahead
    expect(await code(body({ occurredAt: ago(31 * 24 * 60) }))).toBe('BUSINESS_RULE_FAILED');
    expect(await code({ ...body(), locationNodeId: 99_999_999 })).toBe('LOCATION_INVALID');
    expect(await code(body({ fileIds: [gateFile(w.sid, adminId, 'VISITOR_PHOTO')] }))).toBe(
      'FILE_NOT_LINKABLE',
    );
    expect((await admin('post', '/security/incidents', body())).body.code).toBe('VALIDATION_FAILED'); // Idempotency-Key required
  });
  it('permissions: a viewer cannot create or edit; a resident cannot read', async () => {
    expect((await post(viewer, '/security/incidents', body())).status).toBe(403);
    expect(
      (await viewer('patch', `/security/incidents/${gateIncidentId}`, { severity: 'LOW', version: 1 }))
        .status,
    ).toBe(403);
    const resident = await gateClient(w, w.residentId, 'RESIDENT');
    expect((await resident('get', '/security/incidents')).status).toBe(403);
    expect((await viewer('get', `/security/incidents/${gateIncidentId}`)).status).toBe(200);
    // with a paired device, a member without gate.patrol.create / gate.sos.create is 403 on the gate routes
    const tc = await gateClient(w, treasurerId, 'ADMIN', { device: true });
    for (const [m, path, b] of [
      ['post', '/gate/incidents', body({ clientEventId: ceid() })],
      ['get', '/gate/sos/active', undefined],
      ['post', '/gate/sos', { category: 'OTHER', clientEventId: ceid() }],
    ] as const) {
      const r = await tc(m, path, b as never, { headers: idem() });
      expect(`${path} ${r.status} ${r.body.code}`).toBe(`${path} 403 PERMISSION_DENIED`);
    }
  });
});

describe('PATCH (6.8)', () => {
  let id: number;
  let version: number;
  const patch = async (b: Record<string, unknown>) => {
    const r = await admin('patch', `/security/incidents/${id}`, { version, ...b });
    if (r.status === 200) version = r.body.data.version;
    return r;
  };
  beforeAll(async () => {
    const r = await post(admin, '/security/incidents', body({ title: 'Car scratched in the basement' }));
    id = r.body.data.id;
    version = r.body.data.version;
  });
  it('review, assign, link checks, action with a note, close with a note, reopen within 30 days', async () => {
    expect((await patch({ status: 'UNDER_REVIEW' })).body.data.status).toBe('UNDER_REVIEW');
    expect((await patch({ assignedToUserId: treasurerId })).body.code).toBe('ASSIGNEE_NOT_ELIGIBLE');
    const a = await patch({ assignedToUserId: supervisorId, severity: 'HIGH' });
    expect(a.body.data).toMatchObject({ assignedToName: 'Sam Supervisor', severity: 'HIGH' });
    expect((await patch({ helpdeskTicketId: 99_999_999 })).body.code).toBe('TICKET_NOT_FOUND');
    expect((await patch({ fileIds: [gateFile(w.sid, adminId, 'VISITOR_PHOTO')] })).body.code).toBe(
      'FILE_NOT_LINKABLE',
    );
    const files = Array.from({ length: 6 }, () => gateFile(w.sid, adminId, 'SECURITY_EVIDENCE'));
    expect((await patch({ fileIds: files })).status).toBe(400); // at most 5 per request
    expect((await patch({ fileIds: files.slice(0, 5) })).body.data.files).toHaveLength(5);
    expect((await patch({ fileIds: [files[5]] })).body.code).toBe('BUSINESS_RULE_FAILED'); // total ≤ 5
    expect((await patch({ status: 'ACTION_TAKEN' })).body.code).toBe('BUSINESS_RULE_FAILED'); // actionNote needed
    expect(
      (await patch({ status: 'ACTION_TAKEN', actionNote: 'Footage sent to the owner' })).body.data.status,
    ).toBe('ACTION_TAKEN');
    expect((await patch({ status: 'UNDER_REVIEW' })).body.code).toBe('INVALID_STATE');
    expect((await patch({ status: 'OPEN' })).body.code).toBe('INVALID_STATE');
    expect((await patch({ status: 'CLOSED' })).body.code).toBe('BUSINESS_RULE_FAILED'); // closureNote needed
    const closed = await patch({ status: 'CLOSED', closureNote: 'Owner settled with the driver' });
    expect(closed.body.data).toMatchObject({ status: 'CLOSED', closedByName: 'Chair Two' });
    expect(
      await AuditLog.count({ where: { entityId: String(id), action: 'gate.security_incident.closed' } }),
    ).toBe(1);
    expect((await patch({ severity: 'LOW' })).body.code).toBe('INVALID_STATE'); // closed: only a reopen
    expect((await patch({ status: 'UNDER_REVIEW' })).body.data).toMatchObject({
      status: 'UNDER_REVIEW',
      closedAt: null,
    });
  });
  it('stale version is 409 STALE_VERSION; empty patch is 400', async () => {
    const r = await admin('patch', `/security/incidents/${id}`, { severity: 'LOW', version: version - 1 });
    expect(r.status).toBe(409);
    expect(r.body.code).toBe('STALE_VERSION');
    expect((await admin('patch', `/security/incidents/${id}`, { version })).status).toBe(400);
  });
  it('reopen after 30 days is 409 INVALID_STATE', async () => {
    await patch({ status: 'CLOSED', closureNote: 'Closed again for good' });
    await SecurityIncident.update(
      { closedAt: new Date(now().getTime() - 31 * 86_400_000) },
      { where: { id } },
    );
    expect((await patch({ status: 'UNDER_REVIEW' })).body.code).toBe('INVALID_STATE');
  });
  it('detail carries the audit timeline', async () => {
    const d = await admin('get', `/security/incidents/${id}`);
    expect(d.status, JSON.stringify(d.body)).toBe(200);
    const labels = d.body.data.timeline.map((x: { label: string }) => x.label);
    expect(labels[0]).toBe('Reported');
    expect(labels).toContain('Action taken');
    expect(labels).toContain('Closed');
    expect(labels).toContain('Reopened');
    expect(d.body.data.timeline[0]).toMatchObject({ byName: 'Chair Two' });
  });
});

describe('list, isolation, reader', () => {
  it('filters, search and severity sort', async () => {
    const all = await admin('get', '/security/incidents', undefined, {
      query: { sortBy: 'severity', sortOrder: 'desc' },
    });
    expect(all.status, JSON.stringify(all.body)).toBe(200);
    expect(all.body.data[0].severity).toBe('HIGH');
    expect(all.body.pagination.total).toBe(4);
    const g = await admin('get', '/security/incidents', undefined, { query: { source: 'GUARD' } });
    expect(g.body.data).toHaveLength(1);
    const q = await admin('get', '/security/incidents', undefined, { query: { q: 'climbing' } });
    expect(q.body.data.map((x: { title: string }) => x.title)).toEqual(['Stranger climbing the wall']);
    expect(
      (await admin('get', '/security/incidents', undefined, { query: { sortBy: 'title' } })).status,
    ).toBe(400);
  });
  it("T17-32: another society's incident is 404 INCIDENT_NOT_FOUND (detail and PATCH); its SOS is 404 SOS_NOT_FOUND", async () => {
    const other = await makeSociety('Other Gate CHS');
    const inc = await SecurityIncident.create({
      societyId: other.id!,
      title: 'Elsewhere',
      category: 'OTHER',
      severity: 'LOW',
      description: 'Another society incident',
      occurredAt: now(),
      locationNodeId: null,
      locationText: 'Far away',
      involvedUnitIds: [],
      source: 'ADMIN',
      sosAlertId: null,
      reportedByUserId: adminId,
      assignedToUserId: null,
      actionNote: null,
      closedAt: null,
      closedBy: null,
      closureNote: null,
      helpdeskTicketId: null,
      clientEventId: null,
      deviceRecordedAt: null,
      createdBy: null,
      updatedBy: null,
    } as never);
    expect((await admin('get', `/security/incidents/${inc.id}`)).body.code).toBe('INCIDENT_NOT_FOUND');
    expect(
      (await admin('patch', `/security/incidents/${inc.id}`, { severity: 'HIGH', version: 1 })).body.code,
    ).toBe('INCIDENT_NOT_FOUND');
    const sos = await SosAlert.create({
      societyId: other.id!,
      raisedByUserId: adminId,
      raisedVia: 'ADMIN',
      unitId: null,
      locationNodeId: w.gate1, // any node satisfies ck_sos_place; the row belongs to the other society
      category: 'OTHER',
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
    } as never);
    expect((await admin('get', `/security/sos/${sos.id}`)).body.code).toBe('SOS_NOT_FOUND');
    expect((await admin('post', `/security/sos/${sos.id}/acknowledge`, {})).body.code).toBe('SOS_NOT_FOUND');
    expect(
      (await admin('post', `/security/sos/${sos.id}/resolve`, { outcome: 'RESOLVED', note: 'not ours' })).body
        .code,
    ).toBe('SOS_NOT_FOUND');
    expect(
      (await gate('post', `/gate/sos/${sos.id}/responder-status`, { responderStatus: 'REACHED' })).body.code,
    ).toBe('SOS_NOT_FOUND');
    const resident = await gateClient(w, w.residentId, 'RESIDENT');
    expect((await resident('post', `/me/sos/${sos.id}/cancel`, {})).body.code).toBe('SOS_NOT_FOUND');
    const report = await gateReports.incidents(
      other.id!,
      { page: 1, limit: 50, sortBy: 'occurredAt', sortDir: 'desc' },
      { deadlineMs: 5000 },
    );
    expect(report.rows.map(r => r.incidentId)).toEqual([inc.id]);
  });
  it('T17-41 gateReports.incidents sorted by severity with totals; an expired deadline throws ReadTimeoutError', async () => {
    const r = await gateReports.incidents(
      w.sid,
      { page: 1, limit: 50, sortBy: 'severity', sortDir: 'desc' },
      { deadlineMs: 5000 },
    );
    expect(r.total).toBe(4);
    expect(r.rows[0]).toMatchObject({ severity: 'HIGH', source: 'ADMIN' });
    expect(r.rows.find(x => x.title === 'Stranger climbing the wall')!.location).toBe('Gate 2');
    expect(r.rows.at(-1)!.severity).toBe('LOW');
    expect(r.totals?.bySeverity).toEqual({ HIGH: 2, MEDIUM: 1, LOW: 1 });
    const high = await gateReports.incidents(
      w.sid,
      { page: 1, limit: 50, sortBy: 'occurredAt', sortDir: 'desc', severity: 'HIGH' },
      { deadlineMs: 5000 },
    );
    expect(high.rows).toHaveLength(2);
    await expect(
      gateReports.incidents(
        w.sid,
        { page: 1, limit: 5, sortBy: 'occurredAt', sortDir: 'desc' },
        { deadlineMs: 0 },
      ),
    ).rejects.toBeInstanceOf(ReadTimeoutError);
  });
});
