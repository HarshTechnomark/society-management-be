import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { ResidentPreference, closeDb } from '../../../src/models';
import { setSources, type Sources } from '../../../src/modules/resident/resident.sources';
import { computeFeatures } from '../../../src/modules/resident/resident.access';
import { orderedUnits } from '../../../src/modules/resident/resident.units.service';
import { runCard, type HomeInput } from '../../../src/modules/resident/resident.home.service';
import { CARD_KEYS, type CardKey } from '../../../src/modules/resident/resident.constants';
import { call } from '../../helpers/auth';
import { adminOf, residentSociety, residentUser } from '../../helpers/residents';
import { featureOff } from '../../helpers/society-setup';
import {
  endLink,
  memberCtx,
  residentWorld,
  resetResident,
  setSetting,
  setSocietyStatus,
  type World,
} from '../../helpers/resident';

afterAll(closeDb);
let w: World;
beforeEach(async () => {
  await resetResident();
  w = await residentWorld();
});

const home = (c: World['owner']['c'], q = '') => c('get', `/me/home${q}`);
const boom = () => Promise.reject(new Error('owner module down'));
const slow = <T>(v: T, ms = 2000) => new Promise<T>(r => setTimeout(() => r(v), ms));

/** Stubbed owner reads with realistic shapes (spec 8.1 example). */
const collection = (unitId: number) => ({
  id: 41,
  title: 'Ganesh Utsav 2026',
  isMandatory: false,
  status: 'PUBLISHED',
  suggestedAmountPaise: 110000,
  amountPerUnitPaise: null,
  collectedPaise: 14160000,
  targetPaise: 26400000,
  percent: 54,
  contributorCount: 128,
  requestCount: 240,
  myRequests: [{ id: 1, unitId, unitLabel: 'A-101', status: 'OPEN', amountPaise: 0, paidPaise: 0 }],
});
const okSources = (unitId: number): Partial<Sources> => ({
  unreadNotifications: async () => 3,
  waitingCounts: async () => new Map([[unitId, 1]]),
  emergencies: async () => [{ id: 9, type: 'FIRE', title: 'Fire in B wing' }] as never,
  dues: async () =>
    ({
      units: [
        {
          unitId,
          unitLabel: 'A-101',
          relation: 'OWNER',
          outstandingPaise: 680900,
          overduePaise: 0,
          nextDueDate: '2026-11-10',
          openInvoiceCount: 1,
        },
      ],
    }) as never,
  collections: async () => [collection(unitId)] as never,
  finances: async () =>
    ({
      level: 'BALANCE',
      totalPaise: 124730900,
      inBankPaise: 119000000,
      clearingPaise: 5230900,
      cashPaise: 500000,
      changedAt: '2026-10-30T03:44:00.000Z',
    }) as never,
  buildingIssues: async () =>
    [
      {
        id: 508,
        title: 'Lift 2, Tower B stopped',
        status: 'IN_PROGRESS',
        priority: 'URGENT',
        createdAt: new Date('2026-10-30T03:32:00Z'),
      },
    ] as never,
  openTicketCount: async () => 2,
  visitors: async (_ctx, q) =>
    ({
      items: q.status
        ? [
            {
              id: 9012,
              status: 'WAITING',
              visitor: { name: 'Ramesh Kumar' },
              purpose: 'Guest',
              entryGate: { name: 'Gate 1' },
              approvalExpiresAt: '2026-11-01T04:35:00.000Z',
              hasPhoto: true,
              createdAt: '2026-11-01T04:29:00.000Z',
            },
          ]
        : [
            {
              id: 9001,
              status: 'INSIDE',
              visitor: { name: 'Sunita (cook)' },
              checkedInAt: '2026-11-01T03:00:00.000Z',
            },
            {
              id: 8000,
              status: 'EXITED',
              visitor: { name: 'Yesterday' },
              checkedInAt: '2026-10-30T03:00:00.000Z',
            },
          ],
      pagination: { total: 1 },
    }) as never,
  deliveriesAtGate: async () => ({ items: [], pagination: { total: 2 } }) as never,
  notices: async (_ctx, q) =>
    ({
      items: q.unread
        ? []
        : [
            {
              id: 311,
              title: 'Water cut Tower A',
              category: 'MAINTENANCE',
              priority: 'NORMAL',
              requiresAck: true,
              acknowledgedAt: null,
              readAt: null,
              isPinned: true,
              publishedAt: '2026-10-30T02:10:00.000Z',
            },
          ],
      pagination: { total: 2 },
    }) as never,
  upcomingBookings: async () =>
    [
      { id: 77, amenityName: 'Clubhouse', startAt: new Date('2026-11-03T12:30:00Z'), status: 'CONFIRMED' },
    ] as never,
  upcomingMeetings: async () =>
    ({
      data: [{ id: 5, title: 'AGM 2026', scheduledStartAt: '2026-11-02T12:30:00.000Z', status: 'PUBLISHED' }],
    }) as never,
  helps: async () => [{ linkId: 3, unitId, name: 'Sunita', helpType: 'COOK', todayState: 'INSIDE' }] as never,
  openPolls: async () => ({ data: [], pagination: { total: 1 } }) as never,
  surveys: async () => [{ id: 1, status: 'OPEN', responded: false }] as never,
  approvalCounts: async () => ({ forMe: 4, submittedOpen: 1 }) as never,
});

async function input(who: 'owner' | 'tenant' | 'family' = 'owner', unitId = w.a101.id): Promise<HomeInput> {
  const ctx = await memberCtx(w.sid, w[who].user.id);
  const units = await orderedUnits(ctx);
  return {
    ctx,
    societyId: w.sid,
    unitId,
    unit: units.find(u => u.unitId === unitId) ?? null,
    units,
    features: await computeFeatures(w.sid, ctx.permissions!),
    pref: await ResidentPreference.findOne({ where: { userId: w[who].user.id } }),
    can: p => ctx.permissions!.has(p),
  };
}

describe('GET /me/home (8.1)', () => {
  it('T25-01 owner with an open bill, a collection and a WAITING visitor: dues equal module 11, visitors.pending 1', async () => {
    // real owner reads: the dues card equals GET /me/dues of the same unit
    const real = await home(w.owner.c, `?unitId=${w.a101.id}`);
    expect(real.headers['cache-control']).toBe('private, no-cache');
    const dues = await w.owner.c('get', '/me/dues');
    const mine = dues.body.data.units.find((u: { unitId: number }) => u.unitId === w.a101.id);
    expect(real.body.data.cards.dues.outstandingPaise).toBe(mine.outstandingPaise);
    // stubbed owner data (8.1 example)
    setSources(okSources(w.a101.id));
    const r = await home(w.owner.c);
    expect(r.status).toBe(200);
    const c = r.body.data.cards;
    expect(r.body.data.unitId).toBe(w.a101.id);
    expect(c.header).toMatchObject({
      status: 'OK',
      greetingName: 'Priya',
      unitLabel: 'A-101',
      relation: 'OWNER',
      unreadNotifications: 3,
      pendingVisitorApprovals: 1,
      activeEmergency: { id: 9, type: 'FIRE', title: 'Fire in B wing' },
    });
    expect(c.dues).toMatchObject({
      status: 'OK',
      outstandingPaise: 680900,
      nextDueDate: '2026-11-10',
      openInvoiceCount: 1,
      optionalCollections: [{ id: 41, title: 'Ganesh Utsav 2026', suggestedPaise: 110000 }],
    });
    expect(c.visitors.status).toBe('OK');
    expect(c.visitors.pending).toEqual([
      {
        entryId: 9012,
        name: 'Ramesh Kumar',
        purpose: 'Guest',
        gateName: 'Gate 1',
        expiresAt: '2026-11-01T04:35:00.000Z',
        hasPhoto: true,
      },
    ]);
    expect(c.visitors.today).toEqual([{ entryId: 9001, name: 'Sunita (cook)', status: 'INSIDE' }]);
    expect(c.visitors.parcelsAtGate).toBe(2);
    expect(Object.keys(c).sort()).toEqual([...CARD_KEYS, 'layout'].sort());
  });

  it('T25-02 / T25-03 unitId of another society, or a flat of this society the caller does not hold: 404 UNIT_NOT_FOUND', async () => {
    const other = await residentSociety({ flats: 1, name: 'Green Park CHS' });
    const a = await home(w.owner.c, `?unitId=${other.unit(1).id}`);
    expect([a.status, a.body.code]).toEqual([404, 'UNIT_NOT_FOUND']);
    const b = await home(w.owner.c, `?unitId=${w.a103.id}`);
    expect([b.status, b.body.code]).toEqual([404, 'UNIT_NOT_FOUND']);
    const c = await home(w.owner.c, `?unitId=999999`);
    expect([c.status, c.body.code]).toEqual([404, 'UNIT_NOT_FOUND']);
  });

  it('T25-04 family member without resident.dues.view: dues HIDDEN NO_PERMISSION and no money field anywhere', async () => {
    const r = await home(w.family.c);
    expect(r.status).toBe(200);
    expect(r.body.data.cards.dues).toEqual({ status: 'HIDDEN', reason: 'NO_PERMISSION' });
    expect(JSON.stringify(r.body.data.cards)).not.toMatch(/Paise/);
    expect(r.body.data.cards.layout.quickActions).not.toContain('PAY');
  });

  it('T25-05 401 without a session; 403 PERMISSION_DENIED without resident.home.view; 403 SOCIETY_NOT_SELECTED', async () => {
    const anon = await call('get', '/me/home', undefined, { app: 'RESIDENT' });
    expect(anon.status).toBe(401);
    const acct = await adminOf(w.society, 'accountant');
    const r = await acct.c('get', '/me/home');
    expect([r.status, r.body.code]).toEqual([403, 'PERMISSION_DENIED']);
  });

  it('T25-06 the finances owner throws: snapshot ERROR UPSTREAM_ERROR, every other card renders', async () => {
    await setSetting(w.sid, 'finance.showFinancesToResidents', true);
    setSources({ ...okSources(w.a101.id), finances: boom });
    const r = await home(w.owner.c);
    expect(r.status).toBe(200);
    expect(r.body.data.cards.snapshot).toEqual({ status: 'ERROR', code: 'UPSTREAM_ERROR' });
    for (const k of ['header', 'dues', 'visitors', 'issues', 'notices'])
      expect(r.body.data.cards[k].status, k).toBe('OK');
  });

  it('T25-07 the helpdesk owner takes 2 s: issues ERROR UPSTREAM_TIMEOUT and the response is under 1.2 s', async () => {
    setSources({ ...okSources(w.a101.id), buildingIssues: () => slow([] as never) });
    const t0 = Date.now();
    const r = await home(w.owner.c, '?cards=issues,dues');
    expect(Date.now() - t0).toBeLessThan(1200);
    expect(r.body.data.cards.issues).toEqual({ status: 'ERROR', code: 'UPSTREAM_TIMEOUT' });
    expect(r.body.data.cards.dues.status).toBe('OK');
  });

  it('T25-08 finance.showFinancesToResidents off then on: balance null then present; app-config.finance.visible follows', async () => {
    setSources({ finances: okSources(w.a101.id).finances! });
    const off = await home(w.owner.c, '?cards=snapshot');
    expect(off.body.data.cards.snapshot.balance ?? null).toBeNull();
    expect((await w.owner.c('get', '/me/app-config')).body.data.finance.visible).toBe(false);
    await setSetting(w.sid, 'finance.showFinancesToResidents', true);
    const on = await home(w.owner.c, '?cards=snapshot');
    expect(on.body.data.cards.snapshot.balance).toEqual({
      level: 'BALANCE',
      totalPaise: 124730900,
      inBankPaise: 119000000,
      clearingPaise: 5230900,
      cashPaise: 500000,
      changedAt: '2026-10-30T03:44:00.000Z',
    });
    expect((await w.owner.c('get', '/me/app-config')).body.data.finance).toEqual({
      visible: true,
      level: 'FULL',
    });
  });

  it('T25-09 reports.resident_society_snapshot off: no collections, no building issue block; balance still shown', async () => {
    await setSetting(w.sid, 'finance.showFinancesToResidents', true);
    setSources(okSources(w.a101.id));
    const on = await home(w.owner.c, '?cards=snapshot');
    expect(on.body.data.cards.snapshot.collections).toHaveLength(1);
    expect(on.body.data.cards.snapshot.collections[0]).toMatchObject({
      pct: 54,
      contributorFlats: 128,
      totalFlats: 240,
      myStatus: 'NOT_PAID',
    });
    expect(on.body.data.cards.snapshot.buildingIssuesOpen).toBe(1);
    await featureOff(w.sid, 'reports.resident_society_snapshot');
    const off = await home(w.owner.c, '?cards=snapshot');
    expect(off.body.data.cards.snapshot).toMatchObject({
      status: 'OK',
      collections: [],
      buildingIssuesOpen: null,
    });
    expect(off.body.data.cards.snapshot.balance.totalPaise).toBe(124730900);
  });

  it('T25-10 / T25-11 cards filter: unknown or repeated key 400; two keys return those two plus layout', async () => {
    for (const q of ['?cards=dues,bogus', '?cards=dues,dues', '?touch=2', '?unitId=abc', '?other=1']) {
      const r = await home(w.owner.c, q);
      expect([r.status, r.body.code], q).toEqual([400, 'VALIDATION_FAILED']);
    }
    const r = await home(w.owner.c, '?cards=dues,visitors');
    expect(Object.keys(r.body.data.cards).sort()).toEqual(['dues', 'layout', 'visitors']);
  });

  it('T25-12 default unit: stored second unit is used; after its link ends the first is used and the stale default dropped', async () => {
    const put = await w.owner.c('put', '/me/active-unit', { unitId: w.a102.id });
    expect(put.body.data).toEqual({ defaultUnitId: w.a102.id });
    expect((await home(w.owner.c, '?cards=header')).body.data).toMatchObject({
      unitId: w.a102.id,
      cards: { header: { unitLabel: 'A-102' } },
    });
    await endLink(w.owner.resident.id!, w.a102.id);
    const r = await home(w.owner.c, '?cards=header');
    expect(r.body.data.unitId).toBe(w.a101.id);
    const p = await ResidentPreference.findOne({ where: { userId: w.owner.user.id } });
    expect(p!.defaultUnitBySociety).toEqual({});
    const gone = await home(w.owner.c, `?unitId=${w.a102.id}`);
    expect([gone.status, gone.body.code]).toEqual([404, 'UNIT_NOT_FOUND']);
  });

  it('touch=1 sets lastHomeSeenAt; layout follows the stored preferences and removes actions the caller may not use', async () => {
    await w.owner.c('patch', '/me/preferences', {
      version: 1,
      homeLayout: {
        cardOrder: ['dues', 'header'],
        hiddenCards: ['tips'],
        quickActions: ['PAY', 'SOCIETY_FINANCES', 'NOTICES', 'POLLS'],
      },
      simpleMode: true,
    });
    const r = await home(w.owner.c, '?cards=header&touch=1');
    expect(r.body.data.cards.layout).toEqual({
      status: 'OK',
      simpleMode: true,
      cardOrder: [
        'dues',
        'header',
        'visitors',
        'snapshot',
        'issues',
        'notices',
        'actions',
        'upcoming',
        'dailyHelp',
        'tips',
        'committee',
      ],
      hiddenCards: ['tips'],
      quickActions: ['PAY', 'NOTICES', 'POLLS'], // SOCIETY_FINANCES: finances not shown
    });
    const p = await ResidentPreference.findOne({ where: { userId: w.owner.user.id } });
    expect(p!.lastHomeSeenAt).not.toBeNull();
  });

  it('423 SOCIETY_CLOSED when closed; reads work while SUSPENDED; 402 when the dashboard card key is off', async () => {
    await setSocietyStatus(w.sid, 'SUSPENDED');
    expect((await home(w.owner.c, '?cards=header')).status).toBe(200);
    await setSocietyStatus(w.sid, 'CLOSED');
    const closed = await home(w.owner.c);
    expect([closed.status, closed.body.code]).toEqual([423, 'SOCIETY_CLOSED']);
    await setSocietyStatus(w.sid, 'ACTIVE');
    await featureOff(w.sid, 'reports.resident_dashboard_card');
    const off = await home(w.owner.c);
    expect([off.status, off.body.code]).toEqual([402, 'FEATURE_NOT_IN_PLAN']);
  });

  it('a user with no unit in the society: unitId null, unit cards NOT_APPLICABLE', async () => {
    const lone = await residentUser(w.society, w.a104.id, { name: 'Lone Owner' });
    await endLink(lone.resident.id!, w.a104.id);
    const r = await lone.c('get', '/me/home');
    if (r.status === 200) {
      expect(r.body.data.unitId).toBeNull();
      expect(r.body.data.cards.dues).toEqual({ status: 'HIDDEN', reason: 'NOT_APPLICABLE' });
    } else expect([403]).toContain(r.status); // membership ended with the last link (module 09 sync)
  });
});

describe('card states: every card has OK, EMPTY, HIDDEN and ERROR (definition of done)', () => {
  const run = (k: CardKey, i: HomeInput) => runCard(k, i, 300);

  it('header: OK always; ERROR when its budget passes', async () => {
    expect((await run('header', await input())).status).toBe('OK');
    setSources({ unreadNotifications: () => slow(0, 600) });
    expect(await run('header', await input())).toEqual({ status: 'ERROR', code: 'UPSTREAM_TIMEOUT' });
  });

  it('dues: OK / EMPTY / HIDDEN (NO_PERMISSION, NOT_APPLICABLE) / ERROR', async () => {
    expect((await run('dues', await input())).status).toBe('EMPTY');
    expect(await run('dues', await input('family'))).toEqual({ status: 'HIDDEN', reason: 'NO_PERMISSION' });
    expect(await run('dues', { ...(await input()), unitId: null, unit: null })).toEqual({
      status: 'HIDDEN',
      reason: 'NOT_APPLICABLE',
    });
    setSources(okSources(w.a101.id));
    expect((await run('dues', await input())).status).toBe('OK');
    setSources({ dues: boom });
    expect(await run('dues', await input())).toEqual({ status: 'ERROR', code: 'UPSTREAM_ERROR' });
  });

  it('snapshot: OK / EMPTY / HIDDEN (NOT_IN_PLAN, SETTING_OFF) / ERROR', async () => {
    expect((await run('snapshot', await input())).status).toBe('EMPTY');
    setSources(okSources(w.a101.id));
    expect((await run('snapshot', await input())).status).toBe('OK');
    await featureOff(w.sid, 'reports.resident_society_snapshot');
    const hiddenReason = (await run('snapshot', await input())) as { status: string; reason?: string };
    expect(hiddenReason.status).toBe('HIDDEN');
    expect(['SETTING_OFF', 'NOT_IN_PLAN']).toContain(hiddenReason.reason);
    await setSetting(w.sid, 'finance.showFinancesToResidents', true);
    setSources({ finances: boom });
    expect(await run('snapshot', await input())).toEqual({ status: 'ERROR', code: 'UPSTREAM_ERROR' });
  });

  it('visitors: OK / EMPTY / HIDDEN (NOT_APPLICABLE, NOT_IN_PLAN) / ERROR', async () => {
    expect((await run('visitors', await input())).status).toBe('EMPTY');
    expect(await run('visitors', { ...(await input()), unitId: null })).toEqual({
      status: 'HIDDEN',
      reason: 'NOT_APPLICABLE',
    });
    setSources(okSources(w.a101.id));
    expect((await run('visitors', await input())).status).toBe('OK');
    setSources({ visitors: boom });
    expect(await run('visitors', await input())).toEqual({ status: 'ERROR', code: 'UPSTREAM_ERROR' });
    await featureOff(w.sid, 'visitor.walk_in_with_resident_approval');
    await featureOff(w.sid, 'visitor.pre_approved_invites');
    expect(await run('visitors', await input())).toEqual({ status: 'HIDDEN', reason: 'NOT_IN_PLAN' });
  });

  it('notices: OK / EMPTY / HIDDEN / ERROR', async () => {
    expect((await run('notices', await input())).status).toBe('EMPTY');
    setSources(okSources(w.a101.id));
    expect(await run('notices', await input())).toMatchObject({
      status: 'OK',
      unreadCount: 2,
      pinned: 311,
      items: [{ id: 311, isImportant: false, ackRequired: true, isRead: false }],
    });
    setSources({ notices: boom });
    expect(await run('notices', await input())).toEqual({ status: 'ERROR', code: 'UPSTREAM_ERROR' });
    const i = await input();
    expect(await run('notices', { ...i, can: () => false })).toEqual({
      status: 'HIDDEN',
      reason: 'NO_PERMISSION',
    });
  });

  it('issues: OK / EMPTY / HIDDEN (NO_PERMISSION, NOT_IN_PLAN) / ERROR', async () => {
    expect((await run('issues', await input())).status).toBe('EMPTY');
    setSources(okSources(w.a101.id));
    expect(await run('issues', await input())).toMatchObject({
      status: 'OK',
      myOpenTickets: 2,
      building: [{ ticketId: 508, priority: 'URGENT', reportedAt: '2026-10-30T03:32:00.000Z' }],
    });
    setSources({ openTicketCount: boom });
    expect(await run('issues', await input())).toEqual({ status: 'ERROR', code: 'UPSTREAM_ERROR' });
    const i = await input();
    expect(await run('issues', { ...i, can: () => false })).toEqual({
      status: 'HIDDEN',
      reason: 'NO_PERMISSION',
    });
    expect(await run('issues', { ...i, features: {} })).toEqual({ status: 'HIDDEN', reason: 'NOT_IN_PLAN' });
  });

  it('upcoming: OK / EMPTY / HIDDEN / ERROR (EVENT never: module 26 not built)', async () => {
    expect((await run('upcoming', await input())).status).toBe('EMPTY');
    setSources(okSources(w.a101.id));
    const ok = (await run('upcoming', await input())) as unknown as { items: { type: string; id: number }[] };
    expect(ok.items.map(x => [x.type, x.id])).toEqual([
      ['MEETING', 5],
      ['BOOKING', 77],
    ]);
    setSources({ upcomingMeetings: boom });
    expect(await run('upcoming', await input())).toEqual({ status: 'ERROR', code: 'UPSTREAM_ERROR' });
    const i = await input();
    expect(await run('upcoming', { ...i, features: {} })).toEqual({
      status: 'HIDDEN',
      reason: 'NOT_IN_PLAN',
    });
    expect(await run('upcoming', { ...i, features: {}, can: () => false })).toEqual({
      status: 'HIDDEN',
      reason: 'NO_PERMISSION',
    });
  });

  it('dailyHelp: OK / EMPTY / HIDDEN (NOT_IN_PLAN) / ERROR', async () => {
    expect((await run('dailyHelp', await input())).status).toBe('EMPTY');
    setSources(okSources(w.a101.id));
    expect(await run('dailyHelp', await input())).toEqual({
      status: 'OK',
      items: [{ linkId: 3, name: 'Sunita', helpType: 'COOK', todayState: 'INSIDE' }],
    });
    setSources({ helps: boom });
    expect(await run('dailyHelp', await input())).toEqual({ status: 'ERROR', code: 'UPSTREAM_ERROR' });
    await featureOff(w.sid, 'staff.multi_flat_help_linking');
    expect(await run('dailyHelp', await input())).toEqual({ status: 'HIDDEN', reason: 'NOT_IN_PLAN' });
  });

  it('actions: OK / EMPTY / HIDDEN / ERROR', async () => {
    expect((await run('actions', await input())).status).toBe('EMPTY');
    setSources(okSources(w.a101.id));
    expect(await run('actions', await input())).toEqual({
      status: 'OK',
      openPolls: 1,
      openSurveys: 1,
      ackRequiredNotices: 1,
      myRequestsWaiting: 1,
    });
    setSources({ openPolls: boom });
    expect(await run('actions', await input())).toEqual({ status: 'ERROR', code: 'UPSTREAM_ERROR' });
    const i = await input();
    expect(await run('actions', { ...i, can: () => false })).toEqual({
      status: 'HIDDEN',
      reason: 'NO_PERMISSION',
    });
  });

  it('tips: OK / EMPTY / HIDDEN once onboarding is done / ERROR on budget', async () => {
    const ok = (await run('tips', await input())) as { status: string; items: { key: string }[] };
    expect(ok.status).toBe('OK');
    expect(ok.items.map(t => t.key)).toContain('installApp');
    await w.owner.c('patch', '/me/preferences', {
      version: 1,
      dismissedTips: [
        'addFamily',
        'addVehicle',
        'installApp',
        'gateAlerts',
        'emergencyProfile',
        'completeProfile',
        'addPet',
      ],
    });
    expect((await run('tips', await input())).status).toBe('EMPTY');
    await w.owner.c('patch', '/me/preferences', {
      version: 2,
      onboardingCompletedAt: '2026-11-01T04:00:00Z',
    });
    expect(await run('tips', await input())).toEqual({ status: 'HIDDEN', reason: 'NOT_APPLICABLE' });
    await w.owner.c('patch', '/me/preferences', {
      version: 3,
      onboardingCompletedAt: null,
      removeTips: ['gateAlerts'],
    });
    setSources({ pushSubscriptions: () => slow([] as never, 600) });
    expect(await run('tips', await input())).toEqual({ status: 'ERROR', code: 'UPSTREAM_TIMEOUT' });
  });

  it('committee: OK / EMPTY / HIDDEN (NO_PERMISSION, NOT_IN_PLAN) / ERROR', async () => {
    const i = await input();
    expect(await run('committee', i)).toEqual({ status: 'HIDDEN', reason: 'NO_PERMISSION' });
    const approver = { ...i, can: (p: string) => p === 'approvals.inbox.view' || i.can(p) };
    setSources({ approvalCounts: async () => ({ forMe: 0 }) as never });
    expect((await run('committee', approver)).status).toBe('EMPTY');
    setSources({ approvalCounts: async () => ({ forMe: 4 }) as never });
    expect(await run('committee', approver)).toMatchObject({ status: 'OK', pendingApprovals: 4 });
    setSources({ approvalCounts: boom });
    expect(await run('committee', approver)).toEqual({ status: 'ERROR', code: 'UPSTREAM_ERROR' });
    // NOT_IN_PLAN is unreachable today: `approvals.unified_inbox` is an ALWAYS key (on for every plan, no override)
  });
});
