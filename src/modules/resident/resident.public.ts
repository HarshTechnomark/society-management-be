import { registerProcessor, registerQueue, registerRepeatable } from '../../lib/queue';
import { setAuthPorts } from '../auth/auth.public';
import { JOBS, RESIDENT_QUEUE } from './resident.constants';
import { onUserAnonymised, runBuildExport, runExpireExports } from './resident.export.service';

/** 9.4 hook module 02 calls inside the anonymisation transaction. */
export const residentApp = { onUserAnonymised };

let registered = false;
/**
 * Module 25 start-up (server and worker): queue `resident` with its two jobs (9.1) and the module 02 anonymisation hook. No export
 * provider or purge handler: `resident_preferences` is user-level (spec 13, README D7). Idempotent.
 */
export function registerResident(): void {
  registerQueue(RESIDENT_QUEUE, 'Resident app: personal data exports and their expiry', 2);
  setAuthPorts({ residentApp });
  if (registered) return;
  registered = true;
  registerProcessor(RESIDENT_QUEUE, JOBS.buildExport, data => runBuildExport(data));
  registerProcessor(RESIDENT_QUEUE, JOBS.expireExports, () => runExpireExports());
  registerRepeatable(RESIDENT_QUEUE, JOBS.expireExports, { dailyAtIst: '03:00' });
}
