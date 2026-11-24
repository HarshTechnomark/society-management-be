import { QueryTypes } from 'sequelize';
import { GuardDevice, InboxItem, Notification, Society, User, sequelize } from '../../src/models';
import { setNow } from '../../src/lib/clock';
import { registerResidents } from '../../src/modules/residents/residents.public';
import { setResidentPorts } from '../../src/modules/residents/residents.ports';
import { placeholderFiles } from '../../src/modules/societies/societies.ports';
import { createNode } from '../../src/modules/society-setup/society-setup.locations.service';
import { setGatePorts } from '../../src/modules/gate/gate.ports';
import { registerGate } from '../../src/modules/gate/gate.public';
import { deviceTokenHash } from '../../src/modules/gate/gate.crypto';
import type { GateSite } from '../../src/modules/gate/gate.types';
import type { Ctx } from '../../src/types/context';
import { systemCtx } from '../../src/types/context';
import { as, login, memberUser } from './access';
import { residentUser } from './residents';
import { makeBuilding, makeUnit, resetSetup, setupSociety } from './society-setup';

/** Fresh state for module 17 tests: setup reset, placeholder ports, `registerGate()`, clock frozen at 2026-11-01 10:00 IST. Call from `beforeEach`. */
export async function resetGate(): Promise<void> {
  await resetSetup();
  setGatePorts();
  setResidentPorts();
  registerResidents();
  registerGate();
  placeholderFiles.clear();
  setNow('2026-11-01T04:30:00Z');
}

export const gctx = (
  society: Society,
  userId: number,
  o: { unitIds?: number[]; name?: string; roleKey?: string; permissions?: string[] } = {},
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
  unitLinks: (o.unitIds ?? []).map(unitId => ({ unitId, relation: 'OWNER' as const })),
});

export interface GateWorld {
  society: Society;
  sid: number;
  admin: Ctx;
  adminId: number;
  guard: Ctx;
  guardId: number;
  gate1: number;
  gate2: number;
  device: GuardDevice;
  deviceToken: string;
  site: GateSite;
  a101: number;
  a201: number;
  /** Owner of A-101 (approver). */
  resident: Ctx;
  residentId: number;
  /** A second approver of A-101 (family member). */
  resident2: Ctx;
  resident2Id: number;
}

/** A society of `plan` with tower A, flats A-101 and A-201, two gates, a guard, an ACTIVE device at gate 1 and two approvers of A-101. */
export async function gateWorld(plan: 'STARTER' | 'STANDARD' | 'PREMIUM' = 'PREMIUM'): Promise<GateWorld> {
  const { society, c, user } = await setupSociety({ plan, name: 'Gate CHS' });
  const sid = society.id!;
  const a = await makeBuilding(c, { code: 'A' });
  const a101 = await makeUnit(c, a.id, '101', 1);
  const a201 = await makeUnit(c, a.id, '201', 2);
  const admin = gctx(society, user.id, { name: 'Chair' });
  const g1 = await createNode(admin, sid, {
    parentId: null,
    nodeType: 'AREA',
    areaType: 'GATE',
    name: 'Main Gate',
  });
  const g2 = await createNode(admin, sid, {
    parentId: null,
    nodeType: 'AREA',
    areaType: 'GATE',
    name: 'Gate 2',
  });
  const guardUser = await memberUser(society, 'guard', { name: 'Pradeep Singh' });
  const r1 = await residentUser(society, a101.id, { name: 'Riya Shah' });
  const r2 = await residentUser(society, a101.id, { relation: 'FAMILY', name: 'Arjun Shah' });
  const token = `test-device-token-${sid}`.padEnd(43, 'x');
  const device = await GuardDevice.create({
    societyId: sid,
    name: 'Main Gate tablet',
    deviceType: 'TABLET',
    gateNodeId: g1.id,
    status: 'ACTIVE',
    pairingCodeHash: null,
    pairingCodeExpiresAt: null,
    deviceTokenHash: deviceTokenHash(token),
    pairedAt: new Date(),
    pairedFromIp: null,
    userAgent: null,
    appVersion: null,
    lastSeenAt: null,
    lastIp: null,
    offlineAlertedAt: null,
    guardPins: [],
    revokedAt: null,
    revokedBy: null,
    revokeReason: null,
    createdBy: null,
    updatedBy: null,
  });
  return {
    society,
    sid,
    admin,
    adminId: user.id,
    guard: gctx(society, guardUser.id, { name: 'Pradeep Singh', roleKey: 'guard' }),
    guardId: guardUser.id,
    gate1: g1.id,
    gate2: g2.id,
    device,
    deviceToken: token,
    site: { deviceId: device.id, gateNodeId: g1.id },
    a101: a101.id,
    a201: a201.id,
    resident: gctx(society, r1.user.id, { unitIds: [a101.id], name: 'Riya Shah', roleKey: 'owner' }),
    residentId: r1.user.id,
    resident2: gctx(society, r2.user.id, {
      unitIds: [a101.id],
      name: 'Arjun Shah',
      roleKey: 'family_member',
    }),
    resident2Id: r2.user.id,
  };
}

let fileSeq = 9100;
/** A clean placeholder file of `purpose` owned by `ownerUserId`. */
export function gateFile(
  societyId: number,
  ownerUserId: number,
  purpose: 'VISITOR_PHOTO' | 'SECURITY_EVIDENCE' = 'VISITOR_PHOTO',
): number {
  fileSeq += 1;
  placeholderFiles.set(fileSeq, {
    fileId: fileSeq,
    societyId,
    purpose,
    name: `g${fileSeq}.jpg`,
    contentType: 'image/jpeg',
    content: Buffer.from('x'),
    ownerUserId,
    status: 'CLEAN',
  } as never);
  return fileSeq;
}

export const gcount = async (table: string, societyId: number, where = '1=1'): Promise<number> =>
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
/** Users who received a template (in-app inbox rows or delivery rows of module 16). */
export async function notifiedUsers(templateKey: string): Promise<number[]> {
  const [a, b] = await Promise.all([
    InboxItem.findAll({ where: { templateKey }, attributes: ['userId'] }),
    Notification.findAll({ where: { templateKey }, attributes: ['userId'] }),
  ]);
  return [...new Set([...a.map(x => x.userId), ...b.map(x => x.userId)].filter((x): x is number => !!x))];
}
let uuid = 0;
/** A lowercase UUID v4 for `clientEventId`. */
export const ceid = (): string => {
  uuid += 1;
  return `00000000-0000-4000-8000-${String(uuid).padStart(12, '0')}`;
};

// ------------------------------------------------------------------ part 17.4: HTTP clients
/** Signs a user of the world in (OTP only: guards and residents have no MFA) and returns the caller; `device` adds the paired-device cookie. */
export async function gateClient(
  w: GateWorld,
  userId: number,
  app: 'ADMIN' | 'RESIDENT' | 'GATE' = 'ADMIN',
  o: { device?: boolean } = {},
) {
  const u = (await User.findByPk(userId))!;
  const cookies = await login(
    { id: u.id!, mobile: u.mobile!, email: null, totpSecret: null, recoveryCodes: [] },
    { app, societyId: w.sid },
  );
  return as(o.device ? { ...cookies, sa_gate_device: w.deviceToken } : cookies, app);
}
/** A signed-in member of the world's society with a role (MFA handled by the helper). */
export async function gateMember(w: GateWorld, roleKey: string, name = roleKey) {
  const u = await memberUser(w.society, roleKey, { name });
  return { user: u, c: as(await login(u, { societyId: w.sid })) };
}
