import type { Transaction } from 'sequelize';
import { Amenity, Booking, sequelize } from '../../models';
import { now } from '../../lib/clock';
import { ConflictError, NotFoundError, ValidationError } from '../../utils/errors';
import type { Ctx } from '../../types/context';
import { assertMakerChecker } from '../access-control/access-control.public';
import { units } from '../society-setup/society-setup.public';
import {
  AUDIT,
  CHARGE_HEAD,
  ENTITY,
  ERR,
  FILE_PURPOSE,
  NOTIFY,
  PERM,
  RELEASE_DEPOSIT_STATUSES,
  type CheckInMethod,
  type DamageDecision,
} from './amenities.constants';
import { bookingDto } from './amenities.dto';
import { lifecycle } from './amenities.lifecycle';
import { amenityPorts } from './amenities.ports';
import {
  assertCheckInWindow,
  assertDamageAmount,
  assertDamageWindow,
  assertDepositHeldForDamage,
  damageSplit,
  depositHeldPaise,
  manualNoShowAllowed,
} from './amenities.rules';
import {
  amenitySettings,
  auditAmenities,
  availabilityChangedAfterCommit,
  bookingUpdatedAfterCommit,
  checkinUpdatedAfterCommit,
  lockBooking,
  notifyAfterCommit,
  snapshot,
  societyIdOf,
  stale,
  touchReports,
  tzOf,
  unitLabels,
  userIdOf,
} from './amenities.shared';
import { DAMAGE_BOOKING_STATUSES, assertBooking, damageMachine, invalidState } from './amenities.state';
import { addDaysYmd, todayIn } from './amenities.time';
import type { BookingDto } from './amenities.types';

/**
 * Part 18.3 operations (8.15 to 8.17, 8.21 gate check-in, BR-18-36 to BR-18-39): check-in (staff and gate), check-out, no-show, completion,
 * damage record and decision, release deposit. Every write locks the booking (after the unit when money moves, BR-18-24), audits in the same
 * transaction and sends realtime / notifications / `reportsCache.touch` after commit. Deposit refunds go through `lifecycle.settleDeposit`
 * (part 18.2) and damage invoices through module 11 `createAdHoc`.
 */

const n = (v: unknown): number => Number(v ?? 0);

async function amenityOf(societyId: number, amenityId: number, t?: Transaction) {
  return Amenity.findOne({ where: { id: amenityId, societyId }, paranoid: false, transaction: t });
}
/** Template variables of `bookingVars` (section 10). */
export async function notifyData(b: Booking, t?: Transaction): Promise<Record<string, unknown>> {
  const a = await amenityOf(b.societyId, b.amenityId, t);
  const labels = await unitLabels(b.societyId, [b.unitId], t);
  return {
    bookingId: b.id,
    bookingNo: b.bookingNo,
    amenityName: a?.name ?? '',
    unitLabel: b.unitId ? (labels.get(b.unitId) ?? '') : '',
    localDate: b.localDate,
    slotLabel: b.slotLabel,
    startAt: b.startAt.toISOString(),
  };
}
async function gateEvent(t: Transaction, b: Booking): Promise<void> {
  const d = await notifyData(b, t);
  checkinUpdatedAfterCommit(t, b.societyId, {
    bookingId: b.id,
    bookingNo: b.bookingNo,
    amenityName: String(d.amenityName),
    unitLabel: b.unitId ? String(d.unitLabel) : null,
    status: b.status,
  });
}
const realtime = (t: Transaction, b: Booking): void =>
  bookingUpdatedAfterCommit(t, {
    id: b.id,
    status: b.status,
    version: b.version,
    unitId: b.unitId,
    bookedByUserId: b.bookedByUserId,
    isAdminBooking: Boolean(b.isAdminBooking),
  });

// ------------------------------------------------------------------ BR-18-36 check-in
/** Shared core of staff and gate check-in: CONFIRMED → CHECKED_IN inside the window (caller holds the booking lock). */
export async function checkInCore(
  ctx: Ctx,
  b: Booking,
  input: { method: CheckInMethod; actualHeadcount?: number | null },
  t: Transaction,
): Promise<Booking> {
  assertBooking(b.status, 'CHECK_IN');
  const s = await amenitySettings(b.societyId);
  const at = now();
  assertCheckInWindow(b.startAt, b.endAt, s.checkInEarlyMinutes, at);
  if (input.actualHeadcount !== undefined && input.actualHeadcount !== null) {
    const a = await amenityOf(b.societyId, b.amenityId, t);
    if (a && input.actualHeadcount > a.capacity)
      throw new ValidationError([{ field: 'actualHeadcount', message: `At most ${a.capacity}` }]);
  }
  const before = snapshot(b);
  await b.update(
    {
      status: 'CHECKED_IN',
      checkedInAt: at,
      checkedInByUserId: userIdOf(ctx),
      checkInMethod: input.method,
      actualHeadcount: input.actualHeadcount ?? null,
      version: b.version + 1,
      updatedBy: userIdOf(ctx),
    },
    { transaction: t },
  );
  await auditAmenities(ctx, t, {
    action: AUDIT.checkedIn,
    entityType: ENTITY.booking,
    entityId: b.id,
    entityLabel: b.bookingNo,
    before,
    after: { ...snapshot(b), checkInMethod: input.method },
  });
  await gateEvent(t, b);
  realtime(t, b);
  touchReports(t, b.societyId);
  return b;
}

/** 8.15 staff check-in (`checkInMethod = 'STAFF'`). A booking already CHECKED_IN comes back unchanged. */
export async function staffCheckIn(
  ctx: Ctx,
  id: number,
  body: { actualHeadcount?: number; version: number },
): Promise<BookingDto> {
  const societyId = societyIdOf(ctx);
  const b = await sequelize.transaction(async t => {
    const row = await lockBooking(societyId, id, t);
    if (row.status === 'CHECKED_IN') return row;
    if (row.version !== body.version) throw stale();
    return checkInCore(ctx, row, { method: 'STAFF', actualHeadcount: body.actualHeadcount }, t);
  });
  return bookingDto(societyId, b);
}

export interface GateCheckInInput {
  qrToken?: string;
  bookingNo?: string;
  unitLabel?: string;
  actualHeadcount?: number;
}
export interface GateCheckInResult {
  id: number;
  bookingNo: string;
  amenityName: string;
  unitLabel: string | null;
  slotLabel: string;
  status: 'CHECKED_IN';
  checkedInAt: string;
  headcount: number;
  actualHeadcount: number | null;
}
const tokenInvalid = () =>
  new NotFoundError(ERR.checkinTokenInvalid, 'This QR code or booking number is not valid here');

/** 8.21 gate check-in by QR token or booking number + unit label (BR-18-36). Repeat scans answer 200 unchanged. */
export async function gateCheckIn(ctx: Ctx, input: GateCheckInInput): Promise<GateCheckInResult> {
  const societyId = societyIdOf(ctx);
  const found = input.qrToken
    ? await Booking.findOne({ where: { societyId, checkInToken: input.qrToken }, attributes: ['id'] })
    : await Booking.findOne({
        where: { societyId, bookingNo: input.bookingNo ?? '' },
        attributes: ['id', 'unitId'],
      });
  if (!found) throw tokenInvalid();
  if (!input.qrToken) {
    if (!found.unitId) throw tokenInvalid();
    const label = (await unitLabels(societyId, [found.unitId])).get(found.unitId) ?? '';
    if (label.trim().toUpperCase() !== (input.unitLabel ?? '').trim().toUpperCase()) throw tokenInvalid();
  }
  const b = await sequelize.transaction(async t => {
    const row = await lockBooking(societyId, found.id, t);
    if (row.status === 'CHECKED_IN') return row;
    return checkInCore(
      ctx,
      row,
      { method: input.qrToken ? 'QR' : 'BOOKING_NO', actualHeadcount: input.actualHeadcount },
      t,
    );
  });
  const d = await notifyData(b);
  return {
    id: b.id,
    bookingNo: b.bookingNo,
    amenityName: String(d.amenityName),
    unitLabel: b.unitId ? String(d.unitLabel) : null,
    slotLabel: b.slotLabel,
    status: 'CHECKED_IN',
    checkedInAt: (b.checkedInAt ?? now()).toISOString(),
    headcount: b.headcount,
    actualHeadcount: b.actualHeadcount ?? null,
  };
}

// ------------------------------------------------------------------ BR-18-38 check-out and completion
async function finish(
  ctx: Ctx,
  b: Booking,
  action: 'CHECK_OUT' | 'COMPLETE',
  t: Transaction,
): Promise<Booking> {
  assertBooking(b.status, action);
  const at = now();
  const before = snapshot(b);
  await b.update(
    {
      status: 'COMPLETED',
      completedAt: at,
      ...(action === 'CHECK_OUT' ? { checkedOutAt: at } : {}),
      version: b.version + 1,
      updatedBy: userIdOf(ctx),
    },
    { transaction: t },
  );
  await auditAmenities(ctx, t, {
    action: action === 'CHECK_OUT' ? AUDIT.checkedOut : AUDIT.completed,
    entityType: ENTITY.booking,
    entityId: b.id,
    entityLabel: b.bookingNo,
    before,
    after: snapshot(b),
  });
  await gateEvent(t, b);
  realtime(t, b);
  availabilityChangedAfterCommit(t, b.societyId, b.amenityId, [b.localDate]);
  touchReports(t, b.societyId);
  return b;
}
/** `amenities:complete` (BR-18-38), caller holds the lock and checked `completionDue`. */
export const completeBooking = (ctx: Ctx, b: Booking, t: Transaction): Promise<Booking> =>
  finish(ctx, b, 'COMPLETE', t);

export async function staffCheckOut(ctx: Ctx, id: number, version: number): Promise<BookingDto> {
  const societyId = societyIdOf(ctx);
  const b = await sequelize.transaction(async t =>
    finish(ctx, await lockBooking(societyId, id, t, version), 'CHECK_OUT', t),
  );
  return bookingDto(societyId, b);
}

// ------------------------------------------------------------------ BR-18-37 no-show
/** CONFIRMED → NO_SHOW (job or staff; caller holds the lock and checked the time rule). The fee is kept; the deposit is settled by 18.2's job. */
export async function markNoShow(ctx: Ctx, b: Booking, t: Transaction): Promise<Booking> {
  assertBooking(b.status, 'NO_SHOW');
  const before = snapshot(b);
  await b.update(
    { status: 'NO_SHOW', noShowAt: now(), version: b.version + 1, updatedBy: userIdOf(ctx) },
    { transaction: t },
  );
  await auditAmenities(ctx, t, {
    action: AUDIT.noShow,
    entityType: ENTITY.booking,
    entityId: b.id,
    entityLabel: b.bookingNo,
    before,
    after: snapshot(b),
  });
  notifyAfterCommit(t, NOTIFY.bookingNoShow, [b.bookedByUserId], await notifyData(b, t), {
    societyId: b.societyId,
    sourceType: ENTITY.booking,
    sourceId: b.id,
  });
  await gateEvent(t, b);
  realtime(t, b);
  availabilityChangedAfterCommit(t, b.societyId, b.amenityId, [b.localDate]);
  touchReports(t, b.societyId);
  return b;
}

export async function staffNoShow(ctx: Ctx, id: number, version: number): Promise<BookingDto> {
  const societyId = societyIdOf(ctx);
  const b = await sequelize.transaction(async t => {
    const row = await lockBooking(societyId, id, t, version);
    assertBooking(row.status, 'NO_SHOW');
    if (!manualNoShowAllowed(row.startAt, now()))
      throw new ConflictError(ERR.invalidState, 'The booking has not started yet');
    return markNoShow(ctx, row, t);
  });
  return bookingDto(societyId, b);
}

// ------------------------------------------------------------------ BR-18-39 damage
export interface DamageRecordInput {
  amountPaise: number;
  note: string;
  fileIds?: number[];
  version: number;
}
export async function recordDamage(ctx: Ctx, id: number, input: DamageRecordInput): Promise<BookingDto> {
  const societyId = societyIdOf(ctx);
  const s = await amenitySettings(societyId);
  const b = await sequelize.transaction(async t => {
    const row = await lockBooking(societyId, id, t, input.version);
    if (!DAMAGE_BOOKING_STATUSES.includes(row.status) || !row.unitId)
      throw invalidState('booking', row.status, 'RECORD_DAMAGE');
    damageMachine.assert(row.damageStatus, 'RECORD');
    assertDamageWindow(row.endAt, s.damageReportDays, now());
    if (input.fileIds?.length)
      await amenityPorts().files.link(ctx, input.fileIds, 'booking', row.id, FILE_PURPOSE.damage, t);
    const before = snapshot(row);
    await row.update(
      {
        damageStatus: 'PROPOSED',
        damageProposedPaise: input.amountPaise,
        damageNote: input.note,
        damageRecordedByUserId: userIdOf(ctx),
        damageRecordedAt: now(),
        version: row.version + 1,
        updatedBy: userIdOf(ctx),
      },
      { transaction: t },
    );
    await auditAmenities(ctx, t, {
      action: AUDIT.damageRecorded,
      entityType: ENTITY.booking,
      entityId: row.id,
      entityLabel: row.bookingNo,
      before,
      after: { ...snapshot(row), fileIds: input.fileIds ?? [] },
    });
    notifyAfterCommit(
      t,
      NOTIFY.damageRecorded,
      [row.bookedByUserId, { unitId: row.unitId, relation: 'ANY' }, { permission: PERM.bookingsApprove }],
      { ...(await notifyData(row, t)), amountPaise: input.amountPaise, note: input.note },
      { societyId, sourceType: ENTITY.booking, sourceId: row.id },
    );
    realtime(t, row);
    touchReports(t, societyId);
    return row;
  });
  return bookingDto(societyId, b);
}

export interface DamageDecideInput {
  decision: DamageDecision;
  amountPaise?: number;
  reason: string;
  version: number;
}
export async function decideDamage(ctx: Ctx, id: number, input: DamageDecideInput): Promise<BookingDto> {
  const societyId = societyIdOf(ctx);
  const s = await amenitySettings(societyId);
  const b = await sequelize.transaction(async t => {
    const peek = await Booking.findOne({
      where: { id, societyId },
      attributes: ['id', 'unitId'],
      transaction: t,
    });
    if (!peek) throw new NotFoundError(ERR.bookingNotFound, 'Booking not found');
    if (peek.unitId) await units.lockActive(societyId, peek.unitId, t); // BR-18-24: unit before booking
    let row = await lockBooking(societyId, id, t, input.version);
    damageMachine.assert(row.damageStatus, input.decision);
    if (row.damageRecordedByUserId) assertMakerChecker(ctx, row.damageRecordedByUserId);
    const before = snapshot(row);
    let deductedPaise = 0;
    let excessPaise = 0;
    let damageInvoiceId: number | null = null;
    let settled = false;
    if (input.decision === 'CHARGE') {
      const amount = input.amountPaise ?? 0;
      assertDamageAmount(amount, n(row.damageProposedPaise));
      assertDepositHeldForDamage({
        depositId: row.depositId ?? null,
        depositStatus: row.depositStatus,
        depositSettleRequestedAt: row.depositSettleRequestedAt ?? null,
      });
      const split = damageSplit(
        amount,
        depositHeldPaise({
          depositStatus: row.depositStatus,
          depositSettleRequestedAt: row.depositSettleRequestedAt ?? null,
          depositPaise: n(row.depositPaise),
        }),
      );
      deductedPaise = split.deductedPaise;
      excessPaise = split.excessPaise;
      if (row.depositId && row.depositStatus === 'HELD') {
        row = await lifecycle.settleDeposit(
          ctx,
          row,
          { deductionPaise: deductedPaise, reason: `Damage on booking ${row.bookingNo}: ${input.reason}` },
          t,
        );
        settled = true;
      }
      if (excessPaise > 0) {
        if (!row.unitId) throw invalidState('booking', row.status, 'CHARGE_DAMAGE');
        const inv = await amenityPorts().money.createAdHoc(
          ctx,
          {
            unitId: row.unitId,
            chargeHeadKey: CHARGE_HEAD.damage,
            amountPaise: excessPaise,
            refType: ENTITY.bookingDamage,
            refId: row.id,
            dueDate: addDaysYmd(todayIn(now(), tzOf(ctx)), s.chargeDueDays),
          },
          t,
        );
        damageInvoiceId = inv.invoiceId;
      }
      await row.update(
        {
          damageStatus: 'CHARGED',
          damageChargedPaise: amount,
          damageDeductedPaise: deductedPaise,
          damageInvoiceId,
          damageDecidedByUserId: userIdOf(ctx),
          damageDecidedAt: now(),
          version: settled ? row.version : row.version + 1,
          updatedBy: userIdOf(ctx),
        },
        { transaction: t },
      );
    } else {
      await row.update(
        {
          damageStatus: 'WAIVED',
          damageDecidedByUserId: userIdOf(ctx),
          damageDecidedAt: now(),
          version: row.version + 1,
          updatedBy: userIdOf(ctx),
        },
        { transaction: t },
      );
    }
    await auditAmenities(ctx, t, {
      action: input.decision === 'CHARGE' ? AUDIT.damageCharged : AUDIT.damageWaived,
      entityType: ENTITY.booking,
      entityId: row.id,
      entityLabel: row.bookingNo,
      before,
      after: snapshot(row),
      reason: input.reason,
    });
    notifyAfterCommit(
      t,
      NOTIFY.damageDecided,
      [row.bookedByUserId],
      {
        ...(await notifyData(row, t)),
        decision: input.decision,
        chargedPaise: n(row.damageChargedPaise),
        deductedPaise,
        billedPaise: excessPaise,
        reason: input.reason,
      },
      { societyId, sourceType: ENTITY.booking, sourceId: row.id },
    );
    realtime(t, row);
    touchReports(t, societyId);
    return row;
  });
  return bookingDto(societyId, b);
}

// ------------------------------------------------------------------ 8.17 release deposit
export async function releaseDeposit(
  ctx: Ctx,
  id: number,
  input: { reason: string; version: number },
): Promise<BookingDto> {
  const societyId = societyIdOf(ctx);
  const b = await sequelize.transaction(async t => {
    const peek = await Booking.findOne({
      where: { id, societyId },
      attributes: ['id', 'unitId'],
      transaction: t,
    });
    if (!peek) throw new NotFoundError(ERR.bookingNotFound, 'Booking not found');
    if (peek.unitId) await units.lockActive(societyId, peek.unitId, t);
    let row = await lockBooking(societyId, id, t, input.version);
    if (!RELEASE_DEPOSIT_STATUSES.includes(row.status) || row.damageStatus === 'PROPOSED')
      throw invalidState('booking', row.status, 'RELEASE_DEPOSIT');
    if (!row.depositId || row.depositStatus !== 'HELD' || row.depositSettleRequestedAt)
      throw new ConflictError(ERR.depositNotHeld, 'The deposit is not held or was already settled');
    const before = snapshot(row);
    row = await lifecycle.settleDeposit(ctx, row, { deductionPaise: 0, reason: input.reason }, t);
    await auditAmenities(ctx, t, {
      action: AUDIT.depositReleased,
      entityType: ENTITY.booking,
      entityId: row.id,
      entityLabel: row.bookingNo,
      before,
      after: snapshot(row),
      reason: input.reason,
    });
    realtime(t, row);
    touchReports(t, societyId);
    return row;
  });
  return bookingDto(societyId, b);
}
