import type {
  CheckId,
  CheckStatus,
  ExportFormat,
  ExportStatus,
  Frequency,
  Layout,
  PauseReason,
  RunStatus,
  ScheduleStatus,
  SortDir,
  TileState,
  TileUnit,
  Visibility,
} from './reports.constants';
import type { Freshness } from './reports.cache';
import type { PageMeta } from '../../utils/pagination';

/** Response DTOs of README section 4 (the FE contract). Parts return exactly these shapes. */

export type Drill =
  { type: 'REPORT'; reportKey: string; params: Record<string, unknown> } | { type: 'ROUTE'; route: string };
export type RowDrill = { reportKey: string; params: Record<string, unknown> };

export type Tile =
  | {
      key: string;
      label: string;
      state: Extract<TileState, 'OK'>;
      value: number | string | null;
      unit: TileUnit;
      secondary?: { label: string; value: number | string | null; unit: TileUnit; of?: number };
      drill: Drill | null;
    }
  | { key: string; label: string; state: Extract<TileState, 'ERROR'>; errorCode: string };
export interface TodayDto {
  asOf: string;
  timezone: string;
  layout: Layout;
  balance: {
    totalPaise: number;
    inBankPaise: number;
    clearingPaise: number;
    cashPaise: number;
    chequesPaise: number;
    lastChangedAt: string | null;
    freshness: 'LIVE';
    drill: Drill;
  } | null;
  tiles: Tile[];
  locked: { key: string; featureKey: string }[];
}
export interface KpiItemDto {
  key: string;
  label: string;
  unit: string;
  definition: string;
  drill: Drill | null;
  anomaly: boolean;
  /** Trend dimensions besides `ALL`: `['building']` for the per-building KPIs (BR-24-39), else `[]`. */
  dimensions: 'building'[];
  value: number | null;
  asOf: string | null;
}
export interface TrendDto {
  kpiKey: string;
  unit: string;
  dimensionKey: string;
  points: { date: string; value: number }[];
  anomaly: { flagged: boolean; zScore: string; text: string } | null;
}
export interface PlatformTrendDto {
  kpiKey: string;
  unit: string;
  points: { date: string; value: number }[];
}

export interface CatalogueDto {
  groups: {
    group: string;
    label: string;
    reports: {
      key: string;
      name: string;
      description: string;
      set: string;
      plan: string;
      exportFormats: ExportFormat[];
      runnable: boolean;
      delegated: boolean;
      available: boolean;
      lockedReason: 'FEATURE_NOT_IN_PLAN' | null;
    }[];
  }[];
}
export interface RunColumn {
  key: string;
  label: string;
  type: string;
}
export interface RunDto {
  reportKey: string;
  title: string;
  version: number;
  generatedAt: string;
  asOf: string | null;
  from: string | null;
  to: string | null;
  timezone: string;
  params: Record<string, unknown>;
  freshness: Freshness;
  columns: RunColumn[];
  rows: (Record<string, unknown> & { drill?: RowDrill })[];
  totals: Record<string, unknown>;
  warnings: string[];
  extras?: Record<string, unknown>;
  pagination: PageMeta;
}

export interface ExportJobDto {
  jobId: string;
  status: ExportStatus;
  reportKey: string;
  reportName: string;
  format: ExportFormat;
  rows: number;
  progressPct: number;
  fileId: number | null;
  fileName: string | null;
  sizeBytes: number | null;
  requestedAt: string;
  finishedAt: string | null;
  expiresAt: string | null;
  errorCode: string | null;
  failedSections: string[];
}
/** KV state `reports:export:<jobId>` (9.5); never returned as is (ids and numbers only, no personal data). */
export interface ExportState extends Omit<ExportJobDto, 'reportName'> {
  societyId: number;
  userId: number;
  /** Validated setup the job re-reads (ids, presets and filter values only). */
  params: Record<string, unknown>;
  columns: string[] | null;
  sortBy: string | null;
  sortDir: SortDir;
  piiMasked: boolean;
  scheduleId: number | null;
}

export interface SavedReportDto {
  id: number;
  name: string;
  reportKey: string;
  reportName: string;
  reportVersion: number;
  params: Record<string, unknown>;
  columns: string[] | null;
  sortBy: string | null;
  sortDir: SortDir;
  visibility: Visibility;
  sharedRoleKeys: string[] | null;
  ownerUserId: number;
  ownerName: string | null;
  isMine: boolean;
  lastRunAt: string | null;
  version: number;
  warnings: string[];
  unavailable: boolean;
  createdAt: string;
  updatedAt: string;
}
export interface ScheduleDto {
  id: number;
  name: string;
  reportKey: string;
  reportName: string;
  savedReportId: number | null;
  params: Record<string, unknown>;
  columns: string[] | null;
  sortBy: string | null;
  sortDir: SortDir;
  format: ExportFormat;
  frequency: Frequency;
  dayOfWeek: number | null;
  dayOfMonth: number | null;
  timeOfDay: string;
  recipients: ({ type: 'ROLE'; roleKey: string } | { type: 'USER'; userId: number; name: string | null })[];
  status: ScheduleStatus;
  pauseReason: PauseReason | null;
  nextRunAt: string | null;
  nextRuns: string[];
  lastRunAt: string | null;
  lastRunStatus: RunStatus | null;
  lastRunSkipped: number;
  lastError: string | null;
  consecutiveFailures: number;
  lastExportFileId: number | null;
  lastExportExpiresAt: string | null;
  ownerUserId: number;
  ownerName: string | null;
  isMine: boolean;
  version: number;
  createdAt: string;
  updatedAt: string;
}
export interface CheckDto {
  id: CheckId;
  name: string;
  status: CheckStatus;
  leftPaise?: number;
  rightPaise?: number;
  differencePaise?: number;
  details?: Record<string, unknown>[];
  reason?: string;
  owners: { left: string; right: string };
  reportKey: string | null;
}
export interface ReconciliationDto {
  generatedAt: string;
  asOf: string;
  overall: 'PASS' | 'FAIL';
  checks: CheckDto[];
}
export interface ListResult<T> {
  data: T[];
  pagination: PageMeta;
}
