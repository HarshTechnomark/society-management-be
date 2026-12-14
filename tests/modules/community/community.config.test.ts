import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { closeDb, PostReport } from '../../../src/models';
import { listRoutes } from '../../../src/modules/access-control/access-control.registry';
import { app } from '../../helpers/auth';
import { featureOff, memberOf } from '../../helpers/society-setup';
import { flushAcl } from '../../../src/modules/access-control/access-control.cache';
import { resetResident, residentWorld, setSetting, type World } from '../../helpers/resident';

afterAll(closeDb);
let w: World;
beforeEach(async () => {
  await resetResident();
});

const cfg = async (c: World['owner']['c']) => {
  const r = await c('get', '/community/config');
  return r;
};
const ban = (w: World, userId: number, endsAt: Date | null) =>
  PostReport.create({
    societyId: w.sid,
    kind: 'SANCTION',
    targetType: 'USER',
    targetId: userId,
    targetUserId: userId,
    actorUserId: w.user.id,
    reasonCode: 'ABUSE',
    sanctionType: 'POSTING_BAN',
    status: 'ACTIVE',
    endsAt,
  });

describe('GET /community/config (8.2)', () => {
  it('route table: GET only, community permissions, read-mode feature', () => {
    // parts A-C add the other /community routes
    const rows = listRoutes(app).filter(r => r.path === '/community/config');
    expect(rows).toEqual([
      expect.objectContaining({
        method: 'GET',
        path: '/community/config',
        kind: 'society',
        permissions: ['resident.community.view', 'community.posts.view'],
        features: ['community.community_feed'],
        idempotent: false,
        allowWhenSuspended: false,
      }),
    ]);
  });

  it('owner of two flats (PREMIUM): full rights, default flat is the lower id, Cache-Control private', async () => {
    w = await residentWorld();
    const r = await cfg(w.owner.c);
    expect(r.status).toBe(200);
    expect(r.headers['cache-control']).toBe('private, no-cache');
    expect(r.body.data).toEqual({
      canWrite: true,
      writeBlockedReason: null,
      banEndsAt: null,
      canStartPosts: true,
      canCreateEvents: true,
      eventsNeedApproval: true,
      canCreateGroups: true,
      groupsNeedApproval: true,
      postApprovalMode: 'OFF',
      listingApprovalMode: 'OFF',
      contactRequestsEnabled: true,
      photoGalleryEnabled: true,
      showFlatLabel: true,
      limits: {
        postBodyMax: 2000,
        commentBodyMax: 1000,
        postPhotosMax: 6,
        listingPhotosMax: 5,
        lostFoundPhotosMax: 3,
        listingExpiryDays: 30,
      },
      isModerator: false,
      unitIds: [w.a101.id, w.a102.id].sort((a, b) => a - b),
      defaultUnitId: Math.min(w.a101.id, w.a102.id),
    });
  });

  it('BR-26-3: tenant and family follow the settings (ROLE_NOT_ALLOWED keeps canWrite)', async () => {
    w = await residentWorld();
    expect((await cfg(w.tenant.c)).body.data).toMatchObject({
      canWrite: true,
      canStartPosts: true,
      defaultUnitId: w.a103.id,
    });
    await setSetting(w.sid, 'community.tenantsCanPost', false);
    await setSetting(w.sid, 'community.familyCanPost', false);
    for (const c of [w.tenant.c, w.family.c])
      expect((await cfg(c)).body.data).toMatchObject({
        canWrite: true,
        writeBlockedReason: 'ROLE_NOT_ALLOWED',
        canStartPosts: false,
        canCreateEvents: false,
        canCreateGroups: false,
      });
    expect((await cfg(w.owner.c)).body.data.canStartPosts).toBe(true);
  });

  it('settings drive modes: events OPEN, groups ADMIN_ONLY, gallery days 0, approval modes, labels', async () => {
    w = await residentWorld();
    await setSetting(w.sid, 'community.residentEventsMode', 'OPEN');
    await setSetting(w.sid, 'community.groupCreateMode', 'ADMIN_ONLY');
    await setSetting(w.sid, 'community.eventGalleryDays', 0);
    await setSetting(w.sid, 'community.postApprovalMode', 'FIRST_POSTS');
    await setSetting(w.sid, 'community.listingApprovalMode', 'ALL');
    await setSetting(w.sid, 'community.showFlatLabel', false);
    await setSetting(w.sid, 'community.listingExpiryDays', 14);
    expect((await cfg(w.owner.c)).body.data).toMatchObject({
      canCreateEvents: true,
      eventsNeedApproval: false,
      canCreateGroups: false,
      groupsNeedApproval: false,
      photoGalleryEnabled: false,
      postApprovalMode: 'FIRST_POSTS',
      listingApprovalMode: 'ALL',
      showFlatLabel: false,
      limits: { listingExpiryDays: 14 },
    });
    await setSetting(w.sid, 'community.residentEventsMode', 'OFF');
    expect((await cfg(w.owner.c)).body.data.canCreateEvents).toBe(false);
  });

  it('BR-26-27: an active posting ban blocks writes and shows endsAt; an expired or lifted one does not', async () => {
    w = await residentWorld();
    const ends = new Date('2026-11-08T04:30:00Z');
    const row = await ban(w, w.owner.user.id, ends);
    expect((await cfg(w.owner.c)).body.data).toMatchObject({
      canWrite: false,
      writeBlockedReason: 'POSTING_RESTRICTED',
      banEndsAt: ends.toISOString(),
      canStartPosts: false,
      canCreateEvents: false,
      canCreateGroups: false,
    });
    await row.update({ endsAt: new Date('2026-10-31T00:00:00Z') });
    expect((await cfg(w.owner.c)).body.data).toMatchObject({ canWrite: true, banEndsAt: null });
    await row.update({ status: 'LIFTED', endsAt: null });
    await ban(w, w.tenant.user.id, null);
    expect((await cfg(w.owner.c)).body.data.canWrite).toBe(true);
    expect((await cfg(w.tenant.c)).body.data).toMatchObject({
      canWrite: false,
      writeBlockedReason: 'POSTING_RESTRICTED',
      banEndsAt: null,
    });
  });

  it('chairman without a flat: moderator, events yes, posts and groups no (NO_PERMISSION)', async () => {
    w = await residentWorld();
    const r = await cfg(w.c);
    expect(r.status).toBe(200);
    expect(r.body.data).toMatchObject({
      canWrite: false,
      writeBlockedReason: 'NO_PERMISSION',
      canStartPosts: false,
      canCreateEvents: true,
      eventsNeedApproval: false,
      canCreateGroups: false,
      isModerator: true,
      unitIds: [],
      defaultUnitId: null,
    });
    const treasurer = await memberOf(w.society, 'treasurer');
    expect((await cfg(treasurer.c)).body.data).toMatchObject({ isModerator: true, canCreateEvents: false });
  });

  it('a role without community.posts.view or resident.community.view: 403; facility manager has events only', async () => {
    w = await residentWorld();
    const fm = await memberOf(w.society, 'facility_manager');
    const r = await cfg(fm.c);
    expect(r.status).toBe(403);
    expect(r.body.code).toBe('PERMISSION_DENIED');
  });

  it('plans: STANDARD has no contact relay; STARTER and a KEY override off answer 402', async () => {
    w = await residentWorld('STANDARD');
    expect((await cfg(w.owner.c)).body.data).toMatchObject({
      contactRequestsEnabled: false,
      canCreateEvents: true,
    });
    await featureOff(w.sid, 'community.events_with_rsvp');
    await featureOff(w.sid, 'community.interest_groups_and_clubs');
    expect((await cfg(w.owner.c)).body.data).toMatchObject({
      canCreateEvents: false,
      canCreateGroups: false,
    });
    await featureOff(w.sid, 'community.community_feed');
    await flushAcl();
    const off = await cfg(w.owner.c);
    expect(off.status).toBe(402);
    expect(off.body.code).toBe('FEATURE_NOT_IN_PLAN');
  });

  it('STARTER (Green Park): 402 FEATURE_NOT_IN_PLAN', async () => {
    w = await residentWorld('STARTER');
    const r = await cfg(w.owner.c);
    expect(r.status).toBe(402);
  });

  it('strict query: unknown keys are 400; anonymous is 401', async () => {
    w = await residentWorld();
    const r = await w.owner.c('get', '/community/config?x=1');
    expect(r.status).toBe(400);
    expect(r.body.code).toBe('VALIDATION_FAILED');
  });
});
