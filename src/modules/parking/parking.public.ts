/**
 * The module 19 functions other modules may import (8.12 service API, 9.4 hooks) and the start-up hook `registerParking()`. Readers backed by the
 * foundation are real; the bodies marked with a part number throw `501 NOT_IMPLEMENTED_IN_FOUNDATION` until that part replaces them (keep the
 * signatures). Other modules reach parking only through this file.
 */
import { Op, type Transaction } from 'sequelize';
import { ParkingSlot, SlotAllotment, Vehicle } from '../../models';
import { now } from '../../lib/clock';
import { registerQueue } from '../../lib/queue';
import { systemCtx, type Ctx, type SystemCtx } from '../../types/context';
import { getSocietyInfo } from '../access-control/access-control.access';
import { setResidentPorts } from '../residents/residents.public';
import { setGatePorts } from '../gate/gate.public';
import { registerExportProvider, registerPurgeHandler } from '../societies/societies.public';
import { units } from '../society-setup/society-setup.public';
import { entitlements } from '../subscriptions/subscriptions.public';
import { ENT, PARKING_QUEUE, REGISTERED_STATUSES, type Tenure } from './parking.constants';
import { vehicleSummaryDtos } from './parking.dto';
import { checkInGuest, checkOutForEntry, inSavepoint } from './parking.guest.service';
import { parkingExportProvider } from './parking.exports';
import { onUnitLinkEnded, onUnknownVehicle, parkingUnitGuard } from './parking.hooks';
import { registerParkingJobs } from './parking.jobs';
import { lookupVehicle } from './parking.lookup.service';
import { registerParkingTemplates } from './parking.notify.templates';
import { assertParkingPortsReady } from './parking.ports';
import { PURGE_ORDER, PURGE_TABLES, purgeParking } from './parking.purge';
import { DEFAULT_TZ, todayIn } from './parking.time';
import { summaryAsOf } from './parking.slots.reports';
import type { GuestSessionDto, LookupResult, ParkingSummaryDto, VehicleSummaryDto } from './parking.types';

export { setParkingPorts, parkingPortCalls } from './parking.ports';
export type { ParkingPorts } from './parking.ports';
export type { GuestSessionDto, LookupResult, ParkingSummaryDto, VehicleSummaryDto } from './parking.types';

const todayOfSociety = async (societyId: number): Promise<string> =>
  todayIn(now(), (await getSocietyInfo(societyId))?.timezone || DEFAULT_TZ);

// ------------------------------------------------------------------ modules 17, 25, 27 (8.12)
export const vehicles = {
  /**
   * Part 19.2, BR-19-59: normalises `regNo` (`422 VEHICLE_NUMBER_INVALID`) and returns a RESIDENT result (registered vehicle with flat label,
   * the flat's ACTIVE slot codes, owner first name unless `parking.lookupShowsOwnerName` is false, ISSUED sticker numbers), else a GUEST result
   * (ACTIVE or SCHEDULED guest allotment for today with that `guestRegNo`), else `{ kind: 'NONE' }`. Never phones, emails, files or reporter
   * data. No audit here (the caller audits). Plan key `parking.guard_vehicle_lookup` (read mode, §2.2) is checked here too, not only on the
   * routes: off → `402 FEATURE_NOT_IN_PLAN`.
   */
  async lookup(societyId: number, regNo: string): Promise<LookupResult> {
    const ctx = { ...systemCtx('parking:vehicles.lookup'), society: { id: societyId } as Ctx['society'] };
    await entitlements.assertFeature(ctx, ENT.guardLookup as never, 'read');
    return lookupVehicle(societyId, regNo);
  },
  /** Module 25 / 17 resident card: the flat's registered vehicles (PENDING_VERIFICATION, ACTIVE, BLOCKED), newest first; no files, no owner. */
  async listForUnit(societyId: number, unitId: number): Promise<VehicleSummaryDto[]> {
    const rows = await Vehicle.findAll({
      where: { societyId, unitId, status: { [Op.in]: [...REGISTERED_STATUSES] } },
      order: [['id', 'DESC']],
    });
    return vehicleSummaryDtos(societyId, rows);
  },
};

export const parking = {
  /** Modules 24, 25: slot codes the flat holds or uses (ACTIVE holder or RENTED allotment covering `date`, default society today). */
  async slotsForUnit(
    societyId: number,
    unitId: number,
    date?: string,
  ): Promise<{ slotCode: string; tenure: Tenure }[]> {
    const on = date ?? (await todayOfSociety(societyId));
    const rows = await SlotAllotment.findAll({
      where: {
        societyId,
        unitId,
        status: 'ACTIVE',
        tenure: { [Op.ne]: 'GUEST' },
        fromDate: { [Op.lte]: on },
        [Op.or]: [{ toDate: null }, { toDate: { [Op.gte]: on } }],
      },
      include: [{ model: ParkingSlot, attributes: ['slotCode'] }],
      order: [['id', 'ASC']],
    });
    return rows.map(r => ({
      slotCode: (r as unknown as { ParkingSlot: ParkingSlot }).ParkingSlot.slotCode,
      tenure: r.tenure,
    }));
  },
};

// ------------------------------------------------------------------ module 17 guest parking (part 19.3)
export interface GuestCheckInInput {
  visitorEntryId: number;
  hostUnitId: number | null;
  regNo: string;
  guestName: string;
  slotId?: number;
  allotmentId?: number;
  hours?: number;
}
export const guestParking = {
  /**
   * Part 19.3, BR-19-31 … 33 (8.25 codes): check in a guest car for a module 17 visitor entry (unknown, other society or not INSIDE →
   * `404 VISITOR_ENTRY_NOT_FOUND`); activates a matching pre-booking.
   */
  checkIn(ctx: Ctx, input: GuestCheckInInput, t: Transaction): Promise<GuestSessionDto> {
    return checkInGuest(ctx, input, t);
  },
  /** Part 19.3, BR-19-32 / 33: check out the open guest allotment of a visitor entry (overstay fee); null when there is none; repeat = no-op. */
  checkOut(ctx: Ctx, visitorEntryId: number, t: Transaction): Promise<GuestSessionDto | null> {
    return checkOutForEntry(ctx, visitorEntryId, t);
  },
};

// ------------------------------------------------------------------ modules 09, 17 hooks (9.4)
export const parkingHooks = {
  /** REAL (BR-19-30): module 09 calls it whenever a link ends (wired into module 09's ports by `registerParking()`). */
  onUnitLinkEnded: (
    ctx: Ctx | SystemCtx,
    unitId: number,
    residentId: number,
    t: Transaction,
  ): Promise<void> => onUnitLinkEnded(ctx as Ctx, unitId, residentId, t),
  /** Part 19.3 (BR-19-51). */
  onUnknownVehicle,
};

// ------------------------------------------------------------------ module 24 report reader (part 19.1)
export const parkingReports = {
  /**
   * Part 19.1 (9.4, T19-41): the `GET /parking/summary` figures as of `asOf` (`YYYY-MM-DD`); reads the replica when `opts.replica`; throws module
   * 17's `ReadTimeoutError` when it cannot finish within `opts.deadlineMs` (module 24 maps it to `504 REPORT_TIMEOUT`).
   */
  async occupancy(
    societyId: number,
    asOf: string,
    opts: { deadlineMs: number; replica?: boolean },
  ): Promise<ParkingSummaryDto> {
    return summaryAsOf(societyId, asOf, opts);
  },
};

/**
 * Module 17's `ParkingPort` (gate.ports.ts) backed by this module, wired by `registerParking()` (part 19.3). Module 17 calls it inside its own
 * transaction while the visitor entry is being written, so check-in trusts the entry; each call runs in a SAVEPOINT so a parking error undoes
 * only the parking writes (module 17 logs it and never fails the gate). Check-in needs `parking.visitor_parking` and `visitor.guest_parking_pass`
 * (section 2.2; otherwise nothing happens); check-out always closes an open guest row; the unknown-vehicle hook checks its own feature.
 */
export const gateParkingPort = {
  guestCheckIn: async (ctx: Ctx, input: GuestCheckInInput, t: Transaction): Promise<void> => {
    const societyId = ctx.society?.id;
    if (!societyId) return;
    if (
      !(await entitlements.isFeatureOn(societyId, ENT.visitorParking as never)) ||
      !(await entitlements.isFeatureOn(societyId, ENT.guestParkingPass as never))
    )
      return;
    await inSavepoint(t, () => checkInGuest(ctx, input, t, { trustedEntry: true }));
  },
  guestCheckOut: async (ctx: Ctx, visitorEntryId: number, t: Transaction): Promise<void> => {
    await inSavepoint(t, () => checkOutForEntry(ctx, visitorEntryId, t));
  },
  onUnknownVehicle: async (
    ctx: Ctx,
    input: { regNo: string; visitorEntryId: number | null; photoFileIds: number[] },
    t: Transaction,
  ): Promise<void> => {
    await inSavepoint(t, () => onUnknownVehicle(ctx, input, t));
  },
};

/**
 * Start-up hook (call after `registerSocieties()`, `registerSocietySetup()`, `registerResidents()`, `registerBilling()`, `registerCommunication()`
 * and `registerGate()`; done in `server.ts`, `worker.ts` and `npm run seed`): port guard, templates, export provider, purge handler (order 190),
 * module 08 unit guard (`UNIT_HAS_PARKING`, every plan), module 09 hook `parking.onUnitLinkEnded`, queue `parking` and its jobs. Idempotent.
 */
export function registerParking(): void {
  assertParkingPortsReady();
  registerParkingTemplates();
  registerExportProvider(parkingExportProvider);
  registerPurgeHandler({ module: 'parking', order: PURGE_ORDER, tables: PURGE_TABLES, purge: purgeParking });
  units.registerUnitGuard({
    module: 'parking',
    check: (societyId, unitId, _action, t) => parkingUnitGuard(societyId, unitId, t),
  });
  setResidentPorts({
    parking: { onUnitLinkEnded: (ctx, unitId, residentId, t) => onUnitLinkEnded(ctx, unitId, residentId, t) },
  });
  registerQueue(
    PARKING_QUEUE,
    'Parking: allotment activation, charges, reminders, guest overstay, escalation, waitlist offers',
    4,
  );
  registerParkingJobs();
  setGatePorts({ parking: gateParkingPort }); // 19.3: module 17 guest parking and unknown vehicles
}
