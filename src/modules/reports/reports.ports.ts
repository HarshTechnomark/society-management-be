import { AppError } from '../../utils/errors';
import type { Ctx } from '../../types/context';
import { ERR, type ExportFormat, type PackSection, type PiiClass, type SortDir } from './reports.constants';
import type { ReadResult, ResolvedDates } from './reports.registry';

/**
 * Seams between the parts of module 24 (README section 1). The part named on each seam sets it with `setReportsSeams({...})` from its own
 * file at import time; until then the default answers `501 NOT_IMPLEMENTED`. Tests of another part may set a fake.
 */
export const notImplemented = (what: string): AppError =>
  new AppError(501, ERR.notImplemented, `${what} is not implemented yet`);

export interface ValidatedParams {
  /** Report filters after defaults, presets kept as presets (BR-24-21). */
  params: Record<string, unknown>;
  dates: ResolvedDates;
  columns: string[] | null;
  sortBy: string | null;
  sortDir: SortDir;
  warnings: string[];
}
export interface AnomalyResult {
  flagged: boolean;
  zScore: string;
  text: string;
}

export interface ReportsSeams {
  /**
   * 24.2: validates and resolves a report's params like a run (without paging): unknown keys, filter types, presets of the date mode,
   * `CUSTOM` dates, sort whitelist and column keys. `mode` `schedule` also rejects `CUSTOM` (422 SCHEDULE_INVALID); `saved` keeps presets.
   */
  validateParams(
    ctx: Ctx,
    reportKey: string,
    input: {
      params?: Record<string, unknown>;
      columns?: string[] | null;
      sortBy?: string | null;
      sortDir?: SortDir | null;
    },
    mode: 'run' | 'export' | 'saved' | 'schedule',
  ): Promise<ValidatedParams>;
  /** 24.2: reads one page of a report as the runner does (masked per `piiClass`), for exports (24.4) and the committee pack (24.5). */
  readPage(
    ctx: Ctx,
    reportKey: string,
    v: ValidatedParams,
    page: { page: number; limit: number },
    opts: { piiClass: PiiClass; deadlineMs: number; buildingIds?: number[] },
  ): Promise<ReadResult>;
  /**
   * 24.2 (additive): reads EVERY row of a report (pages of `LIMITS.exportPageRows` through `readPage`), for exports (24.4), schedules and the
   * committee pack (24.5). Throws `422 EXPORT_TOO_LARGE` when `total` exceeds `maxRows` (checked on the first page, before reading the rest).
   */
  readAll(
    ctx: Ctx,
    reportKey: string,
    v: ValidatedParams,
    opts: { piiClass: PiiClass; deadlineMs: number; buildingIds?: number[]; maxRows?: number },
  ): Promise<ReadResult>;
  /** 24.5: renders the committee pack PDF for `month`; failing sections become "Data unavailable" (BR-24-30 of 5.3.1). */
  renderCommitteePack(
    ctx: Ctx,
    societyId: number,
    input: { month: string; sections: PackSection[]; format: ExportFormat },
  ): Promise<{ content: Buffer; failedSections: PackSection[] }>;
  /** 24.5: BR-24-42 anomaly of a daily series (ascending); null when fewer than 60 points, σ = 0 or not flagged-capable. */
  anomalyOf(kpiKey: string, points: { date: string; value: number }[]): AnomalyResult | null;
}

const defaults: ReportsSeams = {
  validateParams: async () => {
    throw notImplemented('Report parameter validation (24.2)');
  },
  readPage: async () => {
    throw notImplemented('Report reading (24.2)');
  },
  readAll: async () => {
    throw notImplemented('Report reading (24.2)');
  },
  renderCommitteePack: async () => {
    throw notImplemented('Committee pack (24.5)');
  },
  anomalyOf: () => null,
};
let seams: ReportsSeams = { ...defaults };
export const reportsSeams = (): ReportsSeams => seams;
export function setReportsSeams(patch: Partial<ReportsSeams>): void {
  seams = { ...seams, ...patch };
}
/** Test helper. */
export function resetReportsSeams(): void {
  seams = { ...defaults };
}
