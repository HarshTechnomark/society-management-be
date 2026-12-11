import type { Ctx } from '../../types/context';
import { computeFeatures } from './resident.access';
import { LIMITS, PERM, SEARCH_TYPES, type SearchType } from './resident.constants';
import { sources, withBudget } from './resident.sources';
import { resolveUnit } from './resident.units.service';

export interface SearchResult {
  type: SearchType;
  id: number;
  title: string;
  subtitle: string | null;
  deepLink: string;
}

/** Rows read per owner list before matching in memory (the owner lists have no text filter, README D4). */
const SCAN = 100;

const human = (s: string | null | undefined) =>
  s ? s.charAt(0) + s.slice(1).toLowerCase().replace(/_/g, ' ') : null;
const dateLabel = (d: unknown, tz: string) =>
  d
    ? new Intl.DateTimeFormat('en-IN', {
        timeZone: tz,
        day: 'numeric',
        month: 'short',
        year: 'numeric',
      }).format(new Date(d as string))
    : null;

/**
 * 8.7 `GET /me/search` (BR-25-25): each type goes through the owner module's own resident read with the caller's ctx, so it only ever
 * returns what the caller may see there. A type without permission or feature, or that fails / passes 800 ms, is listed in `skipped`.
 */
export async function search(
  ctx: Ctx,
  q: { q: string; types?: SearchType[]; unitId?: number; limit: number },
): Promise<{ q: string; results: SearchResult[]; skipped: SearchType[] }> {
  const term = q.q.trim();
  const needle = term.toLowerCase();
  const has = (v: unknown) => typeof v === 'string' && v.toLowerCase().includes(needle);
  const { unitId } = await resolveUnit(ctx, q.unitId);
  const features = await computeFeatures(ctx.society!.id, ctx.permissions ?? new Set());
  const tz = ctx.society!.timezone;
  const can = (p: string) => ctx.permissions?.has(p) ?? false;
  const s = sources();
  const wanted = q.types?.length ? q.types : [...SEARCH_TYPES];

  const runners: Record<SearchType, (() => Promise<SearchResult[]>) | null> = {
    INVOICE:
      can(PERM.dues) && unitId
        ? async () =>
            (await s.invoices(ctx, unitId, SCAN)).items
              .filter(i => has(i.invoiceNo) || has(i.periodLabel))
              .map(i => ({
                type: 'INVOICE' as const,
                id: i.id,
                title: `${i.invoiceNo}${i.periodLabel ? ` · ${i.periodLabel}` : ''}`,
                subtitle: human(i.status),
                deepLink: `/pay/invoices/${i.id}`,
              }))
        : null,
    NOTICE: features.notices
      ? async () =>
          (await s.notices(ctx, { q: term, page: 1, limit: q.limit })).items.map(x => ({
            type: 'NOTICE' as const,
            id: x.id,
            title: x.title,
            subtitle: dateLabel(x.publishedAt, tz),
            deepLink: `/community/notices/${x.id}`,
          }))
      : null,
    TICKET: features.helpdesk
      ? async () =>
          ((await s.myTickets(ctx, SCAN)).items as any[])
            .filter(
              t =>
                (!unitId || !t.unit || t.unit.id === unitId || t.kind === 'BUILDING') &&
                (has(t.title) || has(t.ticketNo)),
            )
            .map(t => ({
              type: 'TICKET' as const,
              id: t.id,
              title: t.title,
              subtitle: human(t.status),
              deepLink: t.kind === 'BUILDING' ? `/help/issues/${t.id}` : `/help/tickets/${t.id}`,
            }))
      : null,
    DOCUMENT: features.documents
      ? async () =>
          (await s.documents(ctx, term, q.limit)).data.map(d => ({
            type: 'DOCUMENT' as const,
            id: d.id,
            title: d.title,
            subtitle: d.category ? human(d.category) : null,
            deepLink: `/community/documents?doc=${d.id}`,
          }))
      : null,
    AMENITY: features.amenities
      ? async () =>
          (await s.amenities(ctx)).items
            .filter(a => has(a.name))
            .map(a => ({
              type: 'AMENITY' as const,
              id: a.id,
              title: a.name,
              subtitle: human(a.amenityType),
              deepLink: `/community/amenities/${a.id}`,
            }))
      : null,
  };

  const results: SearchResult[] = [];
  const skipped: SearchType[] = [];
  const order = SEARCH_TYPES.filter(t => wanted.includes(t));
  const settled = await Promise.allSettled(
    order.map(t => {
      const run = runners[t];
      return run ? withBudget(LIMITS.cardBudgetMs, run) : Promise.reject(new Error('skipped'));
    }),
  );
  order.forEach((t, idx) => {
    const r = settled[idx]!;
    if (r.status === 'fulfilled') results.push(...r.value.slice(0, q.limit));
    else skipped.push(t);
  });
  return { q: term, results, skipped };
}
