import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AuditLog, Delivery, VisitorEntry, VisitorPass, closeDb } from '../../../src/models';
import { advance, now } from '../../../src/lib/clock';
import { call, events } from '../../helpers/auth';
import { idem } from '../../helpers/access';
import {
  ceid,
  gateFile,
  gateHttp,
  gateWorld,
  householdDeny,
  resetGate,
  type GateWorld,
} from '../../helpers/gate';
import { gateTx } from '../../../src/modules/gate/gate.shared';
import { createWalkIn } from '../../../src/modules/gate/gate.visitors.core';
import { receiveDelivery } from '../../../src/modules/gate/gate.deliveries.core';
import type { WalkInResult } from '../../../src/modules/gate/gate.types';

/** Part 17.3 resident routes (8.10, 8.7.4; T17-01, T17-03, T17-33, T17-34). One world for the file. */
let w: GateWorld;
let http: Awaited<ReturnType<typeof gateHttp>>;

afterAll(closeDb);
beforeAll(async () => {
  await resetGate();
  w = await gateWorld('PREMIUM');
  http = await gateHttp(w);
  await householdDeny(w, w.resident2Id, ['resident.visitors.approve', 'resident.visitors.create']);
}, 180_000);

const walkIn = async (unitId = w.a101, photo = true, visitorType = 'GUEST') =>
  (
    (await gateTx(t =>
      createWalkIn(
        w.guard,
        w.site,
        {
          clientEventId: ceid(),
          visitorType: visitorType as 'GUEST',
          name: 'Rahul Mehta',
          mobile: '9812345678',
          unitIds: [unitId],
          admitMode: 'REQUEST_APPROVAL',
          photoFileId: photo ? gateFile(w.sid, w.guardId) : null,
          purpose: 'Meeting',
        },
        t,
      ),
    )) as WalkInResult
  ).entries[0]!;

describe('visits and decisions (8.10.1, 8.10.2)', () => {
  it('lists my visits, approves through the API, first decision wins, other units 404', async () => {
    const e = await walkIn();
    const list = await http.res('get', '/me/visitors', undefined, { query: { status: 'WAITING' } });
    expect(list.status, JSON.stringify(list.body)).toBe(200);
    expect(list.body.data.map((x: { id: number }) => x.id)).toContain(e.id);
    expect(list.body.data[0]).not.toHaveProperty('watchlist');
    expect(list.body.data[0]).not.toHaveProperty('syncConflict');
    expect(JSON.stringify(list.body)).not.toContain('9812345678');
    expect(list.body.pagination).toMatchObject({ page: 1, limit: 20 });

    // another unit's resident: empty list for my unit id, 404 on the entry and its actions (T17-33)
    const otherList = await http.other('get', '/me/visitors', undefined, {
      query: { unitId: String(w.a101) },
    });
    expect(otherList.body.data).toEqual([]);
    expect((await http.other('get', `/me/visitors/${e.id}`)).body.code).toBe('VISITOR_ENTRY_NOT_FOUND');
    expect((await http.other('post', `/me/visitors/${e.id}/approve`, {})).body.code).toBe(
      'VISITOR_ENTRY_NOT_FOUND',
    );
    // the family member has no approve grant (T17-34)
    const fam = await http.fam('post', `/me/visitors/${e.id}/approve`, {});
    expect(fam.status).toBe(403);
    expect(fam.body.code).toBe('PERMISSION_DENIED');

    events.length = 0;
    const ok = await http.res('post', `/me/visitors/${e.id}/approve`, {});
    expect(ok.status, JSON.stringify(ok.body)).toBe(200);
    expect(ok.body.data).toMatchObject({
      status: 'APPROVED',
      decisionSource: 'APP',
      decidedByName: 'Riya Shah',
    });
    expect(events.some(x => x.room === `unit:${w.a101}` && x.event === 'visitor.decided')).toBe(true);
    expect(events.some(x => x.room === `society:${w.sid}:gate` && x.event === 'gate.visitor.updated')).toBe(
      true,
    );
    const again = await http.res('post', `/me/visitors/${e.id}/deny`, { reason: 'Changed mind' });
    expect(again.status).toBe(409);
    expect(again.body.code).toBe('VISITOR_ALREADY_DECIDED');
    expect(
      await AuditLog.count({ where: { action: 'gate.visitor_entry.decided', entityId: String(e.id) } }),
    ).toBe(1);

    const detail = await http.res('get', `/me/visitors/${e.id}`);
    expect(detail.body.data.status).toBe('APPROVED');
    const photo = await http.res('get', `/me/visitors/${e.id}/photo-url`);
    expect(photo.status, JSON.stringify(photo.body)).toBe(200);
    expect(photo.body.data.url).toBeTruthy();
    expect((await http.res('post', `/me/visitors/${e.id}/deny`, { extra: 1 })).status).toBe(400);
  });

  it('deny with a reason; a late decision commits TIMED_OUT and answers 409 (T17-03); no photo is 404', async () => {
    const d = await walkIn(w.a101, false, 'CAB');
    const denied = await http.res('post', `/me/visitors/${d.id}/deny`, { reason: 'Not expected' });
    expect(denied.body.data).toMatchObject({ status: 'DENIED', decisionNote: 'Not expected' });
    const photo = await http.res('get', `/me/visitors/${d.id}/photo-url`);
    expect(photo.status).toBe(404);
    expect(photo.body.code).toBe('PHOTO_NOT_AVAILABLE');

    const late = await walkIn();
    advance(10 * 60_000);
    const r = await http.res('post', `/me/visitors/${late.id}/approve`, {});
    expect(r.status).toBe(409);
    expect(r.body.code).toBe('APPROVAL_TIMED_OUT');
    expect((await VisitorEntry.findByPk(late.id))!.status).toBe('TIMED_OUT');
    // older than 365 days is refused (BR-17-27)
    const old = await http.res('get', '/me/visitors', undefined, { query: { from: '2025-01-01' } });
    expect(old.status).toBe(422);
    expect(old.body.code).toBe('BUSINESS_RULE_FAILED');
  });
});

describe('passes (8.10.3, 8.10.4)', () => {
  it('create, read with code and QR, list, regenerate, cancel; other units 404 and empty', async () => {
    const start = new Date(now().getTime() + 3_600_000).toISOString();
    const until = new Date(now().getTime() + 5 * 3_600_000).toISOString();
    const body = {
      passType: 'ONE_TIME',
      unitId: w.a101,
      visitorType: 'GUEST',
      visitorName: 'Asha Patil',
      visitorMobile: '9812300001',
      guestCount: 2,
      validFrom: start,
      validUntil: until,
    };
    expect((await http.res('post', '/me/visitor-passes', body)).status).toBe(400); // no Idempotency-Key
    expect(
      (await http.res('post', '/me/visitor-passes', { ...body, hostType: 'SOCIETY' }, { headers: idem() }))
        .status,
    ).toBe(400);
    expect(
      (await http.res('post', '/me/visitor-passes', { ...body, passType: 'RECURRING' }, { headers: idem() }))
        .status,
    ).toBe(400);
    const made = await http.res('post', '/me/visitor-passes', body, { headers: idem() });
    expect(made.status, JSON.stringify(made.body)).toBe(201);
    expect(made.body.data).toMatchObject({
      passType: 'ONE_TIME',
      status: 'ACTIVE',
      unitLabel: 'A-101',
      version: 1,
    });
    expect(made.body.data.code).toMatch(/^\d{6}$/);
    expect(made.body.data.qrToken).toContain('.');
    const id = made.body.data.id as number;
    const audit = await AuditLog.findOne({
      where: { action: 'gate.visitor_pass.created', entityId: String(id) },
    });
    expect(JSON.stringify(audit)).not.toContain(made.body.data.code);

    const one = await http.res('get', `/me/visitor-passes/${id}`);
    expect(one.body.data).toMatchObject({ code: made.body.data.code, visitorMobile: '9812300001' });
    expect(one.body.data.daysOfWeek).toBeNull();
    // the family member sees the pass but not the typed mobile; no create (no grant)
    const famOne = await http.fam('get', `/me/visitor-passes/${id}`);
    expect(famOne.body.data.visitorMobile).toBeUndefined();
    expect(famOne.body.data.visitorMobileMasked).toBe('98XXXXX001');
    expect((await http.fam('post', '/me/visitor-passes', body, { headers: idem() })).status).toBe(403);

    expect((await http.other('get', `/me/visitor-passes/${id}`)).body.code).toBe('PASS_NOT_FOUND');
    expect(
      (await http.other('get', '/me/visitor-passes', undefined, { query: { unitId: String(w.a101) } })).body
        .data,
    ).toEqual([]);
    expect((await http.other('post', '/me/visitor-passes', body, { headers: idem() })).body.code).toBe(
      'UNIT_NOT_FOUND',
    );

    const list = await http.res('get', '/me/visitor-passes');
    expect(list.body.data.map((p: { id: number }) => p.id)).toContain(id);
    expect(list.body.data[0]).not.toHaveProperty('code');

    const regen = await http.res('post', `/me/visitor-passes/${id}/regenerate-code`, { version: 1 });
    expect(regen.status, JSON.stringify(regen.body)).toBe(200);
    expect(regen.body.data.version).toBe(2);
    expect(regen.body.data.qrToken).not.toBe(made.body.data.qrToken);
    const stale = await http.res('post', `/me/visitor-passes/${id}/cancel`, { version: 1 });
    expect(stale.body.code).toBe('STALE_VERSION');
    const cancelled = await http.res('post', `/me/visitor-passes/${id}/cancel`, {
      version: 2,
      reason: 'Plans changed',
    });
    expect(cancelled.body.data).toMatchObject({ status: 'CANCELLED', cancelReason: 'Plans changed' });
    const twice = await http.res('post', `/me/visitor-passes/${id}/cancel`, { version: 3 });
    expect(twice.body.code).toBe('INVALID_STATE');
    expect((await VisitorPass.findByPk(id))!.status).toBe('CANCELLED');

    // a recurring pass returns day names
    const rec = await http.res(
      'post',
      '/me/visitor-passes',
      {
        passType: 'RECURRING',
        unitId: w.a101,
        visitorType: 'SERVICE',
        visitorName: 'Maid Sunita',
        startDate: '2026-11-02',
        endDate: '2026-12-31',
        daysOfWeek: ['MON', 'WED', 'FRI'],
        windowStart: '07:00',
        windowEnd: '09:00',
      },
      { headers: idem() },
    );
    expect(rec.status, JSON.stringify(rec.body)).toBe(201);
    const recOne = await http.res('get', `/me/visitor-passes/${rec.body.data.id}`);
    expect(recOne.body.data).toMatchObject({ daysOfWeek: ['MON', 'WED', 'FRI'], windowStart: '07:00' });
  });
});

describe('public pass page (module 25 share link)', () => {
  it('GET /public/passes/:token without sign-in: safe fields, code while ACTIVE; rotated, forged and cancelled tokens', async () => {
    const body = {
      passType: 'ONE_TIME',
      unitId: w.a101,
      visitorType: 'GUEST',
      visitorName: 'Anil Sharma',
      visitorMobile: '9812300002',
      validFrom: new Date(now().getTime() + 3_600_000).toISOString(),
      validUntil: new Date(now().getTime() + 5 * 3_600_000).toISOString(),
    };
    const made = (await http.res('post', '/me/visitor-passes', body, { headers: idem() })).body.data;
    expect(made.shareUrl).toBe(`https://my.societyapp.in/p/${made.qrToken}`);
    const pub = (token: string) => call('get', `/public/passes/${token}`, undefined, { app: 'RESIDENT' });
    const r = await pub(made.qrToken);
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.headers['cache-control']).toBe('no-store');
    expect(r.body.data).toMatchObject({
      societyName: expect.any(String),
      visitorName: 'Anil Sharma',
      passType: 'ONE_TIME',
      status: 'ACTIVE',
      code: made.code,
      qrToken: made.qrToken,
      guestCount: 1,
      daysOfWeek: null,
    });
    expect(r.body.data.validText).toEqual(expect.any(String));
    const json = JSON.stringify(r.body.data);
    for (const leak of ['9812300002', 'A-101', '"id"', 'societyId', 'unitId', 'hostUserId', 'noteForGuard'])
      expect(json).not.toContain(leak);
    // a malformed or forged token
    expect((await pub('nope')).status).toBe(400);
    const forged = `${made.qrToken.split('.')[0]}.${'A'.repeat(86)}`;
    expect((await pub(forged)).body.code).toBe('PASS_NOT_FOUND');
    // a new code makes the old link invalid; a cancelled pass shows its status without the code
    const regen = (await http.res('post', `/me/visitor-passes/${made.id}/regenerate-code`, { version: 1 }))
      .body.data;
    expect((await pub(made.qrToken)).body.code).toBe('PASS_NOT_FOUND');
    await http.res('post', `/me/visitor-passes/${made.id}/cancel`, { version: 2 });
    const gone = await pub(regen.qrToken);
    expect(gone.body.data).toMatchObject({ status: 'CANCELLED', code: null, qrToken: null });
  });
});

describe('parcels (8.7.4)', () => {
  it('my parcels carry the code while AT_GATE; allow handover for 2 hours; other units 404', async () => {
    const d = await gateTx(t =>
      receiveDelivery(w.guard, w.site, { clientEventId: ceid(), unitId: w.a101, courierName: 'Amazon' }, t),
    );
    const id = (d as { id: number }).id;
    const list = await http.res('get', '/me/deliveries');
    expect(list.status, JSON.stringify(list.body)).toBe(200);
    const item = list.body.data.find((x: { id: number }) => x.id === id);
    expect(item.collectCode).toMatch(/^\d{4}$/);
    expect(item.courierName).toBe('Amazon');
    expect((await http.other('get', '/me/deliveries')).body.data).toEqual([]);
    expect(
      (await http.other('post', `/me/deliveries/${id}/allow-handover`, { collectorName: 'Driver' })).body
        .code,
    ).toBe('DELIVERY_NOT_FOUND');
    events.length = 0;
    const ok = await http.res('post', `/me/deliveries/${id}/allow-handover`, {
      collectorName: 'Ramesh driver',
    });
    expect(ok.status, JSON.stringify(ok.body)).toBe(200);
    expect(ok.body.data.handoverAllowed).toBe(true);
    expect((await Delivery.findByPk(id))!.handoverAllowedBy).toBe(w.residentId);
    expect(events.some(x => x.event === 'gate.delivery.updated')).toBe(true);
    expect(
      await AuditLog.count({ where: { action: 'gate.delivery.handover_allowed', entityId: String(id) } }),
    ).toBe(1);
  });
});
