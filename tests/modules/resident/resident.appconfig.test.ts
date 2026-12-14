import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { closeDb } from '../../../src/models';
import { listRoutes } from '../../../src/modules/access-control/access-control.registry';
import { FEATURES } from '../../../src/modules/resident/resident.constants';
import { versionLess } from '../../../src/modules/resident/resident.appconfig.service';
import { app, call, fullSignIn, inboxFor, makeUser } from '../../helpers/auth';
import { as } from '../../helpers/access';
import { addResident, idem, owner, residentSociety } from '../../helpers/residents';
import {
  linkExistingUser,
  residentWorld,
  resetResident,
  setSocietyStatus,
  type World,
} from '../../helpers/resident';

afterAll(closeDb);
let w: World;
beforeEach(async () => {
  await resetResident();
});

const cfg = (c: World['owner']['c'], headers: Record<string, string> = {}) =>
  c('get', '/me/app-config', undefined, { headers });
const tabs = (body: any) =>
  Object.fromEntries((body.data.tabs as { key: string; visible: boolean }[]).map(t => [t.key, t.visible]));

describe('GET /me/app-config (8.2)', () => {
  it('owner: society, units in BR-25-8 order, six tabs, features, settings, push, emergency numbers; Cache-Control private', async () => {
    w = await residentWorld();
    const r = await cfg(w.owner.c);
    expect(r.status).toBe(200);
    expect(r.headers['cache-control']).toBe('private, no-cache');
    const d = r.body.data;
    expect(d.society).toMatchObject({ id: w.sid, name: 'Sky Heights CHS', status: 'ACTIVE', branding: null });
    expect(d.units).toEqual([
      { unitId: w.a101.id, label: 'A-101', relation: 'OWNER' },
      { unitId: w.a102.id, label: 'A-102', relation: 'OWNER' },
    ]);
    expect(tabs(r.body)).toEqual({
      HOME: true,
      PAY: true,
      VISITORS: true,
      HELP: true,
      COMMUNITY: true,
      PROFILE: true,
    });
    expect(d.features).toMatchObject({
      dues: true,
      walkInApproval: true,
      communityFeed: true,
      events: true,
      marketplace: true,
      groups: true,
      lostFound: true,
      assistant: false,
      finances: false,
    });
    expect(Object.keys(d.features).sort()).toEqual(Object.keys(FEATURES).sort());
    expect(d.emergencyNumbers).toEqual({ national: '112', police: '100', fire: '101', ambulance: '102' });
    expect(d.i18n.uiLocales).toEqual(['en-IN', 'hi-IN', 'mr-IN', 'gu-IN']);
    expect(d.push.vapidKeyPath).toBe('/api/v1/public/push/vapid-public-key');
    expect(d.settings).toMatchObject({
      deliveryDefault: 'ASK_RESIDENT',
      groundFloorLabel: 'G',
      committeeVisible: true,
    });
    expect(d.banner).toBeNull();
    const anon = await call('get', '/me/app-config', undefined, { app: 'RESIDENT' });
    expect(anon.status).toBe(401);
  });

  it('T25-13 a user with no membership: society null, tabs HOME and PROFILE only, features {}', async () => {
    const u = await makeUser({ name: 'New Person', mobile: '9765400001' });
    const c = as(await fullSignIn(u, 'RESIDENT'), 'RESIDENT');
    const r = await cfg(c);
    expect(r.status).toBe(200);
    expect(r.body.data).toMatchObject({
      society: null,
      units: [],
      features: {},
      attention: [],
      banner: null,
    });
    expect(r.body.data.tabs).toEqual([
      { key: 'HOME', visible: true },
      { key: 'PROFILE', visible: true },
    ]);
  });

  it('m25 browser bug: after an invitation accept the same session gets the new society, never a cached society-less answer', async () => {
    const { society, c: admin, unit } = await residentSociety();
    const u = await makeUser({ name: 'Rohan Nair', mobile: '9765400002' });
    const c = as(await fullSignIn(u, 'RESIDENT'), 'RESIDENT');
    const before = await cfg(c);
    expect(before.body.data.society).toBeNull();
    // the browser may not reuse this answer without asking (the bug: `max-age=60` kept the society-less config)
    expect(before.headers['cache-control']).toBe('private, no-cache');
    const etag = before.headers.etag as string;
    expect(etag).toBeTruthy();
    // unchanged config: a revalidation is a cheap 304
    expect((await cfg(c, { 'If-None-Match': etag })).status).toBe(304);

    await addResident(admin, { name: 'Owner X', mobile: '9765400003', link: owner(unit(1).id) });
    await addResident(admin, {
      name: 'Rohan Nair',
      mobile: u.mobile,
      link: owner(unit(1).id, { relation: 'FAMILY', familyRelation: 'CHILD', householdOf: 'OWNER' }),
      invite: true,
    });
    const token = (await inboxFor(u.mobile))
      .find(m => m.channel === 'SMS')!
      .body.match(/\/invite\/([A-Za-z0-9_-]{43})/)![1];
    const acc = await c('post', `/invitations/${token}/accept`, {}, { headers: idem() });
    expect(acc.status, JSON.stringify(acc.body)).toBe(200);
    expect(acc.body.data).toMatchObject({ societyId: society.id, role: { key: 'family_member' } });
    expect((await c('get', '/auth/me')).body.data.activeSocietyId).toBe(society.id);
    // the FE switch-society right after accept also works
    expect((await c('post', '/auth/switch-society', { societyId: society.id })).status).toBe(200);

    const after = await cfg(c, { 'If-None-Match': etag });
    expect(after.status).toBe(200);
    expect(after.body.data.society).toMatchObject({ id: society.id });
    expect(after.body.data.units).toEqual([
      { unitId: unit(1).id, label: expect.any(String), relation: 'FAMILY' },
    ]);
    expect((await c('get', '/me/home')).status).toBe(200);
  });

  it('T25-14 tenant on Starter: no VISITORS tab, autopay false, no Standard-or-higher feature true', async () => {
    w = await residentWorld('STARTER');
    const r = await cfg(w.tenant.c);
    expect(tabs(r.body).VISITORS).toBe(false);
    const f = r.body.data.features;
    for (const k of [
      'autopay',
      'walkInApproval',
      'passes',
      'deliveries',
      'domesticHelp',
      'guestParking',
      'amenities',
      'directory',
      'emergencyProfile',
      'vehicles',
      'polls',
      'surveys',
      'pets',
      'publicIssueBoard',
      'qrTicketing',
      'elections',
      'meetings',
    ])
      expect(f[k], k).toBe(false);
    expect(f.dues).toBe(true);
  });

  it('T25-15 CLOSED: tabs [] and banner CLOSED; SUSPENDED: tabs visible and banner SUSPENDED', async () => {
    w = await residentWorld();
    await setSocietyStatus(w.sid, 'CLOSED');
    const closed = await cfg(w.owner.c);
    expect(closed.status).toBe(200);
    expect(closed.body.data).toMatchObject({
      tabs: [],
      features: {},
      banner: { kind: 'CLOSED', textKey: 'banner.closed' },
    });
    expect(closed.body.data.society.status).toBe('CLOSED');
    await setSocietyStatus(w.sid, 'SUSPENDED');
    const susp = await cfg(w.owner.c);
    expect(susp.body.data.banner).toEqual({ kind: 'SUSPENDED', textKey: 'banner.suspended' });
    expect(tabs(susp.body).PAY).toBe(true);
  });

  it('T25-16 X-Client-Version below minVersion: reloadRequired true', async () => {
    w = await residentWorld();
    expect((await cfg(w.owner.c, { 'X-Client-Version': '2026.9.0' })).body.data.client).toMatchObject({
      minVersion: '2026.10.0',
      reloadRequired: true,
    });
    expect((await cfg(w.owner.c, { 'X-Client-Version': '2026.10.3' })).body.data.client.reloadRequired).toBe(
      false,
    );
    expect(versionLess('2026.9.9', '2026.10.0')).toBe(true);
    expect(versionLess('2027.1.0', '2026.12.9')).toBe(false);
  });

  it('attention: another society of the user is listed with counts only', async () => {
    w = await residentWorld();
    const other = await residentSociety({ flats: 2, name: 'Green Park CHS' });
    await linkExistingUser(other.society, other.unit(1).id, w.owner.user as never);
    const r = await cfg(w.owner.c);
    expect(r.body.data.attention).toEqual([
      { societyId: other.society.id, societyName: 'Green Park CHS', unread: 0, pendingVisitors: 0 },
    ]);
  });

  it('feature map: permission and plan keys equal the owner module’s own /me route (route registry)', () => {
    const routes = listRoutes(app);
    const route = (path: string) => routes.find(r => r.method === 'GET' && r.path === path)!;
    const map: Record<string, string> = {
      collections: '/me/collections',
      receipts: '/me/payments/:id/receipt-url',
      advance: '/me/advances',
      statement: '/me/units/:unitId/statement',
      deposits: '/me/deposits',
      waterUsage: '/me/utility-readings',
      walkInApproval: '/me/visitors',
      passes: '/me/visitor-passes',
      deliveries: '/me/deliveries',
      domesticHelp: '/me/domestic-help',
      guestParking: '/me/parking/guest-bookings',
      helpdesk: '/me/tickets',
      buildingIssues: '/me/building-issues',
      polls: '/me/polls',
      elections: '/me/elections',
      meetings: '/me/meetings',
      surveys: '/me/surveys',
      notices: '/me/notices',
      amenities: '/me/amenities',
      documents: '/me/society-documents',
      certificates: '/me/certificate-requests',
      ruleBook: '/me/rule-book',
      directory: '/me/directory',
      committee: '/me/committee',
      household: '/me/household',
      pets: '/me/pets',
      emergencyProfile: '/me/emergency-profile',
      tenancies: '/me/tenancies',
      vehicles: '/me/parking',
      approvalRequests: '/me/approval-requests',
      renovationPermits: '/me/renovation-permits',
      ownershipTransfer: '/me/ownership-transfers',
      dues: '/me/dues',
      payments: '/me/payments',
    };
    for (const [key, path] of Object.entries(map)) {
      const r = route(path);
      expect(r, path).toBeTruthy();
      const f = FEATURES[key as keyof typeof FEATURES];
      expect([...f.perms].sort(), key).toEqual([...r.permissions].sort());
      expect([...f.ents].sort(), key).toEqual([...r.features].sort());
    }
  });
});
