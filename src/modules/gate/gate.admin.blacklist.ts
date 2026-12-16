import { Op, UniqueConstraintError, type Transaction, type WhereOptions } from 'sequelize';
import { BlacklistEntry } from '../../models';
import { now } from '../../lib/clock';
import { audit } from '../../utils/audit';
import { AppError } from '../../utils/errors';
import type { Ctx } from '../../types/context';
import { AUDIT, ENTITY, ERR, FILE_PURPOSE, RT, roomGate, type BlacklistAction } from './gate.constants';
import { encryptCode, maskLast4, mobileHash, normaliseMobile, normaliseVehicle } from './gate.crypto';
import { gatePorts } from './gate.ports';
import { assertBlacklistExpiry, assertBlacklistIdentity } from './gate.rules';
import { emitAfterCommit, gateTx, lockRow, societyIdOf, softHook } from './gate.shared';
import { pagination, type Paging } from './gate.admin.shared';

/**
 * Admin blacklist (8.11.5, BR-17-52). Only `mobileHash` and `mobileLast4` are stored; audit rows carry the last 4 digits, never the hash. Mobile entries
 * of visitors call module 20 `staffHooks.onBlacklistChanged` (created: active, removed or retired after expiry: inactive). Entries made by
 * `blacklist.add` (STAFF / HELP subjects) call it only when removed here (BR-20-54: the person carrying the entry becomes SUSPENDED).
 */

const like = (s: string) => `%${s.replace(/[\\%_]/g, m => `\\${m}`)}%`;
const duplicate = (field: string) =>
  new AppError(409, ERR.blacklistDuplicate, 'An active blacklist entry already exists for this identity', [
    { field, message: 'Already blacklisted' },
  ]);

export function blacklistDto(b: BlacklistEntry, at = now()) {
  return {
    id: b.id,
    personName: b.personName,
    mobileLast4: b.mobileLast4,
    mobileMasked: maskLast4(b.mobileLast4),
    vehicleNumber: b.vehicleNumber,
    action: b.action,
    reason: b.reason,
    status: b.status,
    expiresAt: b.expiresAt,
    expired: !!b.expiresAt && b.expiresAt.getTime() <= at.getTime(),
    hitCount: b.hitCount,
    lastHitAt: b.lastHitAt,
    subjectType: b.subjectType,
    subjectId: b.subjectId,
    hasPhoto: !!b.photoFileId,
    removedAt: b.removedAt,
    removeReason: b.removeReason,
    version: b.version,
    createdAt: b.createdAt,
  };
}

const staffHook = (
  t: Transaction,
  b: BlacklistEntry,
  input: { mobile: string | null; active: boolean },
): Promise<void> =>
  (b.mobileHash && b.subjectType === 'VISITOR') || (!input.active && b.subjectType !== 'VISITOR')
    ? softHook('staffHooks.onBlacklistChanged', () =>
        gatePorts().staff.onBlacklistChanged(t, b.societyId, { ...input, entryId: b.id }),
      )
    : Promise.resolve();

export async function listBlacklist(
  ctx: Ctx,
  q: Paging & { status: string; action?: string; q?: string; sortOrder: 'asc' | 'desc' },
) {
  const societyId = societyIdOf(ctx);
  const and: WhereOptions[] = [{ societyId, status: q.status }];
  if (q.action) and.push({ action: q.action });
  if (q.q) {
    const or: WhereOptions[] = [
      { personName: { [Op.like]: like(q.q) } },
      { vehicleNumber: { [Op.like]: like(q.q.replace(/[\s-]/g, '').toUpperCase()) } },
    ];
    if (/^\d{4}$/.test(q.q)) or.push({ mobileLast4: q.q });
    and.push({ [Op.or]: or });
  }
  const { rows, count } = await BlacklistEntry.findAndCountAll({
    where: { [Op.and]: and },
    order: [
      ['createdAt', q.sortOrder.toUpperCase()],
      ['id', q.sortOrder.toUpperCase()],
    ],
    limit: q.limit,
    offset: (q.page - 1) * q.limit,
  });
  const at = now();
  return { items: rows.map(r => blacklistDto(r, at)), pagination: pagination(q, count) };
}

/** An ACTIVE entry whose expiry has passed is retired (REMOVED, reason "Expired") so a new entry can take its identity. */
async function retireExpired(ctx: Ctx, row: BlacklistEntry, t: Transaction): Promise<void> {
  row.status = 'REMOVED';
  row.removedAt = now();
  row.removedBy = ctx.user?.id ?? null;
  row.removeReason = 'Expired';
  row.mobileEnc = null;
  row.version += 1;
  await row.save({ transaction: t });
  await audit(
    ctx,
    {
      action: AUDIT.blacklistRemoved,
      entityType: ENTITY.blacklist,
      entityId: row.id,
      before: { status: 'ACTIVE' },
      after: { status: 'REMOVED' },
      reason: 'Expired',
      societyId: row.societyId,
    },
    t,
  );
  await staffHook(t, row, { mobile: null, active: false });
  emitAfterCommit(t, roomGate(row.societyId), RT.blacklistChanged, { entryId: row.id, status: 'REMOVED' });
}

/** POST `/visitors/blacklist` (Idem). */
export async function addBlacklist(
  ctx: Ctx,
  body: {
    personName?: string;
    mobile?: string;
    vehicleNumber?: string;
    action: BlacklistAction;
    reason: string;
    expiresAt?: string;
    photoFileId?: number;
  },
) {
  const societyId = societyIdOf(ctx);
  const at = now();
  const mobile = body.mobile ? normaliseMobile(body.mobile) : null;
  const vehicle = body.vehicleNumber ? normaliseVehicle(body.vehicleNumber) : null;
  assertBlacklistIdentity({
    personName: body.personName,
    mobile,
    vehicleNumber: vehicle,
    action: body.action,
  });
  const expiresAt = body.expiresAt ? new Date(body.expiresAt) : null;
  assertBlacklistExpiry(expiresAt, at);
  const hash = mobile ? mobileHash(societyId, mobile) : null;
  try {
    const row = await gateTx(async t => {
      for (const [field, where] of [
        ['mobile', hash ? { mobileHash: hash } : null],
        ['vehicleNumber', vehicle ? { vehicleNumber: vehicle } : null],
      ] as const) {
        if (!where) continue;
        const clash = await BlacklistEntry.findOne({
          where: { societyId, status: 'ACTIVE', ...where },
          transaction: t,
          lock: t.LOCK.UPDATE,
        });
        if (!clash) continue;
        if (clash.expiresAt && clash.expiresAt.getTime() <= at.getTime()) await retireExpired(ctx, clash, t);
        else throw duplicate(field);
      }
      const b = await BlacklistEntry.create(
        {
          societyId,
          personName: body.personName ?? null,
          mobileHash: hash,
          mobileLast4: mobile ? mobile.slice(-4) : null,
          mobileEnc: mobile ? encryptCode(mobile) : null,
          vehicleNumber: vehicle,
          action: body.action,
          reason: body.reason,
          photoFileId: null,
          subjectType: 'VISITOR',
          subjectId: null,
          expiresAt,
          removedAt: null,
          removedBy: null,
          removeReason: null,
          lastHitAt: null,
          createdBy: ctx.user?.id ?? null,
          updatedBy: ctx.user?.id ?? null,
        },
        { transaction: t },
      );
      if (body.photoFileId) {
        await gatePorts().files.link(
          ctx,
          [body.photoFileId],
          'blacklist_entry',
          b.id,
          FILE_PURPOSE.evidence,
          t,
        );
        b.photoFileId = body.photoFileId;
        await b.save({ transaction: t });
      }
      await audit(
        ctx,
        {
          action: AUDIT.blacklistCreated,
          entityType: ENTITY.blacklist,
          entityId: b.id,
          entityLabel: b.personName ?? b.vehicleNumber ?? (b.mobileLast4 ? `…${b.mobileLast4}` : null),
          after: {
            action: b.action,
            personName: b.personName,
            mobileLast4: b.mobileLast4,
            vehicleNumber: b.vehicleNumber,
            expiresAt: b.expiresAt,
            reason: b.reason,
          },
          societyId,
        },
        t,
      );
      await staffHook(t, b, { mobile, active: true });
      emitAfterCommit(t, roomGate(societyId), RT.blacklistChanged, { entryId: b.id, status: 'ACTIVE' });
      return b;
    });
    return blacklistDto((await BlacklistEntry.findByPk(row.id))!);
  } catch (err) {
    if (err instanceof UniqueConstraintError) {
      const f = Object.keys(err.fields ?? {}).join(' ');
      throw duplicate(
        /vehicle/i.test(f) || /uq_bl_vehicle/.test(String(err.message)) ? 'vehicleNumber' : 'mobile',
      );
    }
    throw err;
  }
}

/** PATCH `/visitors/blacklist/:id`: `action`, `reason`, `expiresAt` (null clears) with the version; ACTIVE entries only. */
export async function patchBlacklist(
  ctx: Ctx,
  id: number,
  body: { action?: BlacklistAction; reason?: string; expiresAt?: string | null; version: number },
) {
  const societyId = societyIdOf(ctx);
  const row = await gateTx(async t => {
    const b = await lockRow(BlacklistEntry, societyId, id, t, ERR.blacklistNotFound, body.version);
    if (b.status !== 'ACTIVE') throw new AppError(409, ERR.invalidState, 'This entry was removed');
    const before = { action: b.action, reason: b.reason, expiresAt: b.expiresAt };
    if (body.action) {
      assertBlacklistIdentity({
        personName: b.personName,
        mobile: b.mobileLast4,
        vehicleNumber: b.vehicleNumber,
        action: body.action,
      });
      b.action = body.action;
    }
    if (body.reason !== undefined) b.reason = body.reason;
    if (body.expiresAt !== undefined) {
      const e = body.expiresAt === null ? null : new Date(body.expiresAt);
      assertBlacklistExpiry(e, now());
      b.expiresAt = e;
    }
    b.version += 1;
    b.updatedBy = ctx.user?.id ?? null;
    await b.save({ transaction: t });
    await audit(
      ctx,
      {
        action: AUDIT.blacklistUpdated,
        entityType: ENTITY.blacklist,
        entityId: b.id,
        before,
        after: { action: b.action, reason: b.reason, expiresAt: b.expiresAt },
        societyId,
      },
      t,
    );
    emitAfterCommit(t, roomGate(societyId), RT.blacklistChanged, { entryId: b.id, status: b.status });
    return b;
  });
  return blacklistDto(row);
}

/** POST `/visitors/blacklist/:id/remove`: `{ reason, version }`; a second remove is `409 INVALID_STATE`. */
export async function removeBlacklist(ctx: Ctx, id: number, body: { reason: string; version: number }) {
  const societyId = societyIdOf(ctx);
  const row = await gateTx(async t => {
    const b = await lockRow(BlacklistEntry, societyId, id, t, ERR.blacklistNotFound);
    if (b.status !== 'ACTIVE') throw new AppError(409, ERR.invalidState, 'This entry was already removed');
    if (b.version !== body.version)
      throw new AppError(
        409,
        ERR.staleVersion,
        'This record was changed by someone else. Reload and try again.',
      );
    b.status = 'REMOVED';
    b.removedAt = now();
    b.removedBy = ctx.user?.id ?? null;
    b.removeReason = body.reason;
    b.mobileEnc = null;
    b.version += 1;
    b.updatedBy = ctx.user?.id ?? null;
    await b.save({ transaction: t });
    await audit(
      ctx,
      {
        action: AUDIT.blacklistRemoved,
        entityType: ENTITY.blacklist,
        entityId: b.id,
        before: { status: 'ACTIVE' },
        after: { status: 'REMOVED' },
        reason: body.reason,
        societyId,
      },
      t,
    );
    await staffHook(t, b, { mobile: null, active: false });
    emitAfterCommit(t, roomGate(societyId), RT.blacklistChanged, { entryId: b.id, status: 'REMOVED' });
    return b;
  });
  return blacklistDto(row);
}
