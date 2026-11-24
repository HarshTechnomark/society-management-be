import { AppError, ConflictError, NotFoundError, UnprocessableError } from '../../utils/errors';
import {
  ERR,
  HANDOVER_CHECKLIST_KEYS,
  LIMITS,
  MOBILE_REQUIRED_TYPES,
  PHOTO_REQUIRED_TYPES,
  WEEKDAYS,
  type AdmitMode,
  type ApprovalMode,
  type Destination,
  type EntryStatus,
  type RoundStatus,
  type ScanInvalidReason,
  type VisitorType,
  type Weekday,
} from './gate.constants';
import type { GuardPin, PassCheck, PassFacts, PatrolPlan, ScanFacts } from './gate.types';

/**
 * PURE business rules of section 5 (no database, no clock: every function takes `now`). Society time is Asia/Kolkata everywhere in the code
 * base (UTC+05:30, no daylight saving), so local dates and times are computed with a fixed offset.
 */
const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
export const IST_OFFSET_MS = 5.5 * HOUR;

// ------------------------------------------------------------------ society local time helpers
/** `YYYY-MM-DD` in society time. */
export const localDate = (d: Date): string =>
  new Date(d.getTime() + IST_OFFSET_MS).toISOString().slice(0, 10);
/** Minutes since local midnight. */
export const localMinutes = (d: Date): number => {
  const x = new Date(d.getTime() + IST_OFFSET_MS);
  return x.getUTCHours() * 60 + x.getUTCMinutes() + x.getUTCSeconds() / 60;
};
/** ISO weekday of the local date: 1 = Monday … 7 = Sunday. */
export const localWeekday = (d: Date): number => {
  const w = new Date(d.getTime() + IST_OFFSET_MS).getUTCDay();
  return w === 0 ? 7 : w;
};
/** The UTC instant of `YYYY-MM-DD` + `HH:MM[:SS]` society time. */
export function localToUtc(date: string, time: string): Date {
  const [h, m, s] = time.split(':').map(Number);
  return new Date(
    Date.parse(`${date}T00:00:00.000Z`) + ((h ?? 0) * 60 + (m ?? 0)) * MIN + (s ?? 0) * 1000 - IST_OFFSET_MS,
  );
}
export const addDaysToDate = (date: string, n: number): string =>
  new Date(Date.parse(`${date}T00:00:00.000Z`) + n * DAY).toISOString().slice(0, 10);
const hhmmToMinutes = (t: string): number => {
  const [h, m] = t.split(':').map(Number);
  return (h ?? 0) * 60 + (m ?? 0);
};

// ------------------------------------------------------------------ society time as text (notifications)
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
/** `HH:MM[:SS]` → `6:00 pm`. */
export function clockText(time: string): string {
  const mins = hhmmToMinutes(time);
  const h = Math.floor(mins / 60) % 24;
  return `${h % 12 || 12}:${String(mins % 60).padStart(2, '0')} ${h < 12 ? 'am' : 'pm'}`;
}
/** `YYYY-MM-DD` → `24 Nov`. */
export const dayText = (date: string): string =>
  `${Number(date.slice(8, 10))} ${MONTHS[Number(date.slice(5, 7)) - 1]}`;
/** An instant in society time: `24 Nov 6:00 pm`. */
export function istDateTimeText(d: Date): string {
  const x = new Date(d.getTime() + IST_OFFSET_MS).toISOString();
  return `${dayText(x.slice(0, 10))} ${clockText(x.slice(11, 16))}`;
}
/**
 * The validity of a pass as short society-time text for the visitor's SMS and WhatsApp: `24 Nov 6:00 pm to 11:00 pm` (one day),
 * `24 Nov 6:00 pm to 25 Nov 2:00 am`, or for a recurring pass `24 Nov to 30 Nov, 9:00 am to 6:00 pm`.
 */
export function passValidText(p: {
  validFrom?: Date | null;
  validUntil?: Date | null;
  startDate?: string | null;
  endDate?: string | null;
  windowStart?: string | null;
  windowEnd?: string | null;
}): string {
  if (p.validFrom && p.validUntil) {
    const from = istDateTimeText(p.validFrom);
    const sameDay = localDate(p.validFrom) === localDate(p.validUntil);
    const until = new Date(p.validUntil.getTime() + IST_OFFSET_MS).toISOString();
    return `${from} to ${sameDay ? clockText(until.slice(11, 16)) : istDateTimeText(p.validUntil)}`;
  }
  const days =
    p.startDate && p.endDate && p.startDate !== p.endDate
      ? `${dayText(p.startDate)} to ${dayText(p.endDate)}`
      : p.startDate
        ? dayText(p.startDate)
        : '';
  const window =
    p.windowStart && p.windowEnd ? `${clockText(p.windowStart)} to ${clockText(p.windowEnd)}` : '';
  return [days, window].filter(Boolean).join(', ');
}

// ------------------------------------------------------------------ weekdays bitmask (7.2)
/** `['MON','WED','FRI']` → 21 (Mon=1 … Sun=64). */
export const daysToMask = (days: readonly Weekday[]): number =>
  [...new Set(days)].reduce((m, d) => m | (1 << WEEKDAYS.indexOf(d)), 0);
export const maskToDays = (mask: number): Weekday[] => WEEKDAYS.filter((_, i) => (mask & (1 << i)) !== 0);
/** Whether the ISO weekday (1 = Monday) is set in the mask. */
export const maskHasWeekday = (mask: number, isoWeekday: number): boolean =>
  (mask & (1 << (isoWeekday - 1))) !== 0;

// ------------------------------------------------------------------ BR-17-14, BR-17-17, BR-17-24
export const mobileRequiredFor = (t: VisitorType): boolean => MOBILE_REQUIRED_TYPES.includes(t);
export const photoRequiredFor = (t: VisitorType, capturePhoto: boolean, offline: boolean): boolean =>
  capturePhoto && !offline && PHOTO_REQUIRED_TYPES.includes(t);

/** BR-17-17: the walk-in status and decision source, or 422. */
export function admitPlan(input: {
  admitMode: AdmitMode;
  destination: Destination;
  approvalMode: ApprovalMode;
  decidedByName?: string | null;
  offline: boolean;
}): { status: EntryStatus; decisionSource: 'GUARD_DISCRETION' | 'PHONE_CALL' | null } {
  const { admitMode, destination } = input;
  if (admitMode === 'REQUEST_APPROVAL') {
    if (destination === 'SOCIETY_OFFICE')
      throw new UnprocessableError(
        ERR.businessRuleFailed,
        'A visit to the society office cannot ask a flat for approval',
        [{ field: 'admitMode', message: 'Use GUARD_DISCRETION or PHONE_APPROVED' }],
      );
    if (input.offline)
      throw new UnprocessableError(
        ERR.offlineApprovalNotPossible,
        'An approval request cannot wait for a resident while offline',
      );
    return { status: 'WAITING', decisionSource: null };
  }
  if (admitMode === 'GUARD_DISCRETION') {
    if (input.approvalMode !== 'GUARD_DISCRETION' && destination !== 'SOCIETY_OFFICE')
      throw new UnprocessableError(
        ERR.guardDiscretionNotAllowed,
        'This society asks residents to approve every visitor',
      );
    return { status: 'INSIDE', decisionSource: 'GUARD_DISCRETION' };
  }
  if (!input.decidedByName || input.decidedByName.trim().length < 2)
    throw new UnprocessableError(ERR.businessRuleFailed, 'Name the resident who approved on the phone', [
      { field: 'decidedByName', message: 'Required for a phone approval' },
    ]);
  return { status: 'INSIDE', decisionSource: 'PHONE_CALL' };
}

/**
 * BR-17-19: a resident decision. `ok` when the entry is WAITING and not expired; `timeout` when it is WAITING but the window passed (the caller sets
 * TIMED_OUT, commits and answers 409 APPROVAL_TIMED_OUT); otherwise 409 VISITOR_ALREADY_DECIDED with the decider's name.
 */
export function residentDecisionCheck(
  entry: { status: EntryStatus; approvalExpiresAt: Date | null; decidedByName: string | null },
  now: Date,
): 'ok' | 'timeout' {
  if (entry.status !== 'WAITING') {
    throw new AppError(
      409,
      ERR.alreadyDecided,
      entry.decidedByName ? `Already decided by ${entry.decidedByName}` : 'This visitor was already decided',
      [{ field: 'status', message: entry.status, decidedByName: entry.decidedByName }],
    );
  }
  if (entry.approvalExpiresAt && now.getTime() >= entry.approvalExpiresAt.getTime()) return 'timeout';
  return 'ok';
}
/** BR-17-20: at most 3 approval requests per entry. */
export function assertResendAllowed(approvalRequestCount: number): void {
  if (approvalRequestCount >= LIMITS.approvalResendMax)
    throw new UnprocessableError(ERR.resendLimit, 'The flat was already asked three times');
}
/** BR-17-22: check-in within 60 minutes of the approval. */
export function assertCheckInWindow(decidedAt: Date | null, now: Date): void {
  if (decidedAt && now.getTime() - decidedAt.getTime() > LIMITS.checkInWindowMinutes * MIN)
    throw new UnprocessableError(ERR.approvalWindowPassed, 'The approval is older than 60 minutes');
}
/** BR-17-22 job: an APPROVED entry not checked in within 60 minutes. */
export const approvedNotArrived = (decidedAt: Date | null, now: Date): boolean =>
  !!decidedAt && now.getTime() - decidedAt.getTime() > LIMITS.checkInWindowMinutes * MIN;
/** BR-17-25: overstay due (overnight entries never; already alerted never). */
export function overstayDue(
  e: {
    checkedInAt: Date | null;
    expectedMinutes: number | null;
    isOvernight: boolean;
    overstayAlertedAt: Date | null;
    visitorType: VisitorType;
  },
  overstayMinutes: Record<VisitorType, number>,
  now: Date,
): boolean {
  if (e.isOvernight || e.overstayAlertedAt || !e.checkedInAt) return false;
  const limit = e.expectedMinutes ?? overstayMinutes[e.visitorType];
  return now.getTime() >= e.checkedInAt.getTime() + limit * MIN;
}
/** BR-17-26: auto exit after `autoExitAfterHours` (overnight entries after 36 hours). */
export function autoExitDue(
  e: { checkedInAt: Date | null; isOvernight: boolean },
  autoExitAfterHours: number,
  now: Date,
): boolean {
  if (!e.checkedInAt) return false;
  const hours = e.isOvernight ? LIMITS.overnightAutoExitHours : autoExitAfterHours;
  return now.getTime() - e.checkedInAt.getTime() >= hours * HOUR;
}
/** BR-17-27: the oldest `from` each audience may ask for. */
export function assertHistoryRange(
  audience: 'GUARD' | 'ADMIN' | 'RESIDENT',
  from: Date | null,
  to: Date | null,
  now: Date,
): void {
  const fail = (msg: string) =>
    new UnprocessableError(ERR.businessRuleFailed, msg, [{ field: 'from', message: msg }]);
  if (audience === 'GUARD' && from && now.getTime() - from.getTime() > LIMITS.guardHistoryDays * DAY)
    throw fail('Guards see the last 7 days only');
  if (audience === 'RESIDENT' && from && now.getTime() - from.getTime() > LIMITS.residentHistoryDays * DAY)
    throw fail('Visits of the last 365 days only');
  if (audience === 'ADMIN' && from && to && to.getTime() - from.getTime() > LIMITS.adminRangeDays * DAY)
    throw fail('A range of at most 92 days');
  if (from && to && to.getTime() < from.getTime()) throw fail('`from` must be before `to`');
}

// ------------------------------------------------------------------ offline metadata (8.2, BR-17-57, BR-17-58)
export interface DeviceTime {
  /** The event time to store (device time unless skewed into the future). */
  at: Date;
  offlineCaptured: boolean;
  clockSkew: boolean;
}
/**
 * `deviceRecordedAt` checks: older than 72 hours → 422 OFFLINE_EVENT_TOO_OLD; more than 5 minutes ahead of the receive time → CLOCK_SKEW (the receive
 * time is used); older than 2 minutes → the entry is `offlineCaptured`.
 */
export function deviceTime(deviceRecordedAt: Date | null | undefined, receivedAt: Date): DeviceTime {
  if (!deviceRecordedAt) return { at: receivedAt, offlineCaptured: false, clockSkew: false };
  const diff = receivedAt.getTime() - deviceRecordedAt.getTime();
  if (diff > LIMITS.offlineMaxHours * HOUR)
    throw new UnprocessableError(ERR.offlineTooOld, 'This offline event is older than 72 hours');
  if (-diff > LIMITS.clockSkewMinutes * MIN)
    return { at: receivedAt, offlineCaptured: false, clockSkew: true };
  return {
    at: deviceRecordedAt,
    offlineCaptured: diff > LIMITS.offlineCapturedAfterMinutes * MIN,
    clockSkew: false,
  };
}

// ------------------------------------------------------------------ passes (BR-17-28, BR-17-31)
/** BR-17-28 window checks; throws 422 PASS_WINDOW_INVALID. `today` is the society date. */
export function assertPassWindow(
  p:
    | { passType: 'ONE_TIME'; validFrom: Date; validUntil: Date; maxEntries: number }
    | {
        passType: 'RECURRING';
        startDate: string;
        endDate: string;
        daysOfWeek: number;
        windowStart: string;
        windowEnd: string;
      },
  now: Date,
  passMaxDays: number,
): void {
  const bad = (field: string, message: string) =>
    new UnprocessableError(ERR.passWindowInvalid, message, [{ field, message }]);
  if (p.passType === 'ONE_TIME') {
    if (p.validFrom.getTime() < now.getTime() - LIMITS.passGraceBeforeNowMinutes * MIN)
      throw bad('validFrom', 'The pass cannot start in the past');
    if (p.validUntil.getTime() <= p.validFrom.getTime())
      throw bad('validUntil', 'The pass must end after it starts');
    if (p.validUntil.getTime() - p.validFrom.getTime() > passMaxDays * DAY)
      throw bad('validUntil', `A one-time pass lasts at most ${passMaxDays} days`);
    if (!Number.isInteger(p.maxEntries) || p.maxEntries < 1 || p.maxEntries > LIMITS.passMaxEntries)
      throw bad('maxEntries', 'Between 1 and 20 entries');
    return;
  }
  const today = localDate(now);
  if (p.startDate < today) throw bad('startDate', 'The pass cannot start before today');
  if (p.endDate < p.startDate) throw bad('endDate', 'The pass must end on or after its start date');
  if (p.endDate > addDaysToDate(p.startDate, LIMITS.recurringMaxDays))
    throw bad('endDate', 'A recurring pass lasts at most 365 days');
  if (p.daysOfWeek < 1 || p.daysOfWeek > 127) throw bad('daysOfWeek', 'Pick at least one day');
  if (hhmmToMinutes(p.windowEnd) <= hhmmToMinutes(p.windowStart))
    throw bad('windowEnd', 'The daily window must end after it starts');
}

/** Expiry instant of a pass (BR-17-30): `validUntil`, or `endDate` 23:59:59 society time. */
export const passExpiry = (p: Pick<PassFacts, 'passType' | 'validUntil' | 'endDate'>): Date =>
  p.passType === 'ONE_TIME' ? p.validUntil! : localToUtc(p.endDate!, '23:59:59');

/** The next allowed window of a recurring pass at or after `now` (searches 8 days); null when none remains. */
export function nextRecurringWindow(
  p: PassFacts,
  now: Date,
  graceMinutes: number,
): { from: Date; until: Date } | null {
  const today = localDate(now);
  for (let i = 0; i <= 7; i++) {
    const day = addDaysToDate(today, i);
    if (day < p.startDate! || day > p.endDate!) continue;
    const wd = localWeekday(localToUtc(day, '12:00'));
    if (!maskHasWeekday(p.daysOfWeek!, wd)) continue;
    if (i === 0 && p.lastUsedDate === day) continue;
    const from = new Date(localToUtc(day, p.windowStart!).getTime() - graceMinutes * MIN);
    const until = localToUtc(day, p.windowEnd!);
    if (until.getTime() >= now.getTime()) return { from, until };
  }
  return null;
}

/** BR-17-31: is the pass valid now? Pure: the caller maps a failure to its HTTP error (`passCheckError`). */
export function passValidNow(p: PassFacts, now: Date, graceMinutes: number): PassCheck {
  if (p.status === 'CANCELLED') return { ok: false, code: 'PASS_CANCELLED' };
  if (p.status === 'EXPIRED') return { ok: false, code: 'PASS_EXPIRED' };
  if (p.status === 'USED') return { ok: false, code: 'PASS_USED', lastUsedAt: p.lastUsedAt };
  if (now.getTime() > passExpiry(p).getTime()) return { ok: false, code: 'PASS_EXPIRED' };
  if (p.passType === 'ONE_TIME') {
    if ((p.entriesUsed ?? 0) >= (p.maxEntries ?? 1))
      return { ok: false, code: 'PASS_USED', lastUsedAt: p.lastUsedAt };
    const from = new Date(p.validFrom!.getTime() - graceMinutes * MIN);
    if (now.getTime() < from.getTime())
      return { ok: false, code: 'PASS_NOT_VALID_NOW', nextWindow: { from, until: p.validUntil! } };
    return { ok: true };
  }
  const today = localDate(now);
  if (today < p.startDate!)
    return { ok: false, code: 'PASS_NOT_VALID_NOW', nextWindow: nextRecurringWindow(p, now, graceMinutes) };
  if (p.lastUsedDate === today) return { ok: false, code: 'PASS_USED', lastUsedAt: p.lastUsedAt };
  const minutes = localMinutes(now);
  const inDay = maskHasWeekday(p.daysOfWeek!, localWeekday(now));
  const inWindow =
    minutes >= hhmmToMinutes(p.windowStart!) - graceMinutes && minutes <= hhmmToMinutes(p.windowEnd!) + 0.999;
  if (!inDay || !inWindow)
    return { ok: false, code: 'PASS_NOT_VALID_NOW', nextWindow: nextRecurringWindow(p, now, graceMinutes) };
  return { ok: true };
}

/** Maps a failed `PassCheck` to its section 12 error. */
export function passCheckError(c: Exclude<PassCheck, { ok: true }>): AppError {
  switch (c.code) {
    case 'PASS_USED':
      return new AppError(409, ERR.passUsed, 'This pass was already used', [
        { field: 'pass', message: 'Already used', lastUsedAt: c.lastUsedAt ?? null },
      ]);
    case 'PASS_NOT_VALID_NOW':
      return new UnprocessableError(ERR.passNotValidNow, 'This pass is not valid at this time', [
        { field: 'pass', message: 'Outside the allowed window', nextWindow: c.nextWindow ?? null },
      ]);
    case 'PASS_EXPIRED':
      return new UnprocessableError(ERR.passExpired, 'This pass has expired');
    case 'PASS_CANCELLED':
      return new UnprocessableError(ERR.passCancelled, 'This pass was cancelled by the host');
  }
}
/** BR-17-32: the pass after one admit. */
export function afterAdmit(
  p: PassFacts,
  now: Date,
): { entriesUsed: number; lastUsedDate: string; usedUp: boolean } {
  const entriesUsed = p.entriesUsed + 1;
  return {
    entriesUsed,
    lastUsedDate: localDate(now),
    usedUp: p.passType === 'ONE_TIME' && entriesUsed >= (p.maxEntries ?? 1),
  };
}
/** Guest count limit of a pass (8.10.3): 10, or 200 with `visitor.group_invite_for_events`. */
export const maxGuestsForPass = (groupInvites: boolean): number =>
  groupInvites ? LIMITS.guestCountGroup : LIMITS.guestCountBase;

// ------------------------------------------------------------------ deliveries (BR-17-35, BR-17-36)
export type CollectDecision =
  | { ok: true }
  | { ok: false; code: 'DELIVERY_CODE_INVALID'; attemptsLeft: number; lockNow: boolean }
  | { ok: false; code: 'DELIVERY_CODE_LOCKED' | 'HANDOVER_NOT_ALLOWED' };
/**
 * BR-17-35, pure: `codeMatches` is the result of the HMAC comparison (the caller computes it only for CODE). A wrong code increments `codeAttempts`
 * (the caller saves `attempts + 1` and commits before answering); the fifth wrong code answers 429 DELIVERY_CODE_LOCKED.
 */
export function collectDecision(
  d: { codeAttempts: number; handoverAllowedUntil: Date | null },
  method: 'CODE' | 'RESIDENT_CONFIRMED' | 'OVERRIDE',
  codeMatches: boolean,
  now: Date,
): CollectDecision {
  const allowanceValid = !!d.handoverAllowedUntil && d.handoverAllowedUntil.getTime() > now.getTime();
  if (method === 'CODE') {
    if (d.codeAttempts >= LIMITS.deliveryCodeMaxAttempts) return { ok: false, code: 'DELIVERY_CODE_LOCKED' };
    if (codeMatches) return { ok: true };
    const attempts = d.codeAttempts + 1;
    if (attempts >= LIMITS.deliveryCodeMaxAttempts) return { ok: false, code: 'DELIVERY_CODE_LOCKED' };
    return {
      ok: false,
      code: 'DELIVERY_CODE_INVALID',
      attemptsLeft: LIMITS.deliveryCodeMaxAttempts - attempts,
      lockNow: false,
    };
  }
  if (method === 'RESIDENT_CONFIRMED')
    return allowanceValid ? { ok: true } : { ok: false, code: 'HANDOVER_NOT_ALLOWED' };
  return allowanceValid ? { ok: false, code: 'HANDOVER_NOT_ALLOWED' } : { ok: true };
}
/** BR-17-36: what the reminder job does with one AT_GATE parcel. */
export function deliveryReminderDue(
  d: {
    receivedAt: Date;
    isPerishable: boolean;
    remindersSent: number;
    lastReminderAt: Date | null;
    agedAlertedAt: Date | null;
  },
  reminderHours: number,
  escalateDays: number,
  now: Date,
): { remind: boolean; aged: boolean } {
  const first = (d.isPerishable ? LIMITS.perishableReminderHours : reminderHours) * HOUR;
  let remind = false;
  if (d.remindersSent < LIMITS.deliveryRemindersMax) {
    if (d.remindersSent === 0) remind = now.getTime() - d.receivedAt.getTime() >= first;
    else remind = !!d.lastReminderAt && now.getTime() - d.lastReminderAt.getTime() >= 24 * HOUR;
  }
  const aged = !d.agedAlertedAt && now.getTime() - d.receivedAt.getTime() >= escalateDays * DAY;
  return { remind, aged };
}

// ------------------------------------------------------------------ devices and shifts (BR-17-6, BR-17-7, BR-17-9, BR-17-10, BR-17-11)
/** BR-17-7: is the guard's PIN locked now? */
export const pinLocked = (pin: GuardPin | undefined, now: Date): boolean =>
  !!pin?.lockedUntil && Date.parse(pin.lockedUntil) > now.getTime();
/** BR-17-7: the PIN item after a wrong PIN (fifth failure locks it for 15 minutes and resets nothing else). */
export function afterPinFailure(pin: GuardPin, now: Date): { pin: GuardPin; lockedNow: boolean } {
  const failedCount = pin.failedCount + 1;
  if (failedCount >= LIMITS.pinMaxFailures)
    return {
      pin: {
        ...pin,
        failedCount: 0,
        lockedUntil: new Date(now.getTime() + LIMITS.pinLockMinutes * MIN).toISOString(),
      },
      lockedNow: true,
    };
  return { pin: { ...pin, failedCount }, lockedNow: false };
}
export const afterPinSuccess = (pin: GuardPin): GuardPin => ({ ...pin, failedCount: 0, lockedUntil: null });

/** BR-17-9: the rostered SCHEDULED shift to start (plannedStart within [now − 2 h, now + 1 h], closest first), or null. */
export function pickRosteredShift<T extends { status: string; plannedStart: Date | null }>(
  shifts: T[],
  now: Date,
): T | null {
  const lo = now.getTime() - LIMITS.rosterPickBeforeHours * HOUR;
  const hi = now.getTime() + LIMITS.rosterPickAfterHours * HOUR;
  return (
    shifts
      .filter(
        s =>
          s.status === 'SCHEDULED' &&
          s.plannedStart &&
          s.plannedStart.getTime() >= lo &&
          s.plannedStart.getTime() <= hi,
      )
      .sort(
        (a, b) =>
          Math.abs(a.plannedStart!.getTime() - now.getTime()) -
          Math.abs(b.plannedStart!.getTime() - now.getTime()),
      )[0] ?? null
  );
}
/** BR-17-10 times: 1 to 16 hours, start between today − 1 and today + 60 days (society dates). */
export function assertShiftTimes(plannedStart: Date, plannedEnd: Date, now: Date): void {
  const len = plannedEnd.getTime() - plannedStart.getTime();
  const day = localDate(plannedStart);
  const today = localDate(now);
  if (
    len < LIMITS.shiftMinHours * HOUR ||
    len > LIMITS.shiftMaxHours * HOUR ||
    day < addDaysToDate(today, -1) ||
    day > addDaysToDate(today, LIMITS.rosterDaysAhead)
  )
    throw new UnprocessableError(
      ERR.shiftTimesInvalid,
      'A shift lasts 1 to 16 hours and starts within the next 60 days',
      [{ field: 'plannedStart', message: 'Check the shift times' }],
    );
}
/** BR-17-10 overlap with another SCHEDULED or ON_DUTY shift of the same guard (half-open intervals). */
export const shiftsOverlap = (aStart: Date, aEnd: Date, bStart: Date, bEnd: Date): boolean =>
  aStart.getTime() < bEnd.getTime() && bStart.getTime() < aEnd.getTime();
/** BR-17-11: every fixed checklist key present with a boolean (false is allowed). Returns the missing keys. */
export const missingChecklistKeys = (checklist: Record<string, unknown>): string[] =>
  HANDOVER_CHECKLIST_KEYS.filter(k => typeof checklist[k] !== 'boolean');
/** BR-17-12 job decisions for one shift. */
export function shiftWatch(
  s: { status: string; startedAt: Date | null; plannedStart: Date | null },
  now: Date,
): 'TIMEOUT' | 'MISSED' | null {
  if (
    s.status === 'ON_DUTY' &&
    s.startedAt &&
    now.getTime() - s.startedAt.getTime() >= LIMITS.shiftTimeoutHours * HOUR
  )
    return 'TIMEOUT';
  if (
    s.status === 'SCHEDULED' &&
    s.plannedStart &&
    now.getTime() - s.plannedStart.getTime() >= LIMITS.shiftMissedMinutes * MIN
  )
    return 'MISSED';
  return null;
}

// ------------------------------------------------------------------ patrol (BR-17-47 to BR-17-49, 8.6.3)
/** Great-circle distance in metres. */
export function haversineMeters(lat1: number, lon1: number, lat2: number, lon2: number): number {
  const R = 6_371_000;
  const rad = (x: number) => (x * Math.PI) / 180;
  const dLat = rad(lat2 - lat1);
  const dLon = rad(lon2 - lon1);
  const a = Math.sin(dLat / 2) ** 2 + Math.cos(rad(lat1)) * Math.cos(rad(lat2)) * Math.sin(dLon / 2) ** 2;
  return 2 * R * Math.asin(Math.min(1, Math.sqrt(a)));
}
/** BR-17-48 validity of one scan. */
export function scanValidity(f: ScanFacts): {
  isValid: boolean;
  invalidReason: ScanInvalidReason | null;
  effectiveAt: Date;
  distanceMeters: number | null;
} {
  let at = f.scannedAt;
  let skew = false;
  if (f.online && Math.abs(f.scannedAt.getTime() - f.receivedAt.getTime()) > LIMITS.clockSkewMinutes * MIN) {
    at = f.receivedAt;
    skew = true;
  }
  let distance: number | null = null;
  const cp = f.checkpoint;
  if (cp.latitude !== null && cp.longitude !== null && f.location)
    distance = Math.round(
      haversineMeters(cp.latitude, cp.longitude, f.location.latitude, f.location.longitude),
    );
  const inWindow = at.getTime() >= f.scheduledStart.getTime() && at.getTime() <= f.windowEnd.getTime();
  let reason: ScanInvalidReason | null = null;
  if (!inWindow) reason = skew ? 'CLOCK_SKEW' : 'OUT_OF_WINDOW';
  else if (distance !== null && f.location) {
    if (f.location.accuracyMeters !== null && f.location.accuracyMeters > LIMITS.scanMaxAccuracyMeters)
      reason = 'LOW_ACCURACY';
    else if (distance > cp.radiusMeters) reason = 'TOO_FAR';
  }
  return { isValid: reason === null, invalidReason: reason, effectiveAt: at, distanceMeters: distance };
}
/** BR-17-48 `ordered` plans: a scan is out of order when an earlier checkpoint of the snapshot has no valid scan yet. */
export function outOfOrder(checkpointIds: number[], validScanned: number[], checkpointId: number): boolean {
  const idx = checkpointIds.indexOf(checkpointId);
  return checkpointIds.slice(0, idx).some(id => !validScanned.includes(id));
}
/** BR-17-49 after a scan: the new status and counters. */
export function roundAfterScan(
  r: { status: RoundStatus; expectedCount: number; scannedCount: number; validScanCount: number },
  isValid: boolean,
): { status: RoundStatus; scannedCount: number; validScanCount: number } {
  const validScanCount = r.validScanCount + (isValid ? 1 : 0);
  return {
    status: validScanCount >= r.expectedCount ? 'COMPLETED' : 'IN_PROGRESS',
    scannedCount: r.scannedCount + 1,
    validScanCount,
  };
}
/** BR-17-49 at `windowEnd`: PARTIAL (≥ 1 valid scan) or MISSED, with the ids without a valid scan. */
export function roundCloseOutcome(
  checkpointIds: number[],
  validScanned: number[],
): { status: 'PARTIAL' | 'MISSED'; missedCheckpointIds: number[] } {
  const missed = checkpointIds.filter(id => !validScanned.includes(id));
  return { status: missed.length < checkpointIds.length ? 'PARTIAL' : 'MISSED', missedCheckpointIds: missed };
}
/** 8.6.3 plan validation besides the Zod shape: the window must be shorter than every gap between consecutive start times (wrapping midnight). */
export function assertPlanWindows(plans: PatrolPlan[]): void {
  for (const p of plans) {
    const mins = [...new Set(p.startTimes)].map(hhmmToMinutes).sort((a, b) => a - b);
    if (mins.length < 2) continue;
    const gaps = mins.map((m, i) => (i === mins.length - 1 ? mins[0]! + 1440 - m : mins[i + 1]! - m));
    if (p.windowMinutes >= Math.min(...gaps))
      throw new UnprocessableError(
        ERR.patrolWindowOverlap,
        `Plan ${p.key}: the window is longer than the gap between rounds`,
        [{ field: 'windowMinutes', message: 'Shorter than the gap between start times' }],
      );
  }
}
/** BR-17-47: the rounds of the active plans that start in (now, now + 24 h]. */
export function plannedRounds(
  plans: PatrolPlan[],
  now: Date,
): {
  planKey: string;
  planName: string;
  scheduledStart: Date;
  windowEnd: Date;
  ordered: boolean;
  checkpointIds: number[];
}[] {
  const out: ReturnType<typeof plannedRounds> = [];
  const today = localDate(now);
  for (const p of plans) {
    if (p.active === false) continue;
    for (const day of [today, addDaysToDate(today, 1)])
      for (const t of p.startTimes) {
        const start = localToUtc(day, t);
        if (start.getTime() <= now.getTime() || start.getTime() > now.getTime() + DAY) continue;
        out.push({
          planKey: p.key,
          planName: p.name,
          scheduledStart: start,
          windowEnd: new Date(start.getTime() + p.windowMinutes * MIN),
          ordered: p.ordered ?? false,
          checkpointIds: [...p.checkpointIds],
        });
      }
  }
  return out.sort((a, b) => a.scheduledStart.getTime() - b.scheduledStart.getTime());
}

// ------------------------------------------------------------------ SOS (BR-17-39, BR-17-42)
/** BR-17-39: the unit of a resident SOS. */
export function sosUnitFor(unitIds: number[], requested: number | null | undefined): number {
  if (requested) {
    if (!unitIds.includes(requested)) throw new NotFoundError(ERR.unitNotFound, 'Unit not found');
    return requested;
  }
  if (unitIds.length === 1) return unitIds[0]!;
  throw new UnprocessableError(ERR.sosUnitRequired, 'Choose the flat that needs help', [
    { field: 'unitId', message: 'Required when you have several flats' },
  ]);
}
/** BR-17-42: whether the escalation job escalates now, and the next level. */
export function sosEscalation(s: { status: string; escalationLevel: number }): {
  escalate: boolean;
  nextLevel: number;
  scheduleNext: boolean;
} {
  if (s.status !== 'RAISED' || s.escalationLevel >= LIMITS.sosMaxEscalation)
    return { escalate: false, nextLevel: s.escalationLevel, scheduleNext: false };
  const nextLevel = s.escalationLevel + 1;
  return { escalate: true, nextLevel, scheduleNext: nextLevel < LIMITS.sosMaxEscalation };
}

// ------------------------------------------------------------------ incidents (6.8, 8.9)
/** 6.8 reopen guard: within 30 days of `closedAt`. */
export function assertReopenWindow(closedAt: Date | null, now: Date): void {
  if (!closedAt || now.getTime() - closedAt.getTime() > LIMITS.incidentReopenDays * DAY)
    throw new ConflictError(ERR.invalidState, 'Incidents can be reopened within 30 days of closure');
}
/** 8.9 `occurredAt`: not more than 5 minutes ahead, not older than 30 days. */
export function assertOccurredAt(occurredAt: Date, now: Date): void {
  if (
    occurredAt.getTime() > now.getTime() + LIMITS.clockSkewMinutes * MIN ||
    now.getTime() - occurredAt.getTime() > LIMITS.incidentMaxAgeDays * DAY
  )
    throw new UnprocessableError(
      ERR.businessRuleFailed,
      'The incident time must be within the last 30 days',
      [{ field: 'occurredAt', message: 'Not in the future, not older than 30 days' }],
    );
}

// ------------------------------------------------------------------ cards and keys (BR-17-53 to BR-17-56)
export const CARD_NUMBER_RE = /^[A-Z0-9-]{3,32}$/;
export const RFID_RE = /^[0-9A-F]{8,32}$/;
export const KEY_TAG_RE = /^[A-Z0-9-]{1,20}$/;
/** 0 or 100 … 10,00,00,000 paise. */
export const depositAmountOk = (p: number): boolean =>
  Number.isInteger(p) && (p === 0 || (p >= LIMITS.depositMinPaise && p <= LIMITS.depositMaxPaise));
/** BR-17-56: `dueBackAt` 15 minutes to 30 days ahead. */
export function assertDueBack(dueBackAt: Date, now: Date): void {
  const d = dueBackAt.getTime() - now.getTime();
  if (d < LIMITS.keyDueMinMinutes * MIN || d > LIMITS.keyDueMaxDays * DAY)
    throw new UnprocessableError(
      ERR.dueBackInvalid,
      'The key must come back between 15 minutes and 30 days from now',
      [{ field: 'dueBackAt', message: '15 minutes to 30 days ahead' }],
    );
}
/** BR-17-55: a damage deduction between 0 and the deposit. */
export function assertDeduction(deductionPaise: number, depositPaise: number): void {
  if (!Number.isInteger(deductionPaise) || deductionPaise < 0 || deductionPaise > depositPaise)
    throw new UnprocessableError(ERR.deductionExceedsDeposit, 'The deduction is more than the deposit', [
      { field: 'deductionPaise', message: `0 to ${depositPaise}` },
    ]);
}

// ------------------------------------------------------------------ blacklist (BR-17-16, BR-17-52)
/** Name matching key: trimmed, inner spaces collapsed, lowercase. */
export const nameKey = (s: string | null | undefined): string =>
  (s ?? '').trim().replace(/\s+/g, ' ').toLowerCase();
/** BR-17-52: at least one identity; a name-only entry must be WATCH. */
export function assertBlacklistIdentity(e: {
  personName?: string | null;
  mobile?: string | null;
  vehicleNumber?: string | null;
  action: 'BLOCK' | 'WATCH';
}): void {
  if (!e.personName && !e.mobile && !e.vehicleNumber)
    throw new UnprocessableError(ERR.businessRuleFailed, 'Give a name, a mobile or a vehicle number', [
      { field: 'personName', message: 'One identity is required' },
    ]);
  if (!e.mobile && !e.vehicleNumber && e.action === 'BLOCK')
    throw new UnprocessableError(ERR.blacklistNameOnlyBlock, 'A name alone can only be watched, not blocked');
}
/** BR-17-52 expiry 1 to 3650 days ahead. */
export function assertBlacklistExpiry(expiresAt: Date | null | undefined, now: Date): void {
  if (!expiresAt) return;
  const d = expiresAt.getTime() - now.getTime();
  if (d < DAY || d > LIMITS.blacklistExpiryMaxDays * DAY)
    throw new UnprocessableError(ERR.businessRuleFailed, 'The expiry must be 1 to 3650 days ahead', [
      { field: 'expiresAt', message: '1 to 3650 days ahead' },
    ]);
}
