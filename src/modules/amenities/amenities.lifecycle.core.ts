import { QueryTypes, type Transaction } from 'sequelize';
import { Amenity, Booking, sequelize } from '../../models';
import { now } from '../../lib/clock';
import { enqueueAfterCommit } from '../../lib/queue';
import type { NotifyChannel } from '../../lib/notify';
import type { Ctx } from '../../types/context';
import { request as approvalRequest } from '../approvals/approvals.public';
import type { Recipient } from '../communication/communication.public';
import {
  ACTIVE_STATUSES,
  AMENITIES_QUEUE,
  APPROVAL_TYPE,
  AUDIT,
  CHARGE_HEAD,
  DEPOSIT_KIND,
  ENTITY,
  JOBS,
  NOTIFY,
  WAITLIST_JOB_DELAY_MS,
  approvalCategoryKey,
  jobIdWaitlist,
  type BookingStatus,
} from './amenities.constants';
import { amenityPorts } from './amenities.ports';
import {
  activationTarget,
  approvalExpiresAt,
  cancelMoneyPlan,
  dueNowPaise,
  invoicesPaid,
  paymentHoldUntil,
} from './amenities.rules';
import {
  amenitySettings,
  auditAmenities,
  availabilityChangedAfterCommit,
  bookingNotFound,
  bookingUpdatedAfterCommit,
  lockBooking,
  newCheckInToken,
  notifyAfterCommit,
  snapshot,
  societyIdOf,
  touchReports,
  tzOf,
  unitLabels,
  userIdOf,
} from './amenities.shared';
import { addDaysYmd, toLocal, todayIn } from './amenities.time';
import type { AmenitySettings, RulesConfig } from './amenities.types';

/**
 * Internals of the booking lifecycle (part 18.2) shared by `amenities.lifecycle.ts`, the module 12/13/14 hooks, the booking service, the waitlist
 * and the jobs: row locks (BR-18-24), activation (BR-18-25/26), confirmation (BR-18-28), expiry and the money of a cancel or an expiry (BR-18-34),
 * and the after-commit fan-out (9.2, 9.4, section 10). Everything runs in the caller's transaction.
 */
const MIN = 60_000;
const iso = (d: Date | null | undefined): string | null => (d ? d.toISOString() : null);

// ------------------------------------------------------------------ locks (BR-18-24)
/** Unit row lock (`FOR UPDATE`) for a state change of an existing booking; a missing unit (society booking) locks nothing. */
export async function lockUnitRow(societyId: number, unitId: number | null, t: Transaction): Promise<void> {
  if (!unitId) return;
  await sequelize.query('SELECT id FROM units WHERE id = ? AND societyId = ? FOR UPDATE', {
    replacements: [unitId, societyId],
    type: QueryTypes.SELECT,
    transaction: t,
  });
}
/** BR-18-24 for an existing booking: unit first, then the booking (`version` optional → `409 STALE_VERSION`). */
export async function lockUnitThenBooking(
  societyId: number,
  bookingId: number,
  t: Transaction,
  version?: number,
): Promise<Booking> {
  const pre = await Booking.findOne({
    where: { id: bookingId, societyId },
    attributes: ['id', 'unitId'],
    transaction: t,
  });
  if (!pre) throw bookingNotFound();
  await lockUnitRow(societyId, pre.unitId, t);
  return lockBooking(societyId, bookingId, t, version);
}

/** Writes a state change with the optimistic version bump (every module 18 state change). */
export async function saveBooking(
  ctx: Ctx,
  b: Booking,
  patch: Partial<Booking['_creationAttributes']> & Record<string, unknown>,
  t: Transaction,
): Promise<Booking> {
  await b.update({ ...patch, version: b.version + 1, updatedBy: userIdOf(ctx) } as never, { transaction: t });
  return b;
}

// ------------------------------------------------------------------ facts for DTOs, notifications and approvals
export async function amenityNameOf(societyId: number, amenityId: number, t?: Transaction): Promise<string> {
  const a = await Amenity.findOne({
    where: { id: amenityId, societyId },
    attributes: ['id', 'name'],
    paranoid: false,
    transaction: t,
  });
  return a?.name ?? '';
}
export interface BookingFacts {
  amenityName: string;
  unitLabel: string | null;
}
export async function factsOf(b: Booking, t?: Transaction): Promise<BookingFacts> {
  const amenityName = await amenityNameOf(b.societyId, b.amenityId, t);
  const labels = await unitLabels(b.societyId, [b.unitId], t);
  return { amenityName, unitLabel: b.unitId ? (labels.get(b.unitId) ?? null) : null };
}
/** Template variables of section 10 (`bookingVars`); never the token, amounts only where the template has them. */
export function notifyData(
  b: Booking,
  f: BookingFacts,
  extra: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    bookingId: b.id,
    bookingNo: b.bookingNo,
    amenityName: f.amenityName,
    unitLabel: f.unitLabel ?? undefined,
    localDate: b.localDate,
    slotLabel: b.slotLabel,
    startAt: iso(b.startAt),
    link: `/amenities/bookings/${b.id}`,
    ...extra,
  };
}
/** Section 10 recipients: the booker, plus the unit's residents when `unit` (module 16 dedupes). */
export function recipientsOf(b: Booking, unit = false): Recipient[] {
  const out: Recipient[] = [{ userId: b.bookedByUserId }];
  if (unit && b.unitId) out.push({ unitId: b.unitId, relation: 'ANY' });
  return out;
}
export function notifyBooking(
  t: Transaction,
  key: string,
  b: Booking,
  f: BookingFacts,
  o: { unit?: boolean; extra?: Record<string, unknown>; channels?: NotifyChannel[] } = {},
): void {
  notifyAfterCommit(t, key, recipientsOf(b, o.unit), notifyData(b, f, o.extra), {
    societyId: b.societyId,
    sourceType: ENTITY.booking,
    sourceId: b.id,
    ...(o.channels ? { channels: o.channels } : {}),
  });
}

/** Local dates a booking covers, `localDate` to the local date of `blockEndAt` (18.1 availability cache keys and realtime events). */
export function datesOf(b: Pick<Booking, 'localDate' | 'blockEndAt'>, tz: string): string[] {
  const last = toLocal(b.blockEndAt, tz).date;
  const out = [b.localDate];
  while (out[out.length - 1]! < last && out.length < 40) out.push(addDaysYmd(out[out.length - 1]!, 1));
  return out;
}

/** 9.2 / 9.4 after every booking write: `amenities.booking.updated`, `reportsCache.touch`; `availability` adds the availability event. */
export function afterBookingWrite(ctx: Ctx, t: Transaction, b: Booking, availability: boolean): void {
  bookingUpdatedAfterCommit(t, {
    id: b.id,
    status: b.status,
    version: b.version,
    unitId: b.unitId,
    bookedByUserId: b.bookedByUserId,
    isAdminBooking: Boolean(b.isAdminBooking),
  });
  touchReports(t, b.societyId);
  if (availability) availabilityChangedAfterCommit(t, b.societyId, b.amenityId, datesOf(b, tzOf(ctx)));
}

/**
 * BR-18-35: queue `promote-waitlist` for the amenity after commit. The foundation's `enqueueWaitlistAfterCommit` uses the fixed jobId `wl:<id>`,
 * which both queue drivers keep after the job completes (BullMQ keeps 1,000 completed jobs, the memory driver keeps every id), so a second slot
 * release would never promote. This one appends a 2-second bucket: bursts inside the bucket still collapse into one run.
 */
export function enqueuePromotionAfterCommit(t: Transaction, societyId: number, amenityId: number): void {
  const bucket = Math.floor(now().getTime() / WAITLIST_JOB_DELAY_MS);
  enqueueAfterCommit(
    t,
    AMENITIES_QUEUE,
    JOBS.promoteWaitlist,
    { societyId, amenityId },
    { jobId: `${jobIdWaitlist(amenityId)}:${bucket}`, delayMs: WAITLIST_JOB_DELAY_MS },
  );
}

// ------------------------------------------------------------------ money (BR-18-26, BR-18-27, BR-18-34)
/** BR-18-26 / BR-18-30: the fee invoice of a CHARGE_TO_UNIT confirmation (due today + `chargeDueDays`), once; BR-18-27 passes `dueDate` today. */
export async function chargeFeeToUnit(
  ctx: Ctx,
  b: Booking,
  s: AmenitySettings,
  t: Transaction,
  dueDate?: string,
): Promise<void> {
  if (!b.unitId || Number(b.feePaise) <= 0 || b.chargeInvoiceId) return;
  const today = todayIn(now(), tzOf(ctx));
  const inv = await amenityPorts().money.createAdHoc(
    ctx,
    {
      unitId: b.unitId,
      chargeHeadKey: CHARGE_HEAD.booking,
      amountPaise: Number(b.feePaise),
      refType: ENTITY.booking,
      refId: b.id,
      dueDate: dueDate ?? addDaysYmd(today, s.chargeDueDays),
    },
    t,
  );
  await b.update({ chargeInvoiceId: inv.invoiceId, chargeTotalPaise: inv.totalPaise }, { transaction: t });
}
/** BR-18-26 / BR-18-27: the deposit request of a booking (module 13), once; `dueDate` today unless given. */
export async function requestBookingDeposit(
  ctx: Ctx,
  b: Booking,
  amenityName: string,
  t: Transaction,
  dueDate?: string,
): Promise<void> {
  if (!b.unitId || Number(b.depositPaise) <= 0 || b.depositId) return;
  const today = todayIn(now(), tzOf(ctx));
  const d = await amenityPorts().money.requestDeposit(
    ctx,
    {
      unitId: b.unitId,
      kind: DEPOSIT_KIND,
      refType: ENTITY.booking,
      refId: b.id,
      amountPaise: Number(b.depositPaise),
      title: `${amenityName} deposit`.slice(0, 120),
      dueDate: dueDate ?? today,
    } as never,
    t,
  );
  await b.update(
    { depositId: d.depositId, depositInvoiceId: d.invoiceId, depositStatus: 'AWAITING_PAYMENT' },
    { transaction: t },
  );
}
/** BR-18-34: credit the fee invoice by `refundPct` and cancel an unpaid deposit. Returns the credit and the deposit columns to write. */
export async function cancelMoney(
  ctx: Ctx,
  b: Booking,
  refundPct: string,
  reason: string,
  t: Transaction,
): Promise<{ creditedPaise: number; depositStatus: Booking['depositStatus']; depositNote: string | null }> {
  const plan = cancelMoneyPlan({
    refundPct,
    chargeInvoiceId: b.chargeInvoiceId ?? null,
    depositId: b.depositId ?? null,
    depositStatus: b.depositStatus,
    paidAt: b.paidAt ?? null,
  });
  let credited = 0;
  const money = amenityPorts().money;
  if (plan.creditFee) {
    const room = Number(b.chargeTotalPaise) - Number(b.creditedPaise);
    if (room > 0) {
      const note = await money.creditBySource(
        ctx,
        b.chargeInvoiceId!,
        { refType: ENTITY.booking, refId: b.id, percent: refundPct, reason: reason.slice(0, 500) },
        t,
      );
      credited = Math.min(Number(note.totalPaise), room);
    }
  }
  let depositStatus = b.depositStatus;
  if (plan.cancelDeposit) {
    await money.requestDepositRefund(
      ctx,
      b.depositId!,
      { deductionPaise: 0, reason: reason.slice(0, 300) },
      t,
    );
    depositStatus = 'CANCELLED';
  }
  return { creditedPaise: credited, depositStatus, depositNote: plan.depositNote };
}

/** BR-18-28: every non-null invoice of the booking paid (module 11 `invoices.get`). A booking with no invoice yet is not paid. */
export async function invoicesPaidNow(b: Booking): Promise<boolean> {
  const ids = [b.chargeInvoiceId, b.depositInvoiceId].filter((x): x is number => !!x).map(Number);
  if (!ids.length) return false;
  const rows = [];
  for (const id of ids) {
    const inv = await amenityPorts().money.getInvoice(b.societyId, id);
    if (!inv) return false;
    rows.push({ outstandingPaise: Number(inv.outstandingPaise), status: String(inv.status) });
  }
  return invoicesPaid(rows);
}

// ------------------------------------------------------------------ transitions (6.1)
/** → CONFIRMED (BR-18-25 nothing due, BR-18-28 paid, BR-18-30 approved): fresh token, audit `confirmed`, notify `booking_confirmed`. */
export async function confirmBooking(
  ctx: Ctx,
  b: Booking,
  t: Transaction,
  o: { paid: boolean },
): Promise<Booking> {
  const before = snapshot(b);
  await saveBooking(
    ctx,
    b,
    {
      status: 'CONFIRMED',
      holdReason: null,
      holdExpiresAt: null,
      paidAt: o.paid ? now() : (b.paidAt ?? null),
      checkInToken: newCheckInToken(),
    },
    t,
  );
  await auditAmenities(ctx, t, {
    action: AUDIT.bookingConfirmed,
    entityType: ENTITY.booking,
    entityId: b.id,
    entityLabel: b.bookingNo,
    before,
    after: snapshot(b),
  });
  const f = await factsOf(b, t);
  notifyBooking(t, NOTIFY.bookingConfirmed, b, f, { unit: true });
  afterBookingWrite(ctx, t, b, false);
  return b;
}

/**
 * → EXPIRED (BR-18-29 hold sweep and module 12 `onExpired`, BR-18-43 waitlist, module 14 `onExpired`): the fee invoice is credited 100 % and an
 * unpaid deposit cancelled (BR-18-34); a slot that was blocked is released (BR-18-35). The caller holds unit → booking locks.
 */
export async function expireBooking(ctx: Ctx, b: Booking, t: Transaction, reason: string): Promise<Booking> {
  const wasActive = ACTIVE_STATUSES.includes(b.status);
  const before = snapshot(b);
  const money = await cancelMoney(ctx, b, '100.0000', reason, t);
  await saveBooking(
    ctx,
    b,
    {
      status: 'EXPIRED',
      expiredAt: now(),
      holdReason: null,
      holdExpiresAt: null,
      checkInToken: null,
      creditedPaise: Number(b.creditedPaise) + money.creditedPaise,
      depositStatus: money.depositStatus,
    },
    t,
  );
  await auditAmenities(ctx, t, {
    action: AUDIT.bookingExpired,
    entityType: ENTITY.booking,
    entityId: b.id,
    entityLabel: b.bookingNo,
    before,
    after: snapshot(b),
    reason,
  });
  notifyBooking(t, NOTIFY.bookingExpired, b, await factsOf(b, t));
  afterBookingWrite(ctx, t, b, wasActive);
  if (wasActive) enqueuePromotionAfterCommit(t, b.societyId, b.amenityId);
  return b;
}

/**
 * BR-18-25 activation of a new booking or an accepted offer: PENDING_APPROVAL (module 14 request; an auto-approval runs `onApproved` inside the
 * call, so the row is re-read), HELD/PAYMENT, or CONFIRMED (CHARGE_TO_UNIT fee invoice and, for an admin flat booking, the deposit request).
 */
export async function activateBooking(
  ctx: Ctx,
  b: Booking,
  o: {
    rules: RulesConfig;
    isAdmin: boolean;
    amenityName: string;
    unitLabel: string | null;
    ownerName?: string | null;
    settings?: AmenitySettings;
  },
  t: Transaction,
): Promise<Booking> {
  const s = o.settings ?? (await amenitySettings(b.societyId));
  const at = now();
  const due = dueNowPaise(b.paymentMode, Number(b.feePaise), Number(b.depositPaise));
  const target = activationTarget({
    requiresApproval: o.rules.requiresApproval,
    isAdmin: o.isAdmin,
    dueNowPaise: due,
  });
  if (target === 'PENDING_APPROVAL') {
    await saveBooking(ctx, b, { status: 'PENDING_APPROVAL', holdReason: null, holdExpiresAt: null }, t);
    const req = await approvalRequest(
      ctx,
      {
        type: APPROVAL_TYPE,
        entityType: ENTITY.booking,
        entityId: b.id,
        title: `${o.amenityName} for ${o.unitLabel ?? 'the society'}`.slice(0, 200),
        amountPaise: Number(b.feePaise),
        ...(b.unitId ? { unitId: b.unitId } : {}),
        categoryKey: approvalCategoryKey(b.amenityId),
        payload: {
          amenityName: o.amenityName,
          unitLabel: o.unitLabel ?? '',
          ownerName: o.ownerName ?? null,
          localDate: b.localDate,
          slotLabel: b.slotLabel,
          purpose: b.purpose ?? null,
          feePaise: Number(b.feePaise),
        },
        expiresAt: approvalExpiresAt(at, s.approvalHoldHours, b.startAt),
      },
      t,
    );
    await Booking.update({ approvalRequestId: req.id }, { where: { id: b.id }, transaction: t });
    await b.reload({ transaction: t });
    if (b.status === 'PENDING_APPROVAL')
      notifyBooking(t, NOTIFY.pendingApproval, b, { amenityName: o.amenityName, unitLabel: o.unitLabel });
    return b;
  }
  if (target === 'HELD') {
    await saveBooking(
      ctx,
      b,
      { status: 'HELD', holdReason: 'PAYMENT', holdExpiresAt: paymentHoldUntil(at, s.paymentHoldMinutes) },
      t,
    );
    return b;
  }
  if (b.paymentMode === 'CHARGE_TO_UNIT') await chargeFeeToUnit(ctx, b, s, t);
  if (o.isAdmin && b.bookedFor === 'UNIT')
    await requestBookingDeposit(
      ctx,
      b,
      o.amenityName,
      t,
      addDaysYmd(todayIn(at, tzOf(ctx)), s.chargeDueDays),
    );
  return confirmBooking(ctx, b, t, { paid: false });
}

/** Statuses after which a booking holds no slot. */
export const isFinal = (s: BookingStatus): boolean =>
  ['COMPLETED', 'CANCELLED', 'NO_SHOW', 'REJECTED', 'EXPIRED'].includes(s);

/** Minutes left on a hold (for the 8.9 message). */
export const minutesLeft = (until: Date | null | undefined): number =>
  until ? Math.max(1, Math.ceil((until.getTime() - now().getTime()) / MIN)) : 0;

/** 8.9 response message by resulting status. */
export function writeMessage(b: Booking): string {
  if (b.status === 'HELD' && b.holdReason === 'PAYMENT')
    return `Booking held. Complete payment within ${minutesLeft(b.holdExpiresAt)} minutes.`;
  if (b.status === 'HELD' && b.holdReason === 'OFFER') return 'Waitlist offer held';
  if (b.status === 'PENDING_APPROVAL') return 'Sent for approval';
  if (b.status === 'WAITLISTED') return 'Added to the waitlist';
  if (b.status === 'CONFIRMED') return 'Booking confirmed';
  return 'OK';
}

export { societyIdOf };
