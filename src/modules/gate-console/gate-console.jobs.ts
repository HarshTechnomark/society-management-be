import { QueryTypes } from 'sequelize';
import { sequelize } from '../../models';
import { addMs, now } from '../../lib/clock';
import { logger } from '../../lib/logger';
import { registerProcessor, registerRepeatable } from '../../lib/queue';
import { isJobAllowed } from '../societies/societies.public';
import { GATE_QUEUE, JOBS, LIMITS } from './gate-console.constants';
import { sweepStaleBatches } from './gate-console.batch.service';

/**
 * Spec 27 section 9.1 (queue `gate`, module 01 defaults: 5 attempts, ids-only payloads). Both jobs skip CLOSED societies and run for
 * SUSPENDED ones (tag `safety`), because the batch route works while a society is suspended (BR-27-40).
 */
const TAG = 'safety' as const;

/** Societies (with batch rows) a job may touch now. */
async function allowedSocieties(sql: string, replacements: Record<string, unknown>): Promise<number[]> {
  const rows = await sequelize.query<{ societyId: number; status: string }>(
    `SELECT DISTINCT b.societyId, s.status FROM offline_sync_batches b JOIN societies s ON s.id = b.societyId WHERE ${sql}`,
    { replacements, type: QueryTypes.SELECT },
  );
  return rows.filter(r => isJobAllowed(r.status as never, TAG)).map(r => Number(r.societyId));
}

/** `gate:sync-batch-purge` (BR-27-42): deletes rows received more than 90 days ago, 1,000 per loop. Returns the deleted count. */
export async function runSyncBatchPurge(): Promise<number> {
  const cutoff = addMs(now(), -LIMITS.retentionDays * 86_400_000);
  const ids = await allowedSocieties('b.receivedAt < :cutoff', { cutoff });
  let total = 0;
  for (const societyId of ids)
    for (;;) {
      const [, meta] = await sequelize.query(
        `DELETE FROM offline_sync_batches WHERE societyId = :societyId AND receivedAt < :cutoff ORDER BY id LIMIT ${LIMITS.purgeBatch}`,
        { replacements: { societyId, cutoff } },
      );
      const n = Number((meta as { affectedRows?: number })?.affectedRows ?? 0);
      total += n;
      if (n < LIMITS.purgeBatch) break;
    }
  return total;
}

/** `gate:sync-stale-sweep`: PROCESSING batches started more than 15 minutes ago become FAILED with `completedAt` (no audit row). */
export async function runSyncStaleSweep(): Promise<number> {
  const cutoff = addMs(now(), -LIMITS.staleMinutes * 60_000);
  const ids = await allowedSocieties("b.status = 'PROCESSING' AND b.processingStartedAt < :cutoff", {
    cutoff,
  });
  return ids.length ? sweepStaleBatches(ids) : 0;
}

const safely = (name: string, fn: () => Promise<unknown>) => async () => {
  try {
    await fn();
  } catch (err) {
    logger.error({ err, job: name }, 'gate-console job failed');
    throw err;
  }
};

/** Idempotent (processors and repeatables are keyed by job name). */
export function registerGateConsoleJobs(): void {
  registerProcessor(GATE_QUEUE, JOBS.purge, safely(JOBS.purge, runSyncBatchPurge));
  registerRepeatable(GATE_QUEUE, JOBS.purge, { dailyAtIst: '03:10' });
  registerProcessor(GATE_QUEUE, JOBS.staleSweep, safely(JOBS.staleSweep, runSyncStaleSweep));
  registerRepeatable(GATE_QUEUE, JOBS.staleSweep, { everyMs: 10 * 60_000 });
}
