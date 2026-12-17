import { communicationPlatformRoutes } from './modules/communication/communication.platform.routes';
import { amenitiesBookingRoutes } from './modules/amenities/amenities.booking.routes';
import { parkingSlotsRoutes } from './modules/parking/parking.slots.routes';
import { parkingAllotmentsRoutes } from './modules/parking/parking.allotments.routes';
import { parkingVehiclesRoutes } from './modules/parking/parking.vehicles.routes';
import { parkingStickersRoutes } from './modules/parking/parking.stickers.routes';
import { parkingLookupRoutes } from './modules/parking/parking.lookup.routes';
import { parkingMeRoutes } from './modules/parking/parking.me.routes';
import express, { type Express } from 'express';
import helmet from 'helmet';
import cors from 'cors';
import cookieParser from 'cookie-parser';
import { env } from './lib/env';
import { requestId } from './middlewares/requestId.middleware';
import { errorHandler, notFoundHandler } from './middlewares/error.middleware';
import { healthRoutes } from './modules/health/health.routes';
import { appContext } from './middlewares/appContext.middleware';
import { csrfMiddleware } from './middlewares/csrf.middleware';
import { authMiddleware } from './middlewares/auth.middleware';
import { authRoutes, meSecurityRoutes } from './modules/auth/auth.routes';
import { noStore } from './modules/auth/auth.controller';
import { devRoutes } from './modules/dev/dev.routes';
import { accessControlRoutes } from './modules/access-control/access-control.routes';
import { authArea, publicRoute } from './middlewares/permission.middleware';
import { subscriptionsRoutes } from './modules/subscriptions/subscriptions.routes';
import { societiesRoutes } from './modules/societies/societies.routes';
import { platformBillingRoutes } from './modules/platform-billing/platform-billing.routes';
import { platformOpsRoutes } from './modules/platform-ops/platform-ops.routes';
import { societySetupRoutes } from './modules/society-setup/society-setup.routes';
import { residentsRoutes } from './modules/residents/residents.routes';
import { residentsPart2Routes } from './modules/residents/residents.part2.routes';
import { committeeRoutes } from './modules/committee/committee.routes';
import { billingRunsRoutes } from './modules/billing/billing.runs.routes';
import { billingSimRoutes } from './modules/billing/billing.sim.routes';
import { billingSetupRoutes } from './modules/billing/billing.setup.routes';
import { billingLedgerRoutes } from './modules/billing/billing.ledger.routes';
import { billingDuesRoutes } from './modules/billing/billing.dues.routes';
import { billingResidentRoutes } from './modules/billing/billing.resident.routes';
import { accountsBalanceRoutes } from './modules/accounts/accounts.balance.routes';
import { accountsLedgerRoutes } from './modules/accounts/accounts.ledger.routes';
import { accountsOpeningRoutes } from './modules/accounts/accounts.opening.routes';
import { paymentsAdminRoutes } from './modules/payments/payments.admin.routes';
import { paymentsOnlineRoutes } from './modules/payments/payments.online.routes';
import { billingInvoicesRoutes } from './modules/billing/billing.invoices.routes';
import { paymentsRefundRoutes } from './modules/payments/payments.refunds.routes';
import { paymentsAutopayRoutes } from './modules/payments/payments.autopay.routes';
import { paymentsOfflineRoutes } from './modules/payments/payments.offline.routes';
import { accountsSettlementRoutes } from './modules/accounts/accounts.settlements.routes';
import { accountsStatementRoutes } from './modules/accounts/accounts.statements.routes';
import { paymentsCollectionsRoutes } from './modules/payments/payments.collections.routes';
import { accountsJournalRoutes } from './modules/accounts/accounts.journal.routes';
import { accountsExpensesRoutes } from './modules/accounts/accounts.expenses.routes';
import { accountsDepositsRoutes } from './modules/accounts/accounts.deposits.routes';
import { accountsPeriodsRoutes } from './modules/accounts/accounts.periods.routes';
import { accountsReportsRoutes } from './modules/accounts/accounts.reports.routes';
import { accountsFundsRoutes } from './modules/accounts/accounts.funds.routes';
import { accountsBankRoutes } from './modules/accounts/accounts.bank.routes';
import { approvalsHistoryRoutes } from './modules/approvals/approvals.history.routes';
import { approvalsInboxRoutes } from './modules/approvals/approvals.inbox.routes';
import { approvalsResidentRoutes } from './modules/approvals/approvals.resident.routes';
import { helpdeskSetupRoutes } from './modules/helpdesk/helpdesk.setup.routes';
import { approvalsRulesRoutes } from './modules/approvals/approvals.rules.routes';
import { helpdeskAdminRoutes } from './modules/helpdesk/helpdesk.admin.routes';
import { helpdeskMeRoutes } from './modules/helpdesk/helpdesk.me.routes';
import { noticeRoutes } from './modules/communication/communication.notices.routes';
import { emergencyRoutes } from './modules/communication/communication.emergency.routes';
import { communicationGateRoutes } from './modules/communication/communication.gate.routes';
import { surveyRoutes } from './modules/communication/communication.surveys.routes';
import { communicationMeRoutes } from './modules/communication/communication.me.routes';
import { communicationInboxRoutes } from './modules/communication/communication.inbox.routes';
import { communicationPrefsRoutes } from './modules/communication/communication.prefs.routes';
import { communicationPushRoutes } from './modules/communication/communication.push.routes';
import { gateMeRoutes } from './modules/gate/gate.me.routes';
import { gateAdminRoutes } from './modules/gate/gate.admin.routes';
import { gateVisitorRoutes } from './modules/gate/gate.gatevisitors.routes';
import { gateDevicesRoutes } from './modules/gate/gate.devices.routes';
import { gateShiftsRoutes } from './modules/gate/gate.shifts.routes';
import { gatePatrolRoutes } from './modules/gate/gate.patrol.routes';
import { gateSosRoutes } from './modules/gate/gate.sos.routes';
import { gateIncidentRoutes } from './modules/gate/gate.incidents.routes';
import { gateCardRoutes } from './modules/gate/gate.cards.routes';
import { gateKeyRoutes } from './modules/gate/gate.keys.routes';
import { gateDeliveryRoutes } from './modules/gate/gate.gatedeliveries.routes';
import { gateBootstrapRoutes } from './modules/gate/gate.bootstrap.routes';
import { reportsRoutes } from './modules/reports/reports.routes';
import { residentRoutes } from './modules/resident/resident.routes';
import { amenitiesCatalogueRoutes } from './modules/amenities/amenities.catalogue.routes';
import { requestMetrics } from './modules/platform-ops/platform-ops.metrics';
import { platformIpAllowlist } from './modules/platform-ops/platform-ops.ip-allowlist';
import './modules/auth/auth.templates';
import './modules/access-control/access-control.templates';
import './modules/societies/societies.templates';
import './modules/platform-ops/platform-ops.templates';
import './modules/society-setup/society-setup.templates';
import './modules/residents/residents.templates';
import './modules/committee/committee.templates';
import { amenitiesReportsRoutes } from './modules/amenities/amenities.reports.routes';
import { amenitiesReadsRoutes } from './modules/amenities/amenities.reads.routes';
import { amenitiesOpsRoutes } from './modules/amenities/amenities.ops.routes';
import { parkingWaitlistRoutes } from './modules/parking/parking.waitlist.routes';
import { parkingViolationRoutes } from './modules/parking/parking.violations.routes';
import { parkingGuestRoutes } from './modules/parking/parking.guest.routes';
import { staffRoutes } from './modules/staff/staff.routes';
import { vendorsRoutes } from './modules/vendors/vendors.routes';
import { governanceRoutes } from './modules/governance/governance.routes';
import { documentsRoutes } from './modules/documents/documents.routes';
import { communityRoutes } from './modules/community/community.routes';
import { gateConsoleRoutes } from './modules/gate-console/gate-console.routes';

/**
 * Express assembly. Order of the request pipeline: requestId > helmet/cors/cookies > appContext > csrf > auth > routes > error handler.
 * Later modules add rate limiting (01 later), authentication (02), society and permission checks (03) and
 * entitlement checks (04) in the places marked below.
 */
export function createApp(): Express {
  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', 1);

  app.use(requestId);
  app.use(requestMetrics()); // module 07 (9.4): request counts and latency buckets
  app.use(helmet());
  app.use(cors({ origin: env().appOrigins, credentials: true }));
  app.use(cookieParser());
  app.use(
    express.json({
      limit: '1mb',
      // webhooks are signed over the exact bytes (module 06 8.28)
      verify: (req, _res, buf) => {
        if ((req as express.Request).originalUrl.startsWith('/api/v1/webhooks/'))
          (req as express.Request).rawBody = Buffer.from(buf);
      },
    }),
  );

  const api = express.Router();
  // app from Origin, CSRF and Origin check, then authentication (module 02). Public routes are listed in
  // modules/auth/public.routes.ts; every other route needs a valid session.
  api.use(['/auth', '/me/security'], noStore); // sign-in and security responses are never cached (module 02 section 13)
  api.use(appContext);
  api.use(csrfMiddleware);
  api.use(authMiddleware);
  api.use('/health', publicRoute(), healthRoutes);
  if (env().NODE_ENV !== 'production') api.use('/dev', publicRoute(), devRoutes);
  api.use('/auth', authArea(), authRoutes);
  api.use('/me/security', authArea(), meSecurityRoutes);
  // module 07 (BR-07-43): the platform IP allowlist applies to every /platform route of every module
  api.use('/platform', platformIpAllowlist());
  // module 03: roles, members, invitations, grants, household and platform team (every route carries a marker)
  api.use(accessControlRoutes);
  // module 04: plans, subscriptions, entitlements and feature flags
  api.use(subscriptionsRoutes);
  // module 05: societies, lifecycle, support access, data exports, public sign-up
  api.use(societiesRoutes);
  // module 06: platform invoices, payments, TDS, credits, refunds and the gateway webhook
  api.use(platformBillingRoutes);
  // module 07: support tickets, settings, organizations, dashboard, providers, incidents, announcements, queues, audit
  api.use(platformOpsRoutes);
  // module 08: society profile, settings, buildings, units, generator, locations, holidays, onboarding
  api.use(societySetupRoutes);
  // module 09: residents, unit links, documents, directory, pets, emergency profiles (join requests, tenancies, moves, permits and transfers follow in parts 2 and 3)
  api.use(residentsRoutes);
  api.use(residentsPart2Routes); // module 09 part 2: tenancies, join requests, move requests
  // module 10: committee terms and seats (10.1); activation, changes, hand-over and the resident page follow in 10.2 and 10.3
  api.use(committeeRoutes);
  // module 11 (11.3): billing runs, compute and issue
  api.use(billingRunsRoutes);
  api.use(billingSimRoutes); // POST /billing/rules/simulate (spec 8.2)
  // module 11 (11.1): charge heads, billing rules and versions, bill split rules, late fee policies
  api.use(billingSetupRoutes);
  // module 11 (11.2): unit statement of account and opening balances; 11.1, 11.3, 11.4 and 11.5 mount their routers beside it
  api.use(billingLedgerRoutes);
  // module 11 (11.5): dues summary, defaulters, reminders, notes reads and the resident bill routes
  api.use(billingDuesRoutes);
  api.use(billingResidentRoutes);
  // module 12 (12.3): payments list, receipts, reverse, reallocate, advances, resident payments
  api.use(paymentsAdminRoutes);
  // module 11 (11.4): invoices, ad-hoc invoices, credit and debit notes, cancellation, write-off, PDFs
  api.use(billingInvoicesRoutes);
  // module 12 (12.1): pay list, payment orders, payment links, public pay routes, gateway webhook
  api.use(paymentsOnlineRoutes);
  // module 12 (12.4): refunds and AutoPay mandates
  api.use(paymentsRefundRoutes);
  api.use(paymentsAutopayRoutes);
  // module 12 (12.2): offline payments, cheques, declared transfers
  api.use(paymentsOfflineRoutes);
  // module 12 (12.5): collections
  api.use(paymentsCollectionsRoutes);
  // module 13 (13.1): society balance and history, chart of accounts, opening balances
  api.use(accountsBalanceRoutes);
  api.use(accountsLedgerRoutes);
  api.use(accountsOpeningRoutes);
  // module 13 (13.1b): journals list and detail, manual journal drafts, submit, cancel, reverse
  api.use(accountsJournalRoutes);
  // module 13 (13.2a): cash book and expenses
  api.use(accountsExpensesRoutes);
  // module 13 (13.3a): gateway settlements
  api.use(accountsSettlementRoutes);
  // module 13 (13.3b): bank statements, matching and the bank reconciliation statement
  api.use(accountsStatementRoutes);
  // module 13 (13.4a): deposits, period lock and year close
  api.use(accountsDepositsRoutes);
  api.use(accountsPeriodsRoutes);
  api.use(accountsReportsRoutes); // module 13.4b: reports, exports, resident finances
  // module 13 (13.2): funds, fund transfers and bank accounts
  api.use(accountsFundsRoutes);
  api.use(accountsBankRoutes);
  // module 14 (14.2b): rules, settings and delegations; mounted before the 14.2a inbox router so `/approvals/:id` does not catch them
  api.use(approvalsRulesRoutes);
  // module 14 (14.2a): approvals inbox, decisions, history and resident requests (14.2b mounts rules, settings and delegations before them)
  api.use(approvalsHistoryRoutes);
  api.use(approvalsInboxRoutes);
  api.use(approvalsResidentRoutes);
  // module 15 (15.1): ticket categories, SLA policies, escalation rules and helpdesk settings
  api.use(helpdeskSetupRoutes);
  api.use(helpdeskAdminRoutes); // module 15.2: admin tickets, on-behalf create, admin building issues
  // module 15 (15.3): resident tickets and building issues, guard and staff building-issue reports
  api.use(helpdeskMeRoutes);
  // module 16 (16.1): notices admin
  api.use(noticeRoutes);
  api.use(emergencyRoutes); // module 16.3: emergency broadcasts, gate roll-call
  api.use(communicationGateRoutes); // module 16 for 27.5: GET /gate/notices (guard console F20)
  api.use(surveyRoutes); // module 16.3: surveys and resident survey routes
  // module 16 (16.2): resident notices, notification bells, preferences, push subscriptions
  api.use(communicationMeRoutes);
  api.use(communicationInboxRoutes);
  api.use(communicationPrefsRoutes);
  api.use(communicationPushRoutes);
  // module 16 (16.4): platform template registry, platform delivery log, messaging webhook
  api.use(communicationPlatformRoutes);
  // module 17 (17.3): resident visitors, passes and parcels; admin visitor log, summary, export, passes, parcels, blacklist
  api.use(gateMeRoutes);
  api.use(gateAdminRoutes);
  api.use(gateVisitorRoutes); // module 17.2: gate visitors and passes at the gate
  api.use(gateDevicesRoutes); // module 17.1: guard devices (pair, heartbeat, admin)
  api.use(gateShiftsRoutes); // module 17.1: guard shifts (PIN login, handover, roster)
  api.use(gatePatrolRoutes); // module 17.1: patrol checkpoints, plans, rounds, scans
  // module 17 (17.4): SOS, incidents, access cards, key register
  api.use(gateSosRoutes);
  api.use(gateIncidentRoutes);
  api.use(gateCardRoutes);
  api.use(gateKeyRoutes);
  api.use(gateDeliveryRoutes); // module 17.2: gate deliveries and the unknown vehicle report
  api.use(gateBootstrapRoutes); // module 17.2: offline bootstrap and gate summary
  api.use(amenitiesReportsRoutes); // module 18.3: mount before 18.1's /amenities/:id
  api.use(amenitiesReadsRoutes); // module 18.3: booking reads, resident bookings, ICS
  api.use(amenitiesOpsRoutes); // module 18.3: check-in, no-show, damage, deposit release, gate
  api.use(amenitiesCatalogueRoutes); // module 18.1: amenities, rules, blackouts, availability, calendar, /me/amenities
  api.use(amenitiesBookingRoutes); // module 18.2: quote, create, pay, accept-offer, cancel
  api.use(parkingSlotsRoutes); // module 19.1: slots, map, summary
  api.use(parkingAllotmentsRoutes); // module 19.1: allotments, swap, transfer, charges reconcile
  // module 19 (19.2): vehicles, stickers, guard lookup / search / cache, /me/parking and /me/vehicles
  api.use(parkingVehiclesRoutes);
  api.use(parkingStickersRoutes);
  api.use(parkingLookupRoutes);
  api.use(parkingMeRoutes);
  api.use(parkingWaitlistRoutes); // module 19.4: waitlist, lottery draws, /me/parking/waitlist, /me/parking/draws
  api.use(parkingViolationRoutes); // module 19.3: violations (admin, resident, gate)
  api.use(parkingGuestRoutes); // module 19.3: guest parking (admin sessions, resident bookings, gate)
  api.use(staffRoutes); // module 20: /staff, /domestic-help, /me/domestic-help, /gate/staff, /work/staff (parts mount inside staff.routes.ts)
  api.use(vendorsRoutes); // module 21: /vendors, /vendor-contracts, /purchase-orders, /vendor-bills, /assets, /maintenance-schedules, /work-orders, /utility-meters, /utility-readings, /me/utility-readings
  api.use(documentsRoutes); // module 23: /document-folders, /documents, /certificate-types, /certificate-requests, /public/certificates, /registers, /share-certificates, /rules, /rule-violations, /compliance, /me/society-documents, /me/certificate-*, /me/membership, /me/rule-book, /me/violations
  api.use(governanceRoutes); // module 22: /meetings, /resolutions, /action-items, /polls, /elections, /me/meetings, /me/action-items, /me/polls, /me/elections, /me/governance/home
  api.use(reportsRoutes); // module 24: /dashboards/today, /dashboards/kpis, /reports/* (catalogue, run, exports, saved, schedules, reconciliation), /platform/kpis/trend
  api.use(residentRoutes); // module 25: /me/home, /me/app-config, /me/preferences, /me/units, /me/active-unit, /me/search, /me/data-export*
  api.use(communityRoutes); // module 26: /community/* (config; parts A feed and moderation, B events, C listings, groups, lost and found)
  api.use(gateConsoleRoutes); // module 27.1: /gate/sync/batch, /gate/sync/batches, /gate/console/config, /security/sync-batches
  // each module mounts its routes here: api.use('/societies', societyRoutes), ...
  app.use('/api/v1', api);

  app.use(notFoundHandler);
  app.use(errorHandler);
  return app;
}
