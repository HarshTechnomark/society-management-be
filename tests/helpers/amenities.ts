import { QueryTypes } from 'sequelize';
import { NotificationTemplate, Society, sequelize } from '../../src/models';
import { dropTemplateCache } from '../../src/modules/communication/communication.templates';
import { NOTIFY } from '../../src/modules/amenities/amenities.constants';
import { setNow } from '../../src/lib/clock';
import { registerResidents } from '../../src/modules/residents/residents.public';
import { setResidentPorts } from '../../src/modules/residents/residents.ports';
import { placeholderFiles } from '../../src/modules/societies/societies.ports';
import { createNode } from '../../src/modules/society-setup/society-setup.locations.service';
import { setAmenityPorts } from '../../src/modules/amenities/amenities.ports';
import { registerAmenities } from '../../src/modules/amenities/amenities.public';
import type { Ctx } from '../../src/types/context';
import { systemCtx } from '../../src/types/context';
import { memberUser } from './access';
import { residentUser } from './residents';
import { makeBuilding, makeUnit, resetSetup, setupSociety } from './society-setup';

/** Fresh state for module 18 tests: setup reset, default ports, `registerAmenities()`, clock frozen at 2026-11-10 10:00 IST (a Tuesday). */
export async function resetAmenities(): Promise<void> {
  await resetSetup();
  setAmenityPorts();
  setResidentPorts();
  registerResidents();
  registerAmenities();
  placeholderFiles.clear();
  // resetAll() keeps notification_templates, so a pool DB can hold stale amenities rows (seen: an en-IN-only row with an empty
  // variablesSchema); drop them so the lazy path re-creates each row from the current definitions (same fix as resetGate / resetParking)
  await NotificationTemplate.destroy({ where: { templateKey: Object.values(NOTIFY) } });
  dropTemplateCache();
  setNow('2026-11-10T04:30:00Z');
}

export const actx = (
  society: Society,
  userId: number,
  o: {
    unitIds?: number[];
    name?: string;
    roleKey?: string;
    permissions?: string[];
    relation?: 'OWNER' | 'TENANT' | 'FAMILY';
  } = {},
): Ctx => ({
  ...systemCtx('t'),
  user: {
    id: userId,
    name: o.name ?? 'Tester',
    mobile: null,
    email: null,
    platformRoleId: null,
    status: 'ACTIVE',
  },
  actorRoleKey: o.roleKey ?? 'chairman',
  society: {
    id: society.id!,
    name: society.name,
    status: society.status as string,
    timezone: 'Asia/Kolkata',
    planKey: 'PREMIUM',
  },
  permissions: new Set(o.permissions ?? []),
  unitIds: o.unitIds ?? [],
  unitLinks: (o.unitIds ?? []).map(unitId => ({ unitId, relation: o.relation ?? ('OWNER' as const) })),
});

export interface AmenityWorld {
  society: Society;
  sid: number;
  admin: Ctx;
  adminId: number;
  facilityManagerId: number;
  clubhouseNodeId: number;
  /** A-101, A-102, A-201 with an owner each (owners in the same order). */
  units: { id: number; label: string }[];
  owners: { ctx: Ctx; userId: number }[];
  tenantA102: { ctx: Ctx; userId: number };
}

/** A society of `plan` with tower A, three flats with owners who can sign in, a tenant on A-102, a facility manager and a "Clubhouse" node. */
export async function amenityWorld(
  plan: 'STARTER' | 'STANDARD' | 'PREMIUM' = 'PREMIUM',
): Promise<AmenityWorld> {
  const { society, c, user } = await setupSociety({ plan, name: 'Amenity CHS' });
  const sid = society.id!;
  const a = await makeBuilding(c, { code: 'A' });
  const units = [
    await makeUnit(c, a.id, '101', 1),
    await makeUnit(c, a.id, '102', 1),
    await makeUnit(c, a.id, '201', 2),
  ];
  const admin = actx(society, user.id, { name: 'Chair' });
  const node = await createNode(admin, sid, {
    parentId: null,
    nodeType: 'AREA',
    areaType: 'CLUBHOUSE',
    name: 'Clubhouse',
  });
  const fm = await memberUser(society, 'facility_manager', { name: 'Facility Manager' });
  const owners = [];
  for (const [i, u] of units.entries()) {
    const r = await residentUser(society, u.id, { name: `Owner ${i + 1}` });
    owners.push({
      userId: r.user.id,
      ctx: actx(society, r.user.id, { unitIds: [u.id], name: `Owner ${i + 1}`, roleKey: 'owner' }),
    });
  }
  const t = await residentUser(society, units[1]!.id, { relation: 'TENANT', name: 'Tenant Two' });
  return {
    society,
    sid,
    admin,
    adminId: user.id,
    facilityManagerId: fm.id,
    clubhouseNodeId: node.id,
    units: units.map(u => ({ id: u.id, label: u.label })),
    owners,
    tenantA102: {
      userId: t.user.id,
      ctx: actx(society, t.user.id, {
        unitIds: [units[1]!.id],
        name: 'Tenant Two',
        roleKey: 'tenant',
        relation: 'TENANT',
      }),
    },
  };
}

export const acount = async (table: string, societyId: number, where = '1=1'): Promise<number> =>
  Number(
    (
      await sequelize.query<{ n: number }>(
        `SELECT COUNT(*) AS n FROM ${table} WHERE societyId = ? AND ${where}`,
        {
          replacements: [societyId],
          type: QueryTypes.SELECT,
        },
      )
    )[0]!.n,
  );
