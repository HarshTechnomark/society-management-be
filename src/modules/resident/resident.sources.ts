import type { Ctx } from '../../types/context';
import { myDues, myInvoices } from '../billing/billing.resident.service';
import { getPayables } from '../payments/payments.orders.payables';
import { listMyCollections } from '../payments/payments.collections.resident';
import { societyFinances } from '../accounts/accounts.resident.service';
import { countsFor } from '../approvals/approvals.public';
import { listMyTickets } from '../helpdesk/helpdesk.me.service';
import { helpdeskReports } from '../helpdesk/helpdesk.public';
import { listMyNotices } from '../communication/communication.me.notices.service';
import { unreadCount } from '../communication/communication.public';
import { activeFor } from '../communication/communication.emergency.read';
import { listMine as listMySurveys } from '../communication/communication.surveys.me';
import { listSubscriptions } from '../communication/communication.push.service';
import { listMyVisitors, listMyDeliveries, listMyPasses } from '../gate/gate.me.service';
import { listMine as listMySos } from '../gate/gate.sos.service';
import { visitorEntries } from '../gate/gate.public';
import { bookings } from '../amenities/amenities.public';
import { listMyAmenities } from '../amenities/amenities.catalogue.service';
import { helps } from '../staff/staff.public';
import { myPolls } from '../governance/governance.polls.ballots';
import { myMeetings } from '../governance/governance.meetings.service';
import { myPollList } from '../governance/governance.polls.validation';
import { myMeetingList } from '../governance/governance.meetings.validation';
import { myDocuments } from '../documents/documents.library.service';
import { myDocumentList } from '../documents/documents.library.validation';
import { residents } from '../residents/residents.public';
import { vehicles } from '../parking/parking.public';
import { ownResident } from '../residents/residents.service';
import { getProfile } from '../residents/residents.emergency.service';
import { listMine as listMyPets } from '../residents/residents.pets.service';
import { communityHome } from '../community/community.public';

/**
 * Every read module 25 makes of another module, in one replaceable object (BR-25-2: the same service functions the owner modules'
 * `/me/*` routes call, with the caller's ctx). Tests replace one source to make a card fail or time out (T25-06, T25-07).
 */
const defaults = {
  dues: (ctx: Ctx) => myDues(ctx),
  invoices: (ctx: Ctx, unitId: number | undefined, limit: number) =>
    myInvoices(ctx, { status: 'ALL', page: 1, limit, ...(unitId ? { unitId } : {}) }),
  payables: (ctx: Ctx, unitId: number) => getPayables(ctx, unitId),
  collections: (ctx: Ctx) => listMyCollections(ctx),
  finances: (societyId: number) => societyFinances(societyId),
  approvalCounts: (societyId: number, userId: number) => countsFor(societyId, userId),
  openTicketCount: async (ctx: Ctx, unitId?: number) =>
    (
      await listMyTickets(ctx, {
        tab: 'OPEN',
        sortBy: 'lastActivityAt',
        sortOrder: 'desc',
        page: 1,
        limit: 1,
        ...(unitId ? { unitId } : {}),
      } as never)
    ).pagination.total,
  myTickets: (ctx: Ctx, limit: number) =>
    listMyTickets(ctx, { tab: 'ALL', sortBy: 'lastActivityAt', sortOrder: 'desc', page: 1, limit } as never),
  buildingIssues: (societyId: number, unitIds: number[]) =>
    helpdeskReports.openBuildingIssuesForUnits(societyId, unitIds),
  notices: (ctx: Ctx, q: { unread?: boolean; q?: string; page: number; limit: number }) =>
    listMyNotices(ctx, q),
  unreadNotifications: (userId: number, societyId: number) => unreadCount(userId, { societyId }),
  emergencies: (ctx: Ctx) => activeFor(ctx, 'me'),
  surveys: (ctx: Ctx) => listMySurveys(ctx),
  pushSubscriptions: (ctx: Ctx) => listSubscriptions(ctx),
  visitors: (ctx: Ctx, q: { unitId: number; status?: string[]; from?: string; limit: number }) =>
    listMyVisitors(ctx, { ...q, sortOrder: 'desc', page: 1 } as never),
  passes: (ctx: Ctx, q: { unitId: number; status: string; limit: number }) =>
    listMyPasses(ctx, { ...q, sortOrder: 'desc', page: 1 } as never),
  deliveriesAtGate: (ctx: Ctx, unitId: number) =>
    listMyDeliveries(ctx, { status: 'AT_GATE', unitId, page: 1, limit: 1 } as never),
  sos: (ctx: Ctx) => listMySos(ctx, { page: 1, limit: 5 }),
  waitingCounts: (societyId: number, unitIds: number[]) =>
    visitorEntries.countWaitingForUnits(societyId, unitIds),
  upcomingBookings: (societyId: number, unitIds: number[], limit: number) =>
    bookings.upcomingForUnits(societyId, unitIds, limit),
  amenities: (ctx: Ctx) => listMyAmenities(ctx, {}),
  helps: (societyId: number, unitIds: number[]) => helps.forUnits(societyId, unitIds),
  openPolls: (ctx: Ctx) => myPolls(ctx, myPollList.parse({ status: 'OPEN', limit: '1' })),
  /** Module 26 `communityHome.card` (8.24): latest feed posts and the next event the caller may see. */
  communityCard: (ctx: Ctx) => communityHome.card(ctx.society!.id, ctx.user!.id, ctx),
  upcomingMeetings: (ctx: Ctx) =>
    myMeetings(ctx, myMeetingList.parse({ status: 'PUBLISHED,IN_PROGRESS', limit: '20' })),
  documents: (ctx: Ctx, q: string, limit: number) =>
    myDocuments(ctx, myDocumentList.parse({ q, limit: String(limit) })),
  activeLinkCount: (societyId: number, unitId: number) => residents.activeLinkCount(societyId, unitId),
  vehiclesOfUnit: (societyId: number, unitId: number) => vehicles.listForUnit(societyId, unitId),
  hasEmergencyProfile: async (ctx: Ctx) => {
    const me = await ownResident(ctx, ctx.society!.id);
    return Boolean((await getProfile(ctx.society!.id, me.id!)).exists);
  },
  pets: (ctx: Ctx) => listMyPets(ctx, ctx.society!.id),
};
export type Sources = typeof defaults;
let current: Sources = { ...defaults };

export const sources = (): Sources => current;
/** Test seam: replace some sources (reset with `resetSources()`). */
export function setSources(partial: Partial<Sources>): void {
  current = { ...current, ...partial };
}
export function resetSources(): void {
  current = { ...defaults };
}

/** Pending walk-in approvals per unit (BR-25-15: counts only). */
export const pendingVisitorCount = (societyId: number, unitIds: number[]) =>
  sources().waitingCounts(societyId, unitIds);

/** Card / search budget (BR-25-3): rejects with `UPSTREAM_TIMEOUT` after `ms`; the underlying promise is left to settle. */
export class UpstreamTimeout extends Error {
  constructor() {
    super('UPSTREAM_TIMEOUT');
  }
}
export function withBudget<T>(ms: number, fn: () => Promise<T>): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  return Promise.race([
    Promise.resolve().then(fn),
    new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new UpstreamTimeout()), ms);
    }),
  ]).finally(() => clearTimeout(timer));
}
