import { Op, type Transaction } from 'sequelize';
import { CommunityEvent, sequelize } from '../../models';
import { now } from '../../lib/clock';
import type { Ctx } from '../../types/context';
import { PERM } from './community.constants';
import { has, societyIdOf } from './community.access';
import { notFound } from './community.errors';
import { visibleTo } from './community.visibility';

/**
 * PART B helpers shared by the event, RSVP and gallery services (no service imports another service's routes).
 * Lock order of every event write (13, 8.17): the event row `FOR UPDATE` first, then RSVP rows, then module 11 rows (invoices).
 */

/** BR-26-6: holders of `community.events.view` see every event of the society; others by audience, or as the organiser. */
export const eventScope = (ctx: Ctx) =>
  has(ctx, PERM.eventsView)
    ? visibleTo(ctx, 'event', { mode: 'moderator' })
    : visibleTo(ctx, 'event', { own: 'any' });

/**
 * The event if the caller may see it (else `404 NOT_FOUND`). With `lock`, the row is locked `FOR UPDATE` FIRST and only then checked:
 * InnoDB takes the transaction's read view at its first plain read, so every later plain read (RSVP counts, waitlist positions) sees all
 * RSVP changes committed before the lock was granted (writers of an event's RSVPs all hold this lock).
 */
export async function visibleEvent(
  ctx: Ctx,
  id: number,
  o: { t?: Transaction; lock?: boolean } = {},
): Promise<CommunityEvent> {
  const locked = o.lock && o.t ? await lockEvent(societyIdOf(ctx), id, o.t) : null;
  const row = await CommunityEvent.findOne({
    where: { [Op.and]: [{ id }, eventScope(ctx)] },
    transaction: o.t,
  });
  if (!row) throw notFound('Event not found');
  return locked ?? row;
}

export async function lockEvent(societyId: number, id: number, t: Transaction): Promise<CommunityEvent> {
  const row = await CommunityEvent.findOne({
    where: { id, societyId },
    transaction: t,
    lock: t.LOCK.UPDATE,
  });
  if (!row) throw notFound('Event not found');
  return row;
}

/**
 * A savepoint inside `t` whose after-commit hooks wait for the OUTER commit (Sequelize runs a savepoint's hooks when the savepoint is
 * released, which would send module 11 notices for an invoice the outer transaction may still roll back). A failure rolls back only
 * the savepoint and is rethrown.
 */
export async function savepoint<T>(t: Transaction, fn: (st: Transaction) => Promise<T>): Promise<T> {
  const hooks: ((tx: Transaction) => unknown)[] = [];
  const out = await sequelize.transaction({ transaction: t }, async st => {
    (st as unknown as { afterCommit: (h: (tx: Transaction) => unknown) => void }).afterCommit = h => {
      hooks.push(h);
    };
    return fn(st);
  });
  for (const h of hooks) t.afterCommit(h as never);
  return out;
}

// ------------------------------------------------------------------ society time (dates are `YYYY-MM-DD` in the society's zone)
const fmt = (tz: string) =>
  new Intl.DateTimeFormat('en-CA', {
    timeZone: tz,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hourCycle: 'h23',
  });
function zoneOf(tz: string | undefined | null): string {
  try {
    fmt(tz || 'Asia/Kolkata');
    return tz || 'Asia/Kolkata';
  } catch {
    return 'Asia/Kolkata';
  }
}
export const tzOf = (ctx: Ctx): string => zoneOf(ctx.society?.timezone);

/** `YYYY-MM-DD` of an instant in a time zone. */
export function ymdIn(tz: string, at: Date = now()): string {
  const p = fmt(zoneOf(tz)).formatToParts(at);
  const g = (k: string) => p.find(x => x.type === k)!.value;
  return `${g('year')}-${g('month')}-${g('day')}`;
}
function offsetMs(tz: string, at: Date): number {
  const p = fmt(zoneOf(tz)).formatToParts(at);
  const g = (k: string) => Number(p.find(x => x.type === k)!.value);
  return Date.UTC(g('year'), g('month') - 1, g('day'), g('hour'), g('minute'), g('second')) - at.getTime();
}
/** The UTC instant of local midnight starting `ymd` in `tz`. */
export function localMidnight(ymd: string, tz: string): Date {
  const guess = new Date(`${ymd}T00:00:00.000Z`);
  return new Date(guess.getTime() - offsetMs(tz, guess));
}
export function addDaysYmd(ymd: string, days: number): string {
  const d = new Date(`${ymd}T00:00:00.000Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}
