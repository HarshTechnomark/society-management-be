import { Op, type Transaction } from 'sequelize';
import {
  ParkingSlot,
  ParkingViolation,
  ParkingWaitlist,
  Resident,
  SlotAllotment,
  Vehicle,
  VehicleSticker,
} from '../../models';
import type { ParkingWaitlist as WaitlistRow } from '../../models/parking-waitlist.model';
import { queuePosition } from './parking.rules';
import { locationLabels, slotCodes, unitLabels, userNames } from './parking.shared';
import type {
  AllotmentDto,
  GuestSessionDto,
  SlotItemDto,
  StickerDto,
  VehicleDto,
  VehicleSummaryDto,
  ViolationAdminDto,
  ViolationCreateDto,
  ViolationOffenderDto,
  WaitlistItemDto,
} from './parking.types';

/**
 * Response mappers of section 8 (the RESPONSE CONTRACT of README.md). Every part answers with these so the screens see one shape per entity.
 * Batch loaders: pass all rows of a page at once (one query per related table). Inside a transaction never run them with `Promise.all` on `t`.
 * Reporter fields appear ONLY in `violationAdminDtos` (BR-19-44); offender-side shapes never carry them.
 */
const iso = (d: Date | null | undefined): string | null => (d ? d.toISOString() : null);

// ------------------------------------------------------------------ 8.2 slot item
/**
 * `premium`: which Premium groups the society has (EV fields need `parking.ev_charging`, map fields `parking.parking_map`). `today` decides
 * `current` (the ACTIVE holder allotment covering today and its ACTIVE rental child).
 */
export async function slotItemDtos(
  societyId: number,
  slots: ParkingSlot[],
  o: { today: string; ev: boolean; map: boolean; t?: Transaction },
): Promise<SlotItemDto[]> {
  if (!slots.length) return [];
  const ids = slots.map(s => s.id);
  const live = await SlotAllotment.findAll({
    where: {
      societyId,
      slotId: { [Op.in]: ids },
      status: 'ACTIVE',
      tenure: { [Op.ne]: 'GUEST' },
      fromDate: { [Op.lte]: o.today },
      [Op.or]: [{ toDate: null }, { toDate: { [Op.gte]: o.today } }],
    },
    order: [['id', 'ASC']],
    transaction: o.t,
  });
  const offered = await ParkingWaitlist.findAll({
    where: { societyId, offeredSlotId: { [Op.in]: ids }, status: 'OFFERED' },
    attributes: ['offeredSlotId'],
    transaction: o.t,
  });
  const onOffer = new Set(offered.map(w => w.offeredSlotId));
  const labels = await unitLabels(societyId, [...live.map(a => a.unitId), ...slots.map(s => s.unitId)], o.t);
  const locs = await locationLabels(
    societyId,
    slots.map(s => s.locationNodeId),
  );
  return slots.map(s => {
    const mine = live.filter(a => a.slotId === s.id);
    const holder = mine.find(a => a.parentAllotmentId === null) ?? null;
    const user = holder ? (mine.find(a => a.parentAllotmentId === holder.id) ?? null) : null;
    const dto: SlotItemDto = {
      id: s.id,
      slotCode: s.slotCode,
      structureType: s.structureType,
      vehicleClass: s.vehicleClass,
      slotUsage: s.slotUsage,
      isCovered: Boolean(s.isCovered),
      sizeCategory: s.sizeCategory,
      levelLabel: s.levelLabel,
      location: s.locationNodeId
        ? { id: s.locationNodeId, pathLabel: locs.get(s.locationNodeId) ?? '' }
        : null,
      parkingUnit: s.unitId ? { id: s.unitId, label: labels.get(s.unitId) ?? '' } : null,
      isEvCharging: Boolean(s.isEvCharging),
      status: s.status,
      version: s.version,
      onOffer: onOffer.has(s.id),
      current: holder
        ? {
            allotmentId: holder.id,
            tenure: holder.tenure,
            unitId: holder.unitId!,
            unitLabel: labels.get(holder.unitId!) ?? '',
            fromDate: holder.fromDate,
            toDate: holder.toDate,
            user: user
              ? { allotmentId: user.id, unitLabel: labels.get(user.unitId!) ?? '', toDate: user.toDate }
              : null,
          }
        : null,
    };
    if (o.ev)
      Object.assign(dto, { evChargerType: s.evChargerType, evRatedKw: s.evRatedKw, evMeterId: s.evMeterId });
    if (o.map) Object.assign(dto, { mapX: s.mapX, mapY: s.mapY });
    return dto;
  });
}

// ------------------------------------------------------------------ 8.6 allotment item
export async function allotmentDtos(
  societyId: number,
  rows: SlotAllotment[],
  t?: Transaction,
): Promise<AllotmentDto[]> {
  if (!rows.length) return [];
  const slots = await ParkingSlot.findAll({
    where: { societyId, id: { [Op.in]: [...new Set(rows.map(r => r.slotId))] } },
    attributes: ['id', 'slotCode', 'vehicleClass'],
    transaction: t,
  });
  const byId = new Map(slots.map(s => [s.id, s]));
  const labels = await unitLabels(
    societyId,
    rows.map(r => r.unitId),
    t,
  );
  return rows.map(r => {
    const s = byId.get(r.slotId);
    return {
      id: r.id,
      slot: { id: r.slotId, slotCode: s?.slotCode ?? '', vehicleClass: s?.vehicleClass ?? 'FOUR_WHEELER' },
      unit: r.unitId ? { id: r.unitId, label: labels.get(r.unitId) ?? '' } : null,
      tenure: r.tenure,
      source: r.source,
      status: r.status,
      fromDate: r.fromDate,
      toDate: r.toDate,
      parentAllotmentId: r.parentAllotmentId,
      chargeMode: r.chargeMode,
      monthlyChargePaise: Number(r.monthlyChargePaise),
      lastBilledMonth: r.lastBilledMonth,
      oneTimeChargePaise: Number(r.oneTimeChargePaise),
      oneTimeInvoiceId: r.oneTimeInvoiceId,
      documentFileId: r.documentFileId,
      reason: r.reason,
      endReason: r.endReason,
      version: r.version,
    };
  });
}
export const allotmentDto = async (
  societyId: number,
  r: SlotAllotment,
  t?: Transaction,
): Promise<AllotmentDto> => (await allotmentDtos(societyId, [r], t))[0]!;

// ------------------------------------------------------------------ 8.25 guest session
export async function guestSessionDtos(
  societyId: number,
  rows: SlotAllotment[],
  t?: Transaction,
): Promise<GuestSessionDto[]> {
  if (!rows.length) return [];
  const codes = await slotCodes(
    societyId,
    rows.map(r => r.slotId),
    t,
  );
  const labels = await unitLabels(
    societyId,
    rows.map(r => r.unitId),
    t,
  );
  return rows.map(r => ({
    id: r.id,
    slotCode: codes.get(r.slotId) ?? '',
    guestName: r.guestName,
    guestRegNo: r.guestRegNo,
    hostUnitLabel: r.unitId ? (labels.get(r.unitId) ?? null) : null,
    status: r.status,
    guestStartsAt: iso(r.guestStartsAt)!,
    guestEndsAt: iso(r.guestEndsAt)!,
    guestCheckedInAt: iso(r.guestCheckedInAt),
    guestCheckedOutAt: iso(r.guestCheckedOutAt),
    oneTimeChargePaise: Number(r.oneTimeChargePaise),
    oneTimeInvoiceId: r.oneTimeInvoiceId,
    version: r.version,
  }));
}

// ------------------------------------------------------------------ 8.11 vehicle item, 8.13 sticker
export async function vehicleDtos(
  societyId: number,
  rows: Vehicle[],
  t?: Transaction,
): Promise<VehicleDto[]> {
  if (!rows.length) return [];
  const labels = await unitLabels(
    societyId,
    rows.map(r => r.unitId),
    t,
  );
  const ownerIds = [...new Set(rows.map(r => r.ownerResidentId).filter((x): x is number => !!x))];
  const owners = new Map(
    (
      await Resident.findAll({
        where: { societyId, id: { [Op.in]: ownerIds.length ? ownerIds : [0] } },
        attributes: ['id', 'name'],
        paranoid: false,
        transaction: t,
      })
    ).map(r => [r.id!, r.name]),
  );
  const stickers = await VehicleSticker.findAll({
    where: { societyId, vehicleId: { [Op.in]: rows.map(r => r.id) }, status: 'ISSUED' },
    order: [['id', 'ASC']],
    transaction: t,
  });
  return rows.map(r => ({
    id: r.id,
    unit: { id: r.unitId, label: labels.get(r.unitId) ?? '' },
    owner: r.ownerResidentId
      ? { residentId: r.ownerResidentId, name: owners.get(r.ownerResidentId) ?? '' }
      : null,
    regNo: r.regNo,
    regNoDisplay: r.regNoDisplay,
    plateFormat: r.plateFormat,
    vehicleClass: r.vehicleClass,
    fuelType: r.fuelType,
    make: r.make,
    model: r.model,
    colour: r.colour,
    status: r.status,
    isOverLimit: Boolean(r.isOverLimit),
    insuranceValidTo: r.insuranceValidTo,
    pucValidTo: r.pucValidTo,
    documents: { RC: !!r.rcFileId, INSURANCE: !!r.insuranceFileId, PUC: !!r.pucFileId },
    stickers: stickers
      .filter(st => st.vehicleId === r.id)
      .map(st => ({ id: st.id, stickerNo: st.stickerNo, tagType: st.tagType, status: st.status })),
    version: r.version,
  }));
}
/** `vehicles.listForUnit` shape (modules 17, 25): no files, no owner. */
export async function vehicleSummaryDtos(societyId: number, rows: Vehicle[]): Promise<VehicleSummaryDto[]> {
  const full = await vehicleDtos(societyId, rows);
  return full.map(v => ({
    id: v.id,
    regNo: v.regNo,
    regNoDisplay: v.regNoDisplay,
    vehicleClass: v.vehicleClass,
    make: v.make,
    model: v.model,
    colour: v.colour,
    status: v.status,
    stickers: v.stickers.map(s => s.stickerNo),
  }));
}
export async function stickerDtos(
  societyId: number,
  rows: VehicleSticker[],
  t?: Transaction,
): Promise<StickerDto[]> {
  if (!rows.length) return [];
  const vehicles = new Map(
    (
      await Vehicle.findAll({
        where: { societyId, id: { [Op.in]: [...new Set(rows.map(r => r.vehicleId))] } },
        attributes: ['id', 'regNo'],
        transaction: t,
      })
    ).map(v => [v.id, v.regNo]),
  );
  const labels = await unitLabels(
    societyId,
    rows.map(r => r.unitId),
    t,
  );
  return rows.map(r => ({
    id: r.id,
    vehicleId: r.vehicleId,
    regNo: vehicles.get(r.vehicleId) ?? null,
    unitLabel: labels.get(r.unitId) ?? '',
    tagType: r.tagType,
    stickerNo: r.stickerNo,
    rfidUid: r.rfidUid,
    fastagId: r.fastagId,
    status: r.status,
    issuedOn: r.issuedOn,
    validTo: r.validTo,
    feePaise: Number(r.feePaise),
    feeInvoiceId: r.feeInvoiceId,
    version: r.version,
  }));
}

// ------------------------------------------------------------------ 8.14 / 8.22 violations
/** Admin shape (members with `parking.violations.view`): includes `reporter`. */
export async function violationAdminDtos(
  societyId: number,
  rows: ParkingViolation[],
  t?: Transaction,
): Promise<ViolationAdminDto[]> {
  if (!rows.length) return [];
  const codes = await slotCodes(
    societyId,
    rows.map(r => r.slotId),
    t,
  );
  const labels = await unitLabels(
    societyId,
    [...rows.map(r => r.offenderUnitId), ...rows.map(r => r.reporterUnitId)],
    t,
  );
  const names = await userNames(
    rows.map(r => r.reportedByUserId),
    t,
  );
  return rows.map(r => ({
    id: r.id,
    violationNo: r.violationNo,
    violationType: r.violationType,
    source: r.source,
    status: r.status,
    regNo: r.regNo,
    regNoDisplay: r.regNoDisplay,
    slot: r.slotId ? { id: r.slotId, slotCode: codes.get(r.slotId) ?? '' } : null,
    locationNodeId: r.locationNodeId,
    locationText: r.locationText,
    offenderUnit: r.offenderUnitId
      ? { id: r.offenderUnitId, label: labels.get(r.offenderUnitId) ?? '' }
      : null,
    reporter: {
      name: r.reportedByUserId ? (names.get(r.reportedByUserId) ?? null) : null,
      unitLabel: r.reporterUnitId ? (labels.get(r.reporterUnitId) ?? null) : null,
      source: r.source,
    },
    photoCount: (r.photoFileIds ?? []).length,
    duplicateCount: r.duplicateCount,
    isConfirmed: r.isConfirmed === null ? null : Boolean(r.isConfirmed),
    finePaise: r.finePaise === null ? null : Number(r.finePaise),
    ruleViolationId: r.ruleViolationId,
    fineLeviedAt: iso(r.fineLeviedAt),
    escalatedAt: iso(r.escalatedAt),
    createdAt: r.createdAt.toISOString(),
    version: r.version,
  }));
}
/** Offender-flat shape (8.22 `againstMyUnits`): NEVER a reporter field (BR-19-44). `photoUrl` is filled by the caller (one photo). */
export async function violationOffenderDtos(
  societyId: number,
  rows: ParkingViolation[],
  photoUrl: (r: ParkingViolation) => Promise<string | null> = async () => null,
): Promise<ViolationOffenderDto[]> {
  const codes = await slotCodes(
    societyId,
    rows.map(r => r.slotId),
  );
  const out: ViolationOffenderDto[] = [];
  for (const r of rows)
    out.push({
      id: r.id,
      violationNo: r.violationNo,
      violationType: r.violationType,
      regNo: r.regNo,
      slotCode: r.slotId ? (codes.get(r.slotId) ?? null) : null,
      status: r.status,
      createdAt: r.createdAt.toISOString(),
      photoUrl: await photoUrl(r),
      version: r.version,
    });
  return out;
}
/** 8.14 create / merge response. */
export const violationCreateDto = (
  r: ParkingViolation,
  offenderUnitLabel: string | null,
  merged: boolean,
): ViolationCreateDto => ({
  id: r.id,
  violationNo: r.violationNo,
  status: r.status,
  offenderUnitLabel,
  merged,
  version: r.version,
});

// ------------------------------------------------------------------ 8.16 / 8.20 waitlist
/**
 * Waitlist items with `queuePosition` (BR-19-53, computed on read among WAITING entries of the class). Resident routes pass only the caller's
 * own entries, so no other flat's label is ever returned (8.20).
 */
export async function waitlistItemDtos(
  societyId: number,
  rows: WaitlistRow[],
  t?: Transaction,
): Promise<WaitlistItemDto[]> {
  if (!rows.length) return [];
  const classes = [...new Set(rows.map(r => r.vehicleClass))];
  const queue = await ParkingWaitlist.findAll({
    where: { societyId, status: 'WAITING', vehicleClass: { [Op.in]: classes } },
    attributes: ['id', 'priorityGroup', 'queuedAt', 'vehicleClass'],
    transaction: t,
  });
  const labels = await unitLabels(
    societyId,
    rows.map(r => r.unitId),
    t,
  );
  const codes = await slotCodes(
    societyId,
    rows.map(r => r.offeredSlotId),
    t,
  );
  return rows.map(r => ({
    id: r.id,
    unitLabel: labels.get(r.unitId) ?? '',
    vehicleClass: r.vehicleClass,
    wantsEv: Boolean(r.wantsEv),
    preferCovered: Boolean(r.preferCovered),
    priorityGroup: r.priorityGroup,
    status: r.status,
    queuedAt: r.queuedAt.toISOString(),
    queuePosition:
      r.status === 'WAITING'
        ? queuePosition(
            queue.filter(q => q.vehicleClass === r.vehicleClass),
            r.id,
          )
        : null,
    offeredSlot: r.offeredSlotId ? { id: r.offeredSlotId, slotCode: codes.get(r.offeredSlotId) ?? '' } : null,
    offerExpiresAt: iso(r.offerExpiresAt),
    drawRef: r.drawRef,
    drawRank: r.drawRank,
    drawStatus: r.drawStatus,
    version: r.version,
  }));
}
