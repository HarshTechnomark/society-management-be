import { Op, UniqueConstraintError, type Transaction } from 'sequelize';
import { GuardDevice, SocietySetting, sequelize } from '../../models';
import { env } from '../../lib/env';
import { now } from '../../lib/clock';
import { audit } from '../../utils/audit';
import { AppError, ConflictError, NotFoundError } from '../../utils/errors';
import type { Ctx } from '../../types/context';
import { getSocietyInfo } from '../access-control/access-control.access';
import { societyStateGuard } from '../societies/societies.guard';
import { entitlements } from '../subscriptions/subscriptions.public';
import { AUDIT, ENTITY, ERR, LIMIT, LIMITS, RT, roomAdmin, type DeviceType } from './gate.constants';
import {
  deviceTokenHash,
  formatPairingCode,
  newDeviceToken,
  newPairingCode,
  normalisePairingCode,
  pairingCodeHash,
  passPublicKey,
} from './gate.crypto';
import { revokeDeviceCore } from './gate.guards.core';
import type { GateDeviceInfo } from './gate.middleware';
import { pinLocked } from './gate.rules';
import {
  assertGateNode,
  emitAfterCommit,
  lockRow,
  nodeNames,
  societyIdOf,
  userIdOf,
  userNames,
} from './gate.shared';
import { deviceMachine } from './gate.state';

/**
 * Part 17.1: guard devices (spec 8.3 gate routes, 8.13.1 and 8.13.2 admin routes; BR-17-1 to 4, 6.4). Pairing codes and device tokens are stored only
 * as SHA-256; `guardPins` never leaves this file except as `enrolledGuards[{ userId, name, pinLocked }]`.
 */

const MIN = 60_000;
const gateAppUrl = (): string =>
  env().appOrigins.find(o => /^https?:\/\/gate\./.test(o)) ?? 'https://gate.societyapp.in';

export interface DeviceDto {
  id: number;
  name: string;
  deviceType: DeviceType;
  gate: { id: number; name: string } | null;
  status: string;
  pairedAt: Date | null;
  lastSeenAt: Date | null;
  online: boolean;
  appVersion: string | null;
  pendingQueueSize: number;
  pairingCodeExpiresAt: Date | null;
  enrolledGuards: { userId: number; name: string; pinLocked: boolean }[];
  revokedAt: Date | null;
  revokeReason: string | null;
  version: number;
  createdAt: Date;
}

/** 8.13.2 list item (`online` = seen within 2 minutes). Reads with the caller's `t` when given. */
export async function deviceDtos(
  societyId: number,
  rows: GuardDevice[],
  t?: Transaction,
): Promise<DeviceDto[]> {
  const at = now();
  const gates = await nodeNames(
    societyId,
    rows.map(r => r.gateNodeId),
    t,
  );
  const names = await userNames(
    rows.flatMap(r => (r.guardPins ?? []).map(p => p.userId)),
    t,
  );
  return rows.map(r => ({
    id: r.id,
    name: r.name,
    deviceType: r.deviceType,
    gate: r.gateNodeId ? { id: r.gateNodeId, name: gates.get(r.gateNodeId) ?? 'Gate' } : null,
    status: r.status,
    pairedAt: r.pairedAt,
    lastSeenAt: r.lastSeenAt,
    online: r.status === 'ACTIVE' && !!r.lastSeenAt && at.getTime() - r.lastSeenAt.getTime() <= 2 * MIN,
    appVersion: r.appVersion,
    pendingQueueSize: r.pendingQueueSize,
    pairingCodeExpiresAt: r.pairingCodeHash ? r.pairingCodeExpiresAt : null,
    enrolledGuards: (r.guardPins ?? []).map(p => ({
      userId: p.userId,
      name: names.get(p.userId) ?? 'Guard',
      pinLocked: pinLocked(p, at),
    })),
    revokedAt: r.revokedAt,
    revokeReason: r.revokeReason,
    version: r.version,
    createdAt: r.createdAt,
  }));
}
const one = async (societyId: number, row: GuardDevice, t?: Transaction) =>
  (await deviceDtos(societyId, [row], t))[0]!;

const nameTaken = () => new ConflictError(ERR.deviceNameTaken, 'Another device already has this name');
async function assertNameFree(societyId: number, name: string, exceptId: number | null, t: Transaction) {
  const clash = await GuardDevice.findOne({
    where: {
      societyId,
      name,
      status: { [Op.ne]: 'REVOKED' },
      ...(exceptId ? { id: { [Op.ne]: exceptId } } : {}),
    },
    transaction: t,
  });
  if (clash) throw nameTaken();
}
/** Unique keys raced by a parallel request map to the module's codes. */
function mapUnique(e: unknown): never {
  if (e instanceof UniqueConstraintError) throw nameTaken();
  throw e;
}

/** A fresh pairing code on the row (BR-17-3): the plain code is returned once and never stored. */
function issueCode(row: GuardDevice): { pairingCode: string; pairingCodeExpiresAt: Date } {
  const code = newPairingCode();
  row.pairingCodeHash = pairingCodeHash(code);
  row.pairingCodeExpiresAt = new Date(now().getTime() + LIMITS.pairingCodeMinutes * MIN);
  return { pairingCode: formatPairingCode(code), pairingCodeExpiresAt: row.pairingCodeExpiresAt };
}

// ------------------------------------------------------------------ admin (8.13)
export async function listDevices(ctx: Ctx, q: { status?: string }): Promise<DeviceDto[]> {
  const societyId = societyIdOf(ctx);
  const rows = await GuardDevice.findAll({
    where: { societyId, ...(q.status ? { status: q.status } : {}) },
    order: [
      ['status', 'ASC'],
      ['name', 'ASC'],
    ],
  });
  return deviceDtos(societyId, rows);
}

/** 8.13.1: BR-17-2 `consumeLimit` (HARD, 402) in the same transaction, BR-17-3 code. */
export async function createDevice(
  ctx: Ctx,
  input: { name: string; deviceType: DeviceType; gateNodeId?: number | null },
) {
  const societyId = societyIdOf(ctx);
  return sequelize
    .transaction(async t => {
      if (input.gateNodeId) await assertGateNode(societyId, input.gateNodeId, t);
      await assertNameFree(societyId, input.name, null, t);
      const usage = await entitlements.consumeLimit(ctx, LIMIT.guardDevices as never, 1, {
        transaction: t,
        societyId,
      });
      const row = GuardDevice.build({
        societyId,
        name: input.name,
        deviceType: input.deviceType,
        gateNodeId: input.gateNodeId ?? null,
        status: 'PENDING_PAIRING',
        pairingCodeHash: null,
        pairingCodeExpiresAt: null,
        deviceTokenHash: null,
        pairedAt: null,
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
        createdBy: userIdOf(ctx),
        updatedBy: userIdOf(ctx),
      });
      const code = issueCode(row);
      await row.save({ transaction: t });
      await audit(
        ctx,
        {
          action: AUDIT.deviceCreated,
          entityType: ENTITY.guardDevice,
          entityId: row.id,
          entityLabel: row.name,
          after: { name: row.name, deviceType: row.deviceType, gateNodeId: row.gateNodeId },
          societyId,
        },
        t,
      );
      emitAfterCommit(t, roomAdmin(societyId), RT.deviceUpdated, { deviceId: row.id, status: row.status });
      return {
        ...(await one(societyId, row, t)),
        ...code,
        pairUrl: `${gateAppUrl()}/pair`,
        usage: { used: usage.used, limit: usage.limit },
      };
    })
    .catch(mapUnique);
}

/** 8.13.2 PATCH: rename, change the gate (null = roving). */
export async function updateDevice(
  ctx: Ctx,
  id: number,
  input: { name?: string; gateNodeId?: number | null; version: number },
) {
  const societyId = societyIdOf(ctx);
  return sequelize
    .transaction(async t => {
      const row = await lockRow(GuardDevice, societyId, id, t, ERR.deviceNotFound, input.version);
      deviceMachine.assert(row.status, 'EDIT');
      const before = { name: row.name, gateNodeId: row.gateNodeId };
      if (input.name !== undefined && input.name !== row.name) {
        await assertNameFree(societyId, input.name, row.id, t);
        row.name = input.name;
      }
      if (input.gateNodeId !== undefined) {
        if (input.gateNodeId) await assertGateNode(societyId, input.gateNodeId, t);
        row.gateNodeId = input.gateNodeId;
      }
      row.version += 1;
      row.updatedBy = userIdOf(ctx);
      await row.save({ transaction: t });
      await audit(
        ctx,
        {
          action: AUDIT.deviceUpdated,
          entityType: ENTITY.guardDevice,
          entityId: row.id,
          entityLabel: row.name,
          before,
          after: { name: row.name, gateNodeId: row.gateNodeId },
          societyId,
        },
        t,
      );
      emitAfterCommit(t, roomAdmin(societyId), RT.deviceUpdated, { deviceId: row.id, status: row.status });
      return one(societyId, row, t);
    })
    .catch(mapUnique);
}

/** 8.13.2 pairing code (step-up): replaces the previous code (BR-17-3). */
export async function issuePairingCode(ctx: Ctx, id: number, input: { version: number }) {
  const societyId = societyIdOf(ctx);
  return sequelize.transaction(async t => {
    const row = await lockRow(GuardDevice, societyId, id, t, ERR.deviceNotFound, input.version);
    deviceMachine.assert(row.status, 'NEW_CODE');
    const code = issueCode(row);
    row.version += 1;
    row.updatedBy = userIdOf(ctx);
    await row.save({ transaction: t });
    await audit(
      ctx,
      {
        action: AUDIT.devicePairingCode,
        entityType: ENTITY.guardDevice,
        entityId: row.id,
        entityLabel: row.name,
        after: { pairingCodeExpiresAt: code.pairingCodeExpiresAt },
        societyId,
      },
      t,
    );
    return { ...code, pairUrl: `${gateAppUrl()}/pair`, deviceId: row.id, version: row.version };
  });
}

/** 8.13.2 reset PIN: removes the guard's item (`404 GUARD_PIN_NOT_FOUND`). */
export async function resetPin(ctx: Ctx, id: number, input: { userId: number; version: number }) {
  const societyId = societyIdOf(ctx);
  return sequelize.transaction(async t => {
    const row = await lockRow(GuardDevice, societyId, id, t, ERR.deviceNotFound, input.version);
    deviceMachine.assert(row.status, 'RESET_PIN');
    const pins = row.guardPins ?? [];
    if (!pins.some(p => p.userId === input.userId))
      throw new NotFoundError(ERR.guardPinNotFound, 'This guard has no PIN on the device');
    row.guardPins = pins.filter(p => p.userId !== input.userId);
    row.version += 1;
    row.updatedBy = userIdOf(ctx);
    await row.save({ transaction: t });
    await audit(
      ctx,
      {
        action: AUDIT.devicePinReset,
        entityType: ENTITY.guardDevice,
        entityId: row.id,
        entityLabel: row.name,
        after: { userId: input.userId },
        societyId,
      },
      t,
    );
    return one(societyId, row, t);
  });
}

/** 8.13.2 revoke (step-up): `revokeDeviceCore` (release the limit, end shifts, revoke GATE sessions). A revoked device is `409 INVALID_STATE`. */
export async function revokeDevice(ctx: Ctx, id: number, input: { reason: string; version: number }) {
  const societyId = societyIdOf(ctx);
  return sequelize.transaction(async t => {
    const row = await lockRow(GuardDevice, societyId, id, t, ERR.deviceNotFound, input.version);
    deviceMachine.assert(row.status, 'REVOKE');
    await revokeDeviceCore(ctx, row, { reason: input.reason }, t);
    return one(societyId, row, t);
  });
}

// ------------------------------------------------------------------ gate (8.3)
/**
 * 8.3.1: no session and no society; the society comes from the device row. Code valid 30 minutes, single use; pairing an ACTIVE device again replaces
 * its token (BR-17-3). Allowed while SUSPENDED, refused while CLOSED. Returns the new token for the cookie (BR-17-4) and the response data.
 */
export async function pairDevice(ctx: Ctx, input: { pairingCode: string; userAgent?: string }) {
  const code = normalisePairingCode(input.pairingCode)!;
  const token = newDeviceToken();
  const data = await sequelize.transaction(async t => {
    const row = await GuardDevice.findOne({
      where: { pairingCodeHash: pairingCodeHash(code) },
      transaction: t,
      lock: t.LOCK.UPDATE,
    });
    if (!row || row.status === 'REVOKED')
      throw new AppError(400, ERR.pairingCodeInvalid, 'This pairing code is not valid');
    if (!row.pairingCodeExpiresAt || row.pairingCodeExpiresAt.getTime() <= now().getTime())
      throw new AppError(400, ERR.pairingCodeExpired, 'This pairing code has expired. Ask for a new one.');
    const society = await getSocietyInfo(row.societyId);
    if (!society) throw new AppError(400, ERR.pairingCodeInvalid, 'This pairing code is not valid');
    const blocked = societyStateGuard({
      status: society.status,
      method: 'POST',
      policy: { suspended: 'allow' },
    });
    if (blocked) throw blocked;
    const from = row.status;
    row.status = deviceMachine.assert(row.status, 'PAIR');
    row.deviceTokenHash = deviceTokenHash(token);
    row.pairingCodeHash = null;
    row.pairingCodeExpiresAt = null;
    row.pairedAt = now();
    row.pairedFromIp = ctx.ip ? ctx.ip.slice(0, 45) : null;
    row.userAgent = (input.userAgent ?? ctx.userAgent ?? '').slice(0, 255) || null;
    row.lastSeenAt = row.pairedAt;
    row.lastIp = row.pairedFromIp;
    row.offlineAlertedAt = null;
    row.version += 1;
    await row.save({ transaction: t });
    await audit(
      ctx,
      {
        action: AUDIT.devicePaired,
        entityType: ENTITY.guardDevice,
        entityId: row.id,
        entityLabel: row.name,
        before: { status: from },
        after: { status: row.status, ip: row.pairedFromIp },
        societyId: row.societyId,
      },
      t,
    );
    emitAfterCommit(t, roomAdmin(row.societyId), RT.deviceUpdated, { deviceId: row.id, status: row.status });
    const gate = row.gateNodeId ? await nodeNames(row.societyId, [row.gateNodeId], t) : null;
    return {
      deviceId: row.id,
      name: row.name,
      society: { id: society.id, name: society.name, timezone: society.timezone },
      gate: row.gateNodeId ? { id: row.gateNodeId, name: gate?.get(row.gateNodeId) ?? 'Gate' } : null,
      passPublicKey: passPublicKey(),
    };
  });
  return { token, data };
}

/** Sum of the `visitors.*` setting versions: changes whenever a gate setting changes (8.3.2 `settingsVersion`). */
export async function gateSettingsVersion(societyId: number): Promise<number> {
  const v = (await SocietySetting.sum('version', {
    where: { societyId, settingKey: { [Op.like]: 'visitors.%' } },
  })) as number | null;
  return Number(v ?? 0);
}

/**
 * 8.3.2: liveness (no audit, high volume). `lastSeenAt` is written at most once a minute unless the reported values changed; `offlineAlertedAt` is
 * cleared. The version is not bumped (an admin edit open in another tab stays valid).
 */
export async function heartbeat(
  ctx: Ctx,
  device: GateDeviceInfo,
  input: { appVersion: string; pendingQueueSize: number },
) {
  const at = now();
  const row = await GuardDevice.findOne({ where: { id: device.id, societyId: device.societyId } });
  if (!row) throw new NotFoundError(ERR.deviceNotFound, 'Device not found');
  const changed =
    row.appVersion !== input.appVersion ||
    row.pendingQueueSize !== input.pendingQueueSize ||
    row.offlineAlertedAt !== null ||
    !row.lastSeenAt ||
    at.getTime() - row.lastSeenAt.getTime() >= MIN;
  if (changed)
    await GuardDevice.update(
      {
        lastSeenAt: at,
        lastIp: ctx.ip ? ctx.ip.slice(0, 45) : null,
        appVersion: input.appVersion,
        pendingQueueSize: input.pendingQueueSize,
        offlineAlertedAt: null,
      },
      { where: { id: row.id } },
    );
  return {
    serverTime: at.toISOString(),
    passPublicKey: passPublicKey(),
    settingsVersion: await gateSettingsVersion(device.societyId),
  };
}
