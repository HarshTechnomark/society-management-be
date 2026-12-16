import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { MemberGrant, Permission, SocietyMember, closeDb } from '../../../src/models';
import { nowMs, setNow } from '../../../src/lib/clock';
import { setKv, type KvStore, MemoryKv } from '../../../src/lib/kv';
import { setAccessPorts } from '../../../src/modules/access-control/access-control.ports';
import { setAuthPorts } from '../../../src/modules/auth/auth.ports';
import { flushAcl } from '../../../src/modules/access-control/access-control.cache';
import { supportPermissions } from '../../../src/modules/access-control/access-control.access';
import { listRoutes } from '../../../src/modules/access-control/access-control.registry';
import { app, call, cookiesFrom } from '../../helpers/auth';
import {
  as,
  idem,
  join,
  login,
  makeSociety,
  memberUser,
  platformLogin,
  platformUser,
  resetAccess,
  resetLogins,
  roleOf,
} from '../../helpers/access';
import { createInvitationCore } from '../../../src/modules/access-control/access-control.invitations.service';
import { sequelize } from '../../../src/models';
import { systemCtx } from '../../../src/types/context';

afterAll(closeDb);
beforeEach(async () => {
  await resetAccess();
  resetLogins();
  setKv(undefined);
  setNow('2026-11-01T04:30:00Z');
});

async function two() {
  const a = await makeSociety('Sky Heights CHS');
  const b = await makeSociety('Green Park CHS');
  const chairA = await memberUser(a, 'chairman', { name: 'Chair A' });
  await memberUser(b, 'chairman', { name: 'Chair B' });
  const fmB = await memberUser(b, 'facility_manager', { name: 'FM B' });
  const roleB = await roleOf(b.id!, 'treasurer');
  const inv = await sequelize.transaction(t =>
    createInvitationCore(
      systemCtx('t'),
      { societyId: b.id!, name: 'Pending B', mobile: '9820055577', roleKey: 'committee_member' },
      t,
    ),
  );
  const perm = (await Permission.findOne({ where: { key: 'finance.bank.import' } }))!;
  const grant = await MemberGrant.create({
    societyId: b.id!,
    memberId: fmB.memberId,
    permissionId: perm.id!,
    effect: 'ALLOW',
    source: 'ADMIN',
    status: 'ACTIVE',
    startsAt: new Date(),
    endsAt: new Date(Date.now() + 86_400_000),
    reason: 'test grant',
    grantedBy: fmB.id,
    expiryReminderSentAt: null,
    revokedAt: null,
    revokedBy: null,
    revokeReason: null,
    unitId: null,
    createdBy: null,
    updatedBy: null,
  } as never);
  return {
    a,
    b,
    chairA,
    c: as(await login(chairA)),
    roleB,
    memberB: fmB.memberId,
    invB: inv.invitation.id!,
    grantB: grant.id!,
  };
}

describe('tenant isolation (T03-33, section 13)', () => {
  it("society A's chairman gets 404 with the entity code for every id of society B", async () => {
    const { c, roleB, memberB, invB, grantB } = await two();
    const cases: [string, string, unknown, string][] = [
      ['get', `/roles/${roleB.id}`, undefined, 'ROLE_NOT_FOUND'],
      ['patch', `/roles/${roleB.id}`, { version: 1, description: 'x' }, 'ROLE_NOT_FOUND'],
      ['post', `/roles/${roleB.id}/reset`, { version: 1, reason: 'Resetting it' }, 'ROLE_NOT_FOUND'],
      ['delete', `/roles/${roleB.id}`, { version: 1, reason: 'Deleting it' }, 'ROLE_NOT_FOUND'],
      ['get', `/members/${memberB}`, undefined, 'MEMBER_NOT_FOUND'],
      ['patch', `/members/${memberB}`, { version: 1, locationLabel: 'X' }, 'MEMBER_NOT_FOUND'],
      ['post', `/members/${memberB}/suspend`, { version: 1, reason: 'Suspending it' }, 'MEMBER_NOT_FOUND'],
      ['post', `/members/${memberB}/reactivate`, { version: 1, reason: 'Reactivate it' }, 'MEMBER_NOT_FOUND'],
      ['delete', `/members/${memberB}`, { version: 1, reason: 'Ending it' }, 'MEMBER_NOT_FOUND'],
      ['post', `/members/${memberB}/reset-mfa`, { reason: 'Resetting it' }, 'MEMBER_NOT_FOUND'],
      ['post', `/members/${memberB}/revoke-sessions`, { reason: 'Revoking it' }, 'MEMBER_NOT_FOUND'],
      ['get', `/members/${memberB}/grants`, undefined, 'MEMBER_NOT_FOUND'],
      [
        'post',
        `/members/${memberB}/grants`,
        { permissionKey: 'finance.bank.edit', endsAt: '2026-11-03T00:00:00.000Z', reason: 'Granting it' },
        'MEMBER_NOT_FOUND',
      ],
      ['delete', `/members/${memberB}/grants/${grantB}`, { reason: 'Revoking it' }, 'MEMBER_NOT_FOUND'],
      ['post', `/invitations/${invB}/resend`, {}, 'INVITATION_NOT_FOUND'],
      ['post', `/invitations/${invB}/revoke`, { reason: 'Revoking it' }, 'INVITATION_NOT_FOUND'],
    ];
    for (const [m, path, body, code] of cases) {
      const r = await c(m as 'get', path, body, { headers: idem() });
      expect(r.status, `${m} ${path}`).toBe(404);
      expect(r.body.code, `${m} ${path}`).toBe(code);
    }
    // filters never leak another society's rows
    expect(
      (await c('get', '/members', undefined, { query: { roleId: String(roleB.id) } })).body.data,
    ).toEqual([]);
    expect((await c('get', '/invitations')).body.data).toEqual([]);
    expect(await SocietyMember.count({ where: { id: memberB, status: 'ACTIVE' } })).toBe(1);
    expect((await MemberGrant.findByPk(grantB))!.status).toBe('ACTIVE');
  });

  it('the generator covers every society and platform route that takes an id', () => {
    const covered = new Set([
      'GET /roles/:id',
      'PATCH /roles/:id',
      'POST /roles/:id/reset',
      'DELETE /roles/:id',
      'GET /members/:id',
      'PATCH /members/:id',
      'POST /members/:id/suspend',
      'POST /members/:id/reactivate',
      'DELETE /members/:id',
      'POST /members/:id/reset-mfa',
      'POST /members/:id/revoke-sessions',
      'GET /members/:id/grants',
      'POST /members/:id/grants',
      'DELETE /members/:id/grants/:grantId',
      'POST /invitations/:id/resend',
      'POST /invitations/:id/revoke',
      // household, token routes and platform routes are tested in grants.test.ts, invitations.test.ts and platform.test.ts
      'GET /me/household/:memberId/grants',
      'PATCH /me/household/:memberId/grants',
      'POST /invitations/:token/accept',
      'GET /public/invitations/:token',
      'POST /public/invitations/:token/decline',
      // module 04: another society's add-on purchase id is 404 (tests/modules/subscriptions/society-routes.test.ts, T04-30)
      'DELETE /subscription/addons/:subscriptionAddonId',
      'POST /subscription/addons/:subscriptionAddonId/resume',
      // module 05: another society's grant or export id is 404 (tests/modules/societies/isolation.test.ts, T05-41)
      'GET /support-access/:id',
      'POST /support-access/:id/approve',
      'POST /support-access/:id/deny',
      'POST /support-access/:id/revoke',
      'GET /data-exports/:id',
      'GET /data-exports/:id/download-url',
      // module 06: another society's invoice or payment id is 404 (tests/modules/platform-billing/billing-routes.test.ts, T06-31); the module 06 /platform/* routes are platform-wide, so only society routes with ids are listed
      'GET /subscription/invoices/:id',
      'GET /subscription/invoices/:id/pdf-url',
      'POST /subscription/invoices/:id/payment-orders',
      'POST /subscription/invoices/:id/tds-claims',
      'POST /subscription/payments/:id/verify',
      'PATCH /subscription/tds-claims/:id',
      // module 07: another society's ticket id is 404 TICKET_NOT_FOUND on every route (tests/modules/platform-ops/tickets-society.test.ts, T07-02); the /platform/* ticket routes are platform-wide
      'GET /support-tickets/:id',
      'POST /support-tickets/:id/messages',
      'POST /support-tickets/:id/reopen',
      'POST /support-tickets/:id/close',
      'POST /support-tickets/:id/rating',
      // module 07 part 2: a banner the user cannot see (another audience) is 404 ANNOUNCEMENT_NOT_FOUND and another society's audit row is 404 AUDIT_LOG_NOT_FOUND (tests/modules/platform-ops/announcements.test.ts and audit.test.ts)
      'POST /platform-announcements/:id/dismiss',
      'GET /audit-logs/:id',
      // module 09 part 2: another society's tenancy, join request or move request id is 404 with the entity code on every route (tests/modules/residents/isolation.test.ts, T09-46, T09-47)
      'GET /tenancies/:id',
      'PATCH /tenancies/:id',
      'POST /tenancies/:id/submit',
      'POST /tenancies/:id/approve',
      'POST /tenancies/:id/reject',
      'POST /tenancies/:id/activate',
      'POST /tenancies/:id/renew',
      'POST /tenancies/:id/end',
      'POST /tenancies/:id/cancel',
      'PATCH /tenancies/:id/police-verification',
      'GET /join-requests/:id',
      'POST /me/household/join-requests/:id/confirm',
      'POST /me/household/join-requests/:id/decline',
      'GET /me/tenancies/:id',
      'POST /me/tenancies/:id/submit',
      'POST /me/tenancies/:id/cancel',
      'POST /me/tenancies/:id/documents',
      'GET /move-requests/:id',
      'PATCH /move-requests/:id',
      'POST /move-requests/:id/recheck-dues',
      'POST /move-requests/:id/override-dues',
      'POST /move-requests/:id/start',
      'POST /move-requests/:id/complete',
      'POST /move-requests/:id/inspection',
      'POST /move-requests/:id/cancel',
      'GET /me/move-requests/:id',
      'PATCH /me/move-requests/:id',
      'POST /me/move-requests/:id/recheck-dues',
      'POST /me/move-requests/:id/owner-confirm',
      'POST /me/move-requests/:id/owner-decline',
      'POST /me/move-requests/:id/cancel',
      'POST /gate/move-requests/:id/start',
      'POST /gate/move-requests/:id/complete',
      // module 08: another society's building, unit, location, holiday or import id is 404 with the module code on every route (tests/modules/society-setup/access.test.ts, T08-33); the stepKey of the onboarding routes is a fixed key, not an id
      'GET /buildings/:id',
      'GET /buildings/:id/grid',
      'PATCH /buildings/:id',
      'POST /buildings/:id/archive',
      'POST /buildings/:id/restore',
      'DELETE /buildings/:id',
      'GET /units/imports/:importId',
      'POST /units/imports/:importId/commit',
      'GET /files/:id/download-url',
      'GET /units/:id',
      'PATCH /units/:id',
      'POST /units/:id/archive',
      'POST /units/:id/restore',
      'DELETE /units/:id',
      'GET /locations/:id',
      'PATCH /locations/:id',
      'POST /locations/:id/archive',
      'POST /locations/:id/restore',
      'POST /locations/:id/regenerate-qr',
      'PATCH /holidays/:id',
      'DELETE /holidays/:id',
      'POST /onboarding/steps/:stepKey/complete',
      'POST /onboarding/steps/:stepKey/skip',
      'POST /onboarding/steps/:stepKey/reopen',
      // module 09 part 1: another society's resident, link, flat, document, SOS or import job is 404 with the module code on every route (tests/modules/residents/access.test.ts, T09-46); the /me routes are limited to the caller's own flats (household, access and community tests)
      'GET /residents/units/:unitId',
      'GET /residents/units/:unitId/timeline',
      'PUT /residents/units/:unitId/ownership-shares',
      'POST /residents/units/:unitId/vacate',
      'GET /residents/import/:jobId',
      'PATCH /residents/links/:linkId',
      'POST /residents/links/:linkId/end',
      'GET /residents/:id',
      'PATCH /residents/:id',
      'DELETE /residents/:id',
      'POST /residents/:id/invite',
      'POST /residents/:id/links',
      'GET /residents/:id/documents',
      'POST /residents/:id/documents',
      'POST /resident-documents/:docId/verify',
      'DELETE /resident-documents/:docId',
      'GET /resident-documents/:docId/download-url',
      'GET /sos/:sosId/emergency-profiles',
      'GET /gate/sos/:sosId/emergency-profiles',
      'PATCH /me/household/members/:linkId',
      'DELETE /me/household/members/:linkId',
      'POST /me/household/members/:linkId/invite',
      'PUT /me/household/members/:linkId/emergency-profile',
      'PATCH /me/pets/:id',
      'DELETE /me/pets/:id',
      'GET /me/documents/:docId/download-url',
      // module 09 part 3: another society's renovation permit or ownership transfer id is 404 PERMIT_NOT_FOUND / TRANSFER_NOT_FOUND on every route, and a resident of another flat gets 404 on the /me routes (tests/modules/residents/renovations.test.ts, transfers.test.ts, T09-46)
      'GET /renovation-permits/:id',
      'PATCH /renovation-permits/:id',
      'POST /renovation-permits/:id/start',
      'POST /renovation-permits/:id/extend',
      'POST /renovation-permits/:id/violations',
      'POST /renovation-permits/:id/suspend',
      'POST /renovation-permits/:id/resume',
      'POST /renovation-permits/:id/work-done',
      'POST /renovation-permits/:id/inspect',
      'POST /renovation-permits/:id/cancel',
      'PATCH /me/renovation-permits/:id',
      'POST /me/renovation-permits/:id/work-done',
      'POST /me/renovation-permits/:id/cancel',
      'GET /ownership-transfers/:id',
      'PATCH /ownership-transfers/:id',
      'POST /ownership-transfers/:id/submit',
      'POST /ownership-transfers/:id/complete',
      'POST /ownership-transfers/:id/cancel',
      'PATCH /me/ownership-transfers/:id',
      'POST /me/ownership-transfers/:id/submit',
      'POST /me/ownership-transfers/:id/cancel',
      // module 10 (10.1): another society's committee term id is 404 COMMITTEE_TERM_NOT_FOUND on every route, seat routes included (tests/modules/committee/access.test.ts, T10-29)
      'GET /committee/terms/:id',
      'PATCH /committee/terms/:id',
      'DELETE /committee/terms/:id',
      'PATCH /committee/terms/:id/seats/:seatId',
      // module 10 (10.2): activation preview, activate, changes preview and changes are 404 COMMITTEE_TERM_NOT_FOUND for another society's term (tests/modules/committee/activation.test.ts and changes.test.ts, T10-29)
      'GET /committee/terms/:id/activation-preview',
      'POST /committee/terms/:id/activate',
      'POST /committee/terms/:id/changes/preview',
      'POST /committee/terms/:id/changes',
      // module 10 (10.3): the hand-over checklist routes are 404 COMMITTEE_TERM_NOT_FOUND for another society's term (tests/modules/committee/handover.test.ts, T10-29)
      'GET /committee/terms/:id/handover',
      'POST /committee/terms/:id/handover/items',
      'PATCH /committee/terms/:id/handover/items/:itemId',
      // module 12 (12.5): another society's collection or request id is 404 COLLECTION_NOT_FOUND / COLLECTION_REQUEST_NOT_FOUND (tests/modules/payments/collections.*.test.ts, T12-34)
      'GET /me/collections/:id',
      'GET /collections/:id',
      'PATCH /collections/:id',
      'DELETE /collections/:id',
      'POST /collections/:id/submit',
      'POST /collections/:id/publish',
      'POST /collections/:id/remind',
      'POST /collections/:id/close',
      'POST /collections/:id/cancel',
      'GET /collections/:id/requests',
      'POST /collections/:id/requests',
      'GET /collections/:id/requests/export',
      'POST /collection-requests/:id/waive',
      'GET /collections/:id/statement',
      // module 13 (13.2): another society's fund or bank account id is 404 FUND_NOT_FOUND / BANK_ACCOUNT_NOT_FOUND (tests/modules/accounts/accounts.funds.test.ts and accounts.bank.test.ts)
      'GET /accounts/funds/:id/statement',
      'PATCH /accounts/funds/:id',
      'GET /accounts/bank-accounts/:id',
      'PATCH /accounts/bank-accounts/:id',
      'POST /accounts/bank-accounts/:id/verify',
      'POST /accounts/bank-accounts/:id/set-collection',
      'POST /accounts/bank-accounts/:id/close',
      'GET /accounts/bank-accounts/:id/reveal',
      // module 14 (14.2b): another society's rule or delegation id is 404 APPROVAL_RULE_NOT_FOUND / DELEGATION_NOT_FOUND (tests/modules/approvals/approvals.rules.test.ts and approvals.delegations.test.ts, T14-36)
      'GET /approvals/rules/:id',
      'PATCH /approvals/rules/:id',
      'DELETE /approvals/rules/:id',
      'POST /approvals/delegations/:id/revoke',
      // module 11 (11.1): another society's charge head, billing rule or split rule id is 404 CHARGE_HEAD_NOT_FOUND / RULE_NOT_FOUND / SPLIT_RULE_NOT_FOUND on every route (tests/modules/billing/access.test.ts, T11-40)
      'PATCH /billing/charge-heads/:id',
      'DELETE /billing/charge-heads/:id',
      'GET /billing/rules/:id',
      'PATCH /billing/rules/:id',
      'DELETE /billing/rules/:id',
      'POST /billing/rules/:id/versions',
      'PATCH /billing/split-rules/:id',
      'DELETE /billing/split-rules/:id',
      // module 11 (11.2): another society's unit is 404 UNIT_NOT_FOUND on the statement and another society's opening balance row is 404 OPENING_BALANCE_NOT_FOUND on reverse and delete (tests/modules/billing/statement.test.ts and opening.test.ts, T11-40)
      'GET /billing/units/:unitId/statement',
      'POST /billing/opening-balances/:id/reverse',
      'DELETE /billing/opening-balances/:id',
      // module 12 (12.1): another society's payment order id (or another unit's on /me routes) is 404 PAYMENT_ORDER_NOT_FOUND (tests/modules/payments/payments.online.orders.test.ts)
      'POST /me/payables/payment-orders/:id/verify',
      'GET /me/payment-orders/:id',
      'POST /me/payment-orders/:id/cancel',
      'GET /payment-orders/:id',
      'POST /payment-orders/:id/cancel',
      'POST /payment-orders/:id/check',
      // module 11 (11.3): another society's billing run id (or an item of it) is 404 RUN_NOT_FOUND on every run route (tests/modules/billing/runs.test.ts, T11-40)
      'GET /billing/runs/:id',
      'GET /billing/runs/:id/items',
      'PATCH /billing/runs/:id',
      'POST /billing/runs/:id/recompute',
      'POST /billing/runs/:id/items/:itemId/exclude',
      'POST /billing/runs/:id/items/:itemId/include',
      'POST /billing/runs/:id/publish',
      'POST /billing/runs/:id/cancel',
      'POST /billing/runs/:id/resume-issue',
      // module 11 (11.5): another society's invoice is 404 INVOICE_NOT_FOUND on remind, note 404 NOTE_NOT_FOUND, and the resident bill routes answer 404 INVOICE_NOT_FOUND / UNIT_NOT_FOUND for another society's or another flat's ids (tests/modules/billing/reminders.test.ts, dues.test.ts and resident.test.ts, T11-40, T11-41)
      'POST /invoices/:id/remind',
      'GET /billing/notes/:id',
      'GET /me/invoices/:id',
      'GET /me/invoices/:id/pdf-url',
      'GET /me/units/:unitId/statement',
      // module 11 (11.4): another society's invoice id is 404 INVOICE_NOT_FOUND and another society's note id is 404 NOTE_NOT_FOUND on every invoice and note route (tests/modules/billing/invoices.test.ts and notes.test.ts, T11-40)
      'GET /invoices/:id',
      'GET /invoices/:id/pdf-url',
      'POST /invoices/:id/credit-notes',
      'POST /invoices/:id/debit-notes',
      'POST /invoices/:id/cancel',
      'POST /invoices/:id/write-off',
      'GET /billing/notes/:id',
      'GET /billing/notes/:id/pdf-url',
      'PATCH /billing/notes/:id',
      'POST /billing/notes/:id/withdraw',
      // module 13 (13.3a): another society's settlement id is 404 SETTLEMENT_NOT_FOUND (tests/modules/accounts/accounts.settlements.test.ts, T13-35)
      'GET /accounts/settlements/:id',
      'POST /accounts/settlements/:id/reconcile',
      'POST /accounts/settlements/:id/accept-difference',
      // module 12 (12.4): another society's refund or mandate id is 404 REFUND_NOT_FOUND / MANDATE_NOT_FOUND (tests/modules/payments/refunds.test.ts and autopay.test.ts, T12-34)
      'GET /refunds/:id',
      'POST /refunds/:id/complete',
      'POST /me/autopay-mandates/:id/pause',
      'POST /me/autopay-mandates/:id/resume',
      'POST /me/autopay-mandates/:id/cancel',
      'POST /autopay-mandates/:id/cancel',
      // module 12 (12.2): another society's payment id is 404 PAYMENT_NOT_FOUND on the cheque routes (tests/modules/payments/payments.cheques.test.ts, T12-34)
      'POST /payments/:id/cheque/clear',
      'POST /payments/:id/cheque/bounce',
      'POST /payments/:id/cheque/return',
      // module 13 (13.1b): another society's journal id is 404 JOURNAL_NOT_FOUND on every route (tests/modules/accounts/accounts.journal.test.ts, T13-35)
      'GET /accounts/journals/:id',
      'PATCH /accounts/journals/:id',
      'POST /accounts/journals/:id/submit',
      'DELETE /accounts/journals/:id',
      'POST /accounts/journals/:id/reverse',
      // module 12 (12.3): another society's payment is 404 PAYMENT_NOT_FOUND, another flat's payment or advance 404 PAYMENT_NOT_FOUND / UNIT_NOT_FOUND (tests/modules/payments/payments.admin.list.test.ts, payments.receipts.test.ts and payments.reverse.test.ts, T12-34, T12-35)
      'GET /payments/:id',
      'GET /payments/:id/receipt-url',
      'POST /payments/:id/receipt/resend',
      'POST /payments/:id/review-done',
      'POST /payments/:id/reverse',
      'POST /payments/:id/reallocate',
      'GET /me/payments/:id',
      'GET /me/payments/:id/receipt-url',
      'GET /units/:unitId/advances',
      // module 13 (13.1): another society's ledger account id is 404 LEDGER_ACCOUNT_NOT_FOUND (tests/modules/accounts/accounts.ledger.test.ts)
      'PATCH /accounts/ledger-accounts/:id',
      // module 13 (13.2a): another society's expense id is 404 EXPENSE_NOT_FOUND on every route (tests/modules/accounts/accounts.expenses.rules.test.ts, T13-35)
      'GET /expenses/:id',
      'PATCH /expenses/:id',
      'DELETE /expenses/:id',
      'POST /expenses/:id/submit',
      'POST /expenses/:id/withdraw',
      'POST /expenses/:id/reverse',
      // module 13 (13.3b): another society's statement is 404 STATEMENT_NOT_FOUND, its line 404 STATEMENT_LINE_NOT_FOUND and its bank account's BRS 404 BANK_ACCOUNT_NOT_FOUND (tests/modules/accounts/accounts.statements.match.test.ts, T13-35)
      'GET /accounts/bank-statements/:id',
      'GET /accounts/bank-statements/:id/lines',
      'POST /accounts/bank-statements/:id/auto-match',
      'POST /accounts/bank-statements/:id/mark-reconciled',
      'GET /accounts/bank-statement-lines/:id/candidates',
      'POST /accounts/bank-statement-lines/:id/match',
      'POST /accounts/bank-statement-lines/:id/unmatch',
      'POST /accounts/bank-statement-lines/:id/ignore',
      'POST /accounts/bank-statement-lines/:id/create-entry',
      'GET /accounts/bank-accounts/:id/brs',
      // module 13 (13.4a): another society's deposit is 404 DEPOSIT_NOT_FOUND on every deposit route; the year close path carries only the financial year of the caller's society (tests/modules/accounts/accounts.deposits.flow.test.ts and accounts.periods.test.ts, T13-35)
      'GET /accounts/deposits/:id',
      'POST /accounts/deposits/:id/deduct',
      'POST /accounts/deposits/:id/forfeit',
      'POST /accounts/deposits/:id/refund-request',
      'POST /accounts/deposits/:id/refund-paid',
      'POST /accounts/deposits/:id/cancel',
      'POST /accounts/financial-years/:fy/close',
      // module 13 (13.4b): another society's fund is 404 FUND_NOT_FOUND on the resident statement (tests/modules/accounts/accounts.reports.http.test.ts)
      'GET /me/society-finances/funds/:id/statement',
      // :report is a report name, not an id; ledgerAccountId and fundId of another society are 404 (tests/modules/accounts/accounts.reports.test.ts)
      'GET /accounts/reports/:report',
      'GET /accounts/exports/:id', // another society's or another user's export job is 404 EXPORT_NOT_FOUND (accounts.reports.http.test.ts)
      // module 14 (14.2a): another society's approval request id is 404 APPROVAL_NOT_FOUND on every route (tests/modules/approvals/approvals.inbox.test.ts, T14-36)
      'GET /approvals/:id',
      'POST /approvals/:id/approve',
      'POST /approvals/:id/reject',
      'POST /approvals/:id/request-changes',
      'POST /approvals/:id/cancel',
      'POST /approvals/:id/reassign',
      // module 15: another society's ticket, category, SLA policy or escalation rule id is 404 TICKET_NOT_FOUND / CATEGORY_NOT_FOUND / SLA_POLICY_NOT_FOUND / RULE_NOT_FOUND on every route (tests/modules/helpdesk/helpdesk.admin.test.ts, helpdesk.me.tickets.test.ts, helpdesk.categories.test.ts); the QR route carries a location token that resolves inside the caller's society only
      'PATCH /ticket-categories/:id',
      'POST /ticket-categories/:id/archive',
      'POST /ticket-categories/:id/restore',
      'PATCH /sla-policies/:id',
      'POST /sla-policies/:id/archive',
      'PATCH /escalation-rules/:id',
      'DELETE /escalation-rules/:id',
      'GET /tickets/:id',
      'PATCH /tickets/:id',
      'POST /tickets/:id/assign',
      'POST /tickets/:id/unassign',
      'POST /tickets/:id/transition',
      'POST /tickets/:id/merge',
      'POST /tickets/:id/estimate',
      'GET /tickets/:id/comments',
      'POST /tickets/:id/comments',
      'DELETE /tickets/:id/comments/:commentId',
      'GET /tickets/:id/files/:fileId/download-url',
      'GET /me/building-issues/qr/:qrToken',
      'GET /me/tickets/:id',
      'POST /me/tickets/:id/upvote',
      'DELETE /me/tickets/:id/upvote',
      'GET /me/tickets/:id/comments',
      'POST /me/tickets/:id/comments',
      'GET /me/tickets/:id/files/:fileId/download-url',
      'POST /me/tickets/:id/confirm',
      'POST /me/tickets/:id/rating',
      'POST /me/tickets/:id/reopen',
      'POST /me/tickets/:id/cancel',
      'POST /me/tickets/:id/escalate',
      'POST /me/tickets/:id/estimate-decision',
      'GET /me/approval-requests/:id',
      'POST /me/approval-requests/:id/cancel',
      // module 16 (16.1): another society's notice id is 404 NOTICE_NOT_FOUND on every notice route (tests/modules/communication/communication.notices.crud.test.ts and receipts.test.ts, T16-31)
      'GET /notices/:id',
      'PATCH /notices/:id',
      'DELETE /notices/:id',
      'POST /notices/:id/publish',
      'POST /notices/:id/withdraw',
      'POST /notices/:id/cancel-schedule',
      'POST /notices/:id/recall',
      'POST /notices/:id/pin',
      'POST /notices/:id/unpin',
      'POST /notices/:id/archive',
      'POST /notices/:id/duplicate',
      'POST /notices/:id/remind',
      'POST /notices/:id/restored',
      'GET /notices/:id/receipts',
      'GET /notices/:id/receipts/export',
      'GET /notices/:id/attachments/:fileId/download-url',
      'POST /notices/:id/acknowledge',
      // module 16 (16.3): another society's survey id is 404 SURVEY_NOT_FOUND and another society's alert id 404 EMERGENCY_NOT_FOUND on every route, the
      // /me and /gate routes included (tests/modules/communication/communication.isolation.test.ts, communication.surveys.test.ts and communication.emergency.test.ts, T16-31)
      'GET /surveys/:id',
      'PATCH /surveys/:id',
      'DELETE /surveys/:id',
      'POST /surveys/:id/publish',
      'POST /surveys/:id/close',
      'POST /surveys/:id/cancel',
      'GET /surveys/:id/results',
      'GET /surveys/:id/results/export',
      'GET /me/surveys/:id',
      'POST /me/surveys/:id/responses',
      'GET /emergency-broadcasts/:id',
      'GET /emergency-broadcasts/:id/roll-call',
      'POST /emergency-broadcasts/:id/updates',
      'POST /emergency-broadcasts/:id/realert',
      'POST /emergency-broadcasts/:id/resolve',
      'POST /emergency-broadcasts/:id/cancel',
      'POST /emergency-broadcasts/:id/responses',
      'POST /emergency-broadcasts/:id/responses/:responseId/attend',
      'GET /gate/emergency-broadcasts/:id/roll-call',
      'POST /gate/emergency-broadcasts/:id/responses',
      // module 16 (16.2): another society's notice is 404 NOTICE_NOT_FOUND on the resident routes (tests/modules/communication/communication.isolation.test.ts and
      // me.notices.test.ts) and another user's or another society's bell item is 404 NOTIFICATION_NOT_FOUND (me.bell.test.ts); the /platform/* template and
      // delivery routes are platform-wide
      'GET /me/notices/:id',
      'POST /me/notices/:id/acknowledge',
      'GET /me/notices/:id/attachments/:fileId/download-url',
      'POST /notifications/:id/read',
      // module 17 (17.3 admin): another society's entry, pass, parcel or blacklist id is 404 with its entity code on every admin visitor route
      // (tests/modules/gate/gate.admin.test.ts "tenant isolation (T17-32)")
      'GET /visitors/entries/:id',
      'GET /visitors/entries/:id/photo-url',
      'GET /visitors/entries/:id/mobile',
      'POST /visitors/entries/:id/exit',
      'POST /visitors/passes/:id/cancel',
      'POST /visitors/deliveries/:id/return',
      'PATCH /visitors/blacklist/:id',
      'POST /visitors/blacklist/:id/remove',
      // module 17.2 visitors: another society's entry id is 404 VISITOR_ENTRY_NOT_FOUND on every gate route
      // (tests/modules/gate/gate.gatevisitors.routes.test.ts, "tenant isolation of the 17.2 gate visitor id routes")
      'GET /gate/visitors/entries/:id',
      'POST /gate/visitors/entries/:id/resend',
      'POST /gate/visitors/entries/:id/record-decision',
      'POST /gate/visitors/entries/:id/cancel',
      'POST /gate/visitors/entries/:id/check-in',
      'POST /gate/visitors/entries/:id/exit',
      'POST /gate/visitors/entries/:id/photo',
      // module 17.2 deliveries: another society's delivery id is 404 DELIVERY_NOT_FOUND
      // (tests/modules/gate/gate.bootstrap.events.test.ts, "tenant isolation of the 17.2 gate delivery id routes")
      'POST /gate/deliveries/:id/collect',
      'POST /gate/deliveries/:id/return',
      // module 17 (17.3 resident): another society's (or another unit's) entry, pass or parcel id is 404 VISITOR_ENTRY_NOT_FOUND / PASS_NOT_FOUND /
      // DELIVERY_NOT_FOUND on every route (tests/modules/gate/gate.me.guards.test.ts "a resident of another society gets 404", T17-33)
      'GET /me/visitors/:id',
      'GET /me/visitors/:id/photo-url',
      'POST /me/visitors/:id/approve',
      'POST /me/visitors/:id/deny',
      'GET /me/visitor-passes/:id',
      'POST /me/visitor-passes/:id/cancel',
      'POST /me/visitor-passes/:id/regenerate-code',
      'POST /me/deliveries/:id/allow-handover',
      // module 17 (17.1): another society's device, shift, checkpoint or round id is 404 DEVICE_NOT_FOUND / SHIFT_NOT_FOUND / CHECKPOINT_NOT_FOUND /
      // ROUND_NOT_FOUND on every route, the /gate routes included; another society's device cookie is 401 DEVICE_NOT_PAIRED (tests/modules/gate/
      // gate.devices.test.ts "T17-16 device middleware", gate.shifts.test.ts "T17-32 another society shift id", gate.patrol.test.ts "T17-32 another society ids")
      'PATCH /security/guard-devices/:id',
      'POST /security/guard-devices/:id/pairing-code',
      'POST /security/guard-devices/:id/reset-pin',
      'POST /security/guard-devices/:id/revoke',
      'PATCH /security/guard-shifts/:id',
      'POST /security/guard-shifts/:id/cancel',
      'POST /security/guard-shifts/:id/end',
      'POST /gate/shift/handovers/:shiftId/acknowledge',
      'PATCH /security/patrol-checkpoints/:id',
      'POST /security/patrol-checkpoints/:id/archive',
      'POST /security/patrol-checkpoints/:id/rotate-token',
      'GET /security/patrol-rounds/:id',
      'POST /gate/patrol/rounds/:id/start',
      // module 17 (17.4): another society's access card id is 404 ACCESS_CARD_NOT_FOUND and key entry id 404 KEY_ENTRY_NOT_FOUND on every route, the gate
      // return included (tests/modules/gate/gate.cards.routes.test.ts and gate.keys.routes.test.ts, "T17-32 ..." tests)
      'GET /security/access-cards/:id',
      'POST /security/access-cards/:id/block',
      'POST /security/access-cards/:id/unblock',
      'POST /security/access-cards/:id/return',
      'POST /security/access-cards/:id/report-lost',
      'POST /security/access-cards/:id/cancel',
      'POST /security/key-register/:id/return',
      'POST /security/key-register/:id/report-lost',
      'POST /gate/keys/:id/return',
      // module 17 (17.4): another society's SOS id is 404 SOS_NOT_FOUND on the admin, gate and resident routes, another society's incident id
      // 404 INCIDENT_NOT_FOUND (tests/modules/gate/gate.incidents.routes.test.ts "T17-32", tests/modules/gate/gate.sos.routes.test.ts)
      'GET /security/sos/:id',
      'POST /security/sos/:id/acknowledge',
      'POST /security/sos/:id/resolve',
      'POST /gate/sos/:id/acknowledge',
      'POST /gate/sos/:id/responder-status',
      'POST /gate/sos/:id/resolve',
      'POST /me/sos/:id/cancel',
      // module 25: GET /me/sos/:id is 404 SOS_NOT_FOUND for another society or another flat (tests/modules/gate/gate.sos.routes.test.ts "module 25")
      'GET /me/sos/:id',
      'GET /security/incidents/:id',
      'PATCH /security/incidents/:id',
      // module 18 (18.1): another society's amenity id is 404 AMENITY_NOT_FOUND on every amenity route, the /me availability included
      // (tests/modules/amenities/amenities.catalogue.test.ts, T18-26), and another society's blackout id is 404 BLACKOUT_NOT_FOUND
      // (tests/modules/amenities/amenities.blackouts.test.ts, T18-26)
      'GET /amenities/:id',
      'PATCH /amenities/:id',
      'DELETE /amenities/:id',
      'PUT /amenities/:id/rules',
      'POST /amenities/:id/status',
      'GET /amenities/:id/availability',
      'GET /me/amenities/:id/availability',
      'PATCH /amenities/blackouts/:id',
      'DELETE /amenities/blackouts/:id',
      // module 18 (18.3): another society's booking id is 404 BOOKING_NOT_FOUND on every read and operation route, and another flat's booking is
      // 404 on the /me routes (tests/modules/amenities/amenities.reads.test.ts, T18-26, T18-27)
      'GET /bookings/:id',
      'POST /bookings/:id/check-in',
      'POST /bookings/:id/check-out',
      'POST /bookings/:id/no-show',
      'POST /bookings/:id/damage',
      'POST /bookings/:id/damage/decide',
      'POST /bookings/:id/release-deposit',
      'GET /me/bookings/:id',
      'GET /me/bookings/:id/calendar.ics',
      // module 18 (18.2): another society's booking id is 404 BOOKING_NOT_FOUND on the admin cancel route, and another flat's booking is 404 on the
      // /me pay, accept-offer and cancel routes (tests/modules/amenities/amenities.booking.http.test.ts, T18-26 and T18-27)
      'POST /me/bookings/:id/pay',
      'POST /me/bookings/:id/accept-offer',
      'POST /me/bookings/:id/cancel',
      'POST /bookings/:id/cancel',
      // module 19 (19.1): another society's slot id is 404 SLOT_NOT_FOUND and allotment id 404 ALLOTMENT_NOT_FOUND on every route
      // (tests/modules/parking/parking.slots.test.ts and parking.allotments.test.ts, "T19-31 ..." tests)
      'GET /parking/slots/:id',
      'PATCH /parking/slots/:id',
      'POST /parking/slots/:id/archive',
      'POST /parking/slots/:id/restore',
      'DELETE /parking/slots/:id',
      'GET /parking/allotments/:id',
      'PATCH /parking/allotments/:id',
      'POST /parking/allotments/:id/end',
      'POST /parking/allotments/:id/cancel',
      'POST /parking/allotments/:id/transfer',
      // module 19 (19.2): another society's vehicle id is 404 VEHICLE_NOT_FOUND on every admin and /me vehicle route, another flat's vehicle is 404
      // on the /me routes, and another society's sticker id is 404 STICKER_NOT_FOUND (tests/modules/parking/parking.vehicles.test.ts and
      // tests/modules/parking/parking.stickers.test.ts, T19-31, T19-32)
      'GET /vehicles/:id',
      'PATCH /vehicles/:id',
      'POST /vehicles/:id/verify',
      'POST /vehicles/:id/block',
      'POST /vehicles/:id/unblock',
      'POST /vehicles/:id/deactivate',
      'GET /vehicles/:id/documents/:docType/download-url',
      'POST /parking/stickers/:id/return',
      'POST /parking/stickers/:id/lost',
      'POST /parking/stickers/:id/revoke',
      'POST /parking/stickers/:id/replace',
      'POST /parking/stickers/:id/renew',
      'PATCH /me/vehicles/:id',
      'DELETE /me/vehicles/:id',
      'GET /me/vehicles/:id/documents/:docType/download-url',
      // module 19 (19.4): another society's waitlist entry is 404 WAITLIST_ENTRY_NOT_FOUND on the admin and /me routes
      // (tests/modules/parking/parking.waitlist.test.ts, T19-31), and another society's draw key (or a draw the caller's flats did not
      // take part in, on /me) is 404 DRAW_NOT_FOUND (tests/modules/parking/parking.lottery.test.ts, T19-31)
      'POST /parking/waitlist/:id/offer',
      'POST /parking/waitlist/:id/accept',
      'POST /parking/waitlist/:id/decline',
      'POST /parking/waitlist/:id/withdraw',
      'GET /parking/waitlist/draws/:drawKey',
      'POST /parking/waitlist/draws/:drawKey/confirm',
      'POST /parking/waitlist/draws/:drawKey/reject',
      'POST /me/parking/waitlist/:id/accept',
      'POST /me/parking/waitlist/:id/decline',
      'POST /me/parking/waitlist/:id/withdraw',
      'GET /me/parking/draws/:drawKey',
      // module 19 (19.3, T19-31): another society's violation id is 404 VIOLATION_NOT_FOUND on the admin, gate and /me routes
      // (tests/modules/parking/parking.violations.test.ts, "admin list filters ... detail of another society is 404"), and another society's
      // guest session is 404 ALLOTMENT_NOT_FOUND on the admin and gate check-out and the /me cancel
      // (tests/modules/parking/parking.guest.test.ts, "T19-38 suspended ...")
      'GET /parking/violations/:id',
      'POST /parking/violations/:id/identify',
      'POST /parking/violations/:id/resolve',
      'POST /parking/violations/:id/dismiss',
      'POST /parking/violations/:id/fine',
      'POST /parking/guest-sessions/:id/check-out',
      'POST /me/parking/guest-bookings/:id/cancel',
      'POST /me/parking/violations/:id/acknowledge',
      'POST /me/parking/violations/:id/resolve',
      'POST /gate/parking/guest-sessions/:id/check-out',
      'POST /gate/parking/violations/:id/resolve',
      // module 20 (20.2, T20-21): another society's help id is 404 HELP_NOT_FOUND, link id 404 HELP_LINK_NOT_FOUND, review link 404
      // REVIEW_NOT_FOUND (tests/modules/staff/staff.helps.test.ts "T20-21 ..." and staff.reviews.test.ts "... another society ...")
      'GET /domestic-help/:id',
      'PATCH /domestic-help/:id',
      'DELETE /domestic-help/:id',
      'POST /domestic-help/:id/approve',
      'POST /domestic-help/:id/reject',
      'POST /domestic-help/:id/suspend',
      'POST /domestic-help/:id/reactivate',
      'POST /domestic-help/:id/links',
      'PATCH /domestic-help/links/:linkId',
      'POST /domestic-help/links/:linkId/end',
      'GET /domestic-help/:id/credential',
      'POST /domestic-help/:id/credential/regenerate',
      'POST /domestic-help/:id/blacklist',
      'POST /domestic-help/:id/unblacklist',
      'POST /domestic-help/:id/absences',
      'POST /domestic-help/reviews/:linkId/publish',
      'POST /domestic-help/reviews/:linkId/hide',
      // module 20 (20.3, T20-21): another society's shift id is 404 SHIFT_NOT_FOUND (tests/modules/staff/staff.roster.test.ts), visit id
      // 404 ATTENDANCE_NOT_FOUND (tests/modules/staff/staff.attendance.test.ts), leave id 404 LEAVE_NOT_FOUND on the admin routes and on the
      // work app cancel of someone else's leave (tests/modules/staff/staff.leave.test.ts)
      'PATCH /staff/shifts/:id',
      'POST /staff/shifts/:id/cancel',
      'PATCH /staff/attendance/visits/:id',
      'POST /staff/attendance/visits/:id/void',
      'POST /staff/leave/:id/approve',
      'POST /staff/leave/:id/reject',
      'POST /staff/leave/:id/cancel',
      'POST /work/staff/leave/:id/cancel',
      // module 20 (20.1, T20-21): another society's staff id is 404 STAFF_NOT_FOUND on every /staff/:id route
      // (tests/modules/staff/staff.people.test.ts, "T20-28 ... T20-21 ..."), another society's verification id is 404 VERIFICATION_NOT_FOUND
      // and a link of another flat is 404 HELP_LINK_NOT_FOUND (tests/modules/staff/staff.verifications.test.ts, "T20-41 ..." and "resident police upload ...")
      'GET /staff/:id',
      'PATCH /staff/:id',
      'DELETE /staff/:id',
      'POST /staff/:id/suspend',
      'POST /staff/:id/reactivate',
      'POST /staff/:id/exit',
      'POST /staff/:id/login-invite',
      'POST /staff/:id/login-end',
      'GET /staff/:id/credential',
      'POST /staff/:id/credential/regenerate',
      'POST /staff/:id/blacklist',
      'POST /staff/:id/unblacklist',
      'PATCH /staff/verifications/:id',
      'POST /staff/verifications/:id/verify',
      'POST /staff/verifications/:id/reject',
      'GET /staff/verifications/:id/document-url',
      'POST /me/domestic-help/links/:linkId/verifications',
      // module 20 (20.4, T20-22): another flat's or another society's link is 404 HELP_LINK_NOT_FOUND on every /me link route, and another
      // resident's absence is 404 ABSENCE_NOT_FOUND (tests/modules/staff/staff.me.test.ts, "T20-22 ..." and "absences: ..."); gate and
      // self check-in routes take no id in the path (T20-23 in tests/modules/staff/staff.gate.test.ts)
      'GET /me/domestic-help/links/:linkId',
      'PATCH /me/domestic-help/links/:linkId',
      'POST /me/domestic-help/links/:linkId/end',
      'GET /me/domestic-help/links/:linkId/visits',
      'GET /me/domestic-help/links/:linkId/credential',
      'POST /me/domestic-help/links/:linkId/absences',
      'DELETE /me/domestic-help/absences/:absenceId',
      'PUT /me/domestic-help/links/:linkId/review',
      'DELETE /me/domestic-help/links/:linkId/review',
      // module 21 (T21-31): another society's id is 404 on every id route. Each part proves its rows in its own file under tests/modules/vendors/:
      // 21.1 VENDOR_NOT_FOUND / CONTRACT_NOT_FOUND (vendors.vendors.test.ts, vendors.bank.test.ts, vendors.contracts.test.ts)
      'GET /vendors/:id',
      'PATCH /vendors/:id',
      'DELETE /vendors/:id',
      'POST /vendors/:id/status',
      'PUT /vendors/:id/bank-details',
      'POST /vendors/:id/bank-details/verify',
      'POST /vendors/:id/bank-details/reveal',
      'POST /vendors/:id/portal-invite',
      'POST /vendors/:id/portal-revoke',
      'GET /vendor-contracts/:id',
      'PATCH /vendor-contracts/:id',
      'POST /vendor-contracts/:id/activate',
      'POST /vendor-contracts/:id/terminate',
      'POST /vendor-contracts/:id/renew',
      'DELETE /vendor-contracts/:id',
      // 21.2 PURCHASE_ORDER_NOT_FOUND (vendors.po.test.ts, "lists with filters ... another society's PO is 404 (T21-31)")
      'GET /purchase-orders/:id',
      'PATCH /purchase-orders/:id',
      'DELETE /purchase-orders/:id',
      'POST /purchase-orders/:id/submit',
      'POST /purchase-orders/:id/withdraw',
      'POST /purchase-orders/:id/issue',
      'POST /purchase-orders/:id/receipts',
      'POST /purchase-orders/:id/cancel',
      'POST /purchase-orders/:id/close',
      'GET /purchase-orders/:id/pdf-url',
      // 21.3 BILL_NOT_FOUND (vendors.bills.test.ts)
      'GET /vendor-bills/:id',
      'PATCH /vendor-bills/:id',
      'DELETE /vendor-bills/:id',
      'POST /vendor-bills/:id/submit',
      'POST /vendor-bills/:id/withdraw',
      'POST /vendor-bills/:id/cancel',
      // 21.4 ASSET_NOT_FOUND (a token of another society too) / SCHEDULE_NOT_FOUND / WORK_ORDER_NOT_FOUND
      // (vendors.assets.test.ts, vendors.schedules.test.ts, vendors.workorders.test.ts)
      'GET /assets/scan/:qrToken',
      'GET /assets/:id',
      'PATCH /assets/:id',
      'DELETE /assets/:id',
      'POST /assets/:id/status',
      'POST /assets/:id/qr-token/rotate',
      // QR sheet job: another society (or another requester) gets 404 FILE_NOT_FOUND (vendors.assets.test.ts, QR sheet download)
      'GET /assets/qr-tags/:jobId/pdf-url',
      'GET /maintenance-schedules/:id',
      'GET /maintenance-schedules/:id/preview',
      'PATCH /maintenance-schedules/:id',
      'POST /maintenance-schedules/:id/status',
      'GET /work-orders/:id',
      'PATCH /work-orders/:id',
      'POST /work-orders/:id/assign',
      'POST /work-orders/:id/status',
      'POST /work-orders/:id/verify',
      'POST /work-orders/:id/cancel',
      // 21.5 METER_NOT_FOUND / READING_NOT_FOUND (vendors.meters.test.ts, vendors.readings.test.ts)
      'GET /utility-meters/:id',
      'PATCH /utility-meters/:id',
      'POST /utility-meters/:id/replace',
      'PATCH /utility-readings/:id',
      'DELETE /utility-readings/:id',
      'POST /utility-readings/:id/reject',
      'POST /utility-readings/:id/void',
      // module 22 (T22 tenant isolation, BR-22-86): another society's id is 404 on every id route. Each part proves its rows in its own file under
      // tests/modules/governance/:
      // 22.1 MEETING_NOT_FOUND / AGENDA_ITEM_NOT_FOUND / ATTENDEE_NOT_FOUND (governance.meetings.test.ts, governance.agenda.test.ts)
      'GET /meetings/:id',
      'PATCH /meetings/:id',
      'DELETE /meetings/:id',
      'POST /meetings/:id/publish',
      'POST /meetings/:id/cancel',
      'GET /meetings/:id/agenda',
      'POST /meetings/:id/agenda',
      'POST /meetings/:id/agenda/reorder',
      'POST /meetings/:id/agenda/apply-template',
      'PATCH /meetings/:id/agenda/:itemId',
      'DELETE /meetings/:id/agenda/:itemId',
      'GET /meetings/:id/attendees',
      'POST /meetings/:id/attendees',
      'DELETE /meetings/:id/attendees/:attendeeId',
      'GET /me/meetings/:id',
      'PUT /me/meetings/:id/rsvp',
      // 22.2 MEETING_NOT_FOUND / RESOLUTION_NOT_FOUND / ACTION_ITEM_NOT_FOUND / ATTENDEE_NOT_FOUND (governance.conduct.test.ts,
      // governance.resolutions.test.ts, governance.minutes.test.ts, governance.actions.test.ts)
      'POST /meetings/:id/start',
      'POST /meetings/:id/adjourn',
      'POST /meetings/:id/close',
      'POST /meetings/:id/attendance',
      'GET /meetings/:id/quorum',
      'GET /meetings/:id/qr',
      'POST /meetings/:id/attendees/:attendeeId/proxy/verify',
      'POST /me/meetings/:id/check-in',
      'POST /me/meetings/:id/join',
      'POST /me/meetings/:id/proxy',
      'DELETE /me/meetings/:id/proxy',
      'GET /meetings/:id/resolutions',
      'POST /meetings/:id/resolutions',
      'GET /resolutions/:id', // 22.2 addition: governance.resolutions.test.ts "T22-01 ..."
      'PATCH /resolutions/:id',
      'POST /resolutions/:id/withdraw',
      'POST /resolutions/:id/link',
      'GET /meetings/:id/minutes',
      'POST /meetings/:id/minutes/generate-draft',
      'PUT /meetings/:id/minutes',
      'POST /meetings/:id/minutes/submit',
      'POST /meetings/:id/minutes/errata',
      'GET /meetings/:id/minutes/download-url',
      'POST /meetings/:id/action-items',
      'PATCH /action-items/:id',
      'POST /action-items/:id/complete',
      'POST /action-items/:id/cancel',
      'POST /action-items/:id/reopen',
      // 22.3 POLL_NOT_FOUND (governance.polls.test.ts, "T22-01 tenant isolation: another society's poll id is 404 ..."), ROLL_ENTRY_NOT_FOUND for a vote id of another poll
      'GET /polls/:id',
      'PATCH /polls/:id',
      'DELETE /polls/:id',
      'POST /polls/:id/roll-preview',
      'POST /polls/:id/publish',
      'POST /polls/:id/close',
      'POST /polls/:id/cancel',
      'GET /polls/:id/roll',
      'GET /polls/:id/results',
      'POST /polls/:id/results/publish',
      'GET /polls/:id/export',
      'POST /polls/:id/roll/:voteId/proxy/verify',
      'GET /me/polls/:id',
      'POST /me/polls/:id/votes',
      'POST /me/polls/:id/proxy',
      'DELETE /me/polls/:id/proxy',
      // 22.4 ELECTION_NOT_FOUND / CANDIDATE_NOT_FOUND / ROLL_ENTRY_NOT_FOUND (governance.elections.test.ts, governance.officer.test.ts,
      // governance.nominations.test.ts, governance.election-ballots.test.ts)
      'GET /elections/:id',
      'PATCH /elections/:id',
      'DELETE /elections/:id',
      'POST /elections/:id/announce',
      'POST /elections/:id/cancel',
      'GET /elections/:id/roll',
      'GET /elections/:id/candidates',
      'GET /elections/:id/results',
      'GET /elections/:id/sponsors', // 22.4 addition (governance.elections.test.ts, T22-01)
      'POST /elections/:id/nominations',
      'POST /elections/:id/officer/roll/refresh',
      'POST /elections/:id/officer/roll',
      'POST /elections/:id/officer/roll/:voteId',
      'POST /elections/:id/officer/scrutinise/:candidateId',
      'POST /elections/:id/officer/proxy/:voteId/verify',
      'POST /elections/:id/officer/count',
      'POST /elections/:id/officer/tie-break',
      'POST /elections/:id/officer/declare',
      'GET /me/elections/:id',
      'POST /me/elections/:id/nominations',
      'POST /me/elections/:id/nominations/:candidateId/consent',
      'POST /me/elections/:id/nominations/:candidateId/withdraw',
      'POST /me/elections/:id/votes',
      'POST /me/elections/:id/proxy',
      'DELETE /me/elections/:id/proxy',
      // module 23 (BR-23-76): another society's id is 404 on every id route. Each part proves its rows in its own file under
      // tests/modules/documents/:
      // 23.1 FOLDER_NOT_FOUND / DOCUMENT_NOT_FOUND / NOT_FOUND (documents.folders.test.ts, documents.library.test.ts, documents.versions.test.ts)
      'PATCH /document-folders/:id',
      'DELETE /document-folders/:id',
      'POST /document-folders/:id/legal-hold',
      'DELETE /document-folders/:id/legal-hold',
      'GET /documents/packs/:id',
      'GET /documents/:id',
      'PATCH /documents/:id',
      'POST /documents/:id/versions',
      'GET /documents/:id/versions',
      'POST /documents/:id/versions/:versionNo/restore',
      'GET /documents/:id/download-url',
      'POST /documents/:id/archive',
      'POST /documents/:id/unarchive',
      'POST /documents/:id/legal-hold',
      'DELETE /documents/:id/legal-hold',
      'GET /documents/:id/access-log',
      'GET /me/society-documents/:id/download-url',
      // 23.2 NOT_FOUND (documents.certificates.test.ts)
      'GET /certificate-requests/:id',
      'POST /certificate-requests/:id/cancel',
      'POST /certificate-requests/:id/waive-fee',
      'POST /certificate-requests/:id/revoke',
      'POST /certificate-requests/:id/regenerate-pdf',
      'GET /certificate-requests/:id/download-url',
      'GET /me/certificate-requests/:id',
      'POST /me/certificate-requests/:id/cancel',
      'GET /me/certificate-requests/:id/download-url',
      // 23.3 NOT_FOUND (documents.registers.test.ts, documents.shares.test.ts, documents.nominations.test.ts)
      'GET /registers/members/:id',
      'PATCH /registers/members/:id',
      'POST /registers/members/:id/cease',
      'GET /registers/members/:id/nominations',
      'POST /registers/members/:id/nominations',
      'POST /registers/members/:id/nominations/revoke',
      'GET /registers/exports/:id',
      'GET /share-certificates/:id',
      'PATCH /share-certificates/:id',
      'POST /share-certificates/:id/submit',
      'POST /share-certificates/:id/discard',
      'POST /share-certificates/:id/duplicate',
      'POST /share-certificates/:id/cancel',
      'GET /share-certificates/:id/download-url',
      'GET /me/membership/share-certificates/:id/download-url',
      // 23.4 RULE_NOT_FOUND / NOT_FOUND (documents.rulebook.test.ts, documents.violations.test.ts)
      'GET /rules/:id',
      'PATCH /rules/:id',
      'DELETE /rules/:id',
      'POST /rules/:id/new-version',
      'POST /rules/:id/publish',
      'POST /rules/:id/retire',
      'GET /rules/:id/ack-summary',
      'GET /rule-violations/:id',
      'PATCH /rule-violations/:id',
      'POST /rule-violations/:id/notice',
      'POST /rule-violations/:id/response',
      'POST /rule-violations/:id/hearing',
      'POST /rule-violations/:id/decision',
      'POST /rule-violations/:id/appeal',
      'POST /rule-violations/:id/appeal-decision',
      'POST /rule-violations/:id/waive',
      'GET /rule-violations/:id/evidence/:fileId/download-url',
      'GET /me/violations/:id',
      'POST /me/violations/:id/response',
      'POST /me/violations/:id/appeal',
      'GET /me/violations/:id/evidence/:fileId/download-url',
      // 23.5 NOT_FOUND (documents.compliance.test.ts)
      'GET /compliance/items/:id',
      'PATCH /compliance/items/:id',
      'POST /compliance/items/:id/pause',
      'POST /compliance/items/:id/resume',
      'POST /compliance/items/:id/close',
      'GET /compliance/occurrences/:id',
      'POST /compliance/occurrences/:id/complete',
      'POST /compliance/occurrences/:id/not-applicable',
      // 24.1 KPI_NOT_FOUND for an unknown key; trends read only the caller's society (reports.dashboard.test.ts)
      'GET /dashboards/kpis/:kpiKey/trend',
      // 24.2 REPORT_NOT_FOUND; the runner reads only ctx.society (reports.runner.test.ts)
      'GET /reports/:reportKey',
      'GET /reports/:reportKey/run',
      // 24.4 NOT_FOUND for another society's job / saved report / schedule (reports.exports.test.ts, reports.saved.test.ts, reports.schedules.test.ts)
      'POST /reports/:reportKey/export',
      'GET /reports/exports/:jobId',
      'GET /reports/exports/:jobId/download-url',
      'POST /reports/exports/:jobId/cancel',
      'GET /reports/saved/:id',
      'PATCH /reports/saved/:id',
      'DELETE /reports/saved/:id',
      'GET /reports/schedules/:id',
      'PATCH /reports/schedules/:id',
      'DELETE /reports/schedules/:id',
      'POST /reports/schedules/:id/pause',
      'POST /reports/schedules/:id/resume',
      'POST /reports/schedules/:id/run-now',
      // 26 part C NOT_FOUND for another society's listing / group / member / lost and found item (tests/modules/community/boards.isolation.test.ts, T26-08)
      'GET /community/listings/:id',
      'PATCH /community/listings/:id',
      'DELETE /community/listings/:id',
      'POST /community/listings/:id/mark-sold',
      'POST /community/listings/:id/renew',
      'POST /community/listings/:id/interest',
      'GET /community/groups/:id',
      'PATCH /community/groups/:id',
      'POST /community/groups/:id/archive',
      'POST /community/groups/:id/restore',
      'POST /community/groups/:id/join',
      'POST /community/groups/:id/leave',
      'GET /community/groups/:id/members',
      'POST /community/groups/:id/members/:memberId/approve',
      'POST /community/groups/:id/members/:memberId/reject',
      'POST /community/groups/:id/members/:memberId/remove',
      'PATCH /community/groups/:id/members/:memberId',
      'GET /community/lost-found/:id',
      'PATCH /community/lost-found/:id',
      'DELETE /community/lost-found/:id',
      'POST /community/lost-found/:id/claim',
      'POST /community/lost-found/:id/claim/accept',
      'POST /community/lost-found/:id/claim/reject',
      'POST /community/lost-found/:id/claim/withdraw',
      'POST /community/lost-found/:id/returned',
      'POST /community/lost-found/:id/close',
      // module 25 has no id in a path: unitId (query or body) of another society or of a flat not held is 404 UNIT_NOT_FOUND
      // on /me/home, /me/search, /me/active-unit and PATCH /me/preferences (tests/modules/resident/*.test.ts, T25-02, T25-03, T25-22)
      // module 26 part A: another society's post, comment, listing, lost-found item, group, user or sanction id is 404 NOT_FOUND on every
      // route; DELETE /community/blocks/:userId of a stranger is the documented 200 no-op (tests/modules/community/feed.security.test.ts, T26-08)
      'GET /community/posts/:id',
      'PATCH /community/posts/:id',
      'DELETE /community/posts/:id',
      'GET /community/posts/:id/comments',
      'POST /community/posts/:id/comments',
      'DELETE /community/comments/:id',
      'PUT /community/posts/:id/reaction',
      'DELETE /community/posts/:id/reaction',
      'PUT /community/comments/:id/reaction',
      'DELETE /community/comments/:id/reaction',
      'PUT /community/blocks/:userId',
      'DELETE /community/blocks/:userId',
      'POST /community/moderation/posts/:id/pin',
      'POST /community/moderation/posts/:id/unpin',
      'POST /community/moderation/posts/:id/lock-comments',
      'POST /community/moderation/posts/:id/unlock-comments',
      'POST /community/moderation/sanctions/:id/lift',
      'GET /community/moderation/users/:userId',
      'POST /community/moderation/:targetType/:id/hide',
      'POST /community/moderation/:targetType/:id/restore',
      'POST /community/moderation/:targetType/:id/remove',
      'POST /community/moderation/:targetType/:id/approve',
      'POST /community/moderation/:targetType/:id/reject',
      // module 26 part B: another society's event id is 404 NOT_FOUND on every event route, RSVP and gallery included
      // (tests/modules/community/events.test.ts "T26-08")
      'GET /community/events/:id',
      'PATCH /community/events/:id',
      'DELETE /community/events/:id',
      'POST /community/events/:id/publish',
      'POST /community/events/:id/submit',
      'POST /community/events/:id/withdraw',
      'POST /community/events/:id/approve',
      'POST /community/events/:id/reject',
      'POST /community/events/:id/cancel',
      'PUT /community/events/:id/rsvp',
      'GET /community/events/:id/rsvps',
      'POST /community/events/:id/rsvps/:rsvpId/cancel',
      'GET /community/events/:id/photos',
      'POST /community/events/:id/photos',
      // module 27.1: another society's sync batch id is 404 NOT_FOUND; another society's deviceId filter is an empty list
      // (tests/modules/gate-console/sync.admin.test.ts, T27-18)
      'GET /security/sync-batches/:id',
    ]);
    const missing = listRoutes(app)
      .filter(r => (r.kind === 'society' || r.kind === 'platform') && /:[A-Za-z]+/.test(r.path))
      .filter(r => !r.path.startsWith('/platform/') && !covered.has(`${r.method} ${r.path}`))
      .map(r => `${r.method} ${r.path}`);
    expect(missing).toEqual([]);
  });

  it('T03-34 one login, many societies: the active society decides the roles and the permissions', async () => {
    const sky = await makeSociety('Sky Heights CHS');
    const green = await makeSociety('Green Park CHS');
    const rajesh = await memberUser(sky, 'chairman', { name: 'Rajesh' });
    await join(green, rajesh, 'secretary');
    const skyRole = await roleOf(sky.id!, 'treasurer');
    const g = as(await login(rajesh, { societyId: green.id! }));
    const list = await g('get', '/roles', undefined, { query: { limit: '100' } });
    expect(list.status, JSON.stringify(list.body)).toBe(200);
    expect(list.body.data.every((r: any) => r.id !== skyRole.id)).toBe(true);
    expect(list.body.pagination.total).toBe(15);
    expect((await g('get', `/roles/${skyRole.id}`)).body.code).toBe('ROLE_NOT_FOUND');
    const me = await g('get', '/auth/me');
    expect(me.body.data.activeSocietyId).toBe(green.id);
    expect(me.body.data.permissions).toContain('finance.billing.approve');
    expect(me.body.data.permissions).not.toContain('finance.billing.create'); // the Secretary has V A only
    expect(me.body.data.memberships.map((m: any) => m.roleKey).sort()).toEqual(['chairman', 'secretary']);
  });

  it('no society selected is SOCIETY_NOT_SELECTED; a header cannot choose the society', async () => {
    const sky = await makeSociety('Sky Heights CHS');
    const green = await makeSociety('Green Park CHS');
    const rajesh = await memberUser(sky, 'chairman');
    await join(green, rajesh, 'secretary');
    const c = as(await login(rajesh));
    const r = await c('get', '/roles');
    expect(r.status).toBe(403);
    expect(r.body.code).toBe('SOCIETY_NOT_SELECTED');
    const sneaky = await c('get', '/roles', undefined, {
      headers: { 'X-Society-Id': String(green.id) },
      query: { societyId: String(green.id) },
    });
    expect(sneaky.body.code).toBe('SOCIETY_NOT_SELECTED');
  });
});

describe('society status and support access (BR-03-17, BR-03-19)', () => {
  it('T03-40 a suspended society allows reads and blocks writes; a closed society blocks everything', async () => {
    const society = await makeSociety();
    const chair = await memberUser(society, 'chairman');
    const c = as(await login(chair));
    await sequelize.query(
      'UPDATE societies SET status = "SUSPENDED", suspensionCause = "MANUAL" WHERE id = :id',
      {
        replacements: { id: society.id },
      },
    );
    await flushAcl();
    expect((await c('get', '/roles')).status).toBe(200);
    const w = await c(
      'post',
      '/roles',
      { name: 'Blocked role', scope: 'society', permissionKeys: ['dashboard.today.view'] },
      { headers: idem() },
    );
    expect(w.status).toBe(423);
    expect(w.body.code).toBe('SOCIETY_SUSPENDED');
    await sequelize.query(
      'UPDATE societies SET status = "CLOSED", closedAt = NOW(3), suspensionCause = NULL WHERE id = :id',
      {
        replacements: { id: society.id },
      },
    );
    await flushAcl();
    const closed = await c('get', '/roles');
    expect(closed.status).toBe(423);
    expect(closed.body.code).toBe('SOCIETY_CLOSED');
  });

  /** A real support hand-off: the platform user issues a token and redeems it on the admin host. */
  async function supportSession(
    grantScope: 'READ_ONLY' | 'READ_WRITE',
    grantSociety: number,
    activeSociety: number,
  ) {
    const sa = await platformUser('platform_support');
    const platformCookies = await platformLogin(sa);
    const endsAt = new Date(nowMs() + 3_600_000);
    setAuthPorts({
      supportAccess: {
        validateForHandoff: async (_u, grantId) => ({
          grantId,
          societyId: activeSociety,
          scope: grantScope,
          endsAt,
        }),
        markEntered: async () => undefined,
        isGrantActive: async () => true,
        getGrantSummary: async () => ({ id: 1, scope: grantScope, endsAt }),
      },
    });
    setAccessPorts({
      support: {
        getActiveGrant: async (_u, s) => (s === grantSociety ? { id: 1, scope: grantScope, endsAt } : null),
      },
    });
    const h = await as(platformCookies, 'PLATFORM')('post', '/auth/support-handoff', { grantId: 1 });
    expect(h.status, JSON.stringify(h.body)).toBe(201);
    const r = await call(
      'post',
      '/auth/support-handoff/redeem',
      { handoffToken: h.body.data.handoffToken },
      { app: 'ADMIN' },
    );
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    return as(cookiesFrom(r), 'ADMIN');
  }

  it('T03-39 READ_ONLY support: members are readable and masked, writes are SUPPORT_GRANT_READ_ONLY', async () => {
    const society = await makeSociety();
    const chair = await memberUser(society, 'chairman');
    const s = await supportSession('READ_ONLY', society.id!, society.id!);
    const r = await s('get', '/members');
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body.data[0].mobile).toMatch(/XXXXX/);
    expect(r.body.data[0].mobile).not.toBe(chair.mobile);
    const w = await s(
      'post',
      '/members/invite',
      { name: 'Some One', mobile: '9820011100', roleId: 1 },
      { headers: idem() },
    );
    expect(w.status).toBe(403);
    expect(w.body.code).toBe('SUPPORT_GRANT_READ_ONLY');
  });

  it('a support grant for society B gives nothing in society C; READ_WRITE has no approve, import, export or role edit', async () => {
    const b = await makeSociety('B CHS');
    const c = await makeSociety('C CHS');
    const s = await supportSession('READ_WRITE', b.id!, c.id!);
    const r = await s('get', '/members');
    expect(r.status).toBe(403);
    expect(r.body.code).toBe('NOT_A_MEMBER');
    const rw = await supportPermissions(b.id!, 'READ_WRITE');
    expect(rw).toContain('helpdesk.tickets.edit');
    for (const k of rw) expect(k, k).not.toMatch(/\.(approve|import|export)$/);
    expect(rw).toContain('settings.roles.view');
    expect(rw).not.toContain('settings.roles.edit');
    expect(rw).not.toContain('settings.members.create');
    expect(rw).not.toContain('settings.subscription.edit');
    const ro = await supportPermissions(b.id!, 'READ_ONLY');
    expect(ro.every(k => k.endsWith('.view'))).toBe(true);
    expect(ro).not.toContain('residents.contacts.view');
  });
});

describe('cache fail-safe (T03-41)', () => {
  it('answers from MySQL when the cache store is down', async () => {
    const society = await makeSociety();
    const chair = await memberUser(society, 'chairman');
    const c = as(await login(chair));
    const down: KvStore = new Proxy(new MemoryKv(), {
      get: (target, prop) =>
        typeof (target as any)[prop] === 'function' && String(prop).startsWith('cache')
          ? () => Promise.reject(new Error('redis down'))
          : (target as any)[prop].bind(target),
    });
    setKv(down);
    const r = await c('get', '/roles');
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body.pagination.total).toBe(15);
    const m = await c('get', '/members');
    expect(m.status).toBe(200);
    // a denial is still a denial
    const fm = await memberUser(society, 'facility_manager');
    setKv(undefined);
    const f = as(await login(fm));
    setKv(down);
    expect((await f('get', '/members/export')).status).toBe(403);
    // writes still invalidate without failing the request
    const write = await c(
      'post',
      '/roles',
      { name: 'Written while down', scope: 'society', permissionKeys: ['dashboard.today.view'] },
      { headers: idem() },
    );
    expect(write.status).toBe(201);
  });

  it('a change is visible on the very next request even though the member access is cached', async () => {
    const society = await makeSociety();
    const chair = await memberUser(society, 'chairman');
    const fm = await memberUser(society, 'facility_manager');
    const c = as(await login(chair));
    const f = as(await login(fm));
    expect((await f('get', '/roles')).status).toBe(200); // cached now
    const role = await roleOf(society.id!, 'facility_manager');
    const r = await c('patch', `/roles/${role.id}`, {
      version: 1,
      permissionKeys: ['dashboard.today.view'],
      reason: 'Remove the access',
    });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect((await f('get', '/roles')).status).toBe(403);
  });
});
