import type { Ctx } from '../../types/context';
import { Society, SavedReport } from '../../models';
import { now } from '../../lib/clock';
import {
  AppError,
  NotFoundError,
  UnprocessableError,
  ValidationError,
  type FieldError,
} from '../../utils/errors';
import { buildings, units } from '../society-setup/society-setup.public';
import { funds } from '../accounts/accounts.public';
import { vendors } from '../vendors/vendors.public';
import { featureAllowed, featureNotInPlan, getEntitlements } from '../subscriptions/entitlements.service';
import {
  AS_OF_PRESETS,
  ENT,
  ERR,
  LIMITS,
  PERM,
  PII_COLUMN_TYPES,
  REPORT_GROUPS,
  REPORT_GROUP_LABEL,
  type AsOfPreset,
  type ExportFormat,
  type PiiClass,
  type RangePreset,
  type SortDir,
} from './reports.constants';
import { cachedRun, domainVersions, resultKey, ttlOf } from './reports.cache';
import {
  DEFAULT_CLOCK,
  checkAsOf,
  checkRange,
  fyRange,
  fyStartYear,
  isValidDate,
  monthRange,
  parseFinancialYear,
  resolveAsOf,
  resolveRange,
  societyToday,
  type SocietyClock,
} from './reports.dates';
import { maskRows, piiClassFor } from './reports.mask';
import { pagination } from './reports.paging';
import { notImplemented, setReportsSeams, type ValidatedParams } from './reports.ports';
import { read, readOpts } from './reports.readers';
import {
  REPORT_META,
  presetsFor,
  reportDefinition,
  reportMeta,
  type ColumnDef,
  type FilterDef,
  type ReadInput,
  type ReadResult,
  type ReportDefinition,
  type ReportMeta,
} from './reports.registry';
import type { CatalogueDto, RunDto } from './reports.types';
import type { RunQuery } from './reports.validation';

/**
 * Part 24.2 (README section 7): catalogue, definition, run pipeline (6.1) and the `validateParams` / `readPage` / `readAll` seams.
 * Every figure comes from a registered `ReportDefinition.read` (which calls owner readers through `readers()`); this file only validates,
 * resolves dates, caches, masks, pages and builds the response.
 */

// ------------------------------------------------------------------ society clock (BR-24-5)
/** Time zone and financial-year start month of the society (the session society row; defaults Asia/Kolkata / April). */
export async function societyClock(societyId: number): Promise<SocietyClock> {
  const s = await Society.findByPk(societyId, { attributes: ['timezone', 'fyStartMonth'] });
  return {
    timezone: (s?.timezone as string | undefined) || DEFAULT_CLOCK.timezone,
    fyStartMonth: Number(s?.fyStartMonth) || DEFAULT_CLOCK.fyStartMonth,
  };
}
const sidOf = (ctx: Ctx): number => {
  const id = ctx.society?.id;
  if (!id) throw new NotFoundError(ERR.notFound, 'Not found');
  return id;
};

// ------------------------------------------------------------------ id filters (8.4: "must belong to the society else 404 NOT_FOUND")
type IdCheck = (societyId: number, id: number) => Promise<boolean>;
const idChecks = new Map<string, IdCheck>([
  [
    'buildingId',
    async (sid, id) => (await buildings.list(sid, { includeArchived: true })).some(b => Number(b.id) === id),
  ],
  ['unitId', async (sid, id) => Boolean(await units.get(sid, id))],
  ['fundId', async (sid, id) => Boolean(await funds.get(sid, id))],
  ['vendorId', async (sid, id) => Boolean(await vendors.get(sid, id))],
]);
/** Other parts register the owner check of their own id filters (`categoryId`, `amenityId`, `staffId`, …). Last registration wins. */
export function registerIdCheck(filterName: string, check: IdCheck): void {
  idChecks.set(filterName, check);
}

// ------------------------------------------------------------------ parameter validation (seam `validateParams`)
const DATE_KEYS = ['preset', 'from', 'to', 'asOf', 'financialYear', 'month'] as const;
const DATE_KEYS_OF: Record<ReportMeta['dateMode'], readonly string[]> = {
  RANGE: ['preset', 'from', 'to'],
  AS_OF: ['preset', 'asOf'],
  FY: ['financialYear'],
  MONTH: ['month'],
  NONE: [],
};
const MONTH_RE = /^\d{4}-(0[1-9]|1[0-2])$/;
const bad = (field: string, message: string): ValidationError => new ValidationError([{ field, message }]);

function toInt(name: string, v: unknown): number {
  const num =
    typeof v === 'number' ? v : typeof v === 'string' && /^-?\d{1,16}$/.test(v.trim()) ? Number(v) : NaN;
  if (!Number.isSafeInteger(num)) throw bad(name, 'Must be a whole number');
  return num;
}
/** Types one filter value (query strings or JSON values from bodies). */
export function coerceFilter(f: FilterDef, raw: unknown): unknown {
  const name = f.name;
  switch (f.type) {
    case 'INT':
    case 'MONEY':
    case 'ID': {
      const num = toInt(name, raw);
      const min = f.min ?? (f.type === 'ID' ? 1 : f.type === 'MONEY' ? 0 : undefined);
      if (min !== undefined && num < min) throw bad(name, `Must be at least ${min}`);
      if (f.max !== undefined && num > f.max) throw bad(name, `Must be at most ${f.max}`);
      return num;
    }
    case 'BOOL':
      if (raw === true || raw === 'true') return true;
      if (raw === false || raw === 'false') return false;
      throw bad(name, 'Must be true or false');
    case 'DATE':
      if (typeof raw !== 'string' || !isValidDate(raw)) throw bad(name, 'Must be a date YYYY-MM-DD');
      return raw;
    case 'MONTH':
      if (typeof raw !== 'string' || !MONTH_RE.test(raw)) throw bad(name, 'Must be a month YYYY-MM');
      return raw;
    case 'FY':
      if (typeof raw !== 'string' || parseFinancialYear(raw) === null)
        throw bad(name, 'Must be a financial year like 2026-27');
      return raw;
    case 'ENUM':
      if (typeof raw !== 'string' || !(f.enum ?? []).includes(raw))
        throw bad(name, `Must be one of: ${(f.enum ?? []).join(', ')}`);
      return raw;
    case 'ENUM_LIST': {
      const list = Array.isArray(raw)
        ? raw
        : typeof raw === 'string'
          ? raw.split(',').map(s => s.trim())
          : null;
      if (!list || !list.length || list.some(x => typeof x !== 'string' || !(f.enum ?? []).includes(x)))
        throw bad(name, `Each value must be one of: ${(f.enum ?? []).join(', ')}`);
      return [...new Set(list as string[])];
    }
    case 'TEXT': {
      if (typeof raw !== 'string') throw bad(name, 'Must be text');
      const s = raw.trim();
      if (f.min !== undefined && s.length < f.min) throw bad(name, `At least ${f.min} characters`);
      if (s.length > (f.max ?? 200)) throw bad(name, `At most ${f.max ?? 200} characters`);
      return s;
    }
  }
}

const isBlank = (v: unknown) => v === undefined || v === null || v === '';

export interface ValidateInput {
  params?: Record<string, unknown>;
  columns?: string[] | null;
  sortBy?: string | null;
  sortDir?: SortDir | null;
}
export type ValidateMode = 'run' | 'export' | 'saved' | 'schedule';

/**
 * The `validateParams` seam (README section 1): unknown names (400), filter types and ranges (400), id filters of another society (404),
 * presets of the date mode, `CUSTOM` dates and range length (BR-24-6/7), sort whitelist and column keys (BR-24-8, 25). Presets stay presets
 * in `params` (BR-24-21); the resolved dates are in `dates`. Mode `schedule` rejects `CUSTOM`, fixed as-of dates and an explicit
 * financial year (422 SCHEDULE_INVALID, BR-24-29). Mode `run` rejects a PDF-only report (422 REPORT_NOT_RUNNABLE).
 */
export async function validateParams(
  ctx: Ctx,
  reportKey: string,
  input: ValidateInput,
  mode: ValidateMode,
): Promise<ValidatedParams> {
  const meta = reportMeta(reportKey);
  if (!meta) throw new NotFoundError(ERR.reportNotFound, 'Report not found');
  if (mode === 'run' && !meta.runnable)
    throw new UnprocessableError(ERR.reportNotRunnable, 'This report is only available as a PDF export');
  const def = reportDefinition(reportKey);
  if (!def) throw notImplemented(`Report ${reportKey}`);
  const societyId = sidOf(ctx);
  const clock = await societyClock(societyId);
  const today = societyToday(clock.timezone);
  const raw = { ...(input.params ?? {}) };

  // 1. names: date keys of the mode and the report's filters; anything else is 400 (piiClass included, T24-61)
  const allowedDate = DATE_KEYS_OF[meta.dateMode];
  const byName = new Map(def.filters.map(f => [f.name, f]));
  const unknownErrs: FieldError[] = Object.keys(raw)
    .filter(k => !byName.has(k) && !allowedDate.includes(k))
    .map(k => ({ field: k, message: 'Unknown parameter' }));
  if (unknownErrs.length) throw new ValidationError(unknownErrs);

  // 2. filters
  const params: Record<string, unknown> = {};
  const errors: FieldError[] = [];
  for (const f of def.filters) {
    const v = raw[f.name];
    try {
      if (isBlank(v)) {
        if (f.required && f.default === undefined) errors.push({ field: f.name, message: 'Required' });
        params[f.name] = f.default ?? null;
      } else params[f.name] = coerceFilter(f, v);
    } catch (err) {
      if (err instanceof AppError && err.errors) errors.push(...err.errors);
      else throw err;
    }
  }
  if (errors.length) throw new ValidationError(errors);

  // 3. dates (BR-24-6, 7)
  const dates = { from: null as string | null, to: null as string | null, asOf: null as string | null };
  const presets = def.presets ?? presetsFor(meta.dateMode);
  const schedErr = (message: string) =>
    new UnprocessableError(ERR.scheduleInvalid, message, [{ field: 'params', message }]);
  if (meta.dateMode === 'RANGE') {
    const from = raw.from;
    const to = raw.to;
    if (!isBlank(from) && typeof from !== 'string') throw bad('from', 'Must be a date YYYY-MM-DD');
    if (!isBlank(to) && typeof to !== 'string') throw bad('to', 'Must be a date YYYY-MM-DD');
    let preset = isBlank(raw.preset) ? null : String(raw.preset);
    if (!preset)
      preset =
        !isBlank(from) || !isBlank(to) ? 'CUSTOM' : ((meta.defaultPreset as string | null) ?? 'THIS_MONTH');
    if (!presets.includes(preset)) throw bad('preset', `Must be one of: ${presets.join(', ')}`);
    if (preset !== 'CUSTOM' && (!isBlank(from) || !isBlank(to)))
      throw bad(isBlank(from) ? 'to' : 'from', 'Only with preset CUSTOM');
    if (preset === 'CUSTOM' && mode === 'schedule')
      throw schedErr('A scheduled report needs a date preset, not CUSTOM');
    const range = resolveRange(preset as RangePreset, clock, {
      from: (from as string | undefined) || undefined,
      to: (to as string | undefined) || undefined,
    });
    checkRange(range, meta.maxRangeDays, today);
    dates.from = range.from;
    dates.to = range.to;
    params.preset = preset;
    if (preset === 'CUSTOM') {
      params.from = range.from;
      params.to = range.to;
    }
  } else if (meta.dateMode === 'AS_OF') {
    const asOfPresets: readonly string[] = presets.length ? presets : AS_OF_PRESETS;
    if (!isBlank(raw.preset) && !asOfPresets.includes(String(raw.preset)))
      throw bad('preset', `Must be one of: ${asOfPresets.join(', ')}`);
    if (!isBlank(raw.preset) && !isBlank(raw.asOf)) throw bad('asOf', 'Give either preset or asOf');
    const value = String(
      (isBlank(raw.asOf) ? null : raw.asOf) ??
        (isBlank(raw.preset) ? null : raw.preset) ??
        meta.defaultPreset ??
        'TODAY',
    );
    if (asOfPresets.includes(value)) {
      dates.asOf = resolveAsOf(value as AsOfPreset, clock);
    } else {
      if (mode === 'schedule') throw schedErr('A scheduled report needs an as-of preset, not a fixed date');
      checkAsOf(value, today);
      dates.asOf = value;
    }
    params.asOf = value;
  } else if (meta.dateMode === 'FY') {
    const currentStart = fyStartYear(today, clock.fyStartMonth);
    let start = currentStart;
    if (!isBlank(raw.financialYear)) {
      const parsed = typeof raw.financialYear === 'string' ? parseFinancialYear(raw.financialYear) : null;
      if (parsed === null) throw bad('financialYear', 'Must be a financial year like 2026-27');
      if (parsed > currentStart) throw bad('financialYear', 'Must not be in the future');
      if (parsed < Number(LIMITS.minDate.slice(0, 4))) throw bad('financialYear', 'Must be 2000-01 or later');
      if (mode === 'schedule') throw schedErr('A scheduled report uses the current financial year');
      start = parsed;
    }
    const r = fyRange(start, clock.fyStartMonth);
    dates.from = r.from;
    dates.to = r.to;
    params.financialYear = isBlank(raw.financialYear) ? null : raw.financialYear;
  } else if (meta.dateMode === 'MONTH') {
    let month = today.slice(0, 7);
    if (!isBlank(raw.month)) {
      if (typeof raw.month !== 'string' || !MONTH_RE.test(raw.month))
        throw bad('month', 'Must be a month YYYY-MM');
      if (raw.month > month) throw bad('month', 'Must not be in the future');
      if (raw.month < LIMITS.minDate.slice(0, 7)) throw bad('month', 'Must be 2000-01 or later');
      if (mode === 'schedule') throw schedErr('A scheduled report uses the current month');
      month = raw.month;
    }
    const r = monthRange(month);
    dates.from = r.from;
    dates.to = r.to;
    params.month = isBlank(raw.month) ? null : month;
  } else {
    dates.asOf = today;
  }

  // 4. id filters must belong to the society (404 NOT_FOUND)
  for (const f of def.filters) {
    const v = params[f.name];
    if (f.type !== 'ID' || v === null || v === undefined) continue;
    const check = idChecks.get(f.name);
    if (check && !(await check(societyId, v as number))) throw new NotFoundError(ERR.notFound, 'Not found');
  }

  // 5. sort and columns (BR-24-8, 25)
  const sortBy = input.sortBy ?? null;
  if (sortBy && !def.sortWhitelist.includes(sortBy))
    throw bad('sortBy', `Must be one of: ${def.sortWhitelist.join(', ') || '(none)'}`);
  const effSortBy = sortBy ?? def.defaultSort?.sortBy ?? null;
  const sortDir: SortDir =
    input.sortDir ?? (effSortBy && def.defaultSort?.sortBy === effSortBy ? def.defaultSort.sortDir : 'ASC');
  let columns: string[] | null = null;
  if (input.columns?.length) {
    const keys = new Set(def.columns.map(c => c.key));
    const badCols = input.columns.filter(c => !keys.has(c));
    if (badCols.length)
      throw new ValidationError(badCols.map(c => ({ field: 'columns', message: `Unknown column ${c}` })));
    if (new Set(input.columns).size !== input.columns.length)
      throw bad('columns', 'Columns must be distinct');
    columns = [...input.columns];
  }
  return { params, dates, columns, sortBy: effSortBy, sortDir, warnings: [] };
}

/**
 * BR-24-26 (edge case 10): drops params, columns and a sort a saved setup has but the current definition no longer knows, with one
 * warning each. Used by the runner for `savedReportId`; 24.4 calls it when loading a saved report.
 */
export function upgradeSavedSetup(
  reportKey: string,
  setup: { params: Record<string, unknown>; columns: string[] | null; sortBy: string | null },
): { params: Record<string, unknown>; columns: string[] | null; sortBy: string | null; warnings: string[] } {
  const meta = reportMeta(reportKey);
  const def = reportDefinition(reportKey);
  if (!meta || !def) return { ...setup, warnings: [] };
  const warnings: string[] = [];
  const allowed = new Set([...def.filters.map(f => f.name), ...DATE_KEYS_OF[meta.dateMode]]);
  const params: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(setup.params ?? {})) {
    if (allowed.has(k)) params[k] = v;
    else warnings.push(`Filter '${k}' is no longer available`);
  }
  const keys = new Set(def.columns.map(c => c.key));
  let columns = setup.columns;
  if (columns) {
    for (const c of columns.filter(c => !keys.has(c))) warnings.push(`Column '${c}' is no longer available`);
    columns = columns.filter(c => keys.has(c));
    if (!columns.length) columns = null;
  }
  let sortBy = setup.sortBy;
  if (sortBy && !def.sortWhitelist.includes(sortBy)) {
    warnings.push(`Sort '${sortBy}' is no longer available`);
    sortBy = null;
  }
  return { params, columns, sortBy, warnings };
}

// ------------------------------------------------------------------ reading (seams `readPage`, `readAll`)
/** Every row carries every column key of its report (missing ones as null); PHONE / EMAIL re-masked (README D9). */
function shapeRows(
  columns: readonly ColumnDef[],
  rows: Record<string, unknown>[],
  piiClass: PiiClass,
): Record<string, unknown>[] {
  const filled = rows.map(r => {
    const out: Record<string, unknown> = { ...r };
    for (const c of columns) if (!(c.key in out)) out[c.key] = null;
    return out;
  });
  return maskRows(filled, columns, piiClass);
}

function definitionOf(reportKey: string): { meta: ReportMeta; def: ReportDefinition } {
  const meta = reportMeta(reportKey);
  if (!meta) throw new NotFoundError(ERR.reportNotFound, 'Report not found');
  const def = reportDefinition(reportKey);
  if (!def) throw notImplemented(`Report ${reportKey}`);
  return { meta, def };
}

function readInput(
  ctx: Ctx,
  v: ValidatedParams,
  page: { page: number; limit: number },
  opts: { piiClass: PiiClass; deadlineMs: number; buildingIds?: number[] },
): ReadInput {
  return {
    ctx,
    societyId: sidOf(ctx),
    params: v.params,
    dates: v.dates,
    page: page.page,
    limit: page.limit,
    sortBy: v.sortBy,
    sortDir: v.sortDir,
    buildingIds: opts.buildingIds,
    piiClass: opts.piiClass,
    deadlineMs: opts.deadlineMs,
  };
}

/** The `readPage` seam: one page as the runner reads it, masked per `piiClass`; reader timeouts become `504 REPORT_TIMEOUT`. */
export async function readPage(
  ctx: Ctx,
  reportKey: string,
  v: ValidatedParams,
  page: { page: number; limit: number },
  opts: { piiClass: PiiClass; deadlineMs: number; buildingIds?: number[] },
): Promise<ReadResult> {
  const { def } = definitionOf(reportKey);
  const input = readInput(ctx, v, page, opts);
  const r = await read(() => def.read(input), opts.deadlineMs);
  return { ...r, rows: shapeRows(r.columns ?? def.columns, r.rows, opts.piiClass) };
}

/** `422 EXPORT_TOO_LARGE` with one `errors[]` entry per format that would fit (README section 5). */
export function exportTooLarge(
  total: number,
  maxRows: number,
  formats: readonly ExportFormat[],
): UnprocessableError {
  const fits = formats.filter(f => LIMITS.rowLimit[f] >= total);
  return new UnprocessableError(
    ERR.exportTooLarge,
    `This report has ${total} rows, more than the ${maxRows} allowed for this format`,
    fits.map(
      format =>
        ({
          field: 'format',
          message: `${format} allows up to ${LIMITS.rowLimit[format]} rows`,
          format,
        }) as FieldError,
    ),
  );
}

/** The `readAll` seam: every row in pages of `LIMITS.exportPageRows`; `maxRows` is checked on the first page's `total`. */
export async function readAll(
  ctx: Ctx,
  reportKey: string,
  v: ValidatedParams,
  opts: { piiClass: PiiClass; deadlineMs: number; buildingIds?: number[]; maxRows?: number },
): Promise<ReadResult> {
  const { meta } = definitionOf(reportKey);
  const size = LIMITS.exportPageRows;
  const first = await readPage(ctx, reportKey, v, { page: 1, limit: size }, opts);
  if (opts.maxRows !== undefined && first.total > opts.maxRows)
    throw exportTooLarge(first.total, opts.maxRows, meta.exportFormats);
  const rows = [...first.rows];
  for (let p = 2; rows.length < first.total; p++) {
    const next = await readPage(ctx, reportKey, v, { page: p, limit: size }, opts);
    rows.push(...next.rows);
    if (next.rows.length < size) break;
  }
  if (opts.maxRows !== undefined && rows.length > opts.maxRows)
    throw exportTooLarge(rows.length, opts.maxRows, meta.exportFormats);
  return {
    rows,
    total: Math.max(first.total, rows.length),
    totals: first.totals,
    extras: first.extras,
    ...(first.columns ? { columns: first.columns } : {}),
  };
}

// ------------------------------------------------------------------ routes 4, 5, 6
/** Route 4 (8.3): reports the viewer may run, grouped; plan-locked ones only for `settings.subscription.view` holders. */
export async function catalogue(ctx: Ctx): Promise<CatalogueDto> {
  const ent = await getEntitlements(sidOf(ctx));
  const showLocked = ctx.permissions?.has(PERM.subscriptionView) ?? false;
  const groups: CatalogueDto['groups'] = [];
  for (const group of REPORT_GROUPS) {
    const reports: CatalogueDto['groups'][number]['reports'] = [];
    for (const m of REPORT_META.filter(x => x.group === group)) {
      if (!m.requires.every(p => ctx.permissions?.has(p))) continue;
      const available = [m.setKey, ...m.sourceFeatures].every(k => featureAllowed(ent, k, 'read'));
      if (!available && !showLocked) continue;
      reports.push({
        key: m.key,
        name: m.name,
        description: m.description,
        set: m.set,
        plan: m.plan,
        exportFormats: [...m.exportFormats],
        runnable: m.runnable,
        delegated: m.delegated,
        available,
        lockedReason: available ? null : 'FEATURE_NOT_IN_PLAN',
      });
    }
    if (reports.length) groups.push({ group, label: REPORT_GROUP_LABEL[group], reports });
  }
  return { groups };
}

/** Route 5 (8.3): the report definition. */
export async function definition(_ctx: Ctx, meta: ReportMeta): Promise<Record<string, unknown>> {
  const def = reportDefinition(meta.key);
  if (!def) throw notImplemented(`Report definition ${meta.key}`);
  return {
    key: meta.key,
    name: meta.name,
    version: def.version,
    dateMode: meta.dateMode,
    presets: [...(def.presets ?? presetsFor(meta.dateMode))],
    defaultPreset: meta.defaultPreset,
    maxRangeDays: meta.maxRangeDays,
    filters: def.filters.map(f => ({
      name: f.name,
      ...(f.label ? { label: f.label } : {}),
      type: f.type,
      required: Boolean(f.required),
      ...(f.enum ? { enum: [...f.enum] } : {}),
      ...(f.min !== undefined ? { min: f.min } : {}),
      ...(f.max !== undefined ? { max: f.max } : {}),
      ...(f.default !== undefined ? { default: f.default } : {}),
    })),
    columns: def.columns.map(c => ({
      key: c.key,
      label: c.label,
      type: c.type,
      sortable: c.sortable ?? def.sortWhitelist.includes(c.key),
      defaultVisible: c.defaultVisible ?? true,
      pii: PII_COLUMN_TYPES.includes(c.type),
    })),
    sortWhitelist: [...def.sortWhitelist],
    defaultSort: def.defaultSort,
    exportFormats: [...meta.exportFormats],
    rowLimits: { ...LIMITS.rowLimit },
    drill: def.drill.map(d => ({ ...d, params: [...d.params] })),
  };
}

const COMMON_RUN_KEYS = new Set(['page', 'limit', 'sortBy', 'sortDir', 'columns', 'savedReportId', 'fresh']);

/** `savedReportId` of the run query: own reports or SHARED with the caller's role (404 otherwise; 402 without the saved feature). */
async function savedSetupFor(ctx: Ctx, reportKey: string, id: number): Promise<SavedReport> {
  const societyId = sidOf(ctx);
  const ent = await getEntitlements(societyId);
  if (!featureAllowed(ent, ENT.savedFilters, 'read'))
    throw await featureNotInPlan(ent, ENT.savedFilters as Parameters<typeof featureNotInPlan>[1]);
  const saved = await SavedReport.findOne({ where: { id, societyId } });
  const mine = saved && saved.ownerUserId === ctx.user?.id;
  const shared =
    saved &&
    saved.visibility === 'SHARED' &&
    Boolean(ctx.membership?.roleKey && (saved.sharedRoleKeysJson ?? []).includes(ctx.membership.roleKey));
  if (!saved || saved.reportKey !== reportKey || !(mine || shared))
    throw new NotFoundError(ERR.notFound, 'Not found');
  return saved;
}

/** Route 6 (6.1, 8.4): validate, resolve, cache, read, mask, drill, totals. */
export async function run(ctx: Ctx, meta: ReportMeta, q: RunQuery): Promise<RunDto> {
  const societyId = sidOf(ctx);
  if (!meta.runnable)
    throw new UnprocessableError(ERR.reportNotRunnable, 'This report is only available as a PDF export');
  const { def } = definitionOf(meta.key);
  const explicit: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(q as Record<string, unknown>))
    if (!COMMON_RUN_KEYS.has(k) && v !== undefined) explicit[k] = v;

  let base: {
    params: Record<string, unknown>;
    columns: string[] | null;
    sortBy: string | null;
    sortDir: SortDir | null;
  } = { params: {}, columns: null, sortBy: null, sortDir: null };
  const warnings: string[] = [];
  let saved: SavedReport | null = null;
  if (q.savedReportId) {
    saved = await savedSetupFor(ctx, meta.key, q.savedReportId);
    const up = upgradeSavedSetup(meta.key, {
      params: saved.paramsJson ?? {},
      columns: saved.columnsJson ?? null,
      sortBy: saved.sortBy ?? null,
    });
    warnings.push(...up.warnings);
    // explicit date keys replace the saved date setup as a whole (a saved CUSTOM range must not mix with a new preset)
    const dateGiven = DATE_KEYS.some(k => k in explicit);
    const savedParams = Object.fromEntries(
      Object.entries(up.params).filter(
        ([k, v]) => v !== null && !(dateGiven && (DATE_KEYS as readonly string[]).includes(k)),
      ),
    );
    base = { params: savedParams, columns: up.columns, sortBy: up.sortBy, sortDir: saved.sortDir ?? null };
  }
  const v = await validateParams(
    ctx,
    meta.key,
    {
      params: { ...base.params, ...explicit },
      columns: q.columns ?? base.columns,
      sortBy: q.sortBy ?? base.sortBy,
      sortDir: q.sortDir ?? (q.sortBy ? null : base.sortDir),
    },
    'run',
  );
  v.warnings.push(...warnings);

  const piiClass = piiClassFor(ctx);
  const buildingIds: number[] | undefined = undefined; // module 03 has no member building scope yet (BR-24-12): society-wide
  const ent = await getEntitlements(societyId);
  const drills = featureAllowed(ent, ENT.drillDown, 'read');
  const page = q.page ?? 1;
  const limit = q.limit ?? LIMITS.pageDefault;
  const clock = await societyClock(societyId);

  const versions = await domainVersions(societyId, meta.domains);
  const key = resultKey(
    societyId,
    meta.key,
    {
      params: v.params,
      dates: v.dates,
      page,
      limit,
      sortBy: v.sortBy,
      sortDir: v.sortDir,
      drills,
      version: def.version,
    },
    { piiClass, buildingIds },
    versions,
  );
  const deadlineMs = readOpts('interactive', { fresh: q.fresh }).deadlineMs;
  const { value, freshness } = await cachedRun(
    key,
    ttlOf(meta.ttl),
    async () => {
      const input = readInput(ctx, v, { page, limit }, { piiClass, deadlineMs, buildingIds });
      const r = await read(() => def.read(input), deadlineMs);
      const cols = r.columns ?? def.columns;
      const rows = shapeRows(cols, r.rows, piiClass).map(row => {
        const d = drills && def.rowDrill ? def.rowDrill(row, input) : null;
        return d ? { ...row, drill: d } : row;
      });
      return {
        generatedAt: now().toISOString(),
        rows,
        total: r.total,
        totals: r.totals ?? {},
        extras: r.extras ?? null,
        columns: r.columns ? r.columns.map(c => ({ ...c })) : null,
      };
    },
    { bypass: Boolean(q.fresh) },
  );
  if (saved)
    await SavedReport.update({ lastRunAt: now() }, { where: { id: saved.id, societyId }, silent: true });

  // 24.3 views (ops.helpdesk_sla) carry their own columns: `result.columns ?? def.columns` (README 4.2)
  const resultCols: readonly ColumnDef[] = value.columns ?? def.columns;
  const colByKey = new Map(resultCols.map(c => [c.key, c]));
  const chosen = v.columns?.filter(k => colByKey.has(k));
  const visible = chosen?.length
    ? chosen
    : resultCols.filter(c => c.defaultVisible !== false).map(c => c.key);
  return {
    reportKey: meta.key,
    title: meta.name,
    version: def.version,
    generatedAt: value.generatedAt,
    asOf: v.dates.asOf ?? societyToday(clock.timezone),
    from: v.dates.from,
    to: v.dates.to,
    timezone: clock.timezone,
    params: v.params,
    freshness,
    columns: visible.map(k => {
      const c = colByKey.get(k)!;
      return { key: c.key, label: c.label, type: c.type };
    }),
    rows: value.rows as RunDto['rows'],
    totals: value.totals,
    warnings: v.warnings,
    ...(value.extras ? { extras: value.extras } : {}),
    pagination: pagination(page, limit, value.total),
  };
}

// ------------------------------------------------------------------ seams
/** Installs the 24.2 seams; called at import and again by `registerReports()` (tests reset the seams with `resetReportsSeams()`). */
export function installRunnerSeams(): void {
  setReportsSeams({ validateParams, readPage, readAll });
}
installRunnerSeams();
