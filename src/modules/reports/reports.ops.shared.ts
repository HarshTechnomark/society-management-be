import { users } from '../auth/auth.public';
import { buildings } from '../society-setup/society-setup.public';
import { read } from './reports.readers';
import { societyToday } from './reports.dates';
import { pageRows, stableSort } from './reports.paging';
import type { ColumnDef, ReadInput, ReadResult } from './reports.registry';
import type { SortDir } from './reports.constants';

/**
 * Part 24.3 helpers shared by the operations (`reports.ops.definitions.ts`) and security (`reports.security.definitions.ts`) reports.
 * Every figure still comes through `readers()`; `opsLookups()` only resolves display names (building names of module 08, member names of
 * module 02) and is replaceable in tests like the readers.
 */

/**
 * README 4.2 addition (24.3): a result may carry its own `columns` when they differ from `def.columns` (`ops.helpdesk_sla`
 * `view=monthly|recurring|assignees`). The runner (24.2) and exports (24.4) use `result.columns ?? def.columns` for the response `columns`,
 * masking, headers and the column choice.
 */
export interface ViewReadResult extends ReadResult {
  columns?: readonly ColumnDef[];
}

// ------------------------------------------------------------------ name lookups (display only)
const defaultLookups = {
  /** Building id → name (ACTIVE buildings of module 08). */
  async buildingNames(societyId: number): Promise<Map<number, string>> {
    return new Map((await buildings.list(societyId)).map(b => [b.id, b.name]));
  },
  /** User id → name (module 02 user summary); unknown ids are absent. */
  async userNames(userIds: number[]): Promise<Map<number, string>> {
    const out = new Map<number, string>();
    await Promise.all(
      [...new Set(userIds)].map(async id => {
        try {
          const name = (await users.getUserSummary(id)).name;
          if (name) out.set(id, name);
        } catch {
          // a removed user keeps its id on the source row; the report shows no name
        }
      }),
    );
    return out;
  },
};
export type OpsLookups = typeof defaultLookups;
let lookups: OpsLookups = defaultLookups;
export const opsLookups = (): OpsLookups => lookups;
export function setOpsLookups(patch: Partial<OpsLookups>): void {
  lookups = { ...lookups, ...patch };
}
export function resetOpsLookups(): void {
  lookups = defaultLookups;
}

// ------------------------------------------------------------------ inputs
/** Runs one reader with the run's deadline (timeouts become `504 REPORT_TIMEOUT`). */
export const r = <T>(input: ReadInput, fn: () => Promise<T>): Promise<T> => read(fn, input.deadlineMs);

export const todayOf = (input: ReadInput): string =>
  societyToday(input.ctx.society?.timezone || 'Asia/Kolkata');
/** Resolved range of a RANGE report (the runner always resolves it; today when absent). */
export function rangeOf(input: ReadInput): { from: string; to: string } {
  const today = todayOf(input);
  return { from: input.dates.from ?? input.dates.to ?? today, to: input.dates.to ?? today };
}
export const asOfOf = (input: ReadInput): string => input.dates.asOf ?? todayOf(input);

export const lower = (d: SortDir): 'asc' | 'desc' => (d === 'DESC' ? 'desc' : 'asc');
export const num = (v: unknown): number | undefined => {
  if (v === undefined || v === null || v === '') return undefined;
  const n = Number(v);
  return Number.isFinite(n) ? n : undefined;
};
export const str = (v: unknown): string | undefined =>
  v === undefined || v === null || v === '' ? undefined : String(v);
/** An ENUM filter value, `undefined` for absent or `ALL`. */
export const enumOf = (v: unknown): string | undefined => {
  const s = str(v);
  return s && s !== 'ALL' ? s : undefined;
};

/**
 * BR-24-12 building scope combined with a `buildingId` filter: `undefined` = society-wide; `[]` = nothing visible (filter outside the
 * viewer's buildings).
 */
export function scopeIds(input: ReadInput): number[] | undefined {
  const b = num(input.params.buildingId);
  if (b === undefined) return input.buildingIds;
  if (input.buildingIds && !input.buildingIds.includes(b)) return [];
  return [b];
}

// ------------------------------------------------------------------ numbers
/** A percentage the owner returned as a number (`84.5`) → BR-24-4 string with one decimal, or null. */
export const pctOf = (v: number | null | undefined): string | null =>
  v === null || v === undefined || !Number.isFinite(v) ? null : (Math.round(v * 10) / 10).toFixed(1);
/** Decimal string (`"12.50"`) → integer hundredths (1250), no float arithmetic on the digits. */
export function hundredths(v: unknown): number {
  const s = String(v ?? '0').trim();
  const m = /^(-?)(\d+)(?:\.(\d{0,2})\d*)?$/.exec(s);
  if (!m) return 0;
  const n = Number(m[2]) * 100 + Number((m[3] ?? '').padEnd(2, '0'));
  return m[1] ? -n : n;
}
export const sum = (rows: Record<string, unknown>[], key: string): number =>
  rows.reduce((s, x) => s + (Number(x[key]) || 0), 0);

// ------------------------------------------------------------------ in-memory sort / page (readers without paging)
/**
 * Stable sort (ties on `rowKey`, BR-24-8) then one page. Columns of type PCT (numeric strings) sort as numbers, nulls first ascending.
 */
export function sortAndPage(
  rows: Record<string, unknown>[],
  input: Pick<ReadInput, 'page' | 'limit' | 'sortBy' | 'sortDir'>,
  rowKey: string,
  columns: readonly ColumnDef[],
  fallback: { sortBy: string; sortDir: SortDir } | null,
): Record<string, unknown>[] {
  const sortBy = input.sortBy ?? fallback?.sortBy ?? null;
  const dir = input.sortBy ? input.sortDir : (fallback?.sortDir ?? input.sortDir);
  const numericText = sortBy && columns.find(c => c.key === sortBy)?.type === 'PCT';
  const keyed = numericText
    ? rows.map(x => ({
        ...x,
        __sort: x[sortBy] === null || x[sortBy] === undefined ? null : Number(x[sortBy]),
      }))
    : rows;
  const sorted = stableSort(keyed, numericText ? '__sort' : sortBy, dir, rowKey);
  const page = pageRows(sorted, input.page, input.limit);
  return numericText ? page.map(({ __sort: _drop, ...rest }) => rest) : page;
}
