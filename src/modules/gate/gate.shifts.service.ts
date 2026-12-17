import { Op, UniqueConstraintError, type Transaction, type WhereOptions } from 'sequelize';
import type { Response } from 'express';
import { GuardDevice, GuardShift, User, sequelize } from '../../models';
import { now } from '../../lib/clock';
import { audit } from '../../utils/audit';
import {
  AppError,
  ConflictError,
  ForbiddenError,
  NotFoundError,
  UnauthorizedError,
  UnprocessableError,
} from '../../utils/errors';
import type { Ctx } from '../../types/context';
import { members } from '../access-control/access-control.public';
import { sessions } from '../auth/auth.public';
import { AUDIT, ENTITY, ERR, LIMITS, RT, roomAdmin, roomGate, type ShiftStatus } from './gate.constants';
import { hashPin, isPinStrongEnough, verifyPin } from './gate.crypto';
import { assertGuard, endShiftCore } from './gate.guards.core';
import type { GateDeviceInfo } from './gate.middleware';
import { gatePorts } from './gate.ports';
import {
  afterPinFailure,
  afterPinSuccess,
  assertShiftTimes,
  deviceTime,
  missingChecklistKeys,
  pickRosteredShift,
  pinLocked,
  shiftsOverlap,
} from './gate.rules';
import {
  assertGateNode,
  deferFail,
  emitAfterCommit,
  gateTx,
  lockRow,
  nodeNames,
  softHook,
  societyIdOf,
  userIdOf,
  userNames,
} from './gate.shared';
import { shiftMachine } from './gate.state';
import type { GuardPin } from './gate.types';

/**
 * Part 17.1: guard shifts (spec 8.4 gate routes, 8.13.3 admin roster; BR-17-5 to 12, 6.5). PIN login issues the GATE session through module 02
 * `sessions.issueForUser` (BR-17-8); ending uses the core `endShiftCore`.
 */

const MIN = 60_000;
const HOUR = 60 * MIN;
type CookieSink = Pick<Response, 'cookie'>;

// ------------------------------------------------------------------ DTO
export async function shiftDtos(societyId: number, rows: GuardShift[], t?: Transaction) {
  const users = await userNames(
    rows.flatMap(r => [r.guardUserId, r.handoverToUserId, r.handoverAcknowledgedBy]),
    t,
  );
  const gates = await nodeNames(
    societyId,
    rows.map(r => r.gateNodeId),
    t,
  );
  return rows.map(r => ({
    id: r.id,
    guardUserId: r.guardUserId,
    guardName: users.get(r.guardUserId) ?? 'Guard',
    gate: r.gateNodeId ? { id: r.gateNodeId, name: gates.get(r.gateNodeId) ?? 'Gate' } : null,
    plannedStart: r.plannedStart,
    plannedEnd: r.plannedEnd,
    rostered: r.plannedStart !== null,
    status: r.status,
    startedAt: r.startedAt,
    startDeviceId: r.startDeviceId,
    endedAt: r.endedAt,
    endReason: r.endReason,
    handoverNote: r.handoverNote,
    handoverChecklist: r.handoverChecklist,
    handoverSnapshot: r.handoverSnapshot,
    handoverToUserId: r.handoverToUserId,
    handoverToName: r.handoverToUserId ? (users.get(r.handoverToUserId) ?? 'Guard') : null,
    handoverAcknowledgedAt: r.handoverAcknowledgedAt,
    handoverAcknowledgedByName: r.handoverAcknowledgedBy
      ? (users.get(r.handoverAcknowledgedBy) ?? 'Guard')
      : null,
    cancelReason: r.cancelReason,
    version: r.version,
    createdAt: r.createdAt,
  }));
}
const one = async (societyId: number, row: GuardShift, t?: Transaction) =>
  (await shiftDtos(societyId, [row], t))[0]!;

// ------------------------------------------------------------------ gate: guard tiles (8.4.1)
/** Active gate members of the device's society with `{ userId, name, photoUrl, hasPin, pinLocked, rosteredNow }`, rostered first. */
export async function guardTiles(device: GateDeviceInfo) {
  const societyId = device.societyId;
  const at = now();
  const list = await members.listForSociety(societyId, { roleScope: 'gate', statuses: ['ACTIVE'] });
  const ids = [...new Set(list.map(m => m.userId))];
  if (!ids.length) return [];
  const names = await userNames(ids);
  const row = await GuardDevice.findByPk(device.id, { attributes: ['guardPins'] });
  const pins = new Map((row?.guardPins ?? []).map(p => [p.userId, p]));
  const shifts = await GuardShift.findAll({
    where: {
      societyId,
      guardUserId: { [Op.in]: ids },
      status: { [Op.in]: ['SCHEDULED', 'ON_DUTY'] },
    },
  });
  const rostered = new Set<number>();
  for (const id of ids) {
    const mine = shifts.filter(s => s.guardUserId === id);
    if (
      mine.some(s => s.status === 'ON_DUTY') ||
      pickRosteredShift(mine, at) ||
      mine.some(
        s =>
          s.plannedStart &&
          s.plannedEnd &&
          s.plannedStart.getTime() <= at.getTime() &&
          at.getTime() < s.plannedEnd.getTime(),
      )
    )
      rostered.add(id);
  }
  return ids
    .map(userId => ({
      userId,
      name: names.get(userId) ?? 'Guard',
      photoUrl: null as string | null,
      hasPin: pins.has(userId),
      pinLocked: pinLocked(pins.get(userId), at),
      rosteredNow: rostered.has(userId),
    }))
    .sort((a, b) => Number(b.rosteredNow) - Number(a.rosteredNow) || a.name.localeCompare(b.name));
}

// ------------------------------------------------------------------ gate: PIN (8.4.2, BR-17-6)
export async function setPin(ctx: Ctx, device: GateDeviceInfo, input: { pin: string }) {
  const societyId = societyIdOf(ctx);
  const userId = userIdOf(ctx)!;
  await assertGuard(societyId, userId, 'self');
  const s = ctx.session;
  if (!s || s.clientApp !== 'GATE' || !s.amr.includes('OTP'))
    throw new ForbiddenError(ERR.pinSetupNeedsOtp, 'Sign in with a mobile OTP on this device to set a PIN');
  if (!isPinStrongEnough(input.pin))
    throw new UnprocessableError(ERR.pinTooWeak, 'Pick a PIN that is not a sequence or one digit repeated', [
      { field: 'pin', message: 'Too easy to guess' },
    ]);
  const pinHash = await hashPin(input.pin);
  return sequelize.transaction(async t => {
    const row = await GuardDevice.findOne({
      where: { id: device.id, societyId },
      transaction: t,
      lock: t.LOCK.UPDATE,
    });
    if (!row || row.status !== 'ACTIVE')
      throw new UnauthorizedError(ERR.deviceNotPaired, 'Device not paired');
    const at = now();
    const pins = row.guardPins ?? [];
    const item: GuardPin = { userId, pinHash, setAt: at.toISOString(), failedCount: 0, lockedUntil: null };
    const exists = pins.some(p => p.userId === userId);
    if (!exists && pins.length >= LIMITS.pinsPerDevice)
      throw new UnprocessableError(ERR.devicePinLimit, 'This device already has 50 guards enrolled');
    row.guardPins = exists ? pins.map(p => (p.userId === userId ? item : p)) : [...pins, item];
    await row.save({ transaction: t });
    await audit(
      ctx,
      {
        action: AUDIT.devicePinSet,
        entityType: ENTITY.guardDevice,
        entityId: row.id,
        entityLabel: row.name,
        after: { userId, replaced: exists },
        societyId,
      },
      t,
    );
    return { deviceId: row.id, userId, setAt: item.setAt };
  });
}

// ------------------------------------------------------------------ gate: login (8.4.3, BR-17-5 to 9)
const pinLockedError = (lockedUntil: string | null) =>
  new AppError(429, ERR.pinLocked, 'Too many wrong PINs. Try again later.', [
    { field: 'pin', message: 'Locked', lockedUntil },
  ]);

/** A context acting as the guard (the login route has no session yet): audit rows, the session and the shift carry the guard as the actor. */
async function asGuard(ctx: Ctx, userId: number, societyId: number, t: Transaction): Promise<Ctx> {
  const u = await User.findByPk(userId, { transaction: t });
  return {
    ...ctx,
    user: {
      id: userId,
      name: u?.name ?? 'Guard',
      mobile: u?.mobile ?? null,
      email: u?.email ?? null,
      platformRoleId: null,
      status: u?.status ?? 'ACTIVE',
    },
    actorRoleKey: 'guard',
    society: ctx.society ?? {
      id: societyId,
      name: '',
      status: 'ACTIVE',
      timezone: 'Asia/Kolkata',
      planKey: '',
    },
  };
}

/**
 * In one transaction: lock the device, verify the PIN (wrong PINs are counted and committed: `deferFail`), end the shift on another device when
 * `takeOver`, start the rostered shift (BR-17-9) or an unrostered one, issue the GATE session (`amr ['PIN']`), module 20 duty IN, audit, realtime.
 * A guard already ON_DUTY on this same device resumes that shift.
 */
export async function shiftLogin(
  ctx: Ctx,
  device: GateDeviceInfo,
  input: { userId: number; pin: string; gateNodeId?: number; takeOver: boolean },
  cookies: CookieSink,
) {
  const societyId = device.societyId;
  return gateTx(async t => {
    const dev = await GuardDevice.findOne({
      where: { id: device.id, societyId },
      transaction: t,
      lock: t.LOCK.UPDATE,
    });
    if (!dev || dev.status !== 'ACTIVE')
      throw new UnauthorizedError(ERR.deviceRevoked, 'This gate device was revoked');
    await assertGuard(societyId, input.userId, 'self');
    const gctx = await asGuard(ctx, input.userId, societyId, t);
    const pins = dev.guardPins ?? [];
    const item = pins.find(p => p.userId === input.userId);
    if (!item)
      throw new ConflictError(ERR.pinNotSet, 'Sign in with a mobile OTP once on this device and set a PIN');
    const at = now();
    if (pinLocked(item, at)) throw pinLockedError(item.lockedUntil);
    if (!(await verifyPin(item.pinHash, input.pin))) {
      const r = afterPinFailure(item, at);
      dev.guardPins = pins.map(p => (p.userId === input.userId ? r.pin : p));
      await dev.save({ transaction: t });
      if (r.lockedNow) {
        await audit(
          gctx,
          {
            action: AUDIT.devicePinLocked,
            entityType: ENTITY.guardDevice,
            entityId: dev.id,
            entityLabel: dev.name,
            after: { userId: input.userId, lockedUntil: r.pin.lockedUntil },
            societyId,
          },
          t,
        );
        return deferFail(pinLockedError(r.pin.lockedUntil));
      }
      return deferFail(
        new AppError(401, ERR.pinInvalid, 'Wrong PIN', [
          {
            field: 'pin',
            message: 'Wrong PIN',
            attemptsLeft: LIMITS.pinMaxFailures - r.pin.failedCount,
          },
        ]),
      );
    }
    if (item.failedCount > 0 || item.lockedUntil) {
      dev.guardPins = pins.map(p => (p.userId === input.userId ? afterPinSuccess(p) : p));
      await dev.save({ transaction: t });
    }
    if (input.gateNodeId) await assertGateNode(societyId, input.gateNodeId, t);

    let shift = await GuardShift.findOne({
      where: { societyId, guardUserId: input.userId, status: 'ON_DUTY' },
      transaction: t,
      lock: t.LOCK.UPDATE,
    });
    if (shift && shift.startDeviceId !== dev.id) {
      if (!input.takeOver)
        throw new ConflictError(ERR.guardOnDutyElsewhere, 'You are on duty on another device. Take over?');
      await endShiftCore(gctx, shift, 'TAKEOVER', t);
      shift = null;
    }
    const resumed = !!shift;
    if (!shift) {
      const candidates = await GuardShift.findAll({
        where: {
          societyId,
          guardUserId: input.userId,
          status: 'SCHEDULED',
          plannedStart: {
            [Op.between]: [
              new Date(at.getTime() - LIMITS.rosterPickBeforeHours * HOUR),
              new Date(at.getTime() + LIMITS.rosterPickAfterHours * HOUR),
            ],
          },
        },
        transaction: t,
        lock: t.LOCK.UPDATE,
      });
      const picked = pickRosteredShift(candidates, at);
      const gateNodeId = input.gateNodeId ?? picked?.gateNodeId ?? dev.gateNodeId;
      if (picked) {
        picked.status = shiftMachine.assert(picked.status, 'START');
        picked.gateNodeId = gateNodeId;
        shift = picked;
      } else
        shift = GuardShift.build({
          societyId,
          guardUserId: input.userId,
          gateNodeId,
          plannedStart: null,
          plannedEnd: null,
          status: 'ON_DUTY',
          startedAt: null,
          startDeviceId: null,
          sessionId: null,
          endedAt: null,
          endReason: null,
          handoverNote: null,
          handoverChecklist: null,
          handoverSnapshot: null,
          handoverToUserId: null,
          handoverAcknowledgedAt: null,
          handoverAcknowledgedBy: null,
          cancelReason: null,
          createdBy: input.userId,
          updatedBy: input.userId,
        });
      shift.startedAt = at;
      shift.startDeviceId = dev.id;
    } else if (input.gateNodeId) shift.gateNodeId = input.gateNodeId;
    const cur: GuardShift = shift;
    const session = await sessions.issueForUser(gctx, t, cookies, {
      userId: input.userId,
      clientApp: 'GATE',
      amr: ['PIN'],
      mfaVerified: false,
      activeSocietyId: societyId,
    });
    cur.sessionId = session.sessionId;
    if (cur.id) cur.version += 1;
    cur.updatedBy = input.userId;
    try {
      await cur.save({ transaction: t });
    } catch (e) {
      if (e instanceof UniqueConstraintError)
        throw new ConflictError(ERR.guardOnDutyElsewhere, 'You are on duty on another device. Take over?');
      throw e;
    }
    if (!resumed) {
      await softHook('staffAttendance.recordGuardDuty', () =>
        gatePorts().staff.recordGuardDuty(
          gctx,
          { userId: input.userId, direction: 'IN', at, clientEventId: null, locationNodeId: cur.gateNodeId },
          t,
        ),
      );
      await audit(
        gctx,
        {
          action: AUDIT.shiftStarted,
          entityType: ENTITY.guardShift,
          entityId: cur.id,
          after: {
            status: 'ON_DUTY',
            deviceId: dev.id,
            gateNodeId: cur.gateNodeId,
            rostered: cur.plannedStart !== null,
          },
          societyId,
        },
        t,
      );
      const payload = { shiftId: cur.id, guardUserId: cur.guardUserId, status: cur.status };
      emitAfterCommit(t, roomGate(societyId), RT.shiftUpdated, payload);
      emitAfterCommit(t, roomAdmin(societyId), RT.shiftUpdated, payload);
    }
    const pending = await GuardShift.findOne({
      where: {
        societyId,
        status: 'ENDED',
        endReason: { [Op.in]: ['HANDOVER', 'LOGOUT'] },
        handoverAcknowledgedAt: null,
        guardUserId: { [Op.ne]: input.userId },
        endedAt: { [Op.gte]: new Date(at.getTime() - LIMITS.handoverAckHours * HOUR) },
        ...(cur.gateNodeId ? { gateNodeId: cur.gateNodeId } : {}),
        [Op.or]: [{ handoverToUserId: null }, { handoverToUserId: input.userId }],
      } as WhereOptions,
      order: [['endedAt', 'DESC']],
      transaction: t,
    });
    const gate = cur.gateNodeId ? await nodeNames(societyId, [cur.gateNodeId], t) : null;
    const fromName = pending ? await userNames([pending.guardUserId], t) : null;
    return {
      shift: {
        id: cur.id,
        status: cur.status,
        gate: cur.gateNodeId ? { id: cur.gateNodeId, name: gate?.get(cur.gateNodeId) ?? 'Gate' } : null,
        plannedStart: cur.plannedStart,
        plannedEnd: cur.plannedEnd,
        startedAt: cur.startedAt,
      },
      me: { id: input.userId, name: gctx.user!.name },
      // 8.4.3 `{ fromShiftId, fromGuard }` plus the summary the incoming guard reads before acknowledging (module 27 US-27-13, F22)
      pendingHandover: pending
        ? {
            fromShiftId: pending.id,
            fromGuard: fromName?.get(pending.guardUserId) ?? 'Guard',
            endedAt: pending.endedAt,
            handoverNote: pending.handoverNote,
            handoverChecklist: pending.handoverChecklist,
            handoverSnapshot: pending.handoverSnapshot,
            handedToMe: pending.handoverToUserId === input.userId,
          }
        : null,
    };
  });
}

// ------------------------------------------------------------------ gate: end and acknowledge (8.4.4, 8.4.5, BR-17-11)
export async function endMyShift(
  ctx: Ctx,
  input: {
    checklist: Record<string, boolean | undefined>;
    note?: string;
    handoverToUserId?: number;
    clientEventId?: string;
    deviceRecordedAt?: string;
  },
) {
  const societyId = societyIdOf(ctx);
  const userId = userIdOf(ctx)!;
  if (input.deviceRecordedAt) deviceTime(new Date(input.deviceRecordedAt), now());
  const missing = missingChecklistKeys(input.checklist);
  if (missing.length)
    throw new UnprocessableError(
      ERR.checklistIncomplete,
      'Answer every handover checklist item',
      missing.map(k => ({ field: `checklist.${k}`, message: 'Required' })),
    );
  if (input.handoverToUserId) {
    if (input.handoverToUserId === userId)
      throw new UnprocessableError(ERR.guardNotEligible, 'Hand over to another guard', [
        { field: 'handoverToUserId', message: 'Not yourself' },
      ]);
    await assertGuard(societyId, input.handoverToUserId, 'other');
  }
  return sequelize.transaction(async t => {
    const shift = await GuardShift.findOne({
      where: { societyId, guardUserId: userId, status: 'ON_DUTY' },
      transaction: t,
      lock: t.LOCK.UPDATE,
    });
    if (!shift) throw new NotFoundError(ERR.shiftNotFound, 'You have no shift on duty');
    await endShiftCore(ctx, shift, input.handoverToUserId ? 'HANDOVER' : 'LOGOUT', t, {
      checklist: Object.fromEntries(Object.entries(input.checklist).map(([k, v]) => [k, !!v])),
      note: input.note || null,
      handoverToUserId: input.handoverToUserId ?? null,
      clientEventId: input.clientEventId ?? null,
    });
    return { shiftId: shift.id, endedAt: shift.endedAt, handoverSnapshot: shift.handoverSnapshot };
  });
}

export async function acknowledgeHandover(ctx: Ctx, shiftId: number, input: { note?: string }) {
  const societyId = societyIdOf(ctx);
  const userId = userIdOf(ctx)!;
  return sequelize.transaction(async t => {
    const shift = await lockRow(GuardShift, societyId, shiftId, t, ERR.shiftNotFound);
    const at = now();
    if (
      shift.status !== 'ENDED' ||
      shift.handoverAcknowledgedAt ||
      !shift.endedAt ||
      at.getTime() - shift.endedAt.getTime() > LIMITS.handoverAckHours * HOUR
    )
      throw new ConflictError(ERR.invalidState, 'This handover cannot be acknowledged');
    let incoming = shift.handoverToUserId === userId;
    if (!shift.handoverToUserId && shift.guardUserId !== userId)
      incoming =
        (await GuardShift.count({
          where: {
            societyId,
            guardUserId: userId,
            status: 'ON_DUTY',
            ...(shift.gateNodeId ? { gateNodeId: shift.gateNodeId } : {}),
          },
          transaction: t,
        })) > 0;
    if (!incoming) throw new ForbiddenError(ERR.permissionDenied, 'Only the incoming guard can acknowledge');
    shift.status = shiftMachine.assert(shift.status, 'ACK_HANDOVER');
    shift.handoverAcknowledgedAt = at;
    shift.handoverAcknowledgedBy = userId;
    shift.version += 1;
    shift.updatedBy = userId;
    await shift.save({ transaction: t });
    await audit(
      ctx,
      {
        action: AUDIT.shiftHandoverAck,
        entityType: ENTITY.guardShift,
        entityId: shift.id,
        after: { handoverAcknowledgedBy: userId },
        reason: input.note || undefined,
        societyId,
      },
      t,
    );
    return one(societyId, shift, t);
  });
}

// ------------------------------------------------------------------ admin roster (8.13.3, BR-17-10)
export interface ShiftListQuery {
  from?: string;
  to?: string;
  guardUserId?: number;
  gateNodeId?: number;
  status?: ShiftStatus;
  sortOrder: 'asc' | 'desc';
  page: number;
  limit: number;
}
export async function listShifts(ctx: Ctx, q: ShiftListQuery) {
  const societyId = societyIdOf(ctx);
  const range = (col: string) => ({
    [col]: {
      ...(q.from ? { [Op.gte]: new Date(q.from) } : {}),
      ...(q.to ? { [Op.lte]: new Date(q.to) } : {}),
    },
  });
  const where: WhereOptions = {
    societyId,
    ...(q.guardUserId ? { guardUserId: q.guardUserId } : {}),
    ...(q.gateNodeId ? { gateNodeId: q.gateNodeId } : {}),
    ...(q.status ? { status: q.status } : {}),
    ...(q.from || q.to
      ? { [Op.or]: [range('plannedStart'), { plannedStart: null, ...range('startedAt') }] }
      : {}),
  };
  const dir = q.sortOrder === 'desc' ? 'DESC' : 'ASC';
  const { rows, count } = await GuardShift.findAndCountAll({
    where,
    order: [
      ['plannedStart', dir],
      ['startedAt', dir],
      ['id', dir],
    ],
    limit: q.limit,
    offset: (q.page - 1) * q.limit,
  });
  return { data: await shiftDtos(societyId, rows), total: count };
}

/** The interval a shift occupies for BR-17-10 overlap (an unrostered ON_DUTY shift runs up to the 14-hour timeout). */
const spanOf = (s: GuardShift): [Date, Date] | null =>
  s.plannedStart && s.plannedEnd
    ? [s.plannedStart, s.plannedEnd]
    : s.startedAt
      ? [s.startedAt, new Date(s.startedAt.getTime() + LIMITS.shiftTimeoutHours * HOUR)]
      : null;
const overlapError = () => new ConflictError(ERR.shiftOverlap, 'This guard already has a shift at that time');
async function assertNoOverlap(
  societyId: number,
  guardUserId: number,
  start: Date,
  end: Date,
  exceptId: number | null,
  t: Transaction,
): Promise<void> {
  const rows = await GuardShift.findAll({
    where: {
      societyId,
      guardUserId,
      status: { [Op.in]: ['SCHEDULED', 'ON_DUTY'] },
      ...(exceptId ? { id: { [Op.ne]: exceptId } } : {}),
    },
    transaction: t,
    lock: t.LOCK.UPDATE,
  });
  for (const r of rows) {
    const span = spanOf(r);
    if (span && shiftsOverlap(start, end, span[0], span[1])) throw overlapError();
  }
}
/** Errors of one bulk item list the item index (`shifts.<i>.<field>`). */
function atIndex(i: number, e: unknown): never {
  if (!(e instanceof AppError)) throw e;
  const errors = (e.errors?.length ? e.errors : [{ field: '', message: e.message }]).map(f => ({
    ...f,
    field: `shifts.${i}${f.field ? `.${f.field}` : ''}`,
  }));
  throw new AppError(e.status, e.code, e.message, errors);
}

export async function createShifts(
  ctx: Ctx,
  input: {
    shifts: { guardUserId: number; gateNodeId?: number | null; plannedStart: string; plannedEnd: string }[];
  },
) {
  const societyId = societyIdOf(ctx);
  const at = now();
  return sequelize.transaction(async t => {
    const eligible = new Set<number>();
    const taken: { guardUserId: number; start: Date; end: Date }[] = [];
    const rows: GuardShift[] = [];
    for (const [i, s] of input.shifts.entries()) {
      const start = new Date(s.plannedStart);
      const end = new Date(s.plannedEnd);
      try {
        if (!eligible.has(s.guardUserId)) {
          await assertGuard(societyId, s.guardUserId, 'other');
          eligible.add(s.guardUserId);
        }
        if (s.gateNodeId) await assertGateNode(societyId, s.gateNodeId, t);
        assertShiftTimes(start, end, at);
        if (taken.some(x => x.guardUserId === s.guardUserId && shiftsOverlap(start, end, x.start, x.end)))
          throw overlapError();
        await assertNoOverlap(societyId, s.guardUserId, start, end, null, t);
      } catch (e) {
        atIndex(i, e);
      }
      taken.push({ guardUserId: s.guardUserId, start, end });
      const row = await GuardShift.create(
        {
          societyId,
          guardUserId: s.guardUserId,
          gateNodeId: s.gateNodeId ?? null,
          plannedStart: start,
          plannedEnd: end,
          status: 'SCHEDULED',
          startedAt: null,
          startDeviceId: null,
          sessionId: null,
          endedAt: null,
          endReason: null,
          handoverNote: null,
          handoverChecklist: null,
          handoverSnapshot: null,
          handoverToUserId: null,
          handoverAcknowledgedAt: null,
          handoverAcknowledgedBy: null,
          cancelReason: null,
          createdBy: userIdOf(ctx),
          updatedBy: userIdOf(ctx),
        },
        { transaction: t },
      );
      await audit(
        ctx,
        {
          action: AUDIT.shiftCreated,
          entityType: ENTITY.guardShift,
          entityId: row.id,
          after: {
            guardUserId: row.guardUserId,
            gateNodeId: row.gateNodeId,
            plannedStart: start,
            plannedEnd: end,
          },
          societyId,
        },
        t,
      );
      rows.push(row);
    }
    emitAfterCommit(t, roomAdmin(societyId), RT.shiftUpdated, { created: rows.length });
    return shiftDtos(societyId, rows, t);
  });
}

export async function updateShift(
  ctx: Ctx,
  id: number,
  input: { gateNodeId?: number | null; plannedStart?: string; plannedEnd?: string; version: number },
) {
  const societyId = societyIdOf(ctx);
  return sequelize.transaction(async t => {
    const row = await lockRow(GuardShift, societyId, id, t, ERR.shiftNotFound, input.version);
    shiftMachine.assert(row.status, 'MOVE');
    const before = { gateNodeId: row.gateNodeId, plannedStart: row.plannedStart, plannedEnd: row.plannedEnd };
    const start = input.plannedStart ? new Date(input.plannedStart) : row.plannedStart!;
    const end = input.plannedEnd ? new Date(input.plannedEnd) : row.plannedEnd!;
    if (input.plannedStart || input.plannedEnd) {
      assertShiftTimes(start, end, now());
      await assertNoOverlap(societyId, row.guardUserId, start, end, row.id, t);
    }
    if (input.gateNodeId) await assertGateNode(societyId, input.gateNodeId, t);
    if (input.gateNodeId !== undefined) row.gateNodeId = input.gateNodeId;
    row.plannedStart = start;
    row.plannedEnd = end;
    row.version += 1;
    row.updatedBy = userIdOf(ctx);
    await row.save({ transaction: t });
    await audit(
      ctx,
      {
        action: AUDIT.shiftUpdated,
        entityType: ENTITY.guardShift,
        entityId: row.id,
        before,
        after: { gateNodeId: row.gateNodeId, plannedStart: start, plannedEnd: end },
        societyId,
      },
      t,
    );
    emitAfterCommit(t, roomAdmin(societyId), RT.shiftUpdated, {
      shiftId: row.id,
      guardUserId: row.guardUserId,
      status: row.status,
    });
    return one(societyId, row, t);
  });
}

export async function cancelShift(ctx: Ctx, id: number, input: { reason: string; version: number }) {
  const societyId = societyIdOf(ctx);
  return sequelize.transaction(async t => {
    const row = await lockRow(GuardShift, societyId, id, t, ERR.shiftNotFound, input.version);
    row.status = shiftMachine.assert(row.status, 'CANCEL');
    row.cancelReason = input.reason;
    row.version += 1;
    row.updatedBy = userIdOf(ctx);
    await row.save({ transaction: t });
    await audit(
      ctx,
      {
        action: AUDIT.shiftCancelled,
        entityType: ENTITY.guardShift,
        entityId: row.id,
        before: { status: 'SCHEDULED' },
        after: { status: 'CANCELLED' },
        reason: input.reason,
        societyId,
      },
      t,
    );
    emitAfterCommit(t, roomAdmin(societyId), RT.shiftUpdated, {
      shiftId: row.id,
      guardUserId: row.guardUserId,
      status: row.status,
    });
    return one(societyId, row, t);
  });
}

/** 8.13.3 force end: ON_DUTY → ENDED (`ADMIN`), the guard's GATE sessions revoked (in `endShiftCore`). */
export async function adminEndShift(ctx: Ctx, id: number, input: { reason: string; version: number }) {
  const societyId = societyIdOf(ctx);
  return sequelize.transaction(async t => {
    const row = await lockRow(GuardShift, societyId, id, t, ERR.shiftNotFound, input.version);
    await endShiftCore(ctx, row, 'ADMIN', t, { note: input.reason });
    return one(societyId, row, t);
  });
}
