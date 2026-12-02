import type { Transaction } from 'sequelize';
import { Booking, Unit, sequelize } from '../../models';
import { now } from '../../lib/clock';
import { logger } from '../../lib/logger';
import {
  AppError,
  ForbiddenError,
  NotFoundError,
  UnprocessableError,
  ValidationError,
} from '../../utils/errors';
import { nextNumber } from '../../utils/numberSequences';
import type { Ctx } from '../../types/context';
import { residents } from '../residents/residents.public';
import { entitlements } from '../subscriptions/subscriptions.public';
import {
  AUDIT,
  ENT,
  ENTITY,
  ERR,
  MODULE_NO,
  NUMBER_SERIES,
  PERM,
  QUOTE_PROBLEM_CODES,
  type BookedFor,
  type BookerRelation,
} from './amenities.constants';
import { bookingDto } from './amenities.dto';
import { lifecycle } from './amenities.lifecycle';
import {
  activateBooking,
  afterBookingWrite,
  chargeFeeToUnit,
  factsOf,
  lockUnitRow,
  lockUnitThenBooking,
  requestBookingDeposit,
  saveBooking,
  writeMessage,
} from './amenities.lifecycle.core';
import { amenityPorts } from './amenities.ports';
import {
  assertDues,
  assertEligible,
  assertFree,
  assertGuest,
  assertHeadcount,
  assertOfferOpen,
  assertPayable,
  assertWaitlistRoom,
  assertWindow,
  blackedOut,
  blackoutHit,
  bookingPaymentMode,
  checkLimits,
  computePrice,
  duesCheckApplies,
  gstEstimate,
  holidayHit,
  isExclusiveSlotDup,
  isQuoteProblem,
  orderExpiryMinutes,
  priceSnapshot,
  resolveTimes,
  slotTaken,
} from './amenities.rules';
import {
  amenityConfigOf,
  amenityNotFound,
  amenitySettings,
  amenityTx,
  applyGstOn,
  auditAmenities,
  blackoutsOf,
  bookingNotFound,
  holidaySet,
  limitCounts,
  loadAmenity,
  lockAmenity,
  lockBooking,
  occupancyOf,
  rulesConfigOf,
  snapshot,
  societyIdOf,
  tzOf,
  waitlistedCount,
} from './amenities.shared';
import { todayIn } from './amenities.time';
import type {
  AmenityConfig,
  AmenitySettings,
  BookerFacts,
  BookingDto,
  BookingWriteResult,
  CheckoutDto,
  LimitsView,
  PriceResult,
  QuoteDto,
  QuoteProblem,
  ResolvedTimes,
  RulesConfig,
} from './amenities.types';
import type { AcceptOfferBody, CancelAdminBody, CancelMeBody } from './amenities.booking.validation';
import type { Amenity } from '../../models';

/**
 * Part 18.2 services: quote (8.8), create (8.9, section 6.4), pay (8.12, BR-18-27 `ensureCheckout`), accept-offer (8.13, BR-18-44) and cancel
 * (8.14). Services take `ctx`; occupancy writes run in `amenityTx` with the amenity lock first (BR-18-20), then unit, then booking (BR-18-24).
 */
export type BookingKind = 'RESIDENT' | 'ADMIN';
export interface BookingInput {
  amenityId: number;
  unitId?: number;
  bookedFor?: BookedFor;
  date: string;
  startTime?: string;
  endTime?: string;
  nights?: number;
  headcount: number;
  isForGuests?: boolean;
  purpose?: string;
  overrideRules?: boolean;
  overrideReason?: string;
  joinWaitlist?: boolean;
}

interface Prepared {
  societyId: number;
  tz: string;
  kind: BookingKind;
  amenity: Amenity;
  cfg: AmenityConfig;
  rules: RulesConfig;
  settings: AmenitySettings;
  bookedFor: BookedFor;
  unit: { id: number; label: string } | null;
  facts: BookerFacts;
  override: boolean;
  waitlistAllowed: boolean;
  duesFeatureOn: boolean;
}

const problemOf = (e: AppError): QuoteProblem => {
  const first = e.errors?.[0];
  const details = first ? { ...first } : {};
  return { code: e.code, message: e.message, details };
};

// ------------------------------------------------------------------ loading (404, 403 before any rule)
async function prepare(ctx: Ctx, input: BookingInput, kind: BookingKind): Promise<Prepared> {
  const societyId = societyIdOf(ctx);
  const isAdmin = kind === 'ADMIN';
  const bookedFor: BookedFor = isAdmin ? (input.bookedFor ?? 'UNIT') : 'UNIT';
  const { amenity, rules } = await loadAmenity(societyId, input.amenityId, { activeOnly: !isAdmin });
  let unit: Prepared['unit'] = null;
  if (bookedFor === 'UNIT') {
    const unitId = Number(input.unitId);
    if (!isAdmin && !(ctx.unitIds ?? []).includes(unitId))
      throw new NotFoundError(ERR.unitNotFound, 'Flat not found');
    const u = await Unit.findOne({
      where: { id: unitId, societyId, status: 'ACTIVE' },
      attributes: ['id', 'label'],
    });
    if (!u) throw new NotFoundError(ERR.unitNotFound, 'Flat not found');
    unit = { id: u.id!, label: u.label };
  }
  const override = isAdmin && Boolean(input.overrideRules);
  if (override && !ctx.permissions?.has(PERM.bookingsApprove))
    throw new ForbiddenError(ERR.permissionDenied, 'Only an approver can override the booking rules');
  let relation: BookerRelation | null = isAdmin ? 'STAFF' : null;
  let occupancy: string | null = null;
  if (!isAdmin && unit) {
    relation =
      ctx.unitLinks?.find(l => l.unitId === unit!.id)?.relation ??
      (ctx.user
        ? (await residents.getActiveUnitLinks(societyId, ctx.user.id)).find(l => l.unitId === unit!.id)
            ?.relation
        : null) ??
      null;
    occupancy = (await residents.occupancyOf(societyId, [unit.id])).get(unit.id) ?? null;
  }
  const settings = await amenitySettings(societyId);
  const r = rulesConfigOf(rules);
  const waitlistOn = await entitlements.isFeatureOn(societyId, ENT.waitlist as never);
  return {
    societyId,
    tz: tzOf(ctx),
    kind,
    amenity,
    cfg: amenityConfigOf(amenity),
    rules: r,
    settings,
    bookedFor,
    unit,
    facts: { bookedFor, relation, occupancy, isAdmin, overrideRules: override },
    override,
    waitlistAllowed: !isAdmin && r.waitlistEnabled && settings.maxWaitlistPerUnit > 0 && waitlistOn,
    duesFeatureOn: await entitlements.isFeatureOn(societyId, ENT.duesBlock as never),
  };
}

// ------------------------------------------------------------------ the checks of section 5.2 … 5.7 (shared by quote and create)
interface Evaluated {
  times: ResolvedTimes | null;
  price: PriceResult | null;
  limits: LimitsView;
  occupancyError: AppError | null;
  duesOverridden: number | null;
}
/**
 * Runs every rule in the order of 6.4. With `problems` (the quote) a rule failure of `QUOTE_PROBLEM_CODES` is collected instead of thrown;
 * occupancy (BR-18-21/22) is returned, not thrown, so create can turn it into a waitlist entry (BR-18-42). `t` is the amenity-lock transaction
 * on create and undefined on the quote.
 */
async function evaluate(
  p: Prepared,
  input: BookingInput,
  o: { t?: Transaction; problems?: QuoteProblem[]; holidays?: Set<string> },
): Promise<Evaluated> {
  const at = now();
  const run = async (fn: () => unknown): Promise<boolean> => {
    try {
      await fn();
      return true;
    } catch (e) {
      if (o.problems && isQuoteProblem(e, QUOTE_PROBLEM_CODES)) {
        o.problems.push(problemOf(e));
        return false;
      }
      throw e;
    }
  };
  const r = p.rules;
  if (p.kind === 'ADMIN' && p.amenity.status !== 'ACTIVE')
    await run(() => {
      throw new UnprocessableError(ERR.amenityInactive, 'This amenity is inactive');
    });
  let times: ResolvedTimes | null = null;
  await run(() => {
    times = resolveTimes(
      p.cfg,
      { date: input.date, startTime: input.startTime, endTime: input.endTime, nights: input.nights },
      p.tz,
    );
  });
  await run(() => assertHeadcount(input.headcount, p.cfg, r));
  if (p.bookedFor === 'UNIT') await run(() => assertGuest(r, Boolean(input.isForGuests)));
  if (p.kind === 'RESIDENT') await run(() => assertEligible(r, p.facts));
  const out: Evaluated = {
    times,
    price: null,
    limits: { week: null, month: null, active: null },
    occupancyError: null,
    duesOverridden: null,
  };
  if (!times) {
    if (p.unit) {
      const used = await limitCounts(p.societyId, p.amenity.id, p.unit.id, input.date, at, o.t);
      out.limits = checkLimits(r, used, true);
    }
    return out;
  }
  const tm = times as ResolvedTimes;
  await run(() => assertWindow(tm.startAt, tm.localDate, r, at, p.tz, p.override));
  // BR-18-13 closures
  const spans = await blackoutsOf(p.societyId, p.amenity.id, tm.startAt, tm.endAt, o.t);
  // read before the lock on create (`o.holidays`): inside the lock every query must use `t`, or a burst of waiting transactions holding every
  // pool connection would starve the lock holder (BR-18-20 under load)
  const holidays =
    o.holidays ?? (await holidaySet(p.societyId, tm.unitDates[0]!, tm.unitDates[tm.unitDates.length - 1]!));
  await run(() => {
    const hit = blackoutHit(spans, p.amenity.id, tm.startAt, tm.endAt);
    if (hit) throw blackedOut(hit);
    if (holidayHit(r.closedOnHolidays, tm.unitDates, holidays)) throw blackedOut('HOLIDAY');
  });
  // BR-18-16 limits (the view is shown on the quote even when it refuses)
  if (p.unit) {
    const used = await limitCounts(p.societyId, p.amenity.id, p.unit.id, tm.localDate, at, o.t);
    out.limits = checkLimits(r, used, true);
    await run(() => checkLimits(r, used, p.override));
  }
  // BR-18-31 dues
  const duesBase = {
    enabled: p.settings.duesBlockEnabled && p.duesFeatureOn,
    exempt: r.duesBlockExempt,
    bookedFor: p.bookedFor,
  };
  if (p.unit && duesCheckApplies({ ...duesBase, override: false })) {
    const balance = await amenityPorts().money.ledgerBalance(p.societyId, p.unit.id, o.t);
    if (p.override) {
      if (balance > p.settings.duesBlockAbovePaise) out.duesOverridden = balance;
    } else await run(() => assertDues(balance, p.settings.duesBlockAbovePaise));
  }
  // BR-18-21 / BR-18-22 occupancy
  const occ = await occupancyOf(p.societyId, p.amenity.id, tm.startAt, tm.blockEndAt, o.t);
  try {
    assertFree(p.cfg.bookingMode, occ, tm, input.headcount, p.cfg.capacity, p.waitlistAllowed);
  } catch (e) {
    if (!(e instanceof AppError)) throw e;
    out.occupancyError = e;
    if (o.problems) o.problems.push(problemOf(e));
  }
  // BR-18-18 price (holidays of every charged unit)
  out.price = computePrice(p.cfg, r, tm, {
    isForGuests: Boolean(input.isForGuests),
    headcount: input.headcount,
    bookedFor: p.bookedFor,
    holidays,
  });
  return out;
}

// ------------------------------------------------------------------ 8.8 quote
export async function quoteBooking(ctx: Ctx, input: BookingInput, kind: BookingKind): Promise<QuoteDto> {
  const p = await prepare(ctx, input, kind);
  const problems: QuoteProblem[] = [];
  const ev = await evaluate(p, input, { problems });
  const r = p.rules;
  const isAdmin = kind === 'ADMIN';
  const fee = ev.price?.feePaise ?? 0;
  const gst = gstEstimate(fee, await applyGstOn(p.societyId));
  const deposit = p.bookedFor === 'SOCIETY' ? 0 : r.depositPaise;
  const times = ev.times as ResolvedTimes | null;
  return {
    available: problems.length === 0,
    amenityId: p.amenity.id,
    localDate: times?.localDate ?? null,
    slotLabel: times?.slotLabel ?? null,
    startAt: times?.startAt.toISOString() ?? null,
    endAt: times?.endAt.toISOString() ?? null,
    rateType: ev.price?.rateType ?? (input.isForGuests ? 'GUEST' : 'MEMBER'),
    ratePaise: ev.price?.ratePaise ?? (input.isForGuests ? r.guestRatePaise : r.memberRatePaise),
    baseFeePaise: ev.price?.baseFeePaise ?? 0,
    surchargePaise: ev.price?.surchargePaise ?? 0,
    feePaise: fee,
    gstEstimatePaise: gst,
    depositPaise: deposit,
    estimatedTotalPaise: fee + gst + deposit,
    paymentMode: bookingPaymentMode(r.paymentMode, { isAdmin, bookedFor: p.bookedFor }),
    requiresApproval: r.requiresApproval && !isAdmin,
    limits: ev.limits,
    cancellationTiers: r.cancellationTiers,
    cancelCutoffMinutes: r.cancelCutoffMinutes,
    termsText: r.termsText,
    problems,
  };
}

// ------------------------------------------------------------------ 8.9 create (section 6.4)
export async function createBooking(
  ctx: Ctx,
  input: BookingInput,
  kind: BookingKind,
): Promise<{ data: BookingWriteResult<BookingDto>; message: string }> {
  const p = await prepare(ctx, input, kind);
  const r = p.rules;
  if (input.joinWaitlist && !p.waitlistAllowed)
    throw new UnprocessableError(ERR.waitlistDisabled, 'This amenity has no waitlist', [
      { field: 'joinWaitlist', message: 'Off' },
    ]);
  if (kind === 'RESIDENT' && r.requiresApproval && !input.purpose)
    throw new ValidationError([
      { field: 'purpose', message: 'Tell the committee what the booking is for (3 to 200 characters)' },
    ]);
  const userId = ctx.user?.id;
  if (!userId) throw new ForbiddenError(ERR.permissionDenied, 'Sign in to book');
  let freeInstead = false;
  let created: Booking;
  // reads that do not take `t` happen before the amenity lock (see `evaluate`)
  let holidays: Set<string> | undefined;
  try {
    const tm = resolveTimes(
      p.cfg,
      { date: input.date, startTime: input.startTime, endTime: input.endTime, nights: input.nights },
      p.tz,
    );
    holidays = await holidaySet(p.societyId, tm.unitDates[0]!, tm.unitDates[tm.unitDates.length - 1]!);
  } catch {
    holidays = undefined; // the same error is thrown by `evaluate`
  }
  const applyGst = await applyGstOn(p.societyId);
  try {
    created = await amenityTx(async t => {
      const lock = await lockAmenity(p.societyId, p.amenity.id, t);
      if (lock.status !== 'ACTIVE') {
        if (kind === 'RESIDENT') throw amenityNotFound();
        throw new UnprocessableError(ERR.amenityInactive, 'This amenity is inactive');
      }
      const ev = await evaluate(p, input, { t, holidays: holidays ?? new Set() });
      const times = ev.times as ResolvedTimes;
      let waitlisted = false;
      if (ev.occupancyError) {
        if (!input.joinWaitlist || !p.waitlistAllowed) throw ev.occupancyError;
        assertWaitlistRoom(await waitlistedCount(p.societyId, p.unit!.id, t), p.settings.maxWaitlistPerUnit);
        waitlisted = true;
      } else if (input.joinWaitlist) freeInstead = true;
      const price = ev.price!;
      const isAdmin = kind === 'ADMIN';
      const paymentMode = bookingPaymentMode(r.paymentMode, { isAdmin, bookedFor: p.bookedFor });
      const gst = gstEstimate(price.feePaise, applyGst);
      const at = now();
      const b = await Booking.create(
        {
          societyId: p.societyId,
          bookingNo: await nextNumber(p.societyId, NUMBER_SERIES, { transaction: t }),
          amenityId: p.amenity.id,
          bookedFor: p.bookedFor,
          unitId: p.unit?.id ?? null,
          bookedByUserId: userId,
          bookerRelation: p.facts.relation ?? 'STAFF',
          isAdminBooking: isAdmin,
          rulesOverridden: p.override,
          overrideReason: p.override ? (input.overrideReason ?? null) : null,
          isForGuests: Boolean(input.isForGuests),
          purpose: input.purpose ?? null,
          headcount: input.headcount,
          localDate: times.localDate,
          startAt: times.startAt,
          endAt: times.endAt,
          blockEndAt: times.blockEndAt,
          nights: times.nights,
          slotLabel: times.slotLabel,
          isExclusive: p.cfg.bookingMode === 'EXCLUSIVE',
          // a placeholder active status; activation (BR-18-25) moves it in this transaction
          status: waitlisted ? 'WAITLISTED' : 'PENDING_APPROVAL',
          waitlistedAt: waitlisted ? at : null,
          pricingModel: r.pricingModel,
          rateType: price.rateType,
          ratePaise: price.ratePaise,
          baseFeePaise: price.baseFeePaise,
          surchargePaise: price.surchargePaise,
          feePaise: price.feePaise,
          depositPaise: p.bookedFor === 'SOCIETY' ? 0 : r.depositPaise,
          paymentMode,
          priceSnapshot: priceSnapshot(price, r, gst),
          createdBy: userId,
          updatedBy: userId,
        },
        { transaction: t },
      );
      const facts = { amenityName: p.amenity.name, unitLabel: p.unit?.label ?? null };
      if (!waitlisted)
        await activateBooking(
          ctx,
          b,
          { rules: r, isAdmin, ...facts, ownerName: ctx.user?.name ?? null, settings: p.settings },
          t,
        );
      await auditAmenities(ctx, t, {
        action: AUDIT.bookingCreated,
        entityType: ENTITY.booking,
        entityId: b.id,
        entityLabel: b.bookingNo,
        after: snapshot(b),
        reason: p.override ? (input.overrideReason ?? null) : null,
      });
      if (waitlisted)
        await auditAmenities(ctx, t, {
          action: AUDIT.bookingWaitlisted,
          entityType: ENTITY.booking,
          entityId: b.id,
          entityLabel: b.bookingNo,
          after: { status: 'WAITLISTED', waitlistedAt: at.toISOString() },
        });
      if (ev.duesOverridden !== null)
        await auditAmenities(ctx, t, {
          action: AUDIT.duesOverridden,
          entityType: ENTITY.booking,
          entityId: b.id,
          entityLabel: b.bookingNo,
          after: { balancePaise: ev.duesOverridden, thresholdPaise: p.settings.duesBlockAbovePaise },
          reason: input.overrideReason ?? null,
        });
      afterBookingWrite(ctx, t, b, !waitlisted);
      return b;
    });
  } catch (e) {
    if (isExclusiveSlotDup(e)) throw slotTaken(p.waitlistAllowed);
    throw e;
  }
  const result =
    created.status === 'HELD' && created.holdReason === 'PAYMENT'
      ? await ensureCheckout(ctx, created.id)
      : { booking: await bookingDto(p.societyId, created), checkout: null, paymentError: null };
  const msg = writeMessage(await reloadOr(created));
  return { data: result, message: freeInstead ? `The slot is free, so it was booked. ${msg}` : msg };
}
const reloadOr = async (b: Booking): Promise<Booking> => (await Booking.findByPk(b.id)) ?? b;

// ------------------------------------------------------------------ BR-18-27 checkout
/**
 * BR-18-27: transaction 1 locks unit → booking, checks HELD/PAYMENT before its hold, creates the fee invoice and the deposit if missing; outside
 * it `payments.createOrder` (dedupe `booking:<id>`, so a repeat returns the same order); transaction 2 stores `paymentOrderId`. A module 12
 * error leaves the booking HELD with `checkout: null` and `paymentError`.
 */
export async function ensureCheckout(ctx: Ctx, bookingId: number): Promise<BookingWriteResult<BookingDto>> {
  const societyId = societyIdOf(ctx);
  const s = await amenitySettings(societyId);
  const b = await sequelize.transaction(async t => {
    const row = await lockUnitThenBooking(societyId, bookingId, t);
    assertPayable(row.status, row.holdReason ?? null, row.holdExpiresAt ?? null, now());
    const fresh = !row.chargeInvoiceId && !row.depositId;
    const needs =
      (Number(row.feePaise) > 0 && !row.chargeInvoiceId) || (Number(row.depositPaise) > 0 && !row.depositId);
    if (needs) {
      const f = await factsOf(row, t);
      const today = todayIn(now(), tzOf(ctx));
      await chargeFeeToUnit(ctx, row, s, t, today);
      await requestBookingDeposit(ctx, row, f.amenityName, t, today);
      await saveBooking(ctx, row, {}, t);
    }
    if (fresh && needs)
      await auditAmenities(ctx, t, {
        action: AUDIT.checkoutStarted,
        entityType: ENTITY.booking,
        entityId: row.id,
        entityLabel: row.bookingNo,
        after: {
          chargeInvoiceId: row.chargeInvoiceId,
          chargeTotalPaise: Number(row.chargeTotalPaise),
          depositId: row.depositId,
          depositInvoiceId: row.depositInvoiceId,
        },
      });
    return row;
  });
  const invoiceIds = [b.chargeInvoiceId, b.depositInvoiceId].filter((x): x is number => !!x).map(Number);
  let order: Awaited<ReturnType<ReturnType<typeof amenityPorts>['money']['createOrder']>>;
  try {
    order = await amenityPorts().money.createOrder(ctx, {
      unitId: b.unitId!,
      invoiceIds,
      sourceModule: MODULE_NO,
      refType: ENTITY.booking,
      refId: b.id,
      dedupeKey: `booking:${b.id}`,
      expiresInMinutes: orderExpiryMinutes(b.holdExpiresAt!, now()),
    });
  } catch (e) {
    if (!(e instanceof AppError)) logger.error({ err: e, bookingId: b.id }, 'amenities createOrder failed');
    const err = e instanceof AppError ? e : null;
    return {
      booking: await bookingDto(societyId, b),
      checkout: null,
      paymentError: {
        code: err?.code ?? 'INTERNAL_ERROR',
        message:
          err?.code === ERR.gatewayNotConfigured
            ? 'Online payment is not available. Contact the office.'
            : (err?.message ?? 'Online payment could not be started'),
      },
    };
  }
  const stored = await sequelize.transaction(async t => {
    if (order.status === 'PAID') return lifecycle.syncPayment(ctx, b.id, t);
    const row = await lockBooking(societyId, b.id, t);
    if (Number(row.paymentOrderId) !== Number(order.orderId)) {
      await saveBooking(ctx, row, { paymentOrderId: order.orderId }, t);
      afterBookingWrite(ctx, t, row, false);
    }
    return row;
  });
  const checkout: CheckoutDto | null =
    stored.status === 'HELD' && order.checkout
      ? {
          orderId: Number(order.orderId),
          grossAmountPaise: Number(order.grossAmountPaise),
          expiresAt: new Date(order.expiresAt).toISOString(),
          gateway: order.checkout as unknown as Record<string, unknown>,
        }
      : null;
  return { booking: await bookingDto(societyId, stored), checkout, paymentError: null };
}

/** A booking of one of the caller's flats (`/me` routes): 404 `BOOKING_NOT_FOUND` otherwise (8.11). */
async function myBooking(ctx: Ctx, id: number): Promise<Booking> {
  const b = await Booking.findOne({ where: { id, societyId: societyIdOf(ctx) } });
  if (!b || !b.unitId || !(ctx.unitIds ?? []).includes(b.unitId)) throw bookingNotFound();
  return b;
}

// ------------------------------------------------------------------ 8.12 pay
export async function payBooking(
  ctx: Ctx,
  id: number,
): Promise<{ data: BookingWriteResult<BookingDto>; message: string }> {
  await myBooking(ctx, id);
  const synced = await sequelize.transaction(t => lifecycle.syncPayment(ctx, id, t));
  if (synced.status === 'CONFIRMED' && synced.paidAt)
    return {
      data: { booking: await bookingDto(synced.societyId, synced), checkout: null, paymentError: null },
      message: 'Booking confirmed',
    };
  const data = await ensureCheckout(ctx, id);
  const b = await reloadOr(synced);
  return { data, message: writeMessage(b) };
}

// ------------------------------------------------------------------ 8.13 accept-offer (BR-18-44)
export async function acceptOffer(
  ctx: Ctx,
  id: number,
  body: AcceptOfferBody,
): Promise<{ data: BookingWriteResult<BookingDto>; message: string }> {
  const pre = await myBooking(ctx, id);
  const societyId = pre.societyId;
  const b = await amenityTx(async t => {
    await lockAmenity(societyId, pre.amenityId, t);
    await lockUnitRow(societyId, pre.unitId, t);
    const row = await lockBooking(societyId, id, t, body.version);
    assertOfferOpen(row.status, row.holdReason ?? null, row.holdExpiresAt ?? null, now());
    const { amenity, rules } = await loadAmenity(societyId, row.amenityId, { t });
    const r = rulesConfigOf(rules);
    if (r.requiresApproval && !row.purpose && !body.purpose)
      throw new ValidationError([
        { field: 'purpose', message: 'Tell the committee what the booking is for (3 to 200 characters)' },
      ]);
    if (body.purpose && !row.purpose) await row.update({ purpose: body.purpose }, { transaction: t });
    const s = await amenitySettings(societyId);
    const used = await limitCounts(societyId, row.amenityId, row.unitId!, row.localDate, now(), t, row.id);
    checkLimits(r, used, Boolean(row.rulesOverridden));
    if (
      duesCheckApplies({
        enabled: s.duesBlockEnabled && (await entitlements.isFeatureOn(societyId, ENT.duesBlock as never)),
        exempt: r.duesBlockExempt,
        bookedFor: row.bookedFor,
        override: Boolean(row.rulesOverridden),
      })
    )
      assertDues(await amenityPorts().money.ledgerBalance(societyId, row.unitId!, t), s.duesBlockAbovePaise);
    const before = snapshot(row);
    const f = await factsOf(row, t);
    await activateBooking(
      ctx,
      row,
      {
        rules: r,
        isAdmin: false,
        amenityName: amenity.name,
        unitLabel: f.unitLabel,
        ownerName: ctx.user?.name ?? null,
      },
      t,
    );
    await auditAmenities(ctx, t, {
      action: AUDIT.offerAccepted,
      entityType: ENTITY.booking,
      entityId: row.id,
      entityLabel: row.bookingNo,
      before,
      after: snapshot(row),
    });
    afterBookingWrite(ctx, t, row, false);
    return row;
  });
  const data =
    b.status === 'HELD' && b.holdReason === 'PAYMENT'
      ? await ensureCheckout(ctx, b.id)
      : { booking: await bookingDto(societyId, b), checkout: null, paymentError: null };
  return { data, message: writeMessage(await reloadOr(b)) };
}

// ------------------------------------------------------------------ 8.14 cancel
export interface CancelResponse {
  id: number;
  status: string;
  refundPct: string;
  creditedPaise: number;
  depositStatus: string;
  depositNote: string | null;
  version: number;
}
async function cancelWith(
  ctx: Ctx,
  id: number,
  input: Parameters<typeof lifecycle.cancelBooking>[2],
): Promise<CancelResponse> {
  const r = await sequelize.transaction(t => lifecycle.cancelBooking(ctx, id, input, t));
  return {
    id: r.booking.id,
    status: r.booking.status,
    refundPct: r.refundPct,
    creditedPaise: r.creditedPaise,
    depositStatus: r.booking.depositStatus,
    depositNote: r.depositNote,
    version: r.booking.version,
  };
}
export async function cancelMine(ctx: Ctx, id: number, body: CancelMeBody): Promise<CancelResponse> {
  await myBooking(ctx, id);
  return cancelWith(ctx, id, { source: 'RESIDENT', reason: body.reason ?? null, version: body.version });
}
export async function cancelAsAdmin(ctx: Ctx, id: number, body: CancelAdminBody): Promise<CancelResponse> {
  return cancelWith(ctx, id, {
    source: 'ADMIN',
    reason: body.reason,
    refundMode: body.refundMode,
    version: body.version,
  });
}
