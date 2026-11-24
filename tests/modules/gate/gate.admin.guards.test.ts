import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { BlacklistEntry, Society, VisitorEntry, closeDb } from '../../../src/models';
import { now } from '../../../src/lib/clock';
import { resetRateLimits } from '../../../src/middlewares/rateLimit.middleware';
import { listRoutes } from '../../../src/modules/access-control/access-control.registry';
import { invalidateSociety } from '../../../src/modules/access-control/access-control.public';
import { gateTx } from '../../../src/modules/gate/gate.shared';
import { checkInEntry, createWalkIn, decideByResident } from '../../../src/modules/gate/gate.visitors.core';
import { sequelize } from '../../../src/models';
import type { WalkInResult } from '../../../src/modules/gate/gate.types';
import { app } from '../../helpers/auth';
import { idem, lifecycleColumns } from '../../helpers/access';
import { ceid, gateFile, gateHttp, gateWorld, resetGate, type GateWorld } from '../../helpers/gate';

/**
 * Part 17.3 admin routes: route metadata (8.1, section 13), plan gates (402), suspended society (BR-17-61), export limits (8.11.2), photo link 404
 * (BR-17-60), unknown ids, idempotent replay and RECURRING passes with day names (README response contract).
 */
afterAll(closeDb);

let w: GateWorld;
let http: Awaited<ReturnType<typeof gateHttp>>;
beforeAll(async () => {
  await resetGate();
  w = await gateWorld('PREMIUM');
  http = await gateHttp(w);
}, 180_000);

const insideEntry = async (name: string, mobile: string) => {
  const e = (
    (await gateTx(t =>
      createWalkIn(
        w.guard,
        w.site,
        {
          clientEventId: ceid(),
          visitorType: 'GUEST',
          name,
          mobile,
          unitIds: [w.a101],
          admitMode: 'REQUEST_APPROVAL',
          photoFileId: gateFile(w.sid, w.guardId),
          purpose: 'Visit',
        },
        t,
      ),
    )) as WalkInResult
  ).entries[0]!;
  await gateTx(t => decideByResident(w.resident, e.id, { decision: 'APPROVE' }, t));
  await sequelize.transaction(t => checkInEntry(w.guard, w.site, e.id, {}, t));
  return e;
};

describe('route registry (8.1 admin rows, section 13)', () => {
  it('permissions, features, Idem, Allow and noSupportAccess as the spec says', () => {
    const routes = listRoutes(app);
    const rows: [
      string,
      string,
      string | string[],
      string[],
      { idem?: boolean; allow?: boolean; nsa?: boolean },
    ][] = [
      [
        'GET',
        '/visitors/entries/:id/mobile',
        ['security.visitors.view', 'residents.contacts.view'],
        ['visitor.visitor_types_purpose'],
        { nsa: true },
      ],
      ['GET', '/visitors/summary', 'security.visitors.view', ['visitor.gate_dashboard'], {}],
      ['GET', '/visitors/entries', 'security.visitors.view', ['visitor.visitor_types_purpose'], {}],
      ['GET', '/visitors/entries/export', 'security.visitors.export', ['visitor.visitor_types_purpose'], {}],
      ['GET', '/visitors/entries/:id', 'security.visitors.view', ['visitor.visitor_types_purpose'], {}],
      [
        'GET',
        '/visitors/entries/:id/photo-url',
        'security.visitors.view',
        ['visitor.visitor_types_purpose'],
        { nsa: true },
      ],
      [
        'POST',
        '/visitors/entries/:id/exit',
        'security.visitors.edit',
        ['visitor.walk_in_with_resident_approval'],
        { allow: true },
      ],
      ['GET', '/visitors/passes', 'security.visitors.view', ['visitor.pre_approved_invites'], {}],
      [
        'POST',
        '/visitors/passes',
        'security.visitors.edit',
        ['visitor.pre_approved_invites'],
        { idem: true },
      ],
      ['POST', '/visitors/passes/:id/cancel', 'security.visitors.edit', [], {}],
      ['GET', '/visitors/deliveries', 'security.visitors.view', ['visitor.leave_at_gate_parcel_room'], {}],
      [
        'POST',
        '/visitors/deliveries/:id/return',
        'security.visitors.edit',
        ['visitor.leave_at_gate_parcel_room'],
        {},
      ],
      ['GET', '/visitors/blacklist', 'security.visitors.view', ['visitor.blacklist_watchlist'], {}],
      [
        'POST',
        '/visitors/blacklist',
        'security.visitors.edit',
        ['visitor.blacklist_watchlist'],
        { idem: true },
      ],
      ['PATCH', '/visitors/blacklist/:id', 'security.visitors.edit', ['visitor.blacklist_watchlist'], {}],
      ['POST', '/visitors/blacklist/:id/remove', 'security.visitors.edit', [], {}],
    ];
    for (const [m, p, perm, features, o] of rows) {
      const r = routes.find(x => x.method === m && x.path === p);
      expect(r, `${m} ${p}`).toBeDefined();
      expect(r!.kind, `${m} ${p}`).toBe('society');
      expect(r!.permissions, `${m} ${p}`).toEqual(Array.isArray(perm) ? perm : [perm]);
      expect(r!.features, `${m} ${p}`).toEqual(features);
      expect(r!.idempotent, `${m} ${p} idem`).toBe(!!o.idem);
      expect(r!.allowWhenSuspended, `${m} ${p} allow`).toBe(!!o.allow);
      expect(r!.noSupportAccess, `${m} ${p} nsa`).toBe(!!o.nsa);
      expect(r!.stepUp, `${m} ${p} stepUp`).toBe(false);
    }
    expect(routes.filter(r => /^\/visitors\//.test(r.path)).length).toBe(rows.length);
  });
});

describe('errors of the admin rows', () => {
  it('unknown ids are 404 with the entity code; photo link 404 PHOTO_NOT_AVAILABLE without a photo or after 30 days', async () => {
    expect((await http.admin('get', '/visitors/entries/999999')).body.code).toBe('VISITOR_ENTRY_NOT_FOUND');
    expect(
      (await http.admin('post', '/visitors/deliveries/999999/return', { reason: 'Gone', version: 1 })).body
        .code,
    ).toBe('DELIVERY_NOT_FOUND');
    expect(
      (await http.admin('patch', '/visitors/blacklist/999999', { reason: 'Changed it', version: 1 })).body
        .code,
    ).toBe('BLACKLIST_ENTRY_NOT_FOUND');
    expect(
      (await http.admin('post', '/visitors/blacklist/999999/remove', { reason: 'Changed it', version: 1 }))
        .body.code,
    ).toBe('BLACKLIST_ENTRY_NOT_FOUND');

    const e = await insideEntry('Photo Less', '9812300101');
    const okUrl = await http.admin('get', `/visitors/entries/${e.id}/photo-url`);
    expect(okUrl.status, JSON.stringify(okUrl.body)).toBe(200);
    expect(typeof okUrl.body.data.url).toBe('string');
    await sequelize.query('UPDATE visitor_entries SET createdAt = ? WHERE id = ?', {
      replacements: [new Date(now().getTime() - 31 * 86_400_000), e.id],
    });
    const old = await http.admin('get', `/visitors/entries/${e.id}/photo-url`);
    expect([old.status, old.body.code]).toEqual([404, 'PHOTO_NOT_AVAILABLE']);
    await VisitorEntry.update({ photoFileId: null }, { where: { id: e.id } });
    const none = await http.admin('get', `/visitors/entries/${e.id}/photo-url`);
    expect([none.status, none.body.code]).toEqual([404, 'PHOTO_NOT_AVAILABLE']);
  });

  it('export: 422 EXPORT_TOO_LARGE above 10,000 rows, 429 after 10 exports in an hour', async () => {
    await resetRateLimits();
    const spy = vi.spyOn(VisitorEntry, 'count').mockResolvedValueOnce(10_001 as never);
    const big = await http.admin('get', '/visitors/entries/export');
    spy.mockRestore();
    expect([big.status, big.body.code]).toEqual([422, 'EXPORT_TOO_LARGE']);
    await resetRateLimits();
    for (let i = 0; i < 10; i += 1)
      expect((await http.admin('get', '/visitors/entries/export')).status).toBe(200);
    const eleventh = await http.admin('get', '/visitors/entries/export');
    expect([eleventh.status, eleventh.body.code]).toEqual([429, 'RATE_LIMITED']);
    await resetRateLimits();
  });

  it('idempotent replay of POST /visitors/blacklist creates one row; RECURRING pass sends and returns day names', async () => {
    const h = idem();
    const body = { vehicleNumber: 'MH12 AB 4321', action: 'WATCH', reason: 'Parked in the fire lane' };
    const a = await http.admin('post', '/visitors/blacklist', body, { headers: h });
    const b = await http.admin('post', '/visitors/blacklist', body, { headers: h });
    expect([a.status, b.status]).toEqual([201, 201]);
    expect(b.body.data.id).toBe(a.body.data.id);
    expect(await BlacklistEntry.count({ where: { societyId: w.sid, vehicleNumber: 'MH12AB4321' } })).toBe(1);

    const pass = await http.admin(
      'post',
      '/visitors/passes',
      {
        passType: 'RECURRING',
        unitId: w.a101,
        visitorType: 'SERVICE',
        visitorName: 'Maid Sunita',
        startDate: '2026-11-02',
        endDate: '2026-11-30',
        daysOfWeek: ['MON', 'WED', 'FRI'],
        windowStart: '07:00',
        windowEnd: '10:00',
      },
      { headers: idem() },
    );
    expect(pass.status, JSON.stringify(pass.body)).toBe(201);
    expect(pass.body.data.daysOfWeek).toEqual(['MON', 'WED', 'FRI']);
    expect(pass.body.data).not.toHaveProperty('code');
    const bad = await http.admin(
      'post',
      '/visitors/passes',
      {
        passType: 'RECURRING',
        unitId: w.a101,
        visitorType: 'SERVICE',
        visitorName: 'Maid Sunita',
        startDate: '2026-11-02',
        endDate: '2026-11-30',
        daysOfWeek: [1, 3],
        windowStart: '07:00',
        windowEnd: '10:00',
      },
      { headers: idem() },
    );
    expect(bad.status).toBe(400);
  });
});

describe('suspended society (BR-17-61)', () => {
  it('admin exit stays open; other admin writes are 423 SOCIETY_SUSPENDED; reads work', async () => {
    const e = await insideEntry('Late Leaver', '9812300102');
    await Society.update(lifecycleColumns('SUSPENDED') as never, { where: { id: w.sid } });
    await invalidateSociety(w.sid);
    try {
      expect((await http.admin('get', '/visitors/entries')).status).toBe(200);
      const writes: [string, string, unknown][] = [
        [
          'post',
          '/visitors/blacklist',
          { personName: 'Some One', action: 'WATCH', reason: 'Seen loitering' },
        ],
        [
          'post',
          '/visitors/passes',
          {
            passType: 'ONE_TIME',
            unitId: w.a101,
            visitorType: 'GUEST',
            visitorName: 'Guest Suspended',
            validFrom: new Date(now().getTime() + 3_600_000).toISOString(),
            validUntil: new Date(now().getTime() + 7_200_000).toISOString(),
          },
        ],
      ];
      for (const [m, p, body] of writes) {
        const r = await http.admin(m as 'post', p, body, { headers: idem() });
        expect([p, r.status, r.body.code]).toEqual([p, 423, 'SOCIETY_SUSPENDED']);
      }
      const ver = (await VisitorEntry.findByPk(e.id))!.version;
      const ex = await http.admin('post', `/visitors/entries/${e.id}/exit`, {
        reason: 'Closing stale',
        version: ver,
      });
      expect(ex.status, JSON.stringify(ex.body)).toBe(200);
      expect(ex.body.data.status).toBe('EXITED');
    } finally {
      await Society.update(lifecycleColumns('ACTIVE') as never, { where: { id: w.sid } });
      await invalidateSociety(w.sid);
    }
  });
});

describe('plan gates (402 FEATURE_NOT_IN_PLAN)', () => {
  it('Starter has no visitor log, dashboard or blacklist; Standard has no society-hosted pass', async () => {
    const s = await gateWorld('STARTER');
    const sh = await gateHttp(s);
    for (const [m, p, body] of [
      ['get', '/visitors/summary', undefined],
      ['get', '/visitors/entries', undefined],
      ['get', '/visitors/blacklist', undefined],
      ['get', '/visitors/passes', undefined],
      ['get', '/visitors/deliveries', undefined],
      ['post', '/visitors/blacklist', { personName: 'Some One', action: 'WATCH', reason: 'Seen loitering' }],
    ] as const) {
      const r = await sh.admin(m, p, body, { headers: idem() });
      expect([p, r.status, r.body.code]).toEqual([p, 402, 'FEATURE_NOT_IN_PLAN']);
    }

    const std = await gateWorld('STANDARD');
    const th = await gateHttp(std);
    const r = await th.admin(
      'post',
      '/visitors/passes',
      {
        passType: 'ONE_TIME',
        hostType: 'SOCIETY',
        visitorType: 'GUEST',
        visitorName: 'Event Guest',
        validFrom: new Date(now().getTime() + 3_600_000).toISOString(),
        validUntil: new Date(now().getTime() + 7_200_000).toISOString(),
      },
      { headers: idem() },
    );
    expect([r.status, r.body.code]).toEqual([402, 'FEATURE_NOT_IN_PLAN']);
    expect((await th.admin('get', '/visitors/summary')).status).toBe(200);
  }, 180_000);
});
