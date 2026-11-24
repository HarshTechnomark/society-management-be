import { Op, type Transaction, type WhereOptions } from 'sequelize';
import { AuditLog, Unit, Visitor, VisitorEntry, VisitorPass, sequelize } from '../../models';
import { addDays, now } from '../../lib/clock';
import { kv } from '../../lib/kv';
import { logger } from '../../lib/logger';
import { AppError, NotFoundError } from '../../utils/errors';
import type { Ctx } from '../../types/context';
import { AUDIT, ENTITY, ERR, LIMITS, PERM, type EntryStatus, type VisitorType } from './gate.constants';
import { maskMobile, mobileHash, normaliseMobile, normaliseVehicle } from './gate.crypto';
import { entryDto, entryDtos } from './gate.dto';
import { matchBlacklist, recordHit } from './gate.blacklist.core';
import { passesForWindow, verifyPass } from './gate.passes.core';
import { gatePorts } from './gate.ports';
import { assertHistoryRange, localDate, localToUtc, overstayDue } from './gate.rules';
import { gateSettings, gateTx, societyIdOf, softHook, unitLabels } from './gate.shared';
import type { EntryDto, GateSite } from './gate.types';

/**
 * Part 17.2 readers and small writers of the gate visitor routes (8.5.1, 8.5.3, 8.5.5 rate limit, 8.15 unknown vehicle). Writes of entries, passes
 * and deliveries go through the foundation core only.
 */

const PHOTO_URL_MINUTES = 5;
const DAY_MS = 86_400_000;

/** BR-17-59: full mobiles only for members with `residents.contacts.view`. */
export const unmaskedFor = (ctx: Ctx): boolean => ctx.permissions?.has(PERM.contactsView) ?? false;

async function photoUrl(fileId: number | null, createdAt: Date): Promise<string | null> {
  if (!fileId) return null;
  if (now().getTime() - createdAt.getTime() > LIMITS.photoDays * DAY_MS) return null;
  try {
    return (await gatePorts().files.downloadUrl(fileId, PHOTO_URL_MINUTES))?.url ?? null;
  } catch (err) {
    logger.warn({ err, fileId }, 'gate photo url failed');
    return null;
  }
}

// ------------------------------------------------------------------ 8.5.1 lookup
export interface LookupResult {
  visitor: {
    id: number;
    name: string;
    mobileMasked: string | null;
    mobile?: string | null;
    company: string | null;
    visitCount: number;
    lastVisitAt: Date | null;
    lastUnitLabel: string | null;
    lastPhotoUrl: string | null;
  } | null;
  blacklist: {
    entryId: number;
    action: 'BLOCK' | 'WATCH';
    reason: string | null;
    mobileLast4: string | null;
    vehicleNumber: string | null;
  } | null;
  possibleMatches: number[];
  passesValidToday: {
    passId: number;
    unitLabel: string | null;
    visitorType: VisitorType;
    validUntil: Date;
  }[];
}

/** The validity end of a pass today (one-time: `validUntil`; recurring: today's `windowEnd`). */
const untilToday = (p: VisitorPass, today: string): Date =>
  p.passType === 'ONE_TIME' ? p.validUntil! : localToUtc(today, p.windowEnd ?? '23:59:59');

export async function lookupVisitor(
  ctx: Ctx,
  site: GateSite,
  q: { mobile?: string; vehicleNumber?: string },
): Promise<LookupResult> {
  const societyId = societyIdOf(ctx);
  const mobile = q.mobile ? normaliseMobile(q.mobile) : null;
  const vehicle = q.vehicleNumber ? normaliseVehicle(q.vehicleNumber) : null;
  let visitor: Visitor | null = null;
  if (mobile)
    visitor = await Visitor.findOne({ where: { societyId, mobileHash: mobileHash(societyId, mobile) } });
  else if (vehicle) {
    const last = await VisitorEntry.findOne({
      where: { societyId, vehicleNumber: vehicle },
      order: [['id', 'DESC']],
      attributes: ['visitorId'],
    });
    if (last) visitor = await Visitor.findOne({ where: { id: last.visitorId, societyId } });
  }
  if (visitor?.anonymisedAt) visitor = null;

  let lastUnitLabel: string | null = null;
  let lastPhotoUrl: string | null = null;
  if (visitor) {
    const last = await VisitorEntry.findOne({
      where: { societyId, visitorId: visitor.id },
      order: [['id', 'DESC']],
      attributes: ['unitId'],
    });
    if (last?.unitId) lastUnitLabel = (await unitLabels(societyId, [last.unitId])).get(last.unitId) ?? null;
    const withPhoto = await VisitorEntry.findOne({
      where: {
        societyId,
        visitorId: visitor.id,
        photoFileId: { [Op.ne]: null },
        createdAt: { [Op.gte]: new Date(now().getTime() - LIMITS.photoDays * DAY_MS) },
      },
      order: [['id', 'DESC']],
      attributes: ['photoFileId', 'createdAt'],
    });
    if (withPhoto) lastPhotoUrl = await photoUrl(withPhoto.photoFileId, withPhoto.createdAt);
  }

  // BR-17-16: lookups are not audited; a hit is (counter, audit, alert)
  const match = await matchBlacklist(societyId, {
    mobile: mobile ?? visitor?.mobile ?? null,
    vehicleNumber: vehicle,
    name: visitor?.name ?? null,
  });
  if (match.action && match.entryId) {
    const entryId = match.entryId;
    await sequelize.transaction(t => recordHit(ctx, site, entryId, t));
  }

  // passes for this mobile valid in the rest of the society day
  const at = now();
  const today = localDate(at);
  const endOfDay = localToUtc(today, '23:59:59');
  const passMobile = mobile ?? visitor?.mobile ?? null;
  const passes = passMobile
    ? (await passesForWindow(societyId, at, endOfDay)).filter(
        p => p.visitorMobile === passMobile || (visitor && p.visitorId === visitor.id),
      )
    : [];
  const labels = await unitLabels(
    societyId,
    passes.map(p => p.unitId),
  );
  return {
    visitor: visitor
      ? {
          id: visitor.id,
          name: visitor.name,
          mobileMasked: maskMobile(visitor.mobile),
          ...(unmaskedFor(ctx) ? { mobile: visitor.mobile } : {}),
          company: visitor.company,
          visitCount: visitor.visitCount,
          lastVisitAt: visitor.lastVisitAt,
          lastUnitLabel,
          lastPhotoUrl,
        }
      : null,
    blacklist:
      match.action && match.entryId
        ? {
            entryId: match.entryId,
            action: match.action,
            reason: match.reason,
            mobileLast4: match.mobileLast4 ?? null,
            vehicleNumber: match.vehicleNumber ?? null,
          }
        : null,
    possibleMatches: match.possibleMatches,
    passesValidToday: passes.map(p => ({
      passId: p.id,
      unitLabel: p.unitId ? (labels.get(p.unitId) ?? null) : null,
      visitorType: p.visitorType,
      validUntil: untilToday(p, today),
    })),
  };
}

// ------------------------------------------------------------------ 8.5.3 list and detail
export interface EntryListQuery {
  status: EntryStatus[];
  visitorType?: VisitorType;
  unitId?: number;
  gateNodeId?: number;
  from?: string;
  to?: string;
  q?: string;
  overstayOnly?: boolean;
  sortBy: 'createdAt' | 'checkedInAt';
  sortOrder?: 'asc' | 'desc';
  page: number;
  limit: number;
}

export async function listGateEntries(
  ctx: Ctx,
  q: EntryListQuery,
): Promise<{
  data: EntryDto[];
  pagination: { page: number; limit: number; total: number; totalPages: number };
}> {
  const societyId = societyIdOf(ctx);
  const at = now();
  const from = q.from ? new Date(q.from) : null;
  const to = q.to ? new Date(q.to) : null;
  assertHistoryRange('GUARD', from, to, at); // BR-17-27
  const floor = addDays(at, -LIMITS.guardHistoryDays);
  const created: Record<symbol, Date> = { [Op.gte]: from && from > floor ? from : floor };
  if (to) created[Op.lte] = to;
  const and: WhereOptions[] = [{ societyId }, { status: { [Op.in]: q.status } }, { createdAt: created }];
  if (q.visitorType) and.push({ visitorType: q.visitorType });
  if (q.unitId) and.push({ unitId: q.unitId });
  if (q.gateNodeId)
    and.push({ [Op.or]: [{ entryGateNodeId: q.gateNodeId }, { exitGateNodeId: q.gateNodeId }] });
  if (q.q) {
    const term = q.q.trim();
    const ors: WhereOptions[] = [];
    const visitors = await Visitor.findAll({
      where: { societyId, name: { [Op.like]: `%${term.replace(/[%_\\]/g, m => `\\${m}`)}%` } },
      attributes: ['id'],
      limit: 500,
    });
    if (/^\d{4}$/.test(term)) {
      const byLast4 = await Visitor.findAll({
        where: { societyId, mobile: { [Op.like]: `%${term}` } },
        attributes: ['id'],
        limit: 500,
      });
      visitors.push(...byLast4);
    }
    if (visitors.length) ors.push({ visitorId: { [Op.in]: visitors.map(v => v.id) } });
    const units = await Unit.findAll({
      where: { societyId, label: { [Op.like]: `%${term.replace(/[%_\\]/g, m => `\\${m}`)}%` } },
      attributes: ['id'],
      limit: 200,
    });
    if (units.length) ors.push({ unitId: { [Op.in]: units.map(u => u.id!) } });
    if (!ors.length)
      return { data: [], pagination: { page: q.page, limit: q.limit, total: 0, totalPages: 0 } };
    and.push({ [Op.or]: ors });
  }
  const where = { [Op.and]: and };
  const order: [string, string][] = [
    [q.sortBy, (q.sortOrder ?? 'desc').toUpperCase()],
    ['id', (q.sortOrder ?? 'desc').toUpperCase()],
  ];
  let rows: VisitorEntry[];
  let total: number;
  if (q.overstayOnly) {
    // BR-17-25 is computed (expectedMinutes or the per-type setting); the 7-day window keeps the candidate set small
    const s = await gateSettings(societyId);
    const all = await VisitorEntry.findAll({
      where: { [Op.and]: [...and, { status: 'INSIDE' }] },
      order: order as never,
      limit: 5000,
    });
    const over = all.filter(e =>
      overstayDue(
        { ...e.get(), isOvernight: !!e.isOvernight, overstayAlertedAt: null },
        s.overstayMinutes,
        at,
      ),
    );
    total = over.length;
    rows = over.slice((q.page - 1) * q.limit, q.page * q.limit);
  } else {
    const r = await VisitorEntry.findAndCountAll({
      where,
      order: order as never,
      limit: q.limit,
      offset: (q.page - 1) * q.limit,
    });
    rows = r.rows;
    total = r.count;
  }
  return {
    data: await entryDtos(societyId, rows, { viewer: 'GATE', unmasked: unmaskedFor(ctx) }),
    pagination: { page: q.page, limit: q.limit, total, totalPages: Math.ceil(total / q.limit) },
  };
}

const TIMELINE_LABELS: Record<string, string> = {
  [AUDIT.entryCreated]: 'Entry created',
  [AUDIT.entryDecided]: 'Decision recorded',
  [AUDIT.entryResent]: 'Approval request sent again',
  [AUDIT.entryTimedOut]: 'Approval timed out',
  [AUDIT.entryCheckedIn]: 'Checked in',
  [AUDIT.entryExited]: 'Exited',
  [AUDIT.entryAutoExited]: 'Exited automatically',
  [AUDIT.entryCancelled]: 'Cancelled',
  [AUDIT.entryPhotoAdded]: 'Photo added',
};

/** Detail `timeline[]` (README contract `{ at, label, byName, note }`): the audit rows of the entry, oldest first. */
export async function entryTimeline(
  societyId: number,
  entryId: number,
): Promise<{ at: Date; label: string; byName: string; note: string | null }[]> {
  const rows = await AuditLog.findAll({
    where: { societyId, entityType: ENTITY.visitorEntry, entityId: String(entryId) },
    order: [['id', 'ASC']],
    attributes: ['action', 'actorName', 'reason', 'after', 'createdAt'],
  });
  return rows.map(r => {
    const after = (r.after ?? {}) as Record<string, unknown>;
    const status = typeof after.status === 'string' ? after.status : null;
    const base = TIMELINE_LABELS[r.action] ?? r.action;
    return {
      at: r.createdAt!,
      label: r.action === AUDIT.entryDecided && status ? `${base}: ${status}` : base,
      byName: r.actorName,
      note: r.reason ?? null,
    };
  });
}

/** 8.5.3 GET `/:id`: EntryDto, a 5-minute `photoUrl` and the timeline; another society's id is 404 (BR-17-27 window applies too). */
export async function getGateEntry(
  ctx: Ctx,
  id: number,
): Promise<EntryDto & { photoUrl: string | null; timeline: Awaited<ReturnType<typeof entryTimeline>> }> {
  const societyId = societyIdOf(ctx);
  const e = await VisitorEntry.findOne({ where: { id, societyId } });
  if (!e || now().getTime() - e.createdAt.getTime() > LIMITS.guardHistoryDays * DAY_MS)
    throw new NotFoundError(ERR.entryNotFound, 'Visitor entry not found');
  const dto = await entryDto(societyId, e, { viewer: 'GATE', unmasked: unmaskedFor(ctx) });
  return {
    ...dto,
    photoUrl: await photoUrl(e.photoFileId, e.createdAt),
    timeline: await entryTimeline(societyId, id),
  };
}

// ------------------------------------------------------------------ BR-17-33 code rate limit per device
const blockKey = (deviceId: number) => `gate-code-block:${deviceId}`;
const failKey = (deviceId: number) => `gate-code-fail:${deviceId}`;

/** 429 while the device is blocked from code entry (QR scans are never limited). */
export async function assertCodeEntryAllowed(site: GateSite, input: { code?: string | null }): Promise<void> {
  if (!input.code || !site.deviceId) return;
  let blocked: string | null = null;
  try {
    blocked = await kv().cacheGet(blockKey(site.deviceId));
  } catch (err) {
    logger.warn({ err }, 'gate code limiter unavailable');
  }
  if (blocked)
    throw new AppError(
      429,
      ERR.rateLimited,
      'Too many wrong codes on this device. Try again in 5 minutes.',
      undefined,
      {
        'Retry-After': String(LIMITS.codeBlockMinutes * 60),
      },
    );
}
/** Counts one failed code verification; the 10th in 5 minutes blocks code entry on the device for 5 minutes. */
export async function recordCodeFailure(site: GateSite, input: { code?: string | null }): Promise<void> {
  if (!input.code || !site.deviceId) return;
  try {
    const r = await kv().slidingWindowHit(
      failKey(site.deviceId),
      LIMITS.codeFailureWindowMinutes * 60_000,
      LIMITS.codeFailuresPerWindow,
    );
    if (!r.allowed || r.count >= LIMITS.codeFailuresPerWindow)
      await kv().cacheSet(blockKey(site.deviceId), '1', LIMITS.codeBlockMinutes * 60);
  } catch (err) {
    logger.warn({ err }, 'gate code limiter unavailable');
  }
}

/** Runs a code-based pass check under the BR-17-33 limiter: PASS_INVALID counts as a failed verification. */
export async function withCodeLimit<T>(
  site: GateSite,
  input: { code?: string | null },
  fn: () => Promise<T>,
): Promise<T> {
  await assertCodeEntryAllowed(site, input);
  try {
    return await fn();
  } catch (err) {
    if (err instanceof AppError && err.code === ERR.passInvalid) await recordCodeFailure(site, input);
    throw err;
  }
}

/** 8.5.5 verify with the limiter. */
export const verifyAtGate = (ctx: Ctx, site: GateSite, input: { code?: string; qrToken?: string }) =>
  withCodeLimit(site, input, () => verifyPass(ctx, input));

// ------------------------------------------------------------------ 8.15 unknown vehicle (module 19)
export async function reportUnknownVehicle(
  ctx: Ctx,
  input: { vehicleNumber: string; visitorEntryId?: number; fileIds: number[] },
): Promise<{ vehicleNumber: string; reported: true }> {
  const societyId = societyIdOf(ctx);
  const regNo = normaliseVehicle(input.vehicleNumber)!;
  if (input.visitorEntryId) {
    const e = await VisitorEntry.findOne({
      where: { id: input.visitorEntryId, societyId },
      attributes: ['id'],
    });
    if (!e) throw new NotFoundError(ERR.entryNotFound, 'Visitor entry not found');
  }
  await gateTx(async (t: Transaction) => {
    await softHook('parking.onUnknownVehicle', () =>
      gatePorts().parking.onUnknownVehicle(
        ctx,
        { regNo, visitorEntryId: input.visitorEntryId ?? null, photoFileIds: input.fileIds },
        t,
      ),
    );
    return null;
  });
  return { vehicleNumber: regNo, reported: true };
}
