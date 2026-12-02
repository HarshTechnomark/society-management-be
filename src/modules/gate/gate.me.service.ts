import { Op, type WhereOptions } from 'sequelize';
import { Delivery, VisitorEntry, VisitorPass } from '../../models';
import { now } from '../../lib/clock';
import { NotFoundError } from '../../utils/errors';
import type { Ctx } from '../../types/context';
import { ERR, LIMITS } from './gate.constants';
import { deliveryCode, allowHandover } from './gate.deliveries.core';
import { deliveryDto, entryDto, entryDtos } from './gate.dto';
import { gatePorts } from './gate.ports';
import {
  cancelPass,
  createPass,
  passSecrets,
  regenerateCode,
  type CreatePassInput,
} from './gate.passes.core';
import { assertHistoryRange } from './gate.rules';
import { gateTx, societyIdOf } from './gate.shared';
import { decideByResident } from './gate.visitors.core';
import { canSeeMobiles, pagination, photoUrl, resolveRange, type Paging } from './gate.admin.shared';
import { passView } from './gate.admin.passes';

/**
 * Resident routes of part 17.3 (8.10, 8.7.4): everything is limited to `ctx.unitIds`; another unit's record is `404` with the entity code, a list for
 * another unit is empty (T17-33). Visits of the last 365 days only (BR-17-27).
 */

const DAY = 86_400_000;
const myUnits = (ctx: Ctx): number[] => ctx.unitIds ?? [];
/** The units a list may show: all of mine, or the one asked for when it is mine (else none). */
const unitScope = (ctx: Ctx, unitId?: number): number[] =>
  unitId ? myUnits(ctx).filter(u => u === unitId) : myUnits(ctx);

// ------------------------------------------------------------------ visits (8.10.1, 8.10.2)
export async function listMyVisitors(
  ctx: Ctx,
  q: Paging & { unitId?: number; status?: string[]; from?: string; to?: string; sortOrder: 'asc' | 'desc' },
) {
  const societyId = societyIdOf(ctx);
  const at = now();
  const r = resolveRange(q, {
    from: new Date(at.getTime() - LIMITS.residentHistoryDays * DAY),
    to: new Date(at.getTime() + DAY),
  });
  assertHistoryRange('RESIDENT', r.from, new Date(r.to.getTime() - 1), at);
  const units = unitScope(ctx, q.unitId);
  if (!units.length) return { items: [], pagination: pagination(q, 0) };
  const and: WhereOptions[] = [
    { societyId, unitId: { [Op.in]: units } },
    { createdAt: { [Op.gte]: r.from, [Op.lt]: r.to } },
  ];
  if (q.status?.length) and.push({ status: { [Op.in]: q.status } });
  const { rows, count } = await VisitorEntry.findAndCountAll({
    where: { [Op.and]: and },
    order: [
      ['createdAt', q.sortOrder.toUpperCase()],
      ['id', q.sortOrder.toUpperCase()],
    ],
    limit: q.limit,
    offset: (q.page - 1) * q.limit,
  });
  return {
    items: await entryDtos(societyId, rows, { viewer: 'RESIDENT', unmasked: canSeeMobiles(ctx) }),
    pagination: pagination(q, count),
  };
}

async function myEntry(ctx: Ctx, id: number): Promise<VisitorEntry> {
  const societyId = societyIdOf(ctx);
  const e = await VisitorEntry.findOne({ where: { id, societyId } });
  if (!e || !e.unitId || !myUnits(ctx).includes(e.unitId))
    throw new NotFoundError(ERR.entryNotFound, 'Visitor entry not found');
  return e;
}

export async function getMyVisitor(ctx: Ctx, id: number) {
  const e = await myEntry(ctx, id);
  return entryDto(e.societyId, e, { viewer: 'RESIDENT', unmasked: canSeeMobiles(ctx) });
}

export async function myVisitorPhotoUrl(ctx: Ctx, id: number) {
  const e = await myEntry(ctx, id);
  return photoUrl(e.photoFileId, e.createdAt);
}

/** BR-17-19 through the core; a late decision commits TIMED_OUT and answers `409 APPROVAL_TIMED_OUT`. */
export const decideMyVisitor = (ctx: Ctx, id: number, decision: 'APPROVE' | 'DENY', reason?: string) =>
  gateTx(t => decideByResident(ctx, id, { decision, reason: reason ?? null, source: 'APP' }, t));

// ------------------------------------------------------------------ passes (8.10.3, 8.10.4)
export async function listMyPasses(
  ctx: Ctx,
  q: Paging & { unitId?: number; status: string; passType?: string; sortOrder: 'asc' | 'desc' },
) {
  const societyId = societyIdOf(ctx);
  const units = unitScope(ctx, q.unitId);
  if (!units.length) return { items: [], pagination: pagination(q, 0) };
  const where: WhereOptions = { societyId, unitId: { [Op.in]: units }, status: q.status };
  if (q.passType) (where as Record<string, unknown>).passType = q.passType;
  const { rows, count } = await VisitorPass.findAndCountAll({
    where,
    order: [
      ['createdAt', q.sortOrder.toUpperCase()],
      ['id', q.sortOrder.toUpperCase()],
    ],
    limit: q.limit,
    offset: (q.page - 1) * q.limit,
  });
  const me = ctx.user?.id;
  return {
    items: await Promise.all(
      rows.map(p => passView(p, { unmasked: p.hostUserId === me || canSeeMobiles(ctx) })),
    ),
    pagination: pagination(q, count),
  };
}

async function myPass(ctx: Ctx, id: number): Promise<VisitorPass> {
  const p = await VisitorPass.findOne({ where: { id, societyId: societyIdOf(ctx) } });
  if (!p || !p.unitId || !myUnits(ctx).includes(p.unitId))
    throw new NotFoundError(ERR.passNotFound, 'Pass not found');
  return p;
}

/** The pass with the decrypted code, QR token and share link (residents of the unit only; `noSupportAccess`). */
export async function getMyPass(ctx: Ctx, id: number) {
  const p = await myPass(ctx, id);
  const view = await passView(p, { unmasked: p.hostUserId === ctx.user?.id || canSeeMobiles(ctx) });
  const s = await passSecrets(p);
  return { ...view, code: s.code, qrToken: s.qrToken, shareUrl: s.shareUrl };
}

export const createMyPass = (ctx: Ctx, body: CreatePassInput) =>
  gateTx(t => createPass(ctx, { ...body, hostType: 'UNIT' }, { admin: false }, t));

export async function cancelMyPass(ctx: Ctx, id: number, body: { reason?: string; version: number }) {
  const p = await gateTx(t =>
    cancelPass(ctx, id, { reason: body.reason ?? null, version: body.version, admin: false }, t),
  );
  return passView(p, { unmasked: p.hostUserId === ctx.user?.id || canSeeMobiles(ctx) });
}

export const regenerateMyPass = (ctx: Ctx, id: number, version: number) =>
  gateTx(t => regenerateCode(ctx, id, version, t));

// ------------------------------------------------------------------ parcels (8.7.4)
export async function listMyDeliveries(ctx: Ctx, q: Paging & { status: string; unitId?: number }) {
  const societyId = societyIdOf(ctx);
  const units = unitScope(ctx, q.unitId);
  if (!units.length) return { items: [], pagination: pagination(q, 0) };
  const { rows, count } = await Delivery.findAndCountAll({
    where: { societyId, unitId: { [Op.in]: units }, status: q.status },
    order: [
      ['receivedAt', 'DESC'],
      ['id', 'DESC'],
    ],
    limit: q.limit,
    offset: (q.page - 1) * q.limit,
  });
  const at = now();
  const items = [];
  for (const d of rows) {
    const base = await deliveryDto(d, at);
    let url: string | null = null;
    if (d.photoFileId && at.getTime() - d.receivedAt.getTime() <= LIMITS.photoDays * DAY)
      url = (await gatePorts().files.downloadUrl(d.photoFileId, 5))?.url ?? null;
    items.push({ ...base, collectCode: deliveryCode(d), photoUrl: url });
  }
  return { items, pagination: pagination(q, count) };
}

/** "Allow handover" for 2 hours (the core checks the unit and the state). */
export async function allowMyHandover(ctx: Ctx, id: number, collectorName: string) {
  const d = await gateTx(t => allowHandover(ctx, id, collectorName, t));
  return { ...(await deliveryDto(d, now())), collectCode: deliveryCode(d) };
}
