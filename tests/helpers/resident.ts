import { Resident, Society, UnitResident, User, sequelize } from '../../src/models';
import { settings } from '../../src/modules/society-setup/society-setup.public';
import { memberCtxFor } from '../../src/modules/resident/resident.access';
import { setNow } from '../../src/lib/clock';
import { resetRateLimits } from '../../src/middlewares/rateLimit.middleware';
import { flushAcl } from '../../src/modules/access-control/access-control.cache';
import { createLink } from '../../src/modules/residents/residents.links.service';
import { syncMembership } from '../../src/modules/residents/residents.sync';
import { registerResident } from '../../src/modules/resident/resident.public';
import { resetSources } from '../../src/modules/resident/resident.sources';
import { setExportBuilder } from '../../src/modules/resident/resident.export.service';
import { systemCtx } from '../../src/types/context';
import { as, lifecycleColumns, login, resetLogins } from './access';
import { resetResidents, residentSociety, residentUser } from './residents';

/** Module 25 fixtures. `resetResident()` in `beforeEach`; clock frozen at 2026-11-01 10:00 IST. */
export async function resetResident(): Promise<void> {
  await resetResidents();
  resetLogins();
  registerResident();
  resetSources();
  setExportBuilder(null);
  await resetRateLimits();
  setNow('2026-11-01T04:30:00Z');
}

/** A second unit link for the same resident (multi-flat owner). */
export async function addLink(
  society: Society,
  residentId: number,
  unitId: number,
  relation: 'OWNER' | 'TENANT' = 'OWNER',
): Promise<void> {
  await sequelize.transaction(async t => {
    await createLink(
      systemCtx('test'),
      society.id!,
      { residentId, unitId, relation, fromDate: '2026-01-01' },
      t,
      { internal: true, checkFeature: false },
    );
    await syncMembership(systemCtx('test'), t, residentId, { societyId: society.id! });
  });
  await flushAcl();
}

export type World = Awaited<ReturnType<typeof residentWorld>>;

/**
 * Society "Sky Heights" (plan as asked, PREMIUM by default) with tower A flats A-101..A-104; Priya owns A-101 and A-102 (multi-flat owner),
 * Tara is the tenant of A-103, Meena is a family member of A-101. Each has a signed-in resident app client.
 */
export async function residentWorld(plan: 'STARTER' | 'STANDARD' | 'PREMIUM' = 'PREMIUM') {
  const s = await residentSociety({ plan, flats: 4, name: 'Sky Heights CHS' });
  const [a101, a102, a103] = [s.unit(1), s.unit(2), s.unit(3)];
  const owner = await residentUser(s.society, a101.id, { name: 'Priya Sharma' });
  await addLink(s.society, owner.resident.id!, a102.id);
  const tenant = await residentUser(s.society, a103.id, { relation: 'TENANT', name: 'Tara Nair' });
  const family = await residentUser(s.society, a101.id, { relation: 'FAMILY', name: 'Meena Sharma' });
  resetLogins();
  const relogin = async (u: { user: { id: number } }) =>
    as(await login(u.user as never, { app: 'RESIDENT', societyId: s.society.id! }), 'RESIDENT');
  return {
    ...s,
    sid: s.society.id!,
    a101,
    a102,
    a103,
    a104: s.unit(4),
    owner: { ...owner, c: await relogin(owner) },
    tenant: { ...tenant, c: await relogin(tenant) },
    family: { ...family, c: await relogin(family) },
  };
}

/** Moves the society to a lifecycle status (module 05 columns) and flushes the module 03 cache. */
export async function setSocietyStatus(
  societyId: number,
  status: 'ACTIVE' | 'SUSPENDED' | 'CLOSED',
): Promise<void> {
  await Society.update(lifecycleColumns(status) as never, { where: { id: societyId } });
  await flushAcl();
}

export const setSetting = (societyId: number, key: string, value: unknown) =>
  sequelize.transaction(t => settings.set(systemCtx('test'), societyId, key as never, value as never, t));

/** Ends a unit link (move-out / sale) of a resident and flushes the module 03 cache. */
export async function endLink(residentId: number, unitId: number): Promise<void> {
  await UnitResident.update({ toDate: '2026-10-31', endReason: 'SOLD' } as never, {
    where: { residentId, unitId, toDate: null },
  });
  await flushAcl();
}

/** The member context `societyMiddleware` would build for a user (for card-level tests). */
export async function memberCtx(societyId: number, userId: number) {
  const u = (await User.findByPk(userId))!;
  return (await memberCtxFor(systemCtx('test'), societyId, {
    id: u.id!,
    name: u.name,
    mobile: u.mobile,
    email: u.email,
    platformRoleId: null,
    status: u.status,
  }))!;
}

/** Links an EXISTING user to a unit of another society (a member of two societies). */
export async function linkExistingUser(
  society: Society,
  unitId: number,
  user: { id: number; name: string | null; mobile: string | null },
): Promise<void> {
  const resident = await Resident.create({
    societyId: society.id!,
    userId: user.id,
    memberId: null,
    name: user.name ?? 'Resident',
    mobile: user.mobile,
    alternateMobile: null,
    email: null,
    dateOfBirth: null,
    gender: null,
    photoFileId: null,
    preferredLanguage: 'en-IN',
    isNri: false,
    overseasPhone: null,
    localRepresentativeResidentId: null,
    status: 'ACTIVE',
    source: 'ADMIN',
    directoryVisible: true,
    showMobileInDirectory: false,
    showEmailInDirectory: false,
    showPhotoInDirectory: false,
    adminNote: null,
    anonymisedAt: null,
    version: 1,
    createdBy: null,
    updatedBy: null,
    deletedAt: null,
  } as never);
  await addLink(society, resident.id!, unitId);
}
