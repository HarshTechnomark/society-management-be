import { Op, type Transaction } from 'sequelize';
import { BlacklistEntry, LocationNode } from '../../models';
import { now } from '../../lib/clock';
import { audit } from '../../utils/audit';
import { NotFoundError, UnprocessableError } from '../../utils/errors';
import type { Ctx } from '../../types/context';
import { entitlements } from '../subscriptions/subscriptions.public';
import { AUDIT, ENT, ENTITY, ERR, NOTIFY, PERM, RT, roomGate } from './gate.constants';
import { encryptCode, maskLast4, mobileHash, normaliseMobile, normaliseVehicle } from './gate.crypto';
import { nameKey } from './gate.rules';
import { emitAfterCommit, notifyAfterCommit, societyIdOf } from './gate.shared';
import type { BlacklistMatch, GateSite } from './gate.types';

/**
 * Blacklist matching (BR-17-16) and the 8.15 functions for modules 19 and 20. The admin CRUD routes (8.11.5) are part 17.3 and write through their own
 * service with BR-17-52; this file only reads, counts hits and serves `blacklist.add` / `blacklist.lift`.
 */
const activeWhere = (societyId: number, at: Date) => ({
  societyId,
  status: 'ACTIVE',
  [Op.or]: [{ expiresAt: null }, { expiresAt: { [Op.gt]: at } }],
});

/**
 * BR-17-16: full match (BLOCK, WATCH, name warnings). Skipped (no match) when the society's plan lacks `visitor.blacklist_watchlist`. BLOCK wins over
 * WATCH; name-only entries never block and only add `possibleMatches`.
 */
export async function matchBlacklist(
  societyId: number,
  input: { mobile?: string | null; vehicleNumber?: string | null; name?: string | null },
  opts: { skipFeatureCheck?: boolean } = {},
): Promise<BlacklistMatch> {
  const none: BlacklistMatch = { action: null, entryId: null, reason: null, possibleMatches: [] };
  if (!opts.skipFeatureCheck && !(await entitlements.isFeatureOn(societyId, ENT.blacklist as never)))
    return none;
  const mobile = normaliseMobile(input.mobile ?? null);
  const vehicle = normaliseVehicle(input.vehicleNumber ?? null);
  const ors: Record<string, unknown>[] = [];
  if (mobile) ors.push({ mobileHash: mobileHash(societyId, mobile) });
  if (vehicle) ors.push({ vehicleNumber: vehicle });
  const at = now();
  const hits = ors.length
    ? await BlacklistEntry.findAll({
        where: { ...activeWhere(societyId, at), [Op.and]: [{ [Op.or]: ors }] },
        order: [['id', 'ASC']],
      })
    : [];
  const best = hits.find(h => h.action === 'BLOCK') ?? hits[0] ?? null;
  let possibleMatches: number[] = [];
  const key = nameKey(input.name);
  if (key) {
    const named = await BlacklistEntry.findAll({
      where: {
        ...activeWhere(societyId, at),
        mobileHash: null,
        vehicleNumber: null,
        personName: { [Op.ne]: null },
      },
      attributes: ['id', 'personName'],
    });
    possibleMatches = named.filter(n => nameKey(n.personName) === key).map(n => n.id);
  }
  if (!best) return { ...none, possibleMatches };
  return {
    action: best.action,
    entryId: best.id,
    reason: best.reason,
    possibleMatches,
    mobileLast4: best.mobileLast4,
    vehicleNumber: best.vehicleNumber,
  };
}

/** 8.15 `blacklist.check` (modules 19 and 20): the active BLOCK match or null. Staff and help also match by subject. */
export async function checkBlock(
  societyId: number,
  input: { mobile?: string; vehicleNumber?: string; personType?: 'STAFF' | 'HELP'; personId?: number },
): Promise<{ entryId: number; reason: string } | null> {
  const at = now();
  const ors: Record<string, unknown>[] = [];
  const mobile = normaliseMobile(input.mobile ?? null);
  const vehicle = normaliseVehicle(input.vehicleNumber ?? null);
  if (mobile) ors.push({ mobileHash: mobileHash(societyId, mobile) });
  if (vehicle) ors.push({ vehicleNumber: vehicle });
  if (input.personType && input.personId)
    ors.push({ subjectType: input.personType, subjectId: input.personId });
  if (!ors.length) return null;
  const hit = await BlacklistEntry.findOne({
    where: { ...activeWhere(societyId, at), action: 'BLOCK', [Op.and]: [{ [Op.or]: ors }] },
    order: [['id', 'ASC']],
  });
  return hit ? { entryId: hit.id, reason: hit.reason } : null;
}

/**
 * BR-17-16 hit: increments `hitCount`, sets `lastHitAt`, writes audit `gate.blacklist.hit` (no mobile, no hash) in `t`, and after commit sends
 * `gate.blacklist_hit` to holders of `security.visitors.edit` and realtime to the gate room. For a BLOCK the caller returns `deferFail(VISITOR_BLACKLISTED)`
 * so the hit persists although nothing else is created.
 */
export async function recordHit(
  ctx: Ctx,
  site: GateSite,
  entryId: number,
  t: Transaction,
): Promise<BlacklistEntry> {
  const societyId = societyIdOf(ctx);
  const row = await BlacklistEntry.findOne({
    where: { id: entryId, societyId },
    transaction: t,
    lock: t.LOCK.UPDATE,
  });
  if (!row) throw new NotFoundError(ERR.blacklistNotFound, 'Blacklist entry not found');
  row.hitCount += 1;
  row.lastHitAt = now();
  await row.save({ transaction: t });
  const gateName = site.gateNodeId
    ? ((await LocationNode.findByPk(site.gateNodeId, { attributes: ['name'], transaction: t }))?.name ?? null)
    : null;
  await audit(
    ctx,
    {
      action: AUDIT.blacklistHit,
      entityType: ENTITY.blacklist,
      entityId: row.id,
      after: {
        action: row.action,
        hitCount: row.hitCount,
        gateNodeId: site.gateNodeId,
        deviceId: site.deviceId,
      },
      societyId,
    },
    t,
  );
  notifyAfterCommit(
    t,
    NOTIFY.blacklistHit,
    [{ permission: PERM.visitorsEdit }],
    {
      blacklistEntryId: row.id,
      action: row.action,
      reason: row.reason,
      gateName,
      mobileMasked: maskLast4(row.mobileLast4),
      vehicleNumber: row.vehicleNumber,
    },
    { societyId },
  );
  emitAfterCommit(t, roomGate(societyId), RT.blacklistChanged, { entryId: row.id, status: row.status });
  return row;
}

export const visitorBlacklistedError = (reason: string | null): UnprocessableError =>
  new UnprocessableError(ERR.visitorBlacklisted, 'This visitor is blocked at the gate', [
    { field: 'mobile', message: reason ?? 'Blacklisted' },
  ]);

/**
 * 8.15 `blacklist.add` for module 20: a BLOCK entry for a staff member or help (needs a mobile). A duplicate active mobile returns the existing entry.
 * Never calls `staffHooks.onBlacklistChanged` (module 20 started it).
 */
export async function addForStaff(
  ctx: Ctx,
  input: { personType: 'STAFF' | 'HELP'; personId: number; name: string; mobile: string; reason: string },
  t: Transaction,
): Promise<{ entryId: number }> {
  const societyId = societyIdOf(ctx);
  const mobile = normaliseMobile(input.mobile);
  if (!mobile)
    throw new UnprocessableError(ERR.businessRuleFailed, 'A valid mobile is required', [
      { field: 'mobile', message: 'Invalid mobile' },
    ]);
  const hash = mobileHash(societyId, mobile);
  const existing = await BlacklistEntry.findOne({
    where: { societyId, status: 'ACTIVE', mobileHash: hash },
    transaction: t,
    lock: t.LOCK.UPDATE,
  });
  if (existing) return { entryId: existing.id };
  const row = await BlacklistEntry.create(
    {
      societyId,
      personName: input.name.trim().slice(0, 120),
      mobileHash: hash,
      mobileLast4: mobile.slice(-4),
      mobileEnc: encryptCode(mobile),
      vehicleNumber: null,
      action: 'BLOCK',
      reason: input.reason.slice(0, 300),
      photoFileId: null,
      subjectType: input.personType,
      subjectId: input.personId,
      expiresAt: null,
      removedAt: null,
      removedBy: null,
      removeReason: null,
      lastHitAt: null,
      createdBy: ctx.user?.id ?? null,
      updatedBy: ctx.user?.id ?? null,
    },
    { transaction: t },
  );
  await audit(
    ctx,
    {
      action: AUDIT.blacklistCreated,
      entityType: ENTITY.blacklist,
      entityId: row.id,
      after: {
        action: 'BLOCK',
        subjectType: input.personType,
        subjectId: input.personId,
        mobileLast4: row.mobileLast4,
      },
      societyId,
    },
    t,
  );
  emitAfterCommit(t, roomGate(societyId), RT.blacklistChanged, { entryId: row.id, status: 'ACTIVE' });
  return { entryId: row.id };
}

/** 8.15 `blacklist.lift` for module 20: removes an ACTIVE entry (idempotent on REMOVED). */
export async function lift(ctx: Ctx, entryId: number, reason: string, t: Transaction): Promise<void> {
  const societyId = societyIdOf(ctx);
  const row = await BlacklistEntry.findOne({
    where: { id: entryId, societyId },
    transaction: t,
    lock: t.LOCK.UPDATE,
  });
  if (!row) throw new NotFoundError(ERR.blacklistNotFound, 'Blacklist entry not found');
  if (row.status === 'REMOVED') return;
  row.status = 'REMOVED';
  row.removedAt = now();
  row.removedBy = ctx.user?.id ?? null;
  row.removeReason = reason.slice(0, 300);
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
      reason,
      societyId,
    },
    t,
  );
  emitAfterCommit(t, roomGate(societyId), RT.blacklistChanged, { entryId: row.id, status: 'REMOVED' });
}
