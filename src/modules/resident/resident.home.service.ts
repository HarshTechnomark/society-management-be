import { ResidentPreference } from '../../models';
import type { HomeLayout } from '../../models/resident-preference.model';
import { logger } from '../../lib/logger';
import { now } from '../../lib/clock';
import type { Ctx } from '../../types/context';
import { computeFeatures, featureOn } from './resident.access';
import {
  CARD_KEYS,
  DEFAULT_QUICK_ACTIONS,
  ENT,
  LIMITS,
  PERM,
  QUICK_ACTION_FEATURE,
  TIP_LINKS,
  type CardKey,
  type Features,
  type QuickAction,
  type TipKey,
} from './resident.constants';
import { sources, UpstreamTimeout, withBudget } from './resident.sources';
import { resolveUnit, type MyUnit } from './resident.units.service';
import { touchHome } from './resident.preferences.service';
import { adminAppUrl } from './resident.appconfig.service';

export type HiddenReason = 'NO_PERMISSION' | 'NOT_IN_PLAN' | 'SETTING_OFF' | 'NOT_APPLICABLE';
export type Card =
  | ({ status: 'OK' | 'EMPTY' } & Record<string, unknown>)
  | { status: 'HIDDEN'; reason: HiddenReason }
  | { status: 'ERROR'; code: 'UPSTREAM_TIMEOUT' | 'UPSTREAM_ERROR' };

const hidden = (reason: HiddenReason): Card => ({ status: 'HIDDEN', reason });
const card = (empty: boolean, body: Record<string, unknown>): Card => ({
  status: empty ? 'EMPTY' : 'OK',
  ...body,
});

/** What every card builder gets: the request ctx, the resolved unit and the caller's features (computed once). */
export interface HomeInput {
  ctx: Ctx;
  societyId: number;
  unitId: number | null;
  unit: MyUnit | null;
  units: MyUnit[];
  features: Features;
  pref: ResidentPreference | null;
  can: (perm: string) => boolean;
}

const n = (v: unknown) => Number(v ?? 0);
const iso = (d: unknown) => (d ? new Date(d as string).toISOString() : null);
const settledValue = <T>(r: PromiseSettledResult<T>, fallback: T): T =>
  r.status === 'fulfilled' ? r.value : fallback;

/** Local `YYYY-MM-DD` of a time in the society time zone. */
const localDate = (d: Date | string, tz: string) =>
  new Intl.DateTimeFormat('en-CA', {
    timeZone: tz,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(new Date(d));

// ---------------------------------------------------------------------------------------------------------------- cards
async function headerCard(i: HomeInput): Promise<Card> {
  const s = sources();
  const [unread, waiting, emergencies, sos] = await Promise.allSettled([
    s.unreadNotifications(i.ctx.user!.id, i.societyId),
    s.waitingCounts(i.societyId, i.ctx.unitIds ?? []),
    s.emergencies(i.ctx),
    i.can(PERM.home) ? s.sos(i.ctx) : Promise.resolve({ data: [] as { id: number; status: string }[] }),
  ]);
  const em = settledValue(emergencies, [] as { id: number; type: string; title: string }[])[0];
  const activeSos = settledValue(sos, { data: [] } as { data: { id: number; status: string }[] }).data.find(
    a => ['RAISED', 'ACKNOWLEDGED'].includes(a.status),
  );
  return card(false, {
    greetingName: (i.ctx.user?.name ?? '').trim().split(/\s+/)[0] || null,
    unitLabel: i.unit?.label ?? null,
    relation: i.unit?.relation ?? null,
    unreadNotifications: settledValue(unread, 0),
    pendingVisitorApprovals: [...settledValue(waiting, new Map<number, number>()).values()].reduce(
      (a, b) => a + b,
      0,
    ),
    activeEmergency: em ? { id: em.id, type: em.type, title: em.title } : null,
    activeSos: activeSos ? { id: activeSos.id, status: activeSos.status } : null,
  });
}

type CollectionItem = Awaited<ReturnType<ReturnType<typeof sources>['collections']>>[number];
const myStatusOf = (c: CollectionItem, unitId: number | null) => {
  const r = c.myRequests.find(x => x.unitId === unitId);
  if (!r) return 'NONE';
  if (r.status === 'PAID' || (n(r.amountPaise) > 0 && n(r.paidPaise) >= n(r.amountPaise))) return 'PAID';
  return n(r.paidPaise) > 0 ? 'PART_PAID' : 'NOT_PAID';
};

async function duesCard(i: HomeInput): Promise<Card> {
  if (!i.can(PERM.dues)) return hidden('NO_PERMISSION');
  if (!i.unitId) return hidden('NOT_APPLICABLE');
  const s = sources();
  const dues = await s.dues(i.ctx);
  const mine = dues.units.find(u => u.unitId === i.unitId);
  if (!mine) return hidden('NOT_APPLICABLE'); // BR-11-61: this relation sees no invoices of the unit
  const payables = await featureOn(i.societyId, 'billing.one_payables_list_per_flat').then(on =>
    on ? s.payables(i.ctx, i.unitId!) : null,
  );
  const collections = i.features.collections ? await s.collections(i.ctx) : [];
  const optional = collections
    .filter(
      c =>
        !c.isMandatory &&
        c.status === 'PUBLISHED' &&
        ['NOT_PAID', 'PART_PAID'].includes(myStatusOf(c, i.unitId)),
    )
    .slice(0, 3)
    .map(c => ({
      id: c.id,
      title: c.title,
      suggestedPaise: c.suggestedAmountPaise ?? c.amountPerUnitPaise ?? null,
    }));
  const gatewayReady = Boolean(payables?.gatewayReady);
  const outstandingPaise = n(mine.outstandingPaise);
  return card(outstandingPaise === 0 && optional.length === 0, {
    outstandingPaise,
    overduePaise: n(mine.overduePaise),
    nextDueDate: mine.nextDueDate ?? null,
    openInvoiceCount: n(mine.openInvoiceCount),
    advanceBalancePaise: n(payables?.advanceBalancePaise),
    optionalCollections: optional,
    rebateNote: null,
    gatewayReady,
    payEnabled: gatewayReady && (i.can(PERM.paymentsCreate) || i.can(PERM.dues)),
  });
}

async function snapshotCard(i: HomeInput): Promise<Card> {
  const s = sources();
  const showBalance = Boolean(i.features.finances);
  const snapshotOn = await featureOn(i.societyId, ENT.societySnapshot);
  const permitted = i.can(PERM.financesView) || i.can(PERM.dues);
  if (!permitted) return hidden('NO_PERMISSION');
  if (!showBalance && !snapshotOn) return hidden(i.can(PERM.financesView) ? 'SETTING_OFF' : 'NOT_IN_PLAN');
  let balance: Record<string, unknown> | null = null;
  if (showBalance) {
    const f = await s.finances(i.societyId);
    balance = {
      level: f.level,
      totalPaise: n(f.totalPaise),
      inBankPaise: n(f.inBankPaise),
      clearingPaise: n(f.clearingPaise),
      cashPaise: n(f.cashPaise),
      changedAt: iso(f.changedAt),
    };
  }
  let collections: Record<string, unknown>[] = [];
  let buildingIssuesOpen: number | null = null;
  if (snapshotOn) {
    if (i.features.collections)
      collections = (await s.collections(i.ctx))
        .filter(c => c.status === 'PUBLISHED')
        .slice(0, 2)
        .map(c => ({
          id: c.id,
          title: c.title,
          collectedPaise: n(c.collectedPaise),
          targetPaise: c.targetPaise === null || c.targetPaise === undefined ? null : n(c.targetPaise),
          pct: c.percent ?? null,
          contributorFlats: c.contributorCount ?? null,
          totalFlats: c.requestCount ?? null,
          myStatus: myStatusOf(c, i.unitId),
        }));
    if (i.features.buildingIssues && i.ctx.unitIds?.length)
      buildingIssuesOpen = (await s.buildingIssues(i.societyId, i.ctx.unitIds)).length;
  }
  return card(!balance && collections.length === 0 && !buildingIssuesOpen, {
    balance,
    collections,
    buildingIssuesOpen,
  });
}

async function visitorsCard(i: HomeInput): Promise<Card> {
  if (!i.can(PERM.visitorsView)) return hidden('NO_PERMISSION');
  if (!i.features.walkInApproval && !i.features.passes) return hidden('NOT_IN_PLAN');
  if (!i.unitId) return hidden('NOT_APPLICABLE');
  const s = sources();
  const tz = i.ctx.society!.timezone;
  let pending: Record<string, unknown>[] = [];
  let today: Record<string, unknown>[] = [];
  if (i.features.walkInApproval) {
    const [w, recent] = await Promise.all([
      s.visitors(i.ctx, { unitId: i.unitId, status: ['WAITING'], limit: 5 }),
      s.visitors(i.ctx, { unitId: i.unitId, limit: 30 }),
    ]);
    pending = (w.items as any[]).map(e => ({
      entryId: e.id,
      name: e.visitor?.name ?? null,
      purpose: e.purpose ?? null,
      gateName: e.entryGate?.name ?? null,
      expiresAt: iso(e.approvalExpiresAt),
      hasPhoto: Boolean(e.hasPhoto),
    }));
    const todayKey = localDate(now(), tz);
    today = (recent.items as any[])
      .filter(e => e.status !== 'WAITING' && localDate(e.checkedInAt ?? e.createdAt, tz) === todayKey)
      .slice(0, 10)
      .map(e => ({ entryId: e.id, name: e.visitor?.name ?? null, status: e.status }));
  }
  const parcelsAtGate = i.features.deliveries
    ? n((await s.deliveriesAtGate(i.ctx, i.unitId)).pagination.total)
    : 0;
  return card(pending.length === 0 && today.length === 0 && parcelsAtGate === 0, {
    pending,
    today,
    parcelsAtGate,
  });
}

async function noticesCard(i: HomeInput): Promise<Card> {
  if (!i.can(PERM.noticesView)) return hidden('NO_PERMISSION');
  const s = sources();
  const [list, unread] = await Promise.all([
    s.notices(i.ctx, { page: 1, limit: 3 }),
    s.notices(i.ctx, { unread: true, page: 1, limit: 1 }),
  ]);
  const items = list.items.map(x => ({
    id: x.id,
    title: x.title,
    category: x.category,
    isImportant: x.priority === 'HIGH',
    ackRequired: Boolean(x.requiresAck),
    isRead: x.readAt !== null && x.readAt !== undefined,
    publishedAt: iso(x.publishedAt),
  }));
  const pinned = list.items.find(x => x.isPinned)?.id ?? null;
  return card(items.length === 0, { items, unreadCount: n(unread.pagination.total), pinned });
}

async function issuesCard(i: HomeInput): Promise<Card> {
  if (!i.can(PERM.helpdeskView)) return hidden('NO_PERMISSION');
  if (!i.features.helpdesk && !i.features.buildingIssues) return hidden('NOT_IN_PLAN');
  if (!i.unitId) return hidden('NOT_APPLICABLE');
  const s = sources();
  const [building, mine] = await Promise.all([
    i.features.buildingIssues ? s.buildingIssues(i.societyId, i.ctx.unitIds ?? []) : Promise.resolve([]),
    i.features.helpdesk ? s.openTicketCount(i.ctx, i.unitId) : Promise.resolve(0),
  ]);
  const list = building.slice(0, 3).map(t => ({
    ticketId: t.id,
    title: t.title,
    status: t.status,
    priority: t.priority,
    reportedAt: iso(t.createdAt),
  }));
  return card(list.length === 0 && mine === 0, { building: list, myOpenTickets: n(mine) });
}

async function upcomingCard(i: HomeInput): Promise<Card> {
  const s = sources();
  const bookingsOn = Boolean(i.features.amenities);
  const meetingsOn = Boolean(i.features.meetings);
  const eventsOn = Boolean(i.features.events);
  if (!bookingsOn && !meetingsOn && !eventsOn)
    return hidden(
      i.can(PERM.amenitiesView) || i.can(PERM.pollsView) || i.can(PERM.communityView)
        ? 'NOT_IN_PLAN'
        : 'NO_PERMISSION',
    );
  const unitIds = i.unitId ? [i.unitId] : [];
  const [bookings, meetings, community] = await Promise.all([
    bookingsOn && unitIds.length ? s.upcomingBookings(i.societyId, unitIds, 4) : Promise.resolve([]),
    meetingsOn ? s.upcomingMeetings(i.ctx) : Promise.resolve({ data: [] as any[] }),
    eventsOn ? s.communityCard(i.ctx) : Promise.resolve({ latestPosts: [], nextEvent: null }),
  ]);
  const next = community.nextEvent;
  const at = now().getTime();
  const items = [
    ...bookings.map(b => ({
      type: 'BOOKING',
      id: b.id,
      title: b.amenityName,
      startsAt: iso(b.startAt)!,
      status: b.status,
    })),
    ...(meetings.data as any[])
      .filter(m => m.scheduledStartAt && new Date(m.scheduledStartAt).getTime() >= at - 3 * 3_600_000)
      .map(m => ({
        type: 'MEETING',
        id: m.id,
        title: m.title,
        startsAt: iso(m.scheduledStartAt)!,
        status: m.status,
      })),
    // module 26: the next event the caller may see (spec 25 `upcoming` source "26 next event")
    ...(next
      ? [{ type: 'EVENT', id: next.id, title: next.title, startsAt: next.startAt, status: 'PUBLISHED' }]
      : []),
  ]
    .sort((a, b) => a.startsAt.localeCompare(b.startsAt))
    .slice(0, 4);
  return card(items.length === 0, { items });
}

async function dailyHelpCard(i: HomeInput): Promise<Card> {
  if (!i.can(PERM.householdView)) return hidden('NO_PERMISSION');
  if (!i.features.domesticHelp) return hidden('NOT_IN_PLAN');
  if (!i.unitId) return hidden('NOT_APPLICABLE');
  const items = (await sources().helps(i.societyId, [i.unitId])).map(h => ({
    linkId: h.linkId,
    name: h.name,
    helpType: h.helpType,
    todayState: h.todayState,
  }));
  return card(items.length === 0, { items });
}

async function actionsCard(i: HomeInput): Promise<Card> {
  if (!i.can(PERM.pollsView) && !i.can(PERM.noticesView) && !i.can(PERM.requestsView))
    return hidden('NO_PERMISSION');
  const s = sources();
  const [polls, surveys, notices, counts] = await Promise.all([
    i.features.polls ? s.openPolls(i.ctx).then(p => n(p.pagination.total)) : Promise.resolve(0),
    i.features.surveys
      ? s.surveys(i.ctx).then(l => l.filter(x => x.status === 'OPEN' && !x.responded).length)
      : Promise.resolve(0),
    i.can(PERM.noticesView)
      ? s
          .notices(i.ctx, { page: 1, limit: 50 })
          .then(l => l.items.filter(x => x.requiresAck && !x.acknowledgedAt).length)
      : Promise.resolve(0),
    i.features.approvalRequests
      ? s.approvalCounts(i.societyId, i.ctx.user!.id).then(c => n(c.submittedOpen))
      : Promise.resolve(0),
  ]);
  return card(polls + surveys + notices + counts === 0, {
    openPolls: polls,
    openSurveys: surveys,
    ackRequiredNotices: notices,
    myRequestsWaiting: counts,
  });
}

/** 8.4 tip rules: a tip shows while not dismissed and its fact is still true; a fact that cannot be read hides the tip. */
async function tipsCard(i: HomeInput): Promise<Card> {
  if (i.pref?.onboardingCompletedAt) return hidden('NOT_APPLICABLE');
  const s = sources();
  const dismissed = new Set(i.pref?.dismissedTips ?? []);
  const unitId = i.unitId;
  const checks: [TipKey, () => Promise<boolean>][] = [
    ['completeProfile', async () => !i.ctx.user?.name],
    [
      'addFamily',
      async () =>
        Boolean(unitId) &&
        Boolean(i.features.familyMembers) &&
        (await s.activeLinkCount(i.societyId, unitId!)) <= 1,
    ],
    [
      'addVehicle',
      async () =>
        Boolean(unitId) &&
        Boolean(i.features.vehicles) &&
        (await s.vehiclesOfUnit(i.societyId, unitId!)).length === 0,
    ],
    ['installApp', async () => true],
    ['gateAlerts', async () => (await s.pushSubscriptions(i.ctx)).length === 0],
    [
      'emergencyProfile',
      async () => Boolean(i.features.emergencyProfile) && !(await s.hasEmergencyProfile(i.ctx)),
    ],
    [
      'addPet',
      async () =>
        Boolean(unitId) &&
        Boolean(i.features.pets) &&
        !(await s.pets(i.ctx)).some((p: any) => p.unitId === unitId),
    ],
  ];
  const results = await Promise.allSettled(checks.map(([k, f]) => (dismissed.has(k) ? false : f())));
  const items = checks
    .filter((_, idx) => settledValue(results[idx]!, false))
    .map(([key]) => ({ key, titleKey: `tips.${key}.title`, deepLink: TIP_LINKS[key] }));
  return card(items.length === 0, { items });
}

async function committeeCard(i: HomeInput): Promise<Card> {
  if (!i.can(PERM.approvalsInbox)) return hidden('NO_PERMISSION');
  if (!(await featureOn(i.societyId, ENT.approvalsInbox))) return hidden('NOT_IN_PLAN');
  const c = await sources().approvalCounts(i.societyId, i.ctx.user!.id);
  const pendingApprovals = n(c.forMe);
  return card(pendingApprovals === 0, { pendingApprovals, adminAppUrl: adminAppUrl() });
}

/** BR-25-22: the stored layout resolved against defaults; quick actions the caller may not use are removed. */
export function layoutCard(pref: ResidentPreference | null, features: Features): Card {
  const l = (pref?.homeLayout ?? {}) as HomeLayout;
  const order = l.cardOrder?.length ? [...l.cardOrder] : [...CARD_KEYS];
  for (const k of CARD_KEYS) if (!order.includes(k)) order.push(k);
  const quick = ((l.quickActions?.length ? l.quickActions : DEFAULT_QUICK_ACTIONS) as QuickAction[]).filter(
    q => (QUICK_ACTION_FEATURE[q] ?? []).some(f => features[f]),
  );
  return {
    status: 'OK',
    simpleMode: Boolean(pref?.simpleMode),
    cardOrder: order,
    hiddenCards: (l.hiddenCards ?? []).filter(k => k !== 'header'),
    quickActions: quick,
  };
}

export const CARD_BUILDERS: Record<CardKey, (i: HomeInput) => Promise<Card>> = {
  header: headerCard,
  dues: duesCard,
  visitors: visitorsCard,
  snapshot: snapshotCard,
  issues: issuesCard,
  notices: noticesCard,
  actions: actionsCard,
  upcoming: upcomingCard,
  dailyHelp: dailyHelpCard,
  tips: tipsCard,
  committee: committeeCard,
};

/** BR-25-3: one card with its own budget and try/catch; never throws. */
export async function runCard(
  key: CardKey,
  input: HomeInput,
  budgetMs: number = LIMITS.cardBudgetMs,
): Promise<Card> {
  try {
    return await withBudget(budgetMs, () => CARD_BUILDERS[key](input));
  } catch (err) {
    if (err instanceof UpstreamTimeout) return { status: 'ERROR', code: 'UPSTREAM_TIMEOUT' };
    logger.warn({ err, card: key, societyId: input.societyId }, 'resident home card failed');
    return { status: 'ERROR', code: 'UPSTREAM_ERROR' };
  }
}

/** 8.1 `GET /me/home`. `unitId` is checked first (404 UNIT_NOT_FOUND), then every card runs in parallel (`Promise.allSettled`). */
export async function home(ctx: Ctx, q: { unitId?: number; cards?: CardKey[]; touch?: number }) {
  const societyId = ctx.society!.id;
  const { unitId, units } = await resolveUnit(ctx, q.unitId);
  const [features, pref] = await Promise.all([
    computeFeatures(societyId, ctx.permissions ?? new Set()),
    ResidentPreference.findOne({ where: { userId: ctx.user!.id } }),
  ]);
  const input: HomeInput = {
    ctx,
    societyId,
    unitId,
    unit: units.find(u => u.unitId === unitId) ?? null,
    units,
    features,
    pref,
    can: p => ctx.permissions?.has(p) ?? false,
  };
  const keys = q.cards?.length ? q.cards : [...CARD_KEYS];
  const settled = await Promise.allSettled(keys.map(k => runCard(k, input)));
  const cards: Record<string, Card> = {};
  keys.forEach((k, idx) => {
    const r = settled[idx]!;
    cards[k] = r.status === 'fulfilled' ? r.value : { status: 'ERROR', code: 'UPSTREAM_ERROR' };
  });
  cards.layout = layoutCard(pref, features);
  if (q.touch === 1) await touchHome(ctx.user!.id);
  return { unitId, generatedAt: now().toISOString(), cards };
}
