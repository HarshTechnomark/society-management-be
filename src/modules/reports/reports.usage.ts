import { ScheduledReport } from '../../models';

/** 9.4 `registerUsageProvider('limit.scheduled_reports', countSchedules)`: every schedule of the society (any status) holds a slot. */
export const countSchedules = (societyId: number): Promise<number> =>
  ScheduledReport.count({ where: { societyId } });
