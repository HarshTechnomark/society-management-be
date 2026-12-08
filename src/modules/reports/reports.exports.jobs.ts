import { JOBS } from './reports.constants';
import { setJobSlot } from './reports.jobs';
import { cleanupExports, runExportJob } from './reports.exports.service';
import { dispatchSchedules, runSchedule } from './reports.schedules.run';

/** Part 24.4 job slots (9.1): `export`, `export-cleanup`, `schedule-dispatch`, `scheduled-run`. Called by `registerReportsJobs()`. */
export function registerExportJobs(): void {
  setJobSlot(JOBS.export, runExportJob);
  setJobSlot(JOBS.exportCleanup, async () => {
    await cleanupExports();
  });
  setJobSlot(JOBS.scheduleDispatch, async () => {
    await dispatchSchedules();
  });
  setJobSlot(JOBS.scheduledRun, runSchedule);
}
