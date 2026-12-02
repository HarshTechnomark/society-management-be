import { Op } from 'sequelize';
import {
  ParkingSlot,
  ParkingViolation,
  ParkingWaitlist,
  SlotAllotment,
  Vehicle,
  VehicleSticker,
} from '../../models';
import { now } from '../../lib/clock';
import type { Ctx } from '../../types/context';
import { entitlements } from '../subscriptions/subscriptions.public';
import {
  ENT,
  OPEN_ALLOTMENT_STATUSES,
  OPEN_VIOLATION_STATUSES,
  OPEN_WAITLIST_STATUSES,
  REGISTERED_STATUSES,
  VEHICLE_CLASSES,
  type DrawStatus,
  type VehicleClass,
} from './parking.constants';
import { guestSessionDtos, waitlistItemDtos } from './parking.dto';
import { drawKeyOf, vehicleLimitOf } from './parking.rules';
import {
  locationLabels,
  parkingSettings,
  societyIdOf,
  todayOf,
  unitLabels,
  unitNotFound,
} from './parking.shared';
import type { MeParkingUnitDto } from './parking.types';

/**
 * Part 19.2 `GET /me/parking` (8.18): per flat of the caller, the slots it holds or uses (SCHEDULED or ACTIVE, not ended), its vehicles, the
 * BR-19-24 limits, open waitlist entries, guest bookings and the count of open violations against it. Parts of a feature the plan lacks are
 * omitted (never 402): `limits` needs `parking.vehicle_limits`, `waitlist` and `recentDraws` `parking.waitlist_fair_lottery`, `guestBookings`
 * `parking.guest_parking_pre_booking`, `openViolationsAgainstUnit` `parking.parking_fines` or `parking.parking_violations`.
 * Reads other parts' rows only through the foundation DTOs.
 */
/** How long an ALLOTTED lottery winner keeps the draw link on `/me/parking` (`recentDraws`). */
export const RECENT_DRAW_DAYS = 30;

export async function myParking(ctx: Ctx, unitId?: number): Promise<{ units: MeParkingUnitDto[] }> {
  const sid = societyIdOf(ctx);
  const mine = [...new Set(ctx.unitIds ?? [])];
  if (unitId !== undefined && !mine.includes(unitId)) throw unitNotFound();
  const ids = unitId !== undefined ? [unitId] : mine;
  if (!ids.length) return { units: [] };
  const today = todayOf(ctx);
  const on = async (key: string) => entitlements.isFeatureOn(sid, key as never);
  const [limitsOn, waitlistOn, guestOn, finesOn, reportsOn] = [
    await on(ENT.vehicleLimits),
    await on(ENT.waitlist),
    await on(ENT.guestPreBooking),
    await on(ENT.fines),
    await on(ENT.residentViolations),
  ];
  const settings = await parkingSettings(sid);
  const labels = await unitLabels(sid, ids);

  // slots held or used (holder and RENTED rows; not ended)
  const allotments = await SlotAllotment.findAll({
    where: {
      societyId: sid,
      unitId: { [Op.in]: ids },
      tenure: { [Op.ne]: 'GUEST' },
      status: { [Op.in]: [...OPEN_ALLOTMENT_STATUSES] },
      [Op.or]: [{ toDate: null }, { toDate: { [Op.gte]: today } }],
    },
    order: [
      ['fromDate', 'ASC'],
      ['id', 'ASC'],
    ],
  });
  const slots = new Map(
    (
      await ParkingSlot.findAll({
        where: { societyId: sid, id: { [Op.in]: [...new Set(allotments.map(a => a.slotId))].concat(0) } },
        attributes: ['id', 'slotCode', 'locationNodeId', 'isEvCharging'],
      })
    ).map(s => [s.id, s]),
  );
  const locs = await locationLabels(
    sid,
    [...slots.values()].map(s => s.locationNodeId),
  );

  const vehicles = await Vehicle.findAll({
    where: {
      societyId: sid,
      unitId: { [Op.in]: ids },
      status: { [Op.in]: [...REGISTERED_STATUSES, 'REJECTED'] },
      anonymisedAt: null,
    },
    order: [['id', 'ASC']],
  });
  const stickers = await VehicleSticker.findAll({
    where: { societyId: sid, vehicleId: { [Op.in]: vehicles.map(v => v.id).concat(0) }, status: 'ISSUED' },
    attributes: ['id', 'vehicleId', 'stickerNo'],
    order: [['id', 'ASC']],
  });
  const waitlist = waitlistOn
    ? await ParkingWaitlist.findAll({
        where: { societyId: sid, unitId: { [Op.in]: ids }, status: { [Op.in]: [...OPEN_WAITLIST_STATUSES] } },
        order: [['id', 'ASC']],
      })
    : [];
  const waitlistDtos = await waitlistItemDtos(sid, waitlist);
  // entries that won a confirmed draw and were ALLOTTED in the last 30 days keep their "How was this decided?" link (README deviation)
  const recentWins = waitlistOn
    ? await ParkingWaitlist.findAll({
        where: {
          societyId: sid,
          unitId: { [Op.in]: ids },
          status: 'ALLOTTED',
          offerSource: 'DRAW',
          drawStatus: 'CONFIRMED',
          drawRef: { [Op.ne]: null },
          closedAt: { [Op.gte]: new Date(now().getTime() - RECENT_DRAW_DAYS * 86_400_000) },
        },
        order: [
          ['closedAt', 'DESC'],
          ['id', 'DESC'],
        ],
      })
    : [];
  const guests = guestOn
    ? await SlotAllotment.findAll({
        where: {
          societyId: sid,
          unitId: { [Op.in]: ids },
          tenure: 'GUEST',
          status: { [Op.in]: [...OPEN_ALLOTMENT_STATUSES] },
        },
        order: [
          ['guestStartsAt', 'ASC'],
          ['id', 'ASC'],
        ],
      })
    : [];
  const guestDtos = await guestSessionDtos(sid, guests);
  const openViolations =
    finesOn || reportsOn
      ? await ParkingViolation.findAll({
          where: {
            societyId: sid,
            offenderUnitId: { [Op.in]: ids },
            status: { [Op.in]: [...OPEN_VIOLATION_STATUSES] },
          },
          attributes: ['id', 'offenderUnitId'],
        })
      : [];

  const units = ids.map(uid => {
    const vs = vehicles.filter(v => v.unitId === uid);
    const dto: MeParkingUnitDto = {
      unitId: uid,
      unitLabel: labels.get(uid) ?? '',
      slots: allotments
        .filter(a => a.unitId === uid)
        .map(a => {
          const s = slots.get(a.slotId);
          return {
            allotmentId: a.id,
            // deviation (README): the slot id lets a resident report "my slot" with `slotId`, so BR-19-42 merging applies
            slotId: a.slotId,
            slotCode: s?.slotCode ?? '',
            tenure: a.tenure,
            fromDate: a.fromDate,
            toDate: a.toDate,
            location: s?.locationNodeId ? (locs.get(s.locationNodeId) ?? null) : null,
            isEvCharging: Boolean(s?.isEvCharging),
            monthlyChargePaise: Number(a.monthlyChargePaise),
          };
        }),
      vehicles: vs.map(v => ({
        id: v.id,
        regNoDisplay: v.regNoDisplay,
        vehicleClass: v.vehicleClass,
        status: v.status,
        insuranceValidTo: v.insuranceValidTo,
        stickers: stickers.filter(s => s.vehicleId === v.id).map(s => s.stickerNo),
        version: v.version,
      })),
    };
    if (limitsOn)
      dto.limits = Object.fromEntries(
        VEHICLE_CLASSES.map(c => [
          c,
          {
            limit: vehicleLimitOf(settings, c),
            current: vs.filter(v => v.vehicleClass === c && REGISTERED_STATUSES.includes(v.status)).length,
          },
        ]),
      ) as Record<VehicleClass, { limit: number; current: number }>;
    if (waitlistOn) dto.waitlist = waitlistDtos.filter((_, i) => waitlist[i]!.unitId === uid);
    if (waitlistOn)
      dto.recentDraws = recentWins
        .filter(e => e.unitId === uid)
        .map(e => ({
          entryId: e.id,
          vehicleClass: e.vehicleClass as VehicleClass,
          drawRef: e.drawRef!,
          drawKey: drawKeyOf(e.drawRef!),
          drawStatus: e.drawStatus as DrawStatus,
          drawRank: e.drawRank,
          allotmentId: e.allotmentId,
          closedAt: e.closedAt ? new Date(e.closedAt).toISOString() : null,
        }));
    if (guestOn) dto.guestBookings = guestDtos.filter((_, i) => guests[i]!.unitId === uid);
    if (finesOn || reportsOn)
      dto.openViolationsAgainstUnit = openViolations.filter(v => v.offenderUnitId === uid).length;
    return dto;
  });
  return { units };
}
