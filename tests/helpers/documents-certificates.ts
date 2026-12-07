import { expect } from 'vitest';
import { sequelize, InboxItem, Invoice, Tenancy } from '../../src/models';
import { systemCtx } from '../../src/types/context';
import { drainQueues } from '../../src/lib/queue';
import { invoices, setBillingPorts, unitLedger } from '../../src/modules/billing/billing.public';
import { settings } from '../../src/modules/society-setup/society-setup.public';
import { documentsSettings } from '../../src/modules/documents/documents.shared';
import type { CertificateType } from '../../src/modules/documents/documents.constants';
import type { CertificateTypeConfigView } from '../../src/modules/documents/documents.types';
import { idem } from './access';
import { decideOver, requestOf } from './approvals-decide';
import { residentUser } from './residents';
import type { DocWorld, Owner } from './documents';

/** Part 23.2 test helpers (certificate desk): residents of other kinds, dues, configuration, raise, decide, notifications. */

const sysCtx = (societyId: number) => ({
  ...systemCtx('test'),
  society: { id: societyId, name: '', status: 'ACTIVE', timezone: 'Asia/Kolkata', planKey: '' },
});

/** A tenant with a login on a unit (live ACTIVE tenancy, TENANT link). */
export async function tenantOn(w: DocWorld, ownerIndex = 0, name = 'Tenant Person') {
  const owner = w.owners[ownerIndex]!;
  const tenancy = await Tenancy.create({
    societyId: w.sid,
    unitId: owner.unitId,
    tenantResidentId: owner.residentId,
    landlordResidentId: owner.residentId,
    status: 'ACTIVE',
    agreementType: 'LEAVE_AND_LICENCE',
    agreementStart: '2026-11-01',
    agreementEnd: '2027-09-30',
    agreementRegistrationNo: null,
    monthlyRentPaise: 2_500_000,
    securityDepositPaise: 5_000_000,
    maintenancePayer: 'TENANT',
    occupantCount: 2,
    householdJson: null,
    inviteTenant: false,
    policeVerificationStatus: 'NOT_REQUIRED',
    source: 'ADMIN',
    moveInDate: '2026-11-01',
    renewalCount: 0,
    version: 1,
  } as never);
  const r = await residentUser(w.society, owner.unitId, { relation: 'TENANT', name, tenancyId: tenancy.id! });
  await tenancy.update({ tenantResidentId: r.resident.id! } as never);
  return { ...r, userId: r.user.id, residentId: r.resident.id!, unitId: owner.unitId, tenancy };
}

/** A family member (owner household) with a login. */
export async function familyOn(w: DocWorld, ownerIndex = 0, name = 'Family Person') {
  const owner = w.owners[ownerIndex]!;
  const r = await residentUser(w.society, owner.unitId, { relation: 'FAMILY', name, householdOf: 'OWNER' });
  return { ...r, userId: r.user.id, residentId: r.resident.id!, unitId: owner.unitId };
}

let ledgerRef = 900_000;
/** Moves the unit ledger balance by `paise` (positive = dues, negative = payment). */
export async function addDues(w: DocWorld, unitId: number, paise: number): Promise<void> {
  ledgerRef += 1;
  await sequelize.transaction(t =>
    unitLedger.post(
      sysCtx(w.sid) as never,
      {
        unitId,
        entryType: paise > 0 ? 'INVOICE' : 'PAYMENT',
        refType: paise > 0 ? 'invoice' : 'payment',
        refId: ledgerRef,
        debitPaise: paise > 0 ? paise : 0,
        creditPaise: paise > 0 ? 0 : -paise,
        date: '2026-12-01',
        narration: 'Test dues',
      } as never,
      t,
    ),
  );
}

/** Patches `certificates.config` for some types (the rest keep their values). */
export async function setCertConfig(
  societyId: number,
  patch: Partial<Record<CertificateType, Partial<CertificateTypeConfigView>>>,
): Promise<void> {
  const cur = (await documentsSettings(societyId)).certificatesConfig;
  const next = Object.fromEntries(
    Object.entries(cur).map(([k, v]) => [k, { ...v, ...(patch[k as CertificateType] ?? {}) }]),
  );
  await sequelize.transaction(t =>
    settings.set(sysCtx(societyId) as never, societyId, 'certificates.config' as never, next as never, t),
  );
}
export const setSettingValue = (societyId: number, key: string, value: unknown) =>
  sequelize.transaction(t =>
    settings.set(sysCtx(societyId) as never, societyId, key as never, value as never, t),
  );

/** POST /me/certificate-requests by an owner (or any resident client). */
export const raise = (
  who: { c: Owner['c']; unitId: number },
  certificateType: CertificateType,
  details: Record<string, unknown> = {},
  extra: Record<string, unknown> = {},
) =>
  who.c(
    'post',
    '/me/certificate-requests',
    { unitId: who.unitId, certificateType, details, ...extra },
    { headers: idem() },
  );

/** The module 14 request of a certificate request, decided over HTTP by `c` (default the secretary). */
export async function decide(
  w: DocWorld,
  requestId: number,
  verb: 'approve' | 'reject' = 'approve',
  c: Owner['c'] = w.secretary.c,
  reason = 'Decided in the test',
) {
  const req = await requestOf('CERTIFICATE_REQUEST', requestId);
  expect(req, 'approval request').toBeTruthy();
  const r = await decideOver(c as never, Number(req!.id), verb, reason);
  await drainQueues();
  return r;
}

/** Inbox rows of a template for a user (notify runs after commit: waits up to 3 s). */
export async function inboxOf(userId: number, templateKey: string, min = 1): Promise<InboxItem[]> {
  for (let i = 0; i < 60; i++) {
    const rows = await InboxItem.findAll({ where: { userId, templateKey } });
    if (rows.length >= min) return rows;
    await new Promise(r => setTimeout(r, 50));
  }
  return InboxItem.findAll({ where: { userId, templateKey } });
}
/** Settles after-commit work (notifications, jobs). */
export async function settle(): Promise<void> {
  await drainQueues();
  await new Promise(r => setTimeout(r, 100));
}

/** Module 12 stand-in for `onInvoiceCancelled` (a credit on a paid invoice releases its allocations first). Reset with `setBillingPorts()`. */
export function releaseOnCancel(societyId: number): void {
  setBillingPorts({
    payments: {
      onInvoiceCancelled: async (_ctx, invoiceId, t) => {
        const inv = await Invoice.findByPk(invoiceId, { transaction: t });
        const paid = Number(inv?.paidPaise ?? 0);
        if (paid > 0) await invoices.reverseAllocation(sysCtx(societyId) as never, invoiceId, paid, t);
      },
    },
  });
}
export { setBillingPorts };
