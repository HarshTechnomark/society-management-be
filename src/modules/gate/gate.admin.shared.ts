import { now } from '../../lib/clock';
import { NotFoundError } from '../../utils/errors';
import type { Ctx } from '../../types/context';
import { APPROVED_VIA, ERR, LIMITS, PERM, type DecisionSource } from './gate.constants';
import { gatePorts } from './gate.ports';
import { addDaysToDate, localDate, localToUtc } from './gate.rules';

/** Helpers shared by the resident (`gate.me.*`) and admin (`gate.admin.*`) services of part 17.3. */

const YMD = /^\d{4}-\d{2}-\d{2}$/;
/** Start of a filter range: a society date means its local midnight. */
export const rangeStart = (v: string): Date => (YMD.test(v) ? localToUtc(v, '00:00') : new Date(v));
/** End of a filter range (exclusive): a society date means the next local midnight. */
export const rangeEnd = (v: string): Date =>
  YMD.test(v) ? localToUtc(addDaysToDate(v, 1), '00:00') : new Date(v);
/** Today in society time as `[start, end)`. */
export function todayRange(at = now()): { from: Date; to: Date } {
  const d = localDate(at);
  return { from: localToUtc(d, '00:00'), to: localToUtc(addDaysToDate(d, 1), '00:00') };
}
/** `from`/`to` of a query as instants; a missing end defaults as described per route by `fallback`. */
export function resolveRange(
  q: { from?: string; to?: string },
  fallback: { from: Date; to: Date },
): { from: Date; to: Date } {
  if (!q.from && !q.to) return fallback;
  const to = q.to ? rangeEnd(q.to) : todayRange().to;
  const from = q.from ? rangeStart(q.from) : rangeStart(localDate(new Date(to.getTime() - 1)));
  return { from, to };
}

export interface Paging {
  page: number;
  limit: number;
}
export const pagination = (p: Paging, total: number) => ({
  page: p.page,
  limit: p.limit,
  total,
  totalPages: Math.max(1, Math.ceil(total / p.limit)),
});

/** BR-17-59: full visitor mobiles only for members with `residents.contacts.view`. */
export const canSeeMobiles = (ctx: Ctx): boolean => !!ctx.permissions?.has(PERM.contactsView);

/** 8.11.1 `approvedVia` label. */
export const approvedVia = (s: DecisionSource | null | undefined): string | null =>
  s ? (APPROVED_VIA[s] ?? null) : null;

/** A short-lived download link of a visitor photo (`404 PHOTO_NOT_AVAILABLE` when there is none or retention removed it, BR-17-60). */
export async function photoUrl(
  photoFileId: number | null,
  createdAt: Date,
): Promise<{ url: string; expiresAt: Date }> {
  const gone = () => new NotFoundError(ERR.photoNotAvailable, 'The photo is no longer available');
  if (!photoFileId) throw gone();
  if (now().getTime() - createdAt.getTime() > LIMITS.photoDays * 86_400_000) throw gone();
  const r = await gatePorts().files.downloadUrl(photoFileId, 5);
  if (!r) throw gone();
  return r;
}
