import { beforeAll, describe, expect, it } from 'vitest';
import { AuditLog, BlacklistEntry, Delivery, VisitorEntry } from '../../../src/models';
import { now } from '../../../src/lib/clock';
import { as, idem, login, memberUser } from '../../helpers/access';
import { featureOff } from '../../helpers/society-setup';
import { ceid, gateFile, gateWorld, resetGate, type GateWorld } from '../../helpers/gate';
import { gateTx } from '../../../src/modules/gate/gate.shared';
import { createPass } from '../../../src/modules/gate/gate.passes.core';
import { mobileHash, offlineHash } from '../../../src/modules/gate/gate.crypto';
import { resetRateLimits } from '../../../src/middlewares/rateLimit.middleware';

/** Part 17.2 gate routes over HTTP: device middleware, permissions, plan gates, walk-in, actions, passes, BR-17-33, lookup, detail, isolation. */
let w: GateWorld;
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
  const guard = await memberUser(w.society, 'guard', { name: 'Gate Guard' });
  guardUserId = guard.id;
  const cookies = await login(guard, { app: 'GATE' });
  guardCookies = cookies;
  noDevice = as({ ...cookies }, 'GATE');
  g = as({ ...cookies, sa_gate_device: w.deviceToken }, 'GATE');
}, 180_000);

describe('device, permission and plan guards', () => {
  it('BR-17-1: no device cookie is 401 DEVICE_NOT_PAIRED; a resident has no gate permission', async () => {
    const r = await noDevice('get', '/gate/summary');
    expect(r.status).toBe(401);
    expect(r.body.code).toBe('DEVICE_NOT_PAIRED');
    const bad = await as({ ...guardCookies, sa_gate_device: 'x'.repeat(43) }, 'GATE')('get', '/gate/summary');
    expect(bad.body.code).toBe('DEVICE_NOT_PAIRED');
    const ok = await g('get', '/gate/summary');
    expect(ok.status, JSON.stringify(ok.body)).toBe(200);
    expect(ok.body.data).toMatchObject({
      insideNow: 0,
      waitingNow: 0,
      parcelsAtGate: 0,
      gateNodeId: w.gate1,
    });
  });
});

describe('permission with a paired device', () => {
  it('a member without gate permissions gets 403 PERMISSION_DENIED on the 17.2 routes even with the device cookie', async () => {
    const cm = await memberUser(w.society, 'committee_member', { name: 'Committee' });
    const c = as({ ...(await login(cm)), sa_gate_device: w.deviceToken });
    for (const [m, path] of [
      ['get', '/gate/summary'],
      ['get', '/gate/bootstrap'],
      ['get', '/gate/visitors/entries'],
      ['post', '/gate/visitors/entries'],
      ['post', '/gate/passes/verify'],
      ['get', '/gate/deliveries'],
      ['post', '/gate/deliveries/1/collect'],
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

describe('deliveries at the gate (8.7)', () => {
  it('receive 201 without the code, list, wrong code 422 with attemptsLeft (persisted), return; replay 200', async () => {
    const body = {
      clientEventId: ceid(),
      unitId: w.a101,
      courierName: 'Amazon',
      shelfLabel: 'S-1',
      packageCount: 2,
    };
    const r = await g('post', '/gate/deliveries', body, { headers: idem() });
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    expect(r.body.data).toMatchObject({ unitLabel: 'A-101', status: 'AT_GATE' });
    expect(JSON.stringify(r.body)).not.toMatch(/collectCode|code"/);
    expect((await g('post', '/gate/deliveries', body, { headers: idem() })).status).toBe(200);
    const id = r.body.data.id;
    const list = await g('get', '/gate/deliveries');
    expect(list.body.data.find((d: { id: number }) => d.id === id)).toMatchObject({
      courierName: 'Amazon',
      packageCount: 2,
      codeLocked: false,
      handoverAllowed: false,
      photoUrl: null,
      ageHours: 0,
    });
    const wrong = await g('post', `/gate/deliveries/${id}/collect`, {
      method: 'CODE',
      code: '0000',
      collectedByName: 'Riya',
    });
    if (wrong.status === 200) return; // 1 in 10,000: the random code was 0000
    expect(wrong.status).toBe(422);
    expect(wrong.body.code).toBe('DELIVERY_CODE_INVALID');
    expect(wrong.body.errors[0].attemptsLeft).toBe(4);
    expect((await Delivery.findByPk(id))!.codeAttempts).toBe(1);
    const override = await g('post', `/gate/deliveries/${id}/collect`, {
      method: 'OVERRIDE',
      collectedByName: 'Riya',
    });
    expect(override.status).toBe(400);
    const ret = await g('post', `/gate/deliveries/${id}/return`, { reason: 'Refused' });
    expect(ret.status, JSON.stringify(ret.body)).toBe(200);
    expect(ret.body.data.status).toBe('RETURNED');
    expect((await g('post', `/gate/deliveries/${id}/return`, { reason: 'Again' })).body.code).toBe(
      'INVALID_STATE',
    );
  });
});

describe('bootstrap, summary and plan gates (8.12)', () => {
  it('bootstrap carries salted hashes only; summary counts; a feature off is 402', async () => {
    const b = await g('get', '/gate/bootstrap');
    expect(b.status, JSON.stringify(b.body)).toBe(200);
    const d = b.body.data;
    expect(d.society.id).toBe(w.sid);
    expect(d.gates.map((x: { id: number }) => x.id)).toEqual([w.gate1, w.gate2]);
    expect(d.units.find((u: { id: number }) => u.id === w.a101).approverCount).toBe(2);
    expect(d.offlineSalt).toBeTruthy();
    expect(d.passPublicKey).toBeTruthy();
    const pass = d.passes[0];
    expect(pass.codeHashOffline).toMatch(/^[0-9a-f]{64}$/);
    expect(JSON.stringify(d)).not.toMatch(/9812345678|codeEnc|mobileHash"/);
    expect(d.revokedPassIds.length).toBeGreaterThan(0); // the used pass of the previous test
    expect(Array.isArray(d.moveRequests) && Array.isArray(d.renovationPermits)).toBe(true);
    const later = await g('get', '/gate/bootstrap', undefined, {
      query: { since: new Date(Date.now() + 60_000).toISOString() },
    });
    expect(later.body.data.passes).toEqual([]);
    expect(offlineHash(d.offlineSalt, 'x')).toMatch(/^[0-9a-f]{64}$/);

    const s = await g('get', '/gate/summary', undefined, { query: { gateNodeId: 'all' } });
    expect(s.body.data.insideNow).toBe(
      await VisitorEntry.count({ where: { societyId: w.sid, status: 'INSIDE' } }),
    );
    expect(s.body.data.waitingNow).toBeGreaterThan(0);

    await featureOff(w.sid, 'visitor.leave_at_gate_parcel_room');
    const off = await g(
      'post',
      '/gate/deliveries',
      { clientEventId: ceid(), unitId: w.a101, courierName: 'Dunzo' },
      { headers: idem() },
    );
    expect(off.status).toBe(402);
    expect(off.body.code).toBe('FEATURE_NOT_IN_PLAN');
  });

  it('unknown vehicle goes to module 19 (no entitlement)', async () => {
    const r = await g('post', '/gate/vehicles/unknown', { vehicleNumber: 'mh 12 ab 1234' });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body.data).toEqual({ vehicleNumber: 'MH12AB1234', reported: true });
    expect(
      (await g('post', '/gate/vehicles/unknown', { vehicleNumber: 'MH12AB1234', visitorEntryId: 99999999 }))
        .body.code,
    ).toBe('VISITOR_ENTRY_NOT_FOUND');
  });
});
