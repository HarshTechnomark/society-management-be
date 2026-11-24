import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { Notification, Society, VisitorEntry, closeDb } from '../../../src/models';
import { advance, now } from '../../../src/lib/clock';
import { invalidateSociety } from '../../../src/modules/access-control/access-control.public';
import { idem, lifecycleColumns } from '../../helpers/access';
import { residentUser } from '../../helpers/residents';
import { makeBuilding, makeUnit, setupSociety } from '../../helpers/society-setup';
import { activeGrant, enterAsSupport, platformAs } from '../../helpers/societies';
import {
  ceid,
  gateFile,
  gateHttp,
  gateWorld,
  householdDeny,
  notifiedUsers,
  resetGate,
  type GateWorld,
} from '../../helpers/gate';
import { gateTx } from '../../../src/modules/gate/gate.shared';
import { createWalkIn } from '../../../src/modules/gate/gate.visitors.core';
import { receiveDelivery, returnDelivery } from '../../../src/modules/gate/gate.deliveries.core';
import { createPass } from '../../../src/modules/gate/gate.passes.core';
import { syncTemplates } from '../../../src/modules/communication/communication.registry';
import { dropTemplateCache } from '../../../src/modules/communication/communication.templates';
import { visitorEntries } from '../../../src/modules/gate/gate.public';
import type { WalkInResult } from '../../../src/modules/gate/gate.types';
import { systemCtx } from '../../../src/types/context';

/**
 * Part 17.3 resident routes, second file: concurrent decisions (T17-02), the WhatsApp channel (8.15 `decideFromChannel`), another society (T17-33,
 * section 13 isolation), plan gates, the suspended allow-list (BR-17-61), support access (section 13) and the error rows of 8.10.3, 8.10.4, 8.7.4.
 */
let w: GateWorld;
let http: Awaited<ReturnType<typeof gateHttp>>;

afterAll(closeDb);
beforeAll(async () => {
  await resetGate();
  w = await gateWorld('PREMIUM');
  http = await gateHttp(w);
}, 180_000);

const setStatus = async (id: number, status: 'ACTIVE' | 'SUSPENDED') => {
  await Society.update(lifecycleColumns(status) as never, { where: { id } });
  await invalidateSociety(id);
};

const walkIn = async (unitId = w.a101) =>
  (
    (await gateTx(t =>
      createWalkIn(
        w.guard,
        w.site,
        {
          clientEventId: ceid(),
          visitorType: 'GUEST',
          name: 'Rahul Mehta',
          mobile: '9812345678',
          unitIds: [unitId],
          admitMode: 'REQUEST_APPROVAL',
          photoFileId: gateFile(w.sid, w.guardId),
          purpose: 'Meeting',
        },
        t,
      ),
    )) as WalkInResult
  ).entries[0]!;

const parcel = async () =>
  (await gateTx(t =>
    receiveDelivery(w.guard, w.site, { clientEventId: ceid(), unitId: w.a101, courierName: 'Flipkart' }, t),
  )) as { id: number };

const passBody = () => ({
  passType: 'ONE_TIME',
  unitId: w.a101,
  visitorType: 'GUEST',
  visitorName: 'Asha Patil',
  validFrom: new Date(now().getTime() + 3_600_000).toISOString(),
  validUntil: new Date(now().getTime() + 5 * 3_600_000).toISOString(),
});

/** A resident of a flat in another society of `plan`. */
async function outsider(plan: 'STARTER' | 'STANDARD') {
  const { society, c } = await setupSociety({ plan, name: `Other ${plan} CHS` });
  const b = await makeBuilding(c, { code: 'B' });
  const u = await makeUnit(c, b.id, '1203', 10);
  return (await residentUser(society, u.id, { name: 'Outside Owner' })).c;
}

describe('decisions (BR-17-19, T17-02, section 10)', () => {
  it('two approvers deciding at once: exactly one wins, the others get 409 with the winner name', async () => {
    const e = await walkIn();
    const calls = await Promise.all(
      Array.from({ length: 6 }, (_, i) =>
        i % 2
          ? http.fam('post', `/me/visitors/${e.id}/deny`, { reason: 'No' })
          : http.res('post', `/me/visitors/${e.id}/approve`, {}),
      ),
    );
    const wins = calls.filter(r => r.status === 200);
    expect(wins).toHaveLength(1);
    const losers = calls.filter(r => r.status !== 200);
    for (const r of losers) {
      expect(r.status).toBe(409);
      expect(r.body.code).toBe('VISITOR_ALREADY_DECIDED');
      expect(r.body.errors[0].decidedByName).toBe(wins[0]!.body.data.decidedByName);
    }
    // the other approver is told in-app (gate.visitor_decided); notify runs after commit, so poll for it
    const winner = wins[0]!.body.data.decidedByName === 'Riya Shah' ? w.residentId : w.resident2Id;
    const other = winner === w.residentId ? w.resident2Id : w.residentId;
    const told = await vi.waitFor(
      async () => {
        const users = await notifiedUsers('gate.visitor_decided');
        expect(users).toContain(other);
        return users;
      },
      { timeout: 10_000, interval: 50 },
    );
    expect(told).not.toContain(winner);
  });
});

describe('WhatsApp replies (8.15 visitorEntries.decideFromChannel)', () => {
  const sys = systemCtx('m16-webhook');
  const reply = (entryId: number, userId: number, decision: 'APPROVE' | 'DENY', societyId = w.sid) =>
    visitorEntries.decideFromChannel(sys, { societyId, entryId, userId, decision, channel: 'WHATSAPP' });

  it('applies the decision with source WHATSAPP; returns codes, never throws', async () => {
    const e = await walkIn();
    // not an approver of the unit, wrong society, unknown entry
    expect(await reply(e.id, http.otherId, 'APPROVE')).toEqual({
      status: 'REJECTED',
      code: 'VISITOR_ENTRY_NOT_FOUND',
    });
    expect((await reply(e.id, w.residentId, 'APPROVE', w.sid + 9999)).code).toBe('VISITOR_ENTRY_NOT_FOUND');
    expect((await reply(999_999, w.residentId, 'APPROVE')).code).toBe('VISITOR_ENTRY_NOT_FOUND');

    expect(await reply(e.id, w.residentId, 'DENY')).toEqual({ status: 'APPLIED', entryStatus: 'DENIED' });
    const row = (await VisitorEntry.findByPk(e.id))!;
    expect(row).toMatchObject({
      status: 'DENIED',
      decisionSource: 'WHATSAPP',
      decidedByUserId: w.residentId,
    });
    expect(await reply(e.id, w.resident2Id, 'APPROVE')).toEqual({
      status: 'REJECTED',
      code: 'VISITOR_ALREADY_DECIDED',
    });
  });

  it('a late reply commits TIMED_OUT and returns APPROVAL_TIMED_OUT', async () => {
    const e = await walkIn();
    advance(10 * 60_000);
    expect(await reply(e.id, w.resident2Id, 'APPROVE')).toEqual({
      status: 'REJECTED',
      code: 'APPROVAL_TIMED_OUT',
    });
    expect((await VisitorEntry.findByPk(e.id))!.status).toBe('TIMED_OUT');
  });
});

describe('pass shared with the visitor (gate.pass_shared)', () => {
  it('SMS is queued; WhatsApp is SKIPPED NOT_OPTED_IN: a visitor is not a user and never opted in (BR-16-21, BR-16-34)', async () => {
    await syncTemplates(); // the dev and test seeds: fake DLT id, WhatsApp template APPROVED (10.2)
    dropTemplateCache();
    const made = await http.res(
      'post',
      '/me/visitor-passes',
      { ...passBody(), visitorMobile: '9811122233' },
      { headers: idem() },
    );
    expect(made.status, JSON.stringify(made.body)).toBe(201);
    const rows = await Notification.findAll({ where: { templateKey: 'gate.pass_shared' } });
    const by = Object.fromEntries(rows.map(r => [r.channel, r]));
    expect(by.SMS?.status).not.toBe('SKIPPED');
    expect(by.WHATSAPP).toMatchObject({ status: 'SKIPPED', skipReason: 'NOT_OPTED_IN' });
  });
});

describe('another society and plans (T17-33, section 13)', () => {
  it('a resident of another society gets 404 on every id route and empty lists', async () => {
    const e = await walkIn();
    const d = await parcel();
    const made = await http.res('post', '/me/visitor-passes', passBody(), { headers: idem() });
    expect(made.status, JSON.stringify(made.body)).toBe(201);
    const pid = made.body.data.id as number;
    const c = await outsider('STANDARD');
    const cases: [string, string, unknown, string][] = [
      ['get', `/me/visitors/${e.id}`, undefined, 'VISITOR_ENTRY_NOT_FOUND'],
      ['get', `/me/visitors/${e.id}/photo-url`, undefined, 'VISITOR_ENTRY_NOT_FOUND'],
      ['post', `/me/visitors/${e.id}/approve`, {}, 'VISITOR_ENTRY_NOT_FOUND'],
      ['post', `/me/visitors/${e.id}/deny`, {}, 'VISITOR_ENTRY_NOT_FOUND'],
      ['get', `/me/visitor-passes/${pid}`, undefined, 'PASS_NOT_FOUND'],
      ['post', `/me/visitor-passes/${pid}/cancel`, { version: 1 }, 'PASS_NOT_FOUND'],
      ['post', `/me/visitor-passes/${pid}/regenerate-code`, { version: 1 }, 'PASS_NOT_FOUND'],
      ['post', `/me/deliveries/${d.id}/allow-handover`, { collectorName: 'Driver' }, 'DELIVERY_NOT_FOUND'],
    ];
    for (const [m, path, body, code] of cases) {
      const r = await c(m as 'get', path, body);
      expect(r.status, `${m} ${path} ${JSON.stringify(r.body)}`).toBe(404);
      expect(r.body.code, `${m} ${path}`).toBe(code);
    }
    for (const path of ['/me/visitors', '/me/visitor-passes', '/me/deliveries']) {
      const r = await c('get', path, undefined, { query: { unitId: String(w.a101) } });
      expect(r.status, path).toBe(200);
      expect(r.body.data, path).toEqual([]);
    }
    expect((await VisitorEntry.findByPk(e.id))!.status).toBe('WAITING');
  });

  it('Starter has no walk-in, pass or parcel features: 402', async () => {
    const c = await outsider('STARTER');
    for (const [m, path, body] of [
      ['get', '/me/visitors', undefined],
      ['get', '/me/visitor-passes', undefined],
      ['post', '/me/visitor-passes', passBody()],
      ['get', '/me/deliveries', undefined],
    ] as const) {
      const r = await c(m, path, body, { headers: idem() });
      expect(r.status, `${m} ${path} ${JSON.stringify(r.body)}`).toBe(402);
      expect(r.body.code).toBe('FEATURE_NOT_IN_PLAN');
    }
  });
});

describe('passes and parcels: error rows (8.10.3, 8.10.4, 8.7.4)', () => {
  it('window invalid, idempotent replay, key reuse, regenerate after cancel', async () => {
    const bad = await http.res(
      'post',
      '/me/visitor-passes',
      { ...passBody(), validUntil: new Date(now().getTime() - 3_600_000).toISOString() },
      { headers: idem() },
    );
    expect([bad.status, bad.body.code]).toEqual([422, 'PASS_WINDOW_INVALID']);

    const h = idem();
    const body = passBody();
    const a = await http.res('post', '/me/visitor-passes', body, { headers: h });
    expect(a.status, JSON.stringify(a.body)).toBe(201);
    const b = await http.res('post', '/me/visitor-passes', body, { headers: h });
    expect(b.body.data.id).toBe(a.body.data.id);
    const reused = await http.res(
      'post',
      '/me/visitor-passes',
      { ...body, visitorName: 'Someone Else' },
      { headers: h },
    );
    expect([reused.status, reused.body.code]).toEqual([409, 'IDEMPOTENCY_KEY_REUSED']);

    const id = a.body.data.id as number;
    expect((await http.res('post', `/me/visitor-passes/${id}/cancel`, { version: 1 })).status).toBe(200);
    const regen = await http.res('post', `/me/visitor-passes/${id}/regenerate-code`, { version: 2 });
    expect([regen.status, regen.body.code]).toEqual([409, 'INVALID_STATE']);
    // a cancelled pass shows in the CANCELLED list, not the default ACTIVE one
    const active = await http.res('get', '/me/visitor-passes');
    expect(active.body.data.map((p: { id: number }) => p.id)).not.toContain(id);
    const cancelled = await http.res('get', '/me/visitor-passes', undefined, {
      query: { status: 'CANCELLED' },
    });
    expect(cancelled.body.data.map((p: { id: number }) => p.id)).toContain(id);
  });

  it('a returned parcel has no code and cannot be handed over', async () => {
    const d = await parcel();
    await gateTx(t => returnDelivery(w.guard, d.id, { reason: 'Refused by flat' }, t));
    const list = await http.res('get', '/me/deliveries', undefined, { query: { status: 'RETURNED' } });
    const item = list.body.data.find((x: { id: number }) => x.id === d.id);
    expect(item.collectCode).toBeNull();
    const r = await http.res('post', `/me/deliveries/${d.id}/allow-handover`, { collectorName: 'Ramesh' });
    expect([r.status, r.body.code]).toEqual([409, 'INVALID_STATE']);
    expect(
      (await http.res('post', `/me/deliveries/${d.id}/allow-handover`, { collectorName: 'R' })).status,
    ).toBe(400);
  });
});

describe('suspended society and support access (BR-17-61, section 13)', () => {
  it('approve, deny and allow-handover stay open while SUSPENDED; creating a pass does not', async () => {
    const e = await walkIn();
    const d = await parcel();
    const p = await gateTx(t =>
      createPass(w.resident, { ...passBody(), hostType: 'UNIT' } as never, { admin: false }, t),
    );
    await setStatus(w.sid, 'SUSPENDED');
    try {
      const ok = await http.res('post', `/me/visitors/${e.id}/approve`, {});
      expect(ok.status, JSON.stringify(ok.body)).toBe(200);
      const h = await http.res('post', `/me/deliveries/${d.id}/allow-handover`, { collectorName: 'Ramesh' });
      expect(h.status, JSON.stringify(h.body)).toBe(200);
      const made = await http.res('post', '/me/visitor-passes', passBody(), { headers: idem() });
      expect([made.status, made.body.code]).toEqual([423, 'SOCIETY_SUSPENDED']);
      const cancel = await http.res('post', `/me/visitor-passes/${(p as { id: number }).id}/cancel`, {
        version: 1,
      });
      expect([cancel.status, cancel.body.code]).toEqual([423, 'SOCIETY_SUSPENDED']);
    } finally {
      await setStatus(w.sid, 'ACTIVE');
    }
  });

  it('a support session cannot read pass codes, parcels or photos (noSupportAccess)', async () => {
    const e = await walkIn();
    const p = (await gateTx(t =>
      createPass(w.resident, { ...passBody(), hostType: 'UNIT' } as never, { admin: false }, t),
    )) as { id: number };
    const agent = await platformAs('platform_support');
    const s = await enterAsSupport(
      agent.cookies,
      (await activeGrant(w.sid, agent.user.id, 'READ_WRITE')).id!,
    );
    for (const path of [`/me/visitor-passes/${p.id}`, '/me/deliveries', `/me/visitors/${e.id}/photo-url`]) {
      const r = await s.c('get', path);
      expect([r.status, r.body.code], path).toEqual([403, 'SUPPORT_ROUTE_FORBIDDEN']);
    }
  });

  it('a household DENY of approve removes the WhatsApp path too (PERMISSION_DENIED)', async () => {
    const e = await walkIn();
    await householdDeny(w, w.resident2Id, ['resident.visitors.approve']);
    const r = await visitorEntries.decideFromChannel(systemCtx('m16-webhook'), {
      societyId: w.sid,
      entryId: e.id,
      userId: w.resident2Id,
      decision: 'APPROVE',
      channel: 'WHATSAPP',
    });
    expect(r).toEqual({ status: 'REJECTED', code: 'PERMISSION_DENIED' });
    expect((await VisitorEntry.findByPk(e.id))!.status).toBe('WAITING');
  });
});
