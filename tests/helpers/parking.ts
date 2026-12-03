import { QueryTypes } from 'sequelize';
import { NotificationTemplate, Society, sequelize } from '../../src/models';
import { setNow } from '../../src/lib/clock';
import { registerResidents } from '../../src/modules/residents/residents.public';
import { setResidentPorts } from '../../src/modules/residents/residents.ports';
import { placeholderFiles } from '../../src/modules/societies/societies.ports';
import { createNode } from '../../src/modules/society-setup/society-setup.locations.service';
import { putPlaceholderFile } from '../../src/modules/society-setup/society-setup.ports';
import { setParkingPorts } from '../../src/modules/parking/parking.ports';
import { registerParking } from '../../src/modules/parking/parking.public';
import { NOTIFY } from '../../src/modules/parking/parking.constants';
import { dropTemplateCache } from '../../src/modules/communication/communication.templates';
import type { Ctx } from '../../src/types/context';
import { systemCtx } from '../../src/types/context';
import { as, login, memberUser } from './access';
import { gateDeviceRow } from './gate';
import { residentUser } from './residents';
import { makeBuilding, makeUnit, resetSetup, setupSociety } from './society-setup';

/**
 * Module 19 test helpers. `resetParking()` in `beforeEach`; `parkingWorld(plan)` builds a society with tower A, three flats with owners who can
 * sign in, a tenant on A-102, a PARKING_ONLY unit P-001 owned by A-101's owner, a facility manager and a "Basement 1" AREA node. The clock is
 * frozen at 2026-11-16 10:00 IST (a Monday; US-19-02 "today is 16 November").
 */
export async function resetParking(): Promise<void> {
  await resetSetup();
  setParkingPorts();
  setResidentPorts();
  registerResidents();
  registerParking();
  placeholderFiles.clear();
  // resetAll() keeps notification_templates (a platform seed), so a pool DB can hold parking rows written by older template text; drop them so
  // the lazy path re-creates each row from the current definitions (same fix as resetGate)
  await NotificationTemplate.destroy({ where: { templateKey: Object.values(NOTIFY) } });
  dropTemplateCache();
  setNow('2026-11-16T04:30:00Z');
}

/** A Ctx for service-level tests (no HTTP). */
export const pctx = (
  society: Society,
  userId: number,
  o: {
    unitIds?: number[];
    name?: string;
    roleKey?: string;
    permissions?: string[];
    relation?: 'OWNER' | 'TENANT' | 'FAMILY';
    planKey?: string;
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
    planKey: o.planKey ?? 'PREMIUM',
  },
  permissions: new Set(o.permissions ?? []),
  unitIds: o.unitIds ?? [],
  unitLinks: (o.unitIds ?? []).map(unitId => ({ unitId, relation: o.relation ?? ('OWNER' as const) })),
});

export interface ParkingWorld {
  society: Society;
  sid: number;
  /** The chairman (HTTP client and Ctx). */
  admin: Ctx;
  adminId: number;
  c: ReturnType<typeof as>;
  facilityManagerId: number;
  basementNodeId: number;
  /** A-101, A-102, A-201 (owners in the same order). */
  units: { id: number; label: string }[];
  /** PARKING_ONLY unit P-001, owned by A-101's owner (BR-19-13). */
  parkingUnit: { id: number; label: string };
  owners: { ctx: Ctx; userId: number; residentId: number; c: ReturnType<typeof as> }[];
  tenantA102: { ctx: Ctx; userId: number; residentId: number; c: ReturnType<typeof as> };
}

export async function parkingWorld(
  plan: 'STARTER' | 'STANDARD' | 'PREMIUM' = 'PREMIUM',
): Promise<ParkingWorld> {
  const { society, c, user } = await setupSociety({ plan, name: 'Parking CHS' });
  const sid = society.id!;
  const a = await makeBuilding(c, { code: 'A' });
  const units = [
    await makeUnit(c, a.id, '101', 1),
    await makeUnit(c, a.id, '102', 1),
    await makeUnit(c, a.id, '201', 2),
  ];
  const p = await makeUnit(c, a.id, 'P001', 0, { unitType: 'PARKING_ONLY' });
  const admin = pctx(society, user.id, { name: 'Chair' });
  const node = await createNode(admin, sid, {
    parentId: null,
    nodeType: 'AREA',
    areaType: 'BASEMENT_PARKING',
    name: 'Basement 1',
  });
  const fm = await memberUser(society, 'facility_manager', { name: 'Facility Manager' });
  const owners = [];
  for (const [i, u] of units.entries()) {
    const r = await residentUser(society, u.id, { name: `Owner ${i + 1}` });
    owners.push({
      userId: r.user.id,
      residentId: r.resident.id!,
      c: r.c,
      ctx: pctx(society, r.user.id, { unitIds: [u.id], name: `Owner ${i + 1}`, roleKey: 'owner' }),
    });
  }
  const t = await residentUser(society, units[1]!.id, { relation: 'TENANT', name: 'Tenant Two' });
  return {
    society,
    sid,
    admin,
    adminId: user.id,
    c,
    facilityManagerId: fm.id,
    basementNodeId: node.id,
    units: units.map(u => ({ id: u.id, label: u.label })),
    parkingUnit: { id: p.id, label: p.label },
    owners,
    tenantA102: {
      userId: t.user.id,
      residentId: t.resident.id!,
      c: t.c,
      ctx: pctx(society, t.user.id, {
        unitIds: [units[1]!.id],
        name: 'Tenant Two',
        roleKey: 'tenant',
        relation: 'TENANT',
      }),
    },
  };
}

/** A CLEAN file in the placeholder store: violation photos and allotment documents use `PARKING_RECORD`, RC / insurance / PUC `VEHICLE_DOCUMENT`. */
export function parkingFile(
  societyId: number,
  ownerUserId: number,
  purpose: 'PARKING_RECORD' | 'VEHICLE_DOCUMENT' = 'PARKING_RECORD',
  name = purpose === 'PARKING_RECORD' ? 'photo.jpg' : 'rc.pdf',
): number {
  return putPlaceholderFile({
    societyId,
    ownerUserId,
    name,
    purpose,
    contentType: name.endsWith('.pdf') ? 'application/pdf' : 'image/jpeg',
    content: Buffer.from(name.endsWith('.pdf') ? '%PDF-1.4 test' : 'jpeg-bytes'),
  });
}

/** Rows of a module 19 table for one society (optional extra SQL condition). */
export const pcount = async (table: string, societyId: number, where = '1=1'): Promise<number> =>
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

/**
 * Tenant-isolation scaffolding (T19-31): every route of 8.1 with an `:id` / `:drawKey` param, by owning part. When a part mounts its routes it
 * copies its block into the `covered` set of `tests/modules/access-control/tenant-isolation.test.ts` (with a comment naming its test file), as
 * modules 17 and 18 did; the permission-matrix test needs no list (it walks every mounted route).
 */
export const PARKING_ISOLATION_ROUTES: Record<'19.1' | '19.2' | '19.3' | '19.4', string[]> = {
  '19.1': [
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
  ],
  '19.2': [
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
  ],
  '19.3': [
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
  ],
  '19.4': [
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
  ],
};

// ------------------------------------------------------------------ part 19.2 (additive)
/** A signed-in security guard of the world's society on a paired device (gate app; the device cookie as module 17 tests use it). */
export async function parkingGuard(w: ParkingWorld) {
  const guard = await memberUser(w.society, 'guard', { name: 'Gate Guard' });
  const { token } = await gateDeviceRow(w.sid);
  const cookies = await login(guard, { app: 'GATE', societyId: w.sid });
  return {
    userId: guard.id,
    c: as({ ...cookies, sa_gate_device: token }, 'GATE'),
    noDevice: as(cookies, 'GATE'),
  };
}
