import { Op, type Transaction } from 'sequelize';
import {
  Delivery,
  GuardDevice,
  GuardShift,
  KeyRegisterEntry,
  SecurityIncident,
  User,
  VisitorEntry,
} from '../../models';
import { now } from '../../lib/clock';
import { audit } from '../../utils/audit';
import { ForbiddenError, UnprocessableError } from '../../utils/errors';
import type { Ctx } from '../../types/context';
import { computeAccess } from '../access-control/access-control.public';
import { sessions } from '../auth/auth.public';
import { entitlements } from '../subscriptions/subscriptions.public';
import { AUDIT, ENTITY, ERR, LIMIT, RT, roomAdmin, roomGate, type ShiftEndReason } from './gate.constants';
import { gatePorts } from './gate.ports';
import { emitAfterCommit, softHook } from './gate.shared';
import { deviceMachine, shiftMachine } from './gate.state';
import type { HandoverSnapshot } from './gate.types';

/**
 * Guards, devices and shifts core used across parts and by other modules (8.15 `guardDevices`, `guardShifts`, `guards`; BR-17-5, 11, 13). The device
 * pairing, PIN and shift routes are part 17.1; they call `endShiftCore` and `revokeDeviceCore` from here.
 */

/** BR-17-5: an eligible guard has an ACTIVE membership whose role scope is `gate`. `self` → 403 NOT_A_GUARD, `other` → 422 GUARD_NOT_ELIGIBLE. */
export async function assertGuard(societyId: number, userId: number, mode: 'self' | 'other'): Promise<void> {
  const a = await computeAccess(societyId, userId);
  if (a.status === 'ACTIVE' && a.roleScope === 'gate') return;
  if (mode === 'self') throw new ForbiddenError(ERR.notAGuard, 'Only an active guard can do this');
  throw new UnprocessableError(ERR.guardNotEligible, 'This person is not an active guard', [
    { field: 'guardUserId', message: 'Not a guard' },
  ]);
}

/** BR-17-13 (module 01 room authorisation): the guard has an ON_DUTY shift in the society. */
export async function isOnDuty(societyId: number, userId: number): Promise<boolean> {
  return (await GuardShift.count({ where: { societyId, guardUserId: userId, status: 'ON_DUTY' } })) > 0;
}
export async function listOnDuty(
  societyId: number,
): Promise<{ userId: number; name: string; gateNodeId: number | null; since: Date }[]> {
  const rows = await GuardShift.findAll({
    where: { societyId, status: 'ON_DUTY' },
    order: [['startedAt', 'ASC']],
  });
  const users = await User.findAll({
    where: { id: { [Op.in]: rows.map(r => r.guardUserId) } },
    attributes: ['id', 'name'],
  });
  const names = new Map(users.map(u => [u.id!, u.name ?? 'Guard']));
  return rows.map(r => ({
    userId: r.guardUserId,
    name: names.get(r.guardUserId) ?? 'Guard',
    gateNodeId: r.gateNodeId,
    since: r.startedAt ?? r.createdAt,
  }));
}
export async function onDutyUserIds(societyId: number): Promise<number[]> {
  const rows = await GuardShift.findAll({
    where: { societyId, status: 'ON_DUTY' },
    attributes: ['guardUserId'],
  });
  return [...new Set(rows.map(r => r.guardUserId))];
}
/** 8.15 `guardDevices.hasGuardPin` (module 27 relief attribution): never returns PIN data. */
export async function hasGuardPin(societyId: number, deviceId: number, userId: number): Promise<boolean> {
  const d = await GuardDevice.findOne({ where: { id: deviceId, societyId }, attributes: ['guardPins'] });
  return !!d?.guardPins?.some(p => p.userId === userId);
}

/** BR-17-11: counts at the moment of a shift end, for the gate (or the whole society when the shift has no gate). */
export async function handoverSnapshot(
  societyId: number,
  gateNodeId: number | null,
  t?: Transaction,
): Promise<HandoverSnapshot> {
  const gate = gateNodeId ? { entryGateNodeId: gateNodeId } : {};
  // sequential: inside the caller's transaction the counts share one connection
  const insideCount = await VisitorEntry.count({
    where: { societyId, status: 'INSIDE', ...gate },
    transaction: t,
  });
  const waitingCount = await VisitorEntry.count({
    where: { societyId, status: { [Op.in]: ['WAITING', 'TIMED_OUT', 'APPROVED'] }, ...gate },
    transaction: t,
  });
  const deliveriesAtGate = await Delivery.count({
    where: { societyId, status: 'AT_GATE', ...(gateNodeId ? { receivedGateNodeId: gateNodeId } : {}) },
    transaction: t,
  });
  const openIncidents = await SecurityIncident.count({
    where: { societyId, status: { [Op.ne]: 'CLOSED' } },
    transaction: t,
  });
  const keysOut = await KeyRegisterEntry.count({ where: { societyId, status: 'OUT' }, transaction: t });
  return { insideCount, waitingCount, deliveriesAtGate, openIncidents, keysOut };
}

/**
 * ON_DUTY → ENDED with `endReason` (6.5). HANDOVER / LOGOUT compute the snapshot (BR-17-11); TIMEOUT never does (section 14). ADMIN, TAKEOVER and
 * REVOKED also revoke the guard's GATE sessions (8.13.2, 8.13.3). Module 20 `recordGuardDuty` OUT (errors ignored). Audit and realtime.
 */
export async function endShiftCore(
  ctx: Ctx,
  shift: GuardShift,
  endReason: ShiftEndReason,
  t: Transaction,
  extra: {
    checklist?: Record<string, boolean>;
    note?: string | null;
    handoverToUserId?: number | null;
    clientEventId?: string | null;
  } = {},
): Promise<GuardShift> {
  shift.status = shiftMachine.assert(shift.status, 'END');
  shift.endedAt = now();
  shift.endReason = endReason;
  if (endReason === 'HANDOVER' || endReason === 'LOGOUT') {
    shift.handoverSnapshot = await handoverSnapshot(shift.societyId, shift.gateNodeId, t);
    shift.handoverChecklist = extra.checklist ?? null;
    shift.handoverNote = extra.note ?? null;
    shift.handoverToUserId = extra.handoverToUserId ?? null;
  }
  shift.version += 1;
  shift.updatedBy = ctx.user?.id ?? null;
  await shift.save({ transaction: t });
  if (endReason === 'ADMIN' || endReason === 'TAKEOVER' || endReason === 'REVOKED')
    await sessions.revokeUserSessions(
      ctx,
      shift.guardUserId,
      { reason: 'ADMIN_REVOKED', clientApp: 'GATE' },
      t,
    );
  await softHook('staffAttendance.recordGuardDuty', () =>
    gatePorts().staff.recordGuardDuty(
      ctx,
      {
        userId: shift.guardUserId,
        direction: 'OUT',
        at: shift.endedAt!,
        clientEventId: extra.clientEventId ?? null,
        locationNodeId: shift.gateNodeId,
      },
      t,
    ),
  );
  await audit(
    ctx,
    {
      action: AUDIT.shiftEnded,
      entityType: ENTITY.guardShift,
      entityId: shift.id,
      before: { status: 'ON_DUTY' },
      after: { status: 'ENDED', endReason, handoverToUserId: shift.handoverToUserId },
      societyId: shift.societyId,
    },
    t,
  );
  const payload = { shiftId: shift.id, guardUserId: shift.guardUserId, status: shift.status };
  emitAfterCommit(t, roomGate(shift.societyId), RT.shiftUpdated, payload);
  emitAfterCommit(t, roomAdmin(shift.societyId), RT.shiftUpdated, payload);
  return shift;
}

/**
 * 8.13.2 revoke core (also module 05 closure): status REVOKED, pairing code and PINs cleared (the token hash is KEPT so the middleware answers
 * `401 DEVICE_REVOKED`, see README), `releaseLimit('limit.guard_devices')`, every ON_DUTY shift started on the device ends (`REVOKED`, sessions
 * revoked), audit, realtime `gate.device.revoked`, module 27 hook. Idempotent on a REVOKED device (returns false).
 */
export async function revokeDeviceCore(
  ctx: Ctx,
  device: GuardDevice,
  input: { reason: string },
  t: Transaction,
): Promise<boolean> {
  if (device.status === 'REVOKED') return false;
  device.status = deviceMachine.assert(device.status, 'REVOKE');
  device.pairingCodeHash = null;
  device.pairingCodeExpiresAt = null;
  device.guardPins = [];
  device.revokedAt = now();
  device.revokedBy = ctx.user?.id ?? null;
  device.revokeReason = input.reason.slice(0, 300);
  device.version += 1;
  device.updatedBy = ctx.user?.id ?? null;
  await device.save({ transaction: t });
  await entitlements.releaseLimit(ctx, LIMIT.guardDevices as never, 1, {
    transaction: t,
    societyId: device.societyId,
  });
  const shifts = await GuardShift.findAll({
    where: { societyId: device.societyId, startDeviceId: device.id, status: 'ON_DUTY' },
    transaction: t,
    lock: t.LOCK.UPDATE,
  });
  for (const s of shifts) await endShiftCore(ctx, s, 'REVOKED', t);
  await audit(
    ctx,
    {
      action: AUDIT.deviceRevoked,
      entityType: ENTITY.guardDevice,
      entityId: device.id,
      entityLabel: device.name,
      after: { status: 'REVOKED', endedShifts: shifts.length },
      reason: input.reason,
      societyId: device.societyId,
    },
    t,
  );
  await gatePorts().gateConsole.onDeviceRevoked(device.societyId, device.id, t);
  emitAfterCommit(t, roomGate(device.societyId), RT.deviceRevoked, { deviceId: device.id });
  emitAfterCommit(t, roomAdmin(device.societyId), RT.deviceUpdated, {
    deviceId: device.id,
    status: 'REVOKED',
  });
  return true;
}

/** 8.15 `guardDevices.revokeAllForSociety` (module 05 closure): idempotent; returns how many devices it revoked. */
export async function revokeAllForSociety(ctx: Ctx, societyId: number, t: Transaction): Promise<number> {
  const devices = await GuardDevice.findAll({
    where: { societyId, status: { [Op.ne]: 'REVOKED' } },
    transaction: t,
    lock: t.LOCK.UPDATE,
  });
  let n = 0;
  for (const d of devices) if (await revokeDeviceCore(ctx, d, { reason: 'Society closed' }, t)) n += 1;
  return n;
}

/** BR-17-2 reconciliation (`registerUsageProvider`): devices that are not revoked. */
export const countGuardDevices = (societyId: number): Promise<number> =>
  GuardDevice.count({ where: { societyId, status: { [Op.ne]: 'REVOKED' } } });
