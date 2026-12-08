import { entitlements } from '../subscriptions/subscriptions.public';
import { LIMIT_SCHEDULES } from './reports.constants';
import { registerReportsJobs } from './reports.jobs';
import { registerReportsExports } from './reports.exports-provider';
import { registerReportsPurge } from './reports.purge';
import { countSchedules } from './reports.usage';
import './reports.definitions';
import { installRunnerSeams } from './reports.runner.service';

/**
 * Public API of module 24 (5.4 "offers one function back", 17 cross-module). Other modules import ONLY this file.
 * - `reportsCache.touch(societyId, domain)`: INCR of the domain counter; installed into the owners' ports by `wireReportsPorts()`.
 * - `kpiSnapshots.series(kpiKey, days)`: platform series for module 07.
 * - `upsertKpiSnapshots`, `snapshotSeries`: snapshot store (24.1, 24.5).
 */
export { reportsCache } from './reports.cache';
export { kpiSnapshots, snapshotSeries, upsertKpiSnapshots } from './reports.snapshots-store';
export { KPI_META, REPORT_META } from './reports.registry';

/** Boot registrations (9.4): queue and jobs, module 05 export provider and purge handler, module 04 usage provider. Idempotent. */
export function registerReports(): void {
  installRunnerSeams(); // 24.2 seams (validateParams, readPage, readAll)
  registerReportsJobs();
  registerReportsExports();
  registerReportsPurge();
  entitlements.registerUsageProvider(LIMIT_SCHEDULES as never, countSchedules);
}
