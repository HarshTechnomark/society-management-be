/**
 * The module 18 functions other modules may import (section 8.22) and the start-up hook `registerAmenities()`. Readers backed by the foundation
 * are real; `amenityReports.utilisation` belongs to part 18.3 and throws `501 NOT_IMPLEMENTED_IN_FOUNDATION` until the part replaces the body
 * (keep the signature). Other modules reach amenities and bookings only through this file.
 */
import { Op } from 'sequelize';
import { Amenity, Booking } from '../../models';
import { now } from '../../lib/clock';
import { registerQueue } from '../../lib/queue';
import { getSocietyInfo } from '../access-control/access-control.access';
import { deposits } from '../accounts/accounts.public';
import { registerType } from '../approvals/approvals.public';
import { payments } from '../payments/payments.public';
import { registerExportProvider, registerPurgeHandler } from '../societies/societies.public';
import { units } from '../society-setup/society-setup.public';
import {
  ACTIVE_STATUSES,
  AMENITIES_QUEUE,
  APPROVAL_TYPE,
  BOOKING_STATUSES,
  ENTITY,
  FINAL_STATUSES,
  GATE_TODAY_STATUSES,
  LIMITS,
  type BookingStatus,
} from './amenities.constants';
import { gateDtos, summaryDtos } from './amenities.dto';
import { amenitiesExportProvider } from './amenities.exports';
import {
  bookingApprovalHandlers,
  bookingDepositHooks,
  bookingOrderHook,
  unitHasActiveBookings,
} from './amenities.hooks';
import { registerAmenityJobs } from './amenities.jobs';
import { registerAmenityTemplates } from './amenities.notify.templates';
import { assertAmenityPortsReady } from './amenities.ports';
import { PURGE_ORDER, PURGE_TABLES, purgeAmenities } from './amenities.purge';
import { utilisationReport } from './amenities.reports.service';
import { DEFAULT_TZ, addDaysYmd, localToUtc, todayIn } from './amenities.time';
import type { BookingLinkDto, BookingSummaryDto, GateBookingDto } from './amenities.types';

export { setAmenityPorts, amenityPortCalls } from './amenities.ports';
export type { AmenityPorts } from './amenities.ports';
export type { BookingSummaryDto, GateBookingDto, BookingLinkDto } from './amenities.types';

const tzOfSociety = async (societyId: number): Promise<string> =>
  (await getSocietyInfo(societyId))?.timezone || DEFAULT_TZ;

// ------------------------------------------------------------------ modules 24, 25, 26, 27
export const bookings = {
  /** Module 25 home / module 24: the units' next bookings (not final, or waitlisted), soonest first; `limit` 1–20. */
  async upcomingForUnits(societyId: number, unitIds: number[], limit: number): Promise<BookingSummaryDto[]> {
    if (!unitIds.length) return [];
    const n = Math.min(LIMITS.upcomingMax, Math.max(1, Math.trunc(limit)));
    const rows = await Booking.findAll({
      where: {
        societyId,
        unitId: { [Op.in]: unitIds },
        status: { [Op.notIn]: [...FINAL_STATUSES] },
        endAt: { [Op.gt]: now() },
      },
      order: [
        ['startAt', 'ASC'],
        ['id', 'ASC'],
      ],
      limit: n,
    });
    return summaryDtos(societyId, rows);
  },
  /** Module 24 dashboards: bookings per status with `localDate` between `from` and `to` (inclusive); every status present, 0 when none. */
  async countByStatus(societyId: number, from: string, to: string): Promise<Record<BookingStatus, number>> {
    const rows = (await Booking.count({
      where: { societyId, localDate: { [Op.between]: [from, to] } },
      group: ['status'],
    })) as unknown as { status: BookingStatus; count: number }[];
    const out = Object.fromEntries(BOOKING_STATUSES.map(s => [s, 0])) as Record<BookingStatus, number>;
    for (const r of rows) out[r.status] = Number(r.count);
    return out;
  },
  /**
   * Module 24 `ops.amenity_utilisation` (additive, part 24.3): `countByStatus` split per amenity (`amenityId` → every status, 0 when none);
   * amenities with no booking in the range are absent.
   */
  async countByStatusPerAmenity(
    societyId: number,
    from: string,
    to: string,
  ): Promise<Record<number, Record<BookingStatus, number>>> {
    const rows = (await Booking.count({
      where: { societyId, localDate: { [Op.between]: [from, to] } },
      group: ['amenityId', 'status'],
    })) as unknown as { amenityId: number; status: BookingStatus; count: number }[];
    const out: Record<number, Record<BookingStatus, number>> = {};
    for (const r of rows) {
      const id = Number(r.amenityId);
      out[id] ??= Object.fromEntries(BOOKING_STATUSES.map(s => [s, 0])) as Record<BookingStatus, number>;
      out[id][r.status] = Number(r.count);
    }
    return out;
  },
  /** Module 27 guard console (8.21): today's bookings (society local) or overlapping now, CONFIRMED / CHECKED_IN / COMPLETED / NO_SHOW. */
  async todayForGate(societyId: number): Promise<GateBookingDto[]> {
    const at = now();
    const tz = await tzOfSociety(societyId);
    const today = todayIn(at, tz);
    const dayStart = localToUtc(today, 0, tz) ?? at;
    const dayEnd = localToUtc(addDaysYmd(today, 1), 0, tz) ?? at;
    const rows = await Booking.findAll({
      where: {
        societyId,
        status: { [Op.in]: [...GATE_TODAY_STATUSES] },
        [Op.or]: [{ localDate: today }, { startAt: { [Op.lt]: dayEnd }, endAt: { [Op.gt]: dayStart } }],
      },
      order: [
        ['startAt', 'ASC'],
        ['id', 'ASC'],
      ],
    });
    return gateDtos(societyId, rows);
  },
  /** Module 26: a booking to link to an event; null when missing, of another society, or a SOCIETY booking without a unit. */
  async getForLink(societyId: number, bookingId: number): Promise<BookingLinkDto | null> {
    const b = await Booking.findOne({ where: { id: bookingId, societyId } });
    if (!b || !b.unitId) return null;
    const a = await Amenity.findOne({ where: { id: b.amenityId, societyId }, paranoid: false });
    return {
      id: b.id,
      bookingNo: b.bookingNo,
      amenityId: b.amenityId,
      amenityName: a?.name ?? '',
      locationNodeId: a?.locationNodeId ?? null,
      unitId: b.unitId,
      startAt: b.startAt.toISOString(),
      endAt: b.endAt.toISOString(),
      status: b.status,
    };
  },
  /** Whether a unit has active bookings (module 08 unit guard; also for modules 09 and 25). */
  hasActiveForUnit: async (societyId: number, unitId: number): Promise<boolean> =>
    (await Booking.count({ where: { societyId, unitId, status: { [Op.in]: [...ACTIVE_STATUSES] } } })) > 0,
};

// ------------------------------------------------------------------ module 24 report reader (part 18.3)
export interface UtilisationQuery {
  from: string;
  to: string;
  amenityId?: number;
  groupBy: 'AMENITY' | 'MONTH';
}
export interface UtilisationRow {
  amenityId: number;
  amenityName: string;
  period: string | null;
  bookedSlots: number;
  availableSlots: number;
  bookedHours: string;
  availableHours: string;
  utilisationPct: string;
  bookings: number;
  noShows: number;
  noShowRatePct: string;
  revenuePaise: number;
}
export const amenityReports = {
  /**
   * Part 18.3 (8.22, T18-36): utilisation = booked ÷ available over opening hours (fixed slots × capacity for SHARED, nights for NIGHTLY) minus
   * blackout time; `opts.deadlineMs` aborts with `ReadTimeoutError`; `opts.replica` reads the replica.
   */
  async utilisation(
    societyId: number,
    q: UtilisationQuery,
    opts: { deadlineMs: number; replica?: boolean },
  ): Promise<{
    rows: UtilisationRow[];
    total: number;
    totals?: {
      bookedHours: string;
      availableHours: string;
      utilisationPct: string;
      noShowRatePct: string;
      revenuePaise: number;
    };
  }> {
    return utilisationReport(societyId, q, opts); // part 18.3
  },
};

/**
 * Start-up hook (call after `registerSocieties()`, `registerSocietySetup()`, `registerResidents()`, `registerBilling()`, `registerPayments()`,
 * `registerAccounts()`, `registerApprovals()` and `registerCommunication()`; done in `server.ts`, `worker.ts` and `npm run seed`): port guard,
 * templates, export provider, purge handler (order 180), module 14 type `BOOKING`, module 12 order hook `booking`, module 13 deposit owner
 * `booking`, module 08 unit guard (`UNIT_HAS_ACTIVE_BOOKINGS`), queue `amenities` and its jobs. Idempotent.
 */
export function registerAmenities(): void {
  assertAmenityPortsReady();
  registerAmenityTemplates();
  registerExportProvider(amenitiesExportProvider);
  registerPurgeHandler({
    module: 'amenities',
    order: PURGE_ORDER,
    tables: PURGE_TABLES,
    purge: purgeAmenities,
  });
  registerType(APPROVAL_TYPE, bookingApprovalHandlers, { replace: true });
  payments.registerOrderHook(ENTITY.booking, bookingOrderHook);
  try {
    deposits.registerOwner(ENTITY.booking, bookingDepositHooks);
  } catch {
    // already registered by an earlier call (module 13 refuses duplicates)
  }
  units.registerUnitGuard({
    module: 'amenities',
    check: (societyId, unitId, _action, t) => unitHasActiveBookings(societyId, unitId, t),
  });
  registerQueue(
    AMENITIES_QUEUE,
    'Amenities: holds, no-show, completion, deposits, waitlist, blackouts, reminders',
    5,
  );
  registerAmenityJobs();
}
