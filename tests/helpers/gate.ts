import { QueryTypes } from 'sequelize';
import {
  GuardDevice,
  InboxItem,
  MemberGrant,
  Notification,
  NotificationTemplate,
  Permission,
  Society,
  SocietyMember,
  User,
  sequelize,
} from '../../src/models';
import { setNow } from '../../src/lib/clock';
import { registerResidents } from '../../src/modules/residents/residents.public';
import { setResidentPorts } from '../../src/modules/residents/residents.ports';
import { placeholderFiles } from '../../src/modules/societies/societies.ports';
import { createNode } from '../../src/modules/society-setup/society-setup.locations.service';
import { setGatePorts } from '../../src/modules/gate/gate.ports';
import { registerGate } from '../../src/modules/gate/gate.public';
import { deviceTokenHash } from '../../src/modules/gate/gate.crypto';
import { NOTIFY } from '../../src/modules/gate/gate.constants';
import { dropTemplateCache } from '../../src/modules/communication/communication.templates';
import type { GateSite } from '../../src/modules/gate/gate.types';
import type { Ctx } from '../../src/types/context';
import { systemCtx } from '../../src/types/context';
import { as, login, memberUser } from './access';
import { flushAcl } from '../../src/modules/access-control/access-control.cache';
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
  // notification_templates is a platform seed that resetAll() keeps, so a pool database can hold `gate.*` rows written by older code or edited by
  // another file (a stale `gate.sos_raised` row failed the SOS inbox-title check on one pool only); dropping them lets the lazy path (`ensureKey`)
  // re-create each row from the current definitions on first use
  await NotificationTemplate.destroy({ where: { templateKey: Object.values(NOTIFY) } });
  dropTemplateCache();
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
  /** 17.1 (additive): the signed-in users, for HTTP tests (`login(w.adminUser)`, `login(w.guardUser, { app: 'GATE' })`). */
  adminUser: Awaited<ReturnType<typeof memberUser>>;
  guardUser: Awaited<ReturnType<typeof memberUser>>;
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
    adminUser: user,
    guardUser,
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

// ------------------------------------------------------------------ part 17.3: HTTP clients of a gate world
/** Signed-in clients of a `gateWorld()`: the chairman, both A-101 approvers, an A-201 owner and an accountant (no visitor permissions). */
export async function gateHttp(w: GateWorld) {
  const asUser = async (id: number, app: 'ADMIN' | 'RESIDENT', societyId?: number) => {
    const u = (await User.findByPk(id))!;
    const tu = { id: u.id!, mobile: u.mobile!, email: u.email ?? null, totpSecret: null, recoveryCodes: [] };
    return as(await login(tu, { app, societyId }), app);
  };
  const other = await residentUser(w.society, w.a201, { name: 'Bina Other' });
  const accountant = await memberUser(w.society, 'accountant', { name: 'Anil Accounts' });
  return {
    admin: await asUser(w.adminId, 'ADMIN'),
    res: await asUser(w.residentId, 'RESIDENT', w.sid),
    fam: await asUser(w.resident2Id, 'RESIDENT', w.sid),
    other: other.c,
    otherId: other.user.id,
    accountant: as(await login(accountant), 'ADMIN'),
  };
}

/** A household DENY grant (BR-03-16) of `keys` for a resident member, then the access cache is flushed. */
export async function householdDeny(w: GateWorld, userId: number, keys: string[]): Promise<void> {
  const m = (await SocietyMember.findOne({ where: { societyId: w.sid, userId } }))!;
  for (const key of keys) {
    const p = (await Permission.findOne({ where: { key } }))!;
    await MemberGrant.create({
      societyId: w.sid,
      memberId: m.id!,
      permissionId: p.id!,
      effect: 'DENY',
      source: 'HOUSEHOLD',
      status: 'ACTIVE',
      startsAt: new Date('2026-01-01T00:00:00Z'),
      endsAt: null,
      reason: 'test household deny',
      grantedBy: w.residentId,
      expiryReminderSentAt: null,
      revokedAt: null,
      revokedBy: null,
      revokeReason: null,
      unitId: w.a101,
      createdBy: null,
      updatedBy: null,
    } as never);
  }
  await flushAcl();
}
/** 17.1 (additive): a device of `societyId` with a known cookie token (and optional guard PIN items). */
export async function gateDeviceRow(
  societyId: number,
  o: {
    name?: string;
    gateNodeId?: number | null;
    status?: 'ACTIVE' | 'PENDING_PAIRING' | 'REVOKED';
    pins?: { userId: number; pinHash: string }[];
  } = {},
): Promise<{ device: GuardDevice; token: string }> {
  deviceSeq += 1;
  const token = `test-device-${societyId}-${deviceSeq}`.padEnd(43, 'y');
  const device = await GuardDevice.create({
    societyId,
    name: o.name ?? `Device ${deviceSeq}`,
    deviceType: 'TABLET',
    gateNodeId: o.gateNodeId ?? null,
    status: o.status ?? 'ACTIVE',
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
    guardPins: (o.pins ?? []).map(p => ({
      ...p,
      setAt: new Date().toISOString(),
      failedCount: 0,
      lockedUntil: null,
    })),
    revokedAt: null,
    revokedBy: null,
    revokeReason: null,
    createdBy: null,
    updatedBy: null,
  });
  return { device, token };
}
let deviceSeq = 0;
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
