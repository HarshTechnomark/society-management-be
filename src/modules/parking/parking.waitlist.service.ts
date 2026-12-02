import { Op, UniqueConstraintError, type Transaction, type WhereOptions } from 'sequelize';
import { ParkingSlot, ParkingWaitlist, Vehicle, sequelize } from '../../models';
import { now } from '../../lib/clock';
import type { Ctx } from '../../types/context';
import { AppError, ConflictError, UnprocessableError } from '../../utils/errors';
import { pageMeta, type PageMeta } from '../../utils/pagination';
import {
  AUDIT,
  ENTITY,
  ERR,
  LIMITS,
  NOTIFY,
  RT,
  roomAdmin,
  type OfferSource,
  type VehicleClass,
} from './parking.constants';
import { waitlistItemDtos } from './parking.dto';
import { lifecycle } from './parking.lifecycle';
import { parkingPorts } from './parking.ports';
import { offerExpiresAt, offerOpen, priorityGroupFor, queueOrder } from './parking.rules';
import {
  assertEligibleUnit,
  assertSlotFree,
  auditParking,
  emitAfterCommit,
  holdsSlotOfClass,
  lockSlot,
  lockUnit,
  lockWaitlistEntry,
  notifyAfterCommit,
  parkingSettings,
  parkingTx,
  slotOnOffer,
  snapshot,
  societyIdOf,
  todayOf,
  touchReports,
  unitChangedAfterCommit,
  unitLabels,
  unitNotFound,
  userIdOf,
  waitlistEntryNotFound,
} from './parking.shared';
import { waitlistMachine } from './parking.state';
import type { AllotmentDto, WaitlistItemDto } from './parking.types';
import type { AcceptBody, AdminListQuery, JoinBody, OfferBody } from './parking.waitlist.validation';

/**
 * Part 19.4 queue (8.16, 8.20; BR-19-52 … 55): list, join, FIFO offer, accept, decline, withdraw, and the offer core shared with the draw
 * (`parking.lottery.service.ts`) and the `waitlist-offers` job. Lock order (BR-19-12): unit → slot → entry rows. Resident callers pass
 * `scope: 'me'`, which limits every entry to `ctx.unitIds` (another flat's entry → 404 `WAITLIST_ENTRY_NOT_FOUND`).
 */
export type Scope = 'admin' | 'me';

// ------------------------------------------------------------------ helpers
/** Realtime and reports after a committed queue change (9.3, 9.4). */
export function queueChangedAfterCommit(
  t: Transaction,
  societyId: number,
  vehicleClass: VehicleClass,
  unitIds: number[],
): void {
  emitAfterCommit(t, roomAdmin(societyId), RT.waitlistUpdated, { vehicleClass });
  for (const u of new Set(unitIds)) unitChangedAfterCommit(t, u);
  touchReports(t, societyId);
}

const unitScope = (ctx: Ctx, scope: Scope): WhereOptions =>
  scope === 'me' ? { unitId: { [Op.in]: ctx.unitIds ?? [] } } : {};

/** An entry of the caller's society (and flats, for `me`) without a lock; 404 `WAITLIST_ENTRY_NOT_FOUND` otherwise. */
export async function findEntry(
  ctx: Ctx,
  id: number,
  scope: Scope,
  t?: Transaction,
): Promise<ParkingWaitlist> {
  const e = await ParkingWaitlist.findOne({
    where: { id, societyId: societyIdOf(ctx), ...unitScope(ctx, scope) },
    transaction: t,
  });
  if (!e) throw waitlistEntryNotFound();
  return e;
}

const itemOf = async (societyId: number, e: ParkingWaitlist, t?: Transaction): Promise<WaitlistItemDto> =>
  (await waitlistItemDtos(societyId, [e], t))[0]!;

/**
 * BR-19-54 slot checks shared by the FIFO offer, the draw (BR-19-56) and the draw confirm / next-rank offer (BR-19-58, BR-19-55): ACTIVE,
 * RESIDENT, same class, free from today (no SCHEDULED/ACTIVE holder allotment) and not on offer. The slot must be locked by the caller.
 */
export async function assertSlotOfferable(
  societyId: number,
  slot: ParkingSlot,
  vehicleClass: VehicleClass,
  today: string,
  t: Transaction,
): Promise<void> {
  if (slot.status === 'OUT_OF_SERVICE')
    throw new UnprocessableError(ERR.slotOutOfService, 'This slot is out of service', [
      { field: 'slotId', message: 'Slot out of service' },
    ]);
  if (slot.status !== 'ACTIVE' || slot.slotUsage !== 'RESIDENT')
    throw new UnprocessableError(ERR.slotNotAllottable, 'Only active resident slots can be offered', [
      { field: 'slotId', message: 'Not a resident slot' },
    ]);
  if (slot.vehicleClass !== vehicleClass)
    throw new UnprocessableError(ERR.slotClassMismatch, 'The slot is for another vehicle class', [
      { field: 'slotId', message: 'Vehicle class differs' },
    ]);
  await assertSlotFree(
    societyId,
    slot.id,
    { fromDate: today, toDate: null, tenure: 'SOCIETY_ALLOTTED', parentAllotmentId: null },
    t,
  );
  if (await slotOnOffer(societyId, slot.id, t))
    throw new ConflictError(ERR.slotOnOffer, 'This slot is already offered to another flat');
}

/**
 * Makes the offer (WAITING → OFFERED) on a locked entry and a locked, checked slot: deadline `now + parking.offerAcceptDays`, audit
 * `parking.waitlist.offered`, after commit `parking.waitlist_offer` to the flat residents, realtime and reports.
 */
export async function makeOffer(
  ctx: Ctx,
  e: ParkingWaitlist,
  slot: ParkingSlot,
  source: OfferSource,
  t: Transaction,
  o: { overrideReason?: string | null; acceptDays?: number } = {},
): Promise<void> {
  const societyId = societyIdOf(ctx);
  const before = snapshot(e);
  const status = waitlistMachine.assert(e.status, 'OFFER');
  const acceptDays = o.acceptDays ?? (await parkingSettings(societyId)).offerAcceptDays;
  const at = now();
  await e.update(
    {
      status,
      offeredSlotId: slot.id,
      offerSource: source,
      offeredAt: at,
      offerExpiresAt: offerExpiresAt(at, acceptDays),
      overrideReason: o.overrideReason ?? null,
      version: e.version + 1,
      updatedBy: userIdOf(ctx),
    },
    { transaction: t },
  );
  const label = (await unitLabels(societyId, [e.unitId], t)).get(e.unitId) ?? '';
  await auditParking(ctx, t, {
    action: AUDIT.waitlistOffered,
    entityType: ENTITY.waitlist,
    entityId: e.id,
    entityLabel: label,
    before,
    after: { ...snapshot(e), slotCode: slot.slotCode, outOfTurn: !!o.overrideReason },
    reason: o.overrideReason ?? null,
  });
  notifyAfterCommit(
    t,
    NOTIFY.waitlistOffer,
    [{ unitId: e.unitId, relation: 'ANY' }],
    {
      waitlistId: e.id,
      unitLabel: label,
      slotCode: slot.slotCode,
      vehicleClass: e.vehicleClass,
      offerExpiresAt: e.offerExpiresAt!.toISOString(),
    },
    { societyId },
  );
  queueChangedAfterCommit(t, societyId, e.vehicleClass, [e.unitId]);
}

/**
 * BR-19-55: after a draw offer is declined, expires or is withdrawn, the slot goes to the lowest-ranked entry of the same CONFIRMED draw that is
 * still WAITING (and still carries that draw). The slot must be locked by the caller; nothing happens when the slot is no longer offerable or
 * no such entry is left (the admin offers it again). Returns the entry offered, or null.
 */
export async function offerNextRank(
  ctx: Ctx,
  closed: {
    drawRef: string | null;
    drawStatus: string | null;
    offerSource: string | null;
    vehicleClass: VehicleClass;
  },
  slot: ParkingSlot,
  t: Transaction,
): Promise<ParkingWaitlist | null> {
  if (closed.offerSource !== 'DRAW' || !closed.drawRef || closed.drawStatus !== 'CONFIRMED') return null;
  const societyId = societyIdOf(ctx);
  try {
    await assertSlotOfferable(societyId, slot, closed.vehicleClass, todayOf(ctx), t);
  } catch (err) {
    if (err instanceof AppError) return null;
    throw err;
  }
  const next = await ParkingWaitlist.findOne({
    where: { societyId, drawRef: closed.drawRef, drawStatus: 'CONFIRMED', status: 'WAITING' },
    order: [
      ['drawRank', 'ASC'],
      ['id', 'ASC'],
    ],
    transaction: t,
    lock: t.LOCK.UPDATE,
  });
  if (!next) return null;
  await makeOffer(ctx, next, slot, 'DRAW', t);
  return next;
}

// ------------------------------------------------------------------ 8.16 list
export async function listWaitlist(
  ctx: Ctx,
  q: AdminListQuery,
): Promise<{ data: WaitlistItemDto[]; pagination: PageMeta }> {
  const societyId = societyIdOf(ctx);
  const where: WhereOptions = {
    societyId,
    status: { [Op.in]: q.status ?? ['WAITING', 'OFFERED'] },
    ...(q.vehicleClass ? { vehicleClass: q.vehicleClass } : {}),
    ...(q.unitId ? { unitId: q.unitId } : {}),
    ...(q.drawRef ? { drawRef: q.drawRef } : {}),
  };
  const dir = q.sortOrder === 'asc' ? 'ASC' : 'DESC';
  const order: [string | ReturnType<typeof sequelize.literal>, string][] =
    q.sortBy === 'queue'
      ? [
          [sequelize.literal(`FIELD(priorityGroup, 'NO_SLOT', 'ADDITIONAL')`), 'ASC'],
          ['queuedAt', 'ASC'],
          ['id', 'ASC'],
        ]
      : [
          [q.sortBy, dir],
          ['id', dir],
        ];
  const { rows, count } = await ParkingWaitlist.findAndCountAll({
    where,
    order: order as never,
    limit: q.limit,
    offset: (q.page - 1) * q.limit,
  });
  return { data: await waitlistItemDtos(societyId, rows), pagination: pageMeta(q.page, q.limit, count) };
}

// ------------------------------------------------------------------ BR-19-52 join
export async function joinWaitlist(ctx: Ctx, body: JoinBody, scope: Scope): Promise<WaitlistItemDto> {
  const societyId = societyIdOf(ctx);
  if (scope === 'me' && !(ctx.unitIds ?? []).includes(body.unitId)) throw unitNotFound();
  const at = now();
  let queuedAt = at;
  if (body.queuedAt) {
    queuedAt = new Date(body.queuedAt);
    const floor = new Date(at);
    floor.setUTCFullYear(floor.getUTCFullYear() - LIMITS.queuedAtYearsBack);
    if (queuedAt.getTime() > at.getTime() || queuedAt.getTime() < floor.getTime())
      throw new AppError(400, ERR.validationFailed, 'Validation failed', [
        { field: 'queuedAt', message: 'A past instant up to 5 years back' },
      ]);
  }
  const s = await parkingSettings(societyId);
  try {
    return await parkingTx(async t => {
      const unit = await lockUnit(societyId, body.unitId, t);
      assertEligibleUnit(unit);
      const open = await ParkingWaitlist.findOne({
        where: {
          societyId,
          unitId: body.unitId,
          vehicleClass: body.vehicleClass,
          status: { [Op.in]: ['WAITING', 'OFFERED'] },
        },
        transaction: t,
      });
      if (open) throw alreadyJoined();
      if (s.waitlistRequiresVehicle) {
        const n = await Vehicle.count({
          where: { societyId, unitId: body.unitId, vehicleClass: body.vehicleClass, status: 'ACTIVE' },
          transaction: t,
        });
        if (!n) throw notEligible('NO_VEHICLE', 'Register an active vehicle of this class first');
      }
      const today = todayOf(ctx);
      const holds = await holdsSlotOfClass(societyId, body.unitId, body.vehicleClass, today, t);
      if (s.waitlistOnlyWithoutSlot && holds)
        throw notEligible('ALREADY_HAS_SLOT', 'This flat already holds a slot of this class');
      if (s.waitlistBlockOnDues) {
        const balance = await parkingPorts().money.ledgerBalance(societyId, body.unitId, t);
        if (balance > s.waitlistDuesLimitPaise)
          throw new UnprocessableError(
            ERR.waitlistDuesOutstanding,
            'Clear the outstanding dues before joining the waitlist',
            [{ field: 'unitId', message: 'Dues outstanding' }],
          );
      }
      const e = await ParkingWaitlist.create(
        {
          societyId,
          unitId: body.unitId,
          vehicleClass: body.vehicleClass,
          wantsEv: body.wantsEv ?? false,
          preferCovered: body.preferCovered ?? false,
          preferenceNote: body.preferenceNote || null,
          priorityGroup: priorityGroupFor(holds),
          status: 'WAITING',
          queuedAt,
          requestedByUserId: userIdOf(ctx),
          createdBy: userIdOf(ctx),
          updatedBy: userIdOf(ctx),
        },
        { transaction: t },
      );
      await auditParking(ctx, t, {
        action: AUDIT.waitlistJoined,
        entityType: ENTITY.waitlist,
        entityId: e.id,
        entityLabel: unit.label,
        after: { ...snapshot(e), source: scope === 'me' ? 'resident' : 'admin', backdated: !!body.queuedAt },
      });
      queueChangedAfterCommit(t, societyId, e.vehicleClass, [e.unitId]);
      return itemOf(societyId, e, t);
    });
  } catch (err) {
    if (err instanceof UniqueConstraintError) throw alreadyJoined();
    throw err;
  }
}
const alreadyJoined = () =>
  new ConflictError(ERR.waitlistAlreadyJoined, 'This flat is already on the waitlist for this vehicle class');
const notEligible = (reason: 'NO_VEHICLE' | 'ALREADY_HAS_SLOT', message: string) =>
  new UnprocessableError(ERR.waitlistNotEligible, message, [{ field: 'unitId', message, reason }]);

// ------------------------------------------------------------------ BR-19-54 FIFO offer
export async function offerEntry(ctx: Ctx, id: number, body: OfferBody): Promise<WaitlistItemDto> {
  const societyId = societyIdOf(ctx);
  await findEntry(ctx, id, 'admin');
  return parkingTx(async t => {
    const slot = await lockSlot(societyId, body.slotId, t);
    const e = await lockWaitlistEntry(societyId, id, t, body.version);
    waitlistMachine.assert(e.status, 'OFFER');
    if (!body.overrideReason) {
      const queue = await ParkingWaitlist.findAll({
        where: { societyId, vehicleClass: e.vehicleClass, status: 'WAITING' },
        attributes: ['id', 'priorityGroup', 'queuedAt'],
        transaction: t,
      });
      if (queueOrder(queue)[0]?.id !== e.id)
        throw new ConflictError(
          ERR.notHeadOfQueue,
          'Another flat is ahead in the queue; give a reason to offer out of turn',
        );
    }
    await assertSlotOfferable(societyId, slot, e.vehicleClass, todayOf(ctx), t);
    if (e.wantsEv && !slot.isEvCharging && !body.ignorePreference)
      throw new UnprocessableError(ERR.evPreferenceMismatch, 'This flat asked for an EV slot', [
        { field: 'ignorePreference', message: 'Confirm to offer a non-EV slot' },
      ]);
    await makeOffer(ctx, e, slot, 'FIFO', t, { overrideReason: body.overrideReason ?? null });
    return itemOf(societyId, e, t);
  });
}

// ------------------------------------------------------------------ BR-19-55 accept, decline, withdraw
export async function acceptOffer(
  ctx: Ctx,
  id: number,
  body: AcceptBody,
  scope: Scope,
): Promise<WaitlistItemDto & { allotment: AllotmentDto }> {
  const societyId = societyIdOf(ctx);
  const pre = await findEntry(ctx, id, scope);
  if (pre.status !== 'OFFERED' || !pre.offeredSlotId) waitlistMachine.assert(pre.status, 'ACCEPT');
  return parkingTx(async t => {
    await lockUnit(societyId, pre.unitId, t);
    const slot = await lockSlot(societyId, pre.offeredSlotId!, t);
    const e = await lockWaitlistEntry(societyId, id, t, body.version);
    waitlistMachine.assert(e.status, 'ACCEPT');
    if (e.offeredSlotId !== slot.id) throw waitlistEntryNotFound();
    if (!offerOpen(e.offerExpiresAt, now()))
      throw new UnprocessableError(ERR.offerExpired, 'This offer has expired', [
        { field: 'version', message: 'Offer expired' },
      ]);
    const today = todayOf(ctx);
    const fromDate = body.fromDate && body.fromDate > today ? body.fromDate : today;
    const before = snapshot(e);
    const { allotment } = await lifecycle.createHolderAllotment(
      ctx,
      { slotId: slot.id, unitId: e.unitId, tenure: 'SOCIETY_ALLOTTED', fromDate, source: 'WAITLIST' },
      t,
    );
    await e.update(
      {
        status: 'ALLOTTED',
        allotmentId: allotment.id,
        closedAt: now(),
        closedReason: null,
        version: e.version + 1,
        updatedBy: userIdOf(ctx),
      },
      { transaction: t },
    );
    await auditParking(ctx, t, {
      action: AUDIT.waitlistAccepted,
      entityType: ENTITY.waitlist,
      entityId: e.id,
      entityLabel: allotment.unit?.label ?? null,
      before,
      after: {
        ...snapshot(e),
        slotCode: slot.slotCode,
        fromDate,
        source: scope === 'me' ? 'resident' : 'admin',
      },
    });
    queueChangedAfterCommit(t, societyId, e.vehicleClass, [e.unitId]);
    return { ...(await itemOf(societyId, e, t)), allotment };
  });
}

/** Decline (OFFERED → DECLINED) or withdraw (WAITING / OFFERED → WITHDRAWN); a closed draw offer passes to the next rank (BR-19-55). */
export async function closeEntry(
  ctx: Ctx,
  id: number,
  action: 'DECLINE' | 'WITHDRAW',
  body: { version: number; reason?: string },
  scope: Scope,
): Promise<WaitlistItemDto> {
  const societyId = societyIdOf(ctx);
  const pre = await findEntry(ctx, id, scope);
  return parkingTx(async t => {
    const slot = pre.offeredSlotId
      ? await lockSlot(societyId, pre.offeredSlotId, t, { allowArchived: true })
      : null;
    const e = await lockWaitlistEntry(societyId, id, t, body.version);
    const status = waitlistMachine.assert(e.status, action);
    const wasOffered = e.status === 'OFFERED';
    const before = snapshot(e);
    await e.update(
      {
        status,
        closedAt: now(),
        closedReason: body.reason || null,
        version: e.version + 1,
        updatedBy: userIdOf(ctx),
      },
      { transaction: t },
    );
    const label = (await unitLabels(societyId, [e.unitId], t)).get(e.unitId) ?? null;
    await auditParking(ctx, t, {
      action: action === 'DECLINE' ? AUDIT.waitlistDeclined : AUDIT.waitlistWithdrawn,
      entityType: ENTITY.waitlist,
      entityId: e.id,
      entityLabel: label,
      before,
      after: { ...snapshot(e), source: scope === 'me' ? 'resident' : 'admin' },
      reason: body.reason || null,
    });
    queueChangedAfterCommit(t, societyId, e.vehicleClass, [e.unitId]);
    if (wasOffered && slot && slot.id === e.offeredSlotId) await offerNextRank(ctx, e, slot, t);
    return itemOf(societyId, e, t);
  });
}
