import { Op } from 'sequelize';
import { AuditLog, InboxItem, Payment, ResidentPreference, User } from '../../models';
import { addDays, now } from '../../lib/clock';
import { logger } from '../../lib/logger';
import { systemCtx, type Ctx } from '../../types/context';
import { ZipBuilder } from '../societies/societies.zip';
import { authAccess } from '../access-control/access-control.public';
import { residents } from '../residents/residents.public';
import { listMine as listMyMandates } from '../payments/payments.autopay.service';
import { listMyBookings } from '../amenities/amenities.reads.service';
import { getPreferences as getNotificationPrefs } from '../communication/communication.prefs.service';
import { getPrivacy } from '../residents/residents.directory.service';
import { getProfile } from '../residents/residents.emergency.service';
import { ownResident } from '../residents/residents.service';
import { memberCtxFor } from './resident.access';
import { orderedUnits } from './resident.units.service';
import { sources } from './resident.sources';
import { PASS_STATUSES } from '../gate/gate.constants';

/** 8.11: at most 200 MB; larger sources are truncated with a note in README.txt (never silently). */
const MAX_BYTES = 200 * 1024 * 1024;
const PAGE = 100;
const MAX_PAYMENTS = 5000;

const iso = (d: unknown) => (d ? new Date(d as string).toISOString() : null);
const safe = async <T>(notes: string[], label: string, fn: () => Promise<T>, fallback: T): Promise<T> => {
  try {
    return await fn();
  } catch (err) {
    logger.warn({ err, label }, 'personal export section skipped');
    notes.push(`${label}: not available (${(err as { code?: string }).code ?? 'ERROR'})`);
    return fallback;
  }
};

/**
 * Builds the zip of 8.11 for ONE user (BR-25-27): each society section is read with a member context of that user (module 03
 * `computeAccess`: the user's own units and permissions), so every owner read applies its own visibility rules; household members
 * appear with name and relation only, visitors with name, purpose and time, payments only where the user is the payer.
 */
export async function buildPersonalExport(userId: number): Promise<{ content: Buffer; generatedAt: Date }> {
  const generatedAt = now();
  const user = await User.findByPk(userId);
  if (!user) throw new Error('USER_NOT_FOUND');
  const notes: string[] = [];
  const base = systemCtx('job:resident-export');
  const ctxUser = {
    id: userId,
    name: user.name,
    mobile: user.mobile,
    email: user.email,
    platformRoleId: user.platformRoleId ?? null,
    status: user.status,
  } as NonNullable<Ctx['user']>;
  const userCtx: Ctx = { ...base, user: ctxUser };

  const all = await authAccess.listMemberships(userId);
  const memberships = all.filter(m => m.memberId);
  const profile: Record<string, unknown> = {
    name: user.name,
    mobile: user.mobile,
    email: user.email,
    locale: user.locale,
    photoFileId: user.photoFileId ?? null,
    createdAt: iso(user.createdAt),
    privacyBySociety: {} as Record<string, unknown>,
  };
  const membershipOut: unknown[] = [];
  const household: Record<string, unknown> = {};
  const payments: Record<string, unknown> = {};
  const invoices: Record<string, unknown> = {};
  const tickets: Record<string, unknown> = {};
  const visitors: Record<string, unknown> = {};
  const bookings: Record<string, unknown> = {};

  for (const m of memberships) {
    const sid = String(m.societyId);
    const ctx = await memberCtxFor(base, m.societyId, ctxUser);
    const unitIds = ctx?.unitIds ?? (await residents.unitIdsForUser(m.societyId, userId).catch(() => []));
    const units = ctx ? await safe(notes, `units ${sid}`, () => orderedUnits(ctx), []) : [];
    membershipOut.push({
      societyId: m.societyId,
      societyName: m.societyName,
      role: m.roleName,
      status: m.status,
      units: units.length
        ? units.map(u => ({ unitId: u.unitId, label: u.label, relation: u.relation }))
        : unitIds.map(id => ({ unitId: id })),
    });
    if (!ctx) {
      notes.push(`Society ${m.societyName}: membership not active, only the membership is listed`);
      continue;
    }
    profile.privacyBySociety = {
      ...(profile.privacyBySociety as object),
      [sid]: await safe(notes, `privacy ${sid}`, () => getPrivacy(ctx, m.societyId), null),
    };

    // household: members with name and relation only (BR-25-27), vehicles and pets of the user's units, own emergency profile
    const perUnit: unknown[] = [];
    for (const u of units) {
      const people = await safe(
        notes,
        `household ${sid}`,
        () => residents.listForUnit(m.societyId, u.unitId),
        [],
      );
      const veh = await safe(
        notes,
        `vehicles ${sid}`,
        () => sources().vehiclesOfUnit(m.societyId, u.unitId),
        [],
      );
      perUnit.push({
        unitId: u.unitId,
        label: u.label,
        members: people.filter(p => p.userId !== userId).map(p => ({ name: p.name, relation: p.relation })),
        vehicles: veh.map(v => ({
          regNo: v.regNoDisplay,
          vehicleClass: v.vehicleClass,
          make: v.make,
          model: v.model,
          colour: v.colour,
        })),
      });
    }
    const pets = await safe(notes, `pets ${sid}`, () => sources().pets(ctx), [] as any[]);
    const emergency = await safe(
      notes,
      `emergency profile ${sid}`,
      async () => getProfile(m.societyId, (await ownResident(ctx, m.societyId)).id!),
      null,
    );
    household[sid] = {
      units: perUnit,
      pets: (pets as any[]).map(p => ({
        unitId: p.unitId,
        name: p.name,
        species: p.species,
        breed: p.breed,
      })),
      emergencyProfile: emergency,
    };

    // payments: only where the user is the payer (BR-25-27); AutoPay mandates are masked by module 12
    const own = await Payment.findAll({
      where: { societyId: m.societyId, payerUserId: userId },
      order: [
        ['paymentDate', 'DESC'],
        ['id', 'DESC'],
      ],
      limit: MAX_PAYMENTS,
    });
    const mandates = await safe(
      notes,
      `autopay ${sid}`,
      async () => (await listMyMandates(ctx, { page: 1, limit: 100 })).items,
      [] as any[],
    );
    payments[sid] = {
      payments: own.map(p => ({
        id: p.id,
        unitId: p.unitId,
        method: p.method,
        status: p.status,
        amountPaise: Number(p.amountPaise),
        toInvoicesPaise: Number(p.toInvoicesPaise ?? 0),
        toCollectionsPaise: Number(p.toCollectionsPaise ?? 0),
        toAdvancePaise: Number(p.toAdvancePaise ?? 0),
        paymentDate: p.paymentDate,
        receiptNo: p.receiptNo,
        referenceNo: p.referenceNo,
      })),
      autopayMandates: (mandates as any[]).map(x => ({
        id: x.id,
        unitId: x.unitId,
        mandateType: x.mandateType,
        maxAmountPaise: x.maxAmountPaise,
        status: x.status,
        instrument: x.payerInstrumentMasked,
        startDate: x.startDate,
        endDate: x.endDate,
      })),
    };

    if (ctx.permissions?.has('resident.dues.view')) {
      const inv = await safe(notes, `invoices ${sid}`, () => sources().invoices(ctx, undefined, PAGE), {
        items: [],
        pagination: { total: 0 },
      } as never);
      if (inv.pagination.total > inv.items.length)
        notes.push(`invoices ${sid}: the latest ${PAGE} are included`);
      invoices[sid] = inv.items.map((i: any) => ({
        id: i.id,
        invoiceNo: i.invoiceNo,
        unitLabel: i.unitLabel,
        periodLabel: i.periodLabel,
        invoiceDate: i.invoiceDate,
        dueDate: i.dueDate,
        totalPaise: i.totalPaise,
        paidPaise: i.paidPaise,
        outstandingPaise: i.outstandingPaise,
        status: i.status,
      }));
    }
    if (ctx.permissions?.has('resident.helpdesk.view'))
      tickets[sid] = await safe(
        notes,
        `tickets ${sid}`,
        async () =>
          ((await sources().myTickets(ctx, PAGE)).items as any[]).map(t => ({
            id: t.id,
            ticketNo: t.ticketNo,
            kind: t.kind,
            title: t.title,
            status: t.status,
            myRelation: t.myRelation ?? null,
            createdAt: iso(t.createdAt),
            resolvedAt: iso(t.resolvedAt),
          })),
        [],
      );
    if (ctx.permissions?.has('resident.visitors.view'))
      visitors[sid] = await safe(
        notes,
        `visitors ${sid}`,
        async () => {
          const visits: unknown[] = [];
          const passes: unknown[] = [];
          for (const u of units) {
            const r = await sources().visitors(ctx, { unitId: u.unitId, limit: PAGE });
            visits.push(
              ...(r.items as any[]).map(e => ({
                unitLabel: e.unitLabel,
                visitorName: e.visitor?.name ?? null,
                purpose: e.purpose ?? null,
                status: e.status,
                at: iso(e.checkedInAt ?? e.createdAt),
                leftAt: iso(e.checkedOutAt),
              })),
            );
            // 8.11 "visits and passes": no code, QR token or visitor mobile
            for (const status of PASS_STATUSES) {
              const p = await sources().passes(ctx, { unitId: u.unitId, status, limit: PAGE });
              passes.push(
                ...(p.items as any[]).map(x => ({
                  unitLabel: x.unitLabel,
                  visitorName: x.visitorName,
                  visitorType: x.visitorType,
                  purpose: x.purpose ?? null,
                  passType: x.passType,
                  status: x.status,
                  guestCount: x.guestCount,
                  validFrom: iso(x.validFrom),
                  validUntil: iso(x.validUntil),
                  startDate: x.startDate ?? null,
                  endDate: x.endDate ?? null,
                  daysOfWeek: x.daysOfWeek ?? null,
                  windowStart: x.windowStart ?? null,
                  windowEnd: x.windowEnd ?? null,
                  entriesUsed: x.entriesUsed,
                  createdByMe: x.hostUserId === ctx.user?.id,
                  createdAt: iso(x.createdAt),
                })),
              );
            }
          }
          return { visits, passes };
        },
        { visits: [], passes: [] },
      );
    if (ctx.permissions?.has('resident.amenities.view'))
      bookings[sid] = await safe(
        notes,
        `bookings ${sid}`,
        async () => {
          const [up, past] = await Promise.all([
            listMyBookings(ctx, { scope: 'UPCOMING', page: 1, limit: PAGE }),
            listMyBookings(ctx, { scope: 'PAST', page: 1, limit: PAGE }),
          ]);
          return [...up.data, ...past.data].map((b: any) => ({
            id: b.id,
            bookingNo: b.bookingNo,
            amenityName: b.amenityName ?? b.amenity?.name ?? null,
            date: b.localDate ?? null,
            slot: b.slotLabel ?? null,
            status: b.status,
          }));
        },
        [],
      );
  }

  const notifPrefs = await safe(notes, 'notification preferences', () => getNotificationPrefs(userCtx), null);
  const devices = await safe(notes, 'push devices', () => sources().pushSubscriptions(userCtx), [] as any[]);
  const inbox = await InboxItem.findAll({
    where: { userId, createdAt: { [Op.gte]: addDays(generatedAt, -90) } },
    attributes: ['title', 'category', 'createdAt', 'readAt', 'societyId'],
    order: [['createdAt', 'DESC']],
    limit: 5000,
  });
  const pref = await ResidentPreference.findOne({ where: { userId } });
  const activity = await AuditLog.findAll({
    where: { actorUserId: userId, createdAt: { [Op.gte]: addDays(generatedAt, -365) } },
    attributes: ['action', 'entityType', 'entityId', 'societyId', 'createdAt'],
    order: [['createdAt', 'DESC']],
    limit: 20000,
  });

  const files: Record<string, unknown> = {
    'profile.json': profile,
    'memberships.json': membershipOut,
    'household.json': household,
    'payments.json': payments,
    'invoices.json': invoices,
    'tickets.json': tickets,
    'visitors.json': visitors,
    'bookings.json': bookings,
    'notifications.json': {
      preferences: notifPrefs,
      pushDevices: (devices as any[]).map(d => ({
        app: d.app,
        deviceLabel: d.deviceLabel,
        createdAt: iso(d.createdAt),
      })),
      inboxLast90Days: inbox.map(i => ({
        title: i.title,
        category: i.category,
        societyId: i.societyId,
        createdAt: iso(i.createdAt),
        readAt: iso(i.readAt),
      })),
    },
    'preferences.json': pref
      ? {
          language: pref.language,
          themeMode: pref.themeMode,
          textSize: pref.textSize,
          highContrast: Boolean(pref.highContrast),
          simpleMode: Boolean(pref.simpleMode),
          defaultUnitBySociety: pref.defaultUnitBySociety,
          homeLayout: pref.homeLayout,
          dismissedTips: pref.dismissedTips,
          lastSeenVersions: pref.lastSeenVersions,
          onboardingCompletedAt: iso(pref.onboardingCompletedAt),
        }
      : null,
    'activity.json': activity.map(a => ({
      action: a.action,
      entityType: a.entityType,
      entityId: a.entityId,
      societyId: a.societyId,
      at: iso(a.createdAt),
    })),
  };

  const zip = new ZipBuilder(generatedAt);
  let total = 0;
  for (const [name, value] of Object.entries(files)) {
    let buf = Buffer.from(JSON.stringify(value, null, 2));
    if (total + buf.length > MAX_BYTES) {
      notes.push(`${name}: truncated (the export is limited to 200 MB)`);
      buf = Buffer.from(JSON.stringify({ truncated: true }));
    }
    total += buf.length;
    zip.add(name, buf);
  }
  zip.add('README.txt', Buffer.from(readme(generatedAt, notes)));
  return { content: zip.finish(), generatedAt };
}

function readme(at: Date, notes: string[]): string {
  return [
    'SocietyApp: your personal data',
    `Generated: ${at.toISOString()}`,
    '',
    'This archive holds the data SocietyApp keeps about you, across all your societies:',
    'profile.json, memberships.json, household.json (other people: name and relation only), payments.json (payments you made),',
    'invoices.json, tickets.json, visitors.json (visits and passes: visitor name, purpose and time), bookings.json, notifications.json,',
    'preferences.json and activity.json (your own actions, last 12 months). Amounts are in paise (100 paise = 1 rupee).',
    '',
    'To ask for your account to be deleted, open the app: Profile, Privacy, Delete my account.',
    '',
    ...(notes.length ? ['Notes:', ...notes.map(n => `- ${n}`)] : ['Notes: none']),
    '',
  ].join('\n');
}
