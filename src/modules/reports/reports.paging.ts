import { ValidationError } from '../../utils/errors';
import { pageMeta, type PageMeta } from '../../utils/pagination';
import type { SortDir } from './reports.constants';

/** BR-24-2, 4, 8, 20 number and paging helpers shared by every report. */

/** `400 VALIDATION_FAILED` unless `sortBy` is in the whitelist (null passes). */
export function assertSort(whitelist: readonly string[], sortBy: string | null | undefined): void {
  if (sortBy && !whitelist.includes(sortBy))
    throw new ValidationError([
      { field: 'sortBy', message: `Must be one of: ${whitelist.join(', ') || '(none)'}` },
    ]);
}

const cmp = (a: unknown, b: unknown): number => {
  if (a === b) return 0;
  if (a === null || a === undefined) return -1;
  if (b === null || b === undefined) return 1;
  if (typeof a === 'number' && typeof b === 'number') return a - b;
  return String(a) < String(b) ? -1 : String(a) > String(b) ? 1 : 0;
};
/** Stable sort; ties break on `rowKey` ascending (BR-24-8). Nulls sort first ascending. */
export function stableSort<T extends Record<string, unknown>>(
  rows: T[],
  sortBy: string | null,
  dir: SortDir,
  rowKey: string,
): T[] {
  const sign = dir === 'DESC' ? -1 : 1;
  return rows
    .map((r, i) => ({ r, i }))
    .sort(
      (x, y) =>
        (sortBy ? sign * cmp(x.r[sortBy], y.r[sortBy]) : 0) || cmp(x.r[rowKey], y.r[rowKey]) || x.i - y.i,
    )
    .map(x => x.r);
}
export const pageRows = <T>(rows: T[], page: number, limit: number): T[] =>
  rows.slice((page - 1) * limit, page * limit);
export const pagination = (page: number, limit: number, total: number): PageMeta =>
  pageMeta(page, limit, total);

/** BR-24-4: `num × 100 / den` as a string with one decimal, half-up; `null` when `den` is 0. Integer arithmetic only. */
export function pctString(num: number, den: number): string | null {
  if (!den) return null;
  const neg = num * den < 0;
  const n = BigInt(Math.abs(Math.round(num))) * 1000n;
  const d = BigInt(Math.abs(Math.round(den)));
  const tenths = (2n * n + d) / (2n * d); // round half-up of |num| * 1000 / |den|
  const s = `${tenths / 10n}.${tenths % 10n}`;
  return neg && tenths !== 0n ? `-${s}` : s;
}
/** Snapshot form of a percentage: basis points (`84.5` % → 8450), half-up; null when `den` is 0. */
export function basisPoints(num: number, den: number): number | null {
  if (!den) return null;
  const neg = num * den < 0;
  const n = BigInt(Math.abs(Math.round(num))) * 10000n;
  const d = BigInt(Math.abs(Math.round(den)));
  const q = Number((2n * n + d) / (2n * d));
  return neg ? -q : q;
}
/** BR-24-20 / T24-26: paise to a plain decimal string without float arithmetic (`1234567` → `12345.67`, `5` → `0.05`). */
export function paiseToDecimal(paise: number): string {
  const neg = paise < 0;
  const abs = Math.abs(Math.trunc(paise));
  return `${neg ? '-' : ''}${Math.trunc(abs / 100)}.${String(abs % 100).padStart(2, '0')}`;
}
