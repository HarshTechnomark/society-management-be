import { registerGateConsoleExports } from './gate-console.export';
import { registerGateConsoleJobs } from './gate-console.jobs';
import { registerGateConsoleTemplates } from './gate-console.notify.templates';

/**
 * Start-up hook of module 27 (called from `registerModules()`, after `registerGate()`, which registers the `gate` queue): templates
 * `gate.sync_rejected` and `gate.device_clock_wrong`, export provider and purge handler `gate-sync` (order 141), jobs
 * `gate:sync-batch-purge` and `gate:sync-stale-sweep`. Idempotent.
 */
export function registerGateConsole(): void {
  registerGateConsoleTemplates();
  registerGateConsoleExports();
  registerGateConsoleJobs();
}
