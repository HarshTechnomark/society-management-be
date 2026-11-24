import { beforeAll, describe, expect, it } from 'vitest';
import { AuditLog, BlacklistEntry, GuardDevice, VisitorEntry } from '../../../src/models';
import { now } from '../../../src/lib/clock';
import { listRoutes } from '../../../src/modules/access-control/access-control.registry';
import { app } from '../../helpers/auth';
import { as, idem, login, memberUser } from '../../helpers/access';
import { featureOff } from '../../helpers/society-setup';
import { ceid, gateFile, gateWorld, resetGate, type GateWorld } from '../../helpers/gate';
import { gateTx } from '../../../src/modules/gate/gate.shared';
import { createPass } from '../../../src/modules/gate/gate.passes.core';
import { deviceTokenHash, mobileHash } from '../../../src/modules/gate/gate.crypto';
import { createWalkIn, decideByResident, timeOutEntry } from '../../../src/modules/gate/gate.visitors.core';
import type { WalkInResult } from '../../../src/modules/gate/gate.types';
import { resetRateLimits } from '../../../src/middlewares/rateLimit.middleware';

/** Part 17.2 gate visitor routes over HTTP (8.5): device middleware, permissions, plan gates, walk-in, actions, passes, BR-17-33, lookup, detail, isolation. */
let w: GateWorld;
let w2: GateWorld;
type C = ReturnType<typeof as>;
let g: C; // guard with the paired device cookie
let noDevice: C; // same guard, no device cookie
let guardUserId: number;
let guardCookies: Record<string, string>;

const walkInBody = (o: Record<string, unknown> = {}) => ({
  clientEventId: ceid(),
  visitorType: 'GUEST',
  name: 'Rahul Mehta',
  mobile: '9812345678',
  unitIds: [w.a101],
  admitMode: 'REQUEST_APPROVAL',
  photoFileId: gateFile(w.sid, guardUserId),
  ...o,
});

beforeAll(async () => {
  await resetGate();
  w = await gateWorld('PREMIUM');
  w2 = await gateWorld('PREMIUM');
  const guard = await memberUser(w.society, 'guard', { name: 'Gate Guard' });
  guardUserId = guard.id;
  const cookies = await login(guard, { app: 'GATE' });
  guardCookies = cookies;
  noDevice = as({ ...cookies }, 'GATE');
  g = as({ ...cookies, sa_gate_device: w.deviceToken }, 'GATE');
}, 240_000);

describe('device, permission and plan guards', () => {
  it('BR-17-1: no device cookie is 401 DEVICE_NOT_PAIRED; a bad token too; a revoked device is 401 DEVICE_REVOKED', async () => {
    const r = await noDevice('get', '/gate/visitors/entries');
    expect(r.status).toBe(401);
    expect(r.body.code).toBe('DEVICE_NOT_PAIRED');
    const bad = await as({ ...guardCookies, sa_gate_device: 'x'.repeat(43) }, 'GATE')(
      'get',
      '/gate/visitors/entries',
    );
    expect(bad.body.code).toBe('DEVICE_NOT_PAIRED');
    const ok = await g('get', '/gate/visitors/entries');
    expect(ok.status, JSON.stringify(ok.body)).toBe(200);
    expect(ok.body.data).toEqual([]);
    expect(ok.body.pagination).toMatchObject({ page: 1, limit: 20, total: 0 });
    const token = `revoked-device-token-${w.sid}`.padEnd(43, 'x');
    await GuardDevice.create({
      ...w.device.get(),
      id: undefined,
      name: 'Old tablet',
      deviceTokenHash: deviceTokenHash(token),
      status: 'REVOKED',
      revokedAt: now(),
    } as never);
    const revoked = await as({ ...guardCookies, sa_gate_device: token }, 'GATE')(
      'get',
      '/gate/visitors/entries',
    );
    expect(revoked.status).toBe(401);
    expect(revoked.body.code).toBe('DEVICE_REVOKED');
  });

  it('route metadata: permissions of 8.1, Idem rows idempotent, Allow rows open while SUSPENDED, entitlements', () => {
    const routes = listRoutes(app);
    const find = (m: string, p: string) => routes.find(x => x.method === m && x.path === p)!;
    const rows: [string, string, string, string, boolean, boolean][] = [
      [
        'GET',
        '/gate/visitors/lookup',
        'gate.visitors.view',
        'visitor.walk_in_with_resident_approval',
        false,
        false,
      ],
      [
        'POST',
        '/gate/visitors/entries',
        'gate.visitors.create',
        'visitor.walk_in_with_resident_approval',
        true,
        true,
      ],
      [
        'GET',
        '/gate/visitors/entries',
        'gate.visitors.view',
        'visitor.walk_in_with_resident_approval',
        false,
        false,
      ],
      [
        'GET',
        '/gate/visitors/entries/:id',
        'gate.visitors.view',
        'visitor.walk_in_with_resident_approval',
        false,
        false,
      ],
      [
        'POST',
        '/gate/visitors/entries/:id/resend',
        'gate.visitors.create',
        'visitor.walk_in_with_resident_approval',
        false,
        true,
      ],
      [
        'POST',
        '/gate/visitors/entries/:id/record-decision',
        'gate.visitors.edit',
        'visitor.walk_in_with_resident_approval',
        false,
        true,
      ],
      [
        'POST',
        '/gate/visitors/entries/:id/cancel',
        'gate.visitors.edit',
        'visitor.walk_in_with_resident_approval',
        false,
        true,
      ],
      [
        'POST',
        '/gate/visitors/entries/:id/check-in',
        'gate.visitors.edit',
        'visitor.walk_in_with_resident_approval',
        false,
        true,
      ],
      [
        'POST',
        '/gate/visitors/entries/:id/exit',
        'gate.visitors.edit',
        'visitor.walk_in_with_resident_approval',
        false,
        true,
      ],
      [
        'POST',
        '/gate/visitors/entries/:id/photo',
        'gate.visitors.edit',
        'visitor.walk_in_with_resident_approval',
        false,
        true,
      ],
      ['POST', '/gate/passes/verify', 'gate.visitors.view', 'visitor.pre_approved_invites', false, false],
      ['POST', '/gate/passes/admit', 'gate.visitors.create', 'visitor.pre_approved_invites', true, true],
    ];
    for (const [m, p, perm, feat, idemRow, allow] of rows) {
      const r = find(m, p);
      expect(r, `${m} ${p}`).toBeDefined();
      expect(r.kind, `${m} ${p}`).toBe('society');
      expect(r.permissions, `${m} ${p}`).toEqual([perm]);
      expect(r.features, `${m} ${p}`).toEqual([feat]);
      expect(r.idempotent, `${m} ${p} idempotent`).toBe(idemRow);
      expect(r.allowWhenSuspended, `${m} ${p} suspended`).toBe(allow);
      expect(r.stepUp, `${m} ${p} stepUp`).toBe(false);
    }
  });
});

describe('permission with a paired device', () => {
  it('a member without gate permissions gets 403 PERMISSION_DENIED on the 17.2 routes even with the device cookie', async () => {
    const cm = await memberUser(w.society, 'committee_member', { name: 'Committee' });
    const c = as({ ...(await login(cm)), sa_gate_device: w.deviceToken });
    for (const [m, path] of [
      ['get', '/gate/visitors/lookup?mobile=9812345678'],
      ['get', '/gate/visitors/entries'],
      ['get', '/gate/visitors/entries/1'],
      ['post', '/gate/visitors/entries'],
      ['post', '/gate/visitors/entries/1/exit'],
      ['post', '/gate/visitors/entries/1/record-decision'],
      ['post', '/gate/passes/verify'],
      ['post', '/gate/passes/admit'],
    ] as const) {
      const r = await c(m, path, m === 'post' ? {} : undefined, { headers: idem() });
      expect(r.status, `${m} ${path} ${JSON.stringify(r.body)}`).toBe(403);
      expect(r.body.code).toBe('PERMISSION_DENIED');
    }
  });
});

describe('walk-in create and actions (8.5.2, 8.5.4)', () => {
  it('201 WAITING with approver counts; replay 200 duplicate; other body 409; strict body 400; Idempotency-Key required', async () => {
    const body = walkInBody();
    const r = await g('post', '/gate/visitors/entries', body, { headers: idem() });
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    expect(r.body.data.entries[0]).toMatchObject({
      status: 'WAITING',
      approverCount: 2,
      entryGate: { id: w.gate1 },
    });
    expect(r.body.data.entries[0].visitor.mobileMasked).toBe('98XXXXX678');
    expect(r.body.data.approverCounts[String(w.a101)]).toBe(2);
    expect(r.body.data.callFlat).toBe(false);
    const replay = await g('post', '/gate/visitors/entries', body, { headers: idem() });
    expect(replay.status).toBe(200);
    expect(replay.body.data.duplicate).toBe(true);
    expect(replay.body.data.entries[0].id).toBe(r.body.data.entries[0].id);
    const conflict = await g(
      'post',
      '/gate/visitors/entries',
      { ...body, guestCount: 3 },
      { headers: idem() },
    );
    expect(conflict.status).toBe(409);
    expect(conflict.body.code).toBe('CLIENT_EVENT_CONFLICT');
    const strict = await g(
      'post',
      '/gate/visitors/entries',
      { ...walkInBody(), extra: 1 },
      { headers: idem() },
    );
    expect(strict.status).toBe(400);
    expect(strict.body.errors[0].field).toBe('extra');
    const noKey = await g('post', '/gate/visitors/entries', walkInBody());
    expect(noKey.status).toBe(400);
    const noMobile = await g('post', '/gate/visitors/entries', walkInBody({ mobile: undefined }), {
      headers: idem(),
    });
    expect(noMobile.body.code).toBe('MOBILE_REQUIRED');
    const office = await g(
      'post',
      '/gate/visitors/entries',
      walkInBody({ destination: 'SOCIETY_OFFICE', unitIds: undefined }),
      { headers: idem() },
    );
    expect(office.body.code).toBe('BUSINESS_RULE_FAILED');
  });

  it('record-decision PHONE_APPROVED → INSIDE, exit → EXITED, a second exit is idempotent; resend on WAITING is 409', async () => {
    const r = await g('post', '/gate/visitors/entries', walkInBody(), { headers: idem() });
    const id = r.body.data.entries[0].id;
    expect((await g('post', `/gate/visitors/entries/${id}/resend`, {})).body.code).toBe('INVALID_STATE');
    const bad = await g('post', `/gate/visitors/entries/${id}/record-decision`, {
      decision: 'DENY',
      decisionNote: 'x',
    });
    expect(bad.status).toBe(400);
    const d = await g('post', `/gate/visitors/entries/${id}/record-decision`, {
      decision: 'PHONE_APPROVED',
      decidedByName: 'Riya Shah',
      clientEventId: ceid(),
    });
    expect(d.status, JSON.stringify(d.body)).toBe(200);
    expect(d.body.data).toMatchObject({
      status: 'INSIDE',
      decisionSource: 'PHONE_CALL',
      decidedByName: 'Riya Shah',
    });
    const ex = await g('post', `/gate/visitors/entries/${id}/exit`, {});
    expect(ex.body.data.status).toBe('EXITED');
    const again = await g('post', `/gate/visitors/entries/${id}/exit`, {});
    expect(again.status).toBe(200);
    expect(again.body.data.checkedOutAt).toBe(ex.body.data.checkedOutAt);
    const detail = await g('get', `/gate/visitors/entries/${id}`);
    expect(detail.status).toBe(200);
    expect(detail.body.data.timeline.map((x: { label: string }) => x.label)).toEqual([
      'Entry created',
      'Decision recorded: INSIDE',
      'Exited',
    ]);
    expect(detail.body.data.timeline[0]).toHaveProperty('byName');
    expect(detail.body.data).toHaveProperty('photoUrl');
    const audits = await AuditLog.count({ where: { entityType: 'visitor_entry', entityId: String(id) } });
    expect(audits).toBe(3);
  });

  it('cancel and photo; list filters, BR-17-27 range; unknown id 404', async () => {
    const r = await g('post', '/gate/visitors/entries', walkInBody({ name: 'Cancel Me' }), {
      headers: idem(),
    });
    const id = r.body.data.entries[0].id;
    const c = await g('post', `/gate/visitors/entries/${id}/cancel`, { reason: 'Left' });
    expect(c.body.data.status).toBe('CANCELLED');
    const ph = await g('post', `/gate/visitors/entries/${id}/photo`, {
      photoFileId: gateFile(w.sid, guardUserId),
    });
    expect(ph.body.code).toBe('INVALID_STATE'); // already has a photo
    const list = await g('get', '/gate/visitors/entries', undefined, { query: { status: 'CANCELLED' } });
    expect(list.status, JSON.stringify(list.body)).toBe(200);
    expect(list.body.data.map((e: { id: number }) => e.id)).toContain(id);
    expect(list.body.pagination.total).toBeGreaterThan(0);
    const q = await g('get', '/gate/visitors/entries', undefined, {
      query: { status: 'CANCELLED', q: 'Cancel' },
    });
    expect(q.body.data).toHaveLength(1);
    const last4 = await g('get', '/gate/visitors/entries', undefined, {
      query: { status: 'CANCELLED', q: '5678' },
    });
    expect(last4.body.data.length).toBeGreaterThan(0);
    const old = new Date(now().getTime() - 8 * 86_400_000).toISOString();
    const range = await g('get', '/gate/visitors/entries', undefined, { query: { from: old } });
    expect(range.body.code).toBe('BUSINESS_RULE_FAILED');
    expect((await g('get', '/gate/visitors/entries/99999999')).body.code).toBe('VISITOR_ENTRY_NOT_FOUND');
  });

  it('lookup: known visitor, blacklist WATCH counted, passes valid today; exactly one key', async () => {
    const be = await BlacklistEntry.create({
      societyId: w.sid,
      personName: null,
      mobileHash: mobileHash(w.sid, '9812345678'),
      mobileLast4: '5678',
      vehicleNumber: null,
      action: 'WATCH',
      reason: 'Argued with staff',
      photoFileId: null,
      subjectId: null,
      expiresAt: null,
      removedAt: null,
      removedBy: null,
      removeReason: null,
      lastHitAt: null,
      createdBy: null,
      updatedBy: null,
    });
    const start = new Date(now().getTime() + 30 * 60_000);
    await gateTx(t =>
      createPass(
        w.resident,
        {
          passType: 'ONE_TIME',
          unitId: w.a101,
          visitorType: 'GUEST',
          visitorName: 'Rahul Mehta',
          visitorMobile: '9812345678',
          validFrom: start,
          validUntil: new Date(start.getTime() + 3_600_000),
        },
        { admin: false },
        t,
      ),
    );
    const r = await g('get', '/gate/visitors/lookup', undefined, { query: { mobile: '+91 98123 45678' } });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body.data.visitor).toMatchObject({
      name: 'Cancel Me', // the latest walk-in renamed the profile (upsert by mobile)
      mobileMasked: '98XXXXX678',
      lastUnitLabel: 'A-101',
    });
    expect(r.body.data.visitor.mobile).toBeUndefined();
    expect(r.body.data.blacklist).toMatchObject({ entryId: be.id, action: 'WATCH', mobileLast4: '5678' });
    expect(r.body.data.passesValidToday).toHaveLength(1);
    expect((await BlacklistEntry.findByPk(be.id))!.hitCount).toBe(1);
    const unknown = await g('get', '/gate/visitors/lookup', undefined, { query: { mobile: '9000000001' } });
    expect(unknown.body.data.visitor).toBeNull();
    expect((await g('get', '/gate/visitors/lookup', undefined, { query: {} })).status).toBe(400);
    await be.update({ status: 'REMOVED' });
  });
});

describe('passes at the gate (8.5.5, 8.5.6, BR-17-33)', () => {
  it('verify by code, admit 201, used pass 409; 10 wrong codes block code entry on the device (QR still works)', async () => {
    await resetRateLimits();
    const p = await gateTx(t =>
      createPass(
        w.resident,
        {
          passType: 'ONE_TIME',
          unitId: w.a101,
          visitorType: 'GUEST',
          visitorName: 'Asha Patil',
          visitorMobile: '9812300001',
          guestCount: 2,
          validFrom: now(),
          validUntil: new Date(now().getTime() + 3_600_000),
        },
        { admin: false },
        t,
      ),
    );
    const v = await g('post', '/gate/passes/verify', { code: p.code });
    expect(v.status, JSON.stringify(v.body)).toBe(200);
    expect(v.body.data).toMatchObject({ passId: p.id, unitLabel: 'A-101', guestCount: 2, entriesUsed: 0 });
    expect((await g('post', '/gate/passes/verify', { code: p.code, qrToken: p.qrToken })).status).toBe(400);
    const body = { code: p.code, clientEventId: ceid(), guestCount: 2 };
    const a = await g('post', '/gate/passes/admit', body, { headers: idem() });
    expect(a.status, JSON.stringify(a.body)).toBe(201);
    expect(a.body.data.entry).toMatchObject({ status: 'INSIDE', source: 'PASS', passId: p.id });
    expect(a.body.data.pass).toMatchObject({ id: p.id, status: 'USED', entriesUsed: 1 });
    expect((await g('post', '/gate/passes/admit', body, { headers: idem() })).body.data.duplicate).toBe(true);
    const used = await g('post', '/gate/passes/verify', { code: p.code });
    expect(used.status).toBe(409);
    expect(used.body.code).toBe('PASS_USED');

    const codes: number[] = [];
    for (let i = 0; i < 10; i++) {
      const r = await g('post', '/gate/passes/verify', { code: String(100000 + i) });
      codes.push(r.status);
    }
    expect(codes.every(s => s === 422)).toBe(true);
    const blocked = await g('post', '/gate/passes/verify', { code: p.code });
    expect(blocked.status).toBe(429);
    expect(blocked.body.code).toBe('RATE_LIMITED');
    const qr = await g('post', '/gate/passes/verify', { qrToken: p.qrToken });
    expect(qr.body.code).toBe('PASS_USED'); // QR scans are not limited
    await resetRateLimits();
  });
});

describe('time-out, resend and check-in (BR-17-20, BR-17-22)', () => {
  const waiting = async (name: string) => {
    const r = await g('post', '/gate/visitors/entries', walkInBody({ name, mobile: '9812311111' }), {
      headers: idem(),
    });
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    return r.body.data.entries[0].id as number;
  };
  const timeOut = async (id: number) => {
    await VisitorEntry.update({ approvalExpiresAt: new Date(now().getTime() - 1000) }, { where: { id } });
    expect(await gateTx(t => timeOutEntry(w.guard, id, t))).toBe(true);
  };

  it('TIMED_OUT → resend → WAITING twice; the third resend is 422 APPROVAL_RESEND_LIMIT', async () => {
    const id = await waiting('Resend Guest');
    await timeOut(id);
    for (let i = 0; i < 2; i++) {
      const r = await g('post', `/gate/visitors/entries/${id}/resend`, {});
      expect(r.status, JSON.stringify(r.body)).toBe(200);
      expect(r.body.data.status).toBe('WAITING');
      await timeOut(id);
    }
    const limit = await g('post', `/gate/visitors/entries/${id}/resend`, {});
    expect(limit.status).toBe(422);
    expect(limit.body.code).toBe('APPROVAL_RESEND_LIMIT');
    const deny = await g('post', `/gate/visitors/entries/${id}/record-decision`, {
      decision: 'DENY',
      decisionNote: 'Resident not answering',
    });
    expect(deny.status, JSON.stringify(deny.body)).toBe(200);
    expect(deny.body.data.status).toBe('DENIED');
    expect((await g('post', `/gate/visitors/entries/${id}/cancel`, { reason: 'Left' })).body.code).toBe(
      'INVALID_STATE',
    );
  });

  it('APPROVED by the resident → check-in INSIDE with guest count; after 60 minutes 422 APPROVAL_WINDOW_PASSED', async () => {
    const id = await waiting('Approved Guest');
    expect((await g('post', `/gate/visitors/entries/${id}/check-in`, {})).body.code).toBe('INVALID_STATE');
    await gateTx(t => decideByResident(w.resident, id, { decision: 'APPROVE', source: 'APP' }, t));
    const c = await g('post', `/gate/visitors/entries/${id}/check-in`, {
      guestCount: 3,
      vehicleNumber: 'mh 12 ab 1234',
    });
    expect(c.status, JSON.stringify(c.body)).toBe(200);
    expect(c.body.data).toMatchObject({ status: 'INSIDE', guestCount: 3, vehicleNumber: 'MH12AB1234' });

    const late = await waiting('Late Guest');
    await gateTx(t => decideByResident(w.resident, late, { decision: 'APPROVE', source: 'APP' }, t));
    await VisitorEntry.update(
      { decidedAt: new Date(now().getTime() - 61 * 60_000) },
      { where: { id: late } },
    );
    const r = await g('post', `/gate/visitors/entries/${late}/check-in`, {});
    expect(r.status).toBe(422);
    expect(r.body.code).toBe('APPROVAL_WINDOW_PASSED');
    const cancel = await g('post', `/gate/visitors/entries/${late}/cancel`, { reason: 'Did not come' });
    expect(cancel.body.data.status).toBe('CANCELLED');
  });

  it('late photo: an entry without a photo gets one once (FILE_NOT_LINKABLE for a foreign file); lookup by vehicle has lastPhotoUrl', async () => {
    const discretion = await g(
      'post',
      '/gate/visitors/entries',
      walkInBody({ visitorType: 'CAB', admitMode: 'GUARD_DISCRETION', photoFileId: undefined }),
      { headers: idem() },
    );
    expect(discretion.status).toBe(422);
    expect(discretion.body.code).toBe('GUARD_DISCRETION_NOT_ALLOWED');
    const noPhoto = await g('post', '/gate/visitors/entries', walkInBody({ photoFileId: undefined }), {
      headers: idem(),
    });
    expect(noPhoto.status).toBe(422);
    expect(noPhoto.body.code).toBe('PHOTO_REQUIRED');
    const r = await g(
      'post',
      '/gate/visitors/entries',
      walkInBody({
        name: 'Photo Later',
        mobile: '9812322222',
        visitorType: 'CAB',
        admitMode: 'PHONE_APPROVED',
        decidedByName: 'Riya Shah',
        vehicleNumber: 'MH14CD5678',
        photoFileId: undefined,
      }),
      { headers: idem() },
    );
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    const id = r.body.data.entries[0].id;
    expect(r.body.data.entries[0].status).toBe('INSIDE');
    const foreign = await g('post', `/gate/visitors/entries/${id}/photo`, {
      photoFileId: gateFile(w.sid, w.residentId),
    });
    expect(foreign.status).toBe(422);
    expect(foreign.body.code).toBe('FILE_NOT_LINKABLE');
    const ph = await g('post', `/gate/visitors/entries/${id}/photo`, {
      photoFileId: gateFile(w.sid, guardUserId),
    });
    expect(ph.status, JSON.stringify(ph.body)).toBe(200);
    const detail = await g('get', `/gate/visitors/entries/${id}`);
    expect(detail.body.data.photoUrl).toMatch(/\/files\//);
    const look = await g('get', '/gate/visitors/lookup', undefined, {
      query: { vehicleNumber: 'mh 14 cd 5678' },
    });
    expect(look.status, JSON.stringify(look.body)).toBe(200);
    expect(look.body.data.visitor).toMatchObject({ name: 'Photo Later', mobileMasked: '98XXXXX222' });
    expect(look.body.data.visitor.lastPhotoUrl).toMatch(/\/files\//);
    expect(look.body.data.passesValidToday).toEqual([]);
    const both = await g('get', '/gate/visitors/lookup', undefined, {
      query: { mobile: '9812322222', vehicleNumber: 'MH14CD5678' },
    });
    expect(both.status).toBe(400);
  });

  it('overstayOnly lists INSIDE entries past their expected minutes', async () => {
    const r = await g(
      'post',
      '/gate/visitors/entries',
      walkInBody({
        name: 'Long Stay',
        mobile: '9812333333',
        admitMode: 'PHONE_APPROVED',
        decidedByName: 'Riya Shah',
        expectedMinutes: 5,
      }),
      { headers: idem() },
    );
    const id = r.body.data.entries[0].id;
    await VisitorEntry.update({ checkedInAt: new Date(now().getTime() - 30 * 60_000) }, { where: { id } });
    const list = await g('get', '/gate/visitors/entries', undefined, { query: { overstayOnly: 'true' } });
    expect(list.status, JSON.stringify(list.body)).toBe(200);
    expect(list.body.data.map((e: { id: number }) => e.id)).toContain(id);
  });
});

describe('tenant isolation of the 17.2 gate visitor id routes (section 13)', () => {
  it("another society's entry id is 404 VISITOR_ENTRY_NOT_FOUND on every route; its device cookie is DEVICE_NOT_PAIRED here", async () => {
    const other = (await gateTx(t =>
      createWalkIn(
        w2.guard,
        w2.site,
        {
          clientEventId: ceid(),
          visitorType: 'GUEST',
          name: 'Other Society',
          mobile: '9812377777',
          unitIds: [w2.a101],
          admitMode: 'REQUEST_APPROVAL',
          photoFileId: gateFile(w2.sid, w2.guardId),
        },
        t,
      ),
    )) as WalkInResult;
    const eid = other.entries[0]!.id;
    const cases: [string, string, unknown][] = [
      ['get', `/gate/visitors/entries/${eid}`, undefined],
      ['post', `/gate/visitors/entries/${eid}/resend`, {}],
      [
        'post',
        `/gate/visitors/entries/${eid}/record-decision`,
        { decision: 'DENY', decisionNote: 'Not expected' },
      ],
      ['post', `/gate/visitors/entries/${eid}/cancel`, { reason: 'Left' }],
      ['post', `/gate/visitors/entries/${eid}/check-in`, {}],
      ['post', `/gate/visitors/entries/${eid}/exit`, {}],
      ['post', `/gate/visitors/entries/${eid}/photo`, { photoFileId: gateFile(w.sid, guardUserId) }],
    ];
    for (const [m, path, body] of cases) {
      const r = await g(m as 'get', path, body);
      expect(r.status, `${m} ${path} ${JSON.stringify(r.body)}`).toBe(404);
      expect(r.body.code).toBe('VISITOR_ENTRY_NOT_FOUND');
    }
    expect((await VisitorEntry.findByPk(eid))!.status).toBe('WAITING');
    const list = await g('get', '/gate/visitors/entries', undefined, { query: { q: 'Other Society' } });
    expect(list.body.data).toEqual([]);
    const foreign = as({ ...guardCookies, sa_gate_device: w2.deviceToken }, 'GATE');
    expect((await foreign('get', '/gate/visitors/entries')).body.code).toBe('DEVICE_NOT_PAIRED');
  });
});

describe('plan gates (402 FEATURE_NOT_IN_PLAN)', () => {
  it('walk-in off blocks the visitor writes; pre-approved off blocks verify and admit', async () => {
    await featureOff(w.sid, 'visitor.pre_approved_invites');
    const v = await g('post', '/gate/passes/verify', { qrToken: `${'a'.repeat(30)}.${'b'.repeat(30)}` });
    expect(v.status).toBe(402);
    expect(v.body.code).toBe('FEATURE_NOT_IN_PLAN');
    const a = await g(
      'post',
      '/gate/passes/admit',
      { qrToken: `${'a'.repeat(30)}.${'b'.repeat(30)}`, clientEventId: ceid() },
      { headers: idem() },
    );
    expect(a.body.code).toBe('FEATURE_NOT_IN_PLAN');
    await featureOff(w.sid, 'visitor.walk_in_with_resident_approval');
    const r = await g('post', '/gate/visitors/entries', walkInBody(), { headers: idem() });
    expect(r.status).toBe(402);
    expect(r.body.code).toBe('FEATURE_NOT_IN_PLAN');
    const ex = await g('post', '/gate/visitors/entries/1/exit', {});
    expect(ex.body.code).toBe('FEATURE_NOT_IN_PLAN');
  });
});
