import { createHash } from 'node:crypto';
import { kv } from '../../lib/kv';
import { logger } from '../../lib/logger';
import { now } from '../../lib/clock';
import {
  CACHE_TTL,
  KV,
  REPORT_DOMAINS,
  type FreshnessMode,
  type PiiClass,
  type ReportDomain,
} from './reports.constants';

/**
 * BR-24-35, 9.5, 9.6: result cache on the module 01 KV store (Redis or memory, README D2). A key includes the domain counters, so
 * `reportsCache.touch` (INCR) invalidates every dependent entry at once. Cache failures never fail a run (edge case 18).
 */
export const reportsCache = {
  /** INCR `rep:ver:<societyId>:<domain>`; never throws; owners call it from `afterCommit` (wired in `reports.wire.ts`). */
  touch(societyId: number, domain: ReportDomain | string): void {
    if (!societyId || !(REPORT_DOMAINS as readonly string[]).includes(domain)) return;
    kv()
      .counterIncr(KV.version(societyId, domain as ReportDomain))
      .catch(err => logger.warn({ err, societyId, domain }, 'reportsCache.touch failed'));
  },
};

/** `finance=3,dues=7` style string of the domain counters (sorted, so the key is stable). */
export async function domainVersions(societyId: number, domains: readonly ReportDomain[]): Promise<string> {
  const sorted = [...new Set(domains)].sort();
  const values = await Promise.all(sorted.map(d => kv().counterGet(KV.version(societyId, d))));
  return sorted.map((d, i) => `${d}=${values[i]}`).join(',') || 'none';
}

export interface CacheScope {
  piiClass: PiiClass;
  /** Building scope of the viewer; undefined = society-wide. */
  buildingIds?: readonly number[];
}
/** `rep:<societyId>:<reportKey>:<sha1(params+scope)>:<domainVersions>`; no personal data in the key (only ids and filter values). */
export function resultKey(
  societyId: number,
  reportKey: string,
  params: Record<string, unknown>,
  scope: CacheScope,
  versions: string,
): string {
  const canonical = JSON.stringify({
    p: Object.keys(params)
      .sort()
      .map(k => [k, params[k]]),
    pii: scope.piiClass,
    b: scope.buildingIds ? [...scope.buildingIds].sort((a, b) => a - b) : null,
  });
  const hash = createHash('sha1').update(canonical).digest('hex');
  return KV.result(societyId, reportKey, hash, versions);
}

export interface Freshness {
  mode: FreshnessMode;
  cachedAt: string | null;
  lagSeconds: number | null;
}
export const LIVE: Freshness = { mode: 'LIVE', cachedAt: null, lagSeconds: null };

/**
 * Returns the cached value (freshness `CACHED` with the time it was stored) or runs `fn`, stores it for `ttlSeconds` and returns it with
 * freshness `LIVE`. `bypass` (`fresh=true`) skips the read but still stores the new value.
 */
export async function cachedRun<T>(
  key: string,
  ttlSeconds: number,
  fn: () => Promise<T>,
  opts: { bypass?: boolean } = {},
): Promise<{ value: T; freshness: Freshness }> {
  if (!opts.bypass) {
    try {
      const hit = await kv().cacheGet(key);
      if (hit) {
        const parsed = JSON.parse(hit) as { at: string; v: T };
        return { value: parsed.v, freshness: { mode: 'CACHED', cachedAt: parsed.at, lagSeconds: null } };
      }
    } catch (err) {
      logger.warn({ err }, 'reports cache read failed');
    }
  }
  const value = await fn();
  try {
    await kv().cacheSet(key, JSON.stringify({ at: now().toISOString(), v: value }), ttlSeconds);
  } catch (err) {
    logger.warn({ err }, 'reports cache write failed');
  }
  return { value, freshness: LIVE };
}

export const ttlOf = (cls: 'today' | 'ledger' | 'other'): number => CACHE_TTL[cls];
