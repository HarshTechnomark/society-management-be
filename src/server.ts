import 'dotenv/config';
import { createApp } from './app';
import { env } from './lib/env';
import { logger } from './lib/logger';
import { closeDb, sequelize } from './models';
import { registerAuthJobs } from './modules/auth/auth.jobs';
import { registerAccessControl } from './modules/access-control/access-control.public';
import { registerSubscriptions } from './modules/subscriptions/subscriptions.public';
import { registerSocieties } from './modules/societies/societies.public';
import { registerPlatformBilling } from './modules/platform-billing/platform-billing.public';
import { registerPlatformOps } from './modules/platform-ops/platform-ops.public';
import { registerSocietySetup } from './modules/society-setup/society-setup.public';
import { wireApprovalsPorts } from './modules/approvals/approvals.wire';
import { wireDocumentsPorts } from './modules/documents/documents.wire';
import { wireReportsPorts } from './modules/reports/reports.wire';
import { registerReports } from './modules/reports/reports.public';
import { registerResident } from './modules/resident/resident.public';
import { registerResidents } from './modules/residents/residents.public';
import { registerCommittee } from './modules/committee/committee.public';
import { registerAccounts } from './modules/accounts/accounts.public';
import { registerBilling } from './modules/billing/billing.public';
import { registerPayments } from './modules/payments/payments.public';
import { registerCommunication } from './modules/communication/communication.public';
import { registerHelpdesk } from './modules/helpdesk/helpdesk.public';
import { registerGate } from './modules/gate/gate.public';
import { registerAmenities } from './modules/amenities/amenities.public';
import { registerParking } from './modules/parking/parking.public';
import { registerStaff } from './modules/staff/staff.public';
import { registerVendors } from './modules/vendors/vendors.public';
import { registerGovernance } from './modules/governance/governance.public';
import { registerDocuments } from './modules/documents/documents.public';
import { registerApprovals } from './modules/approvals/approvals.public';
import { assertCatalogueComplete } from './modules/subscriptions/subscriptions.seed';
import { startWorkers, stopWorkers, usesRedis } from './lib/queue';
import { closeRedis } from './lib/kv';

async function main(): Promise<void> {
  const e = env(); // fails fast with the name of every bad variable
  await sequelize.authenticate();
  logger.info('database connected');

  // Without Redis the jobs run in this process; with Redis `npm run start:worker` runs them.
  registerAuthJobs();
  registerAccessControl();
  registerSubscriptions();
  registerSocieties();
  registerPlatformBilling();
  registerPlatformOps();
  registerSocietySetup();
  wireApprovalsPorts(); // module 14: real approvals engine behind every placeholder port, before the modules register their types
  wireDocumentsPorts(); // module 23: real documents / registers / rule book / compliance behind the module 03, 09, 19, 21 and 22 ports
  wireReportsPorts(); // module 24: real reportsCache.touch behind the module 09, 11, 12, 13, 15, 17-21 ports and the 16 / 23 audit hook
  registerResidents();
  registerCommittee();
  registerAccounts(); // before registerBilling(): installs the real journal behind the module 11 and 12 ports
  registerBilling();
  registerPayments();
  registerApprovals();
  registerHelpdesk(); // module 15: export provider, purge handler, queue, unit guard
  registerCommunication(); // module 16: the real notify() engine, export provider, purge handler, queue `communication`
  registerGate(); // module 17: templates, export provider, purge handler, queue `gate`, module 05/08/09/13 hooks
  registerAmenities(); // module 18: templates, export provider, purge handler, queue `amenities`, module 08/12/13/14 hooks
  registerParking(); // module 19: templates, export provider, purge handler, queue `parking`, module 08 unit guard, module 09 hook
  registerStaff(); // module 20: templates, export provider, purge handler, queue `staff`, module 17 staff port, module 15 staff directory
  registerVendors(); // module 21: templates, export provider, purge handler, approval types, unit guard, staff/helpdesk/accounts readers, queue `vendors`
  registerGovernance(); // module 22: templates, export provider, purge handler, MINUTES approval type, module 16 VOTE target, queue `governance`
  registerDocuments(); // module 23: templates, export provider, purge + retention handlers, 3 approval types, queue `documents`
  registerReports(); // module 24: queue `reports`, export provider, purge handler, limit.scheduled_reports usage provider
  registerResident(); // module 25: queue `resident` (personal export, expiry), module 02 anonymisation hook
  await assertCatalogueComplete(); // every catalogue key has a row in every plan version (module 04)
  if (!usesRedis()) await startWorkers();

  const server = createApp().listen(e.PORT, () =>
    logger.info({ port: e.PORT, env: e.NODE_ENV }, 'society-api listening'),
  );

  const shutdown = (signal: string) => {
    logger.info({ signal }, 'shutting down');
    server.close(async () => {
      await stopWorkers();
      await closeRedis();
      await closeDb();
      process.exit(0);
    });
    setTimeout(() => process.exit(1), 10_000).unref();
  };
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));
}

main().catch(err => {
  logger.fatal({ err }, 'failed to start');
  process.exit(1);
});
