import { Op, UniqueConstraintError, type Transaction, type WhereOptions } from 'sequelize';
import { ParkingSlot, SlotAllotment, sequelize } from '../../models';
import { addHours, addMinutes, now } from '../../lib/clock';
import type { Ctx } from '../../types/context';
import { AppError, ConflictError, NotFoundError } from '../../utils/errors';
import { pageMeta, type PageMeta } from '../../utils/pagination';
import { assertUnitAccess } from '../access-control/access-control.policies';
import { entitlements } from '../subscriptions/subscriptions.public';
import {
  AUDIT,
  CHARGE_HEAD,
  ENT,
  ENTITY,
  ERR,
  LIMITS,
  NOTIFY,
  OPEN_ALLOTMENT_STATUSES,
  REF_TYPE,
  RT,
  roomGate,
  type AllotmentStatus,
  type VehicleClass,
} from './parking.constants';
import { guestSessionDtos } from './parking.dto';
import { parkingPorts } from './parking.ports';
import {
  guestOverlap,
  guestWindowInvalid,
  guestWindowOk,
  normaliseForLookup,
  overstayDue,
  overstayFee,
  preBookStartOk,
  preBookingInMatchWindow,
  yearYYOf,
} from './parking.rules';
import {
  allotmentNotFound,
  assertEligibleUnit,
  auditParking,
  billingSettings,
  checkVersion,
  emitAfterCommit,
  flatResidentUserIds,
  lockAllotment,
  lockSlot,
  lockSlots,
  lockUnit,
  locationLabels,
  notifyAfterCommit,
  parkingSettings,
  snapshot,
  societyIdOf,
  todayOf,
  touchReports,
  tzOf,
  unitChangedAfterCommit,
  unitLabels,
  userIdOf,
} from './parking.shared';
import { allotmentMachine, guestCheckOutTarget } from './parking.state';
import { addDaysYmd, localDateOf } from './parking.time';
import type { GuestSessionDto, GuestSlotsDto, GuestSpan } from './parking.types';

/**
 * Part 19.3 guest parking (BR-19-31 … 34, 8.21, 8.24, 8.25): gate check-in and check-out (also `guestParking.checkIn/checkOut` for module 17),
 * resident pre-bookings, the admin session list and the gate board. Lock order: unit → guest slot rows (ascending id) → allotment rows. The
 * open guest windows of a slot are read with a locking read after the slot lock, so the check also holds inside module 17's REPEATABLE READ
 * transaction. Side effects (notify, realtime, reports) are registered on `t` last, after every write.
 */

/** Module 16 checks template variables by type: a null value is left out (the template shows nothing for it). */
export const notifyNoNulls = (
  t: Transaction,
  key: string,
  recipients: Parameters<typeof notifyAfterCommit>[2],
  data: Record<string, unknown>,
  opts?: Parameters<typeof notifyAfterCommit>[4],
): void =>
  notifyAfterCommit(
    t,
    key,
    recipients,
    Object.fromEntries(Object.entries(data).filter(([, v]) => v !== null && v !== undefined)),
    opts,
  );

const GUEST_OPEN = [...OPEN_ALLOTMENT_STATUSES];
const isFeatureOn = (societyId: number, key: string): Promise<boolean> =>
  entitlements.isFeatureOn(societyId, key as never);

export const noFreeGuestSlot = (): AppError =>
  new ConflictError(ERR.noFreeGuestSlot, 'No guest slot is free for this time');
const guestSlotUnavailable = (): AppError =>
  new ConflictError(ERR.guestSlotUnavailable, 'This guest slot is busy at that time');
const guestAlreadyParked = (): AppError =>
  new ConflictError(ERR.guestAlreadyParked, 'This visitor already has a guest parking slot');
const visitorEntryNotFound = (): AppError =>
  new NotFoundError(ERR.visitorEntryNotFound, 'Visitor entry not found or already exited');

// ------------------------------------------------------------------ slot choice (BR-19-31, BR-19-32, BR-19-34)
/** The open guest windows of locked slots; an ACTIVE (parked) car always holds its slot at least until now + 1 minute (overstay). */
async function guestSpans(
  societyId: number,
  slotIds: number[],
  t: Transaction,
  at: Date,
): Promise<Map<number, GuestSpan[]>> {
  const out = new Map<number, GuestSpan[]>(slotIds.map(id => [id, []]));
  if (!slotIds.length) return out;
  const rows = await SlotAllotment.findAll({
    where: { societyId, slotId: { [Op.in]: slotIds }, tenure: 'GUEST', status: { [Op.in]: GUEST_OPEN } },
    transaction: t,
    lock: t.LOCK.UPDATE,
  });
  const floor = addMinutes(at, 1);
  for (const r of rows) {
    const endsAt = r.status === 'ACTIVE' && r.guestEndsAt! < floor ? floor : (r.guestEndsAt as Date);
    out.get(r.slotId)!.push({ id: r.id, startsAt: r.guestStartsAt as Date, endsAt });
  }
  return out;
}
const busy = (spans: GuestSpan[], startsAt: Date, endsAt: Date): boolean =>
  spans.some(s => guestOverlap(s, { startsAt, endsAt }));

/** First free ACTIVE guest slot of the class by `slotCode` for the window (`409 NO_FREE_GUEST_SLOT`); every candidate row is locked. */
async function pickFreeSlot(
  societyId: number,
  vehicleClass: VehicleClass,
  startsAt: Date,
  endsAt: Date,
  t: Transaction,
  at: Date,
): Promise<ParkingSlot> {
  const ids = await ParkingSlot.findAll({
    where: { societyId, slotUsage: 'GUEST', status: 'ACTIVE', vehicleClass },
    attributes: ['id'],
    order: [['id', 'ASC']],
    transaction: t,
  });
  const locked = [
    ...(
      await lockSlots(
        societyId,
        ids.map(r => r.id),
        t,
      )
    ).values(),
  ]
    .filter(s => s.status === 'ACTIVE')
    .sort((a, b) => a.slotCode.localeCompare(b.slotCode));
  const spans = await guestSpans(
    societyId,
    locked.map(s => s.id),
    t,
    at,
  );
  const free = locked.find(s => !busy(spans.get(s.id)!, startsAt, endsAt));
  if (!free) throw noFreeGuestSlot();
  return free;
}

/** A given guest slot (`404 SLOT_NOT_FOUND`, `422 SLOT_NOT_GUEST`, `422 SLOT_OUT_OF_SERVICE`, `409 GUEST_SLOT_UNAVAILABLE`). */
async function takeSlot(
  societyId: number,
  slotId: number,
  startsAt: Date,
  endsAt: Date,
  t: Transaction,
  at: Date,
): Promise<ParkingSlot> {
  const s = await lockSlot(societyId, slotId, t);
  if (s.slotUsage !== 'GUEST')
    throw new AppError(422, ERR.slotNotGuest, 'This is not a guest slot', [
      { field: 'slotId', message: 'Choose a guest slot' },
    ]);
  if (s.status !== 'ACTIVE')
    throw new AppError(422, ERR.slotOutOfService, 'This slot is out of service', [
      { field: 'slotId', message: 'Choose another slot' },
    ]);
  const spans = await guestSpans(societyId, [s.id], t, at);
  if (busy(spans.get(s.id)!, startsAt, endsAt)) throw guestSlotUnavailable();
  return s;
}

// ------------------------------------------------------------------ side effects
function guestNotifyData(dto: GuestSessionDto): Record<string, unknown> {
  return {
    allotmentId: dto.id,
    guestName: dto.guestName,
    guestRegNo: dto.guestRegNo,
    slotCode: dto.slotCode,
    hostUnitLabel: dto.hostUnitLabel,
    guestEndsAt: dto.guestEndsAt,
  };
}
/** 9.3 `parking.guest.updated` to the gate room, the host flat refresh and module 24 (all after commit). */
function guestChanged(t: Transaction, societyId: number, dto: GuestSessionDto, unitId: number | null): void {
  emitAfterCommit(t, roomGate(societyId), RT.guestUpdated, {
    allotmentId: dto.id,
    slotCode: dto.slotCode,
    status: dto.status,
  });
  unitChangedAfterCommit(t, unitId);
  touchReports(t, societyId);
}
const guestDto = async (societyId: number, r: SlotAllotment, t?: Transaction): Promise<GuestSessionDto> =>
  (await guestSessionDtos(societyId, [r], t))[0]!;

// ------------------------------------------------------------------ check-in (BR-19-31, BR-19-32, 8.25)
export interface GuestCheckIn {
  visitorEntryId: number;
  hostUnitId: number | null;
  regNo: string;
  guestName: string;
  slotId?: number;
  allotmentId?: number;
  hours?: number;
  /** Deviation (README): the guard picks car or two-wheeler; default FOUR_WHEELER. */
  vehicleClass?: VehicleClass;
}

/**
 * Check in a guest car inside `t`. `trustedEntry`: module 17 calls this while the visitor entry is being written in the same transaction, so
 * the entry is not looked up again (the route checks it through `visitorEntries.get`: unknown, other society or not INSIDE → 404).
 */
export async function checkInGuest(
  ctx: Ctx,
  input: GuestCheckIn,
  t: Transaction,
  o: { trustedEntry?: boolean } = {},
): Promise<GuestSessionDto> {
  const societyId = societyIdOf(ctx);
  const at = now();
  const tz = tzOf(ctx);
  const s = await parkingSettings(societyId);
  if (input.hours !== undefined && (input.hours < 1 || input.hours > s.guestSlotMaxHours))
    throw new AppError(422, ERR.guestWindowInvalid, `Choose 1 to ${s.guestSlotMaxHours} hours`, [
      { field: 'hours', message: `1 to ${s.guestSlotMaxHours} hours` },
    ]);
  const regNo = normaliseForLookup(input.regNo, yearYYOf(todayOf(ctx)));
  if (!o.trustedEntry) {
    const e = await parkingPorts().gate.visitorEntry(societyId, input.visitorEntryId);
    if (!e || e.status !== 'INSIDE') throw visitorEntryNotFound();
  }
  // BR-19-31 the host is an ACTIVE flat, shop or office (a PARKING_ONLY unit → 422 UNIT_NOT_ELIGIBLE, it cannot be billed the overstay fee)
  if (input.hostUnitId) assertEligibleUnit(await lockUnit(societyId, input.hostUnitId, t), 'hostUnitId');
  // BR-19-32 one open guest allotment per visitor entry (also the unique `uq_sa_visitor` below)
  const parked = await SlotAllotment.count({
    where: { societyId, visitorEntryId: input.visitorEntryId, status: { [Op.in]: GUEST_OPEN } },
    transaction: t,
  });
  if (parked) throw guestAlreadyParked();

  // a matching SCHEDULED pre-booking is activated instead (BR-19-32)
  let booking: SlotAllotment | null;
  if (input.allotmentId) {
    booking = await SlotAllotment.findOne({
      where: { id: input.allotmentId, societyId, tenure: 'GUEST' },
      transaction: t,
    });
    if (!booking) throw allotmentNotFound();
    // BR-19-32 the given pre-booking must match: same host flat, same plate when the booking has one (else 404, it is not this guest's)
    if (
      booking.unitId !== (input.hostUnitId ?? null) ||
      (booking.guestRegNo !== null && booking.guestRegNo !== regNo)
    )
      throw allotmentNotFound();
    allotmentMachine.assert(booking.status, 'ACTIVATE');
    if (!preBookingInMatchWindow(booking.guestStartsAt as Date, at))
      throw new AppError(
        422,
        ERR.guestWindowInvalid,
        `A pre-booking can be checked in from ${LIMITS.guestMatchMinutes} minutes before to ${LIMITS.guestMatchMinutes} minutes after its start`,
        [{ field: 'allotmentId', message: 'Outside the check-in window of this booking' }],
      );
  } else
    booking = await SlotAllotment.findOne({
      where: {
        societyId,
        tenure: 'GUEST',
        status: 'SCHEDULED',
        unitId: input.hostUnitId ?? null,
        guestRegNo: regNo,
        guestStartsAt: {
          [Op.between]: [addMinutes(at, -LIMITS.guestMatchMinutes), addMinutes(at, LIMITS.guestMatchMinutes)],
        },
      },
      order: [
        ['guestStartsAt', 'ASC'],
        ['id', 'ASC'],
      ],
      transaction: t,
    });

  let row: SlotAllotment;
  let before: Record<string, unknown> | null = null;
  try {
    if (booking) {
      // 6.2 SCHEDULED → ACTIVE re-check: slot in service and free for the new window [now, now + hours] (the booking itself excluded)
      const slot = await lockSlot(societyId, booking.slotId, t);
      row = await lockAllotment(societyId, booking.id, t);
      const to = allotmentMachine.assert(row.status, 'ACTIVATE') as AllotmentStatus;
      if (slot.status !== 'ACTIVE')
        throw new AppError(422, ERR.slotOutOfService, 'The booked guest slot is out of service', [
          { field: 'allotmentId', message: 'Check the guest in without the booking' },
        ]);
      const endsAt = addHours(at, input.hours ?? s.guestSlotMaxHours);
      const spans = (await guestSpans(societyId, [slot.id], t, at))
        .get(slot.id)!
        .filter(x => x.id !== row.id);
      if (busy(spans, at, endsAt)) throw guestSlotUnavailable();
      before = snapshot(row);
      await row.update(
        {
          status: to,
          // BR-19-32 the session starts now, so a late guest is not overstaying at once
          fromDate: localDateOf(at, tz),
          toDate: localDateOf(endsAt, tz),
          guestStartsAt: at,
          guestEndsAt: endsAt,
          guestCheckedInAt: at,
          visitorEntryId: input.visitorEntryId,
          guestRegNo: regNo,
          guestName: input.guestName.trim(),
          version: row.version + 1,
          updatedBy: userIdOf(ctx),
        },
        { transaction: t },
      );
    } else {
      const vehicleClass = input.vehicleClass ?? 'FOUR_WHEELER';
      const endsAt = addHours(at, input.hours ?? s.guestSlotMaxHours);
      const slot = input.slotId
        ? await takeSlot(societyId, input.slotId, at, endsAt, t, at)
        : await pickFreeSlot(societyId, vehicleClass, at, endsAt, t, at);
      row = await SlotAllotment.create(
        {
          societyId,
          slotId: slot.id,
          unitId: input.hostUnitId ?? null,
          tenure: 'GUEST',
          source: 'GATE',
          status: 'ACTIVE',
          fromDate: localDateOf(at, tz),
          toDate: localDateOf(endsAt, tz),
          guestStartsAt: at,
          guestEndsAt: endsAt,
          guestCheckedInAt: at,
          guestRegNo: regNo,
          guestName: input.guestName.trim(),
          visitorEntryId: input.visitorEntryId,
          createdBy: userIdOf(ctx),
          updatedBy: userIdOf(ctx),
        },
        { transaction: t },
      );
    }
  } catch (err) {
    if (err instanceof UniqueConstraintError) throw guestAlreadyParked();
    throw err;
  }
  await auditParking(ctx, t, {
    action: AUDIT.guestCheckedIn,
    entityType: ENTITY.allotment,
    entityId: row.id,
    before,
    after: snapshot(row),
  });
  const dto = await guestDto(societyId, row, t);
  if (row.unitId)
    notifyNoNulls(
      t,
      NOTIFY.guestParked,
      await flatResidentUserIds(societyId, row.unitId),
      guestNotifyData(dto),
      { societyId, sourceType: ENTITY.allotment, sourceId: row.id },
    );
  guestChanged(t, societyId, dto, row.unitId);
  return dto;
}

// ------------------------------------------------------------------ check-out (BR-19-32, BR-19-33)
/**
 * Check out a locked guest allotment: ENDED / `CHECKED_OUT`, `toDate` = local date of the check-out, the overstay fee (feature
 * `parking.parking_charges`, fee setting > 0, host flat present) through module 11. A second check-out returns the row unchanged; while the
 * society is SUSPENDED the fee is skipped (`feeSkipped: 'SOCIETY_SUSPENDED'` in the audit row, section 14). Module 11 errors pass through.
 */
export async function checkOutLocked(
  ctx: Ctx,
  row: SlotAllotment,
  t: Transaction,
  version?: number,
): Promise<GuestSessionDto> {
  const societyId = societyIdOf(ctx);
  if (row.tenure !== 'GUEST') throw allotmentNotFound();
  if (version !== undefined) checkVersion(row, version);
  const to = guestCheckOutTarget(row.status);
  if (!to) return guestDto(societyId, row, t);
  const at = now();
  const s = await parkingSettings(societyId);
  let fee = 0;
  let invoiceId: number | null = null;
  let feeSkipped: string | null = null;
  if (row.unitId && s.guestOverstayFeePerHourPaise > 0 && (await isFeatureOn(societyId, ENT.charges))) {
    fee = overstayFee({
      guestEndsAt: row.guestEndsAt as Date,
      graceMinutes: s.guestOverstayGraceMinutes,
      checkedOutAt: at,
      feePerHourPaise: s.guestOverstayFeePerHourPaise,
    });
    if (fee > 0 && ctx.society?.status === 'SUSPENDED') {
      feeSkipped = 'SOCIETY_SUSPENDED';
      fee = 0;
    }
    if (fee > 0) {
      const { dueDays } = await billingSettings(societyId);
      const inv = await parkingPorts().money.createAdHoc(
        ctx,
        {
          unitId: row.unitId,
          chargeHeadKey: CHARGE_HEAD.parking,
          amountPaise: fee,
          refType: REF_TYPE.allotment,
          refId: row.id,
          dueDate: addDaysYmd(todayOf(ctx), dueDays) as never,
        },
        t,
      );
      invoiceId = inv.invoiceId;
    }
  }
  const before = snapshot(row);
  const outDate = localDateOf(at, tzOf(ctx));
  await row.update(
    {
      status: to,
      endReason: 'CHECKED_OUT',
      guestCheckedOutAt: at,
      toDate: outDate < row.fromDate ? row.fromDate : outDate,
      endedAt: at,
      endedBy: userIdOf(ctx),
      oneTimeChargePaise: fee,
      oneTimeInvoiceId: invoiceId,
      version: row.version + 1,
      updatedBy: userIdOf(ctx),
    },
    { transaction: t },
  );
  await auditParking(ctx, t, {
    action: AUDIT.guestCheckedOut,
    entityType: ENTITY.allotment,
    entityId: row.id,
    before,
    after: { ...snapshot(row), oneTimeChargePaise: fee, ...(feeSkipped ? { feeSkipped } : {}) },
  });
  const dto = await guestDto(societyId, row, t);
  guestChanged(t, societyId, dto, row.unitId);
  return dto;
}

/** Route check-out by allotment id (admin and gate; `404 ALLOTMENT_NOT_FOUND` for a non-guest row). */
export async function checkOutById(
  ctx: Ctx,
  id: number,
  version: number | undefined,
  t: Transaction,
): Promise<GuestSessionDto> {
  const row = await lockAllotment(societyIdOf(ctx), id, t);
  return checkOutLocked(ctx, row, t, version);
}

/** `guestParking.checkOut(ctx, visitorEntryId, t)`: the open guest allotment of the entry; a repeat returns the ended row; none → null. */
export async function checkOutForEntry(
  ctx: Ctx,
  visitorEntryId: number,
  t: Transaction,
): Promise<GuestSessionDto | null> {
  const societyId = societyIdOf(ctx);
  const open = await SlotAllotment.findOne({
    where: { societyId, visitorEntryId, tenure: 'GUEST', status: 'ACTIVE' },
    order: [['id', 'DESC']],
    transaction: t,
  });
  if (open) return checkOutLocked(ctx, await lockAllotment(societyId, open.id, t), t);
  const last = await SlotAllotment.findOne({
    where: { societyId, visitorEntryId, tenure: 'GUEST' },
    order: [['id', 'DESC']],
    transaction: t,
  });
  return last ? guestDto(societyId, last, t) : null;
}

// ------------------------------------------------------------------ resident pre-booking (BR-19-34, 8.21)
export interface GuestBookingInput {
  unitId: number;
  guestName: string;
  regNo?: string;
  vehicleClass?: VehicleClass;
  startsAt: string;
  endsAt: string;
}
export async function bookGuest(
  ctx: Ctx,
  input: GuestBookingInput,
  t: Transaction,
): Promise<GuestSessionDto> {
  const societyId = societyIdOf(ctx);
  assertUnitAccess(ctx, input.unitId, ERR.unitNotFound);
  const at = now();
  const tz = tzOf(ctx);
  const s = await parkingSettings(societyId);
  const startsAt = new Date(input.startsAt);
  const endsAt = new Date(input.endsAt);
  if (!preBookStartOk(startsAt, at, s.guestPreBookMaxDaysAhead))
    throw new AppError(
      422,
      ERR.guestWindowInvalid,
      `Book from 15 minutes ahead up to ${s.guestPreBookMaxDaysAhead} days ahead`,
      [{ field: 'startsAt', message: 'Start too early or too far ahead' }],
    );
  if (!guestWindowOk(startsAt, endsAt, s.guestSlotMaxHours))
    throw guestWindowInvalid(`A guest can park for at most ${s.guestSlotMaxHours} hours`);
  const regNo = input.regNo ? normaliseForLookup(input.regNo, yearYYOf(todayOf(ctx))) : null;
  await lockUnit(societyId, input.unitId, t);
  const day = localDateOf(startsAt, tz);
  const sameDay = await SlotAllotment.count({
    where: {
      societyId,
      unitId: input.unitId,
      tenure: 'GUEST',
      status: { [Op.in]: GUEST_OPEN },
      fromDate: day,
    },
    transaction: t,
  });
  if (sameDay >= s.guestPreBookMaxPerUnitPerDay)
    throw new AppError(
      422,
      ERR.guestBookingLimit,
      `At most ${s.guestPreBookMaxPerUnitPerDay} guest bookings per flat per day`,
      [{ field: 'startsAt', message: 'Daily guest booking limit reached' }],
    );
  const slot = await pickFreeSlot(societyId, input.vehicleClass ?? 'FOUR_WHEELER', startsAt, endsAt, t, at);
  const row = await SlotAllotment.create(
    {
      societyId,
      slotId: slot.id,
      unitId: input.unitId,
      tenure: 'GUEST',
      source: 'RESIDENT_PREBOOK',
      status: 'SCHEDULED',
      fromDate: day,
      toDate: localDateOf(endsAt, tz),
      guestStartsAt: startsAt,
      guestEndsAt: endsAt,
      guestRegNo: regNo,
      guestName: input.guestName.trim(),
      createdBy: userIdOf(ctx),
      updatedBy: userIdOf(ctx),
    },
    { transaction: t },
  );
  await auditParking(ctx, t, {
    action: AUDIT.guestBooked,
    entityType: ENTITY.allotment,
    entityId: row.id,
    after: snapshot(row),
  });
  const dto = await guestDto(societyId, row, t);
  guestChanged(t, societyId, dto, row.unitId);
  return dto;
}

/** Resident cancel `{ version }` (SCHEDULED only; another flat's booking → `404 ALLOTMENT_NOT_FOUND`). */
export async function cancelGuestBooking(
  ctx: Ctx,
  id: number,
  version: number,
  t: Transaction,
): Promise<GuestSessionDto> {
  const societyId = societyIdOf(ctx);
  const row = await lockAllotment(societyId, id, t);
  if (row.tenure !== 'GUEST' || !row.unitId || !(ctx.unitIds ?? []).includes(row.unitId))
    throw allotmentNotFound();
  checkVersion(row, version);
  const to = allotmentMachine.assert(row.status, 'CANCEL') as AllotmentStatus;
  const before = snapshot(row);
  const at = now();
  await row.update(
    {
      status: to,
      endReason: 'CANCELLED',
      endedAt: at,
      endedBy: userIdOf(ctx),
      version: row.version + 1,
      updatedBy: userIdOf(ctx),
    },
    { transaction: t },
  );
  await auditParking(ctx, t, {
    action: AUDIT.guestCancelled,
    entityType: ENTITY.allotment,
    entityId: row.id,
    before,
    after: snapshot(row),
  });
  const dto = await guestDto(societyId, row, t);
  guestChanged(t, societyId, dto, row.unitId);
  return dto;
}

// ------------------------------------------------------------------ reads (8.21 GET, 8.24, 8.25 admin list)
export interface GuestListQuery {
  status?: AllotmentStatus[];
  from?: string;
  to?: string;
  hostUnitId?: number;
  overstay?: boolean;
  sortBy?: 'guestStartsAt' | 'guestEndsAt';
  sortOrder?: 'asc' | 'desc';
  page: number;
  limit: number;
}

async function listGuest(
  societyId: number,
  where: WhereOptions,
  q: GuestListQuery,
): Promise<{ items: GuestSessionDto[]; pagination: PageMeta }> {
  const { rows, count } = await SlotAllotment.findAndCountAll({
    where,
    order: [
      [q.sortBy ?? 'guestStartsAt', (q.sortOrder ?? 'desc').toUpperCase()],
      ['id', 'DESC'],
    ],
    limit: q.limit,
    offset: (q.page - 1) * q.limit,
  });
  return { items: await guestSessionDtos(societyId, rows), pagination: pageMeta(q.page, q.limit, count) };
}
function dateFilter(q: { from?: string; to?: string }): Record<string, unknown> {
  if (!q.from && !q.to) return {};
  return {
    fromDate: {
      ...(q.from ? { [Op.gte]: q.from } : {}),
      ...(q.to ? { [Op.lte]: q.to } : {}),
    },
  };
}

/** Admin `GET /parking/guest-sessions`. `overstay=true`: ACTIVE past `guestEndsAt` + grace. */
export async function listGuestSessions(ctx: Ctx, q: GuestListQuery) {
  const societyId = societyIdOf(ctx);
  const and: WhereOptions[] = [
    { societyId, tenure: 'GUEST' },
    dateFilter(q),
    ...(q.status?.length ? [{ status: { [Op.in]: q.status } }] : []),
    ...(q.hostUnitId ? [{ unitId: q.hostUnitId }] : []),
  ];
  if (q.overstay !== undefined) {
    const s = await parkingSettings(societyId);
    const cutoff = addMinutes(now(), -s.guestOverstayGraceMinutes);
    const over = { status: 'ACTIVE', guestEndsAt: { [Op.lt]: cutoff } };
    and.push(
      q.overstay
        ? over
        : { [Op.or]: [{ status: { [Op.ne]: 'ACTIVE' } }, { guestEndsAt: { [Op.gte]: cutoff } }] },
    );
  }
  return listGuest(societyId, { [Op.and]: and }, q);
}

/** Resident `GET /me/parking/guest-bookings` (default SCHEDULED, ACTIVE) for the caller's flats. */
export async function listMyGuestBookings(ctx: Ctx, q: GuestListQuery) {
  const societyId = societyIdOf(ctx);
  const unitIds = ctx.unitIds ?? [];
  return listGuest(
    societyId,
    {
      [Op.and]: [
        { societyId, tenure: 'GUEST', unitId: { [Op.in]: unitIds.length ? unitIds : [0] } },
        { status: { [Op.in]: q.status?.length ? q.status : GUEST_OPEN } },
        dateFilter(q),
      ],
    },
    { ...q, sortOrder: q.sortOrder ?? 'asc' },
  );
}

/** 8.24 gate board: free guest slots now, parked guests (with overstay) and today's pre-bookings. Never phones. */
export async function guestSlotsBoard(ctx: Ctx, vehicleClass?: VehicleClass): Promise<GuestSlotsDto> {
  const societyId = societyIdOf(ctx);
  const at = now();
  const today = todayOf(ctx);
  const s = await parkingSettings(societyId);
  const slots = await ParkingSlot.findAll({
    where: { societyId, slotUsage: 'GUEST', status: 'ACTIVE', ...(vehicleClass ? { vehicleClass } : {}) },
    order: [['slotCode', 'ASC']],
  });
  const slotIds = slots.map(x => x.id);
  const open = slotIds.length
    ? await SlotAllotment.findAll({
        where: { societyId, tenure: 'GUEST', status: { [Op.in]: GUEST_OPEN }, slotId: { [Op.in]: slotIds } },
        order: [
          ['guestStartsAt', 'ASC'],
          ['id', 'ASC'],
        ],
      })
    : [];
  const occupiedNow = new Set(
    open
      .filter(r => r.status === 'ACTIVE' || (r.guestStartsAt! <= at && (r.guestEndsAt as Date) > at))
      .map(r => r.slotId),
  );
  const labels = await unitLabels(
    societyId,
    open.map(r => r.unitId),
  );
  const locs = await locationLabels(
    societyId,
    slots.map(x => x.locationNodeId),
  );
  const code = new Map(slots.map(x => [x.id, x.slotCode]));
  return {
    free: slots
      .filter(x => !occupiedNow.has(x.id))
      .map(x => ({
        id: x.id,
        slotCode: x.slotCode,
        vehicleClass: x.vehicleClass,
        location: x.locationNodeId ? (locs.get(x.locationNodeId) ?? null) : null,
      })),
    active: open
      .filter(r => r.status === 'ACTIVE')
      .map(r => ({
        id: r.id,
        slotCode: code.get(r.slotId) ?? '',
        guestName: r.guestName,
        guestRegNo: r.guestRegNo,
        hostUnitLabel: r.unitId ? (labels.get(r.unitId) ?? null) : null,
        guestEndsAt: (r.guestEndsAt as Date).toISOString(),
        overstay: overstayDue(r.guestEndsAt as Date, s.guestOverstayGraceMinutes, at),
      })),
    bookingsToday: open
      .filter(r => r.status === 'SCHEDULED' && r.fromDate === today)
      .map(r => ({
        id: r.id,
        slotCode: code.get(r.slotId) ?? '',
        guestName: r.guestName,
        guestRegNo: r.guestRegNo,
        hostUnitLabel: r.unitId ? (labels.get(r.unitId) ?? null) : null,
        guestStartsAt: (r.guestStartsAt as Date).toISOString(),
        guestEndsAt: (r.guestEndsAt as Date).toISOString(),
      })),
  };
}

// ------------------------------------------------------------------ module 17 port adapter helper
let savepointSeq = 0;
/**
 * Runs `fn` inside a SAVEPOINT of module 17's transaction: when it fails, only this module's writes are undone and the error goes back to
 * module 17 (which logs it and never fails the gate). The services register their side effects on `t` after their writes.
 */
export async function inSavepoint<T>(t: Transaction, fn: () => Promise<T>): Promise<T> {
  const name = `parking_sp_${++savepointSeq}`;
  await sequelize.query(`SAVEPOINT ${name}`, { transaction: t });
  try {
    const out = await fn();
    await sequelize.query(`RELEASE SAVEPOINT ${name}`, { transaction: t });
    return out;
  } catch (err) {
    await sequelize.query(`ROLLBACK TO SAVEPOINT ${name}`, { transaction: t });
    throw err;
  }
}
