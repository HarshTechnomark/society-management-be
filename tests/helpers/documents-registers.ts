import { InboxItem, sequelize, Tenancy } from '../../src/models';
import { residentUser } from './residents';
import type { DocWorld } from './documents';

/** Part 23.3 test helpers: co-owners and tenants with logins, step-up window, inbox polling. */

/** A co-owner (CO_OWNER link from 2026-01-01) with a login on the flat of `w.owners[i]`. */
export async function coOwnerOn(w: DocWorld, ownerIndex = 0, name = 'Joint Owner') {
  const unitId = w.owners[ownerIndex]!.unitId;
  const r = await residentUser(w.society, unitId, { relation: 'CO_OWNER', name });
  return { ...r, userId: r.user.id, residentId: r.resident.id!, unitId };
}

/** A tenant (live tenancy, TENANT link from 2026-01-01) on the flat of `w.owners[i]`. */
export async function tenantOn(w: DocWorld, ownerIndex = 0, name = 'Tenant Person') {
  const owner = w.owners[ownerIndex]!;
  const tenancy = await Tenancy.create({
    societyId: w.sid,
    unitId: owner.unitId,
    tenantResidentId: owner.residentId,
    landlordResidentId: owner.residentId,
    status: 'ACTIVE',
    agreementType: 'LEAVE_AND_LICENCE',
    agreementStart: '2026-01-01',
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
    moveInDate: '2026-01-01',
    renewalCount: 0,
    version: 1,
  } as never);
  const r = await residentUser(w.society, owner.unitId, { relation: 'TENANT', name, tenancyId: tenancy.id! });
  await tenancy.update({ tenantResidentId: r.resident.id! } as never);
  return { ...r, userId: r.user.id, residentId: r.resident.id!, unitId: owner.unitId };
}

/** Step-up window passed / fresh again: shift the session's authTime (UTC string, the 15-minute token stays valid). */
export const staleAuth = (userId: number) =>
  sequelize.query("UPDATE sessions SET authTime = '2026-12-07 04:00:00.000' WHERE userId = :userId", {
    replacements: { userId },
  });
export const freshAuth = (userId: number) =>
  sequelize.query("UPDATE sessions SET authTime = '2026-12-07 04:29:00.000' WHERE userId = :userId", {
    replacements: { userId },
  });

/** Inbox rows of a template for a user (notify runs after commit: waits up to 3 s). */
export async function inboxOf(userId: number, templateKey: string, min = 1): Promise<InboxItem[]> {
  for (let i = 0; i < 60; i++) {
    const rows = await InboxItem.findAll({ where: { userId, templateKey } });
    if (rows.length >= min) return rows;
    await new Promise(r => setTimeout(r, 50));
  }
  return InboxItem.findAll({ where: { userId, templateKey } });
}
