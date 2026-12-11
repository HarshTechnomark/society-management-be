import 'dotenv/config';
import { closeDb, sequelize } from '../src/models';
import { seedSystemUser } from '../seeders/system-user';
import { seedDemoUsers, DEMO_PASSWORD } from '../seeders/demo-users';
import { seedDemoSocieties } from '../seeders/demo-societies';
import { seedAccessControl } from '../seeders/access-control';
import {
  reconcileDemoUsage,
  seedDemoSubscriptions,
  seedSubscriptionCatalogue,
} from '../seeders/subscriptions';
import { registerAccessControl } from '../src/modules/access-control/access-control.public';
import { registerSubscriptions } from '../src/modules/subscriptions/subscriptions.public';
import { registerSocieties } from '../src/modules/societies/societies.public';
import { seedSocieties } from '../seeders/societies';
import { seedPlatformBilling } from '../seeders/platform-billing';
import {
  seedDemoAnnouncement,
  seedDemoIncidents,
  seedDemoProviders,
  seedDemoTickets,
  seedSettings,
} from '../seeders/platform-ops';
import { registerPlatformOps } from '../src/modules/platform-ops/platform-ops.public';
import { seedSocietySetup } from '../seeders/society-setup';
import { registerSocietySetup } from '../src/modules/society-setup/society-setup.public';
import { wireApprovalsPorts } from '../src/modules/approvals/approvals.wire';
import { wireDocumentsPorts } from '../src/modules/documents/documents.wire';
import { wireReportsPorts } from '../src/modules/reports/reports.wire';
import { registerReports } from '../src/modules/reports/reports.public';
import { registerCommunication } from '../src/modules/communication/communication.public';
import { registerHelpdesk } from '../src/modules/helpdesk/helpdesk.public';
import { registerGate } from '../src/modules/gate/gate.public';
import { seedGate } from '../seeders/gate';
import { registerAmenities } from '../src/modules/amenities/amenities.public';
import { seedAmenities } from '../seeders/amenities';
import { registerParking } from '../src/modules/parking/parking.public';
import { registerStaff } from '../src/modules/staff/staff.public';
import { registerVendors } from '../src/modules/vendors/vendors.public';
import { registerGovernance } from '../src/modules/governance/governance.public';
import { registerDocuments } from '../src/modules/documents/documents.public';
import { seedParking } from '../seeders/parking';
import { seedStaff } from '../seeders/staff';
import { seedVendors } from '../seeders/vendors';
import { seedGovernance } from '../seeders/governance';
import { seedDocuments } from '../seeders/documents';
import { seedReports } from '../seeders/reports';
import { seedResidentApp } from '../seeders/resident';
import { registerApprovals } from '../src/modules/approvals/approvals.public';
import { registerResidents } from '../src/modules/residents/residents.public';
import { seedResidents } from '../seeders/residents';
import { registerCommittee } from '../src/modules/committee/committee.public';
import { registerAccounts } from '../src/modules/accounts/accounts.public';
import { registerBilling } from '../src/modules/billing/billing.public';
import { registerPayments } from '../src/modules/payments/payments.public';
import { seedCommittee } from '../seeders/committee';
import { seedBillingSetup } from '../seeders/billing-setup';
import { seedBillingOpening } from '../seeders/billing-opening';
import { seedBillingDues } from '../seeders/billing-dues';
import { seedPayments } from '../seeders/payments';
import { seedAccounts } from '../seeders/accounts';
import { seedHelpdesk } from '../seeders/helpdesk';
import { seedCommunication } from '../seeders/communication';
import { seedApprovalRules } from '../seeders/approvals';

/** `npm run seed` runs `system-user` and the permission catalogue everywhere; demo users, societies and memberships outside production. */
const out = (s: string) => process.stdout.write(`${s}\n`);

async function main(): Promise<void> {
  await sequelize.authenticate();
  const sys = await seedSystemUser();
  out(`system-user: ${sys.created ? 'created' : 'already exists'} (id ${sys.id})`);
  // module 04: real entitlement ports, so seats and custom roles are counted while members are seeded
  registerAccessControl();
  registerSubscriptions();
  registerSocieties();
  registerPlatformOps();
  registerSocietySetup();
  wireApprovalsPorts(); // module 14: real approvals engine behind every placeholder port, before the modules register their types
  wireDocumentsPorts(); // module 23: real documents / registers / rule book / compliance behind the module 03, 09, 19, 21 and 22 ports
  wireReportsPorts(); // module 24: real reportsCache.touch behind the module 09, 11, 12, 13, 15, 17-21 ports and the 16 / 23 audit hook
  registerResidents();
  registerCommittee();
  registerAccounts();
  registerBilling();
  registerPayments();
  registerApprovals(); // module 14: notification templates and the notify job the requests enqueue
  registerHelpdesk(); // module 15: export provider, purge handler, queue, unit guard
  registerCommunication(); // module 16: the real notify() engine, export provider, purge handler, queue
  registerGate(); // module 17: templates, export provider, purge handler, queue, module 05/08/09/13 hooks
  registerAmenities(); // module 18: templates, export provider, purge handler, queue, module 08/12/13/14 hooks
  registerParking(); // module 19: templates, export provider, purge handler, queue, module 08 unit guard, module 09 hook
  registerStaff(); // module 20: templates, export provider, purge handler, queue `staff`, module 17 staff port, module 15 staff directory
  registerVendors(); // module 21: templates, export provider, purge handler, approval types, unit guard, staff/helpdesk/accounts readers, queue `vendors`
  registerGovernance(); // module 22: templates, export provider, purge handler, MINUTES approval type, module 16 VOTE target, queue `governance`
  registerDocuments(); // module 23: templates, export provider, purge + retention handlers, 3 approval types, queue `documents`
  registerReports(); // module 24: queue `reports`, export provider, purge handler, limit.scheduled_reports usage provider
  const cat = await seedSubscriptionCatalogue();
  out(
    `subscriptions-catalogue: plans created ${cat.plansCreated}, entitlement rows added ${cat.rowsAdded}, add-ons created ${cat.addonsCreated}`,
  );
  const st = await seedSettings();
  out(`platform-settings: ${st.added} keys added`);
  if (process.env.NODE_ENV === 'production') {
    out('demo-users: skipped in production');
    const a = await seedAccessControl({ demo: false });
    out(`access-control: catalogue synced (${a.catalogueAdded} new), roles created ${a.rolesCreated}`);
  } else {
    const r = await seedDemoUsers();
    out(
      `demo-users: created ${r.created.length}, skipped ${r.skipped.length}. Password for all: ${DEMO_PASSWORD}`,
    );
    for (const [email, secret] of Object.entries(r.totp)) out(`  TOTP ${email}: ${secret}`);
    for (const [email, token] of Object.entries(r.setupLinks))
      out(`  setup link ${email}: /setup?token=${token}`);
    const so = await seedDemoSocieties();
    out(`demo-societies: created ${so.created.length}, skipped ${so.skipped.length}`);
    const ds = await seedDemoSubscriptions();
    out(
      `demo-subscriptions: created ${ds.created.join(', ') || 'none'}, skipped ${ds.skipped.length}, flags ${ds.flags}`,
    );
    const a = await seedAccessControl({ demo: true });
    out(
      `access-control: catalogue ${a.catalogueAdded} new keys, roles created ${a.rolesCreated}, platform roles set ${a.platformAssigned.length}, members ${a.members.length}`,
    );
    for (const [name, l] of Object.entries(a.invitations)) {
      out(`  invitation ${name}: ${l.inviteLink}`);
      if (l.setupLink) out(`  setup link ${name}: ${l.setupLink}`);
    }
    const so5 = await seedSocieties();
    out(
      `societies: lifecycle set ${so5.societies.join(', ') || 'none'}, grants ${so5.grants.join(', ') || 'none'}, notes ${so5.notes}`,
    );
    out(`usage-reconcile: ${await reconcileDemoUsage()} counters set`);
    const ss = await seedSocietySetup();
    out(
      `society-setup: seeded ${ss.societies.join(', ') || 'none'} (${ss.units} units), skipped ${ss.skipped.join(', ') || 'none'}`,
    );
    const rs = await seedResidents();
    out(
      `residents: seeded ${rs.societies.join(', ') || 'none'} (${rs.residents} residents, ${rs.links} links, ${rs.tenancies} tenancies, ${rs.pets} pets), skipped ${rs.skipped.join(', ') || 'none'}`,
    );
    const cm = await seedCommittee();
    out(`committee: created ${cm.created.join('; ') || 'none'}, skipped ${cm.skipped.length}`);
    // module 14: the 7.5 default approval rules of every society (before any module raises a request)
    const ap = await seedApprovalRules();
    out(`approvals: default rules ${ap.created.join('; ') || 'none'}, societies skipped ${ap.skipped}`);
    // module 13: chart, bank accounts, funds and opening balances come BEFORE billing and payments (their journals need a collection bank account)
    const accBooks = await seedAccounts('books');
    out(
      `accounts-books: created ${accBooks.created.join('; ') || 'none'}, skipped ${accBooks.skipped.join('; ') || 'none'}`,
    );
    const bs = await seedBillingSetup();
    out(
      `billing-setup: heads for ${bs.heads.join(', ') || 'none'}, rules created ${bs.rules.length}, skipped ${bs.skipped.length}`,
    );
    // module 11 (11.2): demo opening balances for Sky Heights
    const bo = await seedBillingOpening();
    out(
      `billing-opening: created ${bo.created.join('; ') || 'none'}, skipped ${bo.skipped.join('; ') || 'none'}`,
    );
    // module 11 (11.5): one demo overdue invoice for the defaulter list and the dues dashboard
    const bd = await seedBillingDues();
    out(
      `billing-dues: created ${bd.created.join('; ') || 'none'}, skipped ${bd.skipped.join('; ') || 'none'}`,
    );
    // module 12: demo payments, cheques, refund and collections (each part registers its seeder in seeders/payments.ts)
    const pay = await seedPayments();
    out(`payments: created ${pay.created.join('; ') || 'none'}, skipped ${pay.skipped.join('; ') || 'none'}`);
    // module 13 demo data (expenses, journal, deposits, transfer, statement): needs the payments above
    const acc = await seedAccounts('demo');
    out(
      `accounts-demo: created ${acc.created.join('; ') || 'none'}, skipped ${acc.skipped.join('; ') || 'none'}`,
    );
    // module 15: catalogue (categories, SLA policy, escalation rules) and demo tickets of the parts
    const hd = await seedHelpdesk();
    out(`helpdesk: created ${hd.created.join('; ') || 'none'}, skipped ${hd.skipped.join('; ') || 'none'}`);
    // module 16: notification templates of every module (section 10.2)
    const comm = await seedCommunication();
    out(
      `communication: created ${comm.created.join('; ') || 'none'}, skipped ${comm.skipped.join('; ') || 'none'}`,
    );
    // module 17: 7.16 demo gate data (guards, devices, visitors, passes, deliveries, patrol, incidents, cards, keys)
    const gt = await seedGate();
    out(`gate: created ${gt.created.join('; ') || 'none'}, skipped ${gt.skipped.join('; ') || 'none'}`);
    for (const [name, token] of Object.entries(gt.deviceTokens))
      out(`  gate device ${name}: sa_gate_device=${token}`);
    // module 18: 7.5 demo amenities and bookings (five amenities, a terrace hall, two approval cards, calendar bookings)
    const am = await seedAmenities();
    out(`amenities: created ${am.created.join('; ') || 'none'}, skipped ${am.skipped.join('; ') || 'none'}`);
    // module 19: 7.8 demo parking (slot register; parts add allotments, vehicles, stickers, violations, waitlist)
    const pk = await seedParking();
    out(`parking: created ${pk.created.join('; ') || 'none'}, skipped ${pk.skipped.join('; ') || 'none'}`);
    // module 20: 7.10 demo staff and domestic help (parts add staff, helps, roster, leave, verifications, visits, reviews)
    const st = await seedStaff();
    out(`staff: created ${st.created.join('; ') || 'none'}, skipped ${st.skipped.join('; ') || 'none'}`);
    // module 21: 7.11 demo vendors, contracts, assets, meters, schedules, work orders, PO and bill (Sky Heights only; parts add seeders)
    const vd = await seedVendors();
    out(`vendors: created ${vd.created.join('; ') || 'none'}, skipped ${vd.skipped.join('; ') || 'none'}`);
    // module 22: section 16 demo governance (Sky Heights only; extra owner logins, parts add meetings, polls, an election)
    const gv = await seedGovernance();
    out(`governance: created ${gv.created.join('; ') || 'none'}, skipped ${gv.skipped.join('; ') || 'none'}`);
    // module 23: section 16 demo documents, registers, certificates, rules, compliance (parts fill the seeders)
    const dc = await seedDocuments();
    out(`documents: created ${dc.created.join('; ') || 'none'}, skipped ${dc.skipped.join('; ') || 'none'}`);
    // module 24: section 16 demo KPI snapshots, saved reports, a schedule and risk scores (parts fill the seeders)
    const rp = await seedReports();
    out(`reports: created ${rp.created.join('; ') || 'none'}, skipped ${rp.skipped.join('; ') || 'none'}`);
    // module 25: demo resident app preferences (language, text size, default flat per society)
    const ra = await seedResidentApp();
    out(
      `resident app: preferences for ${ra.created.join(', ') || 'none'}, skipped ${ra.skipped.join(', ') || 'none'}`,
    );
    const pb = await seedPlatformBilling();
    out(
      `platform-billing: invoices for ${pb.created.join(', ') || 'none'}, skipped ${pb.skipped.join(', ') || 'none'}`,
    );
    const dt = await seedDemoTickets();
    out(`platform-ops: demo tickets created ${dt.created.length}, skipped ${dt.skipped.length}`);
    const dp = await seedDemoProviders();
    out(`platform-ops: providers created ${dp.created.length}, skipped ${dp.skipped.length}`);
    const di = await seedDemoIncidents();
    out(`platform-ops: incidents created ${di.created.length}, skipped ${di.skipped.length}`);
    const da = await seedDemoAnnouncement();
    out(`platform-ops: announcement ${da.created ? 'created' : 'already exists'}`);
  }
  await closeDb();
}

main().catch(err => {
  process.stderr.write(`${String(err?.stack ?? err)}\n`);
  process.exit(1);
});
