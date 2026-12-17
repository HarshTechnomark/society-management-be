import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { closeDb } from '../../../src/models';
import { addMs, now } from '../../../src/lib/clock';
import { drainQueues } from '../../../src/lib/queue';
import { listRoutes } from '../../../src/modules/access-control/access-control.registry';
import { app } from '../../helpers/auth';
import { makeSociety } from '../../helpers/access';
import { makeNotice } from '../../helpers/communication';
import { gateClient, gateMember, gateWorld, resetGate, type GateWorld } from '../../helpers/gate';

/**
 * Module 16 `GET /gate/notices` for the guard console (spec 27 F20, section 17): the last 20 PUBLISHED, not expired notices whose ROLES audience
 * names a gate or work role (guards, staff), text only. Guard session with the paired-device cookie. Clock: 2026-11-01 10:00 IST.
 */
let w: GateWorld;
type C = Awaited<ReturnType<typeof gateClient>>;
let gate: C;

afterAll(async () => {
  await drainQueues();
  await closeDb();
});
beforeAll(async () => {
  await resetGate();
  w = await gateWorld('STANDARD');
  gate = await gateClient(w, w.guardId, 'GATE', { device: true });
}, 240_000);

const at = (h: number) => new Date(Date.UTC(2026, 9, 31, h, 0, 0));

describe('GET /gate/notices', () => {
  it('route: gate.visitors.view, composer entitlement (read), society route', () => {
    const r = listRoutes(app).find(x => x.method === 'GET' && x.path === '/gate/notices');
    expect(r).toMatchObject({ kind: 'society', permissions: ['gate.visitors.view'] });
    expect(r!.features).toContain('communication.notice_composer');
  });

  it('only guard or staff notices, newest first, text only, no personal data', async () => {
    await makeNotice(w.sid, {
      title: 'Guards only',
      audienceType: 'ROLES',
      audienceRoleKeys: ['guard'],
      publishedAt: at(1),
    });
    await makeNotice(w.sid, {
      title: 'Guards and chairman',
      audienceType: 'ROLES',
      audienceRoleKeys: ['chairman', 'guard'],
      publishedAt: at(3),
      priority: 'HIGH',
      isPinned: true,
      pinnedAt: at(3),
    });
    await makeNotice(w.sid, {
      title: 'Staff notice',
      audienceType: 'ROLES',
      audienceRoleKeys: ['maintenance_staff'],
      publishedAt: at(2),
      expiresAt: addMs(now(), 86_400_000),
    });
    // left out: residents, committee only, draft, recalled, expired (status or time), another society
    await makeNotice(w.sid, { title: 'All residents', publishedAt: at(4) });
    await makeNotice(w.sid, {
      title: 'Committee only',
      audienceType: 'ROLES',
      audienceRoleKeys: ['chairman'],
      publishedAt: at(4),
    });
    await makeNotice(w.sid, {
      title: 'Draft for guards',
      audienceType: 'ROLES',
      audienceRoleKeys: ['guard'],
      status: 'DRAFT',
      publishedAt: null,
    });
    await makeNotice(w.sid, {
      title: 'Recalled for guards',
      audienceType: 'ROLES',
      audienceRoleKeys: ['guard'],
      status: 'RECALLED',
    });
    await makeNotice(w.sid, {
      title: 'Expired for guards',
      audienceType: 'ROLES',
      audienceRoleKeys: ['guard'],
      status: 'EXPIRED',
    });
    await makeNotice(w.sid, {
      title: 'Past expiry for guards',
      audienceType: 'ROLES',
      audienceRoleKeys: ['guard'],
      expiresAt: addMs(now(), -60_000),
    });
    const other = await makeSociety('Other Gate CHS');
    await makeNotice(other.id!, {
      title: 'Other society guards',
      audienceType: 'ROLES',
      audienceRoleKeys: ['guard'],
    });

    const r = await gate('get', '/gate/notices');
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.headers['cache-control']).toBe('no-store');
    expect(r.body.data.map((n: { title: string }) => n.title)).toEqual([
      'Guards and chairman',
      'Staff notice',
      'Guards only',
    ]);
    const first = r.body.data[0];
    expect(Object.keys(first).sort()).toEqual(
      ['bodyText', 'category', 'expiresAt', 'id', 'isPinned', 'priority', 'publishedAt', 'title'].sort(),
    );
    expect(first).toMatchObject({
      bodyText: 'Guards and chairman body text',
      priority: 'HIGH',
      isPinned: true,
      publishedAt: at(3).toISOString(),
      expiresAt: null,
    });
    expect(JSON.stringify(r.body.data)).not.toContain('<p>');
    expect(r.body.data[1].expiresAt).toEqual(expect.any(String));
  });

  it('at most 20 notices', async () => {
    for (let i = 0; i < 20; i++)
      await makeNotice(w.sid, {
        title: `Bulk guard notice ${i}`,
        audienceType: 'ROLES',
        audienceRoleKeys: ['guard'],
        publishedAt: new Date(Date.UTC(2026, 9, 30, 0, i)),
      });
    const r = await gate('get', '/gate/notices');
    expect(r.body.data).toHaveLength(20);
    expect(r.body.data[0].title).toBe('Guards and chairman');
  });

  it('errors: unknown query 400, no device cookie 401, a member without gate.visitors.view 403', async () => {
    expect((await gate('get', '/gate/notices', undefined, { query: { page: '2' } })).body.code).toBe(
      'VALIDATION_FAILED',
    );
    const noDevice = await gateClient(w, w.guardId, 'GATE');
    const r = await noDevice('get', '/gate/notices');
    expect([r.status, r.body.code]).toEqual([401, 'DEVICE_NOT_PAIRED']);
    const acc = await gateMember(w, 'accountant', 'Acc One');
    const f = await acc.c('get', '/gate/notices');
    expect([f.status, f.body.code]).toEqual([403, 'PERMISSION_DENIED']);
  });
});
