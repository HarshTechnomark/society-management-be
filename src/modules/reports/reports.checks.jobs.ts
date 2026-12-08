import { JOBS } from './reports.constants';
import { reconcileJob } from './reports.checks.service';
import { setJobSlot } from './reports.jobs';
import { writeRiskScores } from './reports.risk';

/**
 * Part 24.5 job slots (9.1): `reports:reconcile` (03:40 local, every society not CLOSED in ACTIVE / TRIAL / PAST_DUE) and
 * `reports:risk-score` (02:00 local, Premium societies: the foundation's plan gate `reports.default_risk_score`). Both are read-only for
 * other modules; the risk job upserts its own `kpi_snapshots` rows.
 */
export function registerCheckJobs(): void {
  setJobSlot(JOBS.reconcile, async societyId => {
    await reconcileJob(societyId);
  });
  setJobSlot(JOBS.riskScore, async societyId => {
    await writeRiskScores(societyId);
  });
}
